'use strict';

/**
 * TT-OAI-V4 W01: official supplement engine.
 *
 * The supplement is the only number that may be added to the local home total,
 * so these tests pin the two things that can go wrong in production:
 *   - double counting (deduct too little → home total inflated), and
 *   - silent erasure (deduct too much / fabricate a zero).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  computeOfficialSupplement,
  sumSupplementForRange,
  PRECISION_LEVELS
} = require('../src/lib/official-account/supplement');

function official(overrides = {}) {
  return {
    workspace_scope_key: 'ws-1',
    account_alias: 'b44e81ce3333',
    trust_state: 'verified_official',
    timezone_status: 'utc_verified',
    date_alignment: 'verified',
    identity_stability: 'verified',
    merge_blocked_reason: null,
    plan_type: 'plus',
    daily: [
      { date: '2026-01-01', tokens: '100' },
      { date: '2026-01-02', tokens: '200' }
    ],
    lifetime_tokens: '300',
    window_start: '2026-01-01',
    window_end: '2026-01-02',
    history_window_guaranteed: true,
    missing_days_within_window: 0,
    stale: false,
    revision: { pending_confirmation: false },
    ...overrides
  };
}

function row(date, component, tokens) {
  return { date, component, tokens };
}

test('per-day floor: a day the official ledger already covers contributes 0', () => {
  const result = computeOfficialSupplement({
    official: official(),
    localRows: [
      row('2026-01-01', 'local_codex_first_party_bound', '40'),
      // Local exceeds the official bucket: residual must clamp at 0, never go negative.
      row('2026-01-02', 'local_codex_first_party_bound', '300')
    ]
  });
  assert.equal(result.status, 'computed');
  assert.equal(result.supplement_tokens, '60');
  assert.equal(result.local_overlap_tokens, '340');
  assert.equal(result.days_local_exceeds_official, 1);
  assert.deepEqual(result.days.map((d) => d.supplement_tokens), ['60', '0']);
});

test('local days without an official bucket contribute nothing and are not deducted', () => {
  const result = computeOfficialSupplement({
    official: official(),
    localRows: [row('2025-12-31', 'local_codex_first_party_bound', '9999')]
  });
  assert.equal(result.supplement_tokens, '300');
  assert.equal(result.local_overlap_tokens, '0');
});

test('only same-ledger Codex components are deducted', () => {
  const result = computeOfficialSupplement({
    official: official(),
    localRows: [
      row('2026-01-01', 'local_codex_unknown', '10'),
      row('2026-01-01', 'local_codex_first_party_unbound', '5'),
      row('2026-01-01', 'local_codex_proxy_unverified', '5'),
      // Proven other account / third-party endpoint / other provider family:
      row('2026-01-01', 'local_codex_other_account', '1000'),
      row('2026-01-01', 'local_codex_third_party', '1000'),
      row('2026-01-01', 'local_other_tools', '1000')
    ]
  });
  assert.equal(result.local_overlap_tokens, '20');
  // Day 1: 100 − 20 = 80. Day 2 has no local rows at all: 200.
  assert.equal(result.supplement_tokens, '280');
  assert.deepEqual(result.excluded_local, {
    other_account: '1000',
    third_party: '1000',
    other_tools: '1000'
  });
});

test('fail closed on an untrusted or inconsistent official ledger', () => {
  const cases = [
    { official: null, reason: 'official_ledger_unavailable' },
    { official: official({ trust_state: 'unverified' }), reason: 'official_trust_state_not_verified' },
    { official: official({ workspace_scope_key: null }), reason: 'official_workspace_identity_missing' },
    { official: official({ daily: [], lifetime_tokens: '0' }), reason: 'official_daily_buckets_missing' },
    { official: official({ lifetime_tokens: '301' }), reason: 'official_lifetime_mismatch_daily_sum' },
    { official: official({ history_window_guaranteed: null }), reason: 'official_history_window_guarantee_metadata_missing' },
    { official: official({ missing_days_within_window: null }), reason: 'official_missing_days_metadata_missing' },
    { official: official({ revision: { pending_confirmation: true } }), reason: 'official_revision_pending_confirmation' }
  ];
  for (const { official: input, reason } of cases) {
    const result = computeOfficialSupplement({
      official: input,
      localRows: [row('2026-01-01', 'local_codex_first_party_bound', '10')]
    });
    assert.equal(result.status, 'unavailable', reason);
    // A zero here would claim "nothing to add" — the number must be absent.
    assert.equal(result.supplement_tokens, null, reason);
    assert.deepEqual(result.reasons, [reason]);
  }
});

test('an unreadable local ledger never falls back to the whole official total', () => {
  const result = computeOfficialSupplement({ official: official(), localRows: null });
  assert.equal(result.status, 'unavailable');
  assert.equal(result.supplement_tokens, null);
  assert.deepEqual(result.reasons, ['local_ledger_unavailable']);
  assert.equal(result.official_total_tokens, '300');
});

test('invariants: 0 ≤ supplement ≤ official lifetime', () => {
  const result = computeOfficialSupplement({
    official: official(),
    localRows: [row('2026-01-01', 'local_codex_unknown', '1')]
  });
  const supplement = BigInt(result.supplement_tokens);
  assert.ok(supplement >= 0n);
  assert.ok(supplement <= BigInt(result.official_total_tokens));
});

test('precision: verified only when every caveat is cleared', () => {
  const clean = computeOfficialSupplement({
    official: official(),
    localRows: [row('2026-01-01', 'local_codex_first_party_bound', '10')]
  });
  assert.equal(clean.precision.level, PRECISION_LEVELS.VERIFIED);
  assert.deepEqual(clean.reasons, []);

  const caveated = computeOfficialSupplement({
    official: official({ timezone_status: 'unknown', date_alignment: 'unverified' }),
    localRows: []
  });
  assert.equal(caveated.precision.level, PRECISION_LEVELS.CONSERVATIVE);
  assert.ok(caveated.reasons.includes('official_day_boundary_unverified'));
});

test('precision degrades when the local overlap exceeds the official ledger', () => {
  const result = computeOfficialSupplement({
    official: official({ daily: [{ date: '2026-01-01', tokens: '100' }], lifetime_tokens: '100', window_end: '2026-01-01' }),
    localRows: [row('2026-01-01', 'local_codex_unknown', '500')]
  });
  assert.equal(result.supplement_tokens, '0');
  assert.equal(result.precision.level, PRECISION_LEVELS.DEGRADED);
  assert.ok(result.precision.caveats.includes('local_overlap_exceeds_official_total'));
});

test('rows with an unknown component are ignored and reported, never guessed', () => {
  const result = computeOfficialSupplement({
    official: official(),
    localRows: [
      { date: '2026-01-01', component: 'local_codex_future_component', tokens: '10' },
      { date: 'not-a-date', component: 'local_codex_unknown', tokens: '10' }
    ]
  });
  assert.equal(result.local_overlap_tokens, '0');
  assert.equal(result.supplement_tokens, '300');
  assert.ok(result.reasons.includes('local_rows_with_unknown_component_ignored'));
});

test('range sum only counts the requested days', () => {
  const result = computeOfficialSupplement({
    official: official(),
    localRows: []
  });
  assert.equal(sumSupplementForRange(result, '2026-01-02', '2026-01-02'), '200');
  assert.equal(sumSupplementForRange(result, '2026-01-01', '2026-01-02'), '300');
  assert.equal(sumSupplementForRange(result, null, null), '300');
  assert.equal(sumSupplementForRange({ status: 'unavailable' }, null, null), null);
});
