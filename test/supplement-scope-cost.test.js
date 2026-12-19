'use strict';

/**
 * TT-OAI-V4 W11 (P0 口径纠偏): the supplement is ordinary Codex consumption.
 *
 * Token counts were already folded in by W07; the value was not. These tests
 * pin the money contract:
 *   - the daily / monthly aggregates add the estimated supplement value to
 *     `total_cost_usd` and say the figure is estimated;
 *   - the derived model row carries the value but never fabricates an
 *     input/output/cache split;
 *   - the candidate overlap stays an evidence field and is never subtracted.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  buildSupplementScope,
  applyDailySupplement,
  applyMonthlySupplement,
  applySupplementToSources,
} = require('../src/lib/official-account/supplement-scope');

function supplementView() {
  return {
    status: 'computed',
    workspace_scope_key: 'ws-1',
    official_total_tokens: '5000',
    supplement_tokens: '3000',
    local_overlap_tokens: '9000',
    precision: { level: 'verified' },
    official_window: { from: '2026-12-17', to: '2026-12-18' },
    days: [
      { date: '2026-12-17', official_tokens: '2000', local_tokens: '500', supplement_tokens: '1500' },
      { date: '2026-12-18', official_tokens: '3000', local_tokens: '1000', supplement_tokens: '2000' },
    ],
  };
}

function localDaily() {
  return [
    { day: '2026-12-17', total_tokens: 500, total_cost_usd: 0.5 },
    { day: '2026-12-18', total_tokens: 1000, total_cost_usd: 1.0 },
  ];
}

test('daily rows gain the supplement value and stay flagged as estimated', () => {
  const scope = buildSupplementScope(supplementView());
  const rows = applyDailySupplement(localDaily(), scope, {
    from: '2026-12-18',
    to: '2026-12-18',
    costByDay: new Map([['2026-12-18', 2.5]]),
  });
  const day = rows.find((row) => row.day === '2026-12-18');
  assert.equal(day.official_supplement_tokens, 2000);
  assert.equal(day.official_supplement_cost_usd, 2.5);
  assert.equal(day.cost_is_estimated, true);
  // 1.0 local + 2.5 estimated supplement
  assert.ok(Math.abs(day.total_cost_usd - 3.5) < 1e-9);
});

test('a day with no priced supplement keeps its local cost untouched', () => {
  const scope = buildSupplementScope(supplementView());
  const rows = applyDailySupplement(localDaily(), scope, {
    from: '2026-12-17',
    to: '2026-12-17',
    costByDay: new Map(),
  });
  const day = rows.find((row) => row.day === '2026-12-17');
  assert.equal(day.official_supplement_cost_usd, undefined);
  assert.ok(Math.abs(day.total_cost_usd - 0.5) < 1e-9);
});

test('monthly rows add the range value once', () => {
  const scope = buildSupplementScope(supplementView());
  const months = applyMonthlySupplement(
    [{ month: '2026-12', total_tokens: 1000, total_cost_usd: 1.0 }],
    scope,
    { from: '2026-12-01', to: '2026-12-31', costByDay: new Map([['2026-12-17', 1.5], ['2026-12-18', 2.5]]) }
  );
  const month = months.find((row) => row.month === '2026-12');
  assert.equal(month.official_supplement_tokens, 3500);
  assert.ok(Math.abs(month.official_supplement_cost_usd - 4.0) < 1e-9);
  assert.ok(Math.abs(month.total_cost_usd - 5.0) < 1e-9);
});

test('the derived model row carries value but no invented token split', () => {
  const scope = buildSupplementScope(supplementView());
  const sources = applySupplementToSources(
    [{ source: 'codex', totals: { total_tokens: 1000, total_cost_usd: 1.0 }, models: [] }],
    scope,
    { from: '2026-12-01', to: '2026-12-31' },
    { source: 'codex', costUsd: 4.0 }
  );
  const codex = sources.find((source) => source.source === 'codex');
  assert.equal(codex.totals.total_tokens, 4500);
  assert.equal(codex.totals.official_supplement_tokens, 3500);
  assert.ok(Math.abs(codex.totals.total_cost_usd - 5.0) < 1e-9);

  const derived = codex.models.find((model) => model.derived === 'official_supplement_estimate');
  assert.ok(derived);
  assert.equal(derived.totals.total_tokens, 3500);
  assert.ok(Math.abs(derived.totals.total_cost_usd - 4.0) < 1e-9);
  // No fabricated usage shape: a value is attached, a breakdown is not.
  assert.equal(derived.totals.input_tokens, 0);
  assert.equal(derived.totals.output_tokens, 0);
  assert.equal(derived.totals.cached_input_tokens, 0);
  assert.equal(derived.totals.conversation_count, 0);
});

test('the candidate overlap is never subtracted from the official total', () => {
  const scope = buildSupplementScope(supplementView());
  const sources = applySupplementToSources(
    [{ source: 'codex', totals: { total_tokens: 1000, total_cost_usd: 1.0 }, models: [] }],
    scope,
    {},
    { source: 'codex', costUsd: 0 }
  );
  const codex = sources.find((source) => source.source === 'codex');
  // supplement is official − actual deduction, per day. Here 1500 + 2000 = 3500
  // while local_overlap_tokens is 9000; using the overlap would flip the sign.
  assert.equal(codex.totals.official_supplement_tokens, 3500);
  assert.ok(codex.totals.official_supplement_tokens < 9000);
});
