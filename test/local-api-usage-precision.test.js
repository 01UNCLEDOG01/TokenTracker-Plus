"use strict";

// TT-PRECISION-V1 P03/P05 — the precision endpoint.
//
// Guards three things at once:
//   1. the split is correct (exact/reported/estimated/unknown booked apart),
//   2. it never changes the totals it describes,
//   3. it is served on its own route, so the frozen E3-D baseline payloads
//      (/usage-summary, /usage-daily, model breakdown) keep their exact shape.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { Readable } = require("node:stream");
const { test, beforeEach, afterEach } = require("node:test");

let tmpHome;
let prevHome;
let prevUserProfile;

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "tt-precision-home-"));
  prevHome = process.env.HOME;
  prevUserProfile = process.env.USERPROFILE;
  process.env.HOME = tmpHome;
  process.env.USERPROFILE = tmpHome;
});

afterEach(() => {
  if (prevHome === undefined) delete process.env.HOME;
  else process.env.HOME = prevHome;
  if (prevUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = prevUserProfile;
  try {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

function row(overrides) {
  return {
    source: "claude",
    model: "claude-sonnet-4-6",
    hour_start: "2026-04-20T10:00:00.000Z",
    input_tokens: 100,
    cached_input_tokens: 0,
    cache_creation_input_tokens: 0,
    output_tokens: 20,
    reasoning_output_tokens: 0,
    total_tokens: 120,
    conversation_count: 1,
    ...overrides,
  };
}

const ROWS = [
  // exact 120
  row({ usage_precision: "exact" }),
  // reported 300 on a different hour
  row({ hour_start: "2026-04-20T11:00:00.000Z", total_tokens: 300, usage_precision: "reported" }),
  // estimated 50 on trae
  row({
    source: "trae",
    model: "claude-sonnet-4-6",
    hour_start: "2026-04-21T09:00:00.000Z",
    total_tokens: 50,
    usage_precision: "estimated",
  }),
  // legacy untagged row → unknown 30
  row({ hour_start: "2026-04-21T10:00:00.000Z", total_tokens: 30 }),
];

function writeQueue(queuePath) {
  fs.writeFileSync(queuePath, `${ROWS.map((r) => JSON.stringify(r)).join("\n")}\n`);
}

function freshHandler(queuePath) {
  delete require.cache[require.resolve("../src/lib/local-api")];
  const { createLocalApiHandler } = require("../src/lib/local-api");
  return createLocalApiHandler({
    queuePath,
    trackerDataDir: path.join(tmpHome, ".tokentracker", "tracker"),
  });
}

function makeReq(urlObj, method = "GET") {
  const stream = Readable.from([]);
  stream.method = method;
  stream.url = urlObj.pathname + urlObj.search;
  stream.headers = { host: "localhost" };
  return stream;
}

function makeRes() {
  const chunks = [];
  const headers = {};
  return {
    statusCode: 200,
    _headers: headers,
    setHeader(k, v) {
      headers[k.toLowerCase()] = v;
    },
    writeHead(status, hdrs) {
      this.statusCode = status;
      if (hdrs) for (const [k, v] of Object.entries(hdrs)) headers[k.toLowerCase()] = v;
    },
    end(body) {
      if (body) chunks.push(body);
    },
    json() {
      return JSON.parse(chunks.join(""));
    },
  };
}

async function call(handler, endpoint) {
  const urlObj = new URL(`http://localhost${endpoint}`);
  const res = makeRes();
  const handled = await handler(makeReq(urlObj), res, urlObj);
  assert.ok(handled, `endpoint must be handled: ${endpoint}`);
  return res;
}

test("precision endpoint splits tokens by class without changing the total", async () => {
  const queuePath = path.join(tmpHome, "queue.jsonl");
  writeQueue(queuePath);
  const handler = freshHandler(queuePath);

  const res = await call(handler, "/functions/tokentracker-usage-precision?from=2026-04-20&to=2026-04-21&tz=UTC");
  const payload = res.json();
  assert.equal(payload.available, true);
  assert.equal(payload.totals.exact_tokens, 120);
  assert.equal(payload.totals.reported_tokens, 300);
  assert.equal(payload.totals.estimated_tokens, 50);
  assert.equal(payload.totals.unknown_tokens, 30);
  // The classification never invents or drops tokens.
  assert.equal(payload.totals.measured_tokens, 500);
  assert.equal(payload.totals.precision, "mixed");
  assert.equal(payload.totals.is_complete, false);
  assert.equal(payload.totals.is_partial, true);
  assert.equal(payload.totals.scope, "local");

  const bySource = Object.fromEntries(payload.by_source.map((s) => [s.source, s]));
  assert.equal(bySource.claude.reported_tokens, 300);
  assert.equal(bySource.claude.unknown_tokens, 30);
  assert.equal(bySource.trae.estimated_tokens, 50);

  const days = payload.by_day.map((d) => d.day);
  assert.deepEqual(days, ["2026-04-20", "2026-04-21"]);
});

test("precision endpoint keeps an all-untagged install at unknown, never zero", async () => {
  const queuePath = path.join(tmpHome, "queue.jsonl");
  fs.writeFileSync(queuePath, `${JSON.stringify(row({}))}\n`);
  const handler = freshHandler(queuePath);

  const payload = (await call(handler, "/functions/tokentracker-usage-precision?tz=UTC")).json();
  assert.equal(payload.totals.precision, "unknown");
  assert.equal(payload.totals.exact_tokens, 0);
  assert.equal(payload.totals.unknown_tokens, 120);
  assert.equal(payload.totals.measured_tokens, 120);
});

test("precision endpoint reports cloud scope instead of inventing a split", async () => {
  const queuePath = path.join(tmpHome, "queue.jsonl");
  writeQueue(queuePath);
  const handler = freshHandler(queuePath);

  const payload = (await call(handler, "/functions/tokentracker-usage-precision?account=1")).json();
  assert.equal(payload.available, false);
  assert.equal(payload.scope, "cloud");
  assert.equal(payload.cloud_verified, false);
  assert.equal(payload.reason, "cloud_precision_unavailable");
});

test("the frozen usage-summary payload is unchanged by this feature", async () => {
  const queuePath = path.join(tmpHome, "queue.jsonl");
  writeQueue(queuePath);
  const handler = freshHandler(queuePath);

  const payload = (await call(handler, "/functions/tokentracker-usage-summary?from=2026-04-20&to=2026-04-21&tz=UTC")).json();
  assert.equal(payload.totals.total_tokens, 500);
  assert.equal(Object.prototype.hasOwnProperty.call(payload, "precision"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(payload.totals, "precision"), false);
});