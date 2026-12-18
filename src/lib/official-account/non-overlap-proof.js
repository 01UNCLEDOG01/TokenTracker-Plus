'use strict';

/**
 * TT-OAI-V3 W08: trusted non-overlap proof model.
 *
 * A proof is NOT a free-form label and cannot be asserted by a queue row. It is
 * an immutable record in a dedicated append-only proof store that:
 *   - names the applicable official ledger (account alias + workspace scope +
 *     plan type) and local context (account alias + workspace identity +
 *     provider kind/alias);
 *   - carries collection / validity timestamps and a content-addressed evidence
 *     reference plus observed_at;
 *   - for Codex provenance proofs, references concrete provenance record ids
 *     that are verified against the real SessionProvenanceStore.
 *
 * Account alias mismatches and third-party hostnames alone are never accepted:
 * every proof type requires its own evidence source kind and a distinct billing
 * subject alias. Missing, conflicting, expired or inapplicable proofs fail
 * closed: the resolver drops them and fusion keeps those rows in the risk band.
 */

const path = require('node:path');
const {
  appendJsonlLines,
  canonicalJson,
  readJsonlFile,
  sha256Hex,
  withExclusiveLockSync
} = require('./append-only-store');
const {
  EVIDENCE_DIR_NAME,
  trustedNowDate,
  EvidenceObjectStore,
  verifyEvidenceForProof,
  isEvidenceVerificationApplicable
} = require('./non-overlap-evidence');

const NON_OVERLAP_PROOF_SCHEMA_VERSION = 'official-account-non-overlap-proof/v1';
const NON_OVERLAP_PROOF_RESOLVER_VERSION = 'official-account-non-overlap-proof-resolver/v1';

const NON_OVERLAP_PROOF_TYPES = Object.freeze({
  INDEPENDENT_THIRD_PARTY_BILLING: 'independent_third_party_billing',
  DISTINCT_TEAM_WORKSPACE: 'distinct_team_workspace',
  INDEPENDENT_OTHER_TOOL_BILLING: 'independent_other_tool_billing'
});

const PROOF_SOURCE_KINDS = Object.freeze({
  [NON_OVERLAP_PROOF_TYPES.INDEPENDENT_THIRD_PARTY_BILLING]: 'provider_billing_record',
  [NON_OVERLAP_PROOF_TYPES.DISTINCT_TEAM_WORKSPACE]: 'team_workspace_admin_record',
  [NON_OVERLAP_PROOF_TYPES.INDEPENDENT_OTHER_TOOL_BILLING]: 'tool_billing_record'
});

const PROOF_BILLING_SUBJECT_KINDS = Object.freeze({
  [NON_OVERLAP_PROOF_TYPES.INDEPENDENT_THIRD_PARTY_BILLING]: 'third_party_provider',
  [NON_OVERLAP_PROOF_TYPES.DISTINCT_TEAM_WORKSPACE]: 'distinct_team_workspace',
  [NON_OVERLAP_PROOF_TYPES.INDEPENDENT_OTHER_TOOL_BILLING]: 'independent_other_tool'
});

const PROOF_PROVIDER_KINDS = Object.freeze({
  THIRD_PARTY_HOST: 'third_party_host',
  OPENAI_OFFICIAL: 'openai_official',
  OTHER_TOOL: 'other_tool'
});

const COMPONENT_PROOF_TYPE = Object.freeze({
  local_codex_third_party: NON_OVERLAP_PROOF_TYPES.INDEPENDENT_THIRD_PARTY_BILLING,
  local_codex_other_account: NON_OVERLAP_PROOF_TYPES.DISTINCT_TEAM_WORKSPACE,
  local_other_tools: NON_OVERLAP_PROOF_TYPES.INDEPENDENT_OTHER_TOOL_BILLING
});

const PROOF_ID_RE = /^[A-Za-z0-9._:-]{3,160}$/;
const ALIAS_RE = /^[A-Za-z0-9._:-]{1,160}$/;
const SHA256_REF_RE = /^sha256:[0-9a-f]{64}$/;

function isoMs(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function nowMsOf(now) {
  if (now === undefined || now === null) return Date.now();
  if (now instanceof Date) return now.getTime();
  if (typeof now === 'number' && Number.isFinite(now)) return now;
  const ms = isoMs(now);
  return ms === null ? Date.now() : ms;
}

function nonEmptyString(value, max = 256) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > max) return null;
  return trimmed;
}

function nonEmptyAlias(value) {
  const text = nonEmptyString(value);
  return text && ALIAS_RE.test(text) ? text : null;
}

function sameStringArray(a, b) {
  return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => v === b[i]);
}

function expectedProviderKind(proofType) {
  if (proofType === NON_OVERLAP_PROOF_TYPES.INDEPENDENT_THIRD_PARTY_BILLING) return PROOF_PROVIDER_KINDS.THIRD_PARTY_HOST;
  if (proofType === NON_OVERLAP_PROOF_TYPES.DISTINCT_TEAM_WORKSPACE) return PROOF_PROVIDER_KINDS.OPENAI_OFFICIAL;
  if (proofType === NON_OVERLAP_PROOF_TYPES.INDEPENDENT_OTHER_TOOL_BILLING) return PROOF_PROVIDER_KINDS.OTHER_TOOL;
  return null;
}

/**
 * Normalize a raw proof record without trusting any extra fields. Returns null
 * if the structural shape is unusable; semantic checks live in validate().
 */
function normalizeNonOverlapProofRecord(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const applies = raw.applies_to;
  const billing = raw.billing_subject;
  const evidence = raw.evidence;
  const proofId = nonEmptyString(raw.proof_id);
  const proofType = nonEmptyString(raw.proof_type);
  const collectedAt = typeof raw.collected_at === 'string' && isoMs(raw.collected_at) !== null
    ? raw.collected_at
    : null;
  const validUntil = typeof raw.valid_until === 'string' && isoMs(raw.valid_until) !== null
    ? raw.valid_until
    : null;
  if (!proofId || !proofId.match(PROOF_ID_RE)) return null;
  if (!proofType || !Object.values(NON_OVERLAP_PROOF_TYPES).includes(proofType)) return null;
  if (!collectedAt || !validUntil) return null;
  if (!applies || typeof applies !== 'object' || Array.isArray(applies)) return null;
  if (!billing || typeof billing !== 'object' || Array.isArray(billing)) return null;
  if (!evidence || typeof evidence !== 'object' || Array.isArray(evidence)) return null;

  const provenanceIds = Array.isArray(evidence.provenance_record_ids)
    ? [...new Set(evidence.provenance_record_ids.filter((id) => typeof id === 'string' && id.trim()).map((id) => id.trim()))]
    : [];

  const record = {
    schema_version: typeof raw.schema_version === 'string' ? raw.schema_version : NON_OVERLAP_PROOF_SCHEMA_VERSION,
    proof_id: proofId,
    proof_type: proofType,
    collected_at: collectedAt,
    valid_until: validUntil,
    applies_to: {
      official_account_alias: nonEmptyAlias(applies.official_account_alias),
      official_workspace_scope_key: nonEmptyAlias(applies.official_workspace_scope_key),
      local_account_alias: nonEmptyAlias(applies.local_account_alias),
      local_workspace_identity: nonEmptyAlias(applies.local_workspace_identity),
      provider_kind: nonEmptyString(applies.provider_kind, 64),
      provider_alias: nonEmptyAlias(applies.provider_alias)
    },
    billing_subject: {
      kind: nonEmptyString(billing.kind, 64),
      alias: nonEmptyAlias(billing.alias)
    },
    evidence: {
      source_kind: nonEmptyString(evidence.source_kind, 64),
      source_ref: nonEmptyString(evidence.source_ref, 200),
      observed_at: typeof evidence.observed_at === 'string' && isoMs(evidence.observed_at) !== null
        ? evidence.observed_at
        : null,
      collector: nonEmptyString(evidence.collector, 128),
      provenance_record_ids: provenanceIds
    }
  };
  return record;
}

/**
 * Semantic validation of a proof record. When `now` is supplied, expiry and
 * future-dating are checked as well. Returns { valid, reasons, normalized }.
 */
function validateNonOverlapProofRecord(raw, { now = null, checkTime = true } = {}) {
  const normalized = normalizeNonOverlapProofRecord(raw);
  if (!normalized) return { valid: false, reasons: ['proof_schema_invalid'], normalized: null };
  const reasons = [];
  if (normalized.schema_version !== NON_OVERLAP_PROOF_SCHEMA_VERSION) reasons.push('proof_schema_version_unsupported');
  const a = normalized.applies_to;
  const b = normalized.billing_subject;
  const e = normalized.evidence;
  if (!a.official_account_alias) reasons.push('proof_official_account_missing');
  if (!a.official_workspace_scope_key) reasons.push('proof_official_workspace_missing');
  if (!a.local_account_alias) reasons.push('proof_local_account_missing');
  if (!a.local_workspace_identity) reasons.push('proof_local_workspace_missing');
  if (!a.provider_kind) reasons.push('proof_provider_kind_missing');
  if (!a.provider_alias) reasons.push('proof_provider_alias_missing');
  if (!b.kind || !b.alias) reasons.push('proof_billing_subject_missing');
  if (!e.source_kind) reasons.push('proof_evidence_source_kind_missing');
  if (!e.source_ref || !SHA256_REF_RE.test(e.source_ref)) reasons.push('proof_evidence_source_ref_not_content_addressed');
  if (!e.observed_at) reasons.push('proof_evidence_observed_at_missing');
  if (!e.collector) reasons.push('proof_evidence_collector_missing');

  if (reasons.length > 0) return { valid: false, reasons, normalized };

  const collectedMs = isoMs(normalized.collected_at);
  const validUntilMs = isoMs(normalized.valid_until);
  const observedMs = isoMs(e.observed_at);
  if (collectedMs === null || validUntilMs === null || observedMs === null) reasons.push('proof_timestamp_invalid');
  else {
    if (validUntilMs <= collectedMs) reasons.push('proof_validity_window_invalid');
    if (observedMs > collectedMs) reasons.push('proof_observed_after_collection');
  }
  if (checkTime) {
    const evaluationNow = trustedNowDate(now);
    if (!evaluationNow) {
      reasons.push('proof_evaluation_time_invalid');
    } else {
      const ms = evaluationNow.getTime();
      if (collectedMs !== null && ms < collectedMs) reasons.push('proof_collected_in_future');
      if (validUntilMs !== null && ms >= validUntilMs) reasons.push('proof_expired');
    }
  }

  const expectedKind = expectedProviderKind(normalized.proof_type);
  if (expectedKind && a.provider_kind !== expectedKind) reasons.push('proof_provider_kind_invalid_for_type');
  const expectedSource = PROOF_SOURCE_KINDS[normalized.proof_type];
  if (expectedSource && e.source_kind !== expectedSource) reasons.push('proof_evidence_source_kind_invalid_for_type');
  const expectedBillingKind = PROOF_BILLING_SUBJECT_KINDS[normalized.proof_type];
  if (expectedBillingKind && b.kind !== expectedBillingKind) reasons.push('proof_billing_subject_kind_invalid_for_type');

  if (!expectedKind && normalized.proof_type) reasons.push('proof_type_unknown');
  if (b.alias && (b.alias === a.official_account_alias || b.alias === a.local_account_alias)) {
    reasons.push('proof_billing_subject_not_distinct_from_account');
  }
  if (normalized.proof_type === NON_OVERLAP_PROOF_TYPES.INDEPENDENT_THIRD_PARTY_BILLING) {
    // Hostname-only evidence is not accepted: source_kind + content addressed
    // reference + distinct billing subject are all required above.
    if (a.provider_kind === PROOF_PROVIDER_KINDS.OPENAI_OFFICIAL || a.provider_kind === PROOF_PROVIDER_KINDS.OTHER_TOOL) {
      reasons.push('proof_third_party_provider_invalid');
    }
  }
  if (normalized.proof_type === NON_OVERLAP_PROOF_TYPES.DISTINCT_TEAM_WORKSPACE) {
    if (a.local_workspace_identity === 'unbound') reasons.push('proof_distinct_team_workspace_identity_unbound');
    if (a.local_workspace_identity === a.official_workspace_scope_key) reasons.push('proof_distinct_team_workspace_not_distinct');
    if (a.local_account_alias === a.official_account_alias) reasons.push('proof_distinct_team_account_not_distinct');
  }
  if (normalized.proof_type === NON_OVERLAP_PROOF_TYPES.INDEPENDENT_THIRD_PARTY_BILLING || normalized.proof_type === NON_OVERLAP_PROOF_TYPES.DISTINCT_TEAM_WORKSPACE) {
    if (e.provenance_record_ids.length === 0) reasons.push('proof_provenance_evidence_ids_missing');
  }

  return { valid: reasons.length === 0, reasons: [...new Set(reasons)], normalized };
}

function canonicalProofRecord(record) {
  return canonicalJson(record);
}

/**
 * Append-only store for proof records. Existing proof_id records are immutable:
 * an identical retry is ignored; a conflicting write is rejected and reported.
 */
class NonOverlapProofStore {
  constructor({ dataDir, lockTimeoutMs, staleLockMs } = {}) {
    if (typeof dataDir !== 'string' || !dataDir) throw new Error('dataDir_required');
    this.dataDir = dataDir;
    this.filePath = path.join(dataDir, 'non-overlap-proofs.jsonl');
    this.lockPath = `${this.filePath}.lock`;
    this.lockTimeoutMs = lockTimeoutMs;
    this.staleLockMs = staleLockMs;
  }

  readWithDiagnostics() {
    const map = new Map();
    const conflicts = new Set();
    const invalid = [];
    for (const raw of readJsonlFile(this.filePath)) {
      const normalized = normalizeNonOverlapProofRecord(raw);
      if (!normalized) {
        invalid.push({ reason: 'proof_schema_invalid' });
        continue;
      }
      const key = normalized.proof_id;
      if (!map.has(key)) {
        map.set(key, raw);
        continue;
      }
      const existing = normalizeNonOverlapProofRecord(map.get(key));
      if (canonicalProofRecord(existing) !== canonicalProofRecord(normalized)) conflicts.add(key);
    }
    return {
      records: [...map.values()],
      conflicts: [...conflicts],
      invalid
    };
  }

  readAll() {
    return this.readWithDiagnostics().records;
  }

  appendProof(record) {
    // Storage is immutable audit; expiry is evaluated at resolution time so
    // historical proof records remain inspectable and fail closed later.
    const validation = validateNonOverlapProofRecord(record, { checkTime: false });
    if (!validation.valid) {
      return {
        stored: false,
        duplicate: false,
        conflict: false,
        reasons: validation.reasons,
        record: null
      };
    }
    const normalized = validation.normalized;
    return withExclusiveLockSync(this.lockPath, () => {
      const existing = new Map();
      const conflicts = new Set();
      for (const raw of readJsonlFile(this.filePath)) {
        const item = normalizeNonOverlapProofRecord(raw);
        if (!item) continue;
        if (!existing.has(item.proof_id)) existing.set(item.proof_id, item);
        else if (canonicalProofRecord(existing.get(item.proof_id)) !== canonicalProofRecord(item)) conflicts.add(item.proof_id);
      }
      if (conflicts.has(normalized.proof_id)) {
        return { stored: false, duplicate: false, conflict: true, reasons: ['proof_id_conflict_in_store'], record: null };
      }
      if (existing.has(normalized.proof_id)) {
        const same = canonicalProofRecord(existing.get(normalized.proof_id)) === canonicalProofRecord(normalized);
        return {
          stored: false,
          duplicate: same,
          conflict: !same,
          reasons: same ? [] : ['immutable_existing_proof_conflict'],
          record: null
        };
      }
      appendJsonlLines(this.filePath, [normalized]);
      return { stored: true, duplicate: false, conflict: false, reasons: [], record: normalized };
    }, { timeoutMs: this.lockTimeoutMs, staleMs: this.staleLockMs });
  }
}

function officialContextFrom(official) {
  if (!official || typeof official !== 'object') return null;
  const accountAlias = official.account_alias !== undefined ? official.account_alias : official.accountAlias;
  const workspaceScopeKey = official.workspace_scope_key !== undefined ? official.workspace_scope_key : official.workspaceScopeKey;
  const planTypeRaw = official.plan_type !== undefined ? official.plan_type : official.planType;
  const capturedAtRaw = official.captured_at !== undefined ? official.captured_at : official.capturedAt;
  return {
    account_alias: typeof accountAlias === 'string' && accountAlias.trim() ? accountAlias.trim() : null,
    workspace_scope_key: typeof workspaceScopeKey === 'string' && workspaceScopeKey.trim() ? workspaceScopeKey.trim() : null,
    plan_type: typeof planTypeRaw === 'string' && planTypeRaw.trim() ? planTypeRaw.trim().toLowerCase() : null,
    captured_at: typeof capturedAtRaw === 'string' && isoMs(capturedAtRaw) !== null ? capturedAtRaw : null
  };
}

function expectedTypeForComponent(component) {
  return COMPONENT_PROOF_TYPE[component] || null;
}

/**
 * Verify that a resolved proof is structurally valid and applicable to the
 * current official ledger snapshot at evaluation time `now`.
 */
function isResolvedProofApplicable({ proof, official, component = null, expectedType = null, now = null, source = null } = {}) {
  if (!proof || typeof proof !== 'object' || Array.isArray(proof)) return false;
  if (proof.resolved_by !== NON_OVERLAP_PROOF_RESOLVER_VERSION) return false;
  const evaluationNow = trustedNowDate(now);
  if (!evaluationNow) return false;
  if (!isEvidenceVerificationApplicable(proof, { now: evaluationNow })) return false;
  const wantedType = expectedType || (component ? expectedTypeForComponent(component) : null);
  if (wantedType && proof.proof_type !== wantedType) return false;
  if (component && COMPONENT_PROOF_TYPE[component] !== proof.proof_type) return false;
  const validation = validateNonOverlapProofRecord(proof, { now: evaluationNow });
  if (!validation.valid) return false;
  const p = validation.normalized;
  const ctx = officialContextFrom(official);
  if (!ctx || !ctx.account_alias || !ctx.workspace_scope_key || !ctx.captured_at) return false;
  if (p.applies_to.official_account_alias !== ctx.account_alias) return false;
  if (p.applies_to.official_workspace_scope_key !== ctx.workspace_scope_key) return false;
  if (p.proof_type === NON_OVERLAP_PROOF_TYPES.DISTINCT_TEAM_WORKSPACE && ctx.plan_type !== 'team') return false;
  const officialMs = isoMs(ctx.captured_at);
  const validUntilMs = isoMs(p.valid_until);
  if (officialMs === null || validUntilMs === null || officialMs > validUntilMs) return false;
  if (source !== null && source !== undefined) {
    if (p.proof_type === NON_OVERLAP_PROOF_TYPES.INDEPENDENT_OTHER_TOOL_BILLING) {
      if (p.applies_to.provider_alias !== String(source)) return false;
    }
  }
  return true;
}

function provenanceRecordMatchesProof(record, proof, proofType) {
  if (!record || typeof record !== 'object') return 'proof_provenance_record_missing';
  if (record.account_alias !== proof.applies_to.local_account_alias) return 'proof_provenance_account_mismatch';
  if (record.workspace_identity !== proof.applies_to.local_workspace_identity) return 'proof_provenance_workspace_mismatch';
  const recordedMs = isoMs(record.recorded_at);
  const collectedMs = isoMs(proof.collected_at);
  if (recordedMs === null || collectedMs === null || recordedMs > collectedMs) return 'proof_collected_before_evidence_record';
  if (proofType === NON_OVERLAP_PROOF_TYPES.INDEPENDENT_THIRD_PARTY_BILLING) {
    if (record.provenance_class !== 'third_party_provider') return 'proof_provenance_class_mismatch';
    if (record.billing_entity !== 'third_party_provider') return 'proof_billing_entity_mismatch';
    if (record.endpoint_kind !== 'third_party_host') return 'proof_provider_endpoint_mismatch';
    if (record.endpoint_host_alias !== proof.applies_to.provider_alias) return 'proof_provider_alias_mismatch';
    return null;
  }
  if (proofType === NON_OVERLAP_PROOF_TYPES.DISTINCT_TEAM_WORKSPACE) {
    if (record.provenance_class !== 'other_chatgpt_account') return 'proof_provenance_class_mismatch';
    if (record.billing_entity !== 'other_chatgpt_account') return 'proof_billing_entity_mismatch';
    if (record.endpoint_kind !== 'official_default' && record.endpoint_kind !== 'official_openai_host') {
      return 'proof_provider_endpoint_mismatch';
    }
    if (!record.model_provider || record.model_provider !== proof.applies_to.provider_alias) return 'proof_provider_alias_mismatch';
    return null;
  }
  return 'proof_type_not_provenance_backed';
}

/**
 * Resolve active, applicable proof records from the trusted proof store and
 * bind them to real provenance records / local tool sources.
 *
 * Output:
 *   - byProvenanceId: Map<provenance_id, resolvedProof>
 *   - byOtherToolSource: Map<source, resolvedProof>
 *   - proofs: valid resolved proofs
 *   - rejections: [{ proof_id, reasons }]
 */
function resolveNonOverlapProofs({
  proofStore,
  provenanceStore = null,
  official = null,
  now = null,
  evidenceStore = null,
  evidenceDir = null,
  evidenceAdapters = null
} = {}) {
  const empty = {
    resolver_version: NON_OVERLAP_PROOF_RESOLVER_VERSION,
    proofs: [],
    byProvenanceId: new Map(),
    byOtherToolSource: new Map(),
    rejections: [],
    stats: { total: 0, valid: 0, rejected: 0, conflicts: 0 }
  };
  if (!proofStore || typeof proofStore.readWithDiagnostics !== 'function') return empty;
  const evaluationNow = trustedNowDate(now);
  const diagnostics = proofStore.readWithDiagnostics();
  if (!evaluationNow) {
    for (const raw of diagnostics.records || []) {
      empty.rejections.push({ proof_id: raw && raw.proof_id || null, reasons: ['proof_evaluation_time_invalid'] });
    }
    empty.stats.total = (diagnostics.records || []).length + (diagnostics.invalid || []).length + (diagnostics.conflicts || []).length;
    empty.stats.rejected = empty.rejections.length;
    return empty;
  }
  let resolvedEvidenceStore = evidenceStore;
  if (!resolvedEvidenceStore && evidenceDir) {
    resolvedEvidenceStore = new EvidenceObjectStore({ dataDir: evidenceDir, dirName: EVIDENCE_DIR_NAME });
  }
  const officialCtx = officialContextFrom(official);
  const provenanceMap = provenanceStore && typeof provenanceStore.readAll === 'function'
    ? provenanceStore.readAll()
    : new Map();
  const conflicts = new Set(diagnostics.conflicts || []);
  const rejections = [];
  const valid = [];
  const claimsByProvenanceId = new Map();
  const claimsBySource = new Map();

  for (const reason of diagnostics.invalid || []) {
    rejections.push({ proof_id: null, reasons: [reason.reason || 'proof_invalid_store_record'] });
  }
  for (const proofId of conflicts) {
    rejections.push({ proof_id: proofId, reasons: ['proof_conflict_in_store'] });
  }
  for (const raw of diagnostics.records || []) {
    const baseId = raw && typeof raw.proof_id === 'string' ? raw.proof_id : null;
    if (baseId && conflicts.has(baseId)) continue;
    const validation = validateNonOverlapProofRecord(raw, { now: evaluationNow });
    if (!validation.valid) {
      rejections.push({ proof_id: baseId, reasons: validation.reasons });
      continue;
    }
    const proof = { ...validation.normalized, resolved_by: NON_OVERLAP_PROOF_RESOLVER_VERSION };
    const reasons = [];
    if (!officialCtx || !officialCtx.account_alias || !officialCtx.workspace_scope_key || !officialCtx.captured_at) {
      reasons.push('official_ledger_context_incomplete');
    } else {
      if (proof.applies_to.official_account_alias !== officialCtx.account_alias) reasons.push('proof_not_applicable_official_account');
      if (proof.applies_to.official_workspace_scope_key !== officialCtx.workspace_scope_key) reasons.push('proof_not_applicable_official_workspace');
      if (proof.proof_type === NON_OVERLAP_PROOF_TYPES.DISTINCT_TEAM_WORKSPACE && officialCtx.plan_type !== 'team') {
        reasons.push('proof_not_applicable_plan_type');
      }
      const officialMs = isoMs(officialCtx.captured_at);
      const validUntilMs = isoMs(proof.valid_until);
      if (officialMs === null || validUntilMs === null || officialMs > validUntilMs) {
        reasons.push('proof_not_valid_for_official_snapshot_time');
      }
    }
    if (reasons.length === 0 && proof.proof_type !== NON_OVERLAP_PROOF_TYPES.INDEPENDENT_OTHER_TOOL_BILLING) {
      for (const pid of proof.evidence.provenance_record_ids) {
        const record = provenanceMap.get(pid);
        if (!record) {
          reasons.push('proof_provenance_record_missing');
          continue;
        }
        const mismatch = provenanceRecordMatchesProof(record, proof, proof.proof_type);
        if (mismatch) reasons.push(mismatch);
      }
    }
    if (reasons.length === 0) {
      const evidenceResult = verifyEvidenceForProof({
        proof,
        evidenceStore: resolvedEvidenceStore,
        evidenceAdapters,
        official,
        now: evaluationNow
      });
      if (!evidenceResult.ok) {
        reasons.push(...evidenceResult.reasons);
      } else {
        proof.evidence_verification = evidenceResult.verification;
      }
    }
    if (reasons.length > 0) {
      rejections.push({ proof_id: proof.proof_id, reasons: [...new Set(reasons)] });
      continue;
    }
    valid.push(proof);
    if (proof.proof_type === NON_OVERLAP_PROOF_TYPES.INDEPENDENT_OTHER_TOOL_BILLING) {
      const source = proof.applies_to.provider_alias;
      if (!claimsBySource.has(source)) claimsBySource.set(source, []);
      claimsBySource.get(source).push(proof);
    } else {
      for (const pid of proof.evidence.provenance_record_ids) {
        if (!claimsByProvenanceId.has(pid)) claimsByProvenanceId.set(pid, []);
        claimsByProvenanceId.get(pid).push(proof);
      }
    }
  }

  const byProvenanceId = new Map();
  for (const [pid, claims] of claimsByProvenanceId.entries()) {
    const distinct = new Map(claims.map((p) => [p.proof_id, p]));
    if (distinct.size > 1) {
      const list = [...distinct.keys()];
      rejections.push({ proof_id: list[0], reasons: ['proof_conflict_multiple_active'] });
      for (const other of list.slice(1)) rejections.push({ proof_id: other, reasons: ['proof_conflict_multiple_active'] });
      continue;
    }
    byProvenanceId.set(pid, [...distinct.values()][0]);
  }
  const byOtherToolSource = new Map();
  for (const [source, claims] of claimsBySource.entries()) {
    const distinct = new Map(claims.map((p) => [p.proof_id, p]));
    if (distinct.size > 1) {
      const list = [...distinct.keys()];
      rejections.push({ proof_id: list[0], reasons: ['proof_conflict_multiple_active'] });
      for (const other of list.slice(1)) rejections.push({ proof_id: other, reasons: ['proof_conflict_multiple_active'] });
      continue;
    }
    byOtherToolSource.set(source, [...distinct.values()][0]);
  }
  const effectiveValid = [...byProvenanceId.values(), ...byOtherToolSource.values()];
  return {
    resolver_version: NON_OVERLAP_PROOF_RESOLVER_VERSION,
    proofs: effectiveValid,
    byProvenanceId,
    byOtherToolSource,
    rejections,
    stats: {
      total: (diagnostics.records || []).length + (diagnostics.invalid || []).length + conflicts.size,
      valid: effectiveValid.length,
      rejected: rejections.length,
      conflicts: conflicts.size
    }
  };
}

function sha256EvidenceRef(value) {
  const text = typeof value === 'string' ? value : canonicalJson(value);
  return `sha256:${sha256Hex(text)}`;
}

module.exports = {
  NON_OVERLAP_PROOF_SCHEMA_VERSION,
  NON_OVERLAP_PROOF_RESOLVER_VERSION,
  NON_OVERLAP_PROOF_TYPES,
  PROOF_SOURCE_KINDS,
  PROOF_BILLING_SUBJECT_KINDS,
  PROOF_PROVIDER_KINDS,
  COMPONENT_PROOF_TYPE,
  NonOverlapProofStore,
  normalizeNonOverlapProofRecord,
  validateNonOverlapProofRecord,
  trustedNowDate,
  officialContextFrom,
  isResolvedProofApplicable,
  resolveNonOverlapProofs,
  sha256EvidenceRef
};