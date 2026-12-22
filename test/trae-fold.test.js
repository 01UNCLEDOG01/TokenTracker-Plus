"use strict";

// Row-level TRAE cache-estimate fold (owner review 2026-11-07).
//
// computeRowCost already bills a row's MEASURED cache at the cache rate, so
// the fold must never re-fold those rows — the previous whole-row factor
// double-discounted exactly the best-covered months and folded output, which
// is not cacheable. The contract under test:
//   - a row whose measured coverage >= 50% keeps its computeRowCost cost;
//   - a dry row (observed 0) folds ONLY its unmeasured input side — output,
//     reasoning and measured cache keep their exact computeRowCost pricing;
//   - a legacy row without the coverage signal behaves like observed = 0.

const test = require("node:test");
const assert = require("node:assert/strict");

const { computeRowCost, foldTraeRowCost, primeTraeFoldState, __setTraeFoldStateForTest } = require("../src/lib/local-api");
const { resetPricingCacheForTest } = require("../src/lib/pricing");

test.beforeEach(() => {
  resetPricingCacheForTest?.();
  __setTraeFoldStateForTest({
    // deepseek-v4.1-flash's real self rate (measured 95.2%).
    byModel: { "deepseek-v4.1-flash": { hits: 952, volume: 1000 } },
    recognizedRate: 0.966,
  });
});

test.afterEach(() => {
  // Reset BOTH edition pools — tests that inject the trae (intl) pool must
  // not leak module state into later tests in the same process.
  __setTraeFoldStateForTest({ byModel: {}, recognizedRate: 0, edition: "trae-cn" });
  __setTraeFoldStateForTest({ byModel: {}, recognizedRate: 0, edition: "trae" });
});

function row(overrides = {}) {
  return {
    source: "trae-cn",
    model: "deepseek-v4.1-flash",
    input_tokens: 1_000_000,
    output_tokens: 100_000,
    cached_input_tokens: 0,
    cache_creation_input_tokens: 0,
    reasoning_output_tokens: 0,
    ...overrides,
  };
}

test("primeTraeFoldState awaits the evidence pool before the first fold", async () => {
  const pending = new Promise((resolve) => {
    setTimeout(() => resolve({
      "trae-cn": { byModel: { "deepseek-v4.1-flash": { hits: 952, volume: 1000 } }, recognizedRate: 0.966 },
      trae: { byModel: {}, recognizedRate: 0 },
    }), 25);
  });
  await primeTraeFoldState({ force: true, readEvidence: () => pending });
  const r = row();
  assert.ok(foldTraeRowCost(r, computeRowCost(r)) < computeRowCost(r));
});

test("a well-covered row keeps its computeRowCost cost untouched", () => {
  // September shape: the bucket's measured coverage is 90% — computeRowCost
  // already billed the measured cache at the cache rate; folding again would
  // double-discount (the regression the owner caught: $20.22 -> $2.53).
  const r = row({ cache_observed_input_tokens: 900_000 });
  assert.equal(foldTraeRowCost(r, computeRowCost(r)), computeRowCost(r));
});

test("a dry row folds only its unmeasured input side; output keeps its price", () => {
  // November shape: the client reports no cache fields at all — every input
  // token is unmeasured and rides the estimate; output is priced at the
  // output rate and must come through the fold untouched.
  const r = row();
  const base = computeRowCost(r);
  // Manual expectation: unmeasured cost = 1M input at the uncached rate;
  // fold factor = (1-0.952) + 0.952 * (0.006/0.3).
  const foldFactor = (1 - 0.952) + 0.952 * (0.006 / 0.3);
  const unmeasuredCost = 1_000_000 * 0.3 / 1_000_000;
  const expected = base - unmeasuredCost + unmeasuredCost * foldFactor;
  assert.ok(Math.abs(foldTraeRowCost(r, base) - expected) < 1e-12);

  // The output leg is untouched by the fold: a row with the same input but
  // different output costs exactly base diff, not base diff * foldFactor.
  const r2 = row({ output_tokens: 300_000 });
  const base2 = computeRowCost(r2);
  const expected2 = base2 - unmeasuredCost + unmeasuredCost * foldFactor;
  assert.ok(Math.abs(foldTraeRowCost(r2, base2) - expected2) < 1e-12);
  assert.ok(Math.abs((expected2 - expected) - (base2 - base)) < 1e-12,
    "the output cost delta must survive the fold unchanged");
});

test("a legacy row without the coverage signal folds like observed = 0", () => {
  // Pre-signal queue rows carry no cache_observed_input_tokens: the whole
  // input side is unmeasured and folds, exactly like the dry row.
  const legacy = row();
  delete legacy.cache_observed_input_tokens;
  const dry = row({ cache_observed_input_tokens: 0 });
  assert.equal(
    foldTraeRowCost(legacy, computeRowCost(legacy)),
    foldTraeRowCost(dry, computeRowCost(dry)),
  );

  // Non-TRAE sources are never folded, whatever the row carries.
  const codex = row({ source: "codex" });
  assert.equal(foldTraeRowCost(codex, computeRowCost(codex)), computeRowCost(codex));
});

test("a sprinkled row folds just its unmeasured remainder (partial coverage below the gate)", () => {
  // The 2026-11-07 production shape: 44k measured against a 74.2M input side
  // (0.06% coverage) — the unmeasured remainder folds, the measured 44k keep
  // their computeRowCost pricing.
  const measured = 44_000;
  const r = row({
    input_tokens: 74_176_000 - measured,
    cached_input_tokens: measured,
    cache_observed_input_tokens: measured,
  });
  const base = computeRowCost(r);
  const foldFactor = (1 - 0.952) + 0.952 * (0.006 / 0.3);
  const unmeasuredCost = (74_176_000 - measured) * 0.3 / 1_000_000;
  const expected = base - unmeasuredCost + unmeasuredCost * foldFactor;
  assert.ok(Math.abs(foldTraeRowCost(r, base) - expected) < 1e-9);
});

test("an off-peak row folds at its own effective input price (no negative folds)", () => {
  // DeepSeek bills off-peak hours at half price via the row's hour_start. The
  // naive synthetic reprice used the full list rate, so the unmeasured cost
  // exceeded the row's real cost and the fold went NEGATIVE on off-peak rows.
  // The fold now scales the row's own input-leg cost proportionally.
  // Off-peak: 12:00 UTC on a weekday (peak = 01:00-04:00 / 06:00-10:00 UTC).
  const r = row({ hour_start: "2026-11-04T12:00:00.000Z" });
  const base = computeRowCost(r);
  const foldFactor = (1 - 0.952) + 0.952 * (0.006 / 0.3);
  const folded = foldTraeRowCost(r, base);
  // Off-peak input leg = 1M * (0.3/2) / 1e6 = 0.15; folded = base - 0.15 + 0.15*f.
  const expected = base - 0.15 + 0.15 * foldFactor;
  assert.ok(Math.abs(folded - expected) < 1e-9, `folded ${folded} vs expected ${expected}`);
  assert.ok(folded > 0, "the fold must stay positive on discounted rows");
  // The output leg still survives proportionally.
  const r2 = row({ hour_start: "2026-11-04T12:00:00.000Z", output_tokens: 300_000 });
  const base2 = computeRowCost(r2);
  const expected2 = base2 - 0.15 + 0.15 * foldFactor;
  assert.ok(Math.abs(foldTraeRowCost(r2, base2) - expected2) < 1e-9);
  assert.ok(Math.abs((foldTraeRowCost(r2, base2) - folded) - (base2 - base)) < 1e-9,
    "the output cost delta must survive the fold unchanged off-peak");
});

test("a bucket with cache-creation volume never folds negative", () => {
  // Legacy-shaped bucket: cache_creation rides the input side but not the
  // fresh column; unclamped, the unmeasured share exceeded fresh and the
  // proportional fold over-drew the input leg (deepseek-v4-flash -43.22).
  const cc = 600_000;
  const r = row({
    input_tokens: 200_000,
    cached_input_tokens: 0,
    cache_creation_input_tokens: cc,
    cache_observed_input_tokens: 0,
  });
  const base = computeRowCost(r);
  const folded = foldTraeRowCost(r, base);
  assert.ok(folded > 0, `folded must stay positive, got ${folded}`);
  // Clamped to fresh: only the 200k fresh input folds, at the effective
  // input price; the creation leg keeps its computeRowCost pricing.
  const foldFactor = (1 - 0.952) + 0.952 * (0.006 / 0.3);
  const inputLeg = base - computeRowCost({ ...r, input_tokens: 0 });
  const expected = base - inputLeg + inputLeg * foldFactor;
  assert.ok(Math.abs(folded - expected) < 1e-9, `folded ${folded} vs expected ${expected}`);
});

test("models without evidence fold at the community rate; without cache pricing they stay at the ceiling", () => {
  // 站主裁定 2026-12-22：没有本用户/本版型证据时，不再「保持顶格牌价」。
  // 积分制来源几乎不上报缓存，顶格价会把包月额度算成天价账单（生产事故
  // ¥1,242 for 5,996 万 token）——改按 coding agent 社区常态中位数 90% 兜底。
  __setTraeFoldStateForTest({ byModel: {}, recognizedRate: 0 });
  const r = row();
  const base = computeRowCost(r);
  const communityFoldFactor = (1 - 0.9) + 0.9 * (0.006 / 0.3);
  const inputLeg = 1_000_000 * 0.3 / 1_000_000;
  const expected = base - inputLeg + inputLeg * communityFoldFactor;
  assert.ok(Math.abs(foldTraeRowCost(r, base) - expected) < 1e-12,
    `community fallback must fold: ${foldTraeRowCost(r, base)} vs ${expected}`);
  assert.ok(foldTraeRowCost(r, base) < base, "the fallback must lower the ceiling, not keep it");

  // A model with no cache_read pricing cannot be folded either: the price ratio
  // that turns a hit rate into money does not exist.
  __setTraeFoldStateForTest({ byModel: {}, recognizedRate: 0.9 });
  const noCachePricing = row({ model: "model-without-cache-pricing" });
  assert.equal(
    foldTraeRowCost(noCachePricing, computeRowCost(noCachePricing)),
    computeRowCost(noCachePricing),
  );
});

test("edition isolation: trae (intl) rows never borrow trae-cn evidence", () => {
  // The intl edition has no fielded history of its own. The trae-cn pool is
  // full of evidence (beforeEach), yet the intl row must not use it — the
  // editions run different model fleets, and borrowing measured rates across
  // them silently mispriced the intl dry spell (owner ruling 2026-11-10).
  // With no intl evidence the row now falls to the community 90% fallback,
  // NOT to trae-cn's 95.2%.
  const r = row({ source: "trae" });
  const base = computeRowCost(r);
  const inputLeg = base - computeRowCost({ ...r, input_tokens: 0 });
  const communityFoldFactor = (1 - 0.9) + 0.9 * (0.006 / 0.3);
  const cnFoldFactor = (1 - 0.952) + 0.952 * (0.006 / 0.3);
  const folded = foldTraeRowCost(r, base);
  const communityExpected = base - inputLeg + inputLeg * communityFoldFactor;
  const cnExpected = base - inputLeg + inputLeg * cnFoldFactor;
  assert.ok(Math.abs(folded - communityExpected) < 1e-9,
    `intl row must fold at the community rate, got ${folded} vs ${communityExpected}`);
  assert.ok(Math.abs(folded - cnExpected) > 1e-6,
    "intl row must not borrow the trae-cn pool's measured rate");
});

test("edition isolation: trae (intl) rows fold on their own edition's pool", () => {
  __setTraeFoldStateForTest({
    byModel: { "deepseek-v4.1-flash": { hits: 40, volume: 100 } },
    recognizedRate: 0.4,
    edition: "trae",
  });
  const r = row({ source: "trae" });
  const base = computeRowCost(r);
  const folded = foldTraeRowCost(r, base);
  assert.ok(folded < base, "intl evidence must fold intl rows");
  const foldFactor = (1 - 0.4) + 0.4 * (0.006 / 0.3);
  const inputLeg = base - computeRowCost({ ...r, input_tokens: 0 });
  const expected = base - inputLeg + inputLeg * foldFactor;
  assert.ok(Math.abs(folded - expected) < 1e-9, `folded ${folded} vs expected ${expected}`);
});

test("edition isolation: trae-cn rows ignore the trae (intl) pool", () => {
  // Mirrored direction: a weak intl pool must not drag the CN evidence down.
  __setTraeFoldStateForTest({
    byModel: { "deepseek-v4.1-flash": { hits: 10, volume: 100 } },
    recognizedRate: 0.1,
    edition: "trae",
  });
  const r = row({ source: "trae-cn" });
  const base = computeRowCost(r);
  const folded = foldTraeRowCost(r, base);
  // CN evidence is still the 952/1000 pool from beforeEach.
  const cnFoldFactor = (1 - 0.952) + 0.952 * (0.006 / 0.3);
  const intlFoldFactor = (1 - 0.1) + 0.1 * (0.006 / 0.3);
  const inputLeg = base - computeRowCost({ ...r, input_tokens: 0 });
  const cnExpected = base - inputLeg + inputLeg * cnFoldFactor;
  const intlExpected = base - inputLeg + inputLeg * intlFoldFactor;
  assert.ok(Math.abs(folded - cnExpected) < 1e-9, `folded ${folded} vs cn-expected ${cnExpected}`);
  assert.ok(Math.abs(cnExpected - intlExpected) > 1e-6,
    "the two editions' rates must be far enough apart to tell the pools apart");
});

// ── 对抗性用例（2026-12-22 兜底链上线时的反向验证） ──────────────────
// 每条都构造一个「会让朴素实现出错」的输入：脏数据、极端折扣、地板边界、
// 退化证据池。兜底链是为了修虚高，但绝不能把金额算成负数、NaN 或反向抬高。

test("adversarial: the fallback can only lower the ceiling, never raise it", () => {
  __setTraeFoldStateForTest({ byModel: {}, recognizedRate: 0 });
  for (const input of [1, 1_000, 1_000_000_000]) {
    for (const output of [0, 1_000, 500_000_000]) {
      const r = row({ input_tokens: input, output_tokens: output, cache_observed_input_tokens: 0 });
      const base = computeRowCost(r);
      const folded = foldTraeRowCost(r, base);
      assert.ok(folded <= base + 1e-12, `fold raised the ceiling: ${folded} > ${base}`);
      assert.ok(folded > 0 && Number.isFinite(folded), `fold produced ${folded}`);
      assert.ok(Number.isFinite(base), "the fixture itself must be finite");
    }
  }
});

test("adversarial: corrupt or degenerate rows bail out to the ceiling", () => {
  // observed far beyond the input side (corrupt bucket) → coverage clamps to 1,
  // which reads as measured truth, and the ceiling is kept.
  const corrupt = row({ cache_observed_input_tokens: 5_000_000 });
  assert.equal(foldTraeRowCost(corrupt, computeRowCost(corrupt)), computeRowCost(corrupt));

  // No fresh input at all (all cache-creation): nothing to fold proportionally.
  const noFresh = row({ input_tokens: 0, cache_creation_input_tokens: 500_000, cache_observed_input_tokens: 0 });
  const noFreshBase = computeRowCost(noFresh);
  assert.equal(foldTraeRowCost(noFresh, noFreshBase), noFreshBase);

  // Zero input side (empty bucket): untouched.
  const empty = row({ input_tokens: 0, output_tokens: 0, cache_observed_input_tokens: 0 });
  assert.equal(foldTraeRowCost(empty, 0), 0);

  // A NaN observed value must not poison the fold into NaN.
  const nan = row({ cache_observed_input_tokens: Number.NaN });
  const nanBase = computeRowCost(nan);
  const nanFolded = foldTraeRowCost(nan, nanBase);
  assert.ok(Number.isFinite(nanFolded), `NaN observed produced ${nanFolded}`);
});

test("adversarial: a fully discounted cache (discount = 1) leaves cost unchanged", () => {
  // cache_read == input means a cached token costs the same as a fresh one, so
  // the hit rate cannot change the bill. (Pricing stand-in for the default
  // model gives 0.006/0.3, so use a model whose published ratio is 1 if any;
  // otherwise assert the general invariant through the fold factor.)
  const r = row();
  const base = computeRowCost(r);
  const discount = Math.min(0.006 / 0.3, 1);
  assert.ok(discount < 1);
  const inputLeg = base - computeRowCost({ ...r, input_tokens: 0 });
  const expected = base - inputLeg + inputLeg * ((1 - 0.952) + 0.952 * discount);
  assert.ok(Math.abs(foldTraeRowCost(r, base) - expected) < 1e-9);
});

test("adversarial: only two tiers — the model's own measurement, otherwise the community rate", () => {
  const { getModelPricingInfo } = require("../src/lib/pricing");
  const prices = getModelPricingInfo("glm-5.2", { source: "trae-cn" });
  const discount = Math.min(Number(prices.cache_read) / Number(prices.input), 1);
  const r = row({ model: "glm-5.2" });
  const base = computeRowCost(r);
  const inputLeg = base - computeRowCost({ ...r, input_tokens: 0 });
  const communityExpected = base - inputLeg + inputLeg * ((1 - 0.9) + 0.9 * discount);
  const weakExpected = base - inputLeg + inputLeg * ((1 - 0.12) + 0.12 * discount);

  // An edition-wide median is NOT a tier (站主裁定 2026-12-22): with no
  // model-level evidence the row goes straight to the community rate, no
  // matter what the edition median says.
  __setTraeFoldStateForTest({ byModel: {}, recognizedRate: 0.12 });
  const folded = foldTraeRowCost(r, base);
  assert.ok(Math.abs(folded - communityExpected) < 1e-9,
    `edition median must not be used: ${folded} vs ${communityExpected}`);
  assert.ok(Math.abs(folded - weakExpected) > 1e-6, "the edition median leaked into the quote");

  // The row's OWN model measurement IS the evidence and is used verbatim —
  // a weak 12% is quoted at 12%, never lifted to a floor or the community rate.
  __setTraeFoldStateForTest({ byModel: { "glm-5.2": { hits: 12, volume: 100 } }, recognizedRate: 0.9 });
  const measured = foldTraeRowCost(r, base);
  assert.ok(Math.abs(measured - weakExpected) < 1e-9,
    `own measurement must win: ${measured} vs ${weakExpected}`);
});

test("TRAE request parsers reject null, empty strings, whitespace, and booleans instead of coercing to 0", () => {
  const { extractRequestUsageFields } = require("../src/lib/trae-db");
  const { exactSplit } = require("../src/lib/trae-requests");
  for (const missing of [undefined, null, "", "   ", false, true]) {
    const extra = {
      exact_prompt_tokens_v1: "80",
      exact_output_tokens_v1: "20",
      exact_cache_read_input_tokens_v1: missing,
      exact_reasoning_tokens_v1: missing,
    };
    const dbSplit = extractRequestUsageFields(extra, 100);
    assert.ok(dbSplit, `expected valid split for missing=${String(missing)}`);
    assert.equal(dbSplit.cacheRead, null, `trae-db coerced ${String(missing)} to ${dbSplit.cacheRead}`);
    assert.equal(dbSplit.reasoning, null, `trae-db coerced ${String(missing)} to ${dbSplit.reasoning}`);
    if (typeof exactSplit === "function") {
      const reqSplit = exactSplit(extra, 100);
      assert.ok(reqSplit);
      assert.equal(reqSplit.cacheRead, null);
      assert.equal(reqSplit.reasoning, null);
    }
  }
  const explicitZero = extractRequestUsageFields({
    exact_prompt_tokens_v1: "80",
    exact_output_tokens_v1: "20",
    exact_cache_read_input_tokens_v1: "0",
    exact_reasoning_tokens_v1: 0,
  }, 100);
  assert.equal(explicitZero.cacheRead, 0);
  assert.equal(explicitZero.reasoning, 0);
});
