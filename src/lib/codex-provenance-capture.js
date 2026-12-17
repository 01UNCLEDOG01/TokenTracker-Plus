'use strict';

/**
 * W08: Codex collector-side provenance capture.
 *
 * This module is deliberately outside src/lib/official-account because it reads
 * routing-only fields from config.toml/config backups in the Codex home. It
 * never opens auth.json or credentials and never stores raw base_url values or
 * account identifiers:
 *   - provider profiles are reduced to an endpoint kind + hashed host alias;
 *   - account ids are reduced to the existing 12-char sha256 alias;
 *   - usage events reference an immutable provenance record id.
 */

const fs = require('node:fs');
const path = require('node:path');
const {
  describeProviderProfile,
  canonicalStringify,
} = require('./official-account/provenance');
const {
  SessionProvenanceStore,
  buildSessionProvenanceRecord,
} = require('./official-account/provenance-store');
const {
  ProviderProfileSnapshotStore,
  ProvenanceUsageStore,
  normalizeSnapshot,
  resolveSnapshotEvidenceAt,
} = require('./official-account/provenance-usage');
const {
  readTextFileNoFollow,
  sha256Hex,
  canonicalJson,
  withExclusiveLockSync,
} = require('./official-account/append-only-store');
const { writeJsonAtomicSync } = require('./atomic-json');

const ROUTING_KEYS = new Set([
  'name',
  'base_url',
  'requires_openai_auth',
  'wire_api',
]);

function stripTomlComment(line) {
  let inBasic = false;
  let inLiteral = false;
  let escaped = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (escaped) { escaped = false; continue; }
    if (inBasic && ch === '\\') { escaped = true; continue; }
    if (!inLiteral && ch === '"' && !inBasic) { inBasic = true; continue; }
    if (inBasic && ch === '"') { inBasic = false; continue; }
    if (!inBasic && ch === "'" && !inLiteral) { inLiteral = true; continue; }
    if (inLiteral && ch === "'") { inLiteral = false; continue; }
    if (ch === '#' && !inBasic && !inLiteral) return line.slice(0, i);
  }
  return line;
}

function parseTomlScalar(raw) {
  const text = raw.trim();
  if (text === 'true') return true;
  if (text === 'false') return false;
  if (text.startsWith('"') && text.endsWith('"') && text.length >= 2) {
    try { return JSON.parse(text); } catch (_) { return text.slice(1, -1); }
  }
  if (text.startsWith("'") && text.endsWith("'") && text.length >= 2) return text.slice(1, -1);
  return null;
}

function unquoteKey(key) {
  const trimmed = key.trim();
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

/**
 * Minimal TOML reader for routing fields only. Any credential/header/env table
 * or key is intentionally ignored and never returned.
 */
function parseConfigTomlRouting(text) {
  const result = { model_provider: null, auth_method: null, providers: {} };
  if (typeof text !== 'string' || !text) return result;
  let section = null;
  let topLevel = true;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = stripTomlComment(rawLine).trim();
    if (!line) continue;
    const sectionMatch = /^\[\s*([^\]]+?)\s*\]$/.exec(line);
    if (sectionMatch) {
      topLevel = false;
      const name = sectionMatch[1].trim();
      const providerMatch = /^model_providers\.(.+)$/.exec(name);
      if (providerMatch && !providerMatch[1].includes('.')) {
        const slot = unquoteKey(providerMatch[1]);
        if (!result.providers[slot]) result.providers[slot] = {};
        section = { type: 'provider', slot };
      } else {
        // Sub-tables such as profiles.*, model_providers.x.http_headers / env
        // are ignored. Keys inside them must never be treated as top-level.
        section = null;
      }
      continue;
    }
    if (line.startsWith('[[')) { topLevel = false; section = null; continue; }
    const kvMatch = /^([A-Za-z0-9_.-]+)\s*=\s*(.+)$/.exec(line);
    if (!kvMatch) continue;
    const key = unquoteKey(kvMatch[1]);
    if (topLevel) {
      if (key === 'model_provider') {
        const value = parseTomlScalar(kvMatch[2]);
        if (typeof value === 'string' && value.trim()) result.model_provider = value.trim();
      } else if (key === 'preferred_auth_method' || key === 'forced_login_method' || key === 'auth_mode') {
        // Only an explicit ChatGPT/API-key mode is evidence about billing;
        // never infer it from current auth files or credentials.
        const value = parseTomlScalar(kvMatch[2]);
        if (typeof value === 'string') {
          const normalized = value.trim().toLowerCase().replace(/[- ]/g, '_');
          if (normalized === 'chatgpt' || normalized === 'chat_gpt' || normalized === 'chatgpt_auth' || normalized === 'oauth') {
            result.auth_method = 'chatgpt';
          } else if (normalized === 'apikey' || normalized === 'api_key') {
            result.auth_method = 'api_key';
          }
        }
      }
      continue;
    }
    if (!section || section.type !== 'provider') continue;
    if (!ROUTING_KEYS.has(key)) continue;
    const value = parseTomlScalar(kvMatch[2]);
    if (value === null) continue;
    if (key === 'requires_openai_auth') {
      if (typeof value === 'boolean') result.providers[section.slot][key] = value;
    } else if (typeof value === 'string') {
      result.providers[section.slot][key] = value;
    }
  }
  return result;
}

function buildSnapshotFromConfigText({ text, capturedAt, source }) {
  const routing = parseConfigTomlRouting(text);
  // Codex's built-in `openai` provider is the official endpoint, but its
  // billing subject depends on the auth mode (ChatGPT plan vs OpenAI API key).
  // Only synthesize it when the config explicitly states the auth mode, or an
  // explicit [model_providers.openai] table exists. A bare
  // `model_provider = "openai"` without auth evidence stays unknown.
  if (routing.model_provider === 'openai' && !routing.providers.openai) {
    if (routing.auth_method === 'chatgpt') {
      routing.providers.openai = { name: 'OpenAI', requires_openai_auth: true };
    } else if (routing.auth_method === 'api_key') {
      routing.providers.openai = { name: 'OpenAI', requires_openai_auth: false };
    }
  }
  const providers = {};
  for (const [slot, rawProfile] of Object.entries(routing.providers)) {
    const descriptor = describeProviderProfile(rawProfile);
    if (!descriptor) continue;
    providers[slot] = {
      endpoint_kind: descriptor.endpoint_kind,
      endpoint_host_alias: descriptor.endpoint_host_alias,
      endpoint_reason: descriptor.endpoint_reason,
      requires_openai_auth: descriptor.requires_openai_auth,
      has_base_url: descriptor.has_base_url,
    };
  }
  if (Object.keys(providers).length === 0) return null;
  const snapshot = normalizeSnapshot({
    captured_at: capturedAt,
    source: source || 'config_file_mtime',
    fingerprint: sha256Hex(canonicalJson(providers)).slice(0, 16),
    providers,
  });
  return snapshot;
}

function normalizeHomePath(home) {
  const resolved = path.resolve(home);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function homeAliasFor(home) {
  return sha256Hex(`codex-home\0${process.platform}\0${normalizeHomePath(home)}`).slice(0, 12);
}

function collectCodexHomes({ codexHome, codexHomes } = {}) {
  const homes = [];
  const seen = new Set();
  for (const candidate of [codexHome, ...(Array.isArray(codexHomes) ? codexHomes : [])]) {
    if (typeof candidate !== 'string' || !candidate.trim()) continue;
    const key = normalizeHomePath(candidate);
    if (seen.has(key)) continue;
    seen.add(key);
    homes.push({ home: path.resolve(candidate), key, alias: homeAliasFor(candidate) });
  }
  return homes;
}

function resolveHomeAliasForPath(filePath, homeRoots) {
  if (typeof filePath !== 'string' || !filePath.trim()) return null;
  const normalizedFile = normalizeHomePath(filePath);
  let best = null;
  for (const root of homeRoots) {
    const prefix = root.key.endsWith(path.sep) ? root.key : `${root.key}${path.sep}`;
    if (normalizedFile === root.key || normalizedFile.startsWith(prefix)) {
      if (!best || root.key.length > best.key.length) best = root;
    }
  }
  return best ? best.alias : null;
}

function discoverCodexProfileSnapshots({ codexHome, codexHomes } = {}) {
  const homes = collectCodexHomes({ codexHome, codexHomes });
  const snapshots = [];
  for (const { home, alias } of homes) {
    let entries;
    try { entries = fs.readdirSync(home, { withFileTypes: true }); } catch (_) { continue; }
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const name = entry.name;
      if (!/^config\.toml(?:\.|$)/.test(name)) continue;
      if (name.endsWith('.lock')) continue;
      const filePath = path.join(home, name);
      let stat;
      let text;
      try {
        stat = fs.statSync(filePath);
        if (!stat.isFile()) continue;
        text = readTextFileNoFollow(filePath);
      } catch (_) {
        continue;
      }
      if (!text) continue;
      const snapshot = buildSnapshotFromConfigText({
        text,
        capturedAt: new Date(stat.mtimeMs).toISOString(),
        // The primary config's mtime is its last-write time. Backup/copy files
        // have copy/rename mtimes that do not prove when that routing was
        // effective, so they are stored as lower-priority fallback evidence.
        source: name === 'config.toml' ? 'config_file_mtime' : 'config_backup_mtime'
      });
      if (snapshot) snapshots.push({ ...snapshot, home_alias: alias });
    }
  }
  return snapshots.sort((a, b) => Date.parse(a.captured_at) - Date.parse(b.captured_at));
}

function readLatestOfficialAccountAlias(dataDir) {
  if (typeof dataDir !== 'string' || !dataDir) return null;
  const snapshotsRoot = path.join(dataDir, 'snapshots');
  let candidates = [];
  let cursor = null;
  function walk(dir, depth) {
    if (depth > 4) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full, depth + 1);
      else if (entry.isFile() && entry.name.endsWith('.json')) candidates.push(full);
    }
  }
  walk(snapshotsRoot, 0);
  let best = null;
  for (const file of candidates) {
    let parsed;
    try {
      const text = readTextFileNoFollow(file);
      if (!text) continue;
      parsed = JSON.parse(text);
    } catch (_) { continue; }
    const alias = parsed && parsed.identity && typeof parsed.identity.account_alias === 'string'
      ? parsed.identity.account_alias
      : null;
    if (!alias || !/^[a-f0-9]{12}$/.test(alias)) continue;
    const capturedMs = Date.parse(parsed.captured_at || parsed.received_at || '');
    if (!Number.isFinite(capturedMs)) continue;
    if (!best || capturedMs >= best.capturedMs) {
      best = { capturedMs, alias };
    }
  }
  return best ? best.alias : null;
}

const CONTEXT_FIELDS = [
  'provenance_id',
  'provenance_class',
  'account_binding',
  'account_alias',
  'endpoint_kind',
  'billing_entity',
  'model_provider',
  'profile_fingerprint',
];

function sanitizeContext(context) {
  if (!context || typeof context !== 'object') return null;
  const out = {};
  for (const field of CONTEXT_FIELDS) {
    out[field] = context[field] === undefined ? null : context[field];
  }
  return out;
}

function createCodexProvenanceCapture({
  dataDir,
  codexHome,
  codexHomes = [],
  officialAccountAlias = null,
  now = () => new Date(),
  outboxTimeoutMs = 1000,
} = {}) {
  if (typeof dataDir !== 'string' || !dataDir) throw new Error('dataDir_required');
  const sessionStore = new SessionProvenanceStore({ dataDir });
  const usageStore = new ProvenanceUsageStore({ dataDir });
  const snapshotStore = new ProviderProfileSnapshotStore({ dataDir });
  const pendingOutboxPath = path.join(dataDir, 'provenance-capture-pending.json');
  const pendingOutboxLockPath = `${pendingOutboxPath}.lock`;
  let outboxMayExist = false;

  const homeRoots = collectCodexHomes({ codexHome, codexHomes });
  const discovered = discoverCodexProfileSnapshots({ codexHome, codexHomes });
  const existingSnapshots = snapshotStore.readAll();
  let snapshots = existingSnapshots;
  if (discovered.length > 0) {
    const appended = snapshotStore.appendSnapshots(discovered);
    snapshots = appended.snapshots;
  }

  const pendingRecords = new Map();
  const pendingUsage = new Map();
  const contextCache = new Map();

  function readPendingOutbox() {
    const records = new Map();
    const usage = new Map();
    const raw = readTextFileNoFollow(pendingOutboxPath);
    if (!raw) return { records, usage };
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed && parsed.records)) {
        for (const record of parsed.records) {
          if (!record || typeof record !== 'object' || typeof record.provenance_id !== 'string' || !record.provenance_id) continue;
          if (!records.has(record.provenance_id)) records.set(record.provenance_id, record);
        }
      }
      if (Array.isArray(parsed && parsed.usage_events)) {
        for (const event of parsed.usage_events) {
          if (!event || typeof event !== 'object' || typeof event.event_key !== 'string' || !event.event_key) continue;
          if (!usage.has(event.event_key)) usage.set(event.event_key, event);
        }
      }
    } catch (_) {
      // A truncated/corrupt outbox must not block sync; store retries remain
      // idempotent and missing evidence degrades to unknown.
    }
    return { records, usage };
  }

  function writePendingOutbox(records, usage) {
    if (records.length === 0 && usage.length === 0) {
      try { fs.unlinkSync(pendingOutboxPath); } catch (error) {
        if (!error || error.code !== 'ENOENT') throw error;
      }
      outboxMayExist = false;
      return;
    }
    writeJsonAtomicSync(pendingOutboxPath, {
      schema_version: 'official-account-provenance-pending/v1',
      updated_at: now().toISOString(),
      records,
      usage_events: usage,
    });
    outboxMayExist = true;
  }

  function withPendingOutboxLock(fn) {
    return withExclusiveLockSync(pendingOutboxLockPath, fn, {
      timeoutMs: outboxTimeoutMs,
      staleMs: 30000,
    });
  }

  // Recover a failed flush from a previous process before accepting new
  // evidence. Retrying is idempotent (immutable records, last-write-wins usage).
  try {
    const restored = readPendingOutbox();
    for (const [key, record] of restored.records) {
      if (!pendingRecords.has(key)) pendingRecords.set(key, record);
    }
    for (const [key, event] of restored.usage) {
      if (!pendingUsage.has(key)) pendingUsage.set(key, event);
    }
    outboxMayExist = restored.records.size > 0 || restored.usage.size > 0;
  } catch (_) {
    // Degrade safely; no provenance evidence is fabricated.
  }

  function syncPendingOutboxAfterFlush({ recordKeys, eventKeys, recordsSaved, usageSaved }) {
    if (!outboxMayExist && recordsSaved && usageSaved) return;
    withPendingOutboxLock(() => {
      const existing = readPendingOutbox();
      if (recordsSaved) {
        for (const key of recordKeys) existing.records.delete(key);
      } else {
        for (const record of pendingRecords.values()) existing.records.set(record.provenance_id, record);
      }
      if (usageSaved) {
        for (const key of eventKeys) existing.usage.delete(key);
      } else {
        for (const event of pendingUsage.values()) existing.usage.set(event.event_key, event);
      }
      writePendingOutbox([...existing.records.values()], [...existing.usage.values()]);
    });
  }

  function buildRecordContext({ sessionId, timestamp, modelProvider, creatorAccountId, filePath = null }) {
    const sessionKey = typeof sessionId === 'string' && sessionId.trim() ? sessionId.trim() : null;
    if (!sessionKey) throw new Error('session_id_required');
    const timestampIso = typeof timestamp === 'string' && timestamp.trim() ? timestamp.trim() : null;
    const evidence = resolveSnapshotEvidenceAt({
      snapshots,
      modelProvider,
      timestampIso,
      homeAlias: resolveHomeAliasForPath(filePath, homeRoots),
    });
    const recordedAt = now().toISOString();
    const baseRecord = buildSessionProvenanceRecord({
      session: {
        session_id: sessionKey,
        timestamp: timestampIso,
        model_provider: typeof modelProvider === 'string' ? modelProvider : null,
        creator_account_id: typeof creatorAccountId === 'string' ? creatorAccountId : null,
      },
      providerProfileEvidence: evidence,
      officialAccountAlias: typeof officialAccountAlias === 'string' ? officialAccountAlias : null,
      recordedAt,
    });
    const segmentBasis = canonicalJson({
      model_provider: baseRecord.model_provider,
      account_alias: baseRecord.account_alias,
      endpoint_kind: baseRecord.endpoint_kind,
      endpoint_host_alias: baseRecord.endpoint_host_alias,
      billing_entity: baseRecord.billing_entity,
      profile_fingerprint: baseRecord.provider_profile_evidence && baseRecord.provider_profile_evidence.fingerprint,
      session_created_at: baseRecord.session_created_at,
    });
    const provenanceId = `${sha256Hex(sessionKey).slice(0, 16)}#${sha256Hex(segmentBasis).slice(0, 12)}`;
    const record = { ...baseRecord, provenance_id: provenanceId };
    if (!pendingRecords.has(provenanceId)) pendingRecords.set(provenanceId, record);
    const context = sanitizeContext({
      provenance_id: provenanceId,
      provenance_class: record.provenance_class,
      account_binding: record.account_binding,
      account_alias: record.account_alias,
      endpoint_kind: record.endpoint_kind,
      billing_entity: record.billing_entity,
      model_provider: record.model_provider,
      profile_fingerprint: record.provider_profile_evidence ? record.provider_profile_evidence.fingerprint : null,
    });
    contextCache.set(provenanceId, context);
    return context;
  }

  function getOrCreateUnknownContext(fileSessionId) {
    const fileKey = typeof fileSessionId === 'string' && fileSessionId.trim() ? fileSessionId.trim() : 'unknown';
    const sessionKey = `unattributed:${sha256Hex(fileKey).slice(0, 16)}`;
    const provenanceId = `${sha256Hex(sessionKey).slice(0, 16)}#unknown`;
    if (!pendingRecords.has(provenanceId)) {
      const record = buildSessionProvenanceRecord({
        session: {
          session_id: sessionKey,
          timestamp: null,
          model_provider: null,
          creator_account_id: null,
        },
        providerProfileEvidence: null,
        officialAccountAlias,
        recordedAt: now().toISOString(),
      });
      record.provenance_id = provenanceId;
      pendingRecords.set(provenanceId, record);
      contextCache.set(provenanceId, sanitizeContext({
        provenance_id: provenanceId,
        provenance_class: record.provenance_class,
        account_binding: record.account_binding,
        account_alias: record.account_alias,
        endpoint_kind: record.endpoint_kind,
        billing_entity: record.billing_entity,
        model_provider: record.model_provider,
        profile_fingerprint: null,
      }));
    }
    return contextCache.get(provenanceId);
  }

  function onSessionMeta(meta = {}) {
    try {
      const sessionId = typeof meta.sessionId === 'string' && meta.sessionId.trim()
        ? meta.sessionId.trim()
        : (typeof meta.fileSessionId === 'string' && meta.fileSessionId.trim() ? meta.fileSessionId.trim() : null);
      if (!sessionId) return null;
      return buildRecordContext({
        sessionId,
        timestamp: meta.timestamp,
        modelProvider: meta.modelProvider,
        creatorAccountId: meta.creatorAccountId,
        filePath: meta.filePath || null,
      });
    } catch (_) {
      // Malformed provenance evidence (e.g. an impossible chronological profile
      // match) must degrade to unattributed/unknown and never abort local sync.
      try { return getOrCreateUnknownContext(meta.fileSessionId); } catch (_) { return null; }
    }
  }

  function onUsageEvent(event = {}) {
    if (event.source && event.source !== 'codex') return false;
    let totalTokens;
    try { totalTokens = BigInt(event.totalTokens); } catch (_) { return false; }
    if (totalTokens <= 0n) return false;
    let context = event.context && event.context.provenance_id
      ? event.context
      : getOrCreateUnknownContext(event.fileSessionId);
    if (!context || !context.provenance_id) return false;
    const bucketStart = typeof event.bucketStart === 'string' ? event.bucketStart : '';
    const timestamp = typeof event.tokenTimestamp === 'string' && event.tokenTimestamp
      ? event.tokenTimestamp
      : null;
    const dateUtc = /^\d{4}-\d{2}-\d{2}/.test(bucketStart)
      ? bucketStart.slice(0, 10)
      : (timestamp && /^\d{4}-\d{2}-\d{2}/.test(timestamp) ? timestamp.slice(0, 10) : null);
    if (!dateUtc) return false;
    const rawEventKey = typeof event.eventKey === 'string' && event.eventKey
      ? event.eventKey
      : `${event.fileSessionId || context.provenance_id}:${timestamp || bucketStart}`;
    // The stable event identity is session + timestamp + model (matching the
// queue's Codex dedup key), NOT the delta amount. Repair passes that correct an
// inflated delta therefore supersede the same event instead of leaving a stale
// inflated attribution alongside the corrected one.
    const eventKey = sha256Hex(`${rawEventKey}|${dateUtc}|${event.model || ''}`);
    pendingUsage.set(eventKey, {
      schema_version: 'official-account-provenance-usage/v1',
      event_key: eventKey,
      provenance_id: context.provenance_id,
      session_key: sha256Hex(context.provenance_id).slice(0, 16),
      date_utc: dateUtc,
      timestamp,
      model: typeof event.model === 'string' ? event.model : null,
      total_tokens: totalTokens.toString(),
      source: 'codex',
    });
    return true;
  }

  function flush() {
    const records = [...pendingRecords.values()];
    const events = [...pendingUsage.values()];
    const recordKeys = new Set(records.map((record) => record.provenance_id));
    const eventKeys = new Set(events.map((event) => event.event_key));
    let recordResult = { stored: 0, duplicates: 0, conflicts: 0, results: [] };
    let usageResult = { stored: 0, duplicates: 0, conflicts: 0, results: [] };
    const errors = [];
    let recordsSaved = records.length === 0;
    let usageSaved = events.length === 0;
    // Provenance persistence is an independent side-channel: a lock timeout or
    // disk error here must never block or roll back the local usage ledger.
    if (records.length > 0) {
      try {
        recordResult = sessionStore.appendManyIfAbsent(records);
        recordsSaved = true;
      } catch (error) {
        errors.push({ store: 'session_provenance', code: error && error.code ? error.code : 'error', message: String(error && error.message ? error.message : error) });
      }
    }
    if (events.length > 0) {
      try {
        usageResult = usageStore.appendEvents(events);
        usageSaved = true;
      } catch (error) {
        errors.push({ store: 'provenance_usage', code: error && error.code ? error.code : 'error', message: String(error && error.message ? error.message : error) });
      }
    }
    if (recordsSaved) pendingRecords.clear();
    if (usageSaved) pendingUsage.clear();
    // Persist failed evidence to a sidecar outbox so a process that exits after
    // cursor commit can still retry attribution on the next sync. If the outbox
    // itself cannot be written, in-memory pending still retries in-process.
    try {
      syncPendingOutboxAfterFlush({ recordKeys, eventKeys, recordsSaved, usageSaved });
    } catch (error) {
      errors.push({ store: 'pending_outbox', code: error && error.code ? error.code : 'error', message: String(error && error.message ? error.message : error) });
    }
    const result = {
      records: { stored: recordResult.stored, duplicates: recordResult.duplicates, conflicts: recordResult.conflicts },
      usage_events: { stored: usageResult.stored, duplicates: usageResult.duplicates, conflicts: usageResult.conflicts },
      pending: { records: pendingRecords.size, usage_events: pendingUsage.size },
    };
    if (errors.length > 0) result.errors = errors;
    return result;
  }

  return {
    onSessionMeta,
    onUsageEvent,
    flush,
    getSnapshots: () => snapshots.slice(),
    stores: { sessionStore, usageStore, snapshotStore },
    officialAccountAlias: officialAccountAlias || null,
  };
}

module.exports = {
  parseConfigTomlRouting,
  buildSnapshotFromConfigText,
  discoverCodexProfileSnapshots,
  readLatestOfficialAccountAlias,
  createCodexProvenanceCapture,
  sanitizeContext,
};