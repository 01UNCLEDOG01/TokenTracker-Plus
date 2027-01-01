"use strict";

// Gemini 3.8 Flash doubles on 2027-01-01 (Google: "through December 31, 2026" /
// "starting January 1, 2027", no timezone). Records are priced with the step in
// force on their own usage day on BOTH sides: local pricing reads the row's
// own timestamp in its local calendar; cloud pricing reads `pricing_day` (set
// by the era split for day-folded wires) or the day part of `bucket`, and a row
// with no usable day keeps the base rate. The expected numbers below are the
// official list prices, not values read back from the table under test.

const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { transformSync } = require("esbuild");
const { test } = require("node:test");
const assert = require("node:assert");
const curated = require("../src/lib/pricing/curated-overrides.json");
const local = require("../src/lib/pricing");

const ROOT = path.join(__dirname, "..");
const EDGE_DIR = "dashboard/edge-patches";
const CANONICAL = "tokentracker-leaderboard-refresh.ts";
const MIRRORS = [
  "tokentracker-account-daily.ts",
  "tokentracker-account-summary.ts",
  "tokentracker-account-model-breakdown.ts",
  "tokentracker-account-heatmap.ts",
  "tokentracker-leaderboard-profile.ts",
  "tokentracker-account-monthly.ts",
  "tokentracker-account-hourly.ts",
];
const ALL_EDGES = [CANONICAL, ...MIRRORS];

const OLD = { input: 0.75, output: 3.75, cache_read: 0.075 };
const NEW = { input: 1.5, output: 7.5, cache_read: 0.15 };
const STORAGE_OLD = 0.5;
const STORAGE_NEW = 1;
const TOKENS = {
  source: "antigravity",
  model: "gemini-3.8-flash",
  input_tokens: 1e6,
  output_tokens: 1e6,
  cached_input_tokens: 1e6,
  cache_creation_input_tokens: 0,
  reasoning_output_tokens: 0,
};
const OLD_COST = OLD.input + OLD.output + OLD.cache_read * 1; // 4.575
const NEW_COST = NEW.input + NEW.output + NEW.cache_read; // 9.15

function readEdge(name) {
  return fs.readFileSync(path.join(ROOT, EDGE_DIR, name), "utf8");
}

const BLOCK_RE =
  /const MODEL_PRICING[\s\S]*?\nfunction getModelPricing\(model: string(?:, source = "")?\) \{[\s\S]*?\n\}/;
const ROW_PRICING_RE = /\nfunction getRowPricing\([\s\S]*?\n\}/;

function edgeCostFn(name) {
  const source = readEdge(name);
  const allowlist = source.match(/const SOURCES_WITH_AUTHORITATIVE_COST = new Set\([^;]+\);/);
  const block = source.match(BLOCK_RE);
  const rowPricing = source.match(ROW_PRICING_RE);
  assert.ok(allowlist && block && rowPricing, `${name}: pricing harness pieces exist`);
  // The canonical pricing block runs from MODEL_PRICING through
  // getModelPricing; depending on the file's layout the dated helpers sit
  // inside it (between MODEL_PRICING and getModelPricing) or are extracted on
  // their own. Add them only when the block does not already carry them.
  let helpers = "";
  if (!block[0].includes("const DATED_PRICING")) {
    const dated = source.match(/const DATED_PRICING[\s\S]*?\nfunction getModelPricing\(model: string/);
    assert.ok(dated, `${name}: DATED_PRICING helpers exist`);
    helpers = dated[0].slice(0, dated[0].lastIndexOf("function getModelPricing"));
  }
  let costFunction = source.match(/\nfunction computeRowCost\([\s\S]*?\n\}/)?.[0];
  if (!costFunction) {
    assert.equal(name, "tokentracker-account-model-breakdown.ts");
    const costBlock = source.match(/    const unslothUnpriced = src === "unsloth"[\s\S]*?1_000_000;/);
    assert.ok(costBlock, "model breakdown per-row cost block exists");
    costFunction = `function computeRowCost(row) {
      const src = row.source || "unknown";
      const mdl = String(row.model || "unknown").trim() || "unknown";
      const ma = { totalCostUsd: 0 };
      ${costBlock[0]}
      return ma.totalCostUsd;
    }`;
  }
  const { code } = transformSync([
    allowlist[0], helpers, block[0], rowPricing[0], costFunction,
  ].join("\n"), { loader: "ts", target: "es2020" });
  return vm.runInNewContext(`${code}\n({ getRowPricing, computeRowCost, getModelPricing, DATED_PRICING });`);
}

test("curated entry pins the official before/after rates independently of the pricing code", () => {
  const entry = curated.exact["gemini-3.8-flash"];
  assert.ok(entry, "gemini-3.8-flash curated entry exists");
  assert.equal(entry.input, OLD.input);
  assert.equal(entry.output, OLD.output);
  assert.equal(entry.cache_read, OLD.cache_read);
  assert.equal(entry.cache_write, 0);
  assert.equal(entry.cache_storage_per_mtok_hour, STORAGE_OLD);
  assert.deepEqual(entry.dated_pricing, [{
    effective_from: "2027-01-01",
    input: NEW.input,
    output: NEW.output,
    cache_read: NEW.cache_read,
    cache_write: 0,
    cache_storage_per_mtok_hour: STORAGE_NEW,
  }]);
});

test("local getRowPricing picks the step from the row's own local calendar day", () => {
  // Local wall-clock ISO strings (no Z) are that same local day in any TZ.
  const oldRow = local.getRowPricing({ model: "gemini-3.8-flash", source: "antigravity", hour_start: "2026-12-31T12:00:00" });
  const newRow = local.getRowPricing({ model: "gemini-3.8-flash", source: "antigravity", hour_start: "2027-01-01T12:00:00" });
  for (const [key, expected] of Object.entries(OLD)) assert.equal(oldRow[key], expected, `old ${key}`);
  for (const [key, expected] of Object.entries(NEW)) assert.equal(newRow[key], expected, `new ${key}`);

  // Last millisecond of 2026 and first millisecond of 2027 in the host's local
  // calendar: the boundary is the local day, whichever timezone the host uses.
  const midnight = new Date(2027, 0, 1, 0, 0, 0, 0).getTime();
  const before = local.getRowPricing({ model: "gemini-3.8-flash", hour_start: new Date(midnight - 1).toISOString() });
  const at = local.getRowPricing({ model: "gemini-3.8-flash", hour_start: new Date(midnight).toISOString() });
  assert.equal(before.input, OLD.input);
  assert.equal(at.input, NEW.input);

  // Day-string rows (day bucket in queue) follow the same calendar day.
  assert.equal(local.getRowPricing({ model: "gemini-3.8-flash", day: "2026-12-31" }).output, OLD.output);
  assert.equal(local.getRowPricing({ model: "gemini-3.8-flash", day: "2027-01-01" }).output, NEW.output);

  // Undated rows keep the base rate, never the rate of "today".
  const undated = local.getRowPricing({ model: "gemini-3.8-flash" });
  assert.equal(undated.input, OLD.input);
  assert.equal(undated.output, OLD.output);
  assert.equal(undated.cache_read, OLD.cache_read);

  // Cache storage follows the same step; cache_write stays 0 (implicit caching).
  assert.equal(oldRow.cache_storage_per_mtok_hour, STORAGE_OLD);
  assert.equal(newRow.cache_storage_per_mtok_hour, STORAGE_NEW);
  assert.equal(newRow.cache_write, 0);
});

test("local computeRowCost re-prices old rows at the old rate and new rows at the new rate", () => {
  const oldCost = local.computeRowCost({ ...TOKENS, hour_start: "2026-12-31T12:00:00" });
  const newCost = local.computeRowCost({ ...TOKENS, hour_start: "2027-01-01T12:00:00" });
  assert.equal(oldCost, OLD_COST);
  assert.equal(newCost, NEW_COST);
  // Re-reading an old row after the boundary must not double it.
  assert.equal(local.computeRowCost({ ...TOKENS, day: "2026-12-31" }), OLD_COST);
  assert.equal(local.computeRowCost({ ...TOKENS, day: "2027-01-01" }), NEW_COST);
  // A record with no timestamp at all stays on the base rate.
  assert.equal(local.computeRowCost({ ...TOKENS }), OLD_COST);
});

test("alias and sibling SKU boundaries: -n/-tiered follow the dated entry, -cyber/-tts/-lite stay independent", () => {
  for (const model of ["gemini-3.8-flash-n", "gemini-3.8-flash-tiered"]) {
    const source = "antigravity";
    assert.equal(local.getRowPricing({ model, source, hour_start: "2026-12-31T12:00:00" }).input, OLD.input, `${model} old`);
    assert.equal(local.getRowPricing({ model, source, hour_start: "2027-01-01T12:00:00" }).input, NEW.input, `${model} new`);
  }
  for (const model of ["gemini-3.8-flash-cyber", "gemini-3.8-flash-tts", "gemini-3.8-flash-lite"]) {
    const source = "antigravity";
    const oldP = local.getRowPricing({ model, source, hour_start: "2026-12-31T12:00:00" });
    const newP = local.getRowPricing({ model, source, hour_start: "2027-01-01T12:00:00" });
    assert.deepEqual({ ...newP }, { ...oldP }, `${model} is not part of the 3.8-flash date step`);
    assert.notEqual(oldP.input, OLD.input, `${model} keeps its own rate`);
  }
  // Other models carry no dated_pricing and are untouched by the schedule.
  for (const model of ["gemini-4-argon", "qwen3.8-flash"]) {
    const oldP = local.getRowPricing({ model, hour_start: "2026-12-31T12:00:00" });
    const newP = local.getRowPricing({ model, hour_start: "2027-01-01T12:00:00" });
    assert.equal(oldP.input, newP.input, `${model} unaffected`);
    assert.equal(oldP.output, newP.output, `${model} unaffected`);
  }
});

test("the dated step lives in the curated table, not in the external LiteLLM cache", () => {
  // No network: the local resolver here has whatever LiteLLM cache the machine
  // holds (which may still list 0.75/3.75/0.075 only). The curated entry and
  // its dated_pricing carry the switch, and curated overrides take precedence,
  // so the new-era rate comes from the curated table alone.
  const now = new Date();
  const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  const current = local.getModelPricingInfo("gemini-3.8-flash");
  const expectedToday = today >= "2027-01-01" ? NEW : OLD;
  assert.equal(current.input, expectedToday.input, "badge shows the rate in force today");
  assert.equal(current.output, expectedToday.output);
  assert.equal(current.cache_read, expectedToday.cache_read);
  // Historical record detail passes its own day and shows that day's step.
  const oldInfo = local.getModelPricingInfo("gemini-3.8-flash", { day: "2026-12-31" });
  assert.deepEqual(
    [oldInfo.input, oldInfo.output, oldInfo.cache_read],
    [OLD.input, OLD.output, OLD.cache_read],
  );
  const newInfo = local.getModelPricingInfo("gemini-3.8-flash", { day: "2027-01-01" });
  assert.deepEqual(
    [newInfo.input, newInfo.output, newInfo.cache_read],
    [NEW.input, NEW.output, NEW.cache_read],
  );
  assert.equal(newInfo.status, "priced");
  const newP = local.getRowPricing({ model: "gemini-3.8-flash", day: "2027-01-02" });
  assert.equal(newP.input, NEW.input);
  assert.equal(newP.output, NEW.output);
  assert.equal(newP.cache_read, NEW.cache_read);
});

for (const name of ALL_EDGES) {
  test(`edge ${name}: DATED_PRICING matches curated and prices old/new/undated rows like local`, () => {
    const edge = edgeCostFn(name);
    const curatedEntry = curated.exact["gemini-3.8-flash"];
    const expectedSteps = curatedEntry.dated_pricing.map((s) => ({
      effective_from: s.effective_from, input: s.input, output: s.output,
      cache_read: s.cache_read, cache_write: s.cache_write ?? 0,
    }));
    assert.deepEqual(JSON.parse(JSON.stringify(edge.DATED_PRICING["gemini-3.8-flash"])), expectedSteps);

    const cases = [
      [{ bucket: "2026-12-31" }, OLD, OLD_COST],
      [{ bucket: "2026-12-31T15:00:00" }, OLD, OLD_COST],
      [{ bucket: "2027-01-01" }, NEW, NEW_COST],
      [{ bucket: "2027-01-01T00:00:00" }, NEW, NEW_COST],
      [{ pricing_day: "2027-06-01" }, NEW, NEW_COST],
      [{ pricing_day: "2026-06-01", bucket: "2027-06-01" }, OLD, OLD_COST],
      [{}, OLD, OLD_COST],
    ];
    for (const [anchor, price, cost] of cases) {
      for (const model of ["gemini-3.8-flash", "gemini-3.8-flash-n", "gemini-3.8-flash-tiered"]) {
        const row = { ...TOKENS, model, ...anchor };
        const priced = edge.getRowPricing(row);
        for (const key of Object.keys(OLD)) {
          assert.equal(priced[key], price[key], `${name}: ${model} ${JSON.stringify(anchor)} ${key}`);
        }
        const got = edge.computeRowCost(row);
        assert.ok(Math.abs(got - cost) < 1e-9, `${name}: ${model} ${JSON.stringify(anchor)} cost ${got} != ${cost}`);
        const localRow = { ...TOKENS, model, ...(anchor.bucket ? { day: anchor.bucket } : {}), ...(anchor.pricing_day ? { day: anchor.pricing_day } : {}) };
        if (!(anchor.pricing_day && anchor.bucket)) assert.ok(Math.abs(local.computeRowCost(localRow) - cost) < 1e-9, `local parity ${model}`);
      }
    }

    // Unrelated SKUs stay on their own rate before and after the boundary.
    const cyberBase = edge.getModelPricing("gemini-3.8-flash-cyber").input;
    assert.equal(edge.getRowPricing({ model: "gemini-3.8-flash-cyber", bucket: "2027-06-01" }).input, cyberBase);
    assert.equal(edge.getRowPricing({ model: "gemini-3.8-flash-cyber", bucket: "2026-12-31" }).input, cyberBase);
    assert.notEqual(cyberBase, NEW.input);
    // Base table (badge path) still reports the pre-change rate.
    assert.equal(edge.getModelPricing("gemini-3.8-flash").input, OLD.input);
  });
}

for (const name of ["tokentracker-account-summary.ts", "tokentracker-account-model-breakdown.ts"]) {
  test(`${name}: day-folded wire splits its range at the dated boundary`, () => {
    const source = readEdge(name);
    const dated = source.match(/const DATED_PRICING[\s\S]*?\nfunction datedPricingKey/);
    const split = source.match(/\nfunction datedBoundaryDays\(\)[\s\S]*?\nfunction splitPricingRangeDays\([\s\S]*?\n\}/);
    assert.ok(dated && split, `${name}: split helpers exist`);
    const { code } = transformSync(`${dated[0].slice(0, -"function datedPricingKey".length)}\n${split[0]}`, { loader: "ts", target: "es2020" });
    const { splitPricingRangeDays } = vm.runInNewContext(`${code}\n({ splitPricingRangeDays });`);

    assert.deepEqual(JSON.parse(JSON.stringify(splitPricingRangeDays("2026-10-01", "2026-12-31"))), [
      { from: "2026-10-01", to: "2026-12-31", pricingDay: "2026-10-01" },
    ]);
    assert.deepEqual(JSON.parse(JSON.stringify(splitPricingRangeDays("2027-01-01", "2027-03-31"))), [
      { from: "2027-01-01", to: "2027-03-31", pricingDay: "2027-01-01" },
    ]);
    assert.deepEqual(JSON.parse(JSON.stringify(splitPricingRangeDays("2026-12-01", "2027-01-31"))), [
      { from: "2026-12-01", to: "2026-12-31", pricingDay: "2026-12-01" },
      { from: "2027-01-01", to: "2027-01-31", pricingDay: "2027-01-01" },
    ]);
  });
}

test("leaderboard window anchor: straddling windows stay on the base rate, closed windows pick their step", () => {
  const source = readEdge(CANONICAL);
  const dated = source.match(/const DATED_PRICING[\s\S]*?\nfunction datedPricingKey/);
  const fn = source.match(/\nfunction leaderboardPricingDay\([\s\S]*?\n\}/);
  assert.ok(dated && fn, "leaderboard anchor helper exists");
  assert.ok(dated[0].includes("function datedPricingKey"));
  const { code } = transformSync(`${dated[0].slice(0, -"function datedPricingKey".length)}\n${fn[0]}`, { loader: "ts", target: "es2020" });
  const { leaderboardPricingDay } = vm.runInNewContext(`${code}\n({ leaderboardPricingDay });`);
  // Week straddling the boundary: no anchor -> base (old) rate, history not repriced.
  assert.equal(leaderboardPricingDay("2026-12-28", "2027-01-03"), "");
  // Lifetime total that still overlaps the boundary: same.
  assert.equal(leaderboardPricingDay("1970-01-01", "2027-06-01"), "");
  // Windows wholly before the boundary -> old step; wholly after -> new step.
  assert.equal(leaderboardPricingDay("2026-12-21", "2026-12-27"), "2026-12-21");
  assert.equal(leaderboardPricingDay("2027-01-01", "2027-01-31"), "2027-01-01");
  assert.equal(leaderboardPricingDay("2027-01-04", "2027-01-10"), "2027-01-04");
});

// End-to-end: the summary handler on a window that straddles the boundary
// fetches each era's slice separately (the day-folded wire cannot be priced
// per day otherwise) and sums the era costs; a window inside one era keeps the
// single request.
test("account-summary handler splits a straddling window and prices each era end-to-end", async (t) => {
  const Module = require("node:module");
  const { build } = require("esbuild");
  const { createHmac, randomUUID } = require("node:crypto");
  const secret = "dated-pricing-edge-test-secret";
  const userId = randomUUID();
  const jwt = () => {
    const head = Buffer.from(JSON.stringify({ alg: "HS256" })).toString("base64url");
    const claims = Buffer.from(JSON.stringify({ sub: userId, role: "authenticated", exp: Date.now() / 1000 + 3600 })).toString("base64url");
    return `${head}.${claims}.${createHmac("sha256", secret).update(head + "." + claims).digest("base64url")}`;
  };
  async function load(name) {
    const filename = path.resolve(ROOT, "dashboard/edge-patches", name + ".ts");
    const out = await build({
      entryPoints: [filename], bundle: true, write: false, format: "cjs", platform: "node", logLevel: "silent",
      plugins: [{ name: "isolated-sdk", setup(builder) {
        builder.onResolve({ filter: /^npm:@insforge\/sdk/ }, () => ({ path: "sdk", namespace: "isolated-sdk" }));
        builder.onLoad({ filter: /.*/, namespace: "isolated-sdk" }, () => ({ contents: "export function createClient(){return globalThis.__pricingTestClient}", loader: "js" }));
      } }],
    });
    const mod = new Module(filename);
    mod.paths = Module._nodeModulePaths(path.dirname(filename));
    mod._compile(out.outputFiles[0].text, filename);
    return mod.exports.default;
  }
  const priorDeno = globalThis.Deno;
  const priorClient = globalThis.__pricingTestClient;
  t.after(() => { globalThis.Deno = priorDeno; globalThis.__pricingTestClient = priorClient; });
  globalThis.Deno = { env: { get: (key) => ({
    JWT_SECRET: secret, INSFORGE_BASE_URL: "https://cloud.invalid",
    INSFORGE_SERVICE_ROLE_KEY: "isolated-admin", INSFORGE_ANON_KEY: "isolated-anon",
    TOKENTRACKER_CLOUD_ENVIRONMENT: "sandbox",
  })[key] } };

  const wireCalls = [];
  const rpc = async (name, args) => {
    if (name === "cloud_account_access") return { data: { ok: true, available_from: null }, error: null };
    if (name === "leaderboard_read_version_token") return { data: { epoch: "fixture-epoch", read_seq: 1 }, error: null };
    if (name === "account_trae_pricing_components" || name === "account_reported_cost_components") return { data: [], error: null };
    if (name === "account_summary_wire") {
      wireCalls.push({ from: args.p_range_from, to: args.p_range_to });
      // One dim per call: 1M input + 1M output + 1M cached input, no cache write.
      return {
        data: {
          cost_dims: [["antigravity", "gemini-3.8-flash", null, 1000000, 1000000, 1000000, 0, 0]],
          day_rollup: [],
          range_totals: {
            total_tokens: 3000000, input_tokens: 1000000, output_tokens: 1000000,
            cached_input_tokens: 1000000, cache_creation_input_tokens: 0, reasoning_output_tokens: 0,
            conversation_count: 1, active_days: 1,
          },
        },
        error: null,
      };
    }
    return { data: {}, error: null };
  };
  // Empty table stub for the TRAE evidence read (no evidence rows, no error).
  const tableStub = { then: (resolve) => resolve({ data: [], error: null }) };
  for (const method of ["select", "eq", "in", "order", "range", "limit", "gte", "lte", "is", "not", "neq", "or", "match", "update", "insert", "upsert"]) {
    tableStub[method] = () => tableStub;
  }
  globalThis.__pricingTestClient = { database: { rpc, from: () => tableStub } };
  const handler = await load("tokentracker-account-summary");
  const call = (qs) => handler(new Request(`https://cloud.invalid/functions/account-summary?${qs}`, { headers: { Authorization: "Bearer " + jwt() } }));

  // Window wholly inside the old era: one wire call, old rate.
  wireCalls.length = 0;
  let response = await call("from=2026-12-01&to=2026-12-31&tz=Asia/Shanghai");
  assert.equal(response.status, 200);
  let body = await response.json();
  assert.equal(wireCalls.length, 1);
  assert.ok(Math.abs(Number(body.totals.total_cost_usd) - OLD_COST) < 1e-6, `old window cost ${body.totals.total_cost_usd}`);

  // Window straddling the boundary: two disjoint local-day slices at the boundary.
  wireCalls.length = 0;
  response = await call("from=2026-12-01&to=2027-01-31&tz=Asia/Shanghai");
  assert.equal(response.status, 200);
  body = await response.json();
  assert.equal(wireCalls.length, 2);
  assert.deepEqual(wireCalls.map((c) => c.from), ["2026-12-01", "2027-01-01"]);
  assert.deepEqual(wireCalls.map((c) => c.to), ["2026-12-31", "2027-01-31"]);
  assert.ok(Math.abs(Number(body.totals.total_cost_usd) - (OLD_COST + NEW_COST)) < 1e-6, `straddle cost ${body.totals.total_cost_usd}`);
  // Token totals stay the plain sum of both slices.
  assert.equal(Number(body.totals.total_tokens), 6000000);

  // Window wholly inside the new era: one wire call, new rate.
  wireCalls.length = 0;
  response = await call("from=2027-01-01&to=2027-01-31&tz=Asia/Shanghai");
  assert.equal(response.status, 200);
  body = await response.json();
  assert.equal(wireCalls.length, 1);
  assert.ok(Math.abs(Number(body.totals.total_cost_usd) - NEW_COST) < 1e-6, `new window cost ${body.totals.total_cost_usd}`);
});

test("cloud model-breakdown badge shows the current step and honors an explicit day", () => {
  const name = "tokentracker-account-model-breakdown.ts";
  const source = readEdge(name);
  const block = source.match(/const MODEL_PRICING[\s\S]*?\nfunction getModelPricing\(model: string(?:, source = "")?\) \{[\s\S]*?\n\}/);
  const badge = source.match(/\nfunction getUsageModelPricing\([\s\S]*?\n\}/);
  assert.ok(block && badge, `${name}: pricing block and badge exist`);
  const { code } = transformSync([block[0], badge[0]].join("\n"), { loader: "ts", target: "es2020" });
  const edgeBadge = vm.runInNewContext(`${code}\ngetUsageModelPricing;`);
  const oldBadge = edgeBadge("gemini-3.8-flash", "antigravity", "2026-12-31");
  assert.deepEqual([oldBadge.input, oldBadge.output, oldBadge.cache_read], [OLD.input, OLD.output, OLD.cache_read]);
  const newBadge = edgeBadge("gemini-3.8-flash", "antigravity", "2027-01-01");
  assert.deepEqual([newBadge.input, newBadge.output, newBadge.cache_read], [NEW.input, NEW.output, NEW.cache_read]);
  // No explicit day = current effective rate, matching the local badge.
  const currentBadge = edgeBadge("gemini-3.8-flash", "antigravity");
  const localBadge = local.getModelPricingInfo("gemini-3.8-flash", { source: "antigravity" });
  assert.deepEqual(
    [currentBadge.input, currentBadge.output, currentBadge.cache_read],
    [localBadge.input, localBadge.output, localBadge.cache_read],
  );
});

test("leaderboard surcharge boundaries cover only windows that straddle a price step", () => {
  const source = readEdge(CANONICAL);
  const dated = source.match(/const DATED_PRICING[\s\S]*?\nfunction datedPricingKey/);
  const boundariesFn = source.match(/\nfunction datedWindowBoundaries\([\s\S]*?\n\}/);
  assert.ok(dated && boundariesFn, "boundary helper exists");
  const patternsFn = source.match(/\nfunction datedModelPatterns\(\)[\s\S]*?\n\}/);
  assert.ok(patternsFn, "pattern helper exists");
  const { code } = transformSync(
    `${dated[0].slice(0, -"function datedPricingKey".length)}\n${boundariesFn[0]}\n${patternsFn[0]}`,
    { loader: "ts", target: "es2020" },
  );
  const { datedWindowBoundaries, datedModelPatterns } = vm.runInNewContext(
    `${code}\n({ datedWindowBoundaries, datedModelPatterns });`,
  );
  assert.ok(datedModelPatterns().includes("gemini-3.8-flash"));
  assert.ok(datedModelPatterns().includes("gemini-3-8-flash"), "digit-dash spelling matches the SQL prefilter");
  assert.deepEqual(JSON.parse(JSON.stringify(datedWindowBoundaries("2026-12-28", "2027-01-03"))), ["2027-01-01"]);
  assert.deepEqual(JSON.parse(JSON.stringify(datedWindowBoundaries("1970-01-01", "2027-06-01"))), ["2027-01-01", "2027-04-01"]);
  assert.deepEqual(JSON.parse(JSON.stringify(datedWindowBoundaries("2026-12-21", "2026-12-27"))), []);
  assert.deepEqual(JSON.parse(JSON.stringify(datedWindowBoundaries("2027-01-01", "2027-01-31"))), []);
  assert.deepEqual(JSON.parse(JSON.stringify(datedWindowBoundaries("2027-01-04", "2027-01-10"))), []);
});

test("session record detail prices its own usage day and keeps model/bucket costs consistent", () => {
  const { repriceSessionRecord } = require("../src/lib/session-analytics");
  const tokens = {
    input_tokens: 1e6, cached_input_tokens: 1e6, cache_creation_input_tokens: 0,
    output_tokens: 1e6, reasoning_output_tokens: 0, total_tokens: 3e6,
  };
  const makeRecord = (buckets, totals = tokens) => ({
    source: "antigravity",
    model: "gemini-3.8-flash",
    model_usage: [{ model: "gemini-3.8-flash", ...totals }],
    usage_buckets: buckets,
  });
  const oldRecord = repriceSessionRecord(makeRecord([
    { timestamp: "2026-12-31T12:00:00", model: "gemini-3.8-flash", ...tokens },
  ]));
  assert.ok(Math.abs(oldRecord.cost_usd - OLD_COST) < 1e-6, `old record cost ${oldRecord.cost_usd}`);
  assert.equal(oldRecord.model_usage[0].pricing.input, OLD.input);
  assert.equal(oldRecord.model_usage[0].pricing.output, OLD.output);
  assert.ok(Math.abs(oldRecord.model_usage[0].cost_usd - OLD_COST) < 1e-6);

  const newRecord = repriceSessionRecord(makeRecord([
    { timestamp: "2027-01-01T12:00:00", model: "gemini-3.8-flash", ...tokens },
  ]));
  assert.ok(Math.abs(newRecord.cost_usd - NEW_COST) < 1e-6, `new record cost ${newRecord.cost_usd}`);
  assert.equal(newRecord.model_usage[0].pricing.input, NEW.input);
  assert.equal(newRecord.model_usage[0].pricing.output, NEW.output);
  assert.equal(newRecord.model_usage[0].pricing.cache_read, NEW.cache_read);
  assert.ok(Math.abs(newRecord.model_usage[0].cost_usd - NEW_COST) < 1e-6);

  // A record spanning the boundary: each bucket keeps its own day's rate and
  // the folded model row equals their sum instead of falling back to the old rate.
  const half = {
    input_tokens: 0.5e6, cached_input_tokens: 0.5e6, cache_creation_input_tokens: 0,
    output_tokens: 0.5e6, reasoning_output_tokens: 0, total_tokens: 1.5e6,
  };
  const mixed = repriceSessionRecord(makeRecord([
    { timestamp: "2026-12-31T12:00:00", model: "gemini-3.8-flash", ...half },
    { timestamp: "2027-01-01T12:00:00", model: "gemini-3.8-flash", ...half },
  ]));
  const mixedExpected = (OLD_COST + NEW_COST) / 2;
  assert.ok(Math.abs(mixed.cost_usd - mixedExpected) < 1e-6, `mixed record cost ${mixed.cost_usd}`);
  assert.ok(Math.abs(mixed.model_usage[0].cost_usd - mixedExpected) < 1e-6);
  assert.ok(Math.abs(mixed.usage_buckets.reduce((sum, b) => sum + b.cost_usd, 0) - mixedExpected) < 1e-6);
  assert.equal(mixed.model_usage[0].pricing.input, NEW.input, "detail badge uses the latest usage day in the record");

  // Records without usage_buckets fall back to the record's own day, not the
  // undated base rate; a record with no usable timestamp keeps the base rate.
  const bucketlessRecord = (stamp) => ({
    source: "antigravity",
    model: "gemini-3.8-flash",
    created_at: stamp,
    model_usage: [{ model: "gemini-3.8-flash", ...tokens }],
  });
  const newBucketless = repriceSessionRecord(bucketlessRecord("2027-01-02T12:00:00"));
  assert.ok(Math.abs(newBucketless.cost_usd - NEW_COST) < 1e-6, `bucketless new cost ${newBucketless.cost_usd}`);
  assert.equal(newBucketless.model_usage[0].pricing.input, NEW.input);
  const undatedBucketless = repriceSessionRecord(bucketlessRecord(undefined));
  assert.ok(Math.abs(undatedBucketless.cost_usd - OLD_COST) < 1e-6, `undated base cost ${undatedBucketless.cost_usd}`);
  // With no record day the detail badge falls back to the current effective rate.
  assert.equal(
    undatedBucketless.model_usage[0].pricing.input,
    local.getModelPricingInfo("gemini-3.8-flash").input,
  );
});

test("leaderboard dated RPCs and refresh price a straddling window per usage day", { timeout: 180000 }, async () => {
  const { fixture } = require("./helpers/self-host-fixture.cjs");
  const { randomUUID } = require("node:crypto");
  const instance = await fixture();
  try {
    await instance.installRefreshSchema();
    const owner = await instance.user();
    const issued = await instance.request("tokentracker-device-token-issue", {
      device_name: "dated-dev", platform: "test", machine_id: randomUUID(),
    }, owner);
    assert.equal(issued.response.status, 200, JSON.stringify(issued.data));
    const device = issued.data.device_id;
    await instance.db.query(
      `INSERT INTO public.tokentracker_user_settings (user_id, leaderboard_public) VALUES ($1, true)
       ON CONFLICT (user_id) DO UPDATE SET leaderboard_public = true`, [owner]);
    const insertHour = (hourStart) => instance.db.query(
      `INSERT INTO public.tokentracker_hourly
        (user_id, device_id, hour_start, source, model, input_tokens, cached_input_tokens,
         cache_creation_input_tokens, output_tokens, reasoning_output_tokens, total_tokens,
         billable_total_tokens, conversations, total_cost_usd, credits, cost_cny)
       VALUES ($1,$2,$3::timestamptz,'antigravity','gemini-3.8-flash',1000000,1000000,0,1000000,0,3000000,3000000,1,0,0,0)`,
      [owner, device, hourStart]);
    await insertHour("2026-12-31T12:00:00Z");
    await insertHour("2027-01-01T12:00:00Z");
    await instance.db.query("SELECT public.leaderboard_rollup_daily_advance_v2()");

    // Account wire since the boundary: only the post-boundary hour.
    const wire = (await instance.db.query(
      `SELECT public.leaderboard_usage_compact_dated_since(
         '2027-01-01T00:00:00Z'::timestamptz, '2027-01-02T00:00:00Z'::timestamptz,
         ARRAY['gemini-3.8-flash']) AS j`)).rows[0].j;
    assert.equal(wire.format, "leaderboard-usage-v1");
    assert.ok(Array.isArray(wire.rows) && wire.rows.length === 1, `dated wire rows ${JSON.stringify(wire)}`);
    const row = wire.rows[0];
    assert.equal(wire.model_names[row[2]], "gemini-3.8-flash");
    assert.equal(Number(row[4]), 3000000);
    assert.equal(Number(row[5]), 1000000);
    assert.equal(Number(row[6]), 1000000);
    assert.equal(Number(row[7]), 1000000);

    // Non-matching pattern returns nothing (the edge still re-filters).
    const none = (await instance.db.query(
      `SELECT public.leaderboard_usage_compact_dated_since(
         '2027-01-01T00:00:00Z'::timestamptz, '2027-01-02T00:00:00Z'::timestamptz,
         ARRAY['no-such-model']) AS j`)).rows[0].j;
    assert.deepEqual(none.rows, []);

    // Misaligned p_from still returns exactly the in-range hour via canonical rows.
    const partial = (await instance.db.query(
      `SELECT public.leaderboard_usage_compact_dated_since(
         '2027-01-01T06:00:00Z'::timestamptz, '2027-01-01T18:00:00Z'::timestamptz,
         ARRAY['gemini-3.8-flash']) AS j`)).rows[0].j;
    assert.equal(partial.rows.length, 1);
    assert.equal(Number(partial.rows[0][4]), 3000000);

    // Device wire: shardable; a shard that excludes the owner returns nothing.
    const devWire = (await instance.db.query(
      `SELECT public.leaderboard_usage_compact_by_device_dated_since(
         '2027-01-01T00:00:00Z'::timestamptz, '2027-01-02T00:00:00Z'::timestamptz,
         ARRAY['gemini-3.8-flash'], $1::uuid, 'ffffffff-ffff-ffff-ffff-ffffffffffff'::uuid) AS j`,
      [owner])).rows[0].j;
    assert.equal(devWire.format, "leaderboard-usage-device-v1");
    assert.ok(devWire.rows.length === 1, `dated device wire ${JSON.stringify(devWire)}`);
    assert.equal(devWire.model_names[devWire.rows[0][4]], "gemini-3.8-flash");
    assert.equal(Number(devWire.rows[0][6]), 3000000);
    assert.equal(Number(devWire.rows[0][7]), 1000000);
    assert.equal(Number(devWire.rows[0][9]), 1000000);
    const otherShard = (await instance.db.query(
      `SELECT public.leaderboard_usage_compact_by_device_dated_since(
         '2027-01-01T00:00:00Z'::timestamptz, '2027-01-02T00:00:00Z'::timestamptz,
         ARRAY['gemini-3.8-flash'], '00000000-0000-0000-0000-000000000000'::uuid, $1::uuid) AS j`,
      [owner])).rows[0].j;
    assert.deepEqual(otherShard.rows, []);

    // End-to-end refresh: week and total snapshots price each usage day at its
    // own step (old 4.575, new 9.15 for 1M input + 1M output + 1M cached).
    const now = new Date();
    const todayMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    const today = new Date(todayMs).toISOString().slice(0, 10);
    const monday = new Date(todayMs);
    monday.setUTCDate(monday.getUTCDate() - ((monday.getUTCDay() + 6) % 7));
    const fromWeek = monday.toISOString().slice(0, 10);
    const toWeek = new Date(monday.getTime() + 6 * 86400000).toISOString().slice(0, 10);
    const rowsSpec = [
      { day: "2026-12-31", cost: OLD_COST },
      { day: "2027-01-01", cost: NEW_COST },
    ];
    const expectedCost = (fromDay, toDay) => rowsSpec
      .filter((r) => r.day >= fromDay && r.day <= toDay)
      .reduce((sum, r) => sum + r.cost, 0);
    for (const [period, fromDay, toDay] of [
      ["week", fromWeek, toWeek],
      ["total", "1970-01-01", today],
    ]) {
      const res = await instance.request(
        "tokentracker-leaderboard-refresh",
        { period, force_refresh: true },
        instance.env.INSFORGE_SERVICE_ROLE_KEY,
      );
      assert.equal(res.response.status, 200, `${period} refresh: ${JSON.stringify(res.data)}`);
      const snaps = (await instance.db.query(
        "SELECT * FROM public.tokentracker_leaderboard_snapshots WHERE period=$1 AND user_id=$2 ORDER BY device_id",
        [period, owner])).rows;
      assert.equal(snaps.length, 2, `${period}: account + device rows`);
      const expected = expectedCost(fromDay, toDay);
      for (const snap of snaps) {
        assert.ok(
          Math.abs(Number(snap.estimated_cost_usd) - expected) < 0.02,
          `${period} ${snap.device_id ? "device" : "account"} cost ${snap.estimated_cost_usd} != ${expected}`,
        );
      }
    }
  } finally {
    await instance.close();
  }
});
