"use strict";

// Official price refresh verified 2027-01-01:
// - Tencent Hy4 / hy4-free: TokenHub list 6/18/0.3 RMB, 50% off from the
//   2026-11-04 launch through 2027-03-31 23:59:59 Beijing, restoring 2027-04-01.
//   hy4-agent lacks official id/alias evidence and is isolated from this card.
// - Google Gemini 3.6 / 3.7 Flash: 0.75/3.75/0.075 through 2026-12-31,
//   1.5/7.5/0.15 from 2027-01-01 (3.7 deprecated, routed to 3.8).
// - Meituan LongCat-2.5: $0.30 / $0.006 / $1.20 per MTok, no cache-write fee.
// - xAI Grok 5 Beta: $1 / $0.10 / $3 (<256k), $2 / $0.20 / $6 (>=256k) beta rates.
// - BuildItOmi Arka 1.3 Max / 1.2 Max / short id arka: $0.10 in / $0.40 out.
// Local curated entries and all 8 Edge pricing blocks must agree.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { transformSync } = require("esbuild");
const curated = require("../src/lib/pricing/curated-overrides.json");
const local = require("../src/lib/pricing");

const ROOT = path.join(__dirname, "..");
const EDGE_FILES = [
  "tokentracker-leaderboard-refresh.ts",
  "tokentracker-account-daily.ts",
  "tokentracker-account-summary.ts",
  "tokentracker-account-model-breakdown.ts",
  "tokentracker-account-heatmap.ts",
  "tokentracker-leaderboard-profile.ts",
  "tokentracker-account-monthly.ts",
  "tokentracker-account-hourly.ts",
];
const BLOCK_RE =
  /const MODEL_PRICING[\s\S]*?\nfunction getModelPricing\(model: string(?:, source = "")?\) \{[\s\S]*?\n\}/;
const ROW_PRICING_RE = /\nfunction getRowPricing\([\s\S]*?\n\}/;

function loadEdge(name) {
  const src = fs.readFileSync(path.join(ROOT, "dashboard/edge-patches", name), "utf8");
  const block = src.match(BLOCK_RE);
  const row = src.match(ROW_PRICING_RE);
  assert.ok(block && row, `${name}: pricing harness pieces exist`);
  assert.ok(block[0].includes("const DATED_PRICING"), `${name}: dated helpers live in the pricing block`);
  const { code } = transformSync([
    block[0],
    row[0],
    "({ getModelPricing, getRowPricing, DATED_PRICING });",
  ].join("\n"), { loader: "ts", target: "es2020" });
  return vm.runInNewContext(code);
}

const EDGES = EDGE_FILES.map((name) => [name, loadEdge(name)]);

function assertRates(actual, expected, label) {
  for (const [key, value] of Object.entries(expected)) {
    assert.ok(Math.abs(Number(actual[key] || 0) - value) < 1e-9, `${label}.${key}: ${actual[key]} != ${value}`);
  }
}

const HY4_DISCOUNT = { input: 0.4167, output: 1.25, cache_read: 0.0208, cache_write: 0.4167 };
const HY4_LIST = { input: 0.833, output: 2.5, cache_read: 0.042, cache_write: 0.833 };
const GEMINI_OLD = { input: 0.75, output: 3.75, cache_read: 0.075, cache_write: 0 };
const GEMINI_NEW = { input: 1.5, output: 7.5, cache_read: 0.15, cache_write: 0 };

test("curated entries carry the official fields and dated schedules", () => {
  for (const key of ["hy4", "hy4-free"]) {
    const entry = curated.exact[key];
    assert.ok(entry, `${key} exists`);
    assertRates(entry, HY4_DISCOUNT, `curated ${key}`);
    assert.deepEqual(entry.dated_pricing, [
      { effective_from: "2027-04-01", ...HY4_LIST },
    ], `${key} dated step`);
  }
  // hy4-agent is isolated pending official id/alias evidence; keep the prior preview mapping.
  assert.equal(curated.exact["hy4-agent"], undefined, "hy4-agent is not in the active curated exact cards");
  assert.deepEqual(
    curated.fuzzy.find((rule) => rule && rule.match === "hy4-agent"),
    { match: "hy4-agent", ref: "hy4-preview" },
    "hy4-agent keeps its prior preview fallback",
  );
  for (const key of ["gemini-3.6-flash", "gemini-3.7-flash"]) {
    const entry = curated.exact[key];
    assert.ok(entry, `${key} exists`);
    assertRates(entry, GEMINI_OLD, `curated ${key}`);
    assert.equal(entry.cache_storage_per_mtok_hour, 0.5);
    assert.equal(entry.dated_pricing.length, 1);
    assert.equal(entry.dated_pricing[0].effective_from, "2027-01-01");
    assertRates(entry.dated_pricing[0], GEMINI_NEW, `${key} dated`);
  }
  assertRates(curated.exact["longcat-2.5"], { input: 0.3, output: 1.2, cache_read: 0.006, cache_write: 0.3 }, "longcat-2.5");
  assertRates(curated.exact["grok-5-beta"], { input: 1, output: 3, cache_read: 0.1, cache_write: 0 }, "grok-5-beta");
  assertRates(curated.exact["grok-5-beta-576k"], { input: 2, output: 6, cache_read: 0.2, cache_write: 0 }, "grok-5-beta-576k");
  for (const key of ["arka-1.3-max", "arka-1.2-max", "arka"]) {
    assertRates(curated.exact[key], { input: 0.1, output: 0.4, cache_read: 0.1, cache_write: 0.1 }, `curated ${key}`);
  }
});

test("local dated pricing applies by record day and never rewrites old rows", () => {
  const hy4Before = local.getRowPricing({ model: "hy4", source: "workbuddy", hour_start: "2027-03-31T10:00:00" });
  const hy4After = local.getRowPricing({ model: "hy4", source: "workbuddy", hour_start: "2027-04-01T10:00:00" });
  assertRates(hy4Before, HY4_DISCOUNT, "hy4 2027-03-31");
  assertRates(hy4After, HY4_LIST, "hy4 2027-04-01");
  // Undated historical row keeps the base (pre-step) rate.
  assertRates(local.getRowPricing({ model: "hy4", source: "workbuddy" }), HY4_DISCOUNT, "hy4 undated");
  // The 50% rate is the launch rate (Hy4 GA 2026-11-04), so the discount is the
  // base card and only the 2027-04-01 restore needs a dated step: a launch-day
  // row is discounted, and no earlier hy4 tier is representable because no
  // pre-launch hy4 usage can exist. Midday timestamps keep the assertion valid
  // on both UTC CI runners and the +08 host, since the step is picked by the
  // row's own local calendar day.
  assertRates(local.getRowPricing({ model: "hy4", source: "workbuddy", hour_start: "2026-11-04T12:00:00" }), HY4_DISCOUNT, "hy4 launch day");
  assertRates(local.getRowPricing({ model: "hy4-free", source: "workbuddy", hour_start: "2026-11-04T12:00:00" }), HY4_DISCOUNT, "hy4-free launch day");
  assert.equal(curated.exact.hy4.dated_pricing.length, 1, "hy4 carries only the restore step");
  {
    const model = "hy4-free";
    assertRates(local.getRowPricing({ model, hour_start: "2027-03-31T23:00:00" }), HY4_DISCOUNT, `${model} before`);
    assertRates(local.getRowPricing({ model, hour_start: "2027-04-01T00:30:00" }), HY4_LIST, `${model} after`);
  }
  // Isolated hy4-agent keeps the baseline preview card on both sides of the Hy4 date step.
  for (const hour_start of ["2027-03-31T23:00:00", "2027-04-01T00:30:00"]) {
    assertRates(local.getRowPricing({ model: "hy4-agent", hour_start }), HY4_LIST, `hy4-agent isolated ${hour_start}`);
  }
  for (const model of ["gemini-3.6-flash", "gemini-3.7-flash", "gemini-3.8-flash"]) {
    assertRates(local.getRowPricing({ model, hour_start: "2026-12-31T12:00:00" }), GEMINI_OLD, `${model} 2026-12-31`);
    assertRates(local.getRowPricing({ model, hour_start: "2027-01-01T12:00:00" }), GEMINI_NEW, `${model} 2027-01-01`);
    assertRates(local.getRowPricing({ model }), GEMINI_OLD, `${model} undated`);
  }
  // Preview remains a separate SKU and is never moved by the Hy4 date step.
  assertRates(local.getRowPricing({ model: "hy4-preview", hour_start: "2027-01-01T12:00:00" }), HY4_LIST, "hy4-preview");
});

test("local matcher resolves the new official SKUs without collateral changes", () => {
  for (const [model, rates] of [
    ["hy4", HY4_DISCOUNT], ["hy4-free", HY4_DISCOUNT], ["hy4-agent", HY4_LIST],
    ["tencent/hy4", HY4_DISCOUNT], ["tencent/hy4-agent", HY4_LIST],
    ["hy4-preview", HY4_LIST], ["hy4-preview-agent", HY4_LIST],
    ["longcat-2.5", { input: 0.3, output: 1.2, cache_read: 0.006, cache_write: 0.3 }],
    ["grok-5-beta", { input: 1, output: 3, cache_read: 0.1, cache_write: 0 }],
    ["grok-5-beta-576k", { input: 2, output: 6, cache_read: 0.2, cache_write: 0 }],
    ["arka-1.3-max", { input: 0.1, output: 0.4, cache_read: 0.1, cache_write: 0.1 }],
    ["arka-1.2-max", { input: 0.1, output: 0.4, cache_read: 0.1, cache_write: 0.1 }],
    ["arka", { input: 0.1, output: 0.4, cache_read: 0.1, cache_write: 0.1 }],
  ]) {
    assertRates(local.getModelPricing(model, { source: "workbuddy" }), rates, `local ${model}`);
  }
  // Siblings stay on their own cards.
  assertRates(local.getModelPricing("longcat-2.0"), { input: 0.278, output: 1.111, cache_read: 0.00556 }, "longcat-2.0");
  assertRates(local.getModelPricing("grok-4.7"), { input: 2, output: 6, cache_read: 0.5 }, "grok-4.7");
  assertRates(local.getModelPricing("hy4-flash"), { input: 0.0694, output: 0.2778, cache_read: 0.0028 }, "hy4-flash");
  // Antigravity normalizes -n / -tiered onto the base key; the dated step applies.
  for (const model of ["gemini-3.6-flash-n", "gemini-3.6-flash-tiered", "gemini-3.7-flash-n"]) {
    assert.equal(local.getRowPricing({ model, source: "antigravity", hour_start: "2027-01-01T12:00:00" }).input, 1.5, model);
  }
});

test("all 8 Edge copies carry the same cards, matchers and dated steps", () => {
  for (const [name, edge] of EDGES) {
    for (const key of ["hy4", "hy4-free"]) {
      assert.deepEqual(JSON.parse(JSON.stringify(edge.DATED_PRICING[key])), [
        { effective_from: "2027-04-01", ...HY4_LIST },
      ], `${name} DATED_PRICING ${key}`);
    }
    assert.equal(edge.DATED_PRICING["hy4-agent"], undefined, `${name} isolates hy4-agent date step`);
    for (const key of ["gemini-3.6-flash", "gemini-3.7-flash"]) {
      assert.deepEqual(JSON.parse(JSON.stringify(edge.DATED_PRICING[key])), [
        { effective_from: "2027-01-01", ...GEMINI_NEW },
      ], `${name} DATED_PRICING ${key}`);
    }
    for (const [model, rates] of [
      ["hy4", HY4_DISCOUNT], ["hy4-agent", HY4_LIST], ["hy4-free", HY4_DISCOUNT],
      ["tencent/hy4", HY4_DISCOUNT], ["tencent/hy4-agent", HY4_LIST], ["HY4", HY4_DISCOUNT],
      ["hy4-preview", HY4_LIST], ["tencent/hy4-preview", HY4_LIST],
      ["longcat-2.5", { input: 0.3, output: 1.2, cache_read: 0.006, cache_write: 0.3 }],
      ["longcat/longcat-2.5", { input: 0.3, output: 1.2, cache_read: 0.006, cache_write: 0.3 }],
      ["grok-5-beta", { input: 1, output: 3, cache_read: 0.1, cache_write: 0 }],
      ["grok-5-beta-576k", { input: 2, output: 6, cache_read: 0.2, cache_write: 0 }],
      ["xai/grok-5-beta", { input: 1, output: 3, cache_read: 0.1, cache_write: 0 }],
      ["arka-1.3-max", { input: 0.1, output: 0.4, cache_read: 0.1, cache_write: 0.1 }],
      ["arka-1.2-max", { input: 0.1, output: 0.4, cache_read: 0.1, cache_write: 0.1 }],
      ["arka", { input: 0.1, output: 0.4, cache_read: 0.1, cache_write: 0.1 }],
      ["builditomi/arka-1.3-max", { input: 0.1, output: 0.4, cache_read: 0.1, cache_write: 0.1 }],
    ]) {
      assertRates(edge.getModelPricing(model, "workbuddy"), rates, `${name} ${model}`);
    }
    // Sibling guards on Edge.
    assertRates(edge.getModelPricing("longcat-2.0", "workbuddy"), { input: 0.278, output: 1.111, cache_read: 0.00556 }, `${name} longcat-2.0`);
    assertRates(edge.getModelPricing("grok-4.7", "workbuddy"), { input: 2, output: 6, cache_read: 0.5 }, `${name} grok-4.7`);
    assertRates(edge.getModelPricing("hy4-flash", "workbuddy"), { input: 0.0694, output: 0.2778, cache_read: 0.0028 }, `${name} hy4-flash`);
    // Dated rows on Edge: before/after boundaries and undated base.
    assertRates(edge.getRowPricing({ model: "hy4", source: "workbuddy", bucket: "2027-03-31" }), HY4_DISCOUNT, `${name} hy4 old`);
    assertRates(edge.getRowPricing({ model: "hy4", source: "workbuddy", bucket: "2027-04-01" }), HY4_LIST, `${name} hy4 new`);
    assertRates(edge.getRowPricing({ model: "hy4-agent", source: "workbuddy", bucket: "2027-04-01" }), HY4_LIST, `${name} hy4-agent isolated`);
    assertRates(edge.getRowPricing({ model: "gemini-3.6-flash", bucket: "2026-12-31" }), GEMINI_OLD, `${name} gemini 3.6 old`);
    assertRates(edge.getRowPricing({ model: "gemini-3.6-flash", bucket: "2027-01-01" }), GEMINI_NEW, `${name} gemini 3.6 new`);
    assertRates(edge.getRowPricing({ model: "gemini-3.7-flash-n", source: "antigravity", bucket: "2027-01-01" }), GEMINI_NEW, `${name} gemini 3.7-n new`);
    assertRates(edge.getRowPricing({ model: "gemini-3.8-flash", bucket: "2027-01-01" }), GEMINI_NEW, `${name} gemini 3.8 new`);
    assertRates(edge.getRowPricing({ model: "grok-5-beta", bucket: "2027-01-01" }), { input: 1, output: 3, cache_read: 0.1, cache_write: 0 }, `${name} grok 5`);
  }
});
