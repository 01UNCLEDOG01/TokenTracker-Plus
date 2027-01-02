"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const path = require("node:path");
const { validRange, projectUsage, makeOverview } = require("../src/lib/nectarlet/overview");
const { handleOverview } = require("../src/lib/nectarlet/route");
const { createLocalApiHandler } = require("../src/lib/local-api");

const day = "2026-12-01";
const range = { from: day, to: day };
const row = { source: "codex", hour_start: day + "T15:00:00Z", model: "model",
  total_tokens: 120, input_tokens: 100, output_tokens: 20, billable_total_tokens: 120 };
const options = {
  ...range, dayFor: (r) => r.hour_start.slice(0, 10), hourFor: (r) => Number(r.hour_start.slice(11, 13)),
  priceInfo: (model, { source }) => source === "local" ? { source: "local_inference", status: "free" }
    : source === "sub" ? { source: "subscription", status: "free" }
    : { source: "model", status: model === "unknown" ? "unpriced" : "priced" },
  reportsCost: (source) => source === "vendor",
  displayModel: (_, model) => model,
  priceRow: (r) => r.source === "local" || r.source === "sub" ? 0 : (r.total_cost_usd || r.input_tokens * .01),
};

test("zero, missing price, subscription, local inference and actual free usage are distinct", async () => {
  const entries = await projectUsage({ ...options, rows: [
    row, { ...row, total_cost_usd: 0 }, { ...row, source: "local" }, { ...row, source: "sub" },
    { ...row, model: "unknown" }, { ...row, is_free: true }, { ...row, is_free: "false" },
    { ...row, source: "vendor", total_cost_usd: 4 }, { ...row, usage_retracted: true, total_tokens: 0 },
    { ...row, date_unknown: true, hour_start: null }, { ...row, hour_start: "2026-12-02T00:00:00Z" },
  ] });
  assert.equal(entries.length, 6);
  const entry = (source) => entries.find((e) => e.source === source);
  assert.equal(entry("codex").buckets, 3);
  assert.equal(entry("codex").funding, "unknown");
  assert.equal(entry("local").funding, "self");
  assert.equal(entry("sub").funding, "subscription");
  assert.equal(entry("sub").basis, "comparable");
  assert.equal(entry("sub").referenceUsd, 1);
  assert.equal(entry("vendor").reportedUsd, 4);
  assert.equal(entry("vendor").referenceUsd, 1);
  assert.equal(entries.find((e) => e.basis === "unpriced").referenceUsd, null);
  assert.equal(entries.filter((e) => e.funding === "free").reduce((n, e) => n + e.tokens, 0), 120);
});

test("five-class funding follows declared evidence and keeps conflicts unknown", async () => {
  const entries = await projectUsage({ ...options, rows: [
    { ...row, source: "metered", funding_evidence: ["metered_billing"] },
    { ...row, source: "named", funding_evidence: ["codex"] },
    { ...row, source: "clash", funding_evidence: ["metered_billing", "subscription_coverage"] },
    { ...row, source: "sub", is_free: true },
    { ...row, source: "local", funding_evidence: ["free_grant"] },
  ] });
  const fundingOf = (source) => entries.find((e) => e.source === source)?.funding;
  assert.equal(fundingOf("metered"), "api", "an explicit metered_billing claim is attributed");
  assert.equal(fundingOf("named"), "unknown", "a software name is not funding evidence");
  assert.equal(fundingOf("clash"), "unknown", "conflicting evidence is not resolved by picking a winner");
  assert.equal(fundingOf("sub"), "unknown", "subscription pricing plus a free marker disagrees");
  assert.equal(fundingOf("local"), "unknown", "local inference plus a free marker disagrees");
});

test("range and official supplements do not invent a model, price, hour or local session", () => {
  assert.ok(validRange(day, "2026-12-31"));
  for (const bounds of [["2026-02-29", day], [day, "2027-01-01"], [day, "2026-11-30"], [day, null]]) {
    assert.equal(validRange(...bounds), false);
  }
  const items = [];
  const result = makeOverview({ ...range, entries: items, supplements: new Map([[day, 40n], ["2026-12-02", 5n]]),
    supplementCosts: new Map(), revision: 7, excludedSources: [] });
  assert.equal(items.length, 0);
  assert.equal(result.items.length, 1);
  const [entry] = result.items;
  assert.equal(entry.tokens, 40);
  assert.equal(entry.referenceUsd, null);
  assert.equal(entry.model, null);
  assert.equal(entry.basis, "official");
  assert.equal(entry.hour, undefined);
  assert.equal(entry.requests, undefined);
  assert.throws(() => makeOverview({ ...range, entries: items,
    supplements: new Map([[day, 9007199254740993n]]), supplementCosts: new Map() }), RangeError);
});

function client(handler) {
  return async (path, extra = {}) => {
    const url = new URL(path, "http://127.0.0.1:7680");
    const req = { method: "GET", url: url.pathname + url.search, headers: { host: url.host }, ...extra };
    let status, body;
    const res = {
      setHeader() {}, writeHead(s) { status = s; }, end(value) { body = JSON.parse(String(value)); },
    };
    await handler(req, res, url);
    return { status, body };
  };
}

const uri = "/functions/tokentracker-nectarlet?from=" + day + "&to=" + day;

test("a price or queue change never produces a mixed response or unbounded retry", async () => {
  let revision = 1, reads = 0, changing = false;
  const query = client((req, res, url) => handleOverview({
    ...options, req, res, url, json: (r, body, status = 200) => { r.writeHead(status); r.end(JSON.stringify(body)); },
    hasAllowedLoopbackOrigin: () => true, getTimeZoneContext: () => ({}),
    rowDayKey: options.dayFor, rowHour: options.hourFor, revision: () => revision, signature: () => "one",
    readRows: async () => {
      reads++;
      if (changing || reads === 1) revision++;
      return { scope: "personal", rows: [row], excludedSources: [] };
    },
    readSupplement: () => ({ supplements: new Map(), supplementCosts: new Map() }),
  }));
  const success = await query(uri);
  assert.equal(success.status, 200);
  assert.equal(success.body.revision, 2);
  assert.equal(reads, 2);
  changing = true;
  assert.equal((await query(uri)).status, 503);
  assert.equal(reads, 4);
});

test("the real handler scopes local rows and writes nothing to the queue", async (t) => {
  const fs = require("node:fs");
  const dir = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "tt-nectarlet-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const queuePath = path.join(dir, "queue.jsonl");
  const raw = [{ ...row, model: "gpt-5", private_field: "never-return-this" },
    { ...row, source: "cursor" }, { ...row, source: "openai" }];
  const saved = raw.map((r) => JSON.stringify(r) + "\n").join("");
  fs.writeFileSync(queuePath, saved);
  let supplements = 0;
  const query = client(createLocalApiHandler({
    queuePath, trackerDataDir: dir,
    officialAccountService: { getSupplementView() {
      supplements++;
      return { status: "computed", workspace_scope_key: "private-workspace", supplement_tokens: "40",
        official_window: range, days: [{ date: day, supplement_tokens: "40" }] };
    } },
  }));
  const resp = await query(uri + "&tz=Asia%2FShanghai");
  assert.equal(resp.status, 200);
  assert.equal(resp.body.scope, "personal");
  assert.deepEqual(resp.body.excludedSources.map((r) => r.source), ["cursor"]);
  assert.equal(resp.body.items.reduce((n, e) => n + e.tokens, 0), 160);
  assert.equal(resp.body.items.find((e) => e.model)?.hour, 23);
  assert.doesNotMatch(JSON.stringify(resp.body), /never-return-this|private-workspace/);
  assert.equal(supplements, 1);
  for (const suffix of ["&scope=all", "&include_account_level=1", "&account=1"]) {
    assert.equal((await query(uri + suffix)).status, 400);
  }
  assert.equal((await query(uri, { method: "POST" })).status, 405);
  assert.equal((await query(uri, { headers: { "sec-fetch-site": "cross-site" } })).status, 403);
  assert.equal(fs.readFileSync(queuePath, "utf8"), saved);
});

test("malformed or negative counts are isolated without aborting the overview", async () => {
  const entries = await projectUsage({ ...options, rows: [
    row,
    { ...row, total_tokens: -5 },
    { ...row, total_tokens: "not-a-number" },
    { ...row, total_tokens: 1.5 },
    { ...row, input_tokens: -1 },
  ] });
  assert.equal(entries.skippedRows, 4, "four invalid rows must be isolated, not thrown");
  assert.equal(entries.reduce((n, e) => n + e.tokens, 0), 120, "only the valid row contributes");
  const overview = makeOverview({ ...range, entries, supplements: new Map(),
    supplementCosts: new Map(), revision: 1, excludedSources: [] });
  assert.equal(overview.skippedRows, 4);
  assert.equal(overview.items.reduce((n, e) => n + e.tokens, 0), 120);
});

test("a row with a valid total but an invalid component leaves no empty bucket", async () => {
  const entries = await projectUsage({ ...options, rows: [
    { ...row, total_tokens: 1, input_tokens: -1 },
  ] });
  assert.equal(entries.skippedRows, 1);
  assert.equal(entries.length, 0, "no zero-bucket group may survive an isolated row");
});

test("five dimensions are independent, cross-checkable and never double count", () => {
  const entries = [
    { day, source: "codex", model: "a", funding: "free", basis: "model", tokens: 100, requests: 2,
      referenceUsd: 5, reportedUsd: null, reportedCny: null, credits: null, partial: false },
    { day, source: "sub", model: "b", funding: "subscription", basis: "comparable", tokens: 200, requests: 1,
      referenceUsd: 10, reportedUsd: null, reportedCny: null, credits: null, partial: false },
    { day, source: "vendor", model: "c", funding: "api", basis: "model", tokens: 50, requests: 1,
      referenceUsd: 2, reportedUsd: 3, reportedCny: 21, credits: null, partial: false },
    { day, source: "local", model: "d", funding: "self", basis: "unpriced", tokens: 40, requests: 0,
      referenceUsd: null, reportedUsd: null, reportedCny: null, credits: null, partial: true },
  ];
  const result = makeOverview({ ...range, entries, supplements: new Map(), supplementCosts: new Map(),
    revision: 1, excludedSources: [] });
  const d = result.dimensions;
  assert.equal(d.scope, "response-window", "dimensions summarize the whole response window, not a narrowed selection");
  assert.equal(d.entitlement.included, false, "quota is not inferred from usage");
  assert.equal(d.usage.tokens, 390, "usage is the single sum of all funding sources");
  assert.equal(d.usage.requests, 4);
  assert.deepEqual(d.attribution, { free: 100, subscription: 200, api: 50, self: 40, unknown: 0 });
  assert.equal(Object.values(d.attribution).reduce((a, b) => a + b, 0), d.usage.tokens, "attribution partitions usage exactly");
  assert.equal(d.value.referenceUsd, 17, "reference value sums only priced items");
  assert.equal(d.value.unpricedTokens, 40, "unpriced tokens stay unpriced, never forced to 0");
  assert.equal(d.value.partial, true);
  assert.equal(d.outlay.reportedUsd, 3);
  assert.equal(d.outlay.reportedCny, 21);
  assert.equal(d.outlay.isReceipt, false, "provider-reported spend is not a payment receipt");
});
