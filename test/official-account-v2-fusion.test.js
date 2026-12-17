'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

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
    trust_state: 'verified_official',
    timezone_status: 'unknown',
    date_alignment: 'unverified',
    lifetime_tokens: overrides.lifetime_tokens !== undefined ? overrides.lifetime_tokens : sum.toString(),
    window_start: daily[0].date,
    window_end: daily[daily.length - 1].date,
    daily,
    revision: { pending_confirmation: false },
    ...overrides
  };
}

test('exact fusion replaces covered first-party rows and keeps outside/non-official usage', () => {
  const official = makeOfficial();
  const rows = [
    { date: '2026-12-10', component: LOCAL_COMPONENTS.FIRST_PARTY_BOUND, tokens: 30 },
    { date: '2026-12-10', component: LOCAL_COMPONENTS.THIRD_PARTY, tokens: 10 },
    { date: '2026-12-09', component: LOCAL_COMPONENTS.OTHER_TOOLS, tokens: 5 }
  ];
  const result = computeFusion({ official, localRows: rows });
  assert.equal(result.status, FUSION_STATUS.EXACT);
  assert.equal(result.official_included, true);
  assert.equal(result.exact_total_tokens, '115');
  assert.equal(result.lower_bound_tokens, '115');
  assert.equal(result.upper_bound_tokens, '115');
  assert.equal(result.breakdown.official_account_openai, '100');
  assert.equal(result.breakdown.local_first_party_bound_dropped_as_covered, '30');
  assert.equal(result.breakdown.local_counted_in_lower_bound, '15');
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
  assert.equal(result.lower_bound_tokens, '115');
  assert.equal(result.upper_bound_tokens, '122');
  assert.equal(result.unreconciled_tokens, '7');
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
  const official = makeOfficial();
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

test('period outside the official window keeps local data authoritative', () => {
  const official = makeOfficial();
  const rows = [{ date: '2026-08-01', component: LOCAL_COMPONENTS.OTHER_TOOLS, tokens: 12 }];
  const result = computeFusion({ official, localRows: rows, period: { from: '2026-08-01', to: '2026-08-01' } });
  assert.equal(result.status, FUSION_STATUS.EXACT);
  assert.equal(result.official_included, false);
  assert.equal(result.exact_total_tokens, '12');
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

test('multi-workspace results are never summed implicitly', () => {
  const set = computeFusionSet({
    officials: [
      makeOfficial({ workspace_scope_key: 'scope_a' }),
      makeOfficial({ workspace_scope_key: 'scope_b', daily: [{ date: '2026-12-10', tokens: '20' }] })
    ],
    localRows: [{ date: '2026-12-10', component: LOCAL_COMPONENTS.OTHER_TOOLS, tokens: 5 }]
  });
  assert.equal(set.per_workspace.length, 2);
  assert.equal(set.per_workspace[0].workspace_scope_key, 'scope_a');
  assert.equal(set.per_workspace[1].result.official_total_tokens, '20');
  assert.equal(set.combined, null);
  assert.equal(set.combined_reason, 'cross_workspace_sum_not_provided_by_default');
});