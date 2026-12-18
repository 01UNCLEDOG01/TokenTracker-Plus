'use strict';

/**
 * TT-OAI-V3 W09: content-addressed evidence store and verifier for non-overlap
 * proofs.
 *
 * A proof record alone is never sufficient. The resolver must read the
 * referenced evidence object, recompute its SHA-256, verify the source kind,
 * observation time, validity window and applicable subject, and only then mark
 * the resolved proof with an evidence verification record.
 */

const fs = require('node:fs');
const path = require('node:path');
const {
  canonicalJson,
  readTextFileNoFollow,
  sha256Hex
} = require('./append-only-store');

const NON_OVERLAP_EVIDENCE_SCHEMA_VERSION = 'official-account-non-overlap-evidence/v1';
const NON_OVERLAP_EVIDENCE_VERIFIER_VERSION = 'official-account-non-overlap-evidence-verifier/v1';
const EVIDENCE_SOURCE_KINDS = Object.freeze({
  PROVIDER_BILLING_RECORD: 'provider_billing_record',
  TEAM_WORKSPACE_ADMIN_RECORD: 'team_workspace_admin_record',
  TOOL_BILLING_RECORD: 'tool_billing_record'
});
const EVIDENCE_SOURCE_SYSTEMS = Object.freeze({
  [EVIDENCE_SOURCE_KINDS.PROVIDER_BILLING_RECORD]: 'provider_billing_system',
  [EVIDENCE_SOURCE_KINDS.TEAM_WORKSPACE_ADMIN_RECORD]: 'team_workspace_admin_system',
  [EVIDENCE_SOURCE_KINDS.TOOL_BILLING_RECORD]: 'tool_billing_system'
});
const EVIDENCE_DIR_NAME = 'non-overlap-evidence';
const SHA256_REF_RE = /^sha256:([0-9a-f]{64})$/;
const ALIAS_RE = /^[A-Za-z0-9._:-]{1,160}$/;

function isoMs(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function trustedNowDate(now) {
  if (now === null || now === undefined) return new Date();
  if (now instanceof Date) return Number.isFinite(now.getTime()) ? new Date(now.getTime()) : null;
  if (typeof now === 'number') return Number.isFinite(now) ? new Date(now) : null;
  if (typeof now === 'string') {
    const ms = Date.parse(now);
    return Number.isFinite(ms) ? new Date(ms) : null;
  }
  return null;
}

function nonEmptyString(value, max = 256) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  return text && text.length <= max ? text : null;
}

function nonEmptyAlias(value) {
  const text = nonEmptyString(value);
  return text && ALIAS_RE.test(text) ? text : null;
}

function normalizeEvidenceRecord(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const applies = raw.applies_to;
  const billing = raw.billing_subject;
  if (!applies || typeof applies !== 'object' || Array.isArray(applies)) return null;
  if (!billing || typeof billing !== 'object' || Array.isArray(billing)) return null;
  const ids = Array.isArray(raw.provenance_record_ids)
    ? [...new Set(raw.provenance_record_ids.filter((id) => typeof id === 'string' && id.trim()).map((id) => id.trim()))].sort()
    : [];
  const observedAt = typeof raw.observed_at === 'string' && isoMs(raw.observed_at) !== null ? raw.observed_at : null;
  const validUntil = typeof raw.valid_until === 'string' && isoMs(raw.valid_until) !== null ? raw.valid_until : null;
  return {
    schema_version: typeof raw.schema_version === 'string' ? raw.schema_version : NON_OVERLAP_EVIDENCE_SCHEMA_VERSION,
    evidence_kind: nonEmptyString(raw.evidence_kind, 64),
    source_system: nonEmptyString(raw.source_system, 64),
    source_record_id: nonEmptyString(raw.source_record_id, 160),
    observed_at: observedAt,
    valid_until: validUntil,
    collector: nonEmptyString(raw.collector, 128),
    billing_subject: {
      kind: nonEmptyString(billing.kind, 64),
      alias: nonEmptyAlias(billing.alias)
    },
    applies_to: {
      official_account_alias: nonEmptyAlias(applies.official_account_alias),
      official_workspace_scope_key: nonEmptyAlias(applies.official_workspace_scope_key),
      local_account_alias: nonEmptyAlias(applies.local_account_alias),
      local_workspace_identity: nonEmptyAlias(applies.local_workspace_identity),
      provider_kind: nonEmptyString(applies.provider_kind, 64),
      provider_alias: nonEmptyAlias(applies.provider_alias)
    },
    provenance_record_ids: ids
  };
}

function arraysEqual(a, b) {
  return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => v === b[i]);
}

/**
 * Validate an evidence record. When `proof` is supplied, every applicable
 * subject/scope/time/evidence field must agree with the proof that cites it.
 */
function validateEvidenceRecord(raw, { proof = null, now = null, checkTime = true } = {}) {
  const normalized = normalizeEvidenceRecord(raw);
  if (!normalized) return { valid: false, reasons: ['evidence_schema_invalid'], normalized: null };
  const reasons = [];
  if (normalized.schema_version !== NON_OVERLAP_EVIDENCE_SCHEMA_VERSION) reasons.push('evidence_schema_version_unsupported');
  const expectedSystem = EVIDENCE_SOURCE_SYSTEMS[normalized.evidence_kind];
  if (!expectedSystem) reasons.push('evidence_kind_unknown');
  else if (normalized.source_system !== expectedSystem) reasons.push('evidence_source_type_mismatch');
  if (!normalized.source_record_id) reasons.push('evidence_source_record_id_missing');
  if (!normalized.observed_at) reasons.push('evidence_observed_at_missing');
  if (!normalized.valid_until) reasons.push('evidence_valid_until_missing');
  if (!normalized.collector) reasons.push('evidence_collector_missing');
  if (!normalized.billing_subject.kind || !normalized.billing_subject.alias) reasons.push('evidence_billing_subject_missing');
  const a = normalized.applies_to;
  for (const field of ['official_account_alias', 'official_workspace_scope_key', 'local_account_alias', 'local_workspace_identity', 'provider_kind', 'provider_alias']) {
    if (!a[field]) reasons.push(`evidence_applies_to_${field}_missing`);
  }
  const observedMs = isoMs(normalized.observed_at);
  const validUntilMs = isoMs(normalized.valid_until);
  if (observedMs !== null && validUntilMs !== null && validUntilMs <= observedMs) reasons.push('evidence_validity_window_invalid');
  if (checkTime) {
    const nowDate = trustedNowDate(now);
    if (!nowDate) reasons.push('evidence_evaluation_time_invalid');
    else {
      const nowMs = nowDate.getTime();
      if (observedMs !== null && observedMs > nowMs) reasons.push('evidence_observed_in_future');
      if (validUntilMs !== null && nowMs >= validUntilMs) reasons.push('evidence_expired');
    }
  }

  if (proof) {
    const p = proof;
    if (!p || typeof p !== 'object' || !p.evidence || !p.applies_to || !p.billing_subject) {
      reasons.push('evidence_proof_context_invalid');
    } else {
      if (normalized.evidence_kind !== p.evidence.source_kind) reasons.push('evidence_kind_not_matching_proof');
      if (normalized.observed_at !== p.evidence.observed_at) reasons.push('evidence_observed_at_mismatch');
      if (normalized.collector !== p.evidence.collector) reasons.push('evidence_collector_mismatch');
      if (normalized.billing_subject.kind !== p.billing_subject.kind || normalized.billing_subject.alias !== p.billing_subject.alias) {
        reasons.push('evidence_billing_subject_mismatch');
      }
      for (const field of ['official_account_alias', 'official_workspace_scope_key', 'local_account_alias', 'local_workspace_identity', 'provider_kind', 'provider_alias']) {
        if (normalized.applies_to[field] !== p.applies_to[field]) reasons.push(`evidence_applies_to_${field}_mismatch`);
      }
      const proofIds = Array.isArray(p.evidence.provenance_record_ids) ? [...p.evidence.provenance_record_ids].sort() : [];
      if (!arraysEqual(normalized.provenance_record_ids, proofIds)) reasons.push('evidence_provenance_ids_mismatch');
      const proofValidUntilMs = isoMs(p.valid_until);
      if (proofValidUntilMs === null || validUntilMs === null || validUntilMs < proofValidUntilMs) {
        reasons.push('proof_valid_until_exceeds_evidence');
      }
      const collectedMs = isoMs(p.collected_at);
      if (collectedMs !== null && observedMs !== null && observedMs > collectedMs) reasons.push('evidence_observed_after_proof_collection');
    }
  }
  return { valid: reasons.length === 0, reasons: [...new Set(reasons)], normalized };
}

class EvidenceObjectStore {
  constructor({ dataDir, dirName = EVIDENCE_DIR_NAME } = {}) {
    if (typeof dataDir !== 'string' || !dataDir) throw new Error('dataDir_required');
    this.dataDir = path.resolve(dataDir);
    this.dirPath = path.join(this.dataDir, dirName);
    this.dirName = dirName;
  }

  filePathFor(sourceRef) {
    const match = typeof sourceRef === 'string' ? SHA256_REF_RE.exec(sourceRef) : null;
    if (!match) return null;
    return path.join(this.dirPath, `${match[1]}.json`);
  }

  putEvidence(raw) {
    // Storage is content-addressed audit data; time validity is enforced when
    // the proof resolver reads and evaluates the evidence at trusted `now`.
    const validation = validateEvidenceRecord(raw, { checkTime: false });
    if (!validation.valid) return { stored: false, source_ref: null, reasons: validation.reasons };
    const content = validation.normalized;
    const text = canonicalJson(content);
    const hash = sha256Hex(text);
    const sourceRef = `sha256:${hash}`;
    const filePath = this.filePathFor(sourceRef);
    fs.mkdirSync(this.dirPath, { recursive: true, mode: 0o700 });
    try {
      const fd = fs.openSync(filePath, 'wx', 0o600);
      try {
        fs.writeFileSync(fd, text, 'utf8');
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      return { stored: true, source_ref: sourceRef, sha256: hash, content };
    } catch (error) {
      if (!error || error.code !== 'EEXIST') throw error;
      const existing = this.readRaw(sourceRef);
      if (!existing.ok) return { stored: false, source_ref: sourceRef, reasons: [existing.reason] };
      if (existing.raw === text) return { stored: false, source_ref: sourceRef, sha256: hash, content };
      return { stored: false, source_ref: sourceRef, reasons: ['evidence_immutable_conflict'] };
    }
  }

  signature() {
    let names;
    try {
      names = fs.readdirSync(this.dirPath, { withFileTypes: true })
        .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
        .map((entry) => entry.name)
        .sort();
    } catch (_) {
      return 'missing';
    }
    const parts = names.map((name) => {
      const raw = readTextFileNoFollow(path.join(this.dirPath, name));
      return `${name}:${raw === null ? 'missing' : sha256Hex(raw)}`;
    });
    return sha256Hex(parts.join('|'));
  }

  readRaw(sourceRef) {
    const match = typeof sourceRef === 'string' ? SHA256_REF_RE.exec(sourceRef) : null;
    if (!match) return { ok: false, reason: 'evidence_source_ref_invalid' };
    const filePath = this.filePathFor(sourceRef);
    const raw = readTextFileNoFollow(filePath);
    if (raw === null) return { ok: false, reason: 'evidence_object_missing_or_unsafe' };
    const hash = sha256Hex(raw);
    if (hash !== match[1]) return { ok: false, reason: 'evidence_content_hash_mismatch', sha256: hash };
    return { ok: true, raw, sha256: hash };
  }
}

function defaultEvidenceAdapters(evidenceStore) {
  if (!evidenceStore || typeof evidenceStore.readRaw !== 'function') return {};
  return {
    [EVIDENCE_SOURCE_KINDS.PROVIDER_BILLING_RECORD]: { read: ({ sourceRef }) => evidenceStore.readRaw(sourceRef) },
    [EVIDENCE_SOURCE_KINDS.TEAM_WORKSPACE_ADMIN_RECORD]: { read: ({ sourceRef }) => evidenceStore.readRaw(sourceRef) },
    [EVIDENCE_SOURCE_KINDS.TOOL_BILLING_RECORD]: { read: ({ sourceRef }) => evidenceStore.readRaw(sourceRef) }
  };
}

function readViaAdapter(adapter, { sourceRef, proof, official, now }) {
  if (!adapter) return { ok: false, reason: 'evidence_resolver_missing' };
  try {
    const result = typeof adapter === 'function'
      ? adapter({ sourceRef, proof, official, now })
      : (typeof adapter.read === 'function' ? adapter.read({ sourceRef, proof, official, now }) : null);
    if (!result) return { ok: false, reason: 'evidence_object_missing' };
    if (typeof result === 'string') return { ok: true, raw: result };
    if (result.ok === false) return { ok: false, reason: result.reason || 'evidence_adapter_failed' };
    if (typeof result.raw === 'string') return { ok: true, raw: result.raw };
    if (result.raw_text !== undefined && typeof result.raw_text === 'string') return { ok: true, raw: result.raw_text };
    if (result.content !== undefined && result.content !== null) return { ok: true, raw: canonicalJson(result.content) };
    return { ok: false, reason: 'evidence_adapter_invalid_response' };
  } catch (_) {
    return { ok: false, reason: 'evidence_adapter_error' };
  }
}

/**
 * Read evidence content through a store or trusted adapter, recompute SHA-256,
 * parse JSON and validate against the proof and evaluation time.
 */
function verifyEvidenceForProof({
  proof,
  evidenceStore = null,
  evidenceAdapters = null,
  official = null,
  now = null
} = {}) {
  if (!proof || typeof proof !== 'object' || !proof.evidence) {
    return { ok: false, reasons: ['proof_evidence_context_invalid'], content: null, verification: null };
  }
  const sourceRef = proof.evidence.source_ref;
  const match = typeof sourceRef === 'string' ? SHA256_REF_RE.exec(sourceRef) : null;
  if (!match) return { ok: false, reasons: ['proof_evidence_source_ref_not_content_addressed'], content: null, verification: null };
  const evaluationNow = trustedNowDate(now);
  if (!evaluationNow) return { ok: false, reasons: ['evidence_evaluation_time_invalid'], content: null, verification: null };
  const sourceKind = proof.evidence.source_kind;
  const adapters = evidenceAdapters
    ? { ...defaultEvidenceAdapters(evidenceStore), ...evidenceAdapters }
    : defaultEvidenceAdapters(evidenceStore);
  const adapter = adapters && adapters[sourceKind] ? adapters[sourceKind] : null;
  if (!adapter) return { ok: false, reasons: ['evidence_resolver_missing'], content: null, verification: null };
  const read = readViaAdapter(adapter, { sourceRef, proof, official, now: evaluationNow });
  if (!read.ok) return { ok: false, reasons: [read.reason || 'evidence_object_missing'], content: null, verification: null };
  const raw = read.raw;
  const computed = sha256Hex(raw);
  if (computed !== match[1]) {
    return { ok: false, reasons: ['evidence_content_hash_mismatch'], content: null, verification: null };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (_) {
    return { ok: false, reasons: ['evidence_content_not_json'], content: null, verification: null };
  }
  const validation = validateEvidenceRecord(parsed, { proof, now: evaluationNow });
  const reasons = validation.reasons.slice();
  if (official && typeof official === 'object') {
    const accountAlias = official.account_alias !== undefined ? official.account_alias : official.accountAlias;
    const workspaceKey = official.workspace_scope_key !== undefined ? official.workspace_scope_key : official.workspaceScopeKey;
    const capturedAt = official.captured_at !== undefined ? official.captured_at : official.capturedAt;
    const planTypeRaw = official.plan_type !== undefined ? official.plan_type : official.planType;
    const planType = typeof planTypeRaw === 'string' ? planTypeRaw.trim().toLowerCase() : null;
    if (!accountAlias || !workspaceKey || !capturedAt || isoMs(capturedAt) === null) {
      reasons.push('official_ledger_context_incomplete');
    } else {
      if (proof.applies_to.official_account_alias !== accountAlias) reasons.push('evidence_not_applicable_official_account');
      if (proof.applies_to.official_workspace_scope_key !== workspaceKey) reasons.push('evidence_not_applicable_official_workspace');
      if (proof.proof_type === 'distinct_team_workspace' && planType !== 'team') reasons.push('evidence_not_applicable_plan_type');
      const officialMs = isoMs(capturedAt);
      const proofValidMs = isoMs(proof.valid_until);
      if (officialMs === null || proofValidMs === null || officialMs > proofValidMs) {
        reasons.push('proof_not_valid_for_official_snapshot_time');
      }
    }
  }
  if (reasons.length > 0) {
    return { ok: false, reasons: [...new Set(reasons)], content: null, verification: null };
  }
  const content = validation.normalized;
  const verification = {
    verified_by: NON_OVERLAP_EVIDENCE_VERIFIER_VERSION,
    source_ref: sourceRef,
    content_sha256: computed,
    evidence_kind: content.evidence_kind,
    evidence_valid_until: content.valid_until,
    source_record_id: content.source_record_id,
    verified_at: evaluationNow.toISOString()
  };
  return { ok: true, reasons: [], content, verification };
}

function isEvidenceVerificationApplicable(proof, { now = null } = {}) {
  if (!proof || typeof proof !== 'object') return false;
  const v = proof.evidence_verification;
  const e = proof.evidence;
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  if (v.verified_by !== NON_OVERLAP_EVIDENCE_VERIFIER_VERSION) return false;
  if (!e || v.source_ref !== e.source_ref || v.evidence_kind !== e.source_kind) return false;
  const match = typeof v.content_sha256 === 'string' ? /^[0-9a-f]{64}$/.test(v.content_sha256) : false;
  if (!match) return false;
  const refMatch = typeof e.source_ref === 'string' ? SHA256_REF_RE.exec(e.source_ref) : null;
  if (!refMatch || refMatch[1] !== v.content_sha256) return false;
  if (!nonEmptyString(v.source_record_id, 160)) return false;
  const evidenceValidUntilMs = isoMs(v.evidence_valid_until);
  if (evidenceValidUntilMs === null) return false;
  const proofValidUntilMs = isoMs(proof.valid_until);
  if (proofValidUntilMs === null || evidenceValidUntilMs < proofValidUntilMs) return false;
  const verifiedAtMs = isoMs(v.verified_at);
  if (verifiedAtMs === null) return false;
  const evaluationNow = trustedNowDate(now);
  if (!evaluationNow) return false;
  const nowMs = evaluationNow.getTime();
  if (nowMs >= evidenceValidUntilMs || nowMs >= proofValidUntilMs) return false;
  if (verifiedAtMs > nowMs) return false;
  return true;
}

module.exports = {
  NON_OVERLAP_EVIDENCE_SCHEMA_VERSION,
  NON_OVERLAP_EVIDENCE_VERIFIER_VERSION,
  EVIDENCE_SOURCE_KINDS,
  EVIDENCE_SOURCE_SYSTEMS,
  EVIDENCE_DIR_NAME,
  trustedNowDate,
  normalizeEvidenceRecord,
  validateEvidenceRecord,
  EvidenceObjectStore,
  verifyEvidenceForProof,
  isEvidenceVerificationApplicable
};