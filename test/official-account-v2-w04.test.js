'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { OfficialAccountSyncService } = require('../src/lib/official-account/sync-service');
const {
  buildProviderProfileEvidence,
  resolveProviderProfileAt,
  buildSessionProvenanceRecord,
  SessionProvenanceStore
} = require('../src/lib/official-account/provenance-store');
const {
  aggregateQueueRowsToFusionRows,
  buildOfficialFusionInput,
  computeFusionPreview,
  createLocalLedgerFusionRowsProvider
} = require('../src/lib/official-account/fusion-input');
const {
  makeTempDir,
  rmTempDir,
  createFakeSpawn,
  syntheticAccountRead,
  syntheticUsage
} = require('./helpers/official-account-fixtures');

const ACCOUNT_ALIAS = 'b44e81ce3333';

test('W04 provenance: historical profile lookup never uses a snapshot captured after the session', () => {
  const snapshots = [
    { captured_at: '2026-11-01T00:00:00Z', source: 'config.toml.backup', profile: { name: 'OpenAI', base_url: 'https://agentrouter.org/v1', wire_api: 'responses' } },
    { captured_at: '2026-12-18T00:40:00Z', source: 'config.toml.backup', profile: { name: 'OpenAI', requires_openai_auth: true, wire_api: 'responses' } }
  ];
  const before = resolveProviderProfileAt({ snapshots, timestampIso: '2026-11-10T08:00:00Z' });
  assert.equal(before.captured_at, '2026-11-01T00:00:00Z');
  const after = resolveProviderProfileAt({ snapshots, timestampIso: '2026-12-18T02:00:00Z' });
  assert.equal(after.captured_at, '2026-12-18T00:40:00Z');
  const tooEarly = resolveProviderProfileAt({ snapshots, timestampIso: '2026-10-01T00:00:00Z' });
  assert.equal(tooEarly, null);
});

test('W04 provenance: record classifies from the session-time profile snapshot, not current config', () => {
  const historical = buildProviderProfileEvidence({
    profile: { name: 'OpenAI', base_url: 'https://agentrouter.org/v1', wire_api: 'responses' },
    capturedAt: '2026-11-01T00:00:00Z'
  });
  const record = buildSessionProvenanceRecord({
    providerProfileEvidence: historical,
    officialAccountAlias: ACCOUNT_ALIAS,
    recordedAt: '2026-12-18T00:00:00Z',
    session: {
      session_id: 'sess-a',
      timestamp: '2026-11-10T08:00:00Z',
      model_provider: 'custom',
      creator_account_id: '367f7b71-6a60-4c65-9e1b-ffdfeffcd8c7'
    }
  });
  // Even if hosted by a third party, the account id matches the official one;
  // the endpoint is third-party so the usage must NOT be treated as official.
  assert.equal(record.endpoint_kind, 'third_party_host');
  assert.equal(record.provenance_class, 'third_party_provider');
  assert.equal(record.billing_entity, 'third_party_provider');
  assert.equal(record.model_identity, null);
  assert.equal(record.workspace_identity, 'unbound');
  assert.equal(record.provider_profile_evidence.captured_at, '2026-11-01T00:00:00Z');
  assert.equal(JSON.stringify(record).includes('367f7b71'), false, 'raw account id must never be stored');
  assert.equal(record.endpoint_host_alias.length, 12);
  assert.notEqual(record.endpoint_host_alias, 'agentrouter.org');
  assert.equal(Object.prototype.hasOwnProperty.call(record.provider_profile_evidence, 'base_url'), false, 'raw endpoint URL must not be persisted');

  const unknownProfile = buildSessionProvenanceRecord({
    providerProfileEvidence: null,
    officialAccountAlias: ACCOUNT_ALIAS,
    session: { session_id: 'sess-b', timestamp: '2026-12-05T08:00:00Z', model_provider: 'custom' }
  });
  assert.equal(unknownProfile.provenance_class, 'unknown');
  assert.equal(unknownProfile.endpoint_kind, 'unknown');
});

test('W04 provenance store: append-only, first write wins, conflicts reported not overwritten', () => {
  const dir = makeTempDir('tt-oai-w04-prov-');
  try {
    const store = new SessionProvenanceStore({ dataDir: dir });
    const base = buildSessionProvenanceRecord({
      providerProfileEvidence: buildProviderProfileEvidence({ profile: null }),
      session: { session_id: 'sess-1', timestamp: '2026-12-01T00:00:00Z', model_provider: 'custom' }
    });
    const first = store.appendIfAbsent(base);
    assert.equal(first.stored, true);
    const dup = store.appendIfAbsent(base);
    assert.equal(dup.stored, false);
    assert.equal(dup.conflict, false);
    assert.equal(dup.reason, 'duplicate_ignored');
    const conflicting = { ...base, provenance_class: 'first_party_openai_bound', endpoint_kind: 'official_default' };
    const conflict = store.appendIfAbsent(conflicting);
    assert.equal(conflict.stored, false);
    assert.equal(conflict.conflict, true);
    assert.equal(conflict.reason, 'immutable_existing_record_conflict');
    assert.equal(store.get('sess-1').provenance_class, 'unknown');
    const lines = fs.readFileSync(store.filePath, 'utf8').trim().split('\n');
    assert.equal(lines.length, 1);
    const reopened = new SessionProvenanceStore({ dataDir: dir });
    assert.equal(reopened.readAll().size, 1);
  } finally {
    rmTempDir(dir);
  }
});

test('W07 fusion-input: queue-row self-reported provenance is ignored; only trusted attribution is used', () => {
  const rows = [
    { source: 'codex', hour_start: '2026-01-01T05:00:00.000Z', total_tokens: 1000 },
    { source: 'codex', hour_start: '2026-01-01T06:00:00.000Z', total_tokens: 500 },
    { source: 'codex', hour_start: '2026-01-02T01:00:00.000Z', total_tokens: 700, provenance_class: 'third_party_provider' },
    { source: 'cursor', hour_start: '2026-01-02T03:00:00.000Z', total_tokens: 300 },
    { source: 'codex', hour_start: '2026-01-02T04:00:00.000Z', total_tokens: 400, provenance_class: 'first_party_openai_bound' },
    { source: 'codex', hour_start: 'bad-date', total_tokens: 999 }
  ];
  const out = aggregateQueueRowsToFusionRows(rows);
  assert.deepEqual(out, [
    { date: '2026-01-01', component: 'local_codex_unknown', tokens: '1500' },
    { date: '2026-01-02', component: 'local_codex_unknown', tokens: '1100' },
    { date: '2026-01-02', component: 'local_other_tools', tokens: '300' }
  ]);

  // Trusted attribution from immutable provenance stores splits codex tokens,
  // while any queue-row-provided provenance_class remains ignored.
  const attributed = aggregateQueueRowsToFusionRows(rows, {
    attributedRows: [
      { date: '2026-01-02', component: 'local_codex_third_party', tokens: '700' },
      { date: '2026-01-02', component: 'local_codex_first_party_bound', tokens: '400' }
    ]
  });
  assert.deepEqual(attributed, [
    { date: '2026-01-01', component: 'local_codex_unknown', tokens: '1500' },
    { date: '2026-01-02', component: 'local_codex_first_party_bound', tokens: '400' },
    { date: '2026-01-02', component: 'local_codex_third_party', tokens: '700' },
    { date: '2026-01-02', component: 'local_other_tools', tokens: '300' }
  ]);

  const observations = {};
  const overcredited = aggregateQueueRowsToFusionRows(rows, {
    attributedRows: [{ date: '2026-01-01', component: 'local_codex_first_party_bound', tokens: '9999' }],
    observations
  });
  assert.equal(overcredited.find((r) => r.date === '2026-01-01' && r.component === 'local_codex_unknown').tokens, '1500');
  assert.equal(overcredited.some((r) => r.date === '2026-01-01' && r.component === 'local_codex_first_party_bound'), false);
  assert.equal(observations.attribution_exceeded_dates, 1);
});

test('W04 fusion-input: official view with unknown timezone is never treated as date-aligned verified', () => {
  const view = {
    workspace_scope_key: 'ws1',
    identity_stability: 'verified',
    merge_blocked_reason: null,
    trust_state: 'verified_official',
    official_timezone_status: 'unknown',
    daily: [{ date: '2026-01-01', tokens: '1000' }, { date: '2026-01-02', tokens: '2500' }],
    summary: { lifetime_tokens: '3500' },
    coverage: { windowStart: '2026-01-01', windowEnd: '2026-01-02', historyWindowGuaranteed: false, missingDaysWithinWindow: 0 },
    revision: { pending_confirmation: false }
  };
  const input = buildOfficialFusionInput(view, { accountAlias: ACCOUNT_ALIAS });
  assert.equal(input.date_alignment, 'unverified');
  assert.equal(input.timezone_status, 'unknown');
  assert.equal(input.account_alias, ACCOUNT_ALIAS);
  const preview = computeFusionPreview({
    currentView: view,
    accountAlias: ACCOUNT_ALIAS,
    localRows: [{ date: '2026-01-01', component: 'local_codex_unknown', tokens: '1500' }]
  });
  assert.notEqual(preview.status, 'exact');
  assert.equal(preview.official_included, true);
  assert.equal(preview.exact_total_tokens, null);
  assert.equal(BigInt(preview.upper_bound_tokens) - BigInt(preview.lower_bound_tokens), 1500n);
  assert.ok(preview.reasons.length > 0);
});

test('W04 service payload: fusion preview is read-only, reported separately, and keeps isolation flags', async () => {
  const root = makeTempDir('tt-oai-w04-svc-');
  const trackerDir = path.join(root, 'tracker');
  const dataDir = path.join(trackerDir, 'official-account');
  fs.mkdirSync(dataDir, { recursive: true });
  const queuePath = path.join(trackerDir, 'queue.jsonl');
  fs.writeFileSync(queuePath, [
    JSON.stringify({ source: 'codex', hour_start: '2026-01-01T01:00:00.000Z', total_tokens: 1000000 }),
    JSON.stringify({ source: 'cursor', hour_start: '2026-01-02T01:00:00.000Z', total_tokens: 500 })
  ].join('\n'));
  try {
    const fake = createFakeSpawn({
      accountResponse: syntheticAccountRead({ planType: 'plus' }),
      usageResponse: syntheticUsage({ dates: [['2026-01-01', 1000], ['2026-01-02', 2500]] })
    });
    const service = new OfficialAccountSyncService({
      dataDir,
      spawnImpl: fake.spawnImpl,
      discoverBinaryImpl: () => ({ platform: process.platform, preference: 'auto', found: true, candidates: [], selected: { path: 'C:/synthetic/codex.exe', kind: 'npm-cli', version: '0.165.0', source: 'synthetic' } }),
      retryOptions: { maxAttempts: 1, baseMs: 0, capMs: 0 },
      sleep: async () => {},
      localFusionRowsProvider: createLocalLedgerFusionRowsProvider(queuePath)
    });
    service.enable();
    const result = await service.syncNow({ reason: 'manual', forceDiscovery: true });
    assert.equal(result.ok, true, JSON.stringify(result));
    const payload = service.getDashboardPayload();
    assert.equal(payload.isolation.included_in_home_total, false);
    assert.equal(payload.isolation.independent_from_codex_tool_ledger, true);
    assert.ok(payload.fusion);
    assert.equal(payload.fusion.mode, 'preview_read_only');
    assert.equal(payload.fusion.local_source, 'local_queue');
    // Synthetic snapshot identity_stability is unverified: V3 soft-block keeps
    // the official ledger in a conservative range (official enters the lower
    // bound, unverified local codex stays in the at-risk band) and never exact.
    assert.equal(payload.fusion.official_included, true);
    assert.equal(payload.fusion.status, 'bounded');
    assert.equal(payload.fusion.exact_total_tokens, null);
    assert.equal(payload.fusion.official_total_tokens, '3500');
    // W08: cursor (other tools) has no trusted proof and stays in the risk band.
    assert.equal(payload.fusion.lower_bound_tokens, '3500');
    assert.equal(payload.fusion.upper_bound_tokens, '1004000');
    assert.equal(payload.fusion.local_total_tokens, '1000500');
    assert.ok(payload.fusion.reasons.includes('official_identity_stability_not_verified'));
    assert.ok(payload.fusion.reasons.includes('official_identity_merge_blocked'));
    // Serving the payload must not write into the local ledger.
    assert.equal(fs.readFileSync(queuePath, 'utf8').trim().split('\n').length, 2);
    assert.equal(fs.readdirSync(dataDir).includes('queue.jsonl'), false);
    service.stop();
  } finally {
    rmTempDir(root);
  }
});