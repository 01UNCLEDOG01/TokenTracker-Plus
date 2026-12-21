"use strict";

/**
 * W04-A & W04-C: equivalent cost contract, ¥72 / 15,625,492 gap bridge,
 * Auto router isolation, cache unknown state, and custom contract preservation.
 */

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { computeRowCost, getModelPricingInfo, getModelPricing } = require("../src/lib/pricing");
const { lookupPricing } = require("../src/lib/pricing/matcher");
const curated = require("../src/lib/pricing/curated-overrides.json");
const { readFileSync } = fs;

test("W04-A: Auto router does NOT borrow Cursor composer-1 across sources or fall through to free openrouter/auto", () => {
  for (const source of ["trae-cn", "trae", "unknown", "cline"]) {
    for (const model of ["auto", "Auto", "AUTO"]) {
      const info = getModelPricingInfo(model, { source });
      assert.equal(info.status, "unpriced", `${source}/${model} must be unpriced, not composer-1 or free`);
      assert.equal(info.input, 0);
      assert.equal(info.output, 0);
      const cost = computeRowCost({ source, model, input_tokens: 1_000_000, output_tokens: 200_000 });
      assert.equal(cost, 0);
    }
  }
  // Cursor keeps its own composer-1 alias.
  const cursorAuto = lookupPricing("auto", { curated, litellm: {}, source: "cursor" });
  assert.equal(cursorAuto.hit, true);
  assert.equal(cursorAuto.value.input, 1.25);
  assert.equal(cursorAuto.value.output, 10);
  // WorkBuddy and Qoder CN keep their own source-scoped mappings.
  assert.equal(getModelPricingInfo("auto", { source: "workbuddy" }).status, "priced");
  assert.equal(getModelPricingInfo("Auto", { source: "qoder-cn" }).status, "priced");
});

test("W04-A: reproducible gap bridge for kimi-k3.1-pro (15,625,492 tokens & 3,405,088 tokens)", () => {
  // Public profile sample observed 2026-12-21:
  //   input=15,549,072 output=76,420 cached=0 reasoning=34,272 total=15,625,492
  // Old Edge (kimi-k3 $3/$15 + double-charged reasoning):
  const oldEdgeCost = (15_549_072 * 3 + 76_420 * 15 + 34_272 * 15) / 1e6;
  assert.equal(oldEdgeCost.toFixed(6), "48.307596");

  // New pricing engine & Edge (`kimi-k3.1-pro` $2/$10 + trae-cn reasoning included in output):
  const fixedCost = computeRowCost({
    source: "trae-cn",
    model: "kimi-k3.1-pro",
    input_tokens: 15_549_072,
    output_tokens: 76_420,
    cached_input_tokens: 0,
    cache_creation_input_tokens: 0,
    reasoning_output_tokens: 34_272,
    total_tokens: 15_625_492,
  });
  assert.equal(fixedCost.toFixed(6), "31.862344");
  const pricing = getModelPricing("kimi-k3.1-pro", { source: "trae-cn" });
  assert.equal(pricing.input, 2);
  assert.equal(pricing.output, 10);
  assert.equal(pricing.cache_read, 0.2);

  // Hypothetical 90% cache read equivalent reference:
  const cached90 = (1_554_907 * 2 + 13_994_165 * 0.2 + 76_420 * 10) / 1e6;
  assert.equal(cached90.toFixed(6), "6.672847");

  // ¥72 / $10.79 case (3,405,088 tokens, Trae CN Auto mispriced as composer-1):
  // $1.25 * 0.7807 + $10 * 0.2193 = $3.168875/M → 3.405088M * 3.168875 = $10.79
  const composerAutoMisprice = 3.405088 * (0.7807 * 1.25 + 0.2193 * 10);
  assert.ok(Math.abs(composerAutoMisprice - 10.79) < 0.01);
});

test("W04-A: all 8 Edge functions carry kimi-k3.1-pro, trae-cn reasoning exemption, and source-scoped auto", () => {
  const files = [
    "dashboard/edge-patches/tokentracker-leaderboard-refresh.ts",
    "dashboard/edge-patches/tokentracker-leaderboard-profile.ts",
    "dashboard/edge-patches/tokentracker-account-summary.ts",
    "dashboard/edge-patches/tokentracker-account-daily.ts",
    "dashboard/edge-patches/tokentracker-account-heatmap.ts",
    "dashboard/edge-patches/tokentracker-account-hourly.ts",
    "dashboard/edge-patches/tokentracker-account-monthly.ts",
    "dashboard/edge-patches/tokentracker-account-model-breakdown.ts",
  ];
  for (const rel of files) {
    const src = readFileSync(path.join(__dirname, "..", rel), "utf8");
    assert.match(src, /"kimi-k3\.1-pro":\s*\{\s*input:\s*2,\s*output:\s*10,\s*cache_read:\s*0\.2/, `${rel} missing kimi-k3.1-pro table`);
    assert.match(src, /"kimi-k3\.1-pro-highspeed":\s*\{\s*input:\s*4,\s*output:\s*20,\s*cache_read:\s*0\.2/, `${rel} missing kimi-k3.1-pro-highspeed cache_read 0.2`);
    assert.match(src, /sourceKey === "cursor" \? MODEL_PRICING\["composer-1"\] : ZERO_PRICING/, `${rel} still leaks global auto -> composer-1`);
    assert.match(src, /"trae-cn"/, `${rel} missing trae-cn reasoning exemption`);
    assert.match(src, /"autoclaw"/, `${rel} missing autoclaw reasoning exemption`);
    assert.match(src, /"cola"/, `${rel} missing cola reasoning exemption`);
    assert.match(src, /cacheRate < 0/, `${rel} still blocks cache_read === 0 folding`);
  }
});

test("W04-C: trae-requests emits cache_observed_input_tokens explicitly", () => {
  const src = readFileSync(path.join(__dirname, "..", "src/lib/trae-requests.js"), "utf8");
  assert.match(src, /cache_observed_input_tokens:\s*exact\.cacheRead !== null \? prompt : 0/);
  assert.match(src, /cache_observed_input_tokens:\s*row\.totals\.cache_observed_input_tokens \?\? 0/);
});

test("W04-C: openai-supplement-cloud no longer uses hardcoded 0.5x foldTraeRowCost", () => {
  const src = readFileSync(path.join(__dirname, "..", "src/lib/sync/openai-supplement-cloud.js"), "utf8");
  assert.doesNotMatch(src, /return cost \* 0\.5;/);
});

test("W04-C: local-api & model-breakdown edge expose cache_status and cost_basis", () => {
  const localApi = readFileSync(path.join(__dirname, "..", "src/lib/local-api.js"), "utf8");
  const edgeMb = readFileSync(path.join(__dirname, "..", "dashboard/edge-patches/tokentracker-account-model-breakdown.ts"), "utf8");
  assert.match(edgeMb, /ma\.totals\.cache_observed_input_tokens =/);
  assert.match(edgeMb, /sa\.totals\.cache_observed_input_tokens =/);
  assert.match(edgeMb, /sourceLower === "cursor" && \/\^grok-bot-\/i\.test/);
  for (const [name, src] of [["local-api.js", localApi], ["account-model-breakdown.ts", edgeMb]]) {
    assert.match(src, /cache_status:\s*cacheStatus/, `${name} missing cache_status`);
    assert.match(src, /cost_basis:\s*costBasis/, `${name} missing cost_basis`);
    assert.match(src, /equivalent_ceiling_cache_unknown/, `${name} missing cache-unknown cost basis`);
  }
});

test("W04-C: LeaderboardProfileModal & CodexOfficialAccountPanel respect display currency & copy", () => {
  const modal = readFileSync(path.join(__dirname, "..", "dashboard/src/components/leaderboard/LeaderboardProfileModal.jsx"), "utf8");
  assert.match(modal, /getCurrencySymbol\(resolved\.currency\)/);
  assert.doesNotMatch(modal, /currency === "USD" \? "\$" : ""/);
  const panel = readFileSync(path.join(__dirname, "..", "dashboard/src/ui/dashboard/components/CodexOfficialAccountPanel.jsx"), "utf8");
  assert.match(panel, /useCurrency\(\)/);
  assert.match(panel, /formatUsdCurrency\(value,\s*\{\s*currency,\s*rate\s*\}\)/);
  const lb = readFileSync(path.join(__dirname, "..", "dashboard/src/pages/LeaderboardPage.jsx"), "utf8");
  assert.doesNotMatch(lb, /Based on estimated API pricing, not actual billing/);
});

test("W04-A/C: custom pricing contracts preserved (routed-model-pricing & settlement-rules)", () => {
  const sessionAnalytics = readFileSync(path.join(__dirname, "..", "src/lib/session-analytics.js"), "utf8");
  assert.match(sessionAnalytics, /routed-model-pricing/);
  const settlementRules = require("../src/lib/official-account/settlement-rules");
  assert.equal(typeof settlementRules.listRules, "function");
  const suppCloud = readFileSync(path.join(__dirname, "..", "src/lib/sync/openai-supplement-cloud.js"), "utf8");
  assert.match(suppCloud, /settlementRules\.listRules/);
});

test("W04-C: unknown-cache vs measured-zero vs measured logic never drops trae-cn tokens", () => {
  const localApi = readFileSync(path.join(__dirname, "..", "src/lib/local-api.js"), "utf8");
  const edgeMb = readFileSync(path.join(__dirname, "..", "dashboard/edge-patches/tokentracker-account-model-breakdown.ts"), "utf8");
  for (const [name, src] of [["local-api.js", localApi], ["account-model-breakdown.ts", edgeMb]]) {
    assert.match(src, /cacheStatus = "measured"/, `${name} missing measured branch`);
    assert.match(src, /cacheStatus = "measured_zero"/, `${name} missing measured_zero branch`);
    assert.match(src, /"unknown"/, `${name} missing unknown branch`);
    assert.match(src, /cost_is_partial = true/, `${name} missing partial flag for unknown cache`);
  }
});
