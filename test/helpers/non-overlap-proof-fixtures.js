'use strict';

const {
  NON_OVERLAP_PROOF_SCHEMA_VERSION,
  NON_OVERLAP_PROOF_RESOLVER_VERSION,
  NON_OVERLAP_PROOF_TYPES,
  PROOF_SOURCE_KINDS,
  PROOF_BILLING_SUBJECT_KINDS,
  PROOF_PROVIDER_KINDS
} = require('../../src/lib/official-account/non-overlap-proof');

/**
 * Build a fully populated, resolver-marked proof object for pure fusion tests.
 * End-to-end tests must generate proofs from the real proof store and resolver.
 */
function makeResolvedProof(overrides = {}) {
  const proofType = overrides.proof_type || NON_OVERLAP_PROOF_TYPES.INDEPENDENT_THIRD_PARTY_BILLING;
  const official = overrides.official || {
    account_alias: 'aaaaaaaaaaaa',
    workspace_scope_key: 'scope_synthetic_v2',
    captured_at: '2026-12-10T12:00:00.000Z'
  };
  const officialAlias = official.account_alias || official.accountAlias;
  const officialWorkspace = official.workspace_scope_key || official.workspaceScopeKey;
  const providerKind = overrides.provider_kind || (
    proofType === NON_OVERLAP_PROOF_TYPES.INDEPENDENT_THIRD_PARTY_BILLING
      ? PROOF_PROVIDER_KINDS.THIRD_PARTY_HOST
      : proofType === NON_OVERLAP_PROOF_TYPES.DISTINCT_TEAM_WORKSPACE
        ? PROOF_PROVIDER_KINDS.OPENAI_OFFICIAL
        : PROOF_PROVIDER_KINDS.OTHER_TOOL
  );
  const providerAlias = overrides.provider_alias || (
    proofType === NON_OVERLAP_PROOF_TYPES.INDEPENDENT_THIRD_PARTY_BILLING
      ? 'proxy-host-alias'
      : proofType === NON_OVERLAP_PROOF_TYPES.DISTINCT_TEAM_WORKSPACE
        ? 'openai'
        : 'claude'
  );
  const localAccountAlias = overrides.local_account_alias || (
    proofType === NON_OVERLAP_PROOF_TYPES.DISTINCT_TEAM_WORKSPACE ? 'bbbbbbbbbbbb' : 'cccccccccccc'
  );
  const localWorkspace = overrides.local_workspace_identity || (
    proofType === NON_OVERLAP_PROOF_TYPES.DISTINCT_TEAM_WORKSPACE ? 'ws-other-team' : 'unbound'
  );
  const collectedAt = overrides.collected_at || '2026-01-01T00:00:00.000Z';
  const validUntil = overrides.valid_until || '2027-01-01T00:00:00.000Z';
  const observedAt = overrides.observed_at || '2025-12-31T23:00:00.000Z';
  const sourceRef = overrides.source_ref || `sha256:${'a'.repeat(64)}`;
  const base = {
    schema_version: NON_OVERLAP_PROOF_SCHEMA_VERSION,
    resolved_by: NON_OVERLAP_PROOF_RESOLVER_VERSION,
    proof_id: overrides.proof_id || `proof-${proofType}`,
    proof_type: proofType,
    collected_at: collectedAt,
    valid_until: validUntil,
    applies_to: {
      official_account_alias: overrides.official_account_alias || officialAlias,
      official_workspace_scope_key: overrides.official_workspace_scope_key || officialWorkspace,
      local_account_alias: localAccountAlias,
      local_workspace_identity: localWorkspace,
      provider_kind: providerKind,
      provider_alias: providerAlias
    },
    billing_subject: {
      kind: overrides.billing_kind || PROOF_BILLING_SUBJECT_KINDS[proofType],
      alias: overrides.billing_alias || 'billing-subject-independent-1'
    },
    evidence: {
      source_kind: overrides.source_kind || PROOF_SOURCE_KINDS[proofType],
      source_ref: sourceRef,
      observed_at: observedAt,
      collector: overrides.collector || 'test-billing-collector',
      provenance_record_ids: overrides.provenance_record_ids || (proofType === NON_OVERLAP_PROOF_TYPES.INDEPENDENT_OTHER_TOOL_BILLING ? [] : ['prov-1'])
    },
    // Synthetic verification marker for pure fusion unit tests only. Real
    // end-to-end tests must obtain this marker from resolveNonOverlapProofs
    // after EvidenceObjectStore content verification.
    evidence_verification: {
      verified_by: 'official-account-non-overlap-evidence-verifier/v1',
      source_ref: sourceRef,
      content_sha256: sourceRef.startsWith('sha256:') ? sourceRef.slice(7) : 'a'.repeat(64),
      evidence_kind: overrides.source_kind || PROOF_SOURCE_KINDS[proofType],
      evidence_valid_until: overrides.evidence_valid_until || validUntil,
      source_record_id: overrides.source_record_id || 'synthetic-record-1',
      verified_at: overrides.verified_at || '2026-12-10T12:00:00.000Z'
    }
  };
  if (overrides.patch) {
    const patch = overrides.patch;
    for (const [key, value] of Object.entries(patch)) {
      if (value && typeof value === 'object' && !Array.isArray(value) && base[key] && typeof base[key] === 'object') {
        Object.assign(base[key], value);
      } else {
        base[key] = value;
      }
    }
  }
  return base;
}

module.exports = { makeResolvedProof };