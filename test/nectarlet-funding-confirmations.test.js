"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { setConfirmation, readConfirmations, confirmationsPath } = require("../src/lib/nectarlet/funding-store");
const { createFundingHandler } = require("../src/lib/nectarlet/funding-http");
const { projectUsage } = require("../src/lib/nectarlet/overview");
const { handleOverview } = require("../src/lib/nectarlet/route");

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-funding-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("owner confirmation is stored with its basis and can be cleared", (t) => {
  const trackerDir = tempDir(t);
  const saved = setConfirmation("my-source", "api", { trackerDir, at: "2027-01-02T10:00:00.000Z" });
  assert.deepEqual(saved, { "my-source": { funding: "api", confirmed_at: "2027-01-02T10:00:00.000Z" } });
  assert.deepEqual(readConfirmations({ trackerDir }), saved);
  const raw = fs.readFileSync(confirmationsPath({ trackerDir }), "utf8");
  assert.doesNotMatch(raw, /password|token|cookie|secret/i);
  assert.throws(() => setConfirmation("bad source", "api", { trackerDir }), /invalid_source/);
  assert.throws(() => setConfirmation("my-source", "guessing", { trackerDir }), /invalid_funding/);
  const cleared = setConfirmation("my-source", "unknown", { trackerDir });
  assert.deepEqual(cleared, {});
});

test("funding HTTP requires same-origin action header and validates input", async (t) => {
  const trackerDir = tempDir(t);
  const handler = createFundingHandler({ trackerDir, now: () => Date.parse("2027-01-02T10:00:00Z") });
  const url = new URL("http://127.0.0.1:7680/functions/tokentracker-funding");
  const headers = {
    host: "127.0.0.1:7680", origin: "http://127.0.0.1:7680",
    "x-nectarlet-action": "funding", "content-type": "application/json", "sec-fetch-site": "same-origin",
  };
  const call = async (method, reqHeaders, body, search = "") => {
    const out = {};
    const req = {
      method, headers: reqHeaders,
      async *[Symbol.asyncIterator]() { if (body != null) yield Buffer.from(JSON.stringify(body)); },
    };
    await handler(req, {
      writeHead(status, h) { out.status = status; out.headers = h; },
      end(value) { out.body = JSON.parse(String(value)); },
    }, new URL(url.href + search));
    return out;
  };

  assert.equal((await call("GET", { host: "127.0.0.1:7680" })).body.confirmations && typeof (await call("GET", { host: "127.0.0.1:7680" })).body.confirmations, "object");
  assert.equal((await call("POST", { ...headers, origin: "http://127.0.0.1:1" }, { source: "s", funding: "api" })).status, 403);
  assert.equal((await call("POST", { ...headers, "x-nectarlet-action": "other" }, { source: "s", funding: "api" })).status, 403);
  assert.equal((await call("POST", { ...headers, "content-type": "text/plain" }, { source: "s", funding: "api" })).status, 400);
  const confirmed = await call("POST", headers, { action: "confirm", source: "my-source", funding: "self" });
  assert.equal(confirmed.status, 200);
  assert.deepEqual(confirmed.body.confirmations, { "my-source": { funding: "self", confirmed_at: "2027-01-02T10:00:00.000Z" } });
  const cleared = await call("POST", headers, { action: "clear", source: "my-source" });
  assert.deepEqual(cleared.body.confirmations, {});
  assert.equal((await call("POST", headers, { source: "x", funding: "nonsense" })).status, 400);
});

const day = "2026-12-01";
const row = {
  source: "my-source", hour_start: `${day}T15:00:00Z`, model: "model",
  total_tokens: 120, input_tokens: 100, output_tokens: 20, billable_total_tokens: 120,
};
const baseOptions = {
  from: day, to: day,
  dayFor: (r) => r.hour_start.slice(0, 10), hourFor: (r) => Number(r.hour_start.slice(11, 13)),
  priceInfo: () => ({ source: "model", status: "priced" }),
  reportsCost: () => true,
  displayModel: (_, model) => model,
  priceRow: (r) => r.input_tokens * 0.01 + (r.total_cost_usd || 0) * 0,
};

test("owner confirmation settles attribution, records its basis and never merges the value axes", async () => {
  const entries = await projectUsage({
    ...baseOptions,
    rows: [{ ...row, total_cost_usd: 3 }],
    confirmations: { "my-source": { funding: "api", confirmed_at: "2027-01-02T10:00:00.000Z" } },
  });
  assert.equal(entries.length, 1);
  const entry = entries[0];
  assert.equal(entry.funding, "api");
  assert.equal(entry.fundingOrigin, "user_confirmed");
  assert.deepEqual(entry.fundingBasis, ["metered_billing"]);
  // Reference value and provider-reported outlay stay independent axes.
  assert.equal(entry.referenceUsd, 1);
  assert.equal(entry.reportedUsd, 3);

  const unknown = await projectUsage({ ...baseOptions, rows: [{ ...row, total_cost_usd: 3 }] });
  assert.equal(unknown[0].funding, "unknown");
  assert.equal(unknown[0].fundingOrigin, "none");
  assert.deepEqual(unknown[0].fundingBasis, []);
  // A machine-evidence attribution also records its basis.
  const local = await projectUsage({
    ...baseOptions,
    priceInfo: () => ({ source: "local_inference", status: "free" }),
    rows: [{ ...row, source: "lmstudio" }],
  });
  assert.equal(local[0].funding, "self");
  assert.equal(local[0].fundingOrigin, "evidence");
  assert.deepEqual(local[0].fundingBasis, ["local_runtime"]);
});

test("the overview route reads confirmations per request", async () => {
  let confirmations = {};
  const urlObj = new URL("http://127.0.0.1:7680/functions/tokentracker-nectarlet?from=" + day + "&to=" + day);
  const run = async () => {
    const out = {};
    await handleOverview({
      ...baseOptions,
      req: { method: "GET", url: urlObj.pathname + urlObj.search, headers: { host: urlObj.host } },
      res: {
        writeHead(status) { out.status = status; },
        end(value) { out.body = JSON.parse(String(value)); },
      },
      url: urlObj,
      json: (res, body, status = 200) => { res.writeHead(status); res.end(JSON.stringify(body)); },
      hasAllowedLoopbackOrigin: () => true,
      getTimeZoneContext: () => ({}),
      rowDayKey: baseOptions.dayFor, rowHour: baseOptions.hourFor,
      revision: () => 1, signature: () => "one",
      readRows: async () => ({ scope: "personal", rows: [{ ...row }], excludedSources: [] }),
      readSupplement: () => ({ supplements: new Map(), supplementCosts: new Map() }),
      readConfirmations: () => confirmations,
    });
    return out;
  };
  const before = await run();
  assert.equal(before.status, 200);
  assert.equal(before.body.items[0].funding, "unknown");
  confirmations = { "my-source": { funding: "subscription", confirmed_at: "2027-01-02T10:00:00.000Z" } };
  const after = await run();
  assert.equal(after.status, 200);
  assert.equal(after.body.items[0].funding, "subscription");
  assert.equal(after.body.items[0].fundingOrigin, "user_confirmed");
  assert.equal(after.body.dimensions.attribution.subscription, 120);
});
