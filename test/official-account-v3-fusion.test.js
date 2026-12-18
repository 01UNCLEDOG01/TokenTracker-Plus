'use strict';

/**
 * TT-OAI-V3 W03 acceptance: evidence-tiered fusion.
 *
 * - soft identity blocks (identity_stability unverified / merge blocked) may
 *   only block exact merge; the official ledger still enters a conservative
 *   range and identity-bound local rows stay in the upper-bound risk band.
 * - hard problems (trust state, missing/mismatch metadata) still degrade to
 *   independent_only.
 * - local_breakdown exposes per-component local totals for audit/UI.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  FUSION_STATUS,
  LOCAL_COMPONENTS,
  computeFusion
} = require('../src/lib/official-account/fusion');

function eligibleOfficial(overrides = {}) {
  return {
    workspace_scope_key: 'ws-scope-1',
    account_alias: '9d86de5adc41',
    identity_stability: 'verified',
    merge_blocked_reason: null,
    trust_state: 'verified_official',
    timezone_status: 'utc_verified',
    date_alignment: 'verified',
    daily: [{ date: '2026-01-01', tokens: '1000' }],
    lifetime_tokens: '1000',
    window_start: '2026-01-01',
    window_end: '2026-01-01',
    history_window_guaranteed: true,
    missing_days_within_window: 0,
    stale: false,
    revision: { pending_confirmation: false },
    ...overrides
  };
}

const C = LOCAL_COMPONENTS;

test('V3 W03: soft identity block keeps official in range, bound rows stay at risk, exact withheld', () => {
  const result = computeFusion({
    official: eligibleOfficial({
      identity_stability: 'unverified',
      merge_blocked_reason: 'workspace_or_member_identity_not_proven'
    }),
    localRows: [
      { date: '2026-01-01', component: C.FIRST_PARTY_BOUND, tokens: '500' }
    ]
  });
  assert.equal(result.status, FUSION_STATUS.BOUNDED);
  assert.equal(result.official_included, true);
  assert.equal(result.exact_total_tokens, null);
  assert.equal(result.lower_bound_tokens, '1000');
  assert.equal(result.upper_bound_tokens, '1500');
  assert.equal(result.breakdown.local_first_party_bound_dropped_as_covered, '0');
  assert.equal(result.breakdown.local_unverified_overlap_at_risk, '500');
  assert.ok(result.reasons.includes('official_identity_stability_not_verified'));
  assert.ok(result.reasons.includes('official_identity_merge_blocked'));
  assert.ok(result.reasons.includes('local_rows_with_unverified_overlap_reported_as_range'));
});

test('V3 W03: hard problems still degrade to independent_only even with soft blocks', () => {
  const result = computeFusion({
    official: eligibleOfficial({
      trust_state: 'provisional',
      identity_stability: 'unverified'
    }),
    localRows: [
      { date: '2026-01-01', component: C.FIRST_PARTY_BOUND, tokens: '500' },
      { date: '2026-01-02', component: C.OTHER_TOOLS, tokens: '20' }
    ]
  });
  assert.equal(result.status, FUSION_STATUS.INDEPENDENT_ONLY);
  assert.equal(result.official_included, false);
  assert.equal(result.exact_total_tokens, null);
  assert.equal(result.lower_bound_tokens, '520');
  assert.equal(result.upper_bound_tokens, '520');
  assert.ok(result.reasons.includes('official_trust_state_not_verified_official'));
});

test('V3 W03: unverified timezone + coverage + soft identity => bounded range with transparent breakdown', () => {
  const official = {
    workspace_scope_key: '3d33189600d50f61',
    account_alias: '9d86de5adc41',
    identity_stability: 'unverified',
    merge_blocked_reason: 'workspace_or_member_identity_not_proven',
    trust_state: 'verified_official',
    timezone_status: 'unknown',
    date_alignment: 'unverified',
    daily: [
      { date: '2026-12-04', tokens: '100' },
      { date: '2026-12-05', tokens: '200' },
      { date: '2026-12-11', tokens: '300' }
    ],
    lifetime_tokens: '600',
    window_start: '2026-12-04',
    window_end: '2026-12-17',
    history_window_guaranteed: false,
    missing_days_within_window: 11,
    stale: false,
    revision: { pending_confirmation: false }
  };
  const localRows = [
    // identity-bound rows across boundary / interior / outside-window
    { date: '2026-12-04', component: C.FIRST_PARTY_BOUND, tokens: '40' },
    { date: '2026-12-05', component: C.FIRST_PARTY_BOUND, tokens: '50' },
    { date: '2026-12-17', component: C.FIRST_PARTY_BOUND, tokens: '30' },
    { date: '2026-12-18', component: C.FIRST_PARTY_BOUND, tokens: '20' },
    { date: '2026-12-19', component: C.FIRST_PARTY_BOUND, tokens: '10' },
    // proven non-official / other tools
    { date: '2026-12-06', component: C.OTHER_ACCOUNT, tokens: '70' },
    { date: '2026-12-10', component: C.OTHER_TOOLS, tokens: '5' },
    { date: '2026-12-20', component: C.OTHER_TOOLS, tokens: '7' },
    { date: '2026-12-16', component: C.THIRD_PARTY, tokens: '2' },
    // risky / unproven
    { date: '2026-12-15', component: C.UNKNOWN, tokens: '3' },
    { date: '2026-12-07', component: C.PROXY_UNVERIFIED, tokens: '1' },
    { date: '2026-12-08', component: C.FIRST_PARTY_UNBOUND, tokens: '4' }
  ];
  const result = computeFusion({ official, localRows });
  assert.equal(result.status, FUSION_STATUS.BOUNDED);
  assert.equal(result.official_included, true);
  assert.equal(result.exact_total_tokens, null);
  // W07: only source-family-proven OTHER_TOOLS (inside 5 + outside 7) enters
  // the lower bound. OTHER_ACCOUNT / THIRD_PARTY / UNKNOWN / PROXY /
  // FIRST_PARTY_UNBOUND and all identity-bound rows stay in the risk band.
  // lower = official 600 + proven OTHER_TOOLS 12
  assert.equal(result.lower_bound_tokens, '612');
  // risk = every other local row (150 bound + 70 other_account + 2 third_party + 3 unknown + 1 proxy + 4 unbound)
  assert.equal(result.breakdown.local_unverified_overlap_at_risk, '230');
  assert.equal(result.breakdown.local_proven_non_official_counted, '12');
  assert.equal(result.breakdown.local_unproven_non_official_at_risk, '80');
  assert.equal(result.upper_bound_tokens, '842');
  assert.equal(result.unreconciled_tokens, '230');
  for (const reason of [
    'official_identity_stability_not_verified',
    'official_identity_merge_blocked',
    'official_history_window_coverage_not_guaranteed',
    'official_missing_days_within_window',
    'official_timezone_unverified_exact_withheld',
    'official_date_alignment_unverified_exact_withheld',
    'local_rows_with_unverified_overlap_reported_as_range'
  ]) {
    assert.ok(result.reasons.includes(reason), `missing reason ${reason}`);
  }
  // transparent per-component breakdown (decimal strings)
  assert.deepEqual(result.local_breakdown, {
    [C.FIRST_PARTY_BOUND]: '150',
    [C.FIRST_PARTY_UNBOUND]: '4',
    [C.PROXY_UNVERIFIED]: '1',
    [C.UNKNOWN]: '3',
    [C.THIRD_PARTY]: '2',
    [C.OTHER_ACCOUNT]: '70',
    [C.OTHER_TOOLS]: '12'
  });
});

test('V3 W03: independent result also carries local_breakdown and never counts official twice', () => {
  const result = computeFusion({
    official: null,
    localRows: [
      { date: '2026-01-01', component: C.FIRST_PARTY_BOUND, tokens: '10' },
      { date: '2026-01-01', component: C.OTHER_ACCOUNT, tokens: '20' },
      { date: '2026-01-01', component: C.OTHER_TOOLS, tokens: '30' }
    ]
  });
  assert.equal(result.status, FUSION_STATUS.INDEPENDENT_ONLY);
  assert.equal(result.lower_bound_tokens, '60');
  assert.equal(result.local_breakdown[C.FIRST_PARTY_BOUND], '10');
  assert.equal(result.local_breakdown[C.OTHER_ACCOUNT], '20');
  assert.equal(result.local_breakdown[C.OTHER_TOOLS], '30');
  assert.equal(result.local_breakdown[C.THIRD_PARTY], '0');
});