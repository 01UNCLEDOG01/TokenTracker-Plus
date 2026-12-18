'use strict';

/**
 * TT-OAI-V3 W09: proof lifecycle, trusted time, evidence content verification
 * and cache invalidation tests.
 *
 * Real chain under test:
 *   SessionProvenanceStore + ProvenanceUsageStore + NonOverlapProofStore
 *   + EvidenceObjectStore -> resolveNonOverlapProofs -> readLocalLedgerFusionRows
 *   -> computeFusionPreview / OfficialAccountSyncService preview.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  FUSION_STATUS,
  LOCAL_COMPONENTS
} = require('../src/lib/official-account/fusion');
const {
  readLocalLedgerFusionRows,
  computeFusionPreview,
  createLocalLedgerFusionRowsProvider
} = require('../src/lib/official-account/fusion-input');
const {
  buildProviderProfileEvidence,
  buildSessionProvenanceRecord,
  SessionProvenanceStore
} = require('../src/lib/official-account/provenance-store');
const { ProvenanceUsageStore } = require('../src/lib/official-account/provenance-usage');
const {
  NonOverlapProofStore,
  NON_OVERLAP_PROOF_SCHEMA_VERSION,
  NON_OVERLAP_PROOF_TYPES,
  resolveNonOverlapProofs
} = require('../src/lib/official-account/non-overlap-proof');
const {
  EvidenceObjectStore,
  NON_OVERLAP_EVIDENCE_SCHEMA_VERSION,
  EVIDENCE_SOURCE_SYSTEMS,
  validateEvidenceRecord,
  verifyEvidenceForProof
} = require('../src/lib/official-account/non-overlap-evidence');
const { canonicalJson, sha256Hex } = require('../src/lib/official-account/append-only-store');
const { OfficialAccountSyncService } = require('../src/lib/official-account/sync-service');
const {
  makeTempDir,
  rmTempDir,
  syntheticAccountRead,
  syntheticUsage,
  createFakeSpawn
} = require('./helpers/official-account-fixtures');

const OFFICIAL_ALIAS = '9d86de5adc41';
const OFFICIAL_WORKSPACE = 'ws-team-w09';
const THIRD_ACCOUNT_UUID = '367f7b71-6a60-4c65-9e1b-ffdfeffcd8c7';
const DATE_UTC = '2026-01-01';

function makeTimes() {
  const base = Date.now();
  const collectedAt = new Date(base + 30000).toISOString();
  const observedAt = new Date(base - 60000).toISOString();
  const validUntil = new Date(base + 180000).toISOString();
  const evalBefore = new Date(base + 60000);
  const evalAfter = new Date(base + 181000);
  return { base, collectedAt, observedAt, validUntil, evalBefore, evalAfter };
}

function officialView(t, { planType = 'plus', identityStability = 'verified', mergeBlockedReason = null, capturedAt = null } = {}) {
  return {
    workspace_scope_key: OFFICIAL_WORKSPACE,
    workspace_alias: 'ws-alias-w09',
    captured_at: capturedAt || t.collectedAt,
    trust_state: 'verified_official',
    official_timezone_status: 'verified',
    stale: false,
    account: { account_type: 'chatgpt', plan_type: planType },
    identity: { identity_stability: identityStability, merge_blocked_reason: mergeBlockedReason },
    daily: [{ date: DATE_UTC, tokens: '1000' }],
    summary: { lifetime_tokens: '1000' },
    coverage: {
      windowStart: DATE_UTC,
      windowEnd: DATE_UTC,
      historyWindowGuaranteed: true,
      missingDaysWithinWindow: 0
    },
    revision: { pending_confirmation: false }
  };
}

function officialContext(t, workspaceKey = OFFICIAL_WORKSPACE, capturedAt = null) {
  return {
    account_alias: OFFICIAL_ALIAS,
    workspace_scope_key: workspaceKey,
    plan_type: 'plus',
    captured_at: capturedAt || t.collectedAt
  };
}

function thirdPartyRecord(t, sessionId = 'sess-w09-third-party') {
  const profile = buildProviderProfileEvidence({
    profile: { name: 'OpenRouter', base_url: 'https://openrouter.ai/api/v1', wire_api: 'responses' },
    capturedAt: new Date(t.base - 2 * 24 * 3600 * 1000).toISOString()
  });
  return buildSessionProvenanceRecord({
    session: {
      session_id: sessionId,
      timestamp: new Date(t.base - 3600 * 1000).toISOString(),
      model_provider: 'custom',
      creator_account_id: THIRD_ACCOUNT_UUID
    },
    providerProfileEvidence: profile,
    officialAccountAlias: OFFICIAL_ALIAS
  });
}

function provenanceKey(record) {
  return record.provenance_id || record.session_id;
}

function evidenceContentFor(proof, overrides = {}) {
  return {
    schema_version: NON_OVERLAP_EVIDENCE_SCHEMA_VERSION,
    evidence_kind: overrides.evidence_kind || proof.evidence.source_kind,
    source_system: overrides.source_system || EVIDENCE_SOURCE_SYSTEMS[proof.evidence.source_kind],
    source_record_id: overrides.source_record_id || `rec-${proof.proof_id}`,
    observed_at: overrides.observed_at || proof.evidence.observed_at,
    valid_until: overrides.valid_until || proof.valid_until,
    collector: overrides.collector || proof.evidence.collector,
    billing_subject: overrides.billing_subject || { ...proof.billing_subject },
    applies_to: overrides.applies_to || { ...proof.applies_to },
    provenance_record_ids: overrides.provenance_record_ids || [...proof.evidence.provenance_record_ids]
  };
}

function proofRecord({ t, proofId = 'proof-w09-third-party', record, workspaceKey = OFFICIAL_WORKSPACE, capturedAt = null }) {
  return {
    schema_version: NON_OVERLAP_PROOF_SCHEMA_VERSION,
    proof_id: proofId,
    proof_type: NON_OVERLAP_PROOF_TYPES.INDEPENDENT_THIRD_PARTY_BILLING,
    collected_at: t.collectedAt,
    valid_until: t.validUntil,
    applies_to: {
      official_account_alias: OFFICIAL_ALIAS,
      official_workspace_scope_key: workspaceKey,
      local_account_alias: record.account_alias,
      local_workspace_identity: record.workspace_identity,
      provider_kind: 'third_party_host',
      provider_alias: record.endpoint_host_alias
    },
    billing_subject: { kind: 'third_party_provider', alias: 'openrouter-billing-entity-w09' },
    evidence: {
      source_kind: 'provider_billing_record',
      source_ref: `sha256:${'0'.repeat(64)}`,
      observed_at: t.observedAt,
      collector: 'provider_console_billing_export',
      provenance_record_ids: [provenanceKey(record)]
    }
  };
}

function storeEvidence(store, proof, overrides = {}) {
  const content = evidenceContentFor(proof, overrides);
  const stored = store.putEvidence(content);
  assert.equal(stored.stored, true, JSON.stringify(stored.reasons));
  proof.evidence.source_ref = stored.source_ref;
  return { proof, content, stored };
}


function localEvidenceAdapters(store) {
  const read = ({ sourceRef }) => store.readRaw(sourceRef);
  return {
    provider_billing_record: { read },
    team_workspace_admin_record: { read },
    tool_billing_record: { read }
  };
}

function putRawEvidenceObject(store, content) {
  const raw = canonicalJson(content);
  const hash = sha256Hex(raw);
  const sourceRef = `sha256:${hash}`;
  fs.mkdirSync(store.dirPath, { recursive: true, mode: 0o700 });
  fs.writeFileSync(store.filePathFor(sourceRef), raw, { mode: 0o600 });
  return sourceRef;
}

function seedProofChain(dir, t, { tokenAmount = '700', workspaceKey = OFFICIAL_WORKSPACE, capturedAt = null } = {}) {
  const provenanceStore = new SessionProvenanceStore({ dataDir: dir });
  const usageStore = new ProvenanceUsageStore({ dataDir: dir });
  const proofStore = new NonOverlapProofStore({ dataDir: dir });
  const evidenceStore = new EvidenceObjectStore({ dataDir: dir });
  const record = thirdPartyRecord(t);
  provenanceStore.appendIfAbsent(record);
  usageStore.appendEvents([{
    event_key: 'evt-w09-third-party-1',
    provenance_id: provenanceKey(record),
    date_utc: DATE_UTC,
    total_tokens: tokenAmount,
    model: 'gpt-6',
    timestamp: t.collectedAt
  }]);
  const proof = proofRecord({ t, record, workspaceKey, capturedAt });
  storeEvidence(evidenceStore, proof);
  const appended = proofStore.appendProof(proof);
  assert.equal(appended.stored, true, JSON.stringify(appended.reasons));
  const queuePath = path.join(dir, 'queue.jsonl');
  fs.writeFileSync(queuePath, JSON.stringify({
    source: 'codex',
    hour_start: `${DATE_UTC}T01:00:00.000Z`,
    total_tokens: Number(tokenAmount)
  }));
  return { provenanceStore, usageStore, proofStore, evidenceStore, record, proof, queuePath };
}

function readChain(queuePath, stores, t, now, workspaceKey = OFFICIAL_WORKSPACE, capturedAt = null) {
  return readLocalLedgerFusionRows(queuePath, {
    provenanceStore: stores.provenanceStore,
    usageStore: stores.usageStore,
    proofStore: stores.proofStore,
    evidenceStore: stores.evidenceStore,
    evidenceAdapters: localEvidenceAdapters(stores.evidenceStore),
    officialAccountAlias: OFFICIAL_ALIAS,
    official: officialContext(t, workspaceKey, capturedAt),
    now
  });
}

test('W09 P1-01 e2e: same official snapshot, proof crosses valid_until -> lower bound drops and cache signature changes', () => {
  const dir = makeTempDir('tt-oai-w09-lifecycle-');
  try {
    const t = makeTimes();
    const stores = seedProofChain(dir, t);
    const proofTextBefore = fs.readFileSync(path.join(dir, 'non-overlap-proofs.jsonl'), 'utf8');
    const evidenceBefore = fs.readFileSync(path.join(dir, 'non-overlap-evidence', `${stores.proof.evidence.source_ref.slice(7)}.json`), 'utf8');
    const capturedAt = t.collectedAt;

    const before = readChain(stores.queuePath, stores, t, t.evalBefore, OFFICIAL_WORKSPACE, capturedAt);
    assert.equal(before.proof_resolution.stats.valid, 1, JSON.stringify(before.proof_resolution));
    assert.equal(before.rows.length, 1);
    assert.equal(before.rows[0].component, LOCAL_COMPONENTS.THIRD_PARTY);
    assert.equal(before.rows[0].tokens, '700');
    assert.ok(before.rows[0].non_overlap_proof);
    const fusionBefore = computeFusionPreview({
      currentView: officialView(t, { capturedAt }),
      accountAlias: OFFICIAL_ALIAS,
      localRows: before.rows,
      now: t.evalBefore
    });
    assert.equal(fusionBefore.status, FUSION_STATUS.EXACT);
    assert.equal(fusionBefore.lower_bound_tokens, '1700');
    assert.equal(fusionBefore.upper_bound_tokens, '1700');
    assert.equal(fusionBefore.breakdown.local_proven_non_official_counted, '700');

    // Same files, later trusted time: proof must expire immediately.
    const after = readChain(stores.queuePath, stores, t, t.evalAfter, OFFICIAL_WORKSPACE, capturedAt);
    assert.equal(after.proof_resolution.stats.valid, 0);
    assert.ok(after.proof_resolution.rejections.some((r) => r.reasons.includes('proof_expired')),
      JSON.stringify(after.proof_resolution.rejections));
    assert.equal(after.rows.length, 1);
    // Provenance still says third-party, but without an active proof the row
    // cannot enter the trusted lower bound and stays in the at-risk band.
    assert.equal(after.rows[0].component, LOCAL_COMPONENTS.THIRD_PARTY);
    assert.equal(after.rows[0].non_overlap_proof, undefined);
    assert.notEqual(after.signature, before.signature, 'time must participate in proof cache signature');
    assert.equal(fs.readFileSync(path.join(dir, 'non-overlap-proofs.jsonl'), 'utf8'), proofTextBefore);
    assert.equal(fs.readFileSync(path.join(dir, 'non-overlap-evidence', `${stores.proof.evidence.source_ref.slice(7)}.json`), 'utf8'), evidenceBefore);

    const fusionAfter = computeFusionPreview({
      currentView: officialView(t, { capturedAt }),
      accountAlias: OFFICIAL_ALIAS,
      localRows: after.rows,
      now: t.evalAfter
    });
    assert.equal(fusionAfter.status, FUSION_STATUS.BOUNDED);
    assert.equal(fusionAfter.lower_bound_tokens, '1000');
    assert.equal(fusionAfter.upper_bound_tokens, '1700');
    assert.equal(fusionAfter.breakdown.local_unproven_non_official_at_risk, '700');

    // Fusion secondary guard must also reject a stale proof object even if a
    // caller feeds back rows resolved at the earlier instant.
    const staleRowsFusion = computeFusionPreview({
      currentView: officialView(t, { capturedAt }),
      accountAlias: OFFICIAL_ALIAS,
      localRows: before.rows,
      now: t.evalAfter
    });
    assert.equal(staleRowsFusion.status, FUSION_STATUS.BOUNDED);
    assert.equal(staleRowsFusion.lower_bound_tokens, '1000');
    assert.equal(staleRowsFusion.upper_bound_tokens, '1700');

    const invalidRead = () => readLocalLedgerFusionRows(stores.queuePath, {
      proofStore: stores.proofStore,
      evidenceStore: stores.evidenceStore,
      evidenceAdapters: localEvidenceAdapters(stores.evidenceStore),
      official: officialContext(t, OFFICIAL_WORKSPACE, capturedAt),
      now: 'not-a-trusted-time'
    });
    assert.throws(invalidRead, /trusted_now_invalid/);
    const invalidResolver = resolveNonOverlapProofs({
      proofStore: stores.proofStore,
      provenanceStore: stores.provenanceStore,
      evidenceStore: stores.evidenceStore,
      evidenceAdapters: localEvidenceAdapters(stores.evidenceStore),
      official: officialContext(t, OFFICIAL_WORKSPACE, capturedAt),
      now: 'not-a-trusted-time'
    });
    assert.equal(invalidResolver.byProvenanceId.size, 0);
    assert.ok(invalidResolver.rejections.some((r) => r.reasons.includes('proof_evaluation_time_invalid')));
  } finally {
    rmTempDir(dir);
  }
});

test('W09 P1-01/P1-02 production preview: sync-service passes one trusted clock to resolver and fusion; cache expires with proof', async () => {
  const root = makeTempDir('tt-oai-w09-service-');
  try {
    const trackerDir = path.join(root, 'tracker');
    const dataDir = path.join(trackerDir, 'official-account');
    fs.mkdirSync(dataDir, { recursive: true });
    const serviceEvidenceStore = new EvidenceObjectStore({ dataDir });
    const queuePath = path.join(trackerDir, 'queue.jsonl');
    let clock = new Date();
    let firstSyncCapturedAt = null;
    const fake = createFakeSpawn({
      accountResponse: syntheticAccountRead({ planType: 'plus' }),
      usageResponse: syntheticUsage({ dates: [['2026-01-01', 1000], ['2026-01-02', 2500]] })
    });
    const service = new OfficialAccountSyncService({
      dataDir,
      spawnImpl: fake.spawnImpl,
      discoverBinaryImpl: () => ({
        platform: process.platform, preference: 'auto', found: true, candidates: [],
        selected: { path: 'C:/synthetic/codex.exe', kind: 'npm-cli', version: '0.165.0', source: 'synthetic' }
      }),
      retryOptions: { maxAttempts: 1, baseMs: 0, capMs: 0 },
      sleep: async () => {},
      now: () => clock,
      localFusionRowsProvider: createLocalLedgerFusionRowsProvider(queuePath, {
        proofDir: dataDir,
        provenanceDir: dataDir,
        evidenceAdapters: localEvidenceAdapters(serviceEvidenceStore)
      })
    });
    service.enable();
    const syncResult = await service.syncNow({ reason: 'manual', forceDiscovery: true });
    assert.equal(syncResult.ok, true, JSON.stringify(syncResult));
    const initial = service.getDashboardPayload();
    firstSyncCapturedAt = initial.current.captured_at;
    assert.ok(firstSyncCapturedAt);
    const workspaceKey = initial.current.workspace_scope_key;

    const officialAlias = '0bb885fd6f14';
    const base = Date.parse(firstSyncCapturedAt);
    const times = {
      base,
      collectedAt: new Date(base + 60000).toISOString(),
      observedAt: new Date(base - 60000).toISOString(),
      validUntil: new Date(base + 180000).toISOString(),
      evalBefore: new Date(base + 120000),
      evalAfter: new Date(base + 181000)
    };
    const profile = buildProviderProfileEvidence({
      profile: { name: 'OpenRouter', base_url: 'https://openrouter.ai/api/v1', wire_api: 'responses' },
      capturedAt: new Date(base - 2 * 24 * 3600 * 1000).toISOString()
    });
    const record = buildSessionProvenanceRecord({
      session: {
        session_id: 'sess-w09-service-third-party',
        timestamp: new Date(base - 3600 * 1000).toISOString(),
        model_provider: 'custom',
        creator_account_id: THIRD_ACCOUNT_UUID
      },
      providerProfileEvidence: profile,
      officialAccountAlias: officialAlias
    });
    const provenanceStore = new SessionProvenanceStore({ dataDir });
    const usageStore = new ProvenanceUsageStore({ dataDir });
    const proofStore = new NonOverlapProofStore({ dataDir });
    const evidenceStore = serviceEvidenceStore;
    assert.equal(provenanceStore.appendIfAbsent(record).stored, true);
    usageStore.appendEvents([{
      event_key: 'evt-w09-service-third-party-1',
      provenance_id: provenanceKey(record),
      date_utc: '2026-01-01',
      total_tokens: '700',
      model: 'gpt-6',
      timestamp: times.collectedAt
    }]);
    fs.writeFileSync(queuePath, JSON.stringify({
      source: 'codex',
      hour_start: '2026-01-01T01:00:00.000Z',
      total_tokens: 700
    }));
    const proof = {
      schema_version: NON_OVERLAP_PROOF_SCHEMA_VERSION,
      proof_id: 'proof-w09-service-third-party',
      proof_type: NON_OVERLAP_PROOF_TYPES.INDEPENDENT_THIRD_PARTY_BILLING,
      collected_at: times.collectedAt,
      valid_until: times.validUntil,
      applies_to: {
        official_account_alias: officialAlias,
        official_workspace_scope_key: workspaceKey,
        local_account_alias: record.account_alias,
        local_workspace_identity: record.workspace_identity,
        provider_kind: 'third_party_host',
        provider_alias: record.endpoint_host_alias
      },
      billing_subject: { kind: 'third_party_provider', alias: 'openrouter-billing-entity-service' },
      evidence: {
        source_kind: 'provider_billing_record',
        source_ref: `sha256:${'0'.repeat(64)}`,
        observed_at: times.observedAt,
        collector: 'provider_console_billing_export',
        provenance_record_ids: [provenanceKey(record)]
      }
    };
    storeEvidence(evidenceStore, proof);
    assert.equal(proofStore.appendProof(proof).stored, true);

    clock = times.evalBefore;
    const before = service.getDashboardPayload();
    assert.equal(before.generated_at, times.evalBefore.toISOString());
    assert.equal(before.current.captured_at, firstSyncCapturedAt);
    assert.equal(before.fusion.official_total_tokens, '3500');
    assert.equal(before.fusion.lower_bound_tokens, '4200');
    assert.equal(before.fusion.upper_bound_tokens, '4200');
    assert.equal(before.fusion.breakdown.local_proven_non_official_counted, '700');
    assert.ok(service._fusionCache && service._fusionCache.evaluated_at === times.evalBefore.toISOString());

    // Same official snapshot (no sync), same proof files, later trusted time.
    clock = times.evalAfter;
    const after = service.getDashboardPayload();
    assert.equal(after.generated_at, times.evalAfter.toISOString());
    assert.equal(after.current.captured_at, firstSyncCapturedAt);
    assert.equal(after.fusion.official_total_tokens, '3500');
    assert.equal(after.fusion.lower_bound_tokens, '3500');
    assert.equal(after.fusion.upper_bound_tokens, '4200');
    assert.equal(after.fusion.breakdown.local_unproven_non_official_at_risk, '700');
    assert.ok(!after.fusion.reasons.includes('local_ledger_unavailable'));
    service.stop();

    // getDashboardPayload must fail closed on an untrusted clock.
    const badClockService = new OfficialAccountSyncService({
      dataDir,
      now: () => 'bad-time'
    });
    assert.throws(() => badClockService.getDashboardPayload(), /trusted_evaluation_time_invalid/);
    badClockService.stop();
  } finally {
    rmTempDir(root);
  }
});

test('W09 P1-02 evidence content fail-closed: missing, tampered, wrong source/subject/scope, and manual JSON-only proof', () => {
  const dir = makeTempDir('tt-oai-w09-evidence-');
  try {
    const t = makeTimes();
    const capturedAt = t.collectedAt;

    // Manual JSON proof with no evidence object at all: fail closed.
    {
      const missingDir = path.join(dir, 'missing');
      fs.mkdirSync(missingDir, { recursive: true });
      const provenanceStore = new SessionProvenanceStore({ dataDir: missingDir });
      const proofStore = new NonOverlapProofStore({ dataDir: missingDir });
      const evidenceStore = new EvidenceObjectStore({ dataDir: missingDir });
      const record = thirdPartyRecord(t, 'sess-w09-missing-evidence');
      provenanceStore.appendIfAbsent(record);
      const proof = proofRecord({ t, record, proofId: 'proof-w09-missing-evidence' });
      // Hand-written proof JSON only; no EvidenceObjectStore.putEvidence call.
      assert.equal(proofStore.appendProof(proof).stored, true);
      const resolved = resolveNonOverlapProofs({
        proofStore,
        provenanceStore,
        evidenceStore,
        evidenceAdapters: localEvidenceAdapters(evidenceStore),
        official: officialContext(t, OFFICIAL_WORKSPACE, capturedAt),
        now: t.evalBefore
      });
      assert.equal(resolved.byProvenanceId.size, 0);
      assert.ok(resolved.rejections.some((r) => r.reasons.includes('evidence_object_missing_or_unsafe')),
        JSON.stringify(resolved.rejections));
    }

    // Tampered evidence file: stored SHA name no longer matches bytes.
    {
      const tamperDir = path.join(dir, 'tamper');
      fs.mkdirSync(tamperDir, { recursive: true });
      const stores = seedProofChain(tamperDir, t);
      const readBeforeTamper = readChain(stores.queuePath, stores, t, t.evalBefore, OFFICIAL_WORKSPACE, capturedAt);
      assert.equal(readBeforeTamper.proof_resolution.stats.valid, 1, JSON.stringify(readBeforeTamper.proof_resolution));
      const evidencePath = path.join(tamperDir, 'non-overlap-evidence', `${stores.proof.evidence.source_ref.slice(7)}.json`);
      const original = fs.readFileSync(evidencePath, 'utf8');
      fs.writeFileSync(evidencePath, original.replace('openrouter-billing-entity-w09', 'tampered-billing-entity!!'), 'utf8');
      const resolved = resolveNonOverlapProofs({
        proofStore: stores.proofStore,
        provenanceStore: stores.provenanceStore,
        evidenceStore: stores.evidenceStore,
        evidenceAdapters: localEvidenceAdapters(stores.evidenceStore),
        official: officialContext(t, OFFICIAL_WORKSPACE, capturedAt),
        now: t.evalBefore
      });
      assert.equal(resolved.byProvenanceId.size, 0);
      assert.ok(resolved.rejections.some((r) => r.reasons.includes('evidence_content_hash_mismatch')),
        JSON.stringify(resolved.rejections));
      const readAfterTamper = readChain(stores.queuePath, stores, t, t.evalBefore, OFFICIAL_WORKSPACE, capturedAt);
      assert.equal(readAfterTamper.proof_resolution.stats.valid, 0);
      assert.notEqual(readAfterTamper.signature, readBeforeTamper.signature,
        'evidence content tamper must invalidate the proof cache signature');
      const directMismatch = verifyEvidenceForProof({
        proof: stores.proof,
        evidenceStore: stores.evidenceStore,
        evidenceAdapters: localEvidenceAdapters(stores.evidenceStore),
        official: officialContext(t, 'ws-other-official', capturedAt),
        now: t.evalBefore
      });
      assert.equal(directMismatch.ok, false);
      assert.ok(directMismatch.reasons.includes('evidence_content_hash_mismatch')
        || directMismatch.reasons.includes('evidence_not_applicable_official_workspace'));
    }

    // Evidence content that hashes correctly but disagrees with proof/source/subject/scope.
    const invalidCases = [
      { name: 'source-system', overrides: { source_system: 'tool_billing_system' }, reason: 'evidence_source_type_mismatch' },
      { name: 'billing-subject', overrides: { billing_subject: { kind: 'third_party_provider', alias: 'someone-else' } }, reason: 'evidence_billing_subject_mismatch' },
      { name: 'workspace-scope', overrides: { applies_to: { ...thirdPartyRecord(t).endpoint_host_alias ? {} : {} } }, reason: 'evidence_applies_to_official_workspace_scope_key_mismatch' },
      { name: 'evidence-validity', overrides: { valid_until: new Date(Date.parse(t.validUntil) - 1000).toISOString() }, reason: 'proof_valid_until_exceeds_evidence' }
    ];
    // Fill workspace-scope override after building the base proof context below.
    invalidCases[2].overrides = null;
    for (const item of invalidCases) {
      const caseDir = path.join(dir, item.name);
      fs.mkdirSync(caseDir, { recursive: true });
      const provenanceStore = new SessionProvenanceStore({ dataDir: caseDir });
      const proofStore = new NonOverlapProofStore({ dataDir: caseDir });
      const evidenceStore = new EvidenceObjectStore({ dataDir: caseDir });
      const record = thirdPartyRecord(t, `sess-w09-${item.name}`);
      provenanceStore.appendIfAbsent(record);
      const proof = proofRecord({ t, record, proofId: `proof-w09-${item.name}` });
      let overrides = item.overrides;
      if (item.name === 'workspace-scope') {
        overrides = { applies_to: { ...proof.applies_to, official_workspace_scope_key: 'ws-other' } };
      }
      const content = evidenceContentFor(proof, overrides);
      proof.evidence.source_ref = putRawEvidenceObject(evidenceStore, content);
      assert.equal(proofStore.appendProof(proof).stored, true);
      const resolved = resolveNonOverlapProofs({
        proofStore,
        provenanceStore,
        evidenceStore,
        evidenceAdapters: localEvidenceAdapters(evidenceStore),
        official: officialContext(t, OFFICIAL_WORKSPACE, capturedAt),
        now: t.evalBefore
      });
      assert.equal(resolved.byProvenanceId.size, 0, item.name);
      assert.ok(resolved.rejections.some((r) => r.reasons.includes(item.reason)),
        `${item.name}: ${JSON.stringify(resolved.rejections)}`);
    }

    // Forward-dated observation and expired evidence fail validation directly.
    {
      const record = thirdPartyRecord(t, 'sess-w09-time-validation');
      const proof = proofRecord({ t, record, proofId: 'proof-w09-time-validation' });
      const future = evidenceContentFor(proof, { observed_at: new Date(t.evalBefore.getTime() + 60000).toISOString() });
      const futureResult = validateEvidenceRecord(future, { proof, now: t.evalBefore });
      assert.ok(futureResult.reasons.includes('evidence_observed_after_proof_collection'));
      const stale = evidenceContentFor(proof, { valid_until: new Date(t.evalAfter.getTime() - 1000).toISOString() });
      const staleResult = validateEvidenceRecord(stale, { proof, now: t.evalAfter });
      assert.ok(staleResult.reasons.includes('evidence_expired'), JSON.stringify(staleResult.reasons));
    }
  } finally {
    rmTempDir(dir);
  }
});

test('W09 P1-02 adapters: trusted adapter verifies raw evidence content, tampered adapter output fails closed, synthetic proof marker is not enough', () => {
  const dir = makeTempDir('tt-oai-w09-adapter-');
  try {
    const t = makeTimes();
    const capturedAt = t.collectedAt;
    const provenanceStore = new SessionProvenanceStore({ dataDir: dir });
    const proofStore = new NonOverlapProofStore({ dataDir: dir });
    const record = thirdPartyRecord(t, 'sess-w09-adapter');
    provenanceStore.appendIfAbsent(record);
    const proof = proofRecord({ t, record, proofId: 'proof-w09-adapter' });
    const content = evidenceContentFor(proof);
    const raw = canonicalJson(content);
    proof.evidence.source_ref = `sha256:${sha256Hex(raw)}`;
    assert.equal(proofStore.appendProof(proof).stored, true);

    const queuePath = path.join(dir, 'queue.jsonl');
    fs.writeFileSync(queuePath, JSON.stringify({
      source: 'codex',
      hour_start: `${DATE_UTC}T01:00:00.000Z`,
      total_tokens: 700
    }));
    const usageStore = new ProvenanceUsageStore({ dataDir: dir });
    usageStore.appendEvents([{
      event_key: 'evt-w09-adapter-1',
      provenance_id: provenanceKey(record),
      date_utc: DATE_UTC,
      total_tokens: '700',
      model: 'gpt-6',
      timestamp: t.collectedAt
    }]);

    const adapterOk = createLocalLedgerFusionRowsProvider(queuePath, {
      provenanceStore,
      usageStore,
      proofStore,
      official: officialContext(t, OFFICIAL_WORKSPACE, capturedAt),
      now: t.evalBefore,
      evidenceAdapters: { provider_billing_record: () => raw }
    });
    const okRead = adapterOk({ now: t.evalBefore });
    assert.equal(okRead.proof_resolution.stats.valid, 1, JSON.stringify(okRead.proof_resolution));
    assert.equal(okRead.rows[0].component, LOCAL_COMPONENTS.THIRD_PARTY);
    assert.equal(okRead.rows[0].non_overlap_proof.evidence_verification.source_ref, proof.evidence.source_ref);

    const tampered = raw.replace('openrouter-billing-entity-w09', 'tampered-billing-entity!!');
    const tamperedResult = verifyEvidenceForProof({
      proof,
      evidenceAdapters: { provider_billing_record: () => tampered },
      now: t.evalBefore
    });
    assert.equal(tamperedResult.ok, false);
    assert.ok(tamperedResult.reasons.includes('evidence_content_hash_mismatch'));

    const missingResult = verifyEvidenceForProof({
      proof,
      evidenceAdapters: { provider_billing_record: () => null },
      now: t.evalBefore
    });
    assert.equal(missingResult.ok, false);
    assert.ok(missingResult.reasons.includes('evidence_object_missing'));

    // A proof carrying a hand-written verification marker is not enough:
    // proof storage strips extra fields and the production path must resolve
    // it against a real evidence object before it can reach fusion.
    const forged = JSON.parse(JSON.stringify(proof));
    forged.resolved_by = 'official-account-non-overlap-proof-resolver/v1';
    forged.evidence_verification = {
      verified_by: 'official-account-non-overlap-evidence-verifier/v1',
      source_ref: forged.evidence.source_ref,
      content_sha256: forged.evidence.source_ref.slice(7),
      evidence_kind: 'provider_billing_record',
      evidence_valid_until: forged.valid_until,
      source_record_id: 'forged-record',
      verified_at: t.evalBefore.toISOString()
    };
    const queueForged = path.join(dir, 'queue-forged.jsonl');
    fs.writeFileSync(queueForged, JSON.stringify({
      source: 'codex',
      hour_start: `${DATE_UTC}T01:00:00.000Z`,
      total_tokens: 700,
      non_overlap_proof: forged
    }));
    const forgedRead = readLocalLedgerFusionRows(queueForged, {
      provenanceStore,
      usageStore,
      proofStore,
      // Deliberately no evidence store/adapter: resolver must fail closed.
      official: officialContext(t, OFFICIAL_WORKSPACE, capturedAt),
      now: t.evalBefore
    });
    assert.equal(forgedRead.proof_resolution.stats.valid, 0);
    assert.ok(forgedRead.proof_resolution.rejections.some((r) => r.reasons.includes('evidence_resolver_missing')),
      JSON.stringify(forgedRead.proof_resolution.rejections));
    assert.equal(forgedRead.rows[0].component, LOCAL_COMPONENTS.THIRD_PARTY);
    assert.equal(forgedRead.rows[0].non_overlap_proof, undefined);
    const forgedFusion = computeFusionPreview({
      currentView: officialView(t, { capturedAt }),
      accountAlias: OFFICIAL_ALIAS,
      localRows: forgedRead.rows,
      now: t.evalBefore
    });
    assert.equal(forgedFusion.lower_bound_tokens, '1000');
    assert.equal(forgedFusion.upper_bound_tokens, '1700');
  } finally {
    rmTempDir(dir);
  }
});
