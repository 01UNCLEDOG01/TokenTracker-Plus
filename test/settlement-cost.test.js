'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  buildLocalModelIndex,
  componentCost,
  findSample,
  ratiosFromFacts,
  resolveSettlementDay,
} = require('../src/lib/official-account/settlement-cost');

const PRICE = { input: 8, output: 40, cache_read: 0.4, priority_multiplier: 2 };

function sampleIndex(day, model, facts) {
  return new Map([[day, new Map([[model, { tokens: 10_000_000, input: 400_000, cached: 9_400_000, output: 200_000, cost: 30, ...facts }]])]]);
}

test('component cost splits input / cached / output and never prices everything as one bucket', () => {
  // 1M tokens, 50% cache, 10% output:
  // fresh 450k * $8/M + cached 500k * $0.4/M + output 100k * $40/M
  const usd = componentCost({
    tokens: 1_000_000,
    cacheRate: 0.5,
    outputShare: 0.1,
    price: PRICE,
  });
  assert.equal(Math.round(usd * 1e6) / 1e6, 7.78);
});

test('cache rate boundaries: 0% and 100% stay finite and differ', () => {
  const none = componentCost({ tokens: 1_000_000, cacheRate: 0, outputShare: 0, price: PRICE });
  const all = componentCost({ tokens: 1_000_000, cacheRate: 1, outputShare: 0, price: PRICE });
  assert.equal(none, 8);
  assert.equal(Math.round(all * 1e6) / 1e6, 0.4);
  const out = componentCost({ tokens: 1_000_000, cacheRate: 1, outputShare: 1, price: PRICE });
  assert.equal(out, 40);
});

test('ratios derive from local same-model facts', () => {
  const ratios = ratiosFromFacts({ tokens: 10_000_000, input: 400_000, cached: 9_400_000, output: 200_000 });
  assert.equal(Math.round(ratios.cache_rate * 1e4) / 1e4, 0.9592);
  assert.equal(Math.round(ratios.output_share * 1e4) / 1e4, 0.02);
});

test('explicit model prices by component rates and honours the priority tier', () => {
  const index = sampleIndex('2026-12-18', 'gpt-6.2-astra', { cost: 60 });
  const res = resolveSettlementDay({
    day: '2026-12-18',
    tokens: 1_000_000,
    rules: [{ model: 'gpt-6.2-astra', from: '2026-12-18', service_tier: 'standard' }],
    priceFor: () => PRICE,
    sampleIndex: index,
  });
  assert.equal(res.mode, 'rule');
  assert.equal(res.meta.ratios_source, 'local_same_model_sample');
  assert.equal(res.meta.multiplier, 1);
  // sample: cache 9.4M/9.8M = 95.9%, output 200k/10M = 2%
  // fresh 40k*8 + cached 940k*0.4 + output 20k*40 = 0.32 + 0.376 + 0.8
  assert.equal(res.meta.rate_per_million_usd, 1.496);
});

test('auto tier copies the local priority multiplier when the sample paid it', () => {
  const index = sampleIndex('2026-12-18', 'gpt-6.3-astra', { cost: 60 });
  const res = resolveSettlementDay({
    day: '2026-12-18',
    tokens: 1_000_000,
    rules: [{ model: 'gpt-6.3-astra', from: '2026-12-01', service_tier: 'auto' }],
    priceFor: () => PRICE,
    sampleIndex: index,
  });
  assert.equal(res.meta.multiplier, 2);
  const standard = resolveSettlementDay({
    day: '2026-12-18',
    tokens: 1_000_000,
    rules: [{ model: 'gpt-6.3-astra', from: '2026-12-01', service_tier: 'standard' }],
    priceFor: () => PRICE,
    sampleIndex: index,
  });
  assert.equal(Math.round((res.usd / standard.usd) * 1000) / 1000, 2);
});

test('cross-date model switch picks the rule in force that day', () => {
  const rules = [
    { model: 'gpt-6.3-astra', from: '2026-01-01' },
    { model: 'gpt-6.2-astra', from: '2026-12-18' },
  ];
  const index = new Map([
    ['2026-12-17', new Map([['gpt-6.3-astra', { tokens: 5_000_000, input: 100_000, cached: 4_800_000, output: 100_000, cost: 10 }]])],
    ['2026-12-18', new Map([['gpt-6.2-astra', { tokens: 5_000_000, input: 100_000, cached: 4_800_000, output: 100_000, cost: 10 }]])],
  ]);
  const before = resolveSettlementDay({ day: '2026-12-17', tokens: 1_000_000, rules, priceFor: () => PRICE, sampleIndex: index });
  const after = resolveSettlementDay({ day: '2026-12-18', tokens: 1_000_000, rules, priceFor: () => PRICE, sampleIndex: index });
  assert.equal(before.meta.model, 'gpt-6.3-astra');
  assert.equal(after.meta.model, 'gpt-6.2-astra');
  assert.equal(before.meta.sample_day, '2026-12-17');
});

test('no price evidence and no sample degrade explicitly instead of guessing', () => {
  const noPrice = resolveSettlementDay({
    day: '2026-12-18',
    tokens: 1_000_000,
    rules: [{ model: 'mystery-model', from: '2026-12-01' }],
    priceFor: () => null,
    sampleIndex: new Map(),
  });
  assert.equal(noPrice.unavailable, 'no_price_evidence');

  const noSample = resolveSettlementDay({
    day: '2026-12-18',
    tokens: 1_000_000,
    rules: [{ model: 'gpt-6.2-astra', from: '2026-12-01' }],
    priceFor: () => PRICE,
    sampleIndex: new Map(),
  });
  assert.equal(noSample.unavailable, 'ratios_unavailable');

  const manual = resolveSettlementDay({
    day: '2026-12-18',
    tokens: 1_000_000,
    rules: [{ model: 'gpt-6.2-astra', from: '2026-12-01', cache_rate: 0, output_share: 0.5, service_tier: 'standard' }],
    priceFor: () => PRICE,
    sampleIndex: new Map(),
  });
  assert.equal(manual.mode, 'rule');
  assert.equal(manual.meta.cache_rate, 0);
  assert.equal(Math.round(manual.usd * 1e6) / 1e6, 24);
});

test('falls back to the labelled workspace mix when the named model has no sample', () => {
  const res = resolveSettlementDay({
    day: '2026-12-18',
    tokens: 1_000_000,
    rules: [{ model: 'gpt-6.2-astra', from: '2026-12-01', service_tier: 'standard' }],
    priceFor: () => PRICE,
    sampleIndex: new Map(),
    workspaceRatios: { cache_rate: 0.9, output_share: 0.01 },
  });
  assert.equal(res.mode, 'rule');
  assert.equal(res.meta.ratios_source, 'workspace_blend');
  // input 990k: cached 891k*0.4 + fresh 99k*8 + output 10k*40
  assert.equal(Math.round(res.usd * 1e6) / 1e6, 1.5484);

  const none = resolveSettlementDay({
    day: '2026-12-18',
    tokens: 1_000_000,
    rules: [{ model: 'gpt-6.2-astra', from: '2026-12-01' }],
    priceFor: () => PRICE,
    sampleIndex: new Map(),
    workspaceRatios: null,
  });
  assert.equal(none.unavailable, 'ratios_unavailable');
});

test('copies the workspace-observed tier only when it is clearly above standard', () => {
  const base = {
    day: '2026-12-18',
    tokens: 1_000_000,
    rules: [{ model: 'gpt-6.2-astra', from: '2026-12-01' }],
    priceFor: () => PRICE,
    sampleIndex: new Map(),
    workspaceRatios: { cache_rate: 0.9, output_share: 0.01 },
  };
  const tierIndex = new Map([['2026-12-18', { ratio: 2 }], ['2026-12-17', { ratio: 1.2 }]]);
  const priority = resolveSettlementDay({ ...base, workspaceTierIndex: tierIndex });
  assert.equal(priority.meta.multiplier, 2);
  assert.equal(priority.meta.tier_source, 'workspace_observed');
  assert.equal(Math.round(priority.usd * 1e4) / 1e4, 3.0968);

  const standard = resolveSettlementDay({
    ...base,
    workspaceTierIndex: new Map([['2026-12-18', { ratio: 1.2 }]]),
  });
  assert.equal(standard.meta.multiplier, 1);
});

test('tier_source names where every multiplier came from', () => {
  const rulePriority = resolveSettlementDay({
    day: '2026-12-18',
    tokens: 1_000_000,
    rules: [{ model: 'gpt-6.2-astra', from: '2026-12-18', service_tier: 'priority', cache_rate: 0.9, output_share: 0.01 }],
    priceFor: () => PRICE,
    sampleIndex: new Map(),
  });
  assert.equal(rulePriority.meta.multiplier, 2);
  assert.equal(rulePriority.meta.tier_source, 'service_tier_rule');

  const ruleStandard = resolveSettlementDay({
    day: '2026-12-18',
    tokens: 1_000_000,
    rules: [{ model: 'gpt-6.2-astra', from: '2026-12-18', service_tier: 'standard', cache_rate: 0.9, output_share: 0.01 }],
    priceFor: () => PRICE,
    sampleIndex: new Map(),
  });
  assert.equal(ruleStandard.meta.multiplier, 1);
  assert.equal(ruleStandard.meta.tier_source, 'service_tier_rule');

  const sameModel = resolveSettlementDay({
    day: '2026-12-18',
    tokens: 1_000_000,
    rules: [{ model: 'gpt-6.2-astra', from: '2026-12-01', service_tier: 'auto' }],
    priceFor: () => PRICE,
    sampleIndex: sampleIndex('2026-12-18', 'gpt-6.2-astra', { cost: 60 }),
  });
  assert.equal(sameModel.meta.tier_source, 'same_model_observed');
  assert.equal(sameModel.meta.multiplier, 2);

  const noEvidence = resolveSettlementDay({
    day: '2026-12-18',
    tokens: 1_000_000,
    rules: [{ model: 'gpt-6.2-astra', from: '2026-12-18', cache_rate: 0.9, output_share: 0.01 }],
    priceFor: () => PRICE,
    sampleIndex: new Map(),
    workspaceTierIndex: new Map([['2026-12-18', { ratio: 1.1 }]]),
  });
  assert.equal(noEvidence.meta.tier_source, 'standard_default');
  assert.equal(noEvidence.meta.multiplier, 1);
});

test('manual ratios at the edges never spill into another price bucket', () => {
  // 100% cache, no output: nothing is billed at the fresh-input or output rate.
  const allCached = resolveSettlementDay({
    day: '2026-12-18',
    tokens: 1_000_000,
    rules: [{ model: 'gpt-6.2-astra', from: '2026-12-18', service_tier: 'standard', cache_rate: 1, output_share: 0 }],
    priceFor: () => PRICE,
    sampleIndex: new Map(),
  });
  assert.equal(Math.round(allCached.usd * 1e6) / 1e6, 0.4);

  // 90% output, 0% cache: output dominates at $40/M.
  const outputHeavy = resolveSettlementDay({
    day: '2026-12-18',
    tokens: 1_000_000,
    rules: [{ model: 'gpt-6.2-astra', from: '2026-12-18', service_tier: 'standard', cache_rate: 0, output_share: 0.9 }],
    priceFor: () => PRICE,
    sampleIndex: new Map(),
  });
  // fresh 100k*8 + output 900k*40 = 0.8 + 36
  assert.equal(Math.round(outputHeavy.usd * 1e6) / 1e6, 36.8);
});

test('local model index keeps models and days apart', () => {
  const rows = [
    { source: 'codex', model: 'gpt-6.3-astra', date: '2026-12-18', total_tokens: 100, input_tokens: 10, cached_input_tokens: 80, output_tokens: 10, total_cost_usd: 1 },
    { source: 'codex', model: 'gpt-6.2-astra', date: '2026-12-18', total_tokens: 50, input_tokens: 5, cached_input_tokens: 40, output_tokens: 5, total_cost_usd: 2 },
    { source: 'claude', model: 'gpt-6.3-astra', date: '2026-12-18', total_tokens: 999 },
  ];
  const index = buildLocalModelIndex(rows, { rowDayKey: (r) => r.date, rowModel: (r) => r.model });
  assert.equal(index.get('2026-12-18').size, 2);
  assert.equal(index.get('2026-12-18').get('gpt-6.3-astra').tokens, 100);
  assert.equal(findSample(index, 'gpt-6.3-astra', '2026-12-18'), null, 'samples below the floor are ignored');
});
