'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { OfficialAccountError, ERROR_CATEGORIES } = require('./errors');
const { normalizeBinding } = require('./binding');
const { writeJsonAtomicSync } = require('../atomic-json');
const { isLockCreateContentionError, unlinkLockFileSync } = require('./append-only-store');
const {
  PROTOCOL_VERSION,
  SNAPSHOT_SCHEMA_VERSION,
  sha256Hex,
  buildSnapshotCore,
  contentHashOf
} = require('./whitelist');

const LEDGER_SCHEMA_VERSION = 'official-account-ledger/v2';
const CONTROL_SCHEMA_VERSION = 'official-account-controls/v1';
const INSTALLATION_SCHEMA_VERSION = 'official-account-installation/v1';
const LOCK_SCHEMA_VERSION = 'official-account-lock/v1';
const DEFAULT_STALE_THRESHOLD_MS = 24 * 60 * 60 * 1000;
// R04: client clock is only a weak ordering hint. Tightened from 5 minutes to
// 1 second so a modestly fast client clock is flagged as suspect rather than
// silently treated as a strictly newer observation.
const CLOCK_SKEW_TOLERANCE_MS = 1000;
const CROSS_DEVICE_CONSISTENCY = 'not_guaranteed_without_server_order';
const LOCK_STALE_MS = 30 * 1000;
const LOCK_WAIT_MS = 15 * 1000;
// Scope keys are generated as 16-char hex hashes or test/legacy workspace_scope_* names.
// Never allow arbitrary property names (including __proto__/constructor/prototype) to
// reach an object-keyed control map.
const SAFE_SCOPE_KEY_RE = /^[A-Za-z0-9_-]{1,128}$/;
const UNSAFE_SCOPE_KEYS = Object.freeze(['__proto__', 'constructor', 'prototype']);
function isSafeScopeKey(value) {
  return typeof value === 'string'
    && SAFE_SCOPE_KEY_RE.test(value)
    && !UNSAFE_SCOPE_KEYS.includes(value);
}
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
    this.installationFile = path.join(this.dataDir, 'installation.json');
    this.lockFile = path.join(this.dataDir, 'ledger.lock');
    this.reclaimLockFile = path.join(this.dataDir, 'ledger.lock.reclaim');
    this.now = options.now || (() => new Date());
    this.atomicWriteJson = options.atomicWriteJson || writeJsonAtomicSync;
    this.lockStaleMs = Number.isFinite(options.lockStaleMs) ? options.lockStaleMs : LOCK_STALE_MS;
    this.lockWaitMs = Number.isFinite(options.lockWaitMs) ? options.lockWaitMs : LOCK_WAIT_MS;
    this.defaultEnabled = options.defaultEnabled !== false;
    this._lockDepth = 0;
    this._lockNonce = null;
    this._lockHostname = os.hostname();
    this._lockPlatform = typeof options.platform === 'string' ? options.platform : process.platform;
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

  _createExclusiveLockFile(filePath, payload) {
    const contents = `${JSON.stringify(payload)}\n`;
    const tmp = `${filePath}.tmp.${process.pid}.${payload.nonce}`;
    let tmpCreated = false;
    try {
      fs.writeFileSync(tmp, contents, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
      tmpCreated = true;
      // Hard-link creation is atomic and fail-if-exists, so the published lock
      // file always contains the complete ownership payload. A contender that
      // observes the file can immediately trust the PID/nonce fields.
      fs.linkSync(tmp, filePath);
    } catch (err) {
      if (err && (err.code === 'EPERM' || err.code === 'EXDEV' || err.code === 'ENOSYS' || err.code === 'EOPNOTSUPP')) {
        // Fallback for filesystems without hard links: wx is still exclusive.
        const fd = fs.openSync(filePath, 'wx', 0o600);
        try {
          fs.writeFileSync(fd, contents, 'utf8');
        } finally {
          fs.closeSync(fd);
        }
        return;
      }
      throw err;
    } finally {
      if (tmpCreated) {
        try { fs.unlinkSync(tmp); } catch (_) {}
      }
    }
  }

  _buildLockPayload(nonce) {
    return {
      schema_version: LOCK_SCHEMA_VERSION,
      pid: process.pid,
      hostname: this._lockHostname,
      createdAt: nowIso(this.now()),
      nonce
    };
  }

  _readLockPayload(filePath) {
    try {
      const raw = fs.readFileSync(filePath, 'utf8');
      if (!raw || !raw.trim()) return { parsed: null, corrupt: true };
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { parsed: null, corrupt: true };
      }
      return { parsed, corrupt: false };
    } catch (err) {
      if (err && err.code === 'ENOENT') return { missing: true, parsed: null, corrupt: false };
      return { parsed: null, corrupt: true };
    }
  }

  _unlinkIfOwned(filePath, nonce) {
    const info = this._readLockPayload(filePath);
    if (info.missing || !info.parsed) return false;
    if (info.parsed.nonce !== nonce || info.parsed.pid !== process.pid) return false;
    return unlinkLockFileSync(filePath, this._lockPlatform);
  }

  _acquireLock() {
    fs.mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    const deadline = Date.now() + this.lockWaitMs;
    const nonce = crypto.randomUUID();
    const payload = this._buildLockPayload(nonce);
    const platform = this._lockPlatform || process.platform;
    let sawExist = false;
    let lastTransientError = null;
    const failTimeout = () => {
      if (!sawExist && lastTransientError) {
        throw new OfficialAccountError(ERROR_CATEGORIES.LEDGER_IO_ERROR, 'Failed to acquire ledger lock', {
          code: String(lastTransientError.code)
        });
      }
      throw new OfficialAccountError(ERROR_CATEGORIES.LEDGER_IO_ERROR, 'Timed out waiting for ledger lock', {
        code: 'LOCK_TIMEOUT'
      });
    };
    for (;;) {
      try {
        this._createExclusiveLockFile(this.lockFile, payload);
        this._lockNonce = nonce;
        return;
      } catch (err) {
        if (!isLockCreateContentionError(err, platform)) {
          throw new OfficialAccountError(ERROR_CATEGORIES.LEDGER_IO_ERROR, 'Failed to acquire ledger lock', {
            code: err && err.code ? String(err.code) : null
          });
        }
        if (err.code === 'EEXIST') {
          sawExist = true;
          lastTransientError = null;
        } else {
          lastTransientError = err;
        }
        if (this._isLockStale()) {
          const reclaimed = this._reclaimStaleLock();
          if (Date.now() > deadline) failTimeout();
          if (!reclaimed) sleepSync(5);
          continue;
        }
        if (Date.now() > deadline) failTimeout();
        sleepSync(5);
      }
    }
  }

  _reclaimStaleLock() {
    // Serialize stale-lock reclamation with a short-lived guard so two
    // contenders cannot both decide the same old lock is stale and both unlink
    // a freshly acquired lock in sequence.
    const guardNonce = crypto.randomUUID();
    try {
      this._createExclusiveLockFile(this.reclaimLockFile, this._buildLockPayload(guardNonce));
    } catch (err) {
      if (err && err.code === 'EEXIST') {
        if (this._isLockStale(this.reclaimLockFile)) {
          const guardInfo = this._readLockPayload(this.reclaimLockFile);
          if (!guardInfo.parsed || this._isLockStale(this.reclaimLockFile)) {
            try { fs.unlinkSync(this.reclaimLockFile); } catch (_) {}
          }
        }
        return false;
      }
      return false;
    }
    try {
      // Revalidate under the reclaim guard: another process may already have
      // replaced the stale lock with a live one.
      if (!this._isLockStale()) return false;
      try {
        fs.unlinkSync(this.lockFile);
      } catch (err) {
        if (!(err && err.code === 'ENOENT')) return false;
      }
      return true;
    } finally {
      this._unlinkIfOwned(this.reclaimLockFile, guardNonce);
    }
  }

  _releaseLock() {
    const nonce = this._lockNonce;
    this._lockNonce = null;
    if (!nonce) return;
    // Ownership-checked release: if this process somehow lost ownership (for
    // example after an OS-level pause or manual recovery), never delete a
    // different process's newer lock.
    this._unlinkIfOwned(this.lockFile, nonce);
  }

  _isLockStale(filePath = this.lockFile) {
    let stat;
    try {
      stat = fs.statSync(filePath);
    } catch (_) {
      return false;
    }
    const ageMs = Date.now() - stat.mtimeMs;
    const info = this._readLockPayload(filePath);
    if (info.missing) return false;
    if (info.corrupt || !info.parsed) {
      // Never treat a partially-written/corrupt lock as stale instantly; a
      // live creator may still be finishing the write on filesystems without
      // hard links.
      return ageMs > this.lockStaleMs;
    }
    const payload = info.parsed;
    if (Number.isInteger(payload.pid) && payload.pid > 0) {
      const sameHost = !payload.hostname || payload.hostname === this._lockHostname;
      if (sameHost) {
        // A live lock holder is never stale merely because it has been running
        // longer than the stale threshold: stealing its lock would allow two
        // live processes to mutate the ledger simultaneously.
        return !isPidAlive(payload.pid);
      }
      // Remote-host locks cannot be PID-checked from here; fall back to age.
      return ageMs > this.lockStaleMs;
    }
    return ageMs > this.lockStaleMs;
  }

  // ---- Persistence helpers ------------------------------------------------

  writeJsonAtomic(filePath, value) {
    // Windows can transiently reject rename-over-existing (EPERM/EBUSY/EACCES)
    // when a concurrent reader (dashboard status GET) or indexer has the
    // target open. Retry briefly; the temp-file + rename itself remains atomic.
    const maxAttempts = 8;
    for (let attempt = 0; ; attempt += 1) {
      try {
        this.atomicWriteJson(filePath, value);
        return;
      } catch (err) {
        if (err instanceof OfficialAccountError) throw err;
        const transient = err && (err.code === 'EPERM' || err.code === 'EBUSY' || err.code === 'EACCES');
        if (transient && attempt < maxAttempts - 1) {
          sleepSync(15 * (attempt + 1));
          continue;
        }
        throw new OfficialAccountError(ERROR_CATEGORIES.LEDGER_IO_ERROR, 'Failed to persist ledger file', {
          code: err && err.code ? String(err.code) : null
        });
      }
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

  defaultState(localInstallationId) {
    return {
      schema_version: LEDGER_SCHEMA_VERSION,
      local_installation_id: localInstallationId || crypto.randomUUID(),
      control_revision: 0,
      sequence: 0,
      enabled: this.defaultEnabled,
      active_workspace_scope_key: null,
      // TT-OAI-V4 W08: the workspace whose official ledger feeds the
      // supplement. Independent of `active_workspace_scope_key` so an automatic
      // workspace switch cannot move the tracked ledger.
      bound_workspace: null,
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
      control_revision: Number.isInteger(state.control_revision) && state.control_revision >= 0
        ? state.control_revision
        : 0,
      local_installation_id: state.local_installation_id,
      enabled: Boolean(state.enabled),
      active_workspace_scope_key: state.active_workspace_scope_key || null,
      bound_workspace: normalizeBinding(state.bound_workspace),
      unbound_workspaces: { ...(state.unbound_workspaces || {}) },
      updated_at: nowIso(this.now())
    };
  }

  _controlRevisionOf(value) {
    return value && Number.isInteger(value.control_revision) && value.control_revision >= 0
      ? value.control_revision
      : 0;
  }

  _isValidControls(value) {
    return Boolean(
      value &&
      typeof value === 'object' &&
      value.schema_version === CONTROL_SCHEMA_VERSION &&
      typeof value.enabled === 'boolean' &&
      typeof value.local_installation_id === 'string' &&
      value.local_installation_id.length > 0 &&
      value.unbound_workspaces &&
      typeof value.unbound_workspaces === 'object' &&
      !Array.isArray(value.unbound_workspaces)
    );
  }

  _readInstallationIdFromFile() {
    if (!fs.existsSync(this.installationFile)) return null;
    const parsed = this.readJsonQuarantineOnError(this.installationFile, 'installation');
    if (parsed && typeof parsed === 'object' && typeof parsed.local_installation_id === 'string' && parsed.local_installation_id.length > 0) {
      return parsed.local_installation_id;
    }
    return null;
  }

  _installationAnchorError() {
    return new OfficialAccountError(ERROR_CATEGORIES.LEDGER_IO_ERROR, 'Failed to persist installation identity anchor', {
      code: 'INSTALLATION_ANCHOR_PERSIST_FAILED'
    });
  }

  _ensureInstallationFile(fallbackId) {
    const existing = this._readInstallationIdFromFile();
    if (existing) return existing;
    const id = typeof fallbackId === 'string' && fallbackId.length > 0 ? fallbackId : crypto.randomUUID();
    const payload = {
      schema_version: INSTALLATION_SCHEMA_VERSION,
      local_installation_id: id,
      created_at: nowIso(this.now())
    };
    const contents = `${JSON.stringify(payload, null, 2)}\n`;
    const tmp = `${this.installationFile}.tmp.${process.pid}.${crypto.randomUUID()}`;
    let createdTarget = false;
    try {
      try {
        fs.writeFileSync(tmp, contents, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
      } catch (err) {
        if (err && err.code === 'EEXIST') {
          const raced = this._readInstallationIdFromFile();
          if (raced) return raced;
        }
        throw this._installationAnchorError();
      }

      let fallbackNeeded = false;
      try {
        // First-writer-wins: an installation identity is never silently replaced.
        fs.linkSync(tmp, this.installationFile);
        return id;
      } catch (err) {
        if (err && err.code === 'EEXIST') {
          const raced = this._readInstallationIdFromFile();
          if (raced) return raced;
          throw this._installationAnchorError();
        }
        if (err && (err.code === 'EPERM' || err.code === 'EXDEV' || err.code === 'ENOSYS' || err.code === 'EOPNOTSUPP' || err.code === 'ENOTSUP')) {
          fallbackNeeded = true;
        } else {
          throw this._installationAnchorError();
        }
      }

      if (!fallbackNeeded) throw this._installationAnchorError();
      // On filesystems where hard links are unavailable, fall back to atomic
      // exclusive write. A partial target must never be treated as an anchor.
      let fd;
      try {
        fd = fs.openSync(this.installationFile, 'wx', 0o600);
        createdTarget = true;
        fs.writeFileSync(fd, contents, 'utf8');
        fs.closeSync(fd);
        fd = undefined;
      } catch (fallbackErr) {
        if (fd !== undefined) {
          try { fs.closeSync(fd); } catch (_) {}
        }
        if (fallbackErr && fallbackErr.code === 'EEXIST') {
          const raced = this._readInstallationIdFromFile();
          if (raced) return raced;
        }
        if (createdTarget) {
          try { fs.unlinkSync(this.installationFile); } catch (_) {}
        }
        throw this._installationAnchorError();
      }

      const persisted = this._readInstallationIdFromFile();
      if (persisted !== id) {
        try { fs.unlinkSync(this.installationFile); } catch (_) {}
        throw this._installationAnchorError();
      }
      return id;
    } finally {
      try { fs.unlinkSync(tmp); } catch (_) {}
    }
  }

  _readParsedFileRaw(filePath, label) {
    if (!fs.existsSync(filePath)) return { existed: false, parsed: null };
    return { existed: true, parsed: this.readJsonQuarantineOnError(filePath, label) };
  }

  loadState() {
    const stateRead = this._readParsedFileRaw(this.stateFile, 'state');
    const controlsRead = this._readParsedFileRaw(this.controlsFile, 'controls');
    const stateExisted = stateRead.existed;
    const controlsExisted = controlsRead.existed;
    const parsedState = stateRead.parsed;
    const parsedControls = controlsRead.parsed;
    const stateValid = Boolean(
      parsedState &&
      typeof parsedState === 'object' &&
      parsedState.schema_version === LEDGER_SCHEMA_VERSION
    );
    const controlsValid = this._isValidControls(parsedControls);

    // Installation identity is anchored separately so corrupting or losing
    // either control/state file cannot silently change the local ledger scope.
    const anchorId = this._readInstallationIdFromFile();
    const fallbackId = (stateValid && typeof parsedState.local_installation_id === 'string' && parsedState.local_installation_id)
      || (controlsValid && parsedControls.local_installation_id)
      || null;
    const installationId = this._ensureInstallationFile(anchorId || fallbackId || undefined);

    const state = stateValid
      ? {
          ...parsedState,
          local_installation_id: installationId,
          unbound_workspaces: parsedState.unbound_workspaces && typeof parsedState.unbound_workspaces === 'object'
            ? { ...parsedState.unbound_workspaces }
            : {},
          corrupt_recoveries: Array.isArray(parsedState.corrupt_recoveries) ? parsedState.corrupt_recoveries : []
        }
      : this.defaultState(installationId);
    state.local_installation_id = installationId;

    // Canonical control source with monotonic revision semantics:
    //  - both valid: higher control_revision wins; equal revisions prefer the
    //    controls mirror as the canonical control record;
    //  - one valid: that file is the recovery source;
    //  - none valid but files existed: fail closed (disabled, no unbinds lost
    //    from memory, installation identity still preserved by anchor file).
    let controlSource = null;
    if (controlsValid && stateValid) {
      const controlsRev = this._controlRevisionOf(parsedControls);
      const stateRev = this._controlRevisionOf(parsedState);
      controlSource = controlsRev >= stateRev ? parsedControls : parsedState;
    } else if (controlsValid) {
      controlSource = parsedControls;
    } else if (stateValid) {
      controlSource = parsedState;
    }

    if (controlSource) {
      if (typeof controlSource.enabled === 'boolean') state.enabled = controlSource.enabled;
      if (typeof controlSource.active_workspace_scope_key === 'string' || controlSource.active_workspace_scope_key === null) {
        state.active_workspace_scope_key = controlSource.active_workspace_scope_key || null;
      }
      if (controlSource.unbound_workspaces && typeof controlSource.unbound_workspaces === 'object') {
        state.unbound_workspaces = { ...controlSource.unbound_workspaces };
      }
      if (Object.prototype.hasOwnProperty.call(controlSource, 'bound_workspace')) {
        // A binding is user intent, so it lives with the other controls and is
        // recovered from the higher-revision source like `enabled` is.
        state.bound_workspace = normalizeBinding(controlSource.bound_workspace);
      }
      state.control_revision = Math.max(
        controlsValid ? this._controlRevisionOf(parsedControls) : 0,
        stateValid ? this._controlRevisionOf(parsedState) : 0
      );
    } else if (stateExisted || controlsExisted) {
      state.enabled = false;
      state.unbound_workspaces = {};
      state.active_workspace_scope_key = null;
      state.control_revision = 0;
    }
    if (typeof state.sequence !== 'number' || !Number.isInteger(state.sequence) || state.sequence < 0) state.sequence = 0;

    const stateRepairNeeded = Boolean(
      stateValid &&
      controlsValid &&
      this._controlRevisionOf(parsedState) !== this._controlRevisionOf(parsedControls)
    ) || Boolean(stateValid && this._controlRevisionOf(parsedState) < state.control_revision);
    const controlsRepairNeeded = Boolean(
      stateValid && (
        !controlsValid ||
        this._controlRevisionOf(parsedControls) !== state.control_revision ||
        Boolean(parsedControls && parsedControls.enabled !== state.enabled) ||
        Boolean(parsedControls && parsedControls.local_installation_id !== state.local_installation_id)
      )
    );

    if (stateValid) {
      if (stateRepairNeeded) {
        try { this.writeJsonAtomic(this.stateFile, { ...state, updated_at: nowIso(this.now()) }); } catch (_) {}
      }
      if (controlsRepairNeeded) {
        try { this.writeJsonAtomic(this.controlsFile, this.controlsFromState(state)); } catch (_) {}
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
    try {
      this.writeJsonAtomic(this.controlsFile, this.controlsFromState(state));
      this.writeJsonAtomic(this.stateFile, { ...state, updated_at: nowIso(this.now()) });
    } catch (_) {
      // Readability/consistency still holds in-memory; a later mutation retries.
    }
    return state;
  }

  saveState(state) {
    state.updated_at = nowIso(this.now());
    // The installation anchor is authoritative; never allow a stale control
    // copy to change installation identity.
    state.local_installation_id = this._ensureInstallationFile(state.local_installation_id || undefined);
    let diskControls = null;
    try {
      if (fs.existsSync(this.controlsFile)) {
        const raw = fs.readFileSync(this.controlsFile, 'utf8');
        const parsed = JSON.parse(raw);
        if (this._isValidControls(parsed)) diskControls = parsed;
      }
    } catch (_) {
      diskControls = null;
    }
    const currentRev = this._controlRevisionOf(state);
    const diskRev = diskControls ? this._controlRevisionOf(diskControls) : -1;
    if (diskRev > currentRev) {
      throw new OfficialAccountError(ERROR_CATEGORIES.LEDGER_IO_ERROR, 'Refusing to overwrite newer control state', {
        code: 'CONTROL_STATE_CONFLICT'
      });
    }
    state.control_revision = Math.max(currentRev, diskRev) + 1;
    // Write controls first: if the process crashes or the state write fails,
    // the higher-revision controls file still wins on recovery and disabled /
    // unbound state is never resurrected by an older state snapshot.
    this.writeJsonAtomic(this.controlsFile, this.controlsFromState(state));
    this.writeJsonAtomic(this.stateFile, state);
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
    // P1-02: control state is authoritative at commit time under the ledger
    // lock. A read started before a cross-process disable/unbind must not
    // commit a new snapshot, change a head, or claim attribution afterwards.
    if (!state.enabled) {
      return {
        status: 'disabled',
        headChanged: false,
        snapshotId: null,
        contentHash: null,
        workspaceScopeKey: null,
        reason: 'disabled_control_state'
      };
    }
    if (scopeKey && state.unbound_workspaces && Object.prototype.hasOwnProperty.call(state.unbound_workspaces, scopeKey)) {
      this.appendRevisionLog(scopeKey, {
        event: 'snapshot_ignored_workspace_unbound',
        snapshot_id: null,
        content_hash: null,
        head_changed: false
      });
      return {
        status: 'unbound_ignored',
        headChanged: false,
        snapshotId: null,
        contentHash: null,
        workspaceScopeKey: scopeKey,
        reason: 'workspace_unbound_explicit_rebind_required'
      };
    }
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

  /**
   * TT-OAI-V4 W08: persist which official workspace this installation tracks.
   * Unlike `setActiveWorkspace` this is never written by the sync loop.
   */
  setBoundWorkspace(binding) {
    return this._withLock(() => {
      const state = this.loadState();
      state.bound_workspace = normalizeBinding(binding);
      this.saveState(state);
      return state.bound_workspace;
    });
  }

  getBoundWorkspace() {
    return normalizeBinding(this.loadState().bound_workspace);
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
      const scopeUnbound = Boolean(
        scopeKey && state.unbound_workspaces &&
        Object.prototype.hasOwnProperty.call(state.unbound_workspaces, scopeKey)
      );
      const scopeUsable = Boolean(scopeKey && state.enabled && !scopeUnbound);
      state.last_attempt_at = ts;
      state.last_error_category = null;
      state.last_error_at = null;
      if (scopeUsable) state.active_workspace_scope_key = scopeKey;
      this.saveState(state);
      if (scopeUsable) {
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
      const state = this.loadState();
      const unbound = state.unbound_workspaces || {};
      for (const scopeKey of Array.from(scopes).sort()) {
        if (Object.prototype.hasOwnProperty.call(unbound, scopeKey)) {
          if (!includeUnbound) continue;
          const head = this._readHeadUnlocked(scopeKey, { silentRebuild: true });
          result.push(head && head.unbound_at
            ? head
            : {
                schema_version: LEDGER_SCHEMA_VERSION,
                workspace_scope_key: scopeKey,
                current_snapshot_id: head ? head.current_snapshot_id : null,
                unbound_at: unbound[scopeKey],
                revision_count: head ? head.revision_count : 0,
                tombstone_source: 'control_state'
              });
          continue;
        }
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
      if (!isSafeScopeKey(scopeKey)) {
        return { unbound: false, workspaceScopeKey: null, snapshotsRetained: true, reason: 'scope_invalid' };
      }
      const now = nowIso(options.now || this.now());
      const state = this.loadState();
      const unboundEntries = Object.entries(state.unbound_workspaces || {}).filter(([key]) => key !== scopeKey);
      unboundEntries.push([scopeKey, now]);
      state.unbound_workspaces = Object.fromEntries(unboundEntries);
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
      if (!scopeKey || !isSafeScopeKey(scopeKey)) return null;
      const state = this.loadState();
      if (state.unbound_workspaces && Object.prototype.hasOwnProperty.call(state.unbound_workspaces, scopeKey)) {
        state.unbound_workspaces = Object.fromEntries(
          Object.entries(state.unbound_workspaces).filter(([key]) => key !== scopeKey)
        );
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
      const state = this.loadState();
      if (state.unbound_workspaces && Object.prototype.hasOwnProperty.call(state.unbound_workspaces, scopeKey)) {
        return null;
      }
      const head = this._readHeadUnlocked(scopeKey);
      if (!head || head.unbound_at) return null;
      const snapshot = this.readSnapshotById(scopeKey, head.current_snapshot_id);
      if (!snapshot) return null;
      const nowMs = (options.now instanceof Date ? options.now : new Date(options.now || this.now())).getTime();
      const threshold = options.staleThresholdMs ?? DEFAULT_STALE_THRESHOLD_MS;
      const lastSuccessMs = parseIsoMs(head.last_success_at);
      const stale = lastSuccessMs === null ? true : nowMs - lastSuccessMs > threshold;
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