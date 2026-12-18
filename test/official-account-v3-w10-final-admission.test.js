'use strict';

/**
 * TT-OAI-V3 W10: final proof admission boundary.
 *
 * A content-addressed local JSON evidence file proves byte integrity only.
 * Production wiring has no trusted external source adapter, so proofs backed
 * only by that local store must fail closed and stay in the risk band.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { FUSION_STATUS, LOCAL_COMPONENTS } = require('../src/lib/official-account/fusion');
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
  NON_OVERLAP_PROOF_TYPES
} = require('../src/lib/official-account/non-overlap-proof');
const {
  EvidenceObjectStore,
  NON_OVERLAP_EVIDENCE_SCHEMA_VERSION,
  EVIDENCE_SOURCE_SYSTEMS
} = require('../src/lib/official-account/non-overlap-evidence');
const { makeResolvedProof } = require('./helpers/non-overlap-proof-fixtures');
const { makeTempDir, rmTempDir } = require('./helpers/official-account-fixtures');

const OFFICIAL_ALIAS = '9d86de5adc41';
const OFFICIAL_WORKSPACE = 'ws-team-w10';
const THIRD_ACCOUNT_UUID = '367f7b71-6a60-4c65-9e1b-ffdfeffcd8c7';
const DATE_UTC = '2026-01-01';

function makeTimes() {
  const base = Date.now();
  return {
    base,
    collectedAt: new Date(base + 30000).toISOString(),
    observedAt: new Date(base - 60000).toISOString(),
    validUntil: new Date(base + 180000).toISOString(),
    evalBefore: new Date(base + 60000)
  };
}

function officialView(t) {
  return {
    workspace_scope_key: OFFICIAL_WORKSPACE,
    workspace_alias: 'ws-alias-w10',
    captured_at: t.collectedAt,
    trust_state: 'verified_official',
    official_timezone_status: 'verified',
    stale: false,
    account: { account_type: 'chatgpt', plan_type: 'plus' },
    identity: { identity_stability: 'verified', merge_blocked_reason: null },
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

function officialContext(t) {
  return {
    account_alias: OFFICIAL_ALIAS,
    workspace_scope_key: OFFICIAL_WORKSPACE,
    plan_type: 'plus',
    captured_at: t.collectedAt
  };
}

function seedLocalProof(dir, t) {
  const provenanceStore = new SessionProvenanceStore({ dataDir: dir });
  const usageStore = new ProvenanceUsageStore({ dataDir: dir });
  const proofStore = new NonOverlapProofStore({ dataDir: dir });
  const evidenceStore = new EvidenceObjectStore({ dataDir: dir });
  const profile = buildProviderProfileEvidence({
    profile: { name: 'OpenRouter', base_url: 'https://openrouter.ai/api/v1', wire_api: 'responses' },
    capturedAt: new Date(t.base - 2 * 24 * 3600 * 1000).toISOString()
  });
  const record = buildSessionProvenanceRecord({
    session: {
      session_id: 'sess-w10-third-party',
      timestamp: new Date(t.base - 3600 * 1000).toISOString(),
      model_provider: 'custom',
      creator_account_id: THIRD_ACCOUNT_UUID
    },
    providerProfileEvidence: profile,
    officialAccountAlias: OFFICIAL_ALIAS
  });
  provenanceStore.appendIfAbsent(record);
  usageStore.appendEvents([{
    event_key: 'evt-w10-third-party-1',
    provenance_id: record.provenance_id || record.session_id,
    date_utc: DATE_UTC,
    total_tokens: '700',
    model: 'gpt-6',
    timestamp: t.collectedAt
  }]);
  const proof = {
    schema_version: NON_OVERLAP_PROOF_SCHEMA_VERSION,
    proof_id: 'proof-w10-third-party',
    proof_type: NON_OVERLAP_PROOF_TYPES.INDEPENDENT_THIRD_PARTY_BILLING,
    collected_at: t.collectedAt,
    valid_until: t.validUntil,
    applies_to: {
      official_account_alias: OFFICIAL_ALIAS,
      official_workspace_scope_key: OFFICIAL_WORKSPACE,
      local_account_alias: record.account_alias,
      local_workspace_identity: record.workspace_identity,
      provider_kind: 'third_party_host',
      provider_alias: record.endpoint_host_alias
    },
    billing_subject: { kind: 'third_party_provider', alias: 'openrouter-billing-entity-w10' },
    evidence: {
      source_kind: 'provider_billing_record',
      source_ref: `sha256:${'0'.repeat(64)}`,
      observed_at: t.observedAt,
      collector: 'provider_console_billing_export',
      provenance_record_ids: [record.provenance_id || record.session_id]
    }
  };
  const stored = evidenceStore.putEvidence({
    schema_version: NON_OVERLAP_EVIDENCE_SCHEMA_VERSION,
    evidence_kind: 'provider_billing_record',
    source_system: EVIDENCE_SOURCE_SYSTEMS.provider_billing_record,
    source_record_id: 'rec-proof-w10-third-party',
    observed_at: proof.evidence.observed_at,
    valid_until: proof.valid_until,
    collector: proof.evidence.collector,
    billing_subject: { ...proof.billing_subject },
    applies_to: { ...proof.applies_to },
    provenance_record_ids: [...proof.evidence.provenance_record_ids]
  });
  assert.equal(stored.stored, true, JSON.stringify(stored.reasons));
  proof.evidence.source_ref = stored.source_ref;
  assert.equal(proofStore.appendProof(proof).stored, true);
  const queuePath = path.join(dir, 'queue.jsonl');
  fs.writeFileSync(queuePath, JSON.stringify({
    source: 'codex',
    hour_start: `${DATE_UTC}T01:00:00.000Z`,
    total_tokens: 700
  }));
  return { proof, evidenceStore, queuePath };
}

function explicitAdapters(evidenceStore) {
  const read = ({ sourceRef }) => evidenceStore.readRaw(sourceRef);
  return {
    provider_billing_record: { read },
    team_workspace_admin_record: { read },
    tool_billing_record: { read }
  };
}

test('W10 final admission: production-default local JSON evidence with valid SHA-256 cannot enter lower bound', () => {
  const dir = makeTempDir('tt-oai-w10-default-deny-');
  try {
    const t = makeTimes();
    const { proof, evidenceStore, queuePath } = seedLocalProof(dir, t);
    // The local JSON object is intact and content-addressed...
    assert.equal(evidenceStore.readRaw(proof.evidence.source_ref).ok, true);

    // ...but production wiring (proofDir/provenanceDir only, no adapter) must
    // not treat that local store as a trusted billing source.
    const provider = createLocalLedgerFusionRowsProvider(queuePath, {
      proofDir: dir,
      provenanceDir: dir
    });
    const read = provider({
      official: officialContext(t),
      now: t.evalBefore
    });
    assert.equal(read.proof_resolution.stats.valid, 0, JSON.stringify(read.proof_resolution));
    assert.ok(read.proof_resolution.rejections.some((r) => r.reasons.includes('evidence_resolver_missing')),
      JSON.stringify(read.proof_resolution.rejections));
    assert.equal(read.rows.length, 1);
    assert.equal(read.rows[0].component, LOCAL_COMPONENTS.THIRD_PARTY);
    assert.equal(read.rows[0].non_overlap_proof, undefined);

    const fusion = computeFusionPreview({
      currentView: officialView(t),
      accountAlias: OFFICIAL_ALIAS,
      localRows: read.rows,
      now: t.evalBefore
    });
    assert.equal(fusion.status, FUSION_STATUS.BOUNDED);
    assert.equal(fusion.exact_total_tokens, null);
    assert.equal(fusion.lower_bound_tokens, '1000');
    assert.equal(fusion.upper_bound_tokens, '1700');
    assert.equal(fusion.breakdown.local_unproven_non_official_at_risk, '700');
  } finally {
    rmTempDir(dir);
  }
});

test('W10 final admission: explicitly injected trusted adapter admits the same evidence and proves the 700', () => {
  const dir = makeTempDir('tt-oai-w10-adapter-allow-');
  try {
    const t = makeTimes();
    const { evidenceStore, queuePath } = seedLocalProof(dir, t);
    const read = readLocalLedgerFusionRows(queuePath, {
      proofDir: dir,
      provenanceDir: dir,
      evidenceAdapters: explicitAdapters(evidenceStore),
      official: officialContext(t),
      now: t.evalBefore
    });
    assert.equal(read.proof_resolution.stats.valid, 1, JSON.stringify(read.proof_resolution));
    assert.ok(read.rows[0].non_overlap_proof);
    assert.equal(read.rows[0].non_overlap_proof.evidence_verification.source_ref.startsWith('sha256:'), true);

    const fusion = computeFusionPreview({
      currentView: officialView(t),
      accountAlias: OFFICIAL_ALIAS,
      localRows: read.rows,
      now: t.evalBefore
    });
    assert.equal(fusion.status, FUSION_STATUS.EXACT);
    assert.equal(fusion.lower_bound_tokens, '1700');
    assert.equal(fusion.upper_bound_tokens, '1700');
    assert.equal(fusion.breakdown.local_proven_non_official_counted, '700');
  } finally {
    rmTempDir(dir);
  }
});

test('W10 final admission: synthetic fixture proof markers are ignored and never enter production lower bound', () => {
  const dir = makeTempDir('tt-oai-w10-synthetic-');
  try {
    const t = makeTimes();
    const queuePath = path.join(dir, 'queue.jsonl');
    const synthetic = makeResolvedProof({
      official_account_alias: OFFICIAL_ALIAS,
      official_workspace_scope_key: OFFICIAL_WORKSPACE,
      collected_at: t.collectedAt,
      valid_until: t.validUntil,
      observed_at: t.observedAt,
      evidence_valid_until: t.validUntil,
      verified_at: t.evalBefore.toISOString()
    });
    fs.writeFileSync(queuePath, JSON.stringify({
      source: 'codex',
      hour_start: `${DATE_UTC}T01:00:00.000Z`,
      total_tokens: 700,
      non_overlap_proof: synthetic
    }));

    const read = readLocalLedgerFusionRows(queuePath, {
      official: officialContext(t),
      now: t.evalBefore
    });
    assert.equal(read.rows[0].non_overlap_proof, undefined);
    const fusion = computeFusionPreview({
      currentView: officialView(t),
      accountAlias: OFFICIAL_ALIAS,
      localRows: read.rows,
      now: t.evalBefore
    });
    assert.equal(fusion.status, FUSION_STATUS.BOUNDED);
    assert.equal(fusion.lower_bound_tokens, '1000');
    assert.equal(fusion.upper_bound_tokens, '1700');
    assert.equal(fusion.breakdown.local_unproven_non_official_at_risk, '700');
  } finally {
    rmTempDir(dir);
  }
});
