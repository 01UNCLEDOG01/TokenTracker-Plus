"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");

const { computeRowCost, computeRowSpeedTierSplit, getModelPricing } = require("../src/lib/pricing/index");

// gpt-6.1-sol carries priority_multiplier 2 and ultrafast_multiplier 6 in the
// curated overrides.
function codexRow(overrides = {}) {
  return {
    source: "codex",
    model: "gpt-6.1-sol",
    input_tokens: 2_000_000,
    cached_input_tokens: 0,
    cache_creation_input_tokens: 0,
    output_tokens: 400_000,
    reasoning_output_tokens: 0,
    total_tokens: 2_400_000,
    billable_total_tokens: 2_400_000,
    ...overrides,
  };
}

test("rows without any observed speed-tier subset return null", () => {
  assert.equal(computeRowSpeedTierSplit(codexRow()), null);
  // A non-codex row never carries the fields at all.
  assert.equal(computeRowSpeedTierSplit({ source: "claude", model: "x", input_tokens: 10 }), null);
});

test("a priority subset includes its standard base and multiplier", () => {
  const row = codexRow({
    priority_input_tokens: 1_000_000,
    priority_output_tokens: 100_000,
  });
  const split = computeRowSpeedTierSplit(row);
  assert.ok(split);
  assert.equal(split.priority_cost_usd, 6);
  assert.equal(split.ultrafast_cost_usd, 0);
  const standard = computeRowCost(codexRow({ input_tokens: 1_000_000, output_tokens: 300_000 }));
  assert.ok(Math.abs(computeRowCost(row) - (standard + split.priority_cost_usd)) < 1e-9);
});

test("both tiers present: full tier costs and the Standard remainder sum to the total", () => {
  const row = codexRow({
    priority_input_tokens: 1_000_000,
    priority_output_tokens: 100_000,
    ultrafast_input_tokens: 500_000,
    ultrafast_output_tokens: 50_000,
  });
  const split = computeRowSpeedTierSplit(row);
  assert.ok(split.priority_cost_usd > 0 && split.ultrafast_cost_usd > 0);
  assert.equal(split.priority_cost_usd, 6);
  assert.equal(split.ultrafast_cost_usd, 9);
  const base = computeRowCost(codexRow({ input_tokens: 500_000, output_tokens: 250_000 }));
  const total = computeRowCost(row);
  assert.ok(Math.abs(total - (base + split.priority_cost_usd + split.ultrafast_cost_usd)) < 1e-9);
  // Ultrafast bills at 3x the priority multiplier (6 vs 2) on the same rate
  // base; with different subset sizes just verify both scale above base share.
  assert.ok(split.ultrafast_cost_usd > 0);
});

test("authoritative-cost sources report zero split (total is provider-reported)", () => {
  const row = codexRow({ source: "grok", priority_input_tokens: 1_000_000, total_cost_usd: 5 });
  const split = computeRowSpeedTierSplit(row);
  assert.ok(split);
  assert.equal(split.priority_cost_usd, 0);
  assert.equal(split.ultrafast_cost_usd, 0);
});

test("an entirely Fast row assigns its full cost to Fast rather than to Standard", () => {
  const row = codexRow({ priority_input_tokens: 2_000_000, priority_output_tokens: 400_000 });
  assert.equal(computeRowSpeedTierSplit(row).priority_cost_usd, computeRowCost(row));
});

test("an entirely Ultrafast long-context row includes the tier's base and context cost", () => {
  const row = codexRow({
    long_context_input_tokens: 2_000_000, long_context_output_tokens: 400_000,
    ultrafast_input_tokens: 2_000_000, ultrafast_output_tokens: 400_000,
    ultrafast_long_context_input_tokens: 2_000_000, ultrafast_long_context_output_tokens: 400_000,
  });
  assert.equal(computeRowSpeedTierSplit(row).ultrafast_cost_usd, computeRowCost(row));
});

test("Priority premium applies only to Codex rows", () => {
  const base = codexRow({ input_tokens: 2_000_000, output_tokens: 0 });
  const withPriority = codexRow({
    input_tokens: 2_000_000,
    output_tokens: 0,
    priority_input_tokens: 1_000_000,
  });
  const standardCost = computeRowCost(base);
  const codexCost = computeRowCost(withPriority);
  const pricing = getModelPricing("gpt-6.1-sol");
  const expectedPremium = (pricing.priority_multiplier - 1) * (1_000_000 * pricing.input / 1_000_000);
  assert.ok(Math.abs(codexCost - (standardCost + expectedPremium)) < 1e-9, "Codex Priority bills the card multiplier on the subset");

  for (const source of ["cursor", "trae", "trae-cn", "claude"]) {
    const other = computeRowCost({ ...withPriority, source });
    assert.ok(
      Math.abs(other - standardCost) < 1e-9,
      `${source}: stale Priority columns must stay Standard (${other} != ${standardCost})`,
    );
  }
});

test("Ultrafast premium applies only to Codex rows", () => {
  const base = codexRow({ input_tokens: 2_000_000, output_tokens: 0 });
  const withUltrafast = codexRow({
    input_tokens: 2_000_000,
    output_tokens: 0,
    ultrafast_input_tokens: 1_000_000,
  });
  const standardCost = computeRowCost(base);
  assert.ok(computeRowCost(withUltrafast) > standardCost + 1e-9, "Codex Ultrafast still carries its premium");
  for (const source of ["cursor", "trae", "claude"]) {
    const other = computeRowCost({ ...withUltrafast, source });
    assert.ok(Math.abs(other - standardCost) < 1e-9, `${source}: stale Ultrafast columns stay Standard`);
  }
});

test("mixed Standard and Priority usage charges the premium only on the Priority subset", () => {
  const row = codexRow({
    input_tokens: 2_000_000,
    output_tokens: 0,
    priority_input_tokens: 1_000_000,
  });
  const pricing = getModelPricing("gpt-6.1-sol");
  const baseAll = (2_000_000 * pricing.input) / 1_000_000;
  const premium = (pricing.priority_multiplier - 1) * (1_000_000 * pricing.input) / 1_000_000;
  assert.ok(Math.abs(computeRowCost(row) - (baseAll + premium)) < 1e-9);
  const split = computeRowSpeedTierSplit(row);
  const standardOnly = computeRowCost(codexRow({ input_tokens: 1_000_000, output_tokens: 0 }));
  const priorityOnly = computeRowCost(codexRow({
    input_tokens: 1_000_000,
    output_tokens: 0,
    priority_input_tokens: 1_000_000,
  }));
  assert.ok(Math.abs(split.priority_cost_usd - priorityOnly) < 1e-9);
  assert.ok(Math.abs((standardOnly + split.priority_cost_usd) - computeRowCost(row)) < 1e-9);
});

test("non-2x Priority models use their card multiplier (gpt-5.5 = 2.5x)", () => {
  const pricing = getModelPricing("gpt-5.5");
  assert.equal(pricing.priority_multiplier, 2.5);
  const row = codexRow({
    model: "gpt-5.5",
    input_tokens: 1_000_000,
    output_tokens: 0,
    priority_input_tokens: 1_000_000,
  });
  const standard = (1_000_000 * pricing.input) / 1_000_000;
  const cost = computeRowCost(row);
  assert.ok(Math.abs(cost - pricing.priority_multiplier * standard) < 1e-9, `gpt-5.5 Priority ${cost}`);
  assert.notEqual(cost, 2 * standard);
  assert.ok(Math.abs(computeRowCost({ ...row, source: "claude" }) - standard) < 1e-9);
});
