'use strict';

/**
 * TT-OAI-V4 W08: token-amount badges use the unified (supplemented) figures.
 *
 * The official ledger publishes a per-day amount, so exactly the badges whose
 * threshold is an amount can use it:
 *   token_titan (lifetime) / big_day (one day) / full_blast + momentum (ISO week).
 *
 * Everything else must stay local-only because the official ledger cannot
 * prove it: no model, no session, no cost, no device, no input/output split,
 * no hour of day. In particular a positive official bucket is NOT treated as
 * an extra "active day", so marathoner / streak / weekend_warrior / iron_month
 * / phoenix do not move.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { computeLocalAchievements, computeLocalLeaderboard } = require('../src/lib/local-api');
const { probeDayBoundary } = require('../src/lib/official-account/day-boundary');

const M = 1_000_000;

function badge(badges, id) {
  return badges.find((b) => b.id === id);
}

function rows(spec) {
  // spec: [[hour_start, tokens, source?], ...]
  return spec.map(([hour_start, tokens, source = 'codex']) => ({
    hour_start,
    source,
    model: 'gpt-6.3-astra',
    total_tokens: tokens,
    output_tokens: 0,
    conversation_count: 1
  }));
}

test('W08 achievements: big_day counts a supplemented day, not a fabricated one', () => {
  const queueRows = rows([['2026-01-01T02:00:00.000Z', 5 * M]]);
  const base = computeLocalAchievements(queueRows, []);
  assert.equal(badge(base, 'big_day').tier, 0, '5M alone is below the bronze 10M line');

  const supplemented = computeLocalAchievements(queueRows, [], {
    officialSupplementDays: new Map([['2026-01-01', String(6 * M)]])
  });
  assert.equal(badge(supplemented, 'big_day').tier, 1, '5M local + 6M official = 11M crosses bronze');
  assert.equal(badge(supplemented, 'big_day').metric_value, 11 * M);
  assert.equal(badge(supplemented, 'big_day').achieved.bronze, '2026-01-01T00:00:00.000Z');
});

test('W08 achievements: lifetime and weekly badges see the supplement once', () => {
  const queueRows = rows([
    ['2026-01-01T02:00:00.000Z', 20 * M],
    ['2026-01-02T02:00:00.000Z', 20 * M]
  ]);
  const plain = computeLocalAchievements(queueRows, []);
  assert.equal(badge(plain, 'full_blast').tier, 0, '40M in one ISO week is under 50M');
  assert.equal(badge(plain, 'token_titan').tier, 0, '40M is under 100M');

  const supplemented = computeLocalAchievements(queueRows, [], {
    officialSupplementDays: new Map([
      ['2026-01-01', String(5 * M)],
      ['2026-01-03', String(5 * M)]
    ])
  });
  assert.equal(badge(supplemented, 'full_blast').tier, 1, '50M week crosses bronze');
  assert.equal(badge(supplemented, 'full_blast').achieved.bronze, '2026-01-03T00:00:00.000Z');
  assert.equal(badge(supplemented, 'token_titan').metric_value, 50 * M, 'total counted exactly once');
});

test('W08 achievements: no active-day, model, cost or session badge is invented', () => {
  const queueRows = rows([['2026-01-01T02:00:00.000Z', 2 * M]]);
  const supplemented = computeLocalAchievements(queueRows, [], {
    officialSupplementDays: new Map([
      ['2026-01-01', String(50 * M)],
      ['2026-01-05', String(80 * M)],
      ['2026-01-06', String(90 * M)]
    ])
  });
  // 3 extra date keys must NOT become active days, streaks or weekend days.
  assert.equal(badge(supplemented, 'marathoner').metric_value, 1);
  assert.equal(badge(supplemented, 'streak').metric_value, 1);
  assert.equal(badge(supplemented, 'iron_month').metric_value, 1);
  assert.equal(badge(supplemented, 'weekend_warrior').metric_value, 0);
  // Model / cost / session / cache badges stay on local evidence.
  assert.equal(badge(supplemented, 'polyglot').metric_value, 1);
  assert.equal(badge(supplemented, 'real_money').metric_value, 0);
  assert.equal(badge(supplemented, 'cache_alchemist').metric_value, 0);
  // The GPT-family badge stays at the local 2M: the official ledger never says
  // which model produced the extra tokens, so it must not be attributed to gpt-*.
  assert.equal(badge(supplemented, 'closed_source_loyalist').metric_value, 2 * M);
  // big_day legitimately grows — it is an amount.
  assert.equal(badge(supplemented, 'big_day').metric_value, 90 * M, 'best day is the official bucket itself');
});

test('W08 achievements: leaderboard badges use the same per-day supplement', () => {
  const queueRows = rows([['2026-01-01T02:00:00.000Z', 5 * M]]);
  const scope = {
    days: new Map([['2026-01-01', 6n * BigInt(M)]]),
    months: new Map(),
    total: 6n * BigInt(M),
    from: '2026-01-01',
    to: '2026-01-01'
  };
  const leaderboard = computeLocalLeaderboard(queueRows, [], {
    period: 'all',
    nowMs: Date.parse('2026-01-02T00:00:00Z'),
    supplementScope: scope
  });
  assert.equal(leaderboard.me.total_tokens, 11 * M);
  const bigDay = leaderboard.me.badges.find((b) => b.id === 'big_day');
  assert.equal(bigDay.tier, 1, 'the leaderboard must not disagree with the achievements page');
});

test('W08 day boundary: the probe measures candidate offsets without moving any bucket', () => {
  const officialDays = [
    { date: '2026-01-01', tokens: 1000 },
    { date: '2026-01-02', tokens: 1000 }
  ];
  // Local usage at 23:30Z on Jan 1 belongs to Jan 1 under UTC, to Jan 2 under +8.
  const localRows = [
    { hour_start: '2026-01-01T23:30:00.000Z', total_tokens: 900 },
    { hour_start: '2026-01-01T01:00:00.000Z', total_tokens: 200 }
  ];
  const report = probeDayBoundary({ officialDays, localRows, offsets: [0, 480] });
  const utc = report.candidates.find((c) => c.offset_minutes === 0);
  const plus8 = report.candidates.find((c) => c.offset_minutes === 480);
  assert.equal(utc.days.find((d) => d.date === '2026-01-01').local, 1100);
  assert.equal(utc.days_local_exceeds_official, 1, 'UTC puts 1100 against a 1000 bucket');
  assert.equal(plus8.days.find((d) => d.date === '2026-01-02').local, 900);
  assert.equal(plus8.days_local_exceeds_official, 0);
  assert.equal(report.official_total_tokens, 2000, 'official total is reported untouched');
  assert.equal(report.verdict, 'diagnostic_only');
  // Nothing in the report rewrites the official buckets.
  for (const candidate of report.candidates) {
    const sum = candidate.days.reduce((acc, d) => acc + d.official, 0);
    assert.equal(sum, 2000);
  }
});
