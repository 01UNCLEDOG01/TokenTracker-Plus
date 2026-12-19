'use strict';

/**
 * TT-OAI-V3 W08: trusted non-overlap proof chain tests.
 *
 * Real flow: SessionProvenanceStore + ProvenanceUsageStore + NonOverlapProofStore
 * -> resolveNonOverlapProofs -> readLocalLedgerFusionRows (fusion-input)
 * -> computeFusionPreview -> fusion v5.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { computeFusion, FUSION_STATUS, LOCAL_COMPONENTS } = require('../src/lib/official-account/fusion');
const { readLocalLedgerFusionRows, computeFusionPreview } = require('../src/lib/official-account/fusion-input');
const {
  buildProviderProfileEvidence,
  buildSessionProvenanceRecord,
  SessionProvenanceStore,
  accountAliasFor
} = require('../src/lib/official-account/provenance-store');
const { ProvenanceUsageStore } = require('../src/lib/official-account/provenance-usage');
const {
  NonOverlapProofStore,
  NON_OVERLAP_PROOF_SCHEMA_VERSION,
  NON_OVERLAP_PROOF_TYPES,
  resolveNonOverlapProofs,
  sha256EvidenceRef
} = require('../src/lib/official-account/non-overlap-proof');
const {
  EvidenceObjectStore,
  NON_OVERLAP_EVIDENCE_SCHEMA_VERSION,
  EVIDENCE_SOURCE_SYSTEMS
} = require('../src/lib/official-account/non-overlap-evidence');
const { makeTempDir, rmTempDir } = require('./helpers/official-account-fixtures');

const OFFICIAL_ALIAS = '9d86de5adc41';
const OFFICIAL_WORKSPACE = 'ws-team-1';
const THIRD_ACCOUNT_UUID = '367f7b71-6a60-4c65-9e1b-ffdfeffcd8c7';
const OTHER_ACCOUNT_UUID = '8f1c2b40-1111-4222-8333-444455556666';

function timeBundle() {
  const base = Date.now();
  const evalNow = new Date(base + 120000);
  const collectedAt = new Date(base + 60000).toISOString();
  const validUntil = new Date(base + 30 * 24 * 3600 * 1000).toISOString();
  const observedAt = new Date(base - 60 * 1000).toISOString();
  return {
    evalNow,
    evalNowIso: evalNow.toISOString(),
    collectedAt,
    validUntil,
    observedAt,
    dateUtc: evalNow.toISOString().slice(0, 10)
  };
}

function officialView(t, { planType = 'plus', identityStability = 'verified', mergeBlockedReason = null } = {}) {
  return {
    workspace_scope_key: OFFICIAL_WORKSPACE,
    workspace_alias: 'b30c684cf2fb',
    captured_at: t.evalNowIso,
    trust_state: 'verified_official',
    official_timezone_status: 'verified',
    stale: false,
    account: { account_type: 'chatgpt', plan_type: planType },
    identity: { identity_stability: identityStability, merge_blocked_reason: mergeBlockedReason },
    daily: [{ date: t.dateUtc, tokens: '1000' }],
    summary: { lifetime_tokens: '1000' },
    coverage: {
      windowStart: t.dateUtc,
      windowEnd: t.dateUtc,
      historyWindowGuaranteed: true,
      missingDaysWithinWindow: 0
    },
    revision: { pending_confirmation: false }
  };
}

function officialContext(t, { planType = 'plus' } = {}) {
  return {
    account_alias: OFFICIAL_ALIAS,
    workspace_scope_key: OFFICIAL_WORKSPACE,
    plan_type: planType,
    captured_at: t.evalNowIso
  };
}

function thirdPartyRecord(t, sessionId = 'sess-third-party') {
  const profile = buildProviderProfileEvidence({
    profile: { name: 'OpenRouter', base_url: 'https://openrouter.ai/api/v1', wire_api: 'responses' },
    capturedAt: new Date(t.evalNow.getTime() - 2 * 24 * 3600 * 1000).toISOString()
  });
  return buildSessionProvenanceRecord({
    session: {
      session_id: sessionId,
      timestamp: new Date(t.evalNow.getTime() - 3600 * 1000).toISOString(),
      model_provider: 'custom',
      creator_account_id: THIRD_ACCOUNT_UUID
    },
    providerProfileEvidence: profile,
    officialAccountAlias: OFFICIAL_ALIAS
  });
}

function otherAccountRecord(t, sessionId = 'sess-other-account') {
  const profile = buildProviderProfileEvidence({
    profile: { name: 'OpenAI', requires_openai_auth: true, wire_api: 'responses' },
    capturedAt: new Date(t.evalNow.getTime() - 2 * 24 * 3600 * 1000).toISOString()
  });
  return buildSessionProvenanceRecord({
    session: {
      session_id: sessionId,
      timestamp: new Date(t.evalNow.getTime() - 3600 * 1000).toISOString(),
      model_provider: 'custom',
      creator_account_id: OTHER_ACCOUNT_UUID
    },
    providerProfileEvidence: profile,
    officialAccountAlias: OFFICIAL_ALIAS
  });
}

function provenanceKeyOf(record) {
  return record.provenance_id || record.session_id;
}

function withWorkspaceIdentity(record, workspaceIdentity) {
  return { ...record, workspace_identity: workspaceIdentity };
}

function baseProofRecord({ t, proofId, proofType, appliesTo, billingSubject, evidence }) {
  return {
    schema_version: NON_OVERLAP_PROOF_SCHEMA_VERSION,
    proof_id: proofId,
    proof_type: proofType,
    collected_at: t.collectedAt,
    valid_until: t.validUntil,
    applies_to: appliesTo,
    billing_subject: billingSubject,
    evidence
  };
}

function attachEvidence(evidenceStore, proof, overrides = {}) {
  const sourceKind = proof.evidence.source_kind;
  const content = {
    schema_version: NON_OVERLAP_EVIDENCE_SCHEMA_VERSION,
    evidence_kind: sourceKind,
    source_system: EVIDENCE_SOURCE_SYSTEMS[sourceKind],
    source_record_id: overrides.source_record_id || `rec-${proof.proof_id}`,
    observed_at: proof.evidence.observed_at,
    valid_until: overrides.valid_until || proof.valid_until,
    collector: proof.evidence.collector,
    billing_subject: { ...proof.billing_subject },
    applies_to: { ...proof.applies_to },
    provenance_record_ids: [...proof.evidence.provenance_record_ids]
  };
  const stored = evidenceStore.putEvidence(content);
  assert.equal(stored.stored, true, JSON.stringify(stored.reasons));
  proof.evidence.source_ref = stored.source_ref;
  return proof;
}

function localEvidenceAdapters(store) {
  const read = ({ sourceRef }) => store.readRaw(sourceRef);
  return {
    provider_billing_record: { read },
    team_workspace_admin_record: { read },
    tool_billing_record: { read }
  };
}

function thirdPartyProofRecord(t, record, overrides = {}) {
  const base = baseProofRecord({
    t,
    proofId: overrides.proof_id || 'proof-third-party-1',
    proofType: NON_OVERLAP_PROOF_TYPES.INDEPENDENT_THIRD_PARTY_BILLING,
    appliesTo: {
      official_account_alias: OFFICIAL_ALIAS,
      official_workspace_scope_key: OFFICIAL_WORKSPACE,
      local_account_alias: record.account_alias,
      local_workspace_identity: record.workspace_identity,
      provider_kind: 'third_party_host',
      provider_alias: record.endpoint_host_alias
    },
    billingSubject: { kind: 'third_party_provider', alias: 'openrouter-billing-entity-1' },
    evidence: {
      source_kind: 'provider_billing_record',
      source_ref: sha256EvidenceRef({ provider: 'openrouter', invoice: 'inv-2026-12' }),
      observed_at: t.observedAt,
      collector: 'provider_console_billing_export',
      provenance_record_ids: [provenanceKeyOf(record)]
    }
  });
  if (overrides.applies_to) Object.assign(base.applies_to, overrides.applies_to);
  if (overrides.billing_subject) Object.assign(base.billing_subject, overrides.billing_subject);
  if (overrides.evidence) Object.assign(base.evidence, overrides.evidence);
  if (overrides.collected_at) base.collected_at = overrides.collected_at;
  if (overrides.valid_until) base.valid_until = overrides.valid_until;
  return base;
}

test('W08 e2e: provenance store -> proof resolver -> fusion-input -> fusion proves third-party usage and ignores queue self-declaration', () => {
  const dir = makeTempDir('tt-oai-w08-e2e-');
  try {
    const t = timeBundle();
    const provenanceStore = new SessionProvenanceStore({ dataDir: dir });
    const usageStore = new ProvenanceUsageStore({ dataDir: dir });
    const proofStore = new NonOverlapProofStore({ dataDir: dir });
    const evidenceStore = new EvidenceObjectStore({ dataDir: dir });
    const record = thirdPartyRecord(t);
    provenanceStore.appendIfAbsent(record);
    usageStore.appendEvents([{
      event_key: 'evt-third-party-1',
      provenance_id: provenanceKeyOf(record),
      date_utc: t.dateUtc,
      total_tokens: '700',
      model: 'gpt-6',
      timestamp: t.evalNowIso
    }]);
    const proofRecord = attachEvidence(evidenceStore, thirdPartyProofRecord(t, record));
    const appended = proofStore.appendProof(proofRecord);
    assert.equal(appended.stored, true, JSON.stringify(appended.reasons));

    const queuePath = path.join(dir, 'queue.jsonl');
    fs.writeFileSync(queuePath, JSON.stringify({
      source: 'codex',
      hour_start: `${t.dateUtc}T01:00:00.000Z`,
      total_tokens: 700,
      // A queue row trying to self-declare a proof must be ignored.
      provenance_class: 'first_party_openai_bound',
      non_overlap_proof: { proof_id: 'forged-from-queue', proof_type: 'independent_third_party_billing' }
    }));

    const read = readLocalLedgerFusionRows(queuePath, {
      provenanceStore,
      usageStore,
      proofStore,
      evidenceStore,
      evidenceAdapters: localEvidenceAdapters(evidenceStore),
      officialAccountAlias: OFFICIAL_ALIAS,
      official: officialContext(t),
      now: t.evalNow
    });
    assert.equal(read.proof_resolution.stats.valid, 1);
    assert.equal(read.attribution.proven_events, 1);
    assert.equal(read.rows.length, 1);
    assert.equal(read.rows[0].component, LOCAL_COMPONENTS.THIRD_PARTY);
    assert.equal(read.rows[0].tokens, '700');
    assert.equal(read.rows[0].non_overlap_proof.proof_id, 'proof-third-party-1');
    assert.equal(read.rows[0].non_overlap_proof.resolved_by, 'official-account-non-overlap-proof-resolver/v1');

    const exact = computeFusionPreview({
      currentView: officialView(t),
      accountAlias: OFFICIAL_ALIAS,
      localRows: read.rows,
      now: t.evalNow
    });
    assert.equal(exact.status, FUSION_STATUS.EXACT);
    assert.equal(exact.exact_total_tokens, '1700');
    assert.equal(exact.breakdown.local_proven_non_official_counted, '700');

    // Soft identity block still forbids exact even with a valid proof.
    const softBlocked = computeFusionPreview({
      currentView: officialView(t, { identityStability: 'unverified', mergeBlockedReason: 'workspace_or_member_identity_not_proven' }),
      accountAlias: OFFICIAL_ALIAS,
      localRows: read.rows,
      now: t.evalNow
    });
    assert.equal(softBlocked.status, FUSION_STATUS.BOUNDED);
    assert.equal(softBlocked.exact_total_tokens, null);
    assert.equal(softBlocked.lower_bound_tokens, '1700');
    assert.ok(softBlocked.reasons.includes('official_identity_merge_blocked'));
  } finally {
    rmTempDir(dir);
  }
});

test('W08 OTHER_TOOLS: unproven tools stay risk; proven source enters lower bound only via proof store; queue self-declaration ignored', () => {
  const dir = makeTempDir('tt-oai-w08-tools-');
  try {
    const t = timeBundle();
    const proofStore = new NonOverlapProofStore({ dataDir: dir });
    const evidenceStore = new EvidenceObjectStore({ dataDir: dir });
    const queuePath = path.join(dir, 'queue.jsonl');
    fs.writeFileSync(queuePath, [
      {
        source: 'cursor',
        hour_start: `${t.dateUtc}T01:00:00.000Z`,
        total_tokens: 50,
        non_overlap_proof: 'independent_other_tool_billing'
      },
      {
        source: 'dsh',
        hour_start: `${t.dateUtc}T02:00:00.000Z`,
        total_tokens: 25,
        non_overlap_proof: { proof_id: 'forged-queue-proof', proof_type: 'independent_other_tool_billing' }
      }
    ].map((r) => JSON.stringify(r)).join('\n'));

    const unproven = readLocalLedgerFusionRows(queuePath, {
      proofStore,
      evidenceStore,
      evidenceAdapters: localEvidenceAdapters(evidenceStore),
      official: officialContext(t),
      now: t.evalNow
    });
    assert.equal(unproven.proof_resolution.stats.valid, 0);
    assert.equal(unproven.rows.every((row) => !row.non_overlap_proof), true);
    const unprovenFusion = computeFusionPreview({
      currentView: officialView(t),
      accountAlias: OFFICIAL_ALIAS,
      localRows: unproven.rows,
      now: t.evalNow
    });
    assert.equal(unprovenFusion.status, FUSION_STATUS.BOUNDED);
    assert.equal(unprovenFusion.lower_bound_tokens, '1000');
    assert.equal(unprovenFusion.upper_bound_tokens, '1075');
    assert.equal(unprovenFusion.breakdown.local_unproven_non_official_at_risk, '75');

    const toolProof = baseProofRecord({
      t,
      proofId: 'proof-cursor-billing-1',
      proofType: NON_OVERLAP_PROOF_TYPES.INDEPENDENT_OTHER_TOOL_BILLING,
      appliesTo: {
        official_account_alias: OFFICIAL_ALIAS,
        official_workspace_scope_key: OFFICIAL_WORKSPACE,
        local_account_alias: 'cccccccccccc',
        local_workspace_identity: 'unbound',
        provider_kind: 'other_tool',
        provider_alias: 'cursor'
      },
      billingSubject: { kind: 'independent_other_tool', alias: 'cursor-billing-subject-1' },
      evidence: {
        source_kind: 'tool_billing_record',
        source_ref: sha256EvidenceRef({ tool: 'cursor', invoice: 'cur-2026-12' }),
        observed_at: t.observedAt,
        collector: 'tool_billing_export',
        provenance_record_ids: []
      }
    });
    attachEvidence(evidenceStore, toolProof);
    const app = proofStore.appendProof(toolProof);
    assert.equal(app.stored, true, JSON.stringify(app.reasons));
    const proven = readLocalLedgerFusionRows(queuePath, {
      proofStore,
      evidenceStore,
      evidenceAdapters: localEvidenceAdapters(evidenceStore),
      official: officialContext(t),
      now: t.evalNow
    });
    assert.equal(proven.rows.filter((row) => row.non_overlap_proof).length, 1);
    const provenFusion = computeFusionPreview({
      currentView: officialView(t),
      accountAlias: OFFICIAL_ALIAS,
      localRows: proven.rows,
      now: t.evalNow
    });
    assert.equal(provenFusion.status, FUSION_STATUS.BOUNDED);
    assert.equal(provenFusion.lower_bound_tokens, '1050');
    assert.equal(provenFusion.upper_bound_tokens, '1075');
    assert.equal(provenFusion.breakdown.local_proven_non_official_counted, '50');
    assert.equal(provenFusion.breakdown.local_unproven_non_official_at_risk, '25');
  } finally {
    rmTempDir(dir);
  }
});

test('W08 resolver fail-closed: missing provenance evidence, inapplicable official ledger, expiry and source mismatch all reject', () => {
  const dir = makeTempDir('tt-oai-w08-reject-');
  try {
    const t = timeBundle();
    const provenanceStore = new SessionProvenanceStore({ dataDir: dir });
    const store = new NonOverlapProofStore({ dataDir: dir });
    const evidenceStore = new EvidenceObjectStore({ dataDir: dir });
    const record = thirdPartyRecord(t);
    provenanceStore.appendIfAbsent(record);
    const official = officialContext(t);

    // Missing provenance record id.
    const missing = thirdPartyProofRecord(t, record, {
      proof_id: 'proof-missing-prov',
      evidence: { provenance_record_ids: ['prov-does-not-exist'] }
    });
    // Official ledger mismatch (account alias).
    const wrongAccount = thirdPartyProofRecord(t, record, {
      proof_id: 'proof-wrong-account',
      applies_to: { official_account_alias: 'bbbbbbbbbbbb' }
    });
    // Official workspace mismatch.
    const wrongWorkspace = thirdPartyProofRecord(t, record, {
      proof_id: 'proof-wrong-workspace',
      applies_to: { official_workspace_scope_key: 'ws-other' }
    });
    // Expired proof.
    const expired = thirdPartyProofRecord(t, record, {
      proof_id: 'proof-expired',
      valid_until: new Date(t.evalNow.getTime() - 30000).toISOString()
    });
    // Hostname-only evidence: one with a hostname as source_ref, one with a
    // content-addressed ref but a hostname-only source kind. Both bypass the
    // store via raw JSONL to prove the resolver itself rejects them.
    const hostnameOnly = thirdPartyProofRecord(t, record, {
      proof_id: 'proof-hostname-only',
      evidence: { source_kind: 'hostname_only', source_ref: 'openrouter.ai' }
    });
    const hostnameWithHash = thirdPartyProofRecord(t, record, {
      proof_id: 'proof-hostname-hash',
      evidence: { source_kind: 'hostname_only', source_ref: `sha256:${'b'.repeat(64)}` }
    });
    attachEvidence(evidenceStore, missing);
    attachEvidence(evidenceStore, wrongAccount);
    attachEvidence(evidenceStore, wrongWorkspace);
    attachEvidence(evidenceStore, expired);
    assert.equal(store.appendProof(missing).stored, true);
    assert.equal(store.appendProof(wrongAccount).stored, true);
    assert.equal(store.appendProof(wrongWorkspace).stored, true);
    assert.equal(store.appendProof(expired).stored, true);
    assert.equal(store.appendProof(hostnameOnly).stored, false);
    assert.equal(store.appendProof(hostnameWithHash).stored, false);
    fs.appendFileSync(store.filePath, `${JSON.stringify(hostnameOnly)}\n${JSON.stringify(hostnameWithHash)}\n`);

    const resolved = resolveNonOverlapProofs({
      proofStore: store,
      provenanceStore,
      evidenceStore,
      evidenceAdapters: localEvidenceAdapters(evidenceStore),
      official,
      now: t.evalNow
    });
    assert.equal(resolved.byProvenanceId.size, 0);
    assert.equal(resolved.stats.valid, 0);
    const reasons = new Set(resolved.rejections.flatMap((r) => r.reasons));
    for (const reason of [
      'proof_provenance_record_missing',
      'proof_not_applicable_official_account',
      'proof_not_applicable_official_workspace',
      'proof_expired',
      'proof_evidence_source_kind_invalid_for_type',
      'proof_evidence_source_ref_not_content_addressed'
    ]) {
      assert.ok(reasons.has(reason), `missing rejection reason ${reason}; got ${[...reasons].join(',')}`);
    }
  } finally {
    rmTempDir(dir);
  }
});

test('W08 resolver conflict: conflicting proof ids for the same provenance record and conflicting store rows never yield a proof', () => {
  const dir = makeTempDir('tt-oai-w08-conflict-');
  try {
    const t = timeBundle();
    const provenanceStore = new SessionProvenanceStore({ dataDir: dir });
    const store = new NonOverlapProofStore({ dataDir: dir });
    const evidenceStore = new EvidenceObjectStore({ dataDir: dir });
    const record = thirdPartyRecord(t);
    provenanceStore.appendIfAbsent(record);
    const p1 = attachEvidence(evidenceStore, thirdPartyProofRecord(t, record, { proof_id: 'proof-conflict-a' }));
    const p2 = attachEvidence(evidenceStore, thirdPartyProofRecord(t, record, { proof_id: 'proof-conflict-b' }));
    assert.equal(store.appendProof(p1).stored, true);
    assert.equal(store.appendProof(p2).stored, true);
    const resolved = resolveNonOverlapProofs({
      proofStore: store,
      provenanceStore,
      evidenceStore,
      evidenceAdapters: localEvidenceAdapters(evidenceStore),
      official: officialContext(t),
      now: t.evalNow
    });
    assert.equal(resolved.byProvenanceId.size, 0);
    assert.ok(resolved.rejections.some((r) => r.reasons.includes('proof_conflict_multiple_active')));

    // Same proof_id with different payload is rejected by the immutable store.
    const conflicting = { ...p1, billing_subject: { ...p1.billing_subject, alias: 'another-billing-subject' } };
    const attempt = store.appendProof(conflicting);
    assert.equal(attempt.stored, false);
    assert.equal(attempt.conflict, true);
  } finally {
    rmTempDir(dir);
  }
});

test('W08 Team workspace proof requires workspace-bound provenance; unbound provenance is rejected; bound distinct workspace can be proven', () => {
  const dir = makeTempDir('tt-oai-w08-team-');
  try {
    const t = timeBundle();
    const provenanceStore = new SessionProvenanceStore({ dataDir: dir });
    const proofStore = new NonOverlapProofStore({ dataDir: dir });
    const evidenceStore = new EvidenceObjectStore({ dataDir: dir });
    const record = otherAccountRecord(t, 'sess-other-unbound');
    assert.equal(record.provenance_class, 'other_chatgpt_account');
    assert.equal(record.workspace_identity, 'unbound');
    provenanceStore.appendIfAbsent(record);

    const unboundProof = baseProofRecord({
      t,
      proofId: 'proof-team-unbound',
      proofType: NON_OVERLAP_PROOF_TYPES.DISTINCT_TEAM_WORKSPACE,
      appliesTo: {
        official_account_alias: OFFICIAL_ALIAS,
        official_workspace_scope_key: OFFICIAL_WORKSPACE,
        local_account_alias: record.account_alias,
        local_workspace_identity: 'unbound',
        provider_kind: 'openai_official',
        provider_alias: record.model_provider || 'openai'
      },
      billingSubject: { kind: 'distinct_team_workspace', alias: 'other-team-billing-subject' },
      evidence: {
        source_kind: 'team_workspace_admin_record',
        source_ref: sha256EvidenceRef({ admin: 'team-admin-export' }),
        observed_at: t.observedAt,
        collector: 'team_admin_console_export',
        provenance_record_ids: [provenanceKeyOf(record)]
      }
    });
    const rejectedAppend = proofStore.appendProof(unboundProof);
    assert.equal(rejectedAppend.stored, false);
    assert.ok(rejectedAppend.reasons.includes('proof_distinct_team_workspace_identity_unbound'));

    // A proof record carrying an explicit workspace identity can only bind to
    // a provenance record that actually carries the same workspace identity.
    const boundRecord = withWorkspaceIdentity(otherAccountRecord(t, 'sess-other-bound'), 'ws-other-team');
    provenanceStore.appendIfAbsent(boundRecord);
    const boundProof = baseProofRecord({
      t,
      proofId: 'proof-team-bound',
      proofType: NON_OVERLAP_PROOF_TYPES.DISTINCT_TEAM_WORKSPACE,
      appliesTo: {
        official_account_alias: OFFICIAL_ALIAS,
        official_workspace_scope_key: OFFICIAL_WORKSPACE,
        local_account_alias: boundRecord.account_alias,
        local_workspace_identity: 'ws-other-team',
        provider_kind: 'openai_official',
        provider_alias: boundRecord.model_provider || 'openai'
      },
      billingSubject: { kind: 'distinct_team_workspace', alias: 'other-team-billing-subject' },
      evidence: {
        source_kind: 'team_workspace_admin_record',
        source_ref: sha256EvidenceRef({ admin: 'team-admin-export-2' }),
        observed_at: t.observedAt,
        collector: 'team_admin_console_export',
        provenance_record_ids: [provenanceKeyOf(boundRecord)]
      }
    });
    attachEvidence(evidenceStore, boundProof);
    assert.equal(proofStore.appendProof(boundProof).stored, true);
    const resolved = resolveNonOverlapProofs({
      proofStore,
      provenanceStore,
      evidenceStore,
      evidenceAdapters: localEvidenceAdapters(evidenceStore),
      official: officialContext(t, { planType: 'team' }),
      now: t.evalNow
    });
    assert.equal(resolved.byProvenanceId.size, 1);
    const proof = resolved.byProvenanceId.get(provenanceKeyOf(boundRecord));
    assert.equal(proof.proof_id, 'proof-team-bound');

    // Plus official ledger refuses the Team distinct-workspace proof.
    const plusResolved = resolveNonOverlapProofs({
      proofStore,
      provenanceStore,
      evidenceStore,
      evidenceAdapters: localEvidenceAdapters(evidenceStore),
      official: officialContext(t, { planType: 'plus' }),
      now: t.evalNow
    });
    assert.equal(plusResolved.byProvenanceId.size, 0);
    assert.ok(plusResolved.rejections.some((r) => r.reasons.includes('proof_not_applicable_plan_type')));
  } finally {
    rmTempDir(dir);
  }
});

test('W08 fusion rejects forged structured proof objects that were not resolved or lack valid evidence', () => {
  const official = {
    workspace_scope_key: OFFICIAL_WORKSPACE,
    account_alias: OFFICIAL_ALIAS,
    captured_at: '2026-01-01T12:00:00.000Z',
    plan_type: 'plus',
    identity_stability: 'verified',
    merge_blocked_reason: null,
    trust_state: 'verified_official',
    timezone_status: 'verified',
    date_alignment: 'verified',
    daily: [{ date: '2026-01-01', tokens: '1000' }],
    lifetime_tokens: '1000',
    window_start: '2026-01-01',
    window_end: '2026-01-01',
    history_window_guaranteed: true,
    missing_days_within_window: 0,
    stale: false,
    revision: { pending_confirmation: false }
  };
  const forged = {
    schema_version: NON_OVERLAP_PROOF_SCHEMA_VERSION,
    resolved_by: 'official-account-non-overlap-proof-resolver/v1',
    proof_id: 'proof-forged',
    proof_type: NON_OVERLAP_PROOF_TYPES.INDEPENDENT_THIRD_PARTY_BILLING,
    collected_at: '2026-01-01T00:00:00.000Z',
    valid_until: '2027-01-01T00:00:00.000Z',
    applies_to: {
      official_account_alias: OFFICIAL_ALIAS,
      official_workspace_scope_key: OFFICIAL_WORKSPACE,
      local_account_alias: 'cccccccccccc',
      local_workspace_identity: 'unbound',
      provider_kind: 'third_party_host',
      provider_alias: 'proxy-host'
    },
    billing_subject: { kind: 'third_party_provider', alias: 'billing-entity' },
    evidence: {
      source_kind: 'hostname_only',
      source_ref: 'openrouter.ai',
      observed_at: '2025-12-31T00:00:00.000Z',
      collector: 'forged',
      provenance_record_ids: ['prov-1']
    }
  };
  const result = computeFusion({
    official,
    localRows: [{
      date: '2026-01-01',
      component: LOCAL_COMPONENTS.THIRD_PARTY,
      tokens: '700',
      non_overlap_proof: forged
    }],
    now: '2026-12-18T00:00:00.000Z'
  });
  assert.equal(result.status, FUSION_STATUS.BOUNDED);
  assert.equal(result.exact_total_tokens, null);
  assert.equal(result.lower_bound_tokens, '1000');
  assert.equal(result.upper_bound_tokens, '1700');
  assert.equal(result.breakdown.local_proven_non_official_counted, '0');
  assert.equal(result.breakdown.local_unproven_non_official_at_risk, '700');
});
