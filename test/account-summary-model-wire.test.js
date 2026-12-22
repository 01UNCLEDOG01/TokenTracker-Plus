"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { createHmac, webcrypto } = require("node:crypto");
const { test } = require("node:test");
const { transformSync } = require("esbuild");

const edgeDir = path.join(__dirname, "..", "dashboard", "edge-patches");
const now = Date.parse("2026-10-03T03:00:00Z");
class FixedDate extends Date {
  constructor(...args) { super(...(args.length ? args : [now])); }
  static now() { return now; }
}

const names = {
  source_names: [null, "", "codex", "deepseek", "lmstudio", "workbuddy", "unsloth", "pi-copilot"],
  model_names: [null, "", "gpt-6.1-sol", "deepseek-v4-pro", "local/x", "auto", '日本語"', "unpriced/local"],
  pricing_tiers: [null, "", "off_peak", "peak"],
};
// Decoders since 2026-11-15 append the trailing cache_observed slot (0 for
// these old-shape rows — the wire packer trims trailing zeros).
const costDims = [
  [null, null, null, "9007199254740993", 2, "3", 0, 0, 0],
  ["", "", "", 1, 2, 3, "0", 0, 0],
  ["codex", "gpt-6.1-sol", "", "1000000", 100000, 3000, 0, 100, 0],
  ["deepseek", "deepseek-v4-pro", "peak", 1000000, 200000, 300000, 0, 0, 0],
  ["deepseek", "deepseek-v4-pro", "off_peak", 1000000, 200000, 300000, 0, 0, 0],
  ["lmstudio", "local/x", null, 10000, 10000, 0, 0, 0, 0],
  ["workbuddy", "auto", null, 123, 45, 67, 0, 0, 0],
  ["unsloth", "unpriced/local", null, 12, 3, 0, 0, 0, 0],
  ["pi-copilot", '日本語"', null, 500, 100, 0, 0, 0, 0],
  ["codex", '日本語"', null, 0, 0, 0, 0, 0, 0],
];
const packedCostDims = [
  [0, 0, 0, "9007199254740993", 2, "3"],
  [1, 1, 1, 1, 2, 3, "0"],
  [2, 2, 1, "1000000", 100000, 3000, 0, 100],
  [3, 3, 3, 1000000, 200000, 300000],
  [3, 3, 2, 1000000, 200000, 300000],
  [4, 4, 0, 10000, 10000],
  [5, 5, 0, 123, 45, 67],
  [6, 7, 0, 12, 3],
  [7, 6, 0, 500, 100],
  [2, 6, 0],
];
const totalKeys = ["total_tokens", "input_tokens", "output_tokens", "cached_input_tokens", "cache_creation_input_tokens", "reasoning_output_tokens", "conversation_count", "active_days"];
const totalValues = ["9007199254740993", "1000000", 200000, "3000", 0, "0", 18, 4];
const fixture = {
  summary: {
    old: {
      cost_dims: costDims,
      day_rollup: [["2026-09-30", "9007199254740993", "11"], ["2026-10-01", 120, 2], ["2026-10-02", "340", 3], ["2026-10-03", 0, "0"]],
      range_totals: Object.fromEntries(totalKeys.map((key, index) => [key, totalValues[index]])),
    },
    wire: { ...names, cost_dims: packedCostDims, day_start: "2026-09-30", day_rollup: [[0, "9007199254740993", "11"], [1, 120, 2], [2, "340", 3], [3, 0, "0"]], range_totals: totalValues },
  },
  "model-breakdown": {
    old: costDims.map((row) => [...row.slice(0, 3), "1000000", ...row.slice(3)]),
    wire: { ...names, dims: packedCostDims.map((row) => [...row.slice(0, 3), "1000000", ...row.slice(3)]) },
  },
};

function loadEdge(endpoint, data, { legacy = false, mutation, reported = [] } = {}) {
  let source = fs.readFileSync(path.join(edgeDir, `tokentracker-account-${endpoint}.ts`), "utf8");
  source = source.replace('import { createClient } from "npm:@insforge/sdk";', "const createClient = __createClient;");
  // Keep the real guard helper in this VM; the transport fixture represents
  // preview membership. Entitlement behavior is tested with PostgreSQL and
  // signed JWTs in cloud-access-database/edges.
  const access = fs.readFileSync(path.join(edgeDir, "cloud/access.ts"), "utf8")
    .replace(/^import type .*;$/m, "").replaceAll("export ", "");
  source = source.replace('import { cloudReadAccess, cloudFailure, cloudHistoryFailure } from "./cloud/access.ts";', access);
  const rpc = endpoint.replaceAll("-", "_");
  const decoder = endpoint === "summary" ? "decodeSummaryWire" : "decodeModelBreakdownWire";
  if (legacy) {
    // Only bypass transport decoding. The unchanged auth, price, timezone,
    // device and output paths run against the previous RPC's original values.
    source = source.replace(`client.database.rpc("account_${rpc}_wire",`, `client.database.rpc("account_${rpc}_compact",`);
    source = source.replace(`const ${endpoint === "summary" ? "value" : "dims"} = ${decoder}(data);`, `const ${endpoint === "summary" ? "value" : "dims"} = data;`);
  }
  if (mutation) source = mutation(source);
  source += `\nexport { ${decoder} as decode };`;
  const code = transformSync(source, { loader: "ts", format: "cjs", target: "es2022" }).code;
  const sharedSrc = fs.readFileSync(path.join(edgeDir, "_shared/account-pricing-components.ts"), "utf8");
  const sharedCode = transformSync(sharedSrc, { loader: "ts", format: "cjs", target: "es2022" }).code;
  const sharedMod = { exports: {} };
  vm.runInNewContext(sharedCode, { module: sharedMod, exports: sharedMod.exports });
  const calls = [];
  const context = {
    module: { exports: {} }, exports: {}, Request, Response, URL, Headers, Date: FixedDate,
    TextEncoder, TextDecoder, Uint8Array, atob, crypto: webcrypto,
    require: (id) => {
      if (id.includes("account-pricing-components")) return sharedMod.exports;
      throw new Error("Unexpected require: " + id);
    },
    Deno: { env: { get: (name) => ({ INSFORGE_BASE_URL: "https://test.invalid", INSFORGE_SERVICE_ROLE_KEY: "test-service-role", JWT_SECRET: "test-jwt-secret" })[name] } },
    __createClient: () => ({ database: {
      from: () => {
        const q = { select: () => q, eq: () => q, in: () => q, order: () => q, range: async () => ({ data: [], error: null }) };
        return q;
      },
      rpc: async (name, args) => {
        if (name === "cloud_account_access") return { data: { ok: true, available_from: null }, error: null };
        if (name === "leaderboard_read_version_token") return { data: { epoch: "wire-epoch", read_seq: 1 }, error: null };
        if (name === "account_trae_pricing_components") return { data: [], error: null };
        if (name === "account_reported_cost_components") return { data: reported, error: null };
        calls.push({ name, args }); return { data, error: null };
      },
    } }),
  };
  context.exports = context.module.exports;
  vm.runInNewContext(code, context);
  return { ...context.module.exports, calls };
}

function authorization() {
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const head = encode({ alg: "HS256", typ: "JWT" });
  const body = encode({ sub: "00000000-0000-4000-8000-000000000001", exp: now / 1000 + 60 });
  const unsigned = `${head}.${body}`;
  return `Bearer ${unsigned}.${createHmac("sha256", "test-jwt-secret").update(unsigned).digest("base64url")}`;
}
const plain = (value) => JSON.parse(JSON.stringify(value));

for (const endpoint of ["summary", "model-breakdown"]) {
  test(`${endpoint} wire restores types, null/empty dimensions, row order and trailing zeros`, () => {
    const edge = loadEdge(endpoint, null);
    assert.deepEqual(plain(edge.decode(fixture[endpoint].wire)), fixture[endpoint].old);
    assert.deepEqual(plain(edge.decode(fixture[endpoint].old)), fixture[endpoint].old,
      "adaptive legacy fallback must not change any field");
    const mutant = loadEdge(endpoint, null, {
      mutation: (source) => source.replace("index < row.length ? row[index] : 0", "index < row.length ? Number(row[index]) : 0"),
    });
    assert.notDeepEqual(plain(mutant.decode(fixture[endpoint].wire)), fixture[endpoint].old,
      "the precision/type fixture must detect accidental numeric coercion");
    const withNull = plain(fixture[endpoint].wire);
    const expected = plain(fixture[endpoint].old);
    const rows = endpoint === "summary" ? withNull.cost_dims : withNull.dims;
    const oldRows = endpoint === "summary" ? expected.cost_dims : expected;
    rows[0][4] = null;
    oldRows[0][4] = null;
    assert.deepEqual(plain(edge.decode(withNull)), expected, "explicit null slots must not become an omitted zero");
  });

  test(`${endpoint} produces identical full HTTP JSON and request scope after transport decoding`, async () => {
    // The legacy breakdown price matcher requires a non-null source. Keep the
    // nullable-dimension transport check above, and use supported price rows.
    const payload = endpoint === "model-breakdown"
      ? { old: fixture[endpoint].old.slice(1), wire: { ...fixture[endpoint].wire, dims: fixture[endpoint].wire.dims.slice(1) } }
      : fixture[endpoint];
    for (const [zone, offset, device] of [
      ["Asia/Singapore", 480, null],
      ["America/Los_Angeles", -420, "00000000-0000-4000-8000-000000000002"],
      ["", -480, "not-a-device"],
    ]) {
      const edge = loadEdge(endpoint, payload.wire);
      const legacy = loadEdge(endpoint, payload.old, { legacy: true });
      const params = new URLSearchParams({ from: "2020-01-01", to: "2026-10-03", tz: zone, tz_offset_minutes: String(offset) });
      if (device) params.set("device_id", device);
      const req = new Request(`https://test.invalid/?${params}`, { headers: { Authorization: authorization() } });
      const [response, previous] = await Promise.all([edge.default(req), legacy.default(req)]);
      assert.equal(response.status, 200);
      assert.equal(response.status, previous.status);
      assert.deepEqual([...response.headers], [...previous.headers]);
      const result = await response.text();
      assert.equal(result, await previous.text());
      assert.equal(edge.calls[0].name, `account_${endpoint.replaceAll("-", "_")}_wire`);
      assert.deepEqual(plain(edge.calls[0].args), plain(legacy.calls[0].args));
      assert.equal(edge.calls[0].args.p_device_id, device === "not-a-device" ? null : device);
      assert.equal(edge.calls[0].args.p_range_from, "2023-10-04", "the existing 1095-day limit stays in effect");
      assert.equal(edge.calls[0].args.p_tz, zone || null);
      if (endpoint === "summary") {
        const body = JSON.parse(result);
        assert.equal(body.rolling.last_7d.to, zone === "Asia/Singapore" ? "2026-10-03" : "2026-10-02");
        assert.ok(body.rolling.last_7d.active_days > 0);
      } else {
        const body = JSON.parse(result);
        const free = body.sources.find((source) => source.source === "lmstudio");
        assert.equal(free.totals.total_cost_usd, "0.000000");
        const peak = body.sources.find((source) => source.source === "deepseek");
        assert.equal(peak.models.length, 1, "pricing tiers still fold into a single display model");
        assert.ok(Number(peak.totals.total_cost_usd) > 0);
      }
      await edge.default(req);
      assert.equal(edge.calls.length, 1, "the existing 30s cache remains intact");
    }
  });

  test(`${endpoint} empty results and adaptive legacy fallback preserve the full response`, async () => {
    const empty = endpoint === "summary"
      ? { cost_dims: [], day_rollup: [], range_totals: Object.fromEntries(totalKeys.map((key) => [key, 0])) }
      : [];
    const emptyWire = endpoint === "summary"
      ? { source_names: [], model_names: [], pricing_tiers: [], cost_dims: [], day_start: null, day_rollup: [], range_totals: totalKeys.map(() => 0) }
      : { source_names: [], model_names: [], pricing_tiers: [], dims: [] };
    for (const data of [empty, emptyWire]) {
      const edge = loadEdge(endpoint, data);
      const legacy = loadEdge(endpoint, empty, { legacy: true });
      assert.deepEqual(plain(edge.decode(data)), empty);
      const req = new Request("https://test.invalid/?from=2026-10-03&to=2026-10-03", { headers: { Authorization: authorization() } });
      const response = await edge.default(req);
      assert.equal(response.status, 200);
      assert.equal(await response.text(), await (await legacy.default(req)).text());
    }
  });

  test(`${endpoint} rejects unauthenticated and forged JWT reads before its wire RPC`, async () => {
    const edge = loadEdge(endpoint, fixture[endpoint].wire);
    for (const header of [undefined, `${authorization().slice(0, -4)}xxxx`]) {
      const req = new Request("https://test.invalid/?from=2026-10-03&to=2026-10-03", { headers: header ? { Authorization: header } : {} });
      assert.equal((await edge.default(req)).status, 401);
    }
    assert.equal(edge.calls.length, 0);
  });
}

test("summary calendar offsets restore leap days, DST boundaries and a year boundary without timezone arithmetic", () => {
  const edge = loadEdge("summary", null);
  const wire = { ...fixture.summary.wire, day_start: "2024-02-28", day_rollup: [0, 1, 2, 11, 12, 307, 308].map((offset) => [offset, "1", 0]) };
  assert.deepEqual(plain(edge.decode(wire).day_rollup),
    ["2024-02-28", "2024-02-29", "2024-03-01", "2024-03-10", "2024-03-11", "2024-12-31", "2025-01-01"].map((day) => [day, "1", 0]));
});

test("summary/model wire migration only adds invoker wrappers with exact compact delegation and adaptive size choice", () => {
  const sql = fs.readFileSync(path.join(__dirname, "..", "migrations", "20261003093000_compact-account-summary-model-wire.sql"), "utf8");
  assert.equal(sql.match(/CREATE OR REPLACE FUNCTION/g).length, 2);
  assert.equal(sql.match(/SECURITY INVOKER/g).length, 2);
  assert.equal(sql.match(/octet_length\(wire::text\) < octet_length\(raw\.j::text\)/g).length, 2);
  assert.equal(sql.match(/last_value\.value <> '0'::jsonb/g).length, 2);
  assert.doesNotMatch(sql, /SECURITY DEFINER|ALTER TABLE|DROP\s|CREATE OR REPLACE FUNCTION public\.account_(summary|model_breakdown)_compact\(/);
  assert.doesNotMatch(sql, /FROM public\.tokentracker_hourly|account_usage_grouped_cached\(/);
  for (const endpoint of ["summary", "model_breakdown"]) {
    assert.match(sql, new RegExp(`SELECT public\\.account_${endpoint}_compact\\(p_user_id, p_device_id, p_from, p_to, p_tz, p_offset_min, p_range_from, p_range_to\\) AS j`));
    assert.match(sql, new RegExp(`REVOKE EXECUTE ON FUNCTION public\\.account_${endpoint}_wire[^;]+FROM PUBLIC, anon, authenticated;`));
    assert.match(sql, new RegExp(`GRANT EXECUTE ON FUNCTION public\\.account_${endpoint}_wire[^;]+TO project_admin;`));
  }
});

// ── Reported cost components across the date-less fold ──────────────────────────
// `account_reported_cost_components` may answer with money-only rows: the folded
// cost under `total_cost_usd` and no reported_*/unreported_* token split. The
// OpenAI official supplement is money-only by contract, and a database still on
// the older money-only RPC shape answers that way for every source (manifest
// step 53 restores the token split for grok/cline/qoder). summary and
// model-breakdown drop the date dimension, so one authoritative model reported
// on two or more days merges two such rows under a single key. On 2026-12-20
// that merge wrote zeros into the split columns and took both hosted endpoints
// down with "account reported cost component token mismatch" for every range
// holding two such days.
const qoderKey = { source: "qoder", model: "qfmodel", pricing_tier: "peak" };
const splitColumns = ["total_tokens", "input_tokens", "output_tokens", "cached_input_tokens", "cache_creation_input_tokens", "reasoning_output_tokens"]
  .flatMap((token) => [`reported_${token}`, `unreported_${token}`]);
const costOnlyReported = [
  { bucket: "2026-10-30", ...qoderKey, total_cost_usd: "1.500000" },
  { bucket: "2026-10-31", ...qoderKey, total_cost_usd: "2.250000" },
];
const splitReported = (dayTwoInput) => [
  { bucket: "2026-10-30", ...qoderKey, total_cost_usd: "1.500000", reported_cost_usd: "1.500000",
    reported_total_tokens: 500, reported_input_tokens: 600, reported_output_tokens: 50,
    unreported_total_tokens: 0, unreported_input_tokens: 0, unreported_output_tokens: 0 },
  { bucket: "2026-10-31", ...qoderKey, total_cost_usd: "2.250000", reported_cost_usd: "2.250000",
    reported_total_tokens: 600, reported_input_tokens: dayTwoInput, reported_output_tokens: 50,
    unreported_total_tokens: 0, unreported_input_tokens: 0, unreported_output_tokens: 0 },
];
const foldFixture = (endpoint) => endpoint === "summary"
  ? {
      cost_dims: [["qoder", "qfmodel", "peak", 1000, 100, 0, 0, 0, 0]],
      day_rollup: [["2026-10-30", 500, 1], ["2026-10-31", 600, 1]],
      range_totals: Object.fromEntries(totalKeys.map((key) => [key, { total_tokens: 1100, input_tokens: 1000, output_tokens: 100, conversation_count: 2, active_days: 2 }[key] || 0])),
    }
  : [["qoder", "qfmodel", "peak", 1100, 1000, 100, 0, 0, 0, 0]];
const foldRequest = () => new Request("https://test.invalid/?from=2026-10-30&to=2026-10-31&tz_offset_minutes=480", { headers: { Authorization: authorization() } });
const foldCost = (endpoint, body) => endpoint === "summary"
  ? body.totals.total_cost_usd
  : body.sources.find((source) => source.source === "qoder").totals.total_cost_usd;

for (const endpoint of ["summary", "model-breakdown"]) {
  test(`${endpoint} serves a money-only reported component spanning two days and prices its full money`, async () => {
    const edge = loadEdge(endpoint, foldFixture(endpoint), { reported: costOnlyReported });
    const response = await edge.default(foldRequest());
    assert.equal(response.status, 200);
    const body = JSON.parse(await response.text());
    assert.equal(foldCost(endpoint, body), "3.750000", "both days' reported money, not a dropped 0");
    if (endpoint === "summary") assert.equal(body.totals.total_tokens, 1100);
    else assert.equal(body.sources.find((source) => source.source === "qoder").totals.total_tokens, 1100);
  });

  test(`${endpoint} still merges split-bearing reported components and still fails a real token mismatch closed`, async () => {
    const covered = loadEdge(endpoint, foldFixture(endpoint), { reported: splitReported(400) });
    const ok = await covered.default(foldRequest());
    assert.equal(ok.status, 200);
    assert.equal(foldCost(endpoint, JSON.parse(await ok.text())), "3.750000");

    const broken = loadEdge(endpoint, foldFixture(endpoint), { reported: splitReported(300) });
    await assert.rejects(broken.default(foldRequest()), /token mismatch for \u001fqoder\u001fqfmodel\u001fpeak/,
      "a split that does not reconcile is a real inconsistency and keeps failing closed");
  });
}

function loadShared() {
  const sharedCode = transformSync(
    fs.readFileSync(path.join(edgeDir, "_shared/account-pricing-components.ts"), "utf8"),
    { loader: "ts", format: "cjs", target: "es2022" },
  ).code;
  const sharedMod = { exports: {} };
  vm.runInNewContext(sharedCode, { module: sharedMod, exports: sharedMod.exports });
  return sharedMod.exports;
}

test("a merged reported entry carries a token split only when every contributing day does", () => {
  const shared = loadShared();
  const key = shared.componentKey("", qoderKey.source, qoderKey.model, qoderKey.pricing_tier);
  const deps = { computeRowCost: () => 0, getRowPricing: () => ({}) };
  const row = { total_tokens: 0, input_tokens: 1000, output_tokens: 100 };

  const costOnly = shared.reportedCostsByKey(costOnlyReported, false);
  assert.equal(costOnly.size, 1, "two days of one model fold into one entry");
  const merged = costOnly.get(key);
  assert.equal(merged.carried_cost_usd, 3.75);
  assert.equal(merged.reported_cost_usd, undefined);
  for (const column of splitColumns) {
    assert.equal(merged[column], undefined, `${column} must not be invented as a split`);
  }
  assert.equal(shared.reportedOrEstimated(row, key, costOnly, deps, { checkTotalTokens: false }), 3.75);

  const split = shared.reportedCostsByKey(splitReported(400), false).get(key);
  assert.equal(split.reported_cost_usd, 3.75);
  assert.equal(split.reported_input_tokens, 1000, "split columns keep summing when every day reports them");

  // Whichever day carries the split, a money-only contributor keeps the merged entry money-only.
  for (const rows of [[splitReported(400)[0], costOnlyReported[1]], [costOnlyReported[0], splitReported(400)[1]]]) {
    const mixed = shared.reportedCostsByKey(rows, false).get(key);
    assert.equal(mixed.reported_input_tokens, undefined, "a money-only day keeps the merged entry money-only");
    assert.equal(mixed.unreported_output_tokens, undefined);
    assert.equal(mixed.carried_cost_usd, 3.75);
    assert.equal(shared.reportedOrEstimated(row, key, new Map([[key, mixed]]), deps, { checkTotalTokens: false }), 3.75);
  }

  assert.throws(() => shared.reportedOrEstimated(row, key, shared.reportedCostsByKey(splitReported(300), false), deps, { checkTotalTokens: false }),
    /token mismatch/);
  // A split-bearing entry is priced from `reported_cost_usd`; the carried money is never added on top.
  assert.equal(shared.reportedCostForRow(row, { ...split, carried_cost_usd: 99 }, deps), 3.75);
  // Whichever column carries it, negative reported money is never accepted.
  const negative = shared.reportedCostsByKey([{ ...costOnlyReported[0], total_cost_usd: "-1.000000" }], false);
  assert.throws(() => shared.reportedOrEstimated(row, key, negative, deps, { checkTotalTokens: false }), /token mismatch/);
});

test("the coverage gate counts a money-only component's carried money; OpenAI stays outside it", () => {
  const shared = loadShared();
  const key = shared.componentKey("", qoderKey.source, qoderKey.model, qoderKey.pricing_tier);
  const reported = shared.reportedCostsByKey(costOnlyReported, false);
  // A money-only authoritative component without a main row would drop its
  // real reported money silently; the gate must fail closed for it too.
  assert.throws(() => shared.assertReportedComponentsCovered(new Set(), reported, false),
    /missing authoritative reported component/);
  assert.doesNotThrow(() => shared.assertReportedComponentsCovered(new Set([key]), reported, false));

  const openaiKey = shared.componentKey("", "openai", "OpenAI", "peak");
  const openai = shared.reportedCostsByKey([{ bucket: "2026-10-30", source: "openai", model: "OpenAI", pricing_tier: "peak", total_cost_usd: "7.250000" }], false);
  // The supplement is accounted for through reportedCostOrZero on its matching row, not through this gate.
  assert.doesNotThrow(() => shared.assertReportedComponentsCovered(new Set(), openai, false));
  assert.equal(shared.reportedCostOrZero({}, openaiKey, openai, {}), 7.25);
});

// The wire of step 53: a split-bearing authoritative row also repeats its
// reported money under `total_cost_usd`. It must price once, from the split.
test("a split-bearing row that also carries total_cost_usd prices from its reported cost only", () => {
  const shared = loadShared();
  const key = shared.componentKey("", qoderKey.source, qoderKey.model, qoderKey.pricing_tier);
  const deps = { computeRowCost: () => 0, getRowPricing: () => ({}) };
  const row = { total_tokens: 0, input_tokens: 1000, output_tokens: 100 };
  const reported = shared.reportedCostsByKey(splitReported(400), false);
  assert.equal(reported.get(key).carried_cost_usd, 3.75);
  assert.equal(shared.reportedOrEstimated(row, key, reported, deps, { checkTotalTokens: false }), 3.75,
    "the money repeated under total_cost_usd is not added to reported_cost_usd");
});

// A token residual between a TRAE compact row and its pricing component (cache
// epoch drift between the two RPCs) must not fail the request: the cost comes
// from the component, and no row is dropped.
test("a TRAE token residual between the compact row and its pricing component never fails the read", () => {
  const shared = loadShared();
  const row = { bucket: "2026-10-30", source: "trae-cn", model: "deepseek-v4.1-flash", pricing_tier: "peak",
    total_tokens: 900, input_tokens: 900, output_tokens: 0, cached_input_tokens: 0, cache_creation_input_tokens: 0, reasoning_output_tokens: 0 };
  const component = { ...row, total_tokens: 1000, input_tokens: 1000, fold_class: "measured",
    cache_observed_input_tokens: 1000, eligible_fold_input_tokens: 1000, total_cost_usd: 0.5 };
  const priced = [];
  const deps = { computeRowCost: (r) => { priced.push(r.input_tokens); return Number(r.input_tokens) * 0.001; }, getRowPricing: () => ({}) };
  const cost = shared.componentCostForRow(row, {}, shared.componentsByKey([component]), deps);
  assert.equal(cost, 1, "priced from the component's 1000 tokens, not the row's 900");
  assert.deepEqual(priced, [1000]);
});

// Two-tier TRAE cache fold in shared account-pricing-components.ts (owner ruling 2026-12-22):
// own-model measured evidence wins verbatim; without it, fall back straight to
// the 90% community norm (never the edition median or the uncached ceiling).
test("foldTraeComponentCost applies the two-tier rule (own model evidence, else 90% community fallback)", () => {
  const shared = loadShared();
  const kimiPricing = { input: 2, output: 10, cache_read: 0.2, cache_write: 2 };
  const deps = {
    getRowPricing: () => kimiPricing,
    computeRowCost: (r) => (
      (Number(r.input_tokens) || 0) * kimiPricing.input +
      (Number(r.output_tokens) || 0) * kimiPricing.output +
      (Number(r.cached_input_tokens) || 0) * kimiPricing.cache_read
    ) / 1_000_000,
  };
  const row = {
    bucket: "2026-12-22", source: "trae-cn", model: "kimi-k3.1-pro", pricing_tier: "peak",
    total_tokens: 1_000_000, input_tokens: 1_000_000, output_tokens: 0,
    cached_input_tokens: 0, cache_creation_input_tokens: 0, reasoning_output_tokens: 0,
  };
  const component = {
    ...row, fold_class: "unmeasured",
    cache_observed_input_tokens: 0, eligible_fold_input_tokens: 1_000_000, total_cost_usd: 0,
  };
  const ceiling = 2; // 1M * $2/M
  const discount = 0.2 / 2; // 0.1

  // 1) Empty evidence -> 90% community norm (foldFactor = 0.1 + 0.9*0.1 = 0.19)
  const emptyCost = shared.foldTraeComponentCost(row, ceiling, {}, 1_000_000, deps);
  assert.ok(Math.abs(emptyCost - ceiling * 0.19) < 1e-9, `empty evidence ${emptyCost} != ${ceiling * 0.19}`);
  const viaComponentEmpty = shared.componentCostForRow(row, {}, shared.componentsByKey([component]), deps);
  assert.ok(Math.abs(viaComponentEmpty - ceiling * 0.19) < 1e-9,
    `componentCostForRow empty evidence ${viaComponentEmpty} != ${ceiling * 0.19}`);

  // 2) Edition recognizedRate for another model is ignored for unseen model (still 90%)
  const otherModelEvidence = {
    "trae-cn": { byModel: { "deepseek-v4.1-flash": { hits: 20, volume: 100 } }, recognizedRate: 0.2 },
  };
  const unseenCost = shared.foldTraeComponentCost(row, ceiling, otherModelEvidence, 1_000_000, deps);
  assert.ok(Math.abs(unseenCost - ceiling * 0.19) < 1e-9,
    `unseen model must ignore edition recognizedRate: ${unseenCost} != ${ceiling * 0.19}`);

  // 3) Own-model evidence wins verbatim (84% -> foldFactor = 0.16 + 0.84*0.1 = 0.244)
  const ownEvidence = {
    "trae-cn": { byModel: { "kimi-k3.1-pro": { hits: 84, volume: 100 } }, recognizedRate: 0.5 },
  };
  const expectedOwn = ceiling * ((1 - 0.84) + 0.84 * discount);
  const ownCost = shared.foldTraeComponentCost(row, ceiling, ownEvidence, 1_000_000, deps);
  assert.ok(Math.abs(ownCost - expectedOwn) < 1e-9, `own evidence ${ownCost} != ${expectedOwn}`);
});
