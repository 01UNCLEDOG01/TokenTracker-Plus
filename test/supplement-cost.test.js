'use strict';

/**
 * TT-OAI-V4 W11 (P0 口径纠偏): the official supplement is ordinary Codex usage,
 * so it must carry a value. These tests pin the rules that make the estimate
 * defensible instead of arbitrary:
 *   - the price comes from this machine's own Codex evidence, not a guess;
 *   - a day with its own well-sampled Codex rate wins over a window average;
 *   - no evidence means "unavailable", never a silent zero;
 *   - the range summary describes only the days it actually covers.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  buildCodexDailyCostIndex,
  estimateSupplementCost,
  summarizeSupplementCost,
  supplementCostInRange,
  supplementCostByDay,
  METHOD,
} = require('../src/lib/official-account/supplement-cost');

const DAY = 24 * 60 * 60 * 1000;

function rowsFor(days) {
  return days.map(([day, tokens, cost]) => ({
    source: 'codex',
    hour_start: `${day}T10:00:00.000Z`,
    total_tokens: tokens,
    total_cost_usd: cost,
  }));
}

function dayKey(row) {
  return String(row.hour_start).slice(0, 10);
}

test('daily index aggregates local codex tokens and cost per day', () => {
  const index = buildCodexDailyCostIndex(
    [
      { source: 'codex', hour_start: '2026-12-18T01:00:00.000Z', total_tokens: 100, total_cost_usd: 0.0001 },
      { source: 'codex', hour_start: '2026-12-18T02:00:00.000Z', total_tokens: 200, total_cost_usd: 0.0002 },
      { source: 'claude', hour_start: '2026-12-18T03:00:00.000Z', total_tokens: 999, total_cost_usd: 9 },
    ],
    { rowDayKey: dayKey, priceRow: (row) => row.total_cost_usd }
  );
  const day = index.get('2026-12-18');
  assert.equal(day.tokens, 300);
  assert.ok(Math.abs(day.cost - 0.0003) < 1e-12);
});

test('a well-sampled same-day rate is used as-is', () => {
  const tokens = 5_000_000;
  const plan = estimateSupplementCost({
    days: new Map([['2026-12-18', BigInt(tokens)]]),
    codexDaily: buildCodexDailyCostIndex(
      rowsFor([['2026-12-18', 2_000_000, 2.0]]),
      { rowDayKey: dayKey, priceRow: (row) => row.total_cost_usd }
    ),
    window: { from: '2026-12-18', to: '2026-12-18' },
  });
  assert.equal(plan.method, METHOD.SAME_DAY);
  // 2.0 USD / 2M tokens = 1.0 USD per million.
  assert.ok(Math.abs(plan.by_day.get('2026-12-18').rate_per_million_usd - 1) < 1e-9);
  assert.ok(Math.abs(supplementCostInRange(plan, '2026-12-18', '2026-12-18') - 5) < 1e-9);
});

test('a thinly sampled day falls back to the window rate', () => {
  const plan = estimateSupplementCost({
    days: new Map([
      ['2026-12-18', BigInt(10_000_000)],
      ['2026-12-17', BigInt(1_000)],
    ]),
    codexDaily: buildCodexDailyCostIndex(
      rowsFor([
        ['2026-12-18', 500, 0.5], // 1M USD/token is absurd, but too few tokens to trust
        ['2026-12-17', 4_000_000, 2.0], // 0.5 USD per million
      ]),
      { rowDayKey: dayKey, priceRow: (row) => row.total_cost_usd }
    ),
    window: { from: '2026-12-17', to: '2026-12-18' },
  });
  assert.equal(plan.by_day.get('2026-12-18').method, METHOD.WINDOW);
  // Window blend: (0.5 + 2.0) USD over (500 + 4,000,000) tokens.
  const windowRate = 2.5 / 4_000_500 * 1e6;
  assert.ok(Math.abs(plan.by_day.get('2026-12-18').rate_per_million_usd - windowRate) < 1e-6);
});

test('no price evidence yields unavailable with a null total, never zero', () => {
  const plan = estimateSupplementCost({
    days: new Map([['2026-12-18', BigInt(1_000_000)]]),
    codexDaily: buildCodexDailyCostIndex([], { rowDayKey: dayKey, priceRow: (row) => row.total_cost_usd }),
    window: { from: '2026-12-18', to: '2026-12-18' },
  });
  assert.equal(plan.available, false);
  assert.equal(plan.total_usd, null);
  assert.equal(supplementCostInRange(plan, '2026-12-18', '2026-12-18'), 0);
});

test('the range summary describes only the days inside the range', () => {
  // A plan covering three days, but the page asks for one: the method and rate
  // must describe that day, not the plan-wide blend.
  const plan = estimateSupplementCost({
    days: new Map([
      ['2026-12-16', BigInt(1_000_000)],
      ['2026-12-17', BigInt(1_000_000)],
      ['2026-12-18', BigInt(4_000_000)],
    ]),
    codexDaily: buildCodexDailyCostIndex(
      rowsFor([
        ['2026-12-16', 500, 0.0002], // too thin to trust on its own
        ['2026-12-17', 500, 0.0002], // too thin to trust on its own
        ['2026-12-18', 5_000_000, 5.0], // 1.0 USD/M, well sampled
      ]),
      { rowDayKey: dayKey, priceRow: (row) => row.total_cost_usd }
    ),
    window: { from: '2026-12-16', to: '2026-12-18' },
  });
  assert.equal(plan.method, METHOD.MIXED);

  const oneDay = summarizeSupplementCost(plan, '2026-12-18', '2026-12-18');
  assert.equal(oneDay.days, 1);
  assert.equal(oneDay.method, METHOD.SAME_DAY);
  assert.ok(Math.abs(oneDay.cost_usd - 4) < 1e-9);
  assert.ok(Math.abs(oneDay.rate_per_million_usd - 1) < 1e-9);

  const allDays = summarizeSupplementCost(plan, '2026-12-16', '2026-12-18');
  assert.equal(allDays.days, 3);
  // The two thin days price at the window rate; the 18th keeps its own rate.
  const windowRate = 5.0004 / 5_001_000;
  const expectedUsd = 1_000_000 * windowRate + 1_000_000 * windowRate + 4;
  assert.ok(Math.abs(allDays.cost_usd - expectedUsd) < 1e-6);
  assert.ok(Math.abs(allDays.rate_per_million_usd - (expectedUsd / 6)) < 1e-6);
});

test('cost by day only exposes priced days', () => {
  const plan = estimateSupplementCost({
    days: new Map([['2026-12-18', BigInt(2_000_000)]]),
    codexDaily: buildCodexDailyCostIndex(
      rowsFor([['2026-12-18', 2_000_000, 1.0]]),
      { rowDayKey: dayKey, priceRow: (row) => row.total_cost_usd }
    ),
    window: { from: '2026-12-18', to: '2026-12-18' },
  });
  const byDay = supplementCostByDay(plan);
  assert.ok(byDay instanceof Map);
  // 2M supplement tokens at the day's own 0.5 USD/M rate.
  assert.ok(Math.abs(byDay.get('2026-12-18') - 1) < 1e-9);
});

test('a stale day outside the official window still prices from history', () => {
  const plan = estimateSupplementCost({
    days: new Map([['2026-01-05', BigInt(1_000_000)]]),
    codexDaily: buildCodexDailyCostIndex(
      rowsFor([['2026-12-18', 10_000_000, 3.0]]),
      { rowDayKey: dayKey, priceRow: (row) => row.total_cost_usd }
    ),
    window: { from: '2026-12-01', to: '2026-12-10' },
  });
  assert.equal(plan.available, true);
  assert.equal(plan.by_day.get('2026-01-05').method, METHOD.HISTORY);
  assert.ok(Math.abs(plan.by_day.get('2026-01-05').rate_per_million_usd - 0.3) < 1e-9);
});
