'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { estimateSupplementCost, summarizeSupplementCost } = require('../src/lib/official-account/supplement-cost');

const PRICE = { input: 8, output: 40, cache_read: 0.4, priority_multiplier: 2 };
const DAYS = new Map([['2026-12-18', 1_000_000]]);
const CODEX_DAILY = new Map([['2026-12-18', { tokens: 2_000_000, cost: 3 }]]);

function run(settlement) {
  const plan = estimateSupplementCost({
    days: DAYS,
    codexDaily: CODEX_DAILY,
    window: { from: '2026-12-18', to: '2026-12-18' },
    settlement,
  });
  return { plan, summary: summarizeSupplementCost(plan, '2026-12-18', '2026-12-18') };
}

test('auto pricing stays the default when no rule exists', () => {
  const { plan, summary } = run({ rules: [], priceFor: () => PRICE });
  assert.equal(plan.method, 'same_day_local_blend');
  // local 3 USD / 2M tokens => 1.5 USD per 1M on 1M supplement
  assert.equal(summary.cost_usd, 1.5);
  assert.equal(summary.days, 1);
  assert.equal(summary.rate_per_million_usd, 1.5);
});

test('a rule changes only money, never the tokens', () => {
  const auto = run({ rules: [], priceFor: () => PRICE });
  const priced = run({
    rules: [{ model: 'gpt-6.2-astra', from: '2026-12-18', cache_rate: 0.95, output_share: 0.02, service_tier: 'priority' }],
    priceFor: () => PRICE,
  });
  assert.equal(priced.summary.days, auto.summary.days);
  assert.equal(priced.plan.by_day.size, auto.plan.by_day.size);
  assert.equal(priced.plan.by_day.get('2026-12-18').tokens, undefined);
  assert.equal(priced.plan.by_day.size, 1);
  assert.notEqual(priced.summary.cost_usd, auto.summary.cost_usd);
  // input 980k: cached 931k*0.4 + fresh 49k*8 + output 20k*40 = 0.3724+0.392+0.8
  // = 1.5644, x2 priority
  assert.equal(priced.summary.cost_usd, 3.1288);
  assert.equal(priced.summary.method, 'settlement_model');
  assert.equal(priced.summary.settlement.model, 'gpt-6.2-astra');
  assert.equal(priced.summary.settlement.ratios_source, 'manual');
});

test('an unpriced rule day is reported as partial instead of falling back to a guessed price', () => {
  const { plan, summary } = run({
    rules: [{ model: 'unpriced-model', from: '2026-12-18' }],
    priceFor: () => null,
  });
  assert.equal(plan.by_day.get('2026-12-18').usd, null);
  assert.equal(plan.by_day.get('2026-12-18').reason, 'no_price_evidence');
  // Nothing in range could be priced, so there is no summary to show.
  assert.equal(summary, null);
});
