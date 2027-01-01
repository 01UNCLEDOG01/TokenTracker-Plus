'use strict';

/**
 * TT-OAI-V3 W07: independent-usage attribution proof counterexamples.
 *
 * Account alias mismatch and third-party hostnames alone do NOT prove a
 * separate billing subject or workspace. Unproven non-official rows must stay
 * in the upper-bound risk band. Only explicit proof may enter the lower bound,
 * and exact guards are never relaxed.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  FUSION_STATUS,
  LOCAL_COMPONENTS,
  NON_OVERLAP_PROOFS,
  PROVEN_NON_OFFICIAL_COMPONENTS,
  computeFusion
} = require('../src/lib/official-account/fusion');
const { computeFusionPreview } = require('../src/lib/official-account/fusion-input');
const { makeResolvedProof } = require('./helpers/non-overlap-proof-fixtures');

// Proof fixtures are valid 2026-01-01..2027-01-01; evaluate at a fixed instant.
const FIXED_NOW = '2026-12-15T12:00:00.000Z';

const C = LOCAL_COMPONENTS;

function cleanOfficial(overrides = {}) {
  return {
    workspace_scope_key: 'ws-team-1',
    account_alias: '9d86de5adc41',
    captured_at: '2026-01-01T12:00:00.000Z',
    plan_type: 'team',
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

test('W07 proof: no component is unconditionally proven non-official (W08 closes OTHER_TOOLS)', () => {
  assert.equal(PROVEN_NON_OFFICIAL_COMPONENTS.size, 0);
  assert.equal(PROVEN_NON_OFFICIAL_COMPONENTS.has(C.OTHER_ACCOUNT), false);
  assert.equal(PROVEN_NON_OFFICIAL_COMPONENTS.has(C.THIRD_PARTY), false);
  assert.equal(PROVEN_NON_OFFICIAL_COMPONENTS.has(C.OTHER_TOOLS), false);
});

test('W07 counterexample: same Team workspace with a second account stays in risk band', () => {
  const result = computeFusion({
    official: cleanOfficial({ plan_type: 'team' }),
    localRows: [{ date: '2026-01-01', component: C.OTHER_ACCOUNT, tokens: '500' }]
  });
  assert.equal(result.status, FUSION_STATUS.BOUNDED);
  assert.equal(result.exact_total_tokens, null);
  assert.equal(result.lower_bound_tokens, '1000');
  assert.equal(result.upper_bound_tokens, '1500');
  assert.equal(result.breakdown.local_unproven_non_official_at_risk, '500');
  assert.equal(result.coverage.local_unproven_non_official_at_risk_tokens, '500');
});

test('W07 counterexample: different Team workspace accounts only count with explicit distinct-workspace proof', () => {
  const unproven = computeFusion({
    official: cleanOfficial({ plan_type: 'team' }),
    localRows: [{ date: '2026-01-01', component: C.OTHER_ACCOUNT, tokens: '500' }],
    now: FIXED_NOW
  });
  assert.equal(unproven.status, FUSION_STATUS.BOUNDED);
  assert.equal(unproven.lower_bound_tokens, '1000');
  assert.equal(unproven.upper_bound_tokens, '1500');

  const teamProof = makeResolvedProof({
    official: cleanOfficial({ plan_type: 'team' }),
    proof_type: NON_OVERLAP_PROOFS.DISTINCT_TEAM_WORKSPACE,
    local_account_alias: 'bbbbbbbbbbbb',
    local_workspace_identity: 'ws-other-team',
    provider_alias: 'openai'
  });
  const proven = computeFusion({
    official: cleanOfficial({ plan_type: 'team' }),
    localRows: [{
      date: '2026-01-01',
      component: C.OTHER_ACCOUNT,
      tokens: '500',
      non_overlap_proof: teamProof
    }],
    now: FIXED_NOW
  });
  assert.equal(proven.status, FUSION_STATUS.EXACT);
  assert.equal(proven.exact_total_tokens, '1500');
  assert.equal(proven.lower_bound_tokens, '1500');
  assert.equal(proven.upper_bound_tokens, '1500');
  assert.equal(proven.breakdown.local_proven_non_official_counted, '500');

  // The same proof is rejected when the official ledger is not a Team ledger.
  const rejectedOnPlus = computeFusion({
    official: cleanOfficial({ plan_type: 'plus' }),
    localRows: [{
      date: '2026-01-01',
      component: C.OTHER_ACCOUNT,
      tokens: '500',
      non_overlap_proof: teamProof
    }],
    now: FIXED_NOW
  });
  assert.equal(rejectedOnPlus.status, FUSION_STATUS.BOUNDED);
  assert.equal(rejectedOnPlus.exact_total_tokens, null);
  assert.equal(rejectedOnPlus.lower_bound_tokens, '1000');
  assert.equal(rejectedOnPlus.upper_bound_tokens, '1500');
});

test('W07 counterexample: Plus personal account vs another account is not proven independent by alias mismatch', () => {
  const result = computeFusion({
    official: cleanOfficial({ plan_type: 'plus' }),
    localRows: [{ date: '2026-01-01', component: C.OTHER_ACCOUNT, tokens: '400' }]
  });
  assert.equal(result.status, FUSION_STATUS.BOUNDED);
  assert.equal(result.exact_total_tokens, null);
  assert.equal(result.lower_bound_tokens, '1000');
  assert.equal(result.upper_bound_tokens, '1400');
});

test('W07 counterexample: third-party hostname with unknown billing stays in risk band', () => {
  const result = computeFusion({
    official: cleanOfficial({ plan_type: 'plus' }),
    localRows: [{
      date: '2026-01-01',
      component: C.THIRD_PARTY,
      tokens: '700',
      non_overlap_proof: 'hostname_only'
    }]
  });
  assert.equal(result.status, FUSION_STATUS.BOUNDED);
  assert.equal(result.exact_total_tokens, null);
  assert.equal(result.lower_bound_tokens, '1000');
  assert.equal(result.upper_bound_tokens, '1700');
  assert.equal(result.breakdown.local_unproven_non_official_at_risk, '700');
});

test('W07 counterexample: third-party provider with independent billing evidence counts in lower bound without relaxing exact guard', () => {
  const thirdPartyProof = makeResolvedProof({
    official: cleanOfficial({ plan_type: 'plus' }),
    proof_type: NON_OVERLAP_PROOFS.INDEPENDENT_THIRD_PARTY_BILLING,
    provider_alias: 'proxy-host-alias'
  });
  const proofRow = {
    date: '2026-01-01',
    component: C.THIRD_PARTY,
    tokens: '700',
    non_overlap_proof: thirdPartyProof
  };
  const exact = computeFusion({
    official: cleanOfficial({ plan_type: 'plus' }),
    localRows: [proofRow],
    now: FIXED_NOW
  });
  assert.equal(exact.status, FUSION_STATUS.EXACT);
  assert.equal(exact.exact_total_tokens, '1700');
  assert.equal(exact.lower_bound_tokens, '1700');
  assert.equal(exact.upper_bound_tokens, '1700');
  assert.equal(exact.breakdown.local_proven_non_official_counted, '700');

  // Soft identity block still forbids exact even when the third-party row is proven.
  const softBlocked = computeFusion({
    official: cleanOfficial({
      plan_type: 'team',
      identity_stability: 'unverified',
      merge_blocked_reason: 'workspace_or_member_identity_not_proven'
    }),
    localRows: [proofRow],
    now: FIXED_NOW
  });
  assert.equal(softBlocked.status, FUSION_STATUS.BOUNDED);
  assert.equal(softBlocked.exact_total_tokens, null);
  assert.equal(softBlocked.lower_bound_tokens, '1700');
  assert.equal(softBlocked.upper_bound_tokens, '1700');
  assert.ok(softBlocked.reasons.includes('official_identity_merge_blocked'));
});

test('W07 proof adapter: official plan_type passes through buildOfficialFusionInput', () => {
  const official = {
    account_alias: '9d86de5adc41',
    workspace_scope_key: 'ws-team-1',
    captured_at: '2026-01-01T12:00:00.000Z'
  };
  const teamProof = makeResolvedProof({
    official,
    proof_type: NON_OVERLAP_PROOFS.DISTINCT_TEAM_WORKSPACE,
    local_account_alias: 'bbbbbbbbbbbb',
    local_workspace_identity: 'ws-other-team',
    provider_alias: 'openai'
  });
  const result = computeFusionPreview({
    accountAlias: '9d86de5adc41',
    currentView: {
      workspace_scope_key: 'ws-team-1',
      captured_at: '2026-01-01T12:00:00.000Z',
      trust_state: 'verified_official',
      official_timezone_status: 'verified',
      stale: false,
      account: { account_type: 'chatgpt', plan_type: 'team' },
      identity: { identity_stability: 'verified', merge_blocked_reason: null },
      daily: [{ date: '2026-01-01', tokens: '1000' }],
      summary: { lifetime_tokens: '1000' },
      coverage: { windowStart: '2026-01-01', windowEnd: '2026-01-01', historyWindowGuaranteed: true, missingDaysWithinWindow: 0 },
      revision: { pending_confirmation: false }
    },
    localRows: [{
      date: '2026-01-01',
      component: C.OTHER_ACCOUNT,
      tokens: '500',
      non_overlap_proof: teamProof
    }],
    now: FIXED_NOW
  });
  assert.equal(result.status, FUSION_STATUS.EXACT);
  assert.equal(result.exact_total_tokens, '1500');
});
