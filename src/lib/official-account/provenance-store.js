'use strict';

/**
 * TT-OAI-V2 W04: immutable per-session provenance store.
 *
 * Rules enforced here:
 *   - A provenance record is built ONLY from evidence captured for that
 *     session at (or before) the session's creation time: the session's own
 *     `session_meta` and the provider profile that was active then.
 *   - The current config.toml must NEVER be used to retroactively overwrite a
 *     historical session's provider/account/billing attribution. Callers must
 *     resolve the historical profile snapshot themselves and pass it in.
 *   - Records are append-only. The first record for a session_id wins; a later
 *     conflicting record is rejected and reported, never overwritten.
 *   - No credentials or raw endpoints with userinfo are stored.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { classifySessionProvenance, resolveEndpointEvidence, sanitizeProviderProfile } = require('./provenance');

const SESSION_PROVENANCE_SCHEMA_VERSION = 'official-account-session-provenance/v1';

// Billing entity is a separate concept from account identity and endpoint.
const BILLING_ENTITY_BY_PROVENANCE = Object.freeze({
  first_party_openai_bound: 'openai_official_account',
  first_party_openai_unbound: 'openai_official_account_or_unknown',
  third_party_provider: 'third_party_provider',
  localhost_proxy_unverified: 'unknown',
  other_chatgpt_account: 'other_chatgpt_account',
  unknown: 'unknown'
});

function sha256Hex(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

/**
 * Build the routing-only profile evidence that is stored with a session.
 * The caller passes the profile that was active when the session was created.
 */
function buildProviderProfileEvidence({ profile, capturedAt = null, source = 'config_snapshot' } = {}) {
  if (!profile || typeof profile !== 'object') {
    return { captured_at: capturedAt, source, available: false, profile: null, fingerprint: null };
  }
  const sanitized = sanitizeProviderProfile({ providers: { slot: profile } }).providers.slot;
  const canonical = JSON.stringify({
    name: sanitized.name,
    base_url: sanitized.base_url,
    requires_openai_auth: sanitized.requires_openai_auth,
    wire_api: sanitized.wire_api
  });
  return {
    captured_at: capturedAt,
    source,
    available: true,
    profile: sanitized,
    fingerprint: sha256Hex(canonical).slice(0, 16)
  };
}

/**
 * Pick the provider profile snapshot that was active at `timestampIso` from a
 * list of historical snapshots `{ captured_at, profile, source? }`.
 * Snapshots later than the session are never considered.
 */
function resolveProviderProfileAt({ snapshots, timestampIso } = {}) {
  if (!Array.isArray(snapshots) || typeof timestampIso !== 'string') return null;
  const target = Date.parse(timestampIso);
  if (!Number.isFinite(target)) return null;
  let best = null;
  for (const snap of snapshots) {
    if (!snap || typeof snap.captured_at !== 'string') continue;
    const t = Date.parse(snap.captured_at);
    if (!Number.isFinite(t) || t > target) continue;
    if (!best || t > Date.parse(best.captured_at)) best = snap;
  }
  return best || null;
}

/**
 * Build an immutable provenance record for one session.
 * `providerProfileEvidence` MUST come from the historical profile active at
 * session creation (or be null/available:false when unknown).
 */
function buildSessionProvenanceRecord({
  session,
  providerProfileEvidence = null,
  officialAccountAlias = null,
  recordedAt = new Date().toISOString()
} = {}) {
  const s = session && typeof session === 'object' ? session : {};
  const sessionId = typeof s.session_id === 'string' ? s.session_id : (typeof s.id === 'string' ? s.id : null);
  if (!sessionId) throw new Error('session_id is required');
  let evidence = providerProfileEvidence;
  const sessionTime = typeof s.timestamp === 'string' ? Date.parse(s.timestamp) : NaN;
  if (evidence && evidence.available && evidence.captured_at) {
    const capturedTime = Date.parse(evidence.captured_at);
    const bounded = Number.isFinite(sessionTime) && Number.isFinite(capturedTime);
    if (bounded && capturedTime > sessionTime) {
      throw new Error('provider_profile_evidence_postdates_session');
    }
    if (!Number.isFinite(sessionTime) || !Number.isFinite(capturedTime)) {
      // Cannot prove the profile was active when the session started.
      evidence = { captured_at: evidence.captured_at || null, source: evidence.source || null, available: false, profile: null, fingerprint: null };
    }
  }
  const profile = evidence && evidence.available && evidence.profile
    ? evidence.profile
    : null;
  const endpointEvidence = resolveEndpointEvidence({
    modelProvider: s.model_provider,
    configSnapshot: { providers: { [String(s.model_provider || 'slot')]: profile } }
  });
  const classification = classifySessionProvenance({
    session: s,
    endpointEvidence,
    officialAccountAlias
  });
  return {
    schema_version: SESSION_PROVENANCE_SCHEMA_VERSION,
    session_id: sessionId,
    session_created_at: typeof s.timestamp === 'string' ? s.timestamp : null,
    recorded_at: recordedAt,
    provenance_class: classification.provenance_class,
    account_binding: classification.account_binding,
    endpoint_kind: classification.endpoint_kind,
    // Persist only a short hash of the host; raw endpoint hosts stay out of the store.
    endpoint_host_alias: classification.endpoint_host ? sha256Hex(String(classification.endpoint_host)).slice(0, 12) : null,
    model_provider: classification.model_provider,
    // Distinct identities: who the account is (account_binding), where the
    // request actually went (endpoint_kind), who gets billed, which model ran,
    // and which official workspace it belongs to. The session_meta snapshot
    // has no model field and no official workspace identity; those stay null /
    // unbound instead of being guessed from provider config or scope keys.
    billing_entity: BILLING_ENTITY_BY_PROVENANCE[classification.provenance_class] || 'unknown',
    model_identity: null,
    model_identity_basis: 'session_meta_has_no_model_field',
    workspace_identity: 'unbound',
    workspace_identity_basis: 'workspace_scope_key_is_not_a_permanent_identity',
    provider_profile_evidence: evidence && evidence.available
      ? {
          captured_at: evidence.captured_at || null,
          source: evidence.source || null,
          fingerprint: evidence.fingerprint || null,
          requires_openai_auth: profile ? profile.requires_openai_auth : null,
          has_base_url: Boolean(profile && typeof profile.base_url === 'string' && profile.base_url.trim() !== '')
        }
      : {
          captured_at: evidence ? evidence.captured_at || null : null,
          source: evidence ? evidence.source || null : null,
          fingerprint: null,
          requires_openai_auth: null,
          has_base_url: null
        },
    evidence: classification.evidence
  };
}

class SessionProvenanceStore {
  constructor({ dataDir } = {}) {
    if (!dataDir || typeof dataDir !== 'string') throw new Error('dataDir is required');
    this.dataDir = path.resolve(dataDir);
    this.filePath = path.join(this.dataDir, 'session-provenance.jsonl');
  }

  _readAllRaw() {
    if (!fs.existsSync(this.filePath)) return [];
    const text = fs.readFileSync(this.filePath, 'utf8');
    const out = [];
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line);
        if (parsed && typeof parsed.session_id === 'string') out.push(parsed);
      } catch (_) {
        // Skip malformed lines without rewriting the file (append-only store).
      }
    }
    return out;
  }

  get(sessionId) {
    if (typeof sessionId !== 'string' || !sessionId) return null;
    const all = this._readAllRaw();
    for (let i = all.length - 1; i >= 0; i -= 1) {
      if (all[i].session_id === sessionId) return all[i];
    }
    return null;
  }

  readAll() {
    const map = new Map();
    for (const rec of this._readAllRaw()) {
      if (!map.has(rec.session_id)) map.set(rec.session_id, rec);
    }
    return map;
  }

  /**
   * Append a record only if the session has no record yet. Existing records
   * are immutable; a conflicting later record is reported and dropped.
   */
  appendIfAbsent(record) {
    if (!record || typeof record.session_id !== 'string' || !record.session_id) {
      throw new Error('record.session_id is required');
    }
    fs.mkdirSync(this.dataDir, { recursive: true });
    const existing = this.get(record.session_id);
    if (existing) {
      const same = existing.provenance_class === record.provenance_class
        && existing.account_binding === record.account_binding
        && existing.endpoint_kind === record.endpoint_kind;
      return {
        stored: false,
        conflict: !same,
        reason: same ? 'duplicate_ignored' : 'immutable_existing_record_conflict',
        record: existing
      };
    }
    fs.appendFileSync(this.filePath, `${JSON.stringify(record)}\n`, 'utf8');
    return { stored: true, conflict: false, reason: 'appended', record };
  }
}

module.exports = {
  SESSION_PROVENANCE_SCHEMA_VERSION,
  buildProviderProfileEvidence,
  resolveProviderProfileAt,
  buildSessionProvenanceRecord,
  SessionProvenanceStore
};