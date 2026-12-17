'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {
  PROVENANCE_SCHEMA_VERSION,
  PROVENANCE_CLASSES,
  ENDPOINT_KINDS,
  BILLING_ENTITIES,
  accountAliasFor,
  classifySessionProvenance,
  describeProviderProfile,
  resolveEndpointEvidence,
  componentForProvenanceClass,
  canonicalStringify,
} = require('./provenance');
const {
  appendJsonlLines,
  canonicalJson,
  readJsonlFile,
  sha256Hex,
  withExclusiveLockSync,
} = require('./append-only-store');

const RESERVED_METADATA_FIELDS = new Set([
  'base_url',
  'api_key',
  'experimental_bearer_token',
  ['author', 'ization'].join(''),
  'headers',
  'env',
  'env_http_headers',
  'http_headers',
  'query',
  'query_params',
  'raw_payload',
]);

function toIsoMs(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function sanitizeEvidenceObject(value, depth = 0) {
  if (depth > 4) return null;
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((item) => sanitizeEvidenceObject(item, depth + 1));
  const result = {};
  for (const [key, item] of Object.entries(value)) {
    if (RESERVED_METADATA_FIELDS.has(key.toLowerCase())) continue;
    result[key] = sanitizeEvidenceObject(item, depth + 1);
  }
  return result;
}

function sanitizeProviderProfileForPersistence(profile) {
  if (!profile || typeof profile !== 'object') return null;
  if (typeof profile.endpoint_kind === 'string') {
    return {
      endpoint_kind: profile.endpoint_kind,
      endpoint_host_alias: typeof profile.endpoint_host_alias === 'string' ? profile.endpoint_host_alias : null,
      endpoint_reason: typeof profile.endpoint_reason === 'string' ? profile.endpoint_reason : null,
      requires_openai_auth: profile.requires_openai_auth === true ? true : (profile.requires_openai_auth === false ? false : null),
      has_base_url: profile.has_base_url === true,
    };
  }
  return describeProviderProfile(profile);
}

function buildProviderProfileEvidence({ profile, capturedAt, source } = {}) {
  if (!profile || typeof profile !== 'object') {
    return {
      captured_at: typeof capturedAt === 'string' ? capturedAt : null,
      source: typeof source === 'string' ? source : 'provider_profile',
      available: false,
      fingerprint: null,
      requires_openai_auth: null,
      has_base_url: false,
      endpoint: { kind: ENDPOINT_KINDS.UNKNOWN, host: null, host_alias: null, reason: 'profile_missing' },
    };
  }
  const descriptor = sanitizeProviderProfileForPersistence(profile);
  if (!descriptor) {
    return {
      captured_at: typeof capturedAt === 'string' ? capturedAt : null,
      source: typeof source === 'string' ? source : 'provider_profile',
      available: false,
      fingerprint: null,
      requires_openai_auth: null,
      has_base_url: false,
      endpoint: { kind: ENDPOINT_KINDS.UNKNOWN, host: null, host_alias: null, reason: 'profile_unparseable' },
    };
  }
  const endpoint = resolveEndpointEvidence({ modelProvider: 'slot', configSnapshot: { providers: { slot: descriptor } } });
  return {
    captured_at: typeof capturedAt === 'string' ? capturedAt : null,
    source: typeof source === 'string' ? source : 'provider_profile',
    available: true,
    fingerprint: sha256Hex(canonicalJson(descriptor)).slice(0, 16),
    requires_openai_auth: descriptor.requires_openai_auth,
    has_base_url: descriptor.has_base_url,
    // Only the sanitized routing descriptor is retained. The raw base_url is
    // deliberately discarded so credentials/query/path data cannot leak into
    // records, cursors, diagnostics or logs.
    profile: descriptor,
    endpoint: { kind: endpoint.kind, host: null, host_alias: endpoint.host_alias || null, reason: endpoint.reason },
  };
}

function resolveProviderProfileAt({ snapshots, timestampIso, homeAlias = null } = {}) {
  const ts = toIsoMs(timestampIso);
  if (ts === null || !Array.isArray(snapshots)) return null;
  const scope = typeof homeAlias === 'string' && homeAlias.trim() ? homeAlias.trim() : null;
  let candidates = snapshots;
  if (scope) {
    const scoped = snapshots.filter((snapshot) => snapshot && snapshot.home_alias === scope);
    candidates = scoped.length > 0
      ? scoped
      : snapshots.filter((snapshot) => snapshot && !snapshot.home_alias);
  }
  let selected = null;
  let selectedPrimary = null;
  for (const snapshot of candidates) {
    if (!snapshot || typeof snapshot !== 'object') continue;
    const capturedMs = toIsoMs(snapshot.captured_at);
    if (capturedMs === null || capturedMs > ts) continue;
    if (snapshot.source === 'config_backup_mtime') {
      if (!selected || capturedMs >= toIsoMs(selected.captured_at)) selected = snapshot;
    } else if (!selectedPrimary || capturedMs >= toIsoMs(selectedPrimary.captured_at)) {
      selectedPrimary = snapshot;
    }
  }
  return selectedPrimary || selected;
}

function buildSessionProvenanceRecord({
  session,
  providerProfileEvidence,
  officialAccountAlias,
  recordedAt,
  provenanceId,
} = {}) {
  if (!session || typeof session !== 'object') throw new Error('session_required');
  const sessionId = typeof session.session_id === 'string' && session.session_id.trim()
    ? session.session_id.trim()
    : null;
  if (!sessionId) throw new Error('session_id_required');
  const sessionTs = toIsoMs(session.timestamp);
  let evidence = providerProfileEvidence && typeof providerProfileEvidence === 'object'
    ? providerProfileEvidence
    : null;

  let evidenceSanitized = {
    captured_at: evidence && typeof evidence.captured_at === 'string' ? evidence.captured_at : null,
    source: evidence && typeof evidence.source === 'string' ? evidence.source : null,
    fingerprint: evidence && typeof evidence.fingerprint === 'string' ? evidence.fingerprint : null,
    requires_openai_auth: evidence && (evidence.requires_openai_auth === true || evidence.requires_openai_auth === false)
      ? evidence.requires_openai_auth
      : null,
    has_base_url: Boolean(evidence && evidence.has_base_url === true),
  };

  let endpoint = { kind: ENDPOINT_KINDS.UNKNOWN, host: null, host_alias: null, reason: 'provider_profile_missing' };
  let usableEvidence = false;

  if (evidence) {
    const capturedMs = toIsoMs(evidence.captured_at);
    if (sessionTs === null || capturedMs === null) {
      // No trustworthy ordering evidence: discard profile evidence rather than
      // letting a later/unknown snapshot classify a historical session.
      evidenceSanitized = {
        captured_at: evidenceSanitized.captured_at,
        source: evidenceSanitized.source,
        fingerprint: null,
        requires_openai_auth: null,
        has_base_url: false,
      };
    } else if (capturedMs > sessionTs) {
      throw new Error('provider_profile_evidence_postdates_session');
    } else if (evidence.available === false) {
      evidenceSanitized.fingerprint = null;
    } else {
      let suppliedProfile = evidence.profile && typeof evidence.profile === 'object' ? evidence.profile : null;
      let descriptor = null;
      if (suppliedProfile) descriptor = sanitizeProviderProfileForPersistence(suppliedProfile);
      if (descriptor) {
        const resolved = resolveEndpointEvidence({ modelProvider: 'slot', configSnapshot: { providers: { slot: descriptor } } });
        if (evidence.endpoint && typeof evidence.endpoint === 'object' && Object.values(ENDPOINT_KINDS).includes(evidence.endpoint.kind)) {
          endpoint = {
            kind: evidence.endpoint.kind,
            host: null,
            host_alias: evidence.endpoint.host_alias || resolved.host_alias || null,
            reason: evidence.endpoint.reason || resolved.reason,
          };
        } else {
          endpoint = { kind: resolved.kind, host: null, host_alias: resolved.host_alias || null, reason: resolved.reason };
        }
        usableEvidence = true;
        if (!evidenceSanitized.fingerprint) {
          evidenceSanitized.fingerprint = sha256Hex(canonicalJson(descriptor)).slice(0, 16);
        }
      } else if (evidence.endpoint && typeof evidence.endpoint === 'object' && Object.values(ENDPOINT_KINDS).includes(evidence.endpoint.kind)) {
        endpoint = {
          kind: evidence.endpoint.kind,
          host: null,
          host_alias: evidence.endpoint.host_alias || null,
          reason: evidence.endpoint.reason || 'supplied_endpoint_descriptor',
        };
        usableEvidence = evidence.endpoint.kind !== ENDPOINT_KINDS.UNKNOWN;
      }
      if (!usableEvidence) evidenceSanitized.fingerprint = null;
    }
  }

  const endpointForClassification = {
    kind: endpoint.kind,
    host: null,
    host_alias: endpoint.host_alias || null,
    reason: endpoint.reason,
  };
  const classification = classifySessionProvenance({
    session: {
      model_provider: session.model_provider || null,
      creator_account_id: session.creator_account_id || null,
    },
    endpointEvidence: endpointForClassification,
    officialAccountAlias,
  });

  let billingEntity = classification.billing_entity;
  if (classification.provenance_class === PROVENANCE_CLASSES.THIRD_PARTY) billingEntity = BILLING_ENTITIES.THIRD_PARTY_PROVIDER;
  else if (classification.provenance_class === PROVENANCE_CLASSES.LOCAL_PROXY) billingEntity = BILLING_ENTITIES.LOCAL_PROXY_UNVERIFIED;
  else if (classification.provenance_class === PROVENANCE_CLASSES.OTHER_ACCOUNT) billingEntity = BILLING_ENTITIES.OTHER_CHATGPT_ACCOUNT;
  else if (classification.provenance_class === PROVENANCE_CLASSES.FIRST_PARTY_BOUND || classification.provenance_class === PROVENANCE_CLASSES.FIRST_PARTY_UNBOUND) {
    billingEntity = BILLING_ENTITIES.OPENAI_OFFICIAL_ACCOUNT;
  } else billingEntity = BILLING_ENTITIES.UNKNOWN;

  const record = {
    schema_version: PROVENANCE_SCHEMA_VERSION,
    session_id: sessionId,
    session_created_at: typeof session.timestamp === 'string' ? session.timestamp : null,
    recorded_at: typeof recordedAt === 'string' ? recordedAt : new Date().toISOString(),
    provenance_class: classification.provenance_class,
    account_binding: classification.account_binding,
    account_alias: classification.account_alias || null,
    matched_official_alias: classification.account_binding === 'matched' && typeof officialAccountAlias === 'string'
      ? officialAccountAlias
      : null,
    endpoint_kind: endpoint.kind,
    endpoint_host_alias: endpoint.host_alias || null,
    model_provider: typeof session.model_provider === 'string' ? session.model_provider : null,
    billing_entity: billingEntity,
    model_identity: null,
    workspace_identity: 'unbound',
    component: componentForProvenanceClass(classification.provenance_class),
    provider_profile_evidence: evidenceSanitized,
    evidence: [
      `endpoint:${endpoint.kind}:${endpoint.reason}`,
      `account:${classification.account_binding}:${classification.account_reason}`,
      ...(Array.isArray(session.evidence) ? session.evidence.map((item) => String(item)).slice(0, 8) : []),
    ],
  };
  if (typeof provenanceId === 'string' && provenanceId.trim()) {
    record.provenance_id = provenanceId.trim();
  }
  return sanitizeEvidenceObject(record);
}

function provenanceRecordKey(record) {
  if (!record || typeof record !== 'object') return null;
  if (typeof record.provenance_id === 'string' && record.provenance_id.trim()) return record.provenance_id.trim();
  if (typeof record.session_id === 'string' && record.session_id.trim()) return record.session_id.trim();
  return null;
}

function canonicalRecordForComparison(record) {
  const comparable = { ...record };
  // recorded_at only says when the row was appended; retries/duplicates with a
  // different timestamp still describe the same immutable evidence.
  delete comparable.recorded_at;
  return canonicalJson(comparable);
}

class SessionProvenanceStore {
  constructor({ dataDir, lockTimeoutMs, staleLockMs } = {}) {
    if (typeof dataDir !== 'string' || !dataDir) throw new Error('dataDir_required');
    this.dataDir = dataDir;
    this.filePath = path.join(dataDir, 'session-provenance.jsonl');
    this.lockPath = `${this.filePath}.lock`;
    this.lockTimeoutMs = lockTimeoutMs;
    this.staleLockMs = staleLockMs;
  }

  readAll() {
    const map = new Map();
    for (const record of readJsonlFile(this.filePath)) {
      const key = provenanceRecordKey(record);
      if (!key || map.has(key)) continue; // first write wins
      map.set(key, record);
    }
    return map;
  }

  get(sessionId) {
    if (typeof sessionId !== 'string' || !sessionId) return null;
    const all = this.readAll();
    if (all.has(sessionId)) return all.get(sessionId);
    for (const record of all.values()) {
      if (record.session_id === sessionId) return record;
    }
    return null;
  }

  getByProvenanceId(provenanceId) {
    if (typeof provenanceId !== 'string' || !provenanceId) return null;
    const all = this.readAll();
    return all.get(provenanceId) || null;
  }

  appendIfAbsent(record) {
    const result = this.appendManyIfAbsent([record]);
    const detail = result.results[0] || { stored: false, conflict: false, reason: 'invalid_record' };
    return detail;
  }

  appendManyIfAbsent(records) {
    const list = Array.isArray(records) ? records : [];
    const lockOptions = { timeoutMs: this.lockTimeoutMs, staleMs: this.staleLockMs };
    return withExclusiveLockSync(this.lockPath, () => {
      const existingMap = new Map();
      for (const record of readJsonlFile(this.filePath)) {
        const key = provenanceRecordKey(record);
        if (key && !existingMap.has(key)) existingMap.set(key, record);
      }
      const toAppend = [];
      const results = [];
      for (const rawRecord of list) {
        const key = provenanceRecordKey(rawRecord);
        if (!key) {
          results.push({ key: null, stored: false, conflict: false, reason: 'invalid_record' });
          continue;
        }
        const record = sanitizeEvidenceObject(rawRecord);
        if (existingMap.has(key)) {
          const existing = existingMap.get(key);
          const same = canonicalRecordForComparison(existing) === canonicalRecordForComparison(record);
          results.push({
            key,
            stored: false,
            conflict: !same,
            reason: same ? 'duplicate_ignored' : 'immutable_existing_record_conflict',
          });
          continue;
        }
        existingMap.set(key, record);
        toAppend.push(record);
        results.push({ key, stored: true, conflict: false, reason: 'appended' });
      }
      if (toAppend.length > 0) appendJsonlLines(this.filePath, toAppend);
      return {
        stored: results.filter((item) => item.stored).length,
        duplicates: results.filter((item) => item.reason === 'duplicate_ignored').length,
        conflicts: results.filter((item) => item.conflict).length,
        results,
      };
    }, lockOptions);
  }
}

module.exports = {
  SessionProvenanceStore,
  buildProviderProfileEvidence,
  buildSessionProvenanceRecord,
  resolveProviderProfileAt,
  sanitizeProviderProfileForPersistence,
  provenanceRecordKey,
  canonicalRecordForComparison,
  accountAliasFor,
};