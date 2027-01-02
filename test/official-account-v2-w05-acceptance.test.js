'use strict';

/**
 * TT-OAI-V2 W05: independent acceptance matrix for the fusion engine, the
 * fusion adapters, the provenance store, the data contract and the service
 * payload. Pure synthetic fixtures; no production files are touched.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { computeFusion, computeFusionSet, FUSION_STATUS, LOCAL_COMPONENTS } = require('../src/lib/official-account/fusion');
const { makeResolvedProof } = require('./helpers/non-overlap-proof-fixtures');

// Proof fixtures expire at 2027-01-01; pin fusion evaluation inside validity.
const FIXED_NOW = '2026-12-15T12:00:00.000Z';
const { aggregateQueueRowsToFusionRows, buildOfficialFusionInput, computeFusionPreview, createLocalLedgerFusionRowsProvider } = require('../src/lib/official-account/fusion-input');
const { buildFusionDataContract, FUSION_CONTRACT_SCHEMA_VERSION } = require('../src/lib/official-account/data-contract');
const {
  buildProviderProfileEvidence,
  buildSessionProvenanceRecord,
  SessionProvenanceStore
} = require('../src/lib/official-account/provenance-store');
const { OfficialAccountSyncService } = require('../src/lib/official-account/sync-service');
const {
  makeTempDir,
  rmTempDir,
  createFakeSpawn,
  syntheticAccountRead,
  syntheticUsage
} = require('./helpers/official-account-fixtures');

const ALIAS_A = 'b44e81ce3333';
const ALIAS_B = 'aaaaaaaaaaaa';

function officialFixture(overrides = {}) {
  return {
    workspace_scope_key: 'ws-1',
    account_alias: ALIAS_A,
    captured_at: '2026-01-02T12:00:00.000Z',
    identity_stability: 'verified',
    merge_blocked_reason: null,
    trust_state: 'verified_official',
    timezone_status: 'verified',
    date_alignment: 'verified',
    lifetime_tokens: '1000',
    window_start: '2026-01-01',
    window_end: '2026-01-02',
    daily: [{ date: '2026-01-01', tokens: '400' }, { date: '2026-01-02', tokens: '600' }],
    revision: { pending_confirmation: false },
    history_window_guaranteed: true,
    missing_days_within_window: 0,
    stale: false,
    ...overrides
  };
}

test('W05 matrix: exact fusion - full overlap, official >= local bound, other tools and outside-window preserved', () => {
  const rows = [
    { date: '2026-01-01', component: LOCAL_COMPONENTS.FIRST_PARTY_BOUND, tokens: '300' },
    { date: '2026-01-02', component: LOCAL_COMPONENTS.FIRST_PARTY_BOUND, tokens: '500' },
    { date: '2026-01-02', component: LOCAL_COMPONENTS.OTHER_TOOLS, tokens: '70' },
    { date: '2025-12-20', component: LOCAL_COMPONENTS.UNKNOWN, tokens: '200' }
  ];
  const r = computeFusion({ official: officialFixture(), localRows: rows });
  // W08: unproven other tools (70) and outside-window unknown (200) stay in
  // the risk band; only the official ledger enters the lower bound.
  assert.equal(r.status, FUSION_STATUS.BOUNDED);
  assert.equal(r.exact_total_tokens, null);
  assert.equal(r.lower_bound_tokens, '1000');
  assert.equal(r.upper_bound_tokens, '1270');
  assert.equal(r.coverage.official_net_new_tokens, '200');
  assert.equal(r.breakdown.local_first_party_bound_dropped_as_covered, '800');
  assert.equal(r.breakdown.local_unproven_non_official_at_risk, '270');
  assert.equal(r.breakdown.local_unverified_overlap_at_risk, '270');
  assert.equal(r.coverage.unchanged_local_outside_window_tokens, '0');
});

test('W05 matrix: low overlap / unknown local in window => bounded, difference equals unreconciled tokens', () => {
  const r = computeFusion({
    official: officialFixture(),
    localRows: [
      { date: '2026-01-01', component: LOCAL_COMPONENTS.FIRST_PARTY_UNBOUND, tokens: '150' },
      { date: '2026-01-02', component: LOCAL_COMPONENTS.PROXY_UNVERIFIED, tokens: '50' },
      { date: '2026-01-02', component: LOCAL_COMPONENTS.THIRD_PARTY, tokens: '25' }
    ]
  });
  assert.equal(r.status, FUSION_STATUS.BOUNDED);
  assert.equal(r.exact_total_tokens, null);
  // W07: third-party hostname without billing proof (25) stays in risk band.
  assert.equal(r.lower_bound_tokens, '1000');
  assert.equal(r.upper_bound_tokens, '1225');
  assert.equal(r.unreconciled_tokens, '225');
  assert.equal(BigInt(r.upper_bound_tokens) - BigInt(r.lower_bound_tokens), BigInt(r.unreconciled_tokens));
  assert.ok(r.reasons.includes('local_rows_with_unverified_overlap_reported_as_range'));
});

test('W05 matrix: proven independent local usage is exact only when every non-official component has a resolved proof', () => {
  const official = officialFixture({ plan_type: 'team' });
  const rows = [
    { date: '2026-01-01', component: LOCAL_COMPONENTS.THIRD_PARTY, tokens: '100000', non_overlap_proof: makeResolvedProof({ official, proof_type: 'independent_third_party_billing', provider_alias: 'proxy-host' }) },
    { date: '2026-01-02', component: LOCAL_COMPONENTS.OTHER_ACCOUNT, tokens: '50000', non_overlap_proof: makeResolvedProof({ official, proof_type: 'distinct_team_workspace', local_account_alias: 'bbbbbbbbbbbb', local_workspace_identity: 'ws-other-team', provider_alias: 'openai' }) },
    { date: '2026-01-02', component: LOCAL_COMPONENTS.OTHER_TOOLS, tokens: '300' }
  ];
  const bounded = computeFusion({ official, localRows: rows, now: FIXED_NOW });
  assert.equal(bounded.status, FUSION_STATUS.BOUNDED);
  assert.equal(bounded.exact_total_tokens, null);
  assert.equal(bounded.lower_bound_tokens, '151000');
  assert.equal(bounded.upper_bound_tokens, '151300');
  assert.equal(bounded.breakdown.local_proven_non_official_counted, '150000');
  assert.equal(bounded.breakdown.local_unproven_non_official_at_risk, '300');

  const otherToolsProof = makeResolvedProof({ official, proof_type: 'independent_other_tool_billing', provider_alias: 'cursor' });
  const r = computeFusion({
    official,
    localRows: rows.map((row, i) => (i === 2 ? { ...row, source: 'cursor', non_overlap_proof: otherToolsProof } : row)),
    now: FIXED_NOW
  });
  assert.equal(r.status, FUSION_STATUS.EXACT);
  assert.equal(r.exact_total_tokens, '151300');
  assert.equal(r.coverage.official_net_new_tokens, '1000');
});

test('W05 matrix: both directions of magnitude mismatch are handled safely', () => {
  const officialGreater = computeFusion({
    official: officialFixture({ lifetime_tokens: '10000', daily: [{ date: '2026-01-01', tokens: '4000' }, { date: '2026-01-02', tokens: '6000' }] }),
    localRows: [{ date: '2026-01-01', component: LOCAL_COMPONENTS.FIRST_PARTY_BOUND, tokens: '50' }]
  });
  assert.equal(officialGreater.status, FUSION_STATUS.EXACT);
  assert.equal(officialGreater.exact_total_tokens, '10000');

  const localGreater = computeFusion({
    official: officialFixture(),
    localRows: [{ date: '2026-01-01', component: LOCAL_COMPONENTS.FIRST_PARTY_BOUND, tokens: '1500' }]
  });
  assert.equal(localGreater.status, FUSION_STATUS.HOLD_INCONSISTENT);
  assert.equal(localGreater.official_included, false);
  assert.equal(localGreater.exact_total_tokens, null);
  assert.ok(localGreater.reasons.includes('local_first_party_bound_exceeds_official_total'));
  // Official total is still reported, never silently discarded.
  assert.equal(localGreater.official_total_tokens, '1000');
});

test('W05 matrix: pending revision moves bound coverage into the range instead of exact', () => {
  const r = computeFusion({
    official: officialFixture({ revision: { pending_confirmation: true } }),
    localRows: [{ date: '2026-01-01', component: LOCAL_COMPONENTS.FIRST_PARTY_BOUND, tokens: '400' }]
  });
  assert.equal(r.status, FUSION_STATUS.BOUNDED);
  assert.equal(r.exact_total_tokens, null);
  assert.equal(r.lower_bound_tokens, '1000');
  assert.equal(r.upper_bound_tokens, '1400');
  assert.ok(r.reasons.includes('official_revision_pending_confirmation'));
});

test('W05 matrix: timezone unknown blocks partial period, whole window still returns range safely', () => {
  const unverified = officialFixture({ timezone_status: 'unknown', date_alignment: 'unverified' });
  const partial = computeFusion({
    official: unverified,
    localRows: [{ date: '2026-01-01', component: LOCAL_COMPONENTS.FIRST_PARTY_BOUND, tokens: '100' }],
    period: { from: '2026-01-01', to: '2026-01-01' }
  });
  assert.equal(partial.status, FUSION_STATUS.HOLD_BOUNDARY_UNVERIFIED);
  assert.equal(partial.official_included, false);

  const full = computeFusion({
    official: unverified,
    localRows: [{ date: '2026-01-01', component: LOCAL_COMPONENTS.UNKNOWN, tokens: '100' }]
  });
  assert.equal(full.status, FUSION_STATUS.BOUNDED);
  assert.equal(full.coverage.official_date_alignment, 'unverified');
  assert.equal(full.coverage.official_timezone_status, 'unknown');
});

test('W05 matrix: period outside official window is independent local-authoritative only', () => {
  const r = computeFusion({
    official: officialFixture(),
    localRows: [
      { date: '2025-11-01', component: LOCAL_COMPONENTS.UNKNOWN, tokens: '777' },
      { date: '2026-01-01', component: LOCAL_COMPONENTS.FIRST_PARTY_BOUND, tokens: '10' }
    ],
    period: { from: '2025-10-01', to: '2025-12-31' }
  });
  assert.equal(r.status, FUSION_STATUS.INDEPENDENT_ONLY);
  assert.equal(r.official_included, false);
  assert.equal(r.exact_total_tokens, null);
  assert.equal(r.lower_bound_tokens, '777');
  assert.equal(r.upper_bound_tokens, '777');
  assert.ok(r.reasons.includes('period_outside_official_window'));
});

test('W07 multi-account/workspace: partitioned local rows evaluated separately; unpartitioned rows withheld', () => {
  const officials = [
    officialFixture({ workspace_scope_key: 'ws-A', account_alias: ALIAS_A }),
    officialFixture({
      workspace_scope_key: 'ws-B',
      account_alias: ALIAS_B,
      lifetime_tokens: '5000',
      daily: [{ date: '2026-01-01', tokens: '2000' }, { date: '2026-01-02', tokens: '3000' }]
    })
  ];
  const withheld = computeFusionSet({
    officials,
    localRows: [{ date: '2026-01-01', component: LOCAL_COMPONENTS.UNKNOWN, tokens: '400' }]
  });
  assert.equal(withheld.per_workspace.length, 2);
  for (const item of withheld.per_workspace) {
    assert.equal(item.result.status, FUSION_STATUS.HOLD_WORKSPACE_UNPARTITIONED);
    assert.equal(item.result.local_total_tokens, null);
    assert.ok(item.result.reasons.includes('local_rows_not_partitioned_by_workspace'));
  }

  const result = computeFusionSet({
    officials,
    localRowsByWorkspace: new Map([
      ['ws-A', [{ date: '2026-01-01', component: LOCAL_COMPONENTS.UNKNOWN, tokens: '400' }]],
      ['ws-B', [{ date: '2026-01-01', component: LOCAL_COMPONENTS.THIRD_PARTY, tokens: '600' }]]
    ])
  });
  assert.equal(result.per_workspace.length, 2);
  assert.equal(result.per_workspace[0].result.status, FUSION_STATUS.BOUNDED);
  assert.equal(result.per_workspace[0].result.local_total_tokens, '400');
  assert.equal(result.per_workspace[0].result.upper_bound_tokens, '1400');
  // W07: unproven third-party row stays in the upper-bound risk band.
  assert.equal(result.per_workspace[1].result.status, FUSION_STATUS.BOUNDED);
  assert.equal(result.per_workspace[1].result.local_total_tokens, '600');
  assert.equal(result.per_workspace[1].result.exact_total_tokens, null);
  assert.equal(result.per_workspace[1].result.lower_bound_tokens, '5000');
  assert.equal(result.per_workspace[1].result.upper_bound_tokens, '5600');
  const serialized = JSON.stringify(result);
  assert.equal(serialized.includes('367f7b71-6a60-4c65-9e1b-ffdfeffcd8c7'), false);
});

test('W05 matrix: missing official data degrades to independent-only without fabricating zero', () => {
  const r = computeFusion({ official: null, localRows: [{ date: '2026-01-01', component: LOCAL_COMPONENTS.OTHER_TOOLS, tokens: '10' }] });
  assert.equal(r.status, FUSION_STATUS.INDEPENDENT_ONLY);
  assert.equal(r.official_included, false);
  assert.equal(r.official_total_tokens, null);
  assert.equal(r.exact_total_tokens, null);
  assert.equal(r.lower_bound_tokens, '10');

  const mismatch = computeFusion({
    official: officialFixture({ lifetime_tokens: '9999' }),
    localRows: []
  });
  assert.equal(mismatch.status, FUSION_STATUS.INDEPENDENT_ONLY);
  assert.ok(mismatch.reasons.includes('official_lifetime_mismatch_daily_sum'));
});

test('W05 matrix: recomputation is deterministic, pure, and leaves inputs untouched (rollback by recompute)', () => {
  const official = officialFixture();
  const rows = [
    { date: '2026-01-01', component: LOCAL_COMPONENTS.FIRST_PARTY_BOUND, tokens: '400' },
    { date: '2026-01-02', component: LOCAL_COMPONENTS.UNKNOWN, tokens: '10' }
  ];
  const snapshotOfficial = JSON.stringify(official);
  const snapshotRows = JSON.stringify(rows);
  const a = computeFusion({ official, localRows: rows });
  const b = computeFusion({ official, localRows: rows });
  assert.deepEqual(a, b);
  assert.equal(JSON.stringify(official), snapshotOfficial);
  assert.equal(JSON.stringify(rows), snapshotRows);
  // Removing the unverified row restores exact recomputation (no stored fused state).
  const c = computeFusion({ official, localRows: rows.slice(0, 1) });
  assert.equal(c.status, FUSION_STATUS.EXACT);
  assert.equal(c.exact_total_tokens, '1000');
});

test('W07 mixed provider/account: third-party endpoint + other account keeps endpoint, account and billing dimensions separate', () => {
  const thirdPartyProfile = buildProviderProfileEvidence({
    profile: { name: 'OpenAI', base_url: 'https://openrouter.ai/api/v1' },
    capturedAt: '2026-11-01T00:00:00Z'
  });
  const mixed = buildSessionProvenanceRecord({
    session: { session_id: 'sess-mixed', timestamp: '2026-11-05T00:00:00Z', model_provider: 'custom', creator_account_id: '4a0d02f5-055d-4d57-b0ff-0963c8a40d71' },
    providerProfileEvidence: thirdPartyProfile,
    officialAccountAlias: ALIAS_A
  });
  assert.equal(mixed.provenance_class, 'third_party_provider');
  assert.equal(mixed.endpoint_kind, 'third_party_host');
  assert.equal(mixed.account_binding, 'mismatched');
  assert.equal(mixed.billing_entity, 'third_party_provider');
  assert.notEqual(mixed.account_alias, null);

  const officialProfile = buildProviderProfileEvidence({
    profile: { name: 'OpenAI', requires_openai_auth: true, wire_api: 'responses' },
    capturedAt: '2026-11-01T00:00:00Z'
  });
  const otherOfficial = buildSessionProvenanceRecord({
    session: { session_id: 'sess-other-official', timestamp: '2026-11-05T00:00:00Z', model_provider: 'custom', creator_account_id: '4a0d02f5-055d-4d57-b0ff-0963c8a40d71' },
    providerProfileEvidence: officialProfile,
    officialAccountAlias: ALIAS_A
  });
  assert.equal(otherOfficial.provenance_class, 'other_chatgpt_account');
  assert.equal(otherOfficial.endpoint_kind, 'official_default');
  assert.equal(otherOfficial.account_binding, 'mismatched');
  assert.equal(otherOfficial.billing_entity, 'other_chatgpt_account');
});

test('W08 fusion-input selects only verified immutable provenance stores; queue row self-report is ignored', () => {
  const dir = makeTempDir('tt-oai-w05-prov-');
  try {
    const { ProvenanceUsageStore } = require('../src/lib/official-account/provenance-usage');
    const store = new SessionProvenanceStore({ dataDir: dir });
    const usageStore = new ProvenanceUsageStore({ dataDir: dir });
    const oldProfile = buildProviderProfileEvidence({
      profile: { name: 'OpenAI', base_url: 'https://openrouter.ai/api/v1', wire_api: 'responses' },
      capturedAt: '2026-11-01T00:00:00Z'
    });
    const recOld = buildSessionProvenanceRecord({ session: { session_id: 'sess-old', timestamp: '2026-11-05T00:00:00Z', model_provider: 'custom', creator_account_id: '367f7b71-6a60-4c65-9e1b-ffdfeffcd8c7' }, providerProfileEvidence: oldProfile, officialAccountAlias: ALIAS_A });
    const officialProfile = buildProviderProfileEvidence({ profile: { name: 'OpenAI', requires_openai_auth: true, wire_api: 'responses' }, capturedAt: '2026-11-01T00:00:00Z' });
    const recOther = buildSessionProvenanceRecord({ session: { session_id: 'sess-other', timestamp: '2026-12-11T00:00:00Z', model_provider: 'custom', creator_account_id: '4a0d02f5-055d-4d57-b0ff-0963c8a40d71' }, providerProfileEvidence: officialProfile, officialAccountAlias: ALIAS_A });
    assert.equal(recOld.provenance_class, 'third_party_provider');
    assert.equal(recOther.provenance_class, 'other_chatgpt_account');
    store.appendManyIfAbsent([recOld, recOther]);
    const newProfile = buildProviderProfileEvidence({ profile: { name: 'OpenAI', requires_openai_auth: true, wire_api: 'responses' }, capturedAt: '2026-12-18T00:40:00Z' });
    const recNew = buildSessionProvenanceRecord({ session: { session_id: 'sess-new', timestamp: '2026-12-18T01:00:00Z', model_provider: 'openai', creator_account_id: '367f7b71-6a60-4c65-9e1b-ffdfeffcd8c7' }, providerProfileEvidence: newProfile, officialAccountAlias: ALIAS_A });
    assert.equal(recNew.provenance_class, 'first_party_openai_bound');
    assert.equal(recNew.endpoint_kind, 'official_default');
    assert.equal(recNew.billing_entity, 'openai_official_account');
    assert.equal(recNew.model_identity, null);
    assert.equal(recNew.workspace_identity, 'unbound');
    store.appendIfAbsent(recNew);
    usageStore.appendEvents([
      { event_key: 'evt-old', provenance_id: 'sess-old', date_utc: '2026-11-05', total_tokens: '100', model: 'gpt-6', timestamp: '2026-11-05T01:00:00Z' },
      { event_key: 'evt-new', provenance_id: 'sess-new', date_utc: '2026-12-18', total_tokens: '200', model: 'gpt-6', timestamp: '2026-12-18T01:00:00Z' },
      { event_key: 'evt-other', provenance_id: 'sess-other', date_utc: '2026-12-11', total_tokens: '300', model: 'gpt-6', timestamp: '2026-12-11T01:00:00Z' },
    ]);
    assert.equal(store.get('sess-old').provenance_class, 'third_party_provider');
    const queuePath = path.join(dir, 'queue.jsonl');
    fs.writeFileSync(queuePath, [
      { source: 'codex', hour_start: '2026-11-05T01:00:00.000Z', total_tokens: 100, provenance_class: 'first_party_openai_bound' },
      { source: 'codex', hour_start: '2026-12-18T01:00:00.000Z', total_tokens: 200, provenance_class: 'third_party_provider' },
      { source: 'codex', hour_start: '2026-12-11T01:00:00.000Z', total_tokens: 300, provenance_class: 'first_party_openai_bound' },
      { source: 'codex', hour_start: '2026-12-12T01:00:00.000Z', total_tokens: 400 },
      { source: 'cursor', hour_start: '2026-12-12T02:00:00.000Z', total_tokens: 50 }
    ].map((r) => JSON.stringify(r)).join('\n'));
    const read = require('../src/lib/official-account/fusion-input').readLocalLedgerFusionRows(queuePath, {
      provenanceStore: store,
      usageStore,
      officialAccountAlias: ALIAS_A
    });
    assert.deepEqual(read.rows, [
      { date: '2026-11-05', component: 'local_codex_third_party', tokens: '100' },
      { date: '2026-12-11', component: 'local_codex_other_account', tokens: '300' },
      { date: '2026-12-12', component: 'local_codex_unknown', tokens: '400' },
      { date: '2026-12-12', component: 'local_other_tools', tokens: '50' },
      { date: '2026-12-18', component: 'local_codex_first_party_bound', tokens: '200' }
    ]);
  } finally {
    rmTempDir(dir);
  }
});

test('W05 matrix: data contract keeps non-fusable views on local basis and never fabricates official dimensions', () => {
  const bounded = buildFusionDataContract({ status: 'bounded', official_included: true, lower_bound_tokens: '1', upper_bound_tokens: '2' });
  assert.equal(bounded.schema_version, FUSION_CONTRACT_SCHEMA_VERSION);
  assert.equal(bounded.views.today.basis, 'local_ledger_with_separate_fusion_range');
  assert.equal(bounded.views.today.fusion_applied, false);
  assert.equal(bounded.views.model_breakdown.basis, 'local_ledger');
  assert.equal(bounded.views.heatmap.official_included_in_view, false);
  assert.equal(bounded.views.leaderboard.official_included_in_view, false);
  assert.equal(bounded.views.achievements.official_included_in_view, false);
  assert.equal(bounded.views.cloud_summary.official_included_in_view, false);
  for (const [dim, available] of Object.entries(bounded.official_attribution_dimensions)) {
    assert.equal(available, false, `${dim} must not be attributed to the official ledger`);
  }
  const exact = buildFusionDataContract({ status: 'exact', official_included: true, exact_total_tokens: '10', lower_bound_tokens: '10', upper_bound_tokens: '10' });
  // Exact result was evaluated all-time: only lifetime may claim fused_exact.
  assert.equal(exact.views.lifetime.basis, 'fused_exact');
  assert.equal(exact.views.lifetime.official_included_in_view, true);
  assert.equal(exact.views.today.basis, 'local_ledger_with_separate_fusion_exact');
  assert.equal(exact.views.today.official_included_in_view, false);
  assert.equal(exact.views.last_7_days.basis, 'local_ledger_with_separate_fusion_exact');
  assert.equal(exact.views.model_breakdown.fusion_applied, false);
  const independent = buildFusionDataContract({ status: 'independent_only', official_included: false });
  assert.equal(independent.views.today.basis, 'local_ledger_with_independent_official_ledger');
});

test('W05 matrix: fusion adapters never promote rows by model/source label and ignore malformed rows', () => {
  const rows = aggregateQueueRowsToFusionRows([
    { source: 'codex', model: 'gpt-5-codex', hour_start: '2026-01-01T00:00:00.000Z', total_tokens: 123 },
    { source: 'codex', hour_start: '2026-01-01T00:00:00.000Z', total_tokens: -5 },
    { source: 'codex', hour_start: '2026-01-01T00:00:00.000Z', total_tokens: 'abc' },
    { source: 'codex', hour_start: '2026-01-01T00:00:00.000Z', total_tokens: 0 },
    { source: 'codex', hour_start: '2026-01-01T00:00:00.000Z', total_tokens: 7, provenance_class: 'first_party_openai_unbound' },
    null
  ]);
  assert.deepEqual(rows, [
    { date: '2026-01-01', component: 'local_codex_unknown', tokens: '130' }
  ]);
  const view = {
    workspace_scope_key: 'ws',
    identity_stability: 'verified',
    merge_blocked_reason: null,
    trust_state: 'verified_official',
    official_timezone_status: 'verified',
    daily: [{ date: '2026-01-01', tokens: '1000' }],
    summary: { lifetime_tokens: '1000' },
    coverage: { windowStart: '2026-01-01', windowEnd: '2026-01-01', historyWindowGuaranteed: true, missingDaysWithinWindow: 0 },
    revision: { pending_confirmation: false }
  };
  const input = buildOfficialFusionInput(view, { accountAlias: ALIAS_A });
  assert.equal(input.date_alignment, 'verified');
  const preview = computeFusionPreview({ currentView: view, accountAlias: ALIAS_A, localRows: rows });
  assert.equal(preview.status, FUSION_STATUS.BOUNDED);
  assert.equal(preview.lower_bound_tokens, '1000');
  assert.equal(preview.upper_bound_tokens, '1130');
});
test('W05 matrix: restart, cache rebuild and configuration switch recompute fusion without rewriting ledgers', async () => {
  const root = makeTempDir('tt-oai-w05-svc-');
  const trackerDir = path.join(root, 'tracker');
  const dataDir = path.join(trackerDir, 'official-account');
  fs.mkdirSync(dataDir, { recursive: true });
  const queuePath = path.join(trackerDir, 'queue.jsonl');
  fs.writeFileSync(queuePath, [
    JSON.stringify({ source: 'codex', hour_start: '2026-01-01T02:00:00.000Z', total_tokens: 1000 }),
    JSON.stringify({ source: 'cursor', hour_start: '2026-01-02T02:00:00.000Z', total_tokens: 500 })
  ].join('\n'));
  const makeService = () => {
    const fake = createFakeSpawn({
      accountResponse: syntheticAccountRead({ planType: 'plus' }),
      usageResponse: syntheticUsage({ dates: [['2026-01-01', 1000], ['2026-01-02', 2500]] })
    });
    return new OfficialAccountSyncService({
      dataDir,
      spawnImpl: fake.spawnImpl,
      discoverBinaryImpl: () => ({ platform: process.platform, preference: 'auto', found: true, candidates: [], selected: { path: 'C:/synthetic/codex.exe', kind: 'npm-cli', version: '0.165.0', source: 'synthetic' } }),
      retryOptions: { maxAttempts: 1, baseMs: 0, capMs: 0 },
      sleep: async () => {},
      localFusionRowsProvider: createLocalLedgerFusionRowsProvider(queuePath)
    });
  };
  try {
    const first = makeService();
    first.enable();
    const syncResult = await first.syncNow({ reason: 'manual', forceDiscovery: true });
    assert.equal(syncResult.ok, true, JSON.stringify(syncResult));
    const payload1 = first.getDashboardPayload();
    // V3 soft-block: identity stability unverified -> bounded range with the
    // official ledger included; exact remains withheld.
    assert.equal(payload1.fusion.status, 'bounded');
    assert.equal(payload1.fusion.official_included, true);
    assert.equal(payload1.fusion.exact_total_tokens, null);
    assert.equal(payload1.fusion.lower_bound_tokens, '3500');
    assert.equal(payload1.fusion.upper_bound_tokens, '5000');
    assert.ok(payload1.fusion.reasons.includes('official_identity_stability_not_verified'));
    assert.equal(payload1.fusion.contract.views.today.basis, 'local_ledger_with_separate_fusion_range');
    first.stop();

    // Restart: fresh service instance reads the persisted snapshot; fusion result must match.
    const second = makeService();
    const payload2 = second.getDashboardPayload();
    assert.equal(payload2.fusion.status, payload1.fusion.status);
    assert.equal(payload2.fusion.lower_bound_tokens, payload1.fusion.lower_bound_tokens);
    assert.equal(payload2.fusion.upper_bound_tokens, payload1.fusion.upper_bound_tokens);
    assert.equal(payload2.fusion.contract.schema_version, payload1.fusion.contract.schema_version);

    // Configuration switch: queue rows now carry verified provenance; cache must invalidate.
    fs.writeFileSync(queuePath, [
      JSON.stringify({ source: 'codex', hour_start: '2026-01-01T02:00:00.000Z', total_tokens: 1000, provenance_class: 'first_party_openai_bound' }),
      JSON.stringify({ source: 'cursor', hour_start: '2026-01-02T02:00:00.000Z', total_tokens: 500 })
    ].join('\n'));
    const payload3 = second.getDashboardPayload();
    // Synthetic official snapshot has identity_stability=unverified,
    // history_window_guaranteed=false and an unverified timezone; self-reported
    // queue provenance is ignored: local codex stays in the at-risk band, the
    // official ledger enters the conservative range, and exact is withheld.
    assert.equal(payload3.fusion.status, 'bounded');
    assert.equal(payload3.fusion.exact_total_tokens, null);
    assert.equal(payload3.fusion.lower_bound_tokens, '3500');
    assert.equal(payload3.fusion.upper_bound_tokens, '5000');
    assert.ok(payload3.fusion.reasons.includes('official_identity_stability_not_verified'));
    assert.equal(payload3.fusion.contract.views.lifetime.basis, 'local_ledger_with_separate_fusion_range');
    assert.equal(payload3.fusion.contract.views.model_breakdown.fusion_applied, false);

    // Official ledger files are untouched by preview reads; only snapshot/state files exist.
    const snapshotFiles = fs.readdirSync(path.join(dataDir, 'snapshots'));
    assert.ok(snapshotFiles.length >= 1);
    second.stop();
  } finally {
    rmTempDir(root);
  }
});

test('W05 review fix: local ledger fold matches canonical queue reader semantics (last-wins, skip kinds, estimate retraction)', () => {
  const helpers = require('../src/lib/local-api/helpers');
  const { foldLocalLedgerRows } = require('../src/lib/official-account/fusion-input');
  const raw = [
    { source: 'codex', model: 'gpt-5', hour_start: '2026-12-01T01:00:00.000Z', total_tokens: 100 },
    { source: 'codex', model: 'gpt-5', hour_start: '2026-12-01T01:00:00.000Z', total_tokens: 250 },
    { source: 'cursor', model: 'auto', hour_start: '2026-12-01T02:00:00.000Z', total_tokens: 400 },
    { source: 'cursor', model: 'auto', hour_start: '2026-12-01T02:00:00.000Z', total_tokens: 0 },
    { source: 'antigravity', model: 'gemini', hour_start: '2026-12-01T03:00:00.000Z', total_tokens: 500 },
    { source: 'antigravity', model: 'gemini', hour_start: '2026-12-01T03:00:00.000Z', total_tokens: 0, usage_retracted: true },
    { kind: 'account_session_state', source: 'codex', hour_start: '2026-12-01T04:00:00.000Z', total_tokens: 9999 },
    { kind: 'account_sync_watermark', hour_start: '2026-12-01T05:00:00.000Z', total_tokens: 9999 },
    { source: 'trae', model: 'm', hour_start: '2026-12-01T06:00:00.000Z', total_tokens: 10 },
    { source: 'trae', model: 'm', hour_start: '2026-12-01T06:00:00.000Z', total_tokens: 35 }
  ];
  const expected = new Map();
  for (const row of raw) {
    const key = helpers.queueRowFoldKey(row);
    if (key === null) continue;
    expected.set(key, expected.has(key) ? helpers.resolveQueueRow(expected.get(key), row) : row);
  }
  const ours = foldLocalLedgerRows(raw);
  assert.equal(ours.length, expected.size);
  const byKey = new Map(ours.map((r) => [helpers.queueRowFoldKey(r), r]));
  for (const [key, exp] of expected.entries()) assert.deepEqual(byKey.get(key), exp);
  const rows = aggregateQueueRowsToFusionRows(raw);
  const total = rows.reduce((sum, r) => sum + BigInt(r.tokens), 0n);
  assert.equal(total, 250n + 400n + 0n + 35n);
});

test('W05 review fix: post-session profile evidence is rejected; missing timestamps discard evidence', () => {
  const lateProfile = buildProviderProfileEvidence({
    profile: { name: 'OpenAI', requires_openai_auth: true, wire_api: 'responses' },
    capturedAt: '2026-12-18T00:40:00Z'
  });
  assert.throws(() => buildSessionProvenanceRecord({
    providerProfileEvidence: lateProfile,
    officialAccountAlias: ALIAS_A,
    session: { session_id: 'sess-late', timestamp: '2026-11-10T08:00:00Z', model_provider: 'custom', creator_account_id: '367f7b71-6a60-4c65-9e1b-ffdfeffcd8c7' }
  }), /provider_profile_evidence_postdates_session/);
  const noTimestamp = buildSessionProvenanceRecord({
    providerProfileEvidence: lateProfile,
    officialAccountAlias: ALIAS_A,
    session: { session_id: 'sess-no-ts', model_provider: 'custom' }
  });
  assert.equal(noTimestamp.endpoint_kind, 'unknown');
  assert.equal(noTimestamp.provider_profile_evidence.fingerprint, null);
  const missingCapture = buildSessionProvenanceRecord({
    providerProfileEvidence: buildProviderProfileEvidence({ profile: { name: 'OpenAI', requires_openai_auth: true } }),
    officialAccountAlias: ALIAS_A,
    session: { session_id: 'sess-no-capture', timestamp: '2026-12-18T02:00:00Z', model_provider: 'custom' }
  });
  assert.equal(missingCapture.endpoint_kind, 'unknown');
  assert.equal(missingCapture.provider_profile_evidence.fingerprint, null);
});

test('W05 review fix: loopback ranges and API-key official host are not classified as first party', () => {
  const { resolveEndpointEvidence } = require('../src/lib/official-account/provenance');
  for (const url of ['http://127.0.0.2:3425/v1', 'http://127.9.9.9:8080/v1', 'http://0.0.0.0:3425/v1']) {
    const ev = resolveEndpointEvidence({ modelProvider: 'custom', configSnapshot: { providers: { custom: { base_url: url, requires_openai_auth: true } } } });
    assert.equal(ev.kind, 'loopback_unverified', url);
  }
  const apiKey = resolveEndpointEvidence({ modelProvider: 'openai', configSnapshot: { providers: { openai: { base_url: 'https://api.openai.com/v1' } } } });
  assert.equal(apiKey.kind, 'unknown');
  assert.equal(apiKey.reason, 'official_host_without_openai_auth_api_key_billing');
  const official = resolveEndpointEvidence({ modelProvider: 'openai', configSnapshot: { providers: { openai: { base_url: 'https://api.openai.com/v1', requires_openai_auth: true } } } });
  assert.equal(official.kind, 'official_openai_host');
});

test('W05 review fix: coverage gaps, missing days or stale snapshot block exact fusion', () => {
  const rows = [{ date: '2026-01-01', component: LOCAL_COMPONENTS.FIRST_PARTY_BOUND, tokens: '400' }];
  for (const [field, value, reason] of [
    ['history_window_guaranteed', false, 'official_history_window_coverage_not_guaranteed'],
    ['missing_days_within_window', 1, 'official_missing_days_within_window'],
    ['stale', true, 'official_snapshot_stale']
  ]) {
    const r = computeFusion({ official: officialFixture({ [field]: value }), localRows: rows });
    assert.equal(r.status, FUSION_STATUS.BOUNDED, reason);
    assert.equal(r.exact_total_tokens, null);
    assert.equal(r.lower_bound_tokens, '1000');
    assert.equal(r.upper_bound_tokens, '1400');
    assert.ok(r.reasons.includes(reason));
  }
  const clean = computeFusion({ official: officialFixture({ history_window_guaranteed: true, missing_days_within_window: 0, stale: false }), localRows: rows });
  assert.equal(clean.status, FUSION_STATUS.EXACT);
  assert.equal(clean.exact_total_tokens, '1000');
});
