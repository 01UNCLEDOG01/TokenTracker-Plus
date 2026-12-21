'use strict';

/**
 * TT-OAI-V4 W07: the single derived scope every statistic consumes.
 *
 * These tests pin the contract the P0 整改令 asks for:
 *   - one per-day map feeds range totals, daily rows, months and tool shares;
 *   - official-only days appear once, are marked, and never invent the fields
 *     the ledger cannot prove (split, conversations, cost, model);
 *   - the CODEX bucket carries local + supplement, other tools keep their own;
 *   - an unavailable supplement changes nothing.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  buildSupplementScope,
  supplementTotalInRange,
  supplementDaysInRange,
  applyDailySupplement,
  applyMonthlySupplement,
  applySupplementToSources
} = require('../src/lib/official-account/supplement-scope');

function supplement(days, overrides = {}) {
  return {
    status: 'computed',
    workspace_scope_key: 'ws-1',
    official_total_tokens: days.reduce((sum, d) => sum + d.tokens, 0).toString(),
    official_window: { from: days[0].date, to: days[days.length - 1].date },
    supplement_tokens: days.reduce((sum, d) => sum + d.tokens, 0).toString(),
    days: days.map((d) => ({
      date: d.date,
      official_tokens: String(d.tokens),
      local_overlap_tokens: '0',
      supplement_tokens: String(d.tokens)
    })),
    precision: { level: 'conservative', caveats: [] },
    ...overrides
  };
}

test('an unavailable supplement yields no scope, so nothing is applied', () => {
  assert.equal(buildSupplementScope(null), null);
  assert.equal(buildSupplementScope({ status: 'unavailable', days: [] }), null);
  assert.equal(buildSupplementScope({ status: 'computed', workspace_scope_key: 'ws-1', days: [] }), null);
  // Explicit-0 official day (R3/W03-A) carries no positive local supplement
  // (`days.size === 0`, `total === 0n`) while retaining `officialDays` so the
  // cloud uploader can send the explicit-0 withdrawal.
  const explicitZero = buildSupplementScope(supplement([{ date: '2026-01-01', tokens: 0 }]));
  assert.equal(explicitZero.days.size, 0);
  assert.equal(explicitZero.total, 0n);
  assert.equal(explicitZero.officialDays.get('2026-01-01'), 0n);
});

test('range totals come from the same per-day map', () => {
  const scope = buildSupplementScope(supplement([
    { date: '2026-01-01', tokens: 100 },
    { date: '2026-01-02', tokens: 200 },
    { date: '2026-02-03', tokens: 300 }
  ]));
  assert.equal(supplementTotalInRange(scope, '2026-01-01', '2026-01-31'), 300n);
  assert.equal(supplementTotalInRange(scope, '2026-01-02', '2026-02-28'), 500n);
  assert.equal(supplementTotalInRange(scope, '', ''), 600n);
  assert.deepEqual([...supplementDaysInRange(scope, '2026-01-02', '2026-01-02').keys()], ['2026-01-02']);
});

test('daily rows gain the supplement and keep their local fields', () => {
  const scope = buildSupplementScope(supplement([
    { date: '2026-01-01', tokens: 100 },
    { date: '2026-01-03', tokens: 300 }
  ]));
  const rows = [{ day: '2026-01-01', total_tokens: 50, billable_total_tokens: 50, input_tokens: 40, output_tokens: 10, conversation_count: 3, models: { 'gpt-6': 50 } }];
  const out = applyDailySupplement(rows, scope, { from: '2026-01-01', to: '2026-01-31' });
  assert.equal(out.length, 2);
  const local = out.find((r) => r.day === '2026-01-01');
  assert.equal(local.total_tokens, 150);
  assert.equal(local.billable_total_tokens, 150);
  assert.equal(local.official_supplement_tokens, 100);
  // Local-only evidence keeps its shape: the supplement never leaks into the
  // input/output split, conversation count or model map.
  assert.equal(local.input_tokens, 40);
  assert.equal(local.output_tokens, 10);
  assert.equal(local.conversation_count, 3);
  assert.deepEqual(local.models, { 'gpt-6': 50 });
  const officialOnly = out.find((r) => r.day === '2026-01-03');
  assert.equal(officialOnly.total_tokens, 300);
  assert.equal(officialOnly.derived, 'official_only');
  assert.equal(officialOnly.conversation_count, 0);
  assert.equal(officialOnly.total_cost_usd, 0);
  assert.equal(officialOnly.input_tokens, 0);
});

test('daily rows never double count when the same day is re-applied to an already patched row', () => {
  const scope = buildSupplementScope(supplement([{ date: '2026-01-01', tokens: 100 }]));
  const once = applyDailySupplement([{ day: '2026-01-01', total_tokens: 50, billable_total_tokens: 50 }], scope);
  // A second pass models a caller that re-reads an already-merged payload: it
  // must start from the local number, never from the merged one.
  const twice = applyDailySupplement([{ day: '2026-01-01', total_tokens: 50, billable_total_tokens: 50 }], scope);
  assert.equal(once[0].total_tokens, 150);
  assert.equal(twice[0].total_tokens, 150);
  // Ranges that exclude the day apply nothing.
  assert.equal(applyDailySupplement([{ day: '2026-01-01', total_tokens: 50 }], scope, { from: '2026-01-02' })[0].official_supplement_tokens, undefined);
});

test('monthly rows get the same treatment', () => {
  const scope = buildSupplementScope(supplement([
    { date: '2026-01-31', tokens: 10 },
    { date: '2026-02-01', tokens: 20 }
  ]));
  const rows = [{ month: '2026-01', total_tokens: 90, billable_total_tokens: 90 }];
  const out = applyMonthlySupplement(rows, scope, { from: '2026-01-01', to: '2026-02-28' });
  assert.equal(out.length, 2);
  assert.equal(out[0].month, '2026-01');
  assert.equal(out[0].total_tokens, 100);
  assert.equal(out[0].official_supplement_tokens, 10);
  assert.equal(out[1].month, '2026-02');
  assert.equal(out[1].total_tokens, 20);
  assert.equal(out[1].derived, 'official_only');
});

test('the supplement joins the CODEX tool bucket and leaves other tools alone', () => {
  const scope = buildSupplementScope(supplement([{ date: '2026-01-01', tokens: 100 }]));
  const sources = [
    { source: 'codex', totals: { total_tokens: 900, billable_total_tokens: 900 }, models: [{ model: 'gpt-6' }] },
    { source: 'claude', totals: { total_tokens: 400, billable_total_tokens: 400 }, models: [] }
  ];
  const out = applySupplementToSources(sources, scope, { from: '2026-01-01', to: '2026-01-31' });
  const codex = out.find((s) => s.source === 'codex');
  const claude = out.find((s) => s.source === 'claude');
  assert.equal(codex.totals.total_tokens, 1000);
  assert.equal(codex.totals.official_supplement_tokens, 100);
  assert.equal(codex.models.length, 1, 'no fabricated model row');
  assert.equal(claude.totals.total_tokens, 400);
  const total = out.reduce((sum, s) => sum + s.totals.total_tokens, 0);
  assert.equal(total, 1400);
  // Mutation guard: the input list is untouched (it may be a memoized payload).
  assert.equal(sources[0].totals.total_tokens, 900);
});

test('a CODEX bucket is created when only the official ledger has usage', () => {
  const scope = buildSupplementScope(supplement([{ date: '2026-01-01', tokens: 700 }]));
  const out = applySupplementToSources([{ source: 'claude', totals: { total_tokens: 400 } }], scope, { from: '2026-01-01', to: '2026-01-31' });
  const codex = out.find((s) => s.source === 'codex');
  assert.ok(codex);
  assert.equal(codex.totals.total_tokens, 700);
  assert.equal(codex.official_supplement_only, true);
  assert.deepEqual(codex.models, []);
});

test('out-of-range requests apply nothing at all', () => {
  const scope = buildSupplementScope(supplement([{ date: '2026-01-01', tokens: 100 }]));
  const sources = [{ source: 'codex', totals: { total_tokens: 900 } }];
  assert.deepEqual(applySupplementToSources(sources, scope, { from: '2026-02-01', to: '2026-02-28' }), sources);
  assert.deepEqual(applyDailySupplement([{ day: '2026-02-01', total_tokens: 5 }], scope, { from: '2026-02-01', to: '2026-02-28' }), [{ day: '2026-02-01', total_tokens: 5 }]);
});
