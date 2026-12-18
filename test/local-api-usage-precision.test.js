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

// ---------------------------------------------------------------------------
// P06 — coverage, cost and component regressions
// ---------------------------------------------------------------------------

test("P06-B: a collector-flagged row cannot be reported as exact or complete", async () => {
  const queuePath = path.join(tmpHome, "queue.jsonl");
  fs.writeFileSync(
    queuePath,
    `${JSON.stringify(row({
      source: "antigravity",
      usage_precision: "exact",
      usage_is_incomplete: true,
      total_tokens: 400,
    }))}\n`,
  );
  const handler = freshHandler(queuePath);
  const payload = (await call(handler, "/functions/tokentracker-usage-precision?from=2026-04-20&to=2026-04-21&tz=UTC")).json();

  assert.equal(payload.totals.exact_tokens, 0);
  assert.equal(payload.totals.reported_tokens, 400);
  assert.equal(payload.totals.incomplete_tokens, 400);
  assert.equal(payload.totals.contains_incomplete, true);
  assert.equal(payload.totals.is_complete, false);
  assert.equal(payload.totals.coverage_claim, "partial");
  assert.equal(payload.totals.coverage.dimensions_verified, false);
  // The tokens themselves never move.
  assert.equal(payload.totals.measured_tokens, 400);
});

test("P06-B: totals state whether the requested window is covered", async () => {
  const queuePath = path.join(tmpHome, "queue.jsonl");
  writeQueue(queuePath);
  const handler = freshHandler(queuePath);

  const inside = (await call(
    handler,
    "/functions/tokentracker-usage-precision?from=2026-04-20&to=2026-04-21&tz=UTC",
  )).json();
  // P06-B2: rows on the window's edges prove records exist, not that the window
  // was collected without gaps — so the axis reports unverifiable, not true.
  assert.equal(inside.totals.coverage.time_range_complete, null);
  assert.equal(inside.totals.coverage.time_range_boundary_covered, true);
  assert.equal(inside.totals.coverage.dimensions_verified, false);
  assert.equal(inside.totals.is_complete, false);
  assert.equal(inside.totals.coverage.observed_from, "2026-04-20");

  const tooEarly = (await call(
    handler,
    "/functions/tokentracker-usage-precision?from=2026-01-01&to=2026-04-21&tz=UTC",
  )).json();
  assert.equal(tooEarly.totals.coverage.time_range_complete, false);
  assert.equal(tooEarly.totals.is_complete, false);
  // Same tokens either way: coverage is a claim, not a re-count.
  assert.equal(tooEarly.totals.measured_tokens, inside.totals.measured_tokens);
});

test("P06-C: a proven-free model reads free, an unpriced one reads unpriced", async () => {
  const queuePath = path.join(tmpHome, "queue.jsonl");
  fs.writeFileSync(
    queuePath,
    `${[
      JSON.stringify(row({ source: "lmstudio", model: "qwen3-coder-30b", total_tokens: 900 })),
      JSON.stringify(row({
        source: "claude",
        model: "totally-unpriced-model-zz",
        hour_start: "2026-04-20T11:00:00.000Z",
        total_tokens: 100,
      })),
    ].join("\n")}\n`,
  );
  const handler = freshHandler(queuePath);
  const payload = (await call(handler, "/functions/tokentracker-usage-precision?from=2026-04-20&to=2026-04-21&tz=UTC")).json();

  const free = payload.by_model.find((m) => m.model === "qwen3-coder-30b");
  assert.equal(free.pricing_status, "free");
  assert.equal(free.cost_precision, "free");
  assert.equal(free.free_tokens, 900);

  const unpriced = payload.by_model.find((m) => m.model === "totally-unpriced-model-zz");
  assert.equal(unpriced.pricing_status, "unpriced");
  assert.equal(unpriced.cost_precision, "unavailable");
  assert.equal(unpriced.unpriced_tokens, 100);

  // Aggregated: one priced-by-nothing class and one free class, never $0 total.
  assert.equal(payload.totals.pricing_status, "partially_unpriced");
  assert.equal(payload.totals.cost_is_partial, true);
  assert.equal(payload.totals.unpriced_tokens, 100);
  assert.equal(payload.totals.free_tokens, 900);
});

test("P06-C: provider-reported cost stays reported, never estimated", async () => {
  const queuePath = path.join(tmpHome, "queue.jsonl");
  fs.writeFileSync(
    queuePath,
    `${JSON.stringify(row({
      source: "grok",
      model: "grok-4",
      total_cost_usd: 2.5,
      total_tokens: 1000,
    }))}\n`,
  );
  const handler = freshHandler(queuePath);
  const payload = (await call(handler, "/functions/tokentracker-usage-precision?from=2026-04-20&to=2026-04-21&tz=UTC")).json();
  assert.equal(payload.totals.cost_precision, "reported");
  assert.equal(payload.totals.cost_source, "provider_reported");
});

test("P06-D: component precision is aggregated separately from the row tag", async () => {
  const queuePath = path.join(tmpHome, "queue.jsonl");
  fs.writeFileSync(
    queuePath,
    `${JSON.stringify(row({
      usage_precision: "reported",
      input_tokens: 300,
      output_tokens: 50,
      total_tokens: 350,
      usage_precision_by_component: { input: "reported", output: "estimated" },
    }))}\n`,
  );
  const handler = freshHandler(queuePath);
  const payload = (await call(handler, "/functions/tokentracker-usage-precision?from=2026-04-20&to=2026-04-21&tz=UTC")).json();

  assert.equal(payload.components.input.tokens, 300);
  assert.equal(payload.components.input.precision, "reported");
  assert.equal(payload.components.input.tagged_rows, 1);
  assert.equal(payload.components.output.tokens, 50);
  assert.equal(payload.components.output.precision, "estimated");
  // A component nobody measured reports unavailable with zero tokens — never a
  // fabricated 0-token measurement.
  assert.equal(payload.components.reasoning.tokens, 0);
  assert.equal(payload.components.reasoning.precision, "unavailable");
  // Component parts add up to the row total, and the total is untouched.
  assert.equal(payload.components.input.tokens + payload.components.output.tokens, payload.totals.measured_tokens);
});

test("P06-D: without component tags every component inherits the row provenance", async () => {
  const queuePath = path.join(tmpHome, "queue.jsonl");
  fs.writeFileSync(
    queuePath,
    `${JSON.stringify(row({ usage_precision: "exact", total_tokens: 120 }))}\n`,
  );
  const handler = freshHandler(queuePath);
  const payload = (await call(handler, "/functions/tokentracker-usage-precision?from=2026-04-20&to=2026-04-21&tz=UTC")).json();
  assert.equal(payload.components.input.precision, "exact");
  assert.equal(payload.components.output.precision, "exact");
  assert.equal(payload.components.input.tagged_rows, 0);
});

test("P06-B: all-time totals include undated history exactly like the summary", async () => {
  const queuePath = path.join(tmpHome, "queue.jsonl");
  const undated = row({
    hour_start: null,
    date_unknown: true,
    total_tokens: 70,
    usage_precision: "estimated",
  });
  fs.writeFileSync(queuePath, `${[JSON.stringify(row({ usage_precision: "exact" })), JSON.stringify(undated)].join("\n")}\n`);
  const handler = freshHandler(queuePath);

  const windowed = (await call(handler, "/functions/tokentracker-usage-precision?from=2026-04-20&to=2026-04-21&tz=UTC")).json();
  assert.equal(windowed.totals.measured_tokens, 120);

  const allTime = (await call(handler, "/functions/tokentracker-usage-precision?from=2026-04-20&to=2026-04-21&tz=UTC&all_time=1")).json();
  assert.equal(allTime.totals.measured_tokens, 190);
  assert.equal(allTime.totals.estimated_tokens, 70);

  const summary = (await call(handler, "/functions/tokentracker-usage-summary?from=2026-04-20&to=2026-04-21&tz=UTC&all_time=1")).json();
  // The split must add up to the exact number the summary shows, or the UI
  // would attach a stale split to a fresh total.
  assert.equal(allTime.totals.measured_tokens, summary.totals.total_tokens);
});