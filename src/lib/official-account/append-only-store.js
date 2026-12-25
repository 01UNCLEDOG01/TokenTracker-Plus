'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DEFAULT_LOCK_TIMEOUT_MS = 5000;
const DEFAULT_STALE_LOCK_MS = 30000;
const LOCK_SCHEMA = 'official-account-provenance-lock/v1';
const LOCK_GUARD_SCHEMA = 'official-account-provenance-lock-guard/v1';
const UNSAFE_PATH_CODE = 'PROVENANCE_STORE_UNSAFE_PATH';
const WINDOWS_TRANSIENT_LOCK_ERROR_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);

function isTransientWindowsLockError(error, platform = process.platform) {
  return platform === 'win32'
    && Boolean(error && WINDOWS_TRANSIENT_LOCK_ERROR_CODES.has(error.code));
}

function isLockCreateContentionError(error, platform = process.platform) {
  if (!error) return false;
  if (error.code === 'EEXIST') return true;
  return isTransientWindowsLockError(error, platform);
}

function unlinkLockFileSync(filePath, platform = process.platform) {
  const maxAttempts = platform === 'win32' ? 5 : 1;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      fs.unlinkSync(filePath);
      return true;
    } catch (error) {
      if (error && error.code === 'ENOENT') return true;
      if (attempt < maxAttempts - 1 && isTransientWindowsLockError(error, platform)) {
        sleepSync(5 * (attempt + 1));
        continue;
      }
      return false;
    }
  }
  return false;
}

function sleepSync(ms) {
  const buffer = new SharedArrayBuffer(4);
  Atomics.wait(new Int32Array(buffer), 0, 0, ms);
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return Boolean(error && error.code === 'EPERM');
  }
}

function unsafePathError(reason) {
  const error = new Error(`provenance_store_unsafe_path:${reason}`);
  error.code = UNSAFE_PATH_CODE;
  return error;
}

function sameFileIdentity(openedStat, onDiskStat) {
  if (!openedStat || !onDiskStat) return false;
  if (!openedStat.isFile() || !onDiskStat.isFile() || onDiskStat.isSymbolicLink()) return false;
  if (openedStat.dev !== onDiskStat.dev || openedStat.ino !== onDiskStat.ino) return false;
  // A filesystem that reports no inode identity cannot prove that the opened
  // descriptor and the current path still refer to the same file. Fail closed.
  if (openedStat.ino === 0n && onDiskStat.ino === 0n) return false;
  return true;
}

/**
 * Open a path without following a symlink and prove (via bigint dev/ino) that
 * the opened descriptor is the regular file currently named by filePath.
 * On Windows O_NOFOLLOW is unavailable, so the post-open lstat identity check
 * is what prevents an opened symlink/reparse-point target from being trusted.
 */
function openVerifiedRegularFile(filePath, flags, mode) {
  let fd;
  try {
    fd = mode === undefined ? fs.openSync(filePath, flags) : fs.openSync(filePath, flags, mode);
    const openedStat = fs.fstatSync(fd, { bigint: true });
    if (!openedStat.isFile()) throw unsafePathError('not_regular_file');
    const onDiskStat = fs.lstatSync(filePath, { bigint: true });
    if (!sameFileIdentity(openedStat, onDiskStat)) throw unsafePathError('identity_mismatch_or_symlink');
    return { fd, stat: openedStat };
  } catch (error) {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch (_) { /* best-effort */ }
    }
    throw error;
  }
}

function closeFdQuietly(fd) {
  if (fd === undefined) return;
  try { fs.closeSync(fd); } catch (_) { /* best-effort */ }
}

function readLockSnapshot(lockPath) {
  let opened;
  try {
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
    opened = openVerifiedRegularFile(lockPath, flags);
    const raw = fs.readFileSync(opened.fd, 'utf8');
    let meta = null;
    try { meta = JSON.parse(raw); } catch (_) { meta = null; }
    return {
      raw,
      meta,
      mtimeMs: Number(opened.stat.mtimeMs),
      dev: opened.stat.dev,
      ino: opened.stat.ino,
    };
  } catch (_) {
    // Missing, symlinked, replaced or unreadable lock paths are not inspected
    // or followed. A live lock is therefore never deleted through a link.
    return null;
  } finally {
    if (opened) closeFdQuietly(opened.fd);
  }
}

function isLockSnapshotStale(snapshot, staleMs) {
  if (!snapshot) return false;
  const meta = snapshot.meta;
  if (meta && Number.isInteger(meta.pid)) {
    if (meta.hostname === os.hostname() || !meta.hostname) {
      // Same-host (or legacy host-less) lock: an alive pid is never stolen,
      // even when a long-running sync exceeds staleMs. A dead pid is safe to
      // reclaim immediately so a crash does not stall the next writer for the
      // entire stale threshold.
      return !isProcessAlive(meta.pid);
    }
    return Date.now() - snapshot.mtimeMs > staleMs;
  }
  // Empty/malformed lock left by a crash between create and write: only age
  // can establish staleness.
  return Date.now() - snapshot.mtimeMs > staleMs;
}

function sha256Hex(value) {
  return crypto.createHash('sha256').update(String(value), 'utf8').digest('hex');
}

function canonicalize(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(canonicalize);
  const result = {};
  for (const key of Object.keys(value).sort()) {
    const item = value[key];
    if (item === undefined) continue;
    result[key] = canonicalize(item);
  }
  return result;
}

function canonicalJson(value) {
  return JSON.stringify(canonicalize(value));
}

function tryCreateExclusiveLockFile(filePath, payload, platform = process.platform) {
  let fd;
  try {
    fd = fs.openSync(filePath, 'wx', 0o600);
  } catch (error) {
    if (isLockCreateContentionError(error, platform)) {
      return { acquired: false, error };
    }
    throw error;
  }
  try {
    fs.writeSync(fd, payload);
    fs.fsyncSync(fd);
    return { acquired: true, error: null };
  } finally {
    closeFdQuietly(fd);
  }
}

function buildLockPayload(schema, nonce) {
  return JSON.stringify({
    schema_version: schema,
    pid: process.pid,
    hostname: os.hostname(),
    nonce,
    created_at: new Date().toISOString(),
  });
}

/**
 * Move a stale lock out of the way atomically. Renaming is the ownership
 * transition: only the mover may delete the quarantined inode, so a concurrent
 * reclaimer can never unlink a replacement lock installed after the stale one
 * was removed. If the moved file no longer matches the expected stale content
 * (a racer replaced it between inspection and rename), restore it on a
 * best-effort basis instead of deleting a live lock.
 */
function quarantineStaleLock(lockPath, expectedSnapshot) {
  const quarantinePath = `${lockPath}.stale.${process.pid}.${crypto.randomBytes(6).toString('hex')}`;
  try {
    fs.renameSync(lockPath, quarantinePath);
  } catch (_) {
    return false;
  }
  const moved = readLockSnapshot(quarantinePath);
  const sameContent = Boolean(moved && expectedSnapshot && moved.raw === expectedSnapshot.raw);
  if (!sameContent) {
    let restored = false;
    try {
      fs.linkSync(quarantinePath, lockPath);
      restored = true;
    } catch (_) {
      try {
        fs.copyFileSync(quarantinePath, lockPath, fs.constants.COPYFILE_EXCL);
        restored = true;
      } catch (_) { /* destination already exists or restore unsupported */ }
    }
    if (restored) {
      try { fs.unlinkSync(quarantinePath); } catch (_) { /* best-effort */ }
    } else {
      try { fs.unlinkSync(quarantinePath); } catch (_) { /* best-effort */ }
    }
    return false;
  }
  try { fs.unlinkSync(quarantinePath); } catch (_) { /* best-effort */ }
  return true;
}

function acquireReclaimGuard(guardPath, staleMs, timeoutMs, platform = process.platform) {
  const nonce = crypto.randomBytes(8).toString('hex');
  const payload = buildLockPayload(LOCK_GUARD_SCHEMA, nonce);
  const deadline = Date.now() + Math.max(0, timeoutMs);
  while (true) {
    if (tryCreateExclusiveLockFile(guardPath, payload, platform).acquired) return nonce;
    const snapshot = readLockSnapshot(guardPath);
    if (snapshot && isLockSnapshotStale(snapshot, staleMs)) {
      // A crashed reclaimer can leave its short-lived guard behind. Recover it
      // with the same atomic quarantine protocol so it cannot permanently clog
      // future reclaim attempts, while respecting the deadline if quarantine fails.
      const quarantined = quarantineStaleLock(guardPath, snapshot);
      if (Date.now() >= deadline) return null;
      if (!quarantined) sleepSync(5);
      continue;
    }
    if (Date.now() >= deadline) return null;
    sleepSync(5);
  }
}

function releaseReclaimGuard(guardPath, nonce, platform = process.platform) {
  if (!nonce) return;
  const snapshot = readLockSnapshot(guardPath);
  if (snapshot && snapshot.meta && snapshot.meta.nonce === nonce) {
    unlinkLockFileSync(guardPath, platform);
  }
}

function withExclusiveLockSync(lockPath, fn, options = {}) {
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : DEFAULT_LOCK_TIMEOUT_MS;
  const staleMs = Number.isFinite(options.staleMs) ? options.staleMs : DEFAULT_STALE_LOCK_MS;
  const platform = typeof options.platform === 'string' ? options.platform : process.platform;
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const startedAt = Date.now();
  const nonce = crypto.randomBytes(8).toString('hex');
  const payload = buildLockPayload(LOCK_SCHEMA, nonce);
  const guardPath = `${lockPath}.reclaim`;
  const timeoutError = () => {
    const error = new Error('provenance_store_lock_timeout');
    error.code = 'PROVENANCE_STORE_LOCK_TIMEOUT';
    return error;
  };
  let acquired = false;
  let sawExist = false;
  let lastTransientError = null;
  const failTimeout = () => {
    if (!sawExist && lastTransientError) throw lastTransientError;
    throw timeoutError();
  };
  while (!acquired) {
    const attempt = tryCreateExclusiveLockFile(lockPath, payload, platform);
    if (attempt.acquired) {
      acquired = true;
      break;
    }
    if (attempt.error && attempt.error.code === 'EEXIST') {
      sawExist = true;
      lastTransientError = null;
    } else if (isTransientWindowsLockError(attempt.error, platform)) {
      lastTransientError = attempt.error;
    }
    if (Date.now() - startedAt > timeoutMs) failTimeout();
    const snapshot = readLockSnapshot(lockPath);
    if (snapshot && isLockSnapshotStale(snapshot, staleMs)) {
      const remainingMs = Math.max(1, timeoutMs - (Date.now() - startedAt));
      const guardNonce = acquireReclaimGuard(guardPath, staleMs, Math.min(remainingMs, 1000), platform);
      if (guardNonce) {
        try {
          // Re-check under the guard: another reclaimer may have already
          // replaced the stale lock with a fresh live lease.
          const freshSnapshot = readLockSnapshot(lockPath);
          if (freshSnapshot && isLockSnapshotStale(freshSnapshot, staleMs)) {
            quarantineStaleLock(lockPath, freshSnapshot);
          }
        } finally {
          releaseReclaimGuard(guardPath, guardNonce, platform);
        }
      }
      if (Date.now() - startedAt > timeoutMs) failTimeout();
      sleepSync(5);
      continue;
    }
    sleepSync(5);
  }
  try {
    return fn();
  } finally {
    // Serialize token validation + unlink with stale reclaimers so this owner
    // can never delete a replacement lock or be deleted mid-release.
    const guardNonce = acquireReclaimGuard(
      guardPath,
      staleMs,
      Math.min(1000, Math.max(50, timeoutMs)),
      platform,
    );
    try {
      const snapshot = readLockSnapshot(lockPath);
      if (snapshot && snapshot.meta && snapshot.meta.nonce === nonce) {
        unlinkLockFileSync(lockPath, platform);
      }
    } finally {
      if (guardNonce) releaseReclaimGuard(guardPath, guardNonce, platform);
    }
  }
}

function readTextFileNoFollow(filePath) {
  let opened;
  try {
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
    opened = openVerifiedRegularFile(filePath, flags);
    return fs.readFileSync(opened.fd, 'utf8');
  } catch (error) {
    // Safe degradation: an absent, symlinked, replaced or unreadable file is
    // treated as "no trustworthy contents" (null), never as a partial read of
    // a link target or as a crash that aborts local sync.
    if (error && (typeof error.code === 'string' || error.code === UNSAFE_PATH_CODE)) return null;
    throw error;
  } finally {
    if (opened) closeFdQuietly(opened.fd);
  }
}

function parseJsonlText(text) {
  const rows = [];
  if (!text) return rows;
  const lines = text.split('\n');
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) rows.push(parsed);
    } catch (_) {
      // Ignore a malformed trailing line left by an interrupted writer; the
      // next append starts on a fresh line. Valid earlier rows stay readable.
    }
  }
  return rows;
}

function readJsonlFile(filePath) {
  return parseJsonlText(readTextFileNoFollow(filePath));
}

function openForAppendVerified(filePath) {
  const noFollow = fs.constants.O_NOFOLLOW || 0;
  const appendFlags = fs.constants.O_RDWR | fs.constants.O_APPEND | noFollow;
  try {
    return openVerifiedRegularFile(filePath, appendFlags);
  } catch (error) {
    if (!error || error.code !== 'ENOENT') throw error;
  }
  // Create-if-absent is atomic (O_EXCL). If another writer won the race, open
  // and verify the existing regular file instead of following a link.
  try {
    return openVerifiedRegularFile(
      filePath,
      appendFlags | fs.constants.O_CREAT | fs.constants.O_EXCL,
      0o600,
    );
  } catch (error) {
    if (error && error.code === 'EEXIST') {
      return openVerifiedRegularFile(filePath, appendFlags);
    }
    throw error;
  }
}

function appendJsonlLines(filePath, rows) {
  if (!rows || rows.length === 0) return;
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  let opened;
  try {
    // The same verified descriptor is used to inspect the tail and append, so
    // the read path and write path cannot disagree about which file (or link
    // target) is being modified.
    opened = openForAppendVerified(filePath);
    const { fd, stat } = opened;
    let prefix = '';
    // Recover from a writer crash that left a partial trailing line without a
    // newline: start the new append on a fresh line so this and later rows stay
    // parseable while the incomplete line remains ignored.
    if (stat.size > 0n) {
      const tail = Buffer.alloc(1);
      const bytesRead = fs.readSync(fd, tail, 0, 1, Number(stat.size - 1n));
      if (bytesRead === 1 && tail[0] !== 0x0a) prefix = '\n';
    }
    const payload = `${prefix}${rows.map((row) => JSON.stringify(row)).join('\n')}\n`;
    fs.writeFileSync(fd, payload, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    if (opened) closeFdQuietly(opened.fd);
  }
}

module.exports = {
  appendJsonlLines,
  canonicalJson,
  canonicalize,
  isLockCreateContentionError,
  unlinkLockFileSync,
  parseJsonlText,
  readJsonlFile,
  readTextFileNoFollow,
  sha256Hex,
  sleepSync,
  withExclusiveLockSync,
};