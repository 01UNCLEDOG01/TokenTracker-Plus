'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DEFAULT_LOCK_TIMEOUT_MS = 5000;
const DEFAULT_STALE_LOCK_MS = 30000;
const LOCK_SCHEMA = 'official-account-provenance-lock/v1';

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

function readLockSnapshot(lockPath) {
  try {
    const raw = fs.readFileSync(lockPath, 'utf8');
    let meta = null;
    try { meta = JSON.parse(raw); } catch (_) { meta = null; }
    return { raw, meta };
  } catch (error) {
    if (error && error.code === 'ENOENT') return null;
    return null;
  }
}

function isLockStale(lockPath, staleMs) {
  let stat;
  try {
    stat = fs.statSync(lockPath);
  } catch (error) {
    if (error && error.code === 'ENOENT') return false;
    throw error;
  }
  const ageMs = Date.now() - stat.mtimeMs;
  if (ageMs <= staleMs) return false;
  const snapshot = readLockSnapshot(lockPath);
  if (!snapshot) return false;
  const meta = snapshot.meta;
  // A live same-host holder is never stale just because it paused past the
  // threshold; only reclaim when the holder is provably gone or unverifiable.
  if (meta && Number.isInteger(meta.pid) && meta.hostname === os.hostname()) {
    return !isProcessAlive(meta.pid);
  }
  // Legacy lock metadata without a hostname is assumed local so a live pid is
  // never reclaimed by mistake.
  if (meta && Number.isInteger(meta.pid) && !meta.hostname) {
    return !isProcessAlive(meta.pid);
  }
  return true;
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

function withExclusiveLockSync(lockPath, fn, options = {}) {
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : DEFAULT_LOCK_TIMEOUT_MS;
  const staleMs = Number.isFinite(options.staleMs) ? options.staleMs : DEFAULT_STALE_LOCK_MS;
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const startedAt = Date.now();
  const nonce = crypto.randomBytes(8).toString('hex');
  const payload = JSON.stringify({
    schema_version: LOCK_SCHEMA,
    pid: process.pid,
    hostname: os.hostname(),
    nonce,
    created_at: new Date().toISOString()
  });
  let acquired = false;
  while (!acquired) {
    try {
      const fd = fs.openSync(lockPath, 'wx', 0o600);
      try {
        fs.writeSync(fd, payload);
      } finally {
        fs.closeSync(fd);
      }
      acquired = true;
      break;
    } catch (error) {
      if (error && error.code !== 'EEXIST') throw error;
      const elapsedMs = Date.now() - startedAt;
      if (elapsedMs > timeoutMs) {
        const timeoutError = new Error('provenance_store_lock_timeout');
        timeoutError.code = 'PROVENANCE_STORE_LOCK_TIMEOUT';
        throw timeoutError;
      }
      if (isLockStale(lockPath, staleMs)) {
        const before = readLockSnapshot(lockPath);
        if (before) {
          // Re-check the exact stale lock content before unlinking; if another
          // contender already replaced it with a fresh live lock, leave it be.
          const current = readLockSnapshot(lockPath);
          if (current && current.raw === before.raw && isLockStale(lockPath, staleMs)) {
            try { fs.unlinkSync(lockPath); } catch (_) { /* another process may have removed it */ }
          }
        }
        if (Date.now() - startedAt > timeoutMs) {
          const timeoutError = new Error('provenance_store_lock_timeout');
          timeoutError.code = 'PROVENANCE_STORE_LOCK_TIMEOUT';
          throw timeoutError;
        }
        sleepSync(5);
        continue;
      }
      sleepSync(5);
    }
  }
  try {
    return fn();
  } finally {
    const snapshot = readLockSnapshot(lockPath);
    if (snapshot && snapshot.meta && snapshot.meta.nonce === nonce) {
      try { fs.unlinkSync(lockPath); } catch (_) { /* best-effort lock release */ }
    }
  }
}

function readTextFileNoFollow(filePath) {
  let fd;
  try {
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
    fd = fs.openSync(filePath, flags);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return null;
    // Platforms without O_NOFOLLOW (Windows) reject symlinks after opening
    // and before reading; the opened fd is closed below without returning data.
    if (!fs.constants.O_NOFOLLOW) {
      try {
        fs.readlinkSync(filePath);
        return null;
      } catch (error) {
        if (error && error.code === 'ENOENT') return null;
        if (!error || error.code !== 'EINVAL') {
          if (error && (error.code === 'ENOTDIR' || error.code === 'UNKNOWN')) return null;
          throw error;
        }
      }
    }
    return fs.readFileSync(fd, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') return null;
    if (error && (error.code === 'ELOOP' || error.code === 'ENOTDIR')) return null;
    throw error;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch (_) { /* best-effort */ }
    }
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

function appendJsonlLines(filePath, rows) {
  if (!rows || rows.length === 0) return;
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  let prefix = '';
  // Recover from a writer crash that left a partial trailing line without a
  // newline: start the new append on a fresh line so this and later rows stay
  // parseable while the incomplete line remains ignored.
  let readFd;
  try {
    readFd = fs.openSync(filePath, 'r');
    const stat = fs.fstatSync(readFd);
    if (stat.isFile() && stat.size > 0) {
      const tail = Buffer.alloc(1);
      const bytesRead = fs.readSync(readFd, tail, 0, 1, stat.size - 1);
      if (bytesRead === 1 && tail[0] !== 0x0a) prefix = '\n';
    }
  } catch (error) {
    if (!error || error.code !== 'ENOENT') throw error;
  } finally {
    if (readFd !== undefined) {
      try { fs.closeSync(readFd); } catch (_) { /* best-effort */ }
    }
  }
  const payload = `${prefix}${rows.map((row) => JSON.stringify(row)).join('\n')}\n`;
  let fd;
  try {
    fd = fs.openSync(filePath, 'a', 0o600);
    fs.writeFileSync(fd, payload, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch (_) { /* best-effort */ }
    }
  }
}

module.exports = {
  appendJsonlLines,
  canonicalJson,
  canonicalize,
  parseJsonlText,
  readJsonlFile,
  readTextFileNoFollow,
  sha256Hex,
  sleepSync,
  withExclusiveLockSync,
};