'use strict';

const path = require('node:path');
const {
  PROVENANCE_CLASSES,
  ENDPOINT_KINDS,
  ACCOUNT_BINDINGS,
  BILLING_ENTITIES,
  componentForProvenanceClass,
} = require('./provenance');
const { COMPONENT_PROOF_TYPE } = require('./non-overlap-proof');
const {
  appendJsonlLines,
  canonicalJson,
  readJsonlFile,
  readTextFileNoFollow,
  sha256Hex,
  withExclusiveLockSync,
} = require('./append-only-store');

const SNAPSHOT_SCHEMA_VERSION = 'official-account-provider-profile-snapshot/v1';
const USAGE_SCHEMA_VERSION = 'official-account-provenance-usage/v1';
const VALID_ENDPOINT_KINDS = new Set(Object.values(ENDPOINT_KINDS));

function toIsoMs(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function normalizeSnapshot(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const capturedAt = typeof raw.captured_at === 'string' ? raw.captured_at : null;
  if (!capturedAt || toIsoMs(capturedAt) === null) return null;
  const providers = {};
  if (raw.providers && typeof raw.providers === 'object') {
    for (const [slot, profile] of Object.entries(raw.providers)) {
      if (!profile || typeof profile !== 'object') continue;
      if (!VALID_ENDPOINT_KINDS.has(profile.endpoint_kind)) continue;
      providers[slot] = {
        endpoint_kind: profile.endpoint_kind,
        endpoint_host_alias: typeof profile.endpoint_host_alias === 'string' ? profile.endpoint_host_alias : null,
        endpoint_reason: typeof profile.endpoint_reason === 'string' ? profile.endpoint_reason : 'profile_snapshot',
        requires_openai_auth: profile.requires_openai_auth === true ? true : (profile.requires_openai_auth === false ? false : null),
        has_base_url: profile.has_base_url === true,
      };
    }
  }
  if (Object.keys(providers).length === 0) return null;
  const fingerprint = typeof raw.fingerprint === 'string'
    ? raw.fingerprint
    : sha256Hex(canonicalJson(providers)).slice(0, 16);
  const homeAlias = typeof raw.home_alias === 'string' && raw.home_alias.trim()
    ? raw.home_alias.trim()
    : null;
  return {
    schema_version: SNAPSHOT_SCHEMA_VERSION,
    captured_at: capturedAt,
    source: typeof raw.source === 'string' ? raw.source : 'config_snapshot',
    fingerprint,
    home_alias: homeAlias,
    providers,
  };
}

class ProviderProfileSnapshotStore {
  constructor({ dataDir, lockTimeoutMs, staleLockMs } = {}) {
    if (typeof dataDir !== 'string' || !dataDir) throw new Error('dataDir_required');
    this.dataDir = dataDir;
    this.filePath = path.join(dataDir, 'provider-profile-snapshots.jsonl');
    this.lockPath = `${this.filePath}.lock`;
    this.lockTimeoutMs = lockTimeoutMs;
    this.staleLockMs = staleLockMs;
  }

  readAll() {
    const map = new Map();
    for (const raw of readJsonlFile(this.filePath)) {
      const snapshot = normalizeSnapshot(raw);
      if (!snapshot) continue;
      const key = snapshotKey(snapshot);
      if (!map.has(key)) map.set(key, snapshot);
    }
    return [...map.values()].sort((a, b) => toIsoMs(a.captured_at) - toIsoMs(b.captured_at));
  }

  appendSnapshots(snapshots) {
    const list = Array.isArray(snapshots) ? snapshots.map(normalizeSnapshot).filter(Boolean) : [];
    if (list.length === 0) return { stored: 0, duplicates: 0, snapshots: this.readAll() };
    return withExclusiveLockSync(this.lockPath, () => {
      const existing = new Map();
      for (const raw of readJsonlFile(this.filePath)) {
        const snapshot = normalizeSnapshot(raw);
        if (!snapshot) continue;
        const key = snapshotKey(snapshot);
        if (!existing.has(key)) existing.set(key, snapshot);
      }
      const toAppend = [];
      for (const snapshot of list) {
        const key = snapshotKey(snapshot);
        if (existing.has(key)) continue;
        existing.set(key, snapshot);
        toAppend.push(snapshot);
      }
      if (toAppend.length > 0) appendJsonlLines(this.filePath, toAppend);
      return {
        stored: toAppend.length,
        duplicates: list.length - toAppend.length,
        snapshots: [...existing.values()].sort((a, b) => toIsoMs(a.captured_at) - toIsoMs(b.captured_at)),
      };
    }, { timeoutMs: this.lockTimeoutMs, staleMs: this.staleLockMs });
  }
}

function snapshotKey(snapshot) {
  // Home-scoped snapshots from different Codex homes (custom scanRoots) must
  // never collapse into one row even when captured_at/fingerprint coincide.
  return `${snapshot.home_alias || ''}|${snapshot.captured_at}|${snapshot.fingerprint}`;
}

function scopeSnapshotsByHome(snapshots, homeAlias) {
  const list = Array.isArray(snapshots) ? snapshots : [];
  const scope = typeof homeAlias === 'string' && homeAlias.trim() ? homeAlias.trim() : null;
  if (!scope) return list;
  const scoped = list.filter((snapshot) => snapshot && snapshot.home_alias === scope);
  if (scoped.length > 0) return scoped;
  // Legacy snapshots written before home scoping existed carry no home_alias.
  // Use them only when this home has no scoped snapshot at all; never mix in
  // another home's scoped profile for a session from this home.
  return list.filter((snapshot) => snapshot && !snapshot.home_alias);
}

function resolveSnapshotEvidenceAt({ snapshots, modelProvider, timestampIso, homeAlias = null } = {}) {
  const ts = toIsoMs(timestampIso);
  if (ts === null || !Array.isArray(snapshots)) {
    return { captured_at: null, source: null, available: false, fingerprint: null, requires_openai_auth: null, has_base_url: false, endpoint: { kind: ENDPOINT_KINDS.UNKNOWN, host: null, host_alias: null, reason: 'no_session_timestamp' } };
  }
  let selected = null;
  let selectedPrimary = null;
  for (const snapshot of scopeSnapshotsByHome(snapshots, homeAlias)) {
    const snapshotTs = toIsoMs(snapshot && snapshot.captured_at);
    if (snapshotTs === null || snapshotTs > ts) continue;
    // Primary config.toml evidence always outranks backup/copy snapshots:
    // a backup's mtime is often later than the new config even though its
    // contents are older, and must never override the live config.
    if (snapshot.source === 'config_backup_mtime') {
      if (!selected || snapshotTs >= toIsoMs(selected.captured_at)) selected = snapshot;
    } else if (!selectedPrimary || snapshotTs >= toIsoMs(selectedPrimary.captured_at)) {
      selectedPrimary = snapshot;
    }
  }
  if (selectedPrimary) selected = selectedPrimary;
  if (!selected) {
    return { captured_at: null, source: null, available: false, fingerprint: null, requires_openai_auth: null, has_base_url: false, endpoint: { kind: ENDPOINT_KINDS.UNKNOWN, host: null, host_alias: null, reason: 'no_profile_snapshot_at_or_before_session' } };
  }
  const slot = typeof modelProvider === 'string' ? modelProvider : null;
  const profile = slot && selected.providers ? selected.providers[slot] : null;
  if (!profile) {
    return {
      captured_at: selected.captured_at,
      source: selected.source,
      available: false,
      fingerprint: null,
      requires_openai_auth: null,
      has_base_url: false,
      endpoint: { kind: ENDPOINT_KINDS.UNKNOWN, host: null, host_alias: null, reason: 'provider_slot_absent_in_snapshot' },
    };
  }
  return {
    captured_at: selected.captured_at,
    source: selected.source,
    available: true,
    fingerprint: selected.fingerprint,
    requires_openai_auth: profile.requires_openai_auth,
    has_base_url: profile.has_base_url,
    endpoint: {
      kind: profile.endpoint_kind,
      host: null,
      host_alias: profile.endpoint_host_alias || null,
      reason: profile.endpoint_reason || 'profile_snapshot',
    },
  };
}

function normalizeUsageEvent(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const eventKey = typeof raw.event_key === 'string' && raw.event_key.trim() ? raw.event_key.trim() : null;
  const provenanceId = typeof raw.provenance_id === 'string' && raw.provenance_id.trim() ? raw.provenance_id.trim() : null;
  if (!eventKey || !provenanceId) return null;
  const totalRaw = raw.total_tokens;
  let totalTokens;
  if (typeof totalRaw === 'string' && /^\d+$/.test(totalRaw)) totalTokens = totalRaw;
  else if (Number.isSafeInteger(totalRaw) && totalRaw >= 0) totalTokens = String(totalRaw);
  else return null;
  const timestamp = typeof raw.timestamp === 'string' ? raw.timestamp : null;
  const dateUtc = typeof raw.date_utc === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw.date_utc)
    ? raw.date_utc
    : (timestamp && /^\d{4}-\d{2}-\d{2}/.test(timestamp) ? timestamp.slice(0, 10) : null);
  if (!dateUtc) return null;
  return {
    schema_version: USAGE_SCHEMA_VERSION,
    event_key: eventKey,
    provenance_id: provenanceId,
    session_key: typeof raw.session_key === 'string' ? raw.session_key : null,
    date_utc: dateUtc,
    timestamp,
    model: typeof raw.model === 'string' ? raw.model : null,
    total_tokens: totalTokens,
    source: 'codex',
  };
}

class ProvenanceUsageStore {
  constructor({ dataDir, lockTimeoutMs, staleLockMs } = {}) {
    if (typeof dataDir !== 'string' || !dataDir) throw new Error('dataDir_required');
    this.dataDir = dataDir;
    this.filePath = path.join(dataDir, 'codex-provenance-usage.jsonl');
    this.lockPath = `${this.filePath}.lock`;
    this.lockTimeoutMs = lockTimeoutMs;
    this.staleLockMs = staleLockMs;
  }

  readAll() {
    const map = new Map();
    for (const raw of readJsonlFile(this.filePath)) {
      const event = normalizeUsageEvent(raw);
      // Append-only, last write wins: a repair pass correcting an event's
      // delta appends the corrected value under the same stable event_key.
      if (!event) continue;
      map.set(event.event_key, event);
    }
    return [...map.values()];
  }

  appendEvents(events) {
    const list = Array.isArray(events) ? events.map(normalizeUsageEvent).filter(Boolean) : [];
    if (list.length === 0) return { stored: 0, duplicates: 0, superseded: 0, conflicts: 0, results: [] };
    return withExclusiveLockSync(this.lockPath, () => {
      const existing = new Map();
      for (const raw of readJsonlFile(this.filePath)) {
        const event = normalizeUsageEvent(raw);
        if (!event) continue;
        existing.set(event.event_key, event);
      }
      const toAppend = [];
      const results = [];
      for (const event of list) {
        if (existing.has(event.event_key)) {
          const same = canonicalJson(existing.get(event.event_key)) === canonicalJson(event);
          if (same) {
            results.push({ event_key: event.event_key, stored: false, conflict: false, reason: 'duplicate_ignored' });
            continue;
          }
          // Same stable event identity with a corrected value: supersede by
          // appending a newer version; old rows remain in the append-only log
          // but readAll/aggregation use the latest version only.
          existing.set(event.event_key, event);
          toAppend.push(event);
          results.push({ event_key: event.event_key, stored: true, conflict: false, reason: 'superseded' });
          continue;
        }
        existing.set(event.event_key, event);
        toAppend.push(event);
        results.push({ event_key: event.event_key, stored: true, conflict: false, reason: 'appended' });
      }
      if (toAppend.length > 0) appendJsonlLines(this.filePath, toAppend);
      return {
        stored: toAppend.length,
        duplicates: results.filter((item) => item.reason === 'duplicate_ignored').length,
        superseded: results.filter((item) => item.reason === 'superseded').length,
        conflicts: 0,
        results,
      };
    }, { timeoutMs: this.lockTimeoutMs, staleMs: this.staleLockMs });
  }
}

function effectiveProvenanceForRecord(record, officialAccountAlias) {
  if (!record || typeof record !== 'object') return null;
  const endpointKind = VALID_ENDPOINT_KINDS.has(record.endpoint_kind) ? record.endpoint_kind : ENDPOINT_KINDS.UNKNOWN;
  const alias = typeof officialAccountAlias === 'string' && officialAccountAlias.trim()
    ? officialAccountAlias.trim()
    : null;
  const recordAlias = typeof record.account_alias === 'string' && record.account_alias.trim() ? record.account_alias.trim() : null;
  let accountBinding;
  if (!recordAlias) accountBinding = ACCOUNT_BINDINGS.MISSING;
  else if (!alias) accountBinding = ACCOUNT_BINDINGS.NOT_CHECKABLE;
  else if (recordAlias === alias) accountBinding = ACCOUNT_BINDINGS.MATCHED;
  else accountBinding = ACCOUNT_BINDINGS.MISMATCHED;

  let provenanceClass = PROVENANCE_CLASSES.UNKNOWN;
  if (endpointKind === ENDPOINT_KINDS.THIRD_PARTY_HOST) provenanceClass = PROVENANCE_CLASSES.THIRD_PARTY;
  else if (endpointKind === ENDPOINT_KINDS.LOOPBACK_UNVERIFIED) provenanceClass = PROVENANCE_CLASSES.LOCAL_PROXY;
  else if (endpointKind === ENDPOINT_KINDS.OFFICIAL_DEFAULT || endpointKind === ENDPOINT_KINDS.OFFICIAL_OPENAI_HOST) {
    if (accountBinding === ACCOUNT_BINDINGS.MISMATCHED) provenanceClass = PROVENANCE_CLASSES.OTHER_ACCOUNT;
    else if (accountBinding === ACCOUNT_BINDINGS.MATCHED) provenanceClass = PROVENANCE_CLASSES.FIRST_PARTY_BOUND;
    else provenanceClass = PROVENANCE_CLASSES.FIRST_PARTY_UNBOUND;
  }
  let billingEntity = BILLING_ENTITIES.UNKNOWN;
  if (provenanceClass === PROVENANCE_CLASSES.THIRD_PARTY) billingEntity = BILLING_ENTITIES.THIRD_PARTY_PROVIDER;
  else if (provenanceClass === PROVENANCE_CLASSES.LOCAL_PROXY) billingEntity = BILLING_ENTITIES.LOCAL_PROXY_UNVERIFIED;
  else if (provenanceClass === PROVENANCE_CLASSES.OTHER_ACCOUNT) billingEntity = BILLING_ENTITIES.OTHER_CHATGPT_ACCOUNT;
  else if (provenanceClass === PROVENANCE_CLASSES.FIRST_PARTY_BOUND || provenanceClass === PROVENANCE_CLASSES.FIRST_PARTY_UNBOUND) {
    billingEntity = BILLING_ENTITIES.OPENAI_OFFICIAL_ACCOUNT;
  }
  return {
    provenance_class: provenanceClass,
    account_binding: accountBinding,
    billing_entity: billingEntity,
    account_alias: recordAlias,
    component: componentForProvenanceClass(provenanceClass),
  };
}

/**
 * Join immutable usage events with immutable session provenance records.
 * Attribution is derived only from the persisted provenance record, never from
 * queue rows or from fields carried on a usage event itself.
 */
function aggregateTrustedProvenanceUsage({
  provenanceStore,
  usageStore,
  officialAccountAlias,
  proofsByProvenanceId = null,
} = {}) {
  const usageEvents = usageStore && typeof usageStore.readAll === 'function' ? usageStore.readAll() : [];
  const provenanceMap = provenanceStore && typeof provenanceStore.readAll === 'function' ? provenanceStore.readAll() : new Map();
  const byDateComponent = new Map();
  let joinedEvents = 0;
  let missingProvenance = 0;
  let invalidTokens = 0;
  let provenEvents = 0;
  for (const event of usageEvents) {
    const record = provenanceMap.get(event.provenance_id) || null;
    if (!record) {
      missingProvenance += 1;
      continue;
    }
    const effective = effectiveProvenanceForRecord(record, officialAccountAlias);
    if (!effective) {
      missingProvenance += 1;
      continue;
    }
    let tokens;
    try { tokens = BigInt(event.total_tokens); } catch (_) { invalidTokens += 1; continue; }
    if (tokens < 0n) { invalidTokens += 1; continue; }
    joinedEvents += 1;
    // W08: a resolved proof only attaches when its proof type matches the
    // effective component derived from the immutable provenance record.
    let proof = proofsByProvenanceId && typeof proofsByProvenanceId.get === 'function'
      ? proofsByProvenanceId.get(event.provenance_id) || null
      : null;
    if (proof && COMPONENT_PROOF_TYPE[effective.component] !== proof.proof_type) proof = null;
    if (proof) provenEvents += 1;
    const proofKey = proof ? proof.proof_id : '';
    const key = `${event.date_utc}|${effective.component}|${proofKey}`;
    if (!byDateComponent.has(key)) byDateComponent.set(key, { tokens: 0n, proof });
    byDateComponent.get(key).tokens += tokens;
  }
  const rows = [...byDateComponent.entries()]
    .map(([key, entry]) => {
      const [date, component] = key.split('|');
      const row = { date, component, tokens: entry.tokens.toString() };
      if (entry.proof) row.non_overlap_proof = entry.proof;
      return row;
    })
    .sort((a, b) => a.date.localeCompare(b.date)
      || a.component.localeCompare(b.component)
      || String(a.non_overlap_proof && a.non_overlap_proof.proof_id || '').localeCompare(String(b.non_overlap_proof && b.non_overlap_proof.proof_id || '')));
  return {
    rows,
    stats: {
      usage_events: usageEvents.length,
      joined_events: joinedEvents,
      missing_provenance: missingProvenance,
      invalid_tokens: invalidTokens,
      proven_events: provenEvents,
    },
  };
}

function provenanceStoreFileSignature(dataDir) {
  if (typeof dataDir !== 'string' || !dataDir) return '';
  const parts = [];
  for (const name of ['session-provenance.jsonl', 'codex-provenance-usage.jsonl']) {
    const text = readTextFileNoFollow(path.join(dataDir, name));
    parts.push(`${name}:${text === null ? 'missing' : sha256Hex(text)}`);
  }
  return parts.join('|');
}

module.exports = {
  SNAPSHOT_SCHEMA_VERSION,
  USAGE_SCHEMA_VERSION,
  ProviderProfileSnapshotStore,
  ProvenanceUsageStore,
  normalizeSnapshot,
  normalizeUsageEvent,
  resolveSnapshotEvidenceAt,
  scopeSnapshotsByHome,
  effectiveProvenanceForRecord,
  aggregateTrustedProvenanceUsage,
  provenanceStoreFileSignature,
};