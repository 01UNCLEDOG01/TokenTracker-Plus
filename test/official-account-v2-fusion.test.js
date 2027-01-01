'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { makeResolvedProof } = require('./helpers/non-overlap-proof-fixtures');

// Proof fixtures are valid from 2026-01-01 to 2027-01-01; evaluate at a fixed
// instant inside that window instead of depending on the wall clock.
const FIXED_NOW = '2026-12-15T12:00:00.000Z';
const {
  LOCAL_COMPONENTS,
  FUSION_STATUS,
  computeFusion,
  computeFusionSet
} = require('../src/lib/official-account/fusion');

function makeOfficial(overrides = {}) {
  const daily = overrides.daily || [
    { date: '2026-12-10', tokens: '40' },
    { date: '2026-12-11', tokens: '60' }
  ];
  const sum = daily.reduce((acc, b) => acc + BigInt(b.tokens), 0n);
  return {
    workspace_scope_key: 'scope_synthetic_v2',
    account_alias: 'aaaaaaaaaaaa',
    captured_at: '2026-12-10T12:00:00.000Z',
    identity_stability: 'verified',
    merge_blocked_reason: null,
    trust_state: 'verified_official',
    timezone_status: 'utc_verified',
    date_alignment: 'verified',
    lifetime_tokens: overrides.lifetime_tokens !== undefined ? overrides.lifetime_tokens : sum.toString(),
    window_start: daily[0].date,
    window_end: daily[daily.length - 1].date,
    daily,
    revision: { pending_confirmation: false },
    history_window_guaranteed: true,
    missing_days_within_window: 0,
    stale: false,
    ...overrides
  };
}

test('exact fusion replaces covered first-party rows and requires proof for every non-official component', () => {
  const official = makeOfficial();
  const thirdPartyProof = makeResolvedProof({
    official,
    proof_type: 'independent_third_party_billing',
    provider_alias: 'proxy-host-alias'
  });
  const rows = [
    { date: '2026-12-10', component: LOCAL_COMPONENTS.FIRST_PARTY_BOUND, tokens: 30 },
    { date: '2026-12-10', component: LOCAL_COMPONENTS.THIRD_PARTY, tokens: 10, non_overlap_proof: thirdPartyProof },
    { date: '2026-12-09', component: LOCAL_COMPONENTS.OTHER_TOOLS, tokens: 5 }
  ];
  // W08: unproven OTHER_TOOLS stays in the risk band.
  const bounded = computeFusion({ official, localRows: rows, now: FIXED_NOW });
  assert.equal(bounded.status, FUSION_STATUS.BOUNDED);
  assert.equal(bounded.exact_total_tokens, null);
  assert.equal(bounded.lower_bound_tokens, '110');
  assert.equal(bounded.upper_bound_tokens, '115');
  assert.equal(bounded.breakdown.official_account_openai, '100');
  assert.equal(bounded.breakdown.local_first_party_bound_dropped_as_covered, '30');
  assert.equal(bounded.breakdown.local_proven_non_official_counted, '10');
  assert.equal(bounded.breakdown.local_unproven_non_official_at_risk, '5');

  const otherToolsProof = makeResolvedProof({
    official,
    proof_type: 'independent_other_tool_billing',
    provider_alias: 'claude'
  });
  const exact = computeFusion({
    official,
    localRows: rows.map((r, i) => (i === 2 ? { ...r, source: 'claude', non_overlap_proof: otherToolsProof } : r)),
    now: FIXED_NOW
  });
  assert.equal(exact.status, FUSION_STATUS.EXACT);
  assert.equal(exact.exact_total_tokens, '115');
  assert.equal(exact.lower_bound_tokens, '115');
  assert.equal(exact.upper_bound_tokens, '115');
  assert.equal(exact.breakdown.local_counted_in_lower_bound, '15');
});

test('unverified overlap yields an explicit range instead of a fake exact total', () => {
  const official = makeOfficial();
  const rows = [
    { date: '2026-12-10', component: LOCAL_COMPONENTS.FIRST_PARTY_BOUND, tokens: 30 },
    { date: '2026-12-10', component: LOCAL_COMPONENTS.THIRD_PARTY, tokens: 10 },
    { date: '2026-12-11', component: LOCAL_COMPONENTS.UNKNOWN, tokens: 7 },
    { date: '2026-12-09', component: LOCAL_COMPONENTS.OTHER_TOOLS, tokens: 5 }
  ];
  const result = computeFusion({ official, localRows: rows });
  assert.equal(result.status, FUSION_STATUS.BOUNDED);
  assert.equal(result.exact_total_tokens, null);
  // W08: unproven third-party (10), unknown (7) and unproven other tools (5)
  // all stay in the risk band.
  assert.equal(result.lower_bound_tokens, '100');
  assert.equal(result.upper_bound_tokens, '122');
  assert.equal(result.unreconciled_tokens, '22');
  assert.ok(result.reasons.includes('local_rows_with_unverified_overlap_reported_as_range'));
});

test('local first-party bound exceeding the official total blocks fusion', () => {
  const official = makeOfficial();
  const rows = [
    { date: '2026-12-10', component: LOCAL_COMPONENTS.FIRST_PARTY_BOUND, tokens: 120 }
  ];
  const result = computeFusion({ official, localRows: rows });
  assert.equal(result.status, FUSION_STATUS.HOLD_INCONSISTENT);
  assert.equal(result.official_included, false);
  assert.equal(result.exact_total_tokens, null);
  assert.ok(result.reasons.includes('local_first_party_bound_exceeds_official_total'));
});

test('partial period is refused while official date alignment is unverified', () => {
  const official = makeOfficial({ date_alignment: 'unverified', timezone_status: 'unknown' });
  const rows = [
    { date: '2026-12-10', component: LOCAL_COMPONENTS.FIRST_PARTY_BOUND, tokens: 30 }
  ];
  const result = computeFusion({ official, localRows: rows, period: { from: '2026-12-10', to: '2026-12-10' } });
  assert.equal(result.status, FUSION_STATUS.HOLD_BOUNDARY_UNVERIFIED);
  assert.equal(result.official_included, false);
  assert.ok(result.reasons.includes('partial_period_requires_verified_official_date_alignment'));
});

test('partial period fuses with verified date alignment and per-day guard', () => {
  const official = makeOfficial({ date_alignment: 'verified', timezone_status: 'utc_verified' });
  const rows = [
    { date: '2026-12-10', component: LOCAL_COMPONENTS.FIRST_PARTY_BOUND, tokens: 30 },
    { date: '2026-12-11', component: LOCAL_COMPONENTS.FIRST_PARTY_BOUND, tokens: 50 }
  ];
  const result = computeFusion({ official, localRows: rows, period: { from: '2026-12-10', to: '2026-12-10' } });
  assert.equal(result.status, FUSION_STATUS.EXACT);
  assert.equal(result.exact_total_tokens, '40');
  assert.equal(result.official_total_tokens, '40');

  const threeDay = makeOfficial({
    date_alignment: 'verified',
    timezone_status: 'utc_verified',
    daily: [
      { date: '2026-12-09', tokens: '20' },
      { date: '2026-12-10', tokens: '40' },
      { date: '2026-12-11', tokens: '40' }
    ]
  });
  const violating = computeFusion({
    official: threeDay,
    localRows: [{ date: '2026-12-10', component: LOCAL_COMPONENTS.FIRST_PARTY_BOUND, tokens: 41 }],
    period: { from: '2026-12-10', to: '2026-12-11' }
  });
  assert.equal(violating.status, FUSION_STATUS.HOLD_INCONSISTENT);
  assert.ok(violating.reasons.includes('local_first_party_bound_exceeds_official_day:2026-12-10'));
});

test('untrusted or inconsistent official ledger stays independent', () => {
  const untrusted = computeFusion({
    official: makeOfficial({ trust_state: 'verified_partial' }),
    localRows: [{ date: '2026-12-10', component: LOCAL_COMPONENTS.OTHER_TOOLS, tokens: 9 }]
  });
  assert.equal(untrusted.status, FUSION_STATUS.INDEPENDENT_ONLY);
  assert.equal(untrusted.lower_bound_tokens, '9');
  assert.equal(untrusted.official_total_tokens, '100');
  assert.ok(untrusted.reasons.includes('official_trust_state_not_verified_official'));

  const mismatch = computeFusion({
    official: makeOfficial({ lifetime_tokens: '999' }),
    localRows: [{ date: '2026-12-10', component: LOCAL_COMPONENTS.OTHER_TOOLS, tokens: 9 }]
  });
  assert.equal(mismatch.status, FUSION_STATUS.INDEPENDENT_ONLY);
  assert.ok(mismatch.reasons.includes('official_lifetime_mismatch_daily_sum'));
});

test('pending official revision widens the range and never claims exact', () => {
  const official = makeOfficial({ revision: { pending_confirmation: true } });
  const rows = [
    { date: '2026-12-10', component: LOCAL_COMPONENTS.FIRST_PARTY_BOUND, tokens: 30 }
  ];
  const result = computeFusion({ official, localRows: rows });
  assert.equal(result.status, FUSION_STATUS.BOUNDED);
  assert.equal(result.exact_total_tokens, null);
  // lower = official 100; upper = 100 + bound 30 (revision may still move)
  assert.equal(result.lower_bound_tokens, '100');
  assert.equal(result.upper_bound_tokens, '130');
  assert.ok(result.reasons.includes('official_revision_pending_confirmation'));
});

test('period outside the official window keeps local data independent (never fused exact)', () => {
  const official = makeOfficial();
  const rows = [{ date: '2026-08-01', component: LOCAL_COMPONENTS.OTHER_TOOLS, tokens: 12 }];
  const result = computeFusion({ official, localRows: rows, period: { from: '2026-08-01', to: '2026-08-01' } });
  assert.equal(result.status, FUSION_STATUS.INDEPENDENT_ONLY);
  assert.equal(result.official_included, false);
  assert.equal(result.exact_total_tokens, null);
  assert.equal(result.lower_bound_tokens, '12');
  assert.equal(result.upper_bound_tokens, '12');
  assert.deepEqual(result.reasons, ['period_outside_official_window']);
});

test('missing official ledger returns independent local total only', () => {
  const result = computeFusion({
    official: null,
    localRows: [{ date: '2026-12-10', component: LOCAL_COMPONENTS.OTHER_TOOLS, tokens: 8 }]
  });
  assert.equal(result.status, FUSION_STATUS.INDEPENDENT_ONLY);
  assert.equal(result.exact_total_tokens, null);
  assert.equal(result.lower_bound_tokens, '8');
  assert.equal(result.official_total_tokens, null);
});

test('multi-workspace results are never summed and unpartitioned local rows are never reused', () => {
  const officials = [
    makeOfficial({ workspace_scope_key: 'scope_a' }),
    makeOfficial({ workspace_scope_key: 'scope_b', daily: [{ date: '2026-12-10', tokens: '20' }] })
  ];
  const unpartitioned = computeFusionSet({
    officials,
    localRows: [{ date: '2026-12-10', component: LOCAL_COMPONENTS.OTHER_TOOLS, tokens: 5 }]
  });
  assert.equal(unpartitioned.per_workspace.length, 2);
  for (const item of unpartitioned.per_workspace) {
    assert.equal(item.result.status, FUSION_STATUS.HOLD_WORKSPACE_UNPARTITIONED);
    assert.equal(item.result.local_total_tokens, null);
    assert.ok(item.result.reasons.includes('local_rows_not_partitioned_by_workspace'));
  }
  assert.equal(unpartitioned.combined, null);
  assert.equal(unpartitioned.combined_reason, 'cross_workspace_sum_not_provided_by_default');

  const partitioned = computeFusionSet({
    officials,
    localRows: [{ date: '2026-12-10', component: LOCAL_COMPONENTS.UNKNOWN, tokens: 999 }],
    localRowsByWorkspace: new Map([
      ['scope_a', [{ date: '2026-12-10', component: LOCAL_COMPONENTS.THIRD_PARTY, tokens: 5 }]],
      ['scope_b', [{ date: '2026-12-10', component: LOCAL_COMPONENTS.UNKNOWN, tokens: 7 }]]
    ])
  });
  // W07: third-party row without independent billing proof stays at risk.
  assert.equal(partitioned.per_workspace[0].result.status, FUSION_STATUS.BOUNDED);
  assert.equal(partitioned.per_workspace[0].result.local_total_tokens, '5');
  assert.equal(partitioned.per_workspace[0].result.exact_total_tokens, null);
  assert.equal(partitioned.per_workspace[0].result.lower_bound_tokens, '100');
  assert.equal(partitioned.per_workspace[0].result.upper_bound_tokens, '105');
  assert.equal(partitioned.per_workspace[1].result.status, FUSION_STATUS.BOUNDED);
  assert.equal(partitioned.per_workspace[1].result.local_total_tokens, '7');
  assert.equal(partitioned.per_workspace[1].result.lower_bound_tokens, '20');
  assert.equal(partitioned.per_workspace[1].result.upper_bound_tokens, '27');
});

test('W07 fail-closed: missing coverage metadata or timezone prevents exact/range optimistic defaults', () => {
  const rows = [{ date: '2026-12-10', component: LOCAL_COMPONENTS.FIRST_PARTY_BOUND, tokens: '40' }];
  const missingGuarantee = makeOfficial();
  delete missingGuarantee.history_window_guaranteed;
  const r1 = computeFusion({ official: missingGuarantee, localRows: rows });
  assert.equal(r1.status, FUSION_STATUS.INDEPENDENT_ONLY);
  assert.ok(r1.reasons.includes('official_history_window_guarantee_metadata_missing'));

  const missingDays = makeOfficial();
  delete missingDays.missing_days_within_window;
  const r2 = computeFusion({ official: missingDays, localRows: rows });
  assert.equal(r2.status, FUSION_STATUS.INDEPENDENT_ONLY);
  assert.ok(r2.reasons.includes('official_missing_days_metadata_missing'));

  const unknownTz = makeOfficial({ timezone_status: 'unknown', date_alignment: 'unverified' });
  const r3 = computeFusion({ official: unknownTz, localRows: rows });
  assert.equal(r3.status, FUSION_STATUS.BOUNDED);
  assert.equal(r3.exact_total_tokens, null);
  assert.ok(r3.reasons.includes('official_timezone_unverified_exact_withheld'));

  const missingWorkspace = makeOfficial({ workspace_scope_key: null });
  const r4 = computeFusion({ official: missingWorkspace, localRows: rows });
  assert.equal(r4.status, FUSION_STATUS.INDEPENDENT_ONLY);
  assert.ok(r4.reasons.includes('official_workspace_identity_missing'));

  // One-day boundary band around the window belongs to the range when timezone
  // is unverified; a row two days before the window is safely local-authoritative.
  const boundary = computeFusion({
    official: unknownTz,
    localRows: [
      { date: '2026-12-09', component: LOCAL_COMPONENTS.FIRST_PARTY_BOUND, tokens: '9' },
      { date: '2026-12-08', component: LOCAL_COMPONENTS.FIRST_PARTY_BOUND, tokens: '8' }
    ]
  });
  // 12-09 touches the one-day boundary band: upper includes it; 12-08 is outside.
  assert.equal(boundary.lower_bound_tokens, '108');
  assert.equal(boundary.upper_bound_tokens, '117');
});