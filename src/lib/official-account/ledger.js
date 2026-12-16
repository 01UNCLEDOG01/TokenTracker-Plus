'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { OfficialAccountError, ERROR_CATEGORIES } = require('./errors');
const { writeJsonAtomicSync } = require('../atomic-json');
const {
  PROTOCOL_VERSION,
  SNAPSHOT_SCHEMA_VERSION,
  sha256Hex,
  buildSnapshotCore,
  contentHashOf
} = require('./whitelist');

const LEDGER_SCHEMA_VERSION = 'official-account-ledger/v2';
const CONTROL_SCHEMA_VERSION = 'official-account-controls/v1';
const DEFAULT_STALE_THRESHOLD_MS = 24 * 60 * 60 * 1000;
// R04: client clock is only a weak ordering hint. Tightened from 5 minutes to
// 1 second so a modestly fast client clock is flagged as suspect rather than
// silently treated as a strictly newer observation.
const CLOCK_SKEW_TOLERANCE_MS = 1000;
const CROSS_DEVICE_CONSISTENCY = 'not_guaranteed_without_server_order';
const LOCK_STALE_MS = 30 * 1000;
const LOCK_WAIT_MS = 15 * 1000;
const LOWER_IS_DOWNWARD_SUMMARY_FIELDS = Object.freeze([
  'lifetimeTokens',
  'peakDailyTokens',
  'longestRunningTurnSec',
  'longestStreakDays'
]);
// currentStreakDays can legitimately reset as days pass; it is not treated as a revision reduction.

function nowIso(now) {
  const d = now instanceof Date ? now : new Date(now || Date.now());
  if (Number.isNaN(d.getTime())) throw new OfficialAccountError(ERROR_CATEGORIES.SCHEMA_MISMATCH, 'Invalid timestamp');
  return d.toISOString();
}

function parseIsoMs(value) {
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return null;
  return ms;
}

function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch (_) {
    const until = Date.now() + ms;
    while (Date.now() < until) { /* busy fallback */ }
  }
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if (err && err.code === 'EPERM') return true;
    return false;
  }
}

function toSnapshotMap(snapshot) {
  const map = new Map();
  if (!snapshot || !Array.isArray(snapshot.daily_buckets)) return map;
  for (const b of snapshot.daily_buckets) {
    map.set(b.date, BigInt(b.tokens));
  }
  return map;
}

class OfficialAccountLedger {
  constructor(options = {}) {
    if (!options.dataDir || typeof options.dataDir !== 'string') {
      throw new OfficialAccountError(ERROR_CATEGORIES.LEDGER_IO_ERROR, 'dataDir is required');
    }
    this.dataDir = path.resolve(options.dataDir);
    this.snapshotsDir = path.join(this.dataDir, 'snapshots');
    this.headsDir = path.join(this.dataDir, 'heads');
    this.revisionsDir = path.join(this.dataDir, 'revisions');
    this.quarantineDir = path.join(this.dataDir, 'quarantine');
    this.stateFile = path.join(this.dataDir, 'state.json');
    this.controlsFile = path.join(this.dataDir, 'controls.json');
    this.lockFile = path.join(this.dataDir, 'ledger.lock');
    this.now = options.now || (() => new Date());
    this.atomicWriteJson = options.atomicWriteJson || writeJsonAtomicSync;
    this._lockDepth = 0;
    this.ensureDirectories();
  }

  ensureDirectories() {
    for (const dir of [this.dataDir, this.snapshotsDir, this.headsDir, this.revisionsDir, this.quarantineDir]) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
  }

  // ---- Synchronous inter-process lock -------------------------------------

  _withLock(fn) {
    if (this._lockDepth > 0) {
      this._lockDepth += 1;
      try {
        return fn();
      } finally {
        this._lockDepth -= 1;
      }
    }
    this._acquireLock();
    this._lockDepth = 1;
    try {
      return fn();
    } finally {
      this._lockDepth = 0;
      this._releaseLock();
    }
  }

  _acquireLock() {
    fs.mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    const deadline = Date.now() + LOCK_WAIT_MS;
    for (;;) {
      try {
        const fd = fs.openSync(this.lockFile, 'wx', 0o600);
        try {
          fs.writeFileSync(fd, JSON.stringify({
            pid: process.pid,
            createdAt: new Date().toISOString(),
            nonce: crypto.randomUUID()
          }));
        } finally {
          fs.closeSync(fd);
        }
        return;
      } catch (err) {
        if (!err || err.code !== 'EEXIST') {
          throw new OfficialAccountError(ERROR_CATEGORIES.LEDGER_IO_ERROR, 'Failed to acquire ledger lock', {
            code: err && err.code ? String(err.code) : null
          });
        }
        if (this._isLockStale()) {
          try { fs.unlinkSync(this.lockFile); } catch (_) {}
          continue;
        }
        if (Date.now() > deadline) {
          throw new OfficialAccountError(ERROR_CATEGORIES.LEDGER_IO_ERROR, 'Timed out waiting for ledger lock', {
            code: 'LOCK_TIMEOUT'
          });
        }
        sleepSync(5);
      }
    }
  }

  _releaseLock() {
    try { fs.unlinkSync(this.lockFile); } catch (_) {}
  }

  _isLockStale() {
    let stat;
    try {
      stat = fs.statSync(this.lockFile);
    } catch (_) {
      return false;
    }
    if (Date.now() - stat.mtimeMs > LOCK_STALE_MS) return true;
    try {
      const raw = fs.readFileSync(this.lockFile, 'utf8');
      if (!raw) return false;
      const parsed = JSON.parse(raw);
      if (parsed && Number.isInteger(parsed.pid) && !isPidAlive(parsed.pid)) return true;
    } catch (_) {
      // Partially written lock: only reclaim if old enough (handled above).
    }
    return false;
  }

  // ---- Persistence helpers ------------------------------------------------

  writeJsonAtomic(filePath, value) {
    try {
      this.atomicWriteJson(filePath, value);
    } catch (err) {
      if (err instanceof OfficialAccountError) throw err;
      throw new OfficialAccountError(ERROR_CATEGORIES.LEDGER_IO_ERROR, 'Failed to persist ledger file', {
        code: err && err.code ? String(err.code) : null
      });
    }
  }

  readJsonQuarantineOnError(filePath, label) {
    let raw;
    try {
      raw = fs.readFileSync(filePath, 'utf8');
    } catch (err) {
      if (err && err.code === 'ENOENT') return null;
      throw new OfficialAccountError(ERROR_CATEGORIES.LEDGER_IO_ERROR, 'Failed to read ledger file');
    }
    try {
      return JSON.parse(raw);
    } catch (_) {
      this.quarantineFile(filePath, label || path.basename(filePath));
      return null;
    }
  }

  quarantineFile(filePath, label) {
    try {
      if (!fs.existsSync(filePath)) return null;
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const target = path.join(this.quarantineDir, `${label || path.basename(filePath)}.${stamp}.${crypto.randomBytes(3).toString('hex')}.corrupt`);
      fs.renameSync(filePath, target);
      return target;
    } catch (_) {
      return null;
    }
  }

  defaultState() {
    return {
      schema_version: LEDGER_SCHEMA_VERSION,
      local_installation_id: crypto.randomUUID(),
      sequence: 0,
      enabled: true,
      active_workspace_scope_key: null,
      unbound_workspaces: {},
      last_attempt_at: null,
      last_error_category: null,
      last_error_at: null,
      updated_at: nowIso(this.now()),
      corrupt_recoveries: []
    };
  }

  controlsFromState(state) {
    return {
      schema_version: CONTROL_SCHEMA_VERSION,
      local_installation_id: state.local_installation_id,
      enabled: Boolean(state.enabled),
      unbound_workspaces: { ...(state.unbound_workspaces || {}) },
      updated_at: nowIso(this.now())
    };
  }

  loadState() {
    const stateExisted = fs.existsSync(this.stateFile);
    const controlsExisted = fs.existsSync(this.controlsFile);
    const parsedState = this.readJsonQuarantineOnError(this.stateFile, 'state');
    const parsedControls = this.readJsonQuarantineOnError(this.controlsFile, 'controls');
    const stateValid = Boolean(
      parsedState &&
      typeof parsedState === 'object' &&
      parsedState.schema_version === LEDGER_SCHEMA_VERSION
    );
    const controlsValid = Boolean(
      parsedControls &&
      typeof parsedControls === 'object' &&
      parsedControls.schema_version === CONTROL_SCHEMA_VERSION
    );
    const state = stateValid
      ? {
          ...parsedState,
          unbound_workspaces: parsedState.unbound_workspaces && typeof parsedState.unbound_workspaces === 'object'
            ? { ...parsedState.unbound_workspaces }
            : {},
          corrupt_recoveries: Array.isArray(parsedState.corrupt_recoveries) ? parsedState.corrupt_recoveries : []
        }
      : this.defaultState();

    // Canonical control source preference:
    //  - valid controls.json is the independent mirror of enabled/unbound controls;
    //  - otherwise a valid state.json is used as fallback/migration source;
    //  - if files existed but neither is valid, fail closed (disabled, no unbound loss).
    const controlSource = controlsValid ? parsedControls : (stateValid ? parsedState : null);
    if (controlSource) {
      if (typeof controlSource.enabled === 'boolean') state.enabled = controlSource.enabled;
      if (controlSource.unbound_workspaces && typeof controlSource.unbound_workspaces === 'object') {
        state.unbound_workspaces = { ...controlSource.unbound_workspaces };
      }
      if (typeof controlSource.local_installation_id === 'string' && controlSource.local_installation_id.length > 0) {
        state.local_installation_id = controlSource.local_installation_id;
      }
    } else if (stateExisted || controlsExisted) {
      state.enabled = false;
      state.unbound_workspaces = {};
    }
    if (typeof state.local_installation_id !== 'string' || state.local_installation_id.length === 0) {
      state.local_installation_id = crypto.randomUUID();
    }
    if (!Number.isInteger(state.sequence) || state.sequence < 0) state.sequence = 0;

    if (stateValid) {
      // Keep state's in-memory control values aligned to canonical controls.
      if (!controlsValid && (controlsExisted || stateExisted)) {
        this.writeJsonAtomic(this.controlsFile, this.controlsFromState(state));
      }
      return state;
    }

    // Rebuild monotonic sequence from immutable snapshot files after corruption/migration.
    const recovered = this.scanAllSnapshots();
    let maxSeq = 0;
    for (const item of recovered) {
      if (Number.isInteger(item.snapshot.local_sequence) && item.snapshot.local_sequence > maxSeq) {
        maxSeq = item.snapshot.local_sequence;
      }
    }
    state.sequence = Math.max(maxSeq, state.sequence || 0);
    if (!stateExisted && !controlsExisted) {
      // Fresh ledger; state will be written lazily on first mutation.
      return state;
    }
    state.corrupt_recoveries.push({
      at: nowIso(this.now()),
      file: 'state.json',
      rebuilt_sequence: maxSeq,
      recovered_from_controls: controlsValid
    });
    this.writeJsonAtomic(this.stateFile, { ...state, updated_at: nowIso(this.now()) });
    this.writeJsonAtomic(this.controlsFile, this.controlsFromState(state));
    return state;
  }

  saveState(state) {
    state.updated_at = nowIso(this.now());
    this.writeJsonAtomic(this.stateFile, state);
    this.writeJsonAtomic(this.controlsFile, this.controlsFromState(state));
  }

  // ---- Snapshot storage ---------------------------------------------------

  dirForScope(scopeKey) {
    const scopeDirName = scopeKey || '_unassigned';
    const dir = path.join(this.snapshotsDir, scopeDirName);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  }

  headFile(scopeKey) {
    return path.join(this.headsDir, `${scopeKey}.json`);
  }

  revisionFile(scopeKey) {
    return path.join(this.revisionsDir, `${scopeKey || '_unassigned'}.jsonl`);
  }

  scanSnapshotFilesInScope(scopeDirName) {
    const dir = path.join(this.snapshotsDir, scopeDirName);
    let names;
    try {
      names = fs.readdirSync(dir).filter((n) => n.endsWith('.json'));
    } catch (_) {
      return [];
    }
    const out = [];
    for (const name of names) {
      const filePath = path.join(dir, name);
      const snapshot = this.readJsonQuarantineOnError(filePath, `${scopeDirName}-${name}`);
      if (snapshot && typeof snapshot === 'object' && snapshot.snapshot_id && snapshot.content_hash) {
        out.push({ scopeDirName, filePath, snapshot });
      }
    }
    return out;
  }

  scanAllSnapshots() {
    let dirs;
    try {
      dirs = fs.readdirSync(this.snapshotsDir, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name);
    } catch (_) {
      return [];
    }
    const all = [];
    for (const d of dirs) all.push(...this.scanSnapshotFilesInScope(d));
    all.sort((a, b) => (a.snapshot.local_sequence || 0) - (b.snapshot.local_sequence || 0));
    return all;
  }

  findExistingByHash(scopeKey, contentHash) {
    const dir = path.join(this.snapshotsDir, scopeKey || '_unassigned');
    let names;
    try {
      names = fs.readdirSync(dir).filter((n) => n.endsWith(`-${contentHash.slice(0, 12)}.json`));
    } catch (_) {
      return null;
    }
    for (const name of names) {
      const snap = this.readJsonQuarantineOnError(path.join(dir, name), name);
      if (snap && snap.content_hash === contentHash) return snap;
    }
    return null;
  }

  readSnapshotById(scopeKey, snapshotId) {
    const dir = path.join(this.snapshotsDir, scopeKey || '_unassigned');
    const filePath = path.join(dir, `${snapshotId}.json`);
    const snap = this.readJsonQuarantineOnError(filePath, `${scopeKey || '_unassigned'}-${snapshotId}`);
    if (!snap) return null;
    if (snap.snapshot_id !== snapshotId) return null;
    return snap;
  }

  appendRevisionLog(scopeKey, event) {
    try {
      fs.mkdirSync(this.revisionsDir, { recursive: true, mode: 0o700 });
      const line = JSON.stringify({
        at: nowIso(this.now()),
        workspace_scope_key: scopeKey || null,
        ...event
      });
      fs.appendFileSync(this.revisionFile(scopeKey), `${line}\n`, { encoding: 'utf8', mode: 0o600 });
    } catch (_) {
      // Audit log failure must not leak raw data.
    }
  }

  logExported() {}

  readRevisionLog(scopeKey) {
    try {
      const raw = fs.readFileSync(this.revisionFile(scopeKey), 'utf8');
      return raw.split(/\r?\n/).filter(Boolean).map((line) => {
        try { return JSON.parse(line); } catch (_) { return null; }
      }).filter(Boolean);
    } catch (_) {
      return [];
    }
  }

  resolveScopeKey(identity, state) {
    if (identity.mergeEligible && identity.workspaceScopeKey) return identity.workspaceScopeKey;
    if (identity.observedScopeHash) {
      return sha256Hex(`local-installation\u0000${state.local_installation_id}\u0000${identity.observedScopeHash}`).slice(0, 16);
    }
    return null;
  }

  buildSnapshotRecord({ identity, usage, client, capturedAt, receivedAt, now }) {
    const receivedIso = nowIso(receivedAt || now || this.now());
    const capturedIso = nowIso(capturedAt || receivedIso);
    const core = buildSnapshotCore({ identity, usage });
    const contentHash = contentHashOf(core);
    const trustState = usage.dataState === 'complete'
      ? 'verified_official'
      : usage.dataState === 'inconsistent'
        ? 'inconsistent'
        : 'partial';
    return {
      core,
      contentHash,
      trustState,
      receivedIso,
      capturedIso
    };
  }

  effectiveHeadCaptureMs(head, headSnapshot) {
    const values = [
      head ? parseIsoMs(head.selected_captured_at) : null,
      head ? parseIsoMs(head.confirmed_capture_at) : null,
      headSnapshot ? parseIsoMs(headSnapshot.captured_at) : null
    ].filter((v) => v !== null);
    return values.length ? Math.max(...values) : 0;
  }

  /**
   * Append an immutable snapshot. Never rewrites existing snapshots and never
   * uses MAX aggregation to hide downward revisions.
   */
  appendSnapshot(input) {
    return this._withLock(() => this._appendSnapshotUnlocked(input));
  }

  _appendSnapshotUnlocked(input) {
    const state = this.loadState();
    const now = input.now || this.now();
    const { identity, usage, client } = input;
    if (!identity || !usage) {
      throw new OfficialAccountError(ERROR_CATEGORIES.SCHEMA_MISMATCH, 'identity and usage are required');
    }
    const scopeKey = this.resolveScopeKey(identity, state);
    const { core, contentHash, trustState, receivedIso, capturedIso } = this.buildSnapshotRecord({
      identity,
      usage,
      client,
      capturedAt: input.capturedAt,
      receivedAt: input.receivedAt,
      now
    });

    let snapshot = null;
    let snapshotId = null;
    let sequence = state.sequence;
    const existing = this.findExistingByHash(scopeKey, contentHash);

    if (existing) {
      snapshot = existing;
      snapshotId = existing.snapshot_id;
      if (!scopeKey) {
        this.appendRevisionLog(null, {
          event: 'duplicate_content_ignored',
          snapshot_id: snapshotId,
          content_hash: contentHash,
          head_changed: false
        });
        return {
          status: 'duplicate',
          headChanged: false,
          snapshotId,
          contentHash,
          workspaceScopeKey: null
        };
      }

      const head = this.readHead(scopeKey, { recovering: true, excludeSnapshotId: snapshotId });
      if (head && head.unbound_at) {
        this.saveState(state);
        this.appendRevisionLog(scopeKey, {
          event: 'snapshot_ignored_workspace_unbound',
          snapshot_id: snapshotId,
          content_hash: contentHash,
          head_changed: false
        });
        return {
          status: 'unbound_ignored',
          headChanged: false,
          snapshotId,
          contentHash,
          workspaceScopeKey: scopeKey,
          reason: 'workspace_unbound_explicit_rebind_required'
        };
      }
      if (head && head.current_snapshot_id === snapshotId) {
        this.appendRevisionLog(scopeKey, {
          event: 'duplicate_content_ignored',
          snapshot_id: snapshotId,
          content_hash: contentHash,
          head_changed: false
        });
        return {
          status: 'duplicate',
          headChanged: false,
          snapshotId,
          contentHash,
          workspaceScopeKey: scopeKey
        };
      }

      // Repeated later observation of a pending downward revision corroborates it.
      if (head && head.pending_revision && head.pending_revision.content_hash === contentHash) {
        const pending = head.pending_revision;
        const pendingMs = parseIsoMs(pending.captured_at) || 0;
        const pendingRecMs = parseIsoMs(pending.received_at) || 0;
        const newCapMs = parseIsoMs(capturedIso) || 0;
        const newRecMs = parseIsoMs(receivedIso) || 0;
        if (newCapMs > pendingMs && newRecMs >= pendingRecMs) {
          const updatedHead = this.makeHead(scopeKey, existing, now);
          updatedHead.revision_count = (head.revision_count || 1) + 1;
          updatedHead.previous_snapshot_id = head.current_snapshot_id;
          updatedHead.ordering_certainty = 'server_order_unknown_confirmed_by_repeated_observation';
          updatedHead.confirmed_revision_kind = pending.kind;
          updatedHead.confirmed_capture_at = capturedIso;
          this.writeHead(scopeKey, updatedHead);
          this.saveState(state);
          this.appendRevisionLog(scopeKey, {
            event: 'revision_confirmed_after_corroboration',
            revision_kind: pending.kind,
            details: pending.details || null,
            snapshot_id: existing.snapshot_id,
            content_hash: contentHash,
            second_capture_at: capturedIso,
            previous_snapshot_id: head.current_snapshot_id,
            head_changed: true
          });
          return {
            status: 'revision_confirmed',
            revisionKind: pending.kind,
            headChanged: true,
            snapshotId: existing.snapshot_id,
            contentHash,
            workspaceScopeKey: scopeKey,
            details: pending.details || null
          };
        }
      }

      const headSnapshot = head && head.current_snapshot_id
        ? this.readSnapshotById(scopeKey, head.current_snapshot_id)
        : null;
      const headMs = headSnapshot ? this.effectiveHeadCaptureMs(head, headSnapshot) : 0;
      const existingMs = parseIsoMs(existing.captured_at) || 0;
      if (headSnapshot && existingMs < headMs) {
        this.appendRevisionLog(scopeKey, {
          event: 'old_snapshot_replay',
          snapshot_id: snapshotId,
          content_hash: contentHash,
          head_changed: false
        });
        return {
          status: 'old_snapshot_replay',
          headChanged: false,
          snapshotId,
          contentHash,
          workspaceScopeKey: scopeKey
        };
      }
      // Otherwise the existing snapshot is an orphan (e.g. previous head write
      // failed or lost) that is at least as new as the current head: continue
      // through the normal head-selection path so it can be indexed/reapplied.
    } else {
      sequence = state.sequence + 1;
      const scopeDir = this.dirForScope(scopeKey);
      let snapshotFile;
      for (let tries = 0; tries < 5; tries += 1) {
        snapshotId = `${String(sequence).padStart(6, '0')}-${contentHash.slice(0, 12)}`;
        snapshotFile = path.join(scopeDir, `${snapshotId}.json`);
        if (!fs.existsSync(snapshotFile)) break;
        sequence += 1;
      }
      state.sequence = sequence;

      snapshot = {
        schema_version: SNAPSHOT_SCHEMA_VERSION,
        snapshot_id: snapshotId,
        content_hash: contentHash,
        captured_at: capturedIso,
        received_at: receivedIso,
        recorded_at: nowIso(now),
        local_sequence: sequence,
        source: core.source,
        protocol_version: core.protocol || PROTOCOL_VERSION,
        client: {
          kind: client && client.kind ? String(client.kind) : null,
          version: client && client.version ? String(client.version) : null,
          protocol_version: PROTOCOL_VERSION,
          initialize_user_agent_present: client ? Boolean(client.initializeUserAgentPresent) : false
        },
        account_type: identity.accountType,
        plan_type: identity.planType,
        identity: {
          account_alias: core.identity.accountAlias,
          account_identity_source: core.identity.accountIdentitySource,
          account_identity_stable: core.identity.accountIdentityStable,
          workspace_alias: core.identity.workspaceAlias,
          workspace_identity_source: core.identity.workspaceIdentitySource,
          workspace_identity_stable: core.identity.workspaceIdentityStable,
          // Stored scope is the local-installation scope (or _unassigned), never a
          // claimed cross-device merge key while identity is unverified.
          workspace_scope_key: scopeKey,
          observed_scope_hash: core.identity.observedScopeHash,
          backend_origin_hash: core.identity.backendOriginHash,
          identity_stability: core.identity.identityStability,
          merge_eligible: core.identity.mergeEligible,
          merge_blocked_reason: core.identity.mergeBlockedReason
        },
        official_timezone_status: core.officialTimezoneStatus,
        summary: core.summary,
        summary_presence: core.summaryPresence,
        daily_buckets_state: core.dailyBucketsState,
        daily_buckets: core.dailyBuckets,
        coverage: core.coverage,
        consistency: core.consistency,
        data_state: core.dataState,
        trust_state: trustState,
        raw_payload_stored: false,
        ordering_certainty: 'server_order_unknown',
        cross_device_consistency: CROSS_DEVICE_CONSISTENCY
      };

      try {
        fs.writeFileSync(snapshotFile, `${JSON.stringify(snapshot, null, 2)}\n`, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
      } catch (err) {
        if (!(err && err.code === 'EEXIST')) {
          throw new OfficialAccountError(ERROR_CATEGORIES.LEDGER_IO_ERROR, 'Failed to write snapshot');
        }
        const raced = this.findExistingByHash(scopeKey, contentHash);
        if (raced) {
          return { status: 'duplicate', headChanged: false, snapshotId: raced.snapshot_id, contentHash, workspaceScopeKey: scopeKey };
        }
        throw new OfficialAccountError(ERROR_CATEGORIES.LEDGER_IO_ERROR, 'Snapshot filename collision');
      }
      // Persist sequence immediately; the snapshot is immutable evidence even if
      // a later head update fails or the process crashes.
      this.saveState(state);
    }

    if (!scopeKey) {
      this.appendRevisionLog(null, { event: 'identity_unverified_stored_unassigned', snapshot_id: snapshotId, content_hash: contentHash, head_changed: false });
      return {
        status: 'unassigned_identity',
        headChanged: false,
        snapshotId,
        contentHash,
        workspaceScopeKey: null,
        reason: 'identity_unverified_no_cross_device_merge'
      };
    }

    let head = this.readHead(scopeKey, { recovering: true, excludeSnapshotId: snapshotId });
    if (head && head.unbound_at) {
      this.saveState(state);
      this.appendRevisionLog(scopeKey, {
        event: 'snapshot_ignored_workspace_unbound',
        snapshot_id: snapshotId,
        content_hash: contentHash,
        head_changed: false
      });
      return {
        status: 'unbound_ignored',
        headChanged: false,
        snapshotId,
        contentHash,
        workspaceScopeKey: scopeKey,
        reason: 'workspace_unbound_explicit_rebind_required'
      };
    }
    if (trustState !== 'verified_official') {
      this.saveState(state);
      this.appendRevisionLog(scopeKey, {
        event: trustState === 'inconsistent' ? 'inconsistent_snapshot_ignored' : 'incomplete_snapshot_ignored',
        snapshot_id: snapshotId,
        content_hash: contentHash,
        data_state: snapshot.data_state,
        head_changed: false
      });
      return {
        status: trustState === 'inconsistent' ? 'inconsistent_ignored' : 'incomplete_ignored',
        headChanged: false,
        snapshotId,
        contentHash,
        workspaceScopeKey: scopeKey
      };
    }

    if (!head || !head.current_snapshot_id) {
      const newHead = this.makeHead(scopeKey, snapshot, now);
      newHead.revision_count = 1;
      this.writeHead(scopeKey, newHead);
      this.saveState(state);
      this.appendRevisionLog(scopeKey, { event: 'initial_snapshot', snapshot_id: snapshotId, content_hash: contentHash, head_changed: true });
      return { status: 'current', headChanged: true, snapshotId, contentHash, workspaceScopeKey: scopeKey, revisionKind: 'initial' };
    }

    let headSnapshot = this.readSnapshotById(scopeKey, head.current_snapshot_id);
    if (!headSnapshot) {
      // Head references an unreadable snapshot: rebuild from older valid snapshots, excluding candidate.
      const rebuilt = this.rebuildHeadFromSnapshots(scopeKey, snapshotId);
      if (!rebuilt) {
        const newHead = this.makeHead(scopeKey, snapshot, now);
        newHead.revision_count = 1;
        this.writeHead(scopeKey, newHead);
        this.saveState(state);
        this.appendRevisionLog(scopeKey, { event: 'head_rebuilt_with_candidate', snapshot_id: snapshotId, content_hash: contentHash, head_changed: true });
        return { status: 'current', headChanged: true, snapshotId, contentHash, workspaceScopeKey: scopeKey, revisionKind: 'head_rebuilt' };
      }
      this.writeHead(scopeKey, rebuilt);
      head = rebuilt;
      headSnapshot = this.readSnapshotById(scopeKey, head.current_snapshot_id);
      if (!headSnapshot) {
        const newHead = this.makeHead(scopeKey, snapshot, now);
        newHead.revision_count = 1;
        this.writeHead(scopeKey, newHead);
        this.saveState(state);
        return { status: 'current', headChanged: true, snapshotId, contentHash, workspaceScopeKey: scopeKey, revisionKind: 'head_rebuilt' };
      }
    }

    const candidateMs = parseIsoMs(capturedIso);
    const receivedMs = parseIsoMs(receivedIso);
    const headMs = this.effectiveHeadCaptureMs(head, headSnapshot);
    const headReceivedMs = parseIsoMs(headSnapshot.received_at) || 0;

    if (candidateMs < headMs) {
      const status = receivedMs > headReceivedMs ? 'clock_skew_or_replay' : 'old_snapshot_replay';
      this.saveState(state);
      this.appendRevisionLog(scopeKey, {
        event: status,
        snapshot_id: snapshotId,
        content_hash: contentHash,
        captured_at: capturedIso,
        head_snapshot_id: head.current_snapshot_id,
        head_changed: false
      });
      return { status, headChanged: false, snapshotId, contentHash, workspaceScopeKey: scopeKey, reason: 'candidate_captured_before_head' };
    }

    if (candidateMs === headMs) {
      const conflict = {
        snapshot_id: snapshotId,
        content_hash: contentHash,
        captured_at: capturedIso,
        received_at: receivedIso,
        detected_at: nowIso(now)
      };
      const updatedHead = { ...head, unresolved_conflict: conflict, updated_at: nowIso(now) };
      this.writeHead(scopeKey, updatedHead);
      this.saveState(state);
      this.appendRevisionLog(scopeKey, {
        event: 'same_capture_time_conflict',
        snapshot_id: snapshotId,
        content_hash: contentHash,
        head_snapshot_id: head.current_snapshot_id,
        head_changed: false
      });
      return { status: 'conflict_unresolved', headChanged: false, snapshotId, contentHash, workspaceScopeKey: scopeKey };
    }

    if (candidateMs > receivedMs + CLOCK_SKEW_TOLERANCE_MS) {
      this.saveState(state);
      this.appendRevisionLog(scopeKey, {
        event: 'clock_skew_suspect',
        snapshot_id: snapshotId,
        content_hash: contentHash,
        head_changed: false,
        captured_at: capturedIso,
        received_at: receivedIso
      });
      return { status: 'clock_skew_suspect', headChanged: false, snapshotId, contentHash, workspaceScopeKey: scopeKey };
    }

    const classification = this.classifyRevision(headSnapshot, snapshot);
    if (classification.kind === 'upward_or_extended') {
      const updatedHead = this.makeHead(scopeKey, snapshot, now);
      updatedHead.revision_count = (head.revision_count || 1) + 1;
      updatedHead.previous_snapshot_id = head.current_snapshot_id;
      updatedHead.ordering_certainty = 'server_order_unknown_inferred_from_capture_time';
      if (head.pending_revision) {
        this.appendRevisionLog(scopeKey, {
          event: 'pending_revision_superseded',
          pending_snapshot_id: head.pending_revision.snapshot_id,
          pending_content_hash: head.pending_revision.content_hash,
          superseded_by: snapshotId
        });
      }
      this.writeHead(scopeKey, updatedHead);
      this.saveState(state);
      this.appendRevisionLog(scopeKey, {
        event: 'revision_applied',
        revision_kind: 'upward_or_extended',
        snapshot_id: snapshotId,
        content_hash: contentHash,
        previous_snapshot_id: head.current_snapshot_id,
        head_changed: true
      });
      return { status: 'current', revisionKind: 'upward_or_extended', headChanged: true, snapshotId, contentHash, workspaceScopeKey: scopeKey };
    }

    // Any decrease or window shrink requires corroboration because server revision order is unknown.
    const pending = head.pending_revision;
    const corroborated = Boolean(
      pending &&
      pending.content_hash === contentHash &&
      pending.workspace_scope_key === scopeKey
    );
    if (corroborated) {
      const updatedHead = this.makeHead(scopeKey, snapshot, now);
      updatedHead.revision_count = (head.revision_count || 1) + 1;
      updatedHead.previous_snapshot_id = head.current_snapshot_id;
      updatedHead.ordering_certainty = 'server_order_unknown_confirmed_by_repeated_observation';
      updatedHead.confirmed_revision_kind = classification.kind;
      updatedHead.confirmed_capture_at = capturedIso;
      this.writeHead(scopeKey, updatedHead);
      this.saveState(state);
      this.appendRevisionLog(scopeKey, {
        event: 'revision_confirmed_after_corroboration',
        revision_kind: classification.kind,
        details: classification.details,
        snapshot_id: snapshotId,
        content_hash: contentHash,
        previous_snapshot_id: head.current_snapshot_id,
        head_changed: true
      });
      return {
        status: 'revision_confirmed',
        revisionKind: classification.kind,
        headChanged: true,
        snapshotId,
        contentHash,
        workspaceScopeKey: scopeKey,
        details: classification.details
      };
    }

    const pendingRevision = {
      snapshot_id: snapshotId,
      content_hash: contentHash,
      workspace_scope_key: scopeKey,
      kind: classification.kind,
      details: classification.details,
      captured_at: capturedIso,
      received_at: receivedIso,
      first_seen_at: nowIso(now),
      corroboration_required: true
    };
    const updatedHead = {
      ...head,
      pending_revision: pendingRevision,
      updated_at: nowIso(now)
    };
    this.writeHead(scopeKey, updatedHead);
    this.saveState(state);
    this.appendRevisionLog(scopeKey, {
      event: 'revision_pending_confirmation',
      revision_kind: classification.kind,
      details: classification.details,
      snapshot_id: snapshotId,
      content_hash: contentHash,
      head_snapshot_id: head.current_snapshot_id,
      head_changed: false
    });
    return {
      status: 'pending_confirmation',
      revisionKind: classification.kind,
      headChanged: false,
      snapshotId,
      pendingSnapshotId: snapshotId,
      contentHash,
      workspaceScopeKey: scopeKey,
      details: classification.details
    };
  }

  classifyRevision(headSnapshot, candidateSnapshot) {
    const oldMap = toSnapshotMap(headSnapshot);
    const newMap = toSnapshotMap(candidateSnapshot);
    const dateLowered = [];
    const dateMissing = [];
    const datesAdded = [];
    for (const [date, oldTokens] of oldMap.entries()) {
      if (!newMap.has(date)) {
        dateMissing.push(date);
      } else if (newMap.get(date) < oldTokens) {
        dateLowered.push(date);
      }
    }
    for (const date of newMap.keys()) {
      if (!oldMap.has(date)) datesAdded.push(date);
    }
    const downwardSummaryFields = [];
    for (const field of LOWER_IS_DOWNWARD_SUMMARY_FIELDS) {
      const oldVal = headSnapshot.summary ? headSnapshot.summary[field] : null;
      const newVal = candidateSnapshot.summary ? candidateSnapshot.summary[field] : null;
      if (oldVal !== null && oldVal !== undefined && newVal !== null && newVal !== undefined) {
        if (BigInt(newVal) < BigInt(oldVal)) {
          downwardSummaryFields.push({ field, from: String(oldVal), to: String(newVal) });
        }
      }
    }
    const windowShrunk = dateMissing.length > 0;
    const kind = dateLowered.length > 0 || downwardSummaryFields.length > 0 || windowShrunk
      ? (windowShrunk ? 'downward_or_window_shrink' : 'downward_revision')
      : 'upward_or_extended';
    return {
      kind,
      details: {
        dates_lowered_count: dateLowered.length,
        dates_missing_count: dateMissing.length,
        dates_added_count: datesAdded.length,
        downward_summary_fields: downwardSummaryFields,
        history_preserved: true
      }
    };
  }

  makeHead(scopeKey, snapshot, now) {
    return {
      schema_version: LEDGER_SCHEMA_VERSION,
      workspace_scope_key: scopeKey,
      current_snapshot_id: snapshot.snapshot_id,
      current_content_hash: snapshot.content_hash,
      selected_captured_at: snapshot.captured_at,
      confirmed_capture_at: null,
      selected_received_at: snapshot.received_at,
      updated_at: nowIso(now),
      last_success_at: snapshot.received_at,
      revision_count: 1,
      ordering_certainty: 'server_order_unknown',
      cross_device_consistency: CROSS_DEVICE_CONSISTENCY,
      history_window_guaranteed: false,
      pending_revision: null,
      unresolved_conflict: null,
      unbound_at: null
    };
  }

  writeHead(scopeKey, head) {
    this.writeJsonAtomic(this.headFile(scopeKey), head);
  }

  rebuildHeadFromSnapshots(scopeKey, excludeSnapshotId) {
    const items = this.scanSnapshotFilesInScope(scopeKey)
      .filter((x) => x.snapshot.trust_state === 'verified_official' && x.snapshot.identity && x.snapshot.identity.workspace_scope_key === scopeKey)
      .filter((x) => !excludeSnapshotId || x.snapshot.snapshot_id !== excludeSnapshotId)
      .sort((a, b) => {
        const ca = parseIsoMs(a.snapshot.captured_at) || 0;
        const cb = parseIsoMs(b.snapshot.captured_at) || 0;
        if (cb !== ca) return cb - ca;
        return (b.snapshot.local_sequence || 0) - (a.snapshot.local_sequence || 0);
      });
    if (items.length === 0) return null;
    const latest = items[0].snapshot;
    const head = this.makeHead(scopeKey, latest, new Date());
    head.revision_count = items.length;
    head.recovered_from_corruption = true;
    this.appendRevisionLog(scopeKey, {
      event: 'head_rebuilt_from_valid_snapshot',
      snapshot_id: latest.snapshot_id,
      content_hash: latest.content_hash
    });
    return head;
  }

  readHead(scopeKey, options = {}) {
    return this._withLock(() => this._readHeadUnlocked(scopeKey, options));
  }

  _readHeadUnlocked(scopeKey, options = {}) {
    if (!scopeKey || scopeKey === '_unassigned') return null;
    const filePath = this.headFile(scopeKey);
    let parsed = null;
    let rebuiltFromMissing = false;
    if (!fs.existsSync(filePath)) {
      rebuiltFromMissing = true;
    } else {
      parsed = this.readJsonQuarantineOnError(filePath, `${scopeKey}-head`);
    }
    if (!rebuiltFromMissing && parsed && typeof parsed === 'object' && parsed.current_snapshot_id) {
      const state = this.loadState();
      const tombstone = state.unbound_workspaces && state.unbound_workspaces[scopeKey];
      if (tombstone && parsed.unbound_at !== tombstone) {
        parsed = { ...parsed, unbound_at: tombstone };
        try { this.writeHead(scopeKey, parsed); } catch (_) {}
      }
      return parsed;
    }
    const rebuilt = this.rebuildHeadFromSnapshots(scopeKey, options.excludeSnapshotId);
    if (rebuilt) {
      const state = this.loadState();
      const tombstone = state.unbound_workspaces && state.unbound_workspaces[scopeKey];
      if (tombstone) rebuilt.unbound_at = tombstone;
      this.writeHead(scopeKey, rebuilt);
      if (!options.recovering && !options.silentRebuild) {
        state.corrupt_recoveries.push({
          at: nowIso(this.now()),
          file: path.basename(filePath),
          rebuilt_snapshot_id: rebuilt.current_snapshot_id,
          reason: rebuiltFromMissing ? 'head_missing' : 'head_corrupt'
        });
        this.saveState(state);
      }
      return rebuilt;
    }
    return null;
  }

  setEnabled(enabled) {
    return this._withLock(() => {
      const state = this.loadState();
      state.enabled = Boolean(enabled);
      this.saveState(state);
      return { enabled: state.enabled, updatedAt: state.updated_at };
    });
  }

  isEnabled() {
    return Boolean(this.loadState().enabled);
  }

  setActiveWorkspace(scopeKey) {
    return this._withLock(() => {
      const state = this.loadState();
      state.active_workspace_scope_key = scopeKey || null;
      this.saveState(state);
    });
  }

  markAttempt({ ok, errorCategory, at }) {
    return this._withLock(() => {
      const state = this.loadState();
      const ts = nowIso(at || this.now());
      state.last_attempt_at = ts;
      if (ok) {
        state.last_error_category = null;
        state.last_error_at = null;
      } else {
        state.last_error_category = errorCategory || ERROR_CATEGORIES.UNKNOWN;
        state.last_error_at = ts;
      }
      this.saveState(state);
      return state;
    });
  }

  markSuccess({ scopeKey, at }) {
    return this._withLock(() => {
      const state = this.loadState();
      const ts = nowIso(at || this.now());
      state.last_attempt_at = ts;
      state.last_error_category = null;
      state.last_error_at = null;
      if (scopeKey) state.active_workspace_scope_key = scopeKey;
      this.saveState(state);
      if (scopeKey) {
        const head = this._readHeadUnlocked(scopeKey);
        if (head && !head.unbound_at) {
          head.last_success_at = ts;
          head.updated_at = ts;
          this.writeHead(scopeKey, head);
        }
      }
      return state;
    });
  }

  listWorkspaces({ includeUnbound = false } = {}) {
    return this._withLock(() => {
      const scopes = new Set();
      try {
        for (const name of fs.readdirSync(this.headsDir)) {
          if (name.endsWith('.json')) scopes.add(name.replace(/\.json$/, ''));
        }
      } catch (_) {}
      try {
        for (const d of fs.readdirSync(this.snapshotsDir, { withFileTypes: true })) {
          if (!d.isDirectory()) continue;
          if (d.name === '_unassigned') continue;
          scopes.add(d.name);
        }
      } catch (_) {}
      const result = [];
      for (const scopeKey of Array.from(scopes).sort()) {
        const head = this._readHeadUnlocked(scopeKey, { silentRebuild: true });
        if (!head) continue;
        if (!includeUnbound && head.unbound_at) continue;
        result.push(head);
      }
      return result;
    });
  }

  unbindWorkspace(scopeKey, options = {}) {
    return this._withLock(() => {
      if (!scopeKey) {
        return { unbound: false, workspaceScopeKey: null, snapshotsRetained: true, reason: 'scope_required' };
      }
      const now = nowIso(options.now || this.now());
      const state = this.loadState();
      state.unbound_workspaces = { ...(state.unbound_workspaces || {}), [scopeKey]: now };
      if (state.active_workspace_scope_key === scopeKey) state.active_workspace_scope_key = null;
      this.saveState(state);
      const head = this._readHeadUnlocked(scopeKey);
      if (head) {
        head.unbound_at = now;
        head.updated_at = now;
        this.writeHead(scopeKey, head);
      }
      this.appendRevisionLog(scopeKey, { event: 'workspace_unbound', snapshots_retained: true });
      if (options.purge === true) {
        const dir = path.join(this.snapshotsDir, scopeKey);
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
        try { fs.rmSync(this.headFile(scopeKey), { force: true }); } catch (_) {}
      }
      return { unbound: true, workspaceScopeKey: scopeKey, snapshotsRetained: options.purge !== true };
    });
  }

  rebindWorkspace(scopeKey, options = {}) {
    return this._withLock(() => {
      if (!scopeKey) return null;
      const state = this.loadState();
      if (state.unbound_workspaces && Object.prototype.hasOwnProperty.call(state.unbound_workspaces, scopeKey)) {
        const next = { ...state.unbound_workspaces };
        delete next[scopeKey];
        state.unbound_workspaces = next;
        this.saveState(state);
      }
      const head = this._readHeadUnlocked(scopeKey);
      if (!head) return null;
      const now = nowIso(options.now || this.now());
      head.unbound_at = null;
      head.updated_at = now;
      this.writeHead(scopeKey, head);
      this.appendRevisionLog(scopeKey, { event: 'workspace_rebound' });
      return head;
    });
  }

  getRetainedDates(scopeKey) {
    const dates = new Set();
    for (const item of this.scanSnapshotFilesInScope(scopeKey)) {
      for (const b of item.snapshot.daily_buckets || []) dates.add(b.date);
    }
    return Array.from(dates).sort();
  }

  getCurrentView(scopeKey, options = {}) {
    return this._withLock(() => {
      const head = this._readHeadUnlocked(scopeKey);
      if (!head || head.unbound_at) return null;
      const snapshot = this.readSnapshotById(scopeKey, head.current_snapshot_id);
      if (!snapshot) return null;
      const nowMs = (options.now instanceof Date ? options.now : new Date(options.now || this.now())).getTime();
      const threshold = options.staleThresholdMs ?? DEFAULT_STALE_THRESHOLD_MS;
      const lastSuccessMs = parseIsoMs(head.last_success_at);
      const stale = lastSuccessMs === null ? true : nowMs - lastSuccessMs > threshold;
      const state = this.loadState();
      return {
        workspaceScopeKey: scopeKey,
        head,
        snapshot,
        stale,
        staleThresholdMs: threshold,
        lastErrorCategory: state.last_error_category,
        lastErrorAt: state.last_error_at,
        lastAttemptAt: state.last_attempt_at,
        pendingRevision: head.pending_revision || null
      };
    });
  }
}

module.exports = {
  OfficialAccountLedger,
  LEDGER_SCHEMA_VERSION,
  CONTROL_SCHEMA_VERSION,
  DEFAULT_STALE_THRESHOLD_MS,
  CLOCK_SKEW_TOLERANCE_MS,
  CROSS_DEVICE_CONSISTENCY
};