'use strict';

/**
 * TT-OAI-V3 W08/W09: isolated historical provenance backfill research helper.
 *
 * This helper NEVER touches the live queue / cursor / sync state files. All
 * replay happens in a staging directory; only the provenance-specific files
 * (session-provenance.jsonl, codex-provenance-usage.jsonl,
 * provider-profile-snapshots.jsonl) are candidates for copy-back when
 * `apply === true`.
 *
 * W09 hardening:
 *   - staging is committed under an exclusive backfill lock plus each target
 *     store's own append lock, in deterministic lock order;
 *   - target files are read/updated through verified regular-file descriptors
 *     and their dev/ino/size/mtime/hash identity must be unchanged before and
 *     after the transaction;
 *   - all target files are preflighted as one append transaction; if any append
 *     fails, already-appended targets are truncated/removed back to baseline;
 *   - immutable provenance conflicts abort before any live target is touched.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const { parseRolloutIncremental } = require('../rollout');
const { createCodexProvenanceCapture } = require('../codex-provenance-capture');
const { sha256Hex, withExclusiveLockSync } = require('./append-only-store');

const PROVENANCE_TARGET_FILES = [
  'session-provenance.jsonl',
  'codex-provenance-usage.jsonl',
  'provider-profile-snapshots.jsonl'
];
const PENDING_OUTBOX = 'provenance-capture-pending.json';
const BACKFILL_LOCK_FILE = 'provenance-backfill.lock';

// W10 hardening: hashes are taken from a single opened descriptor instead of a
// separate "exists?" check followed by a path re-read, so the bytes hashed are
// always the bytes of the file that was actually inspected (no TOCTOU window).
function hashFileOrNull(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return null;
    return sha256Hex(fs.readFileSync(fd));
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw err;
  } finally {
    if (fd !== undefined && fd !== null) closeFdQuietly(fd);
  }
}

function hashDirectoryOrNull(dirPath) {
  try {
    const entries = fs.readdirSync(dirPath).sort();
    return sha256Hex(entries.join('\n'));
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) return null;
    throw err;
  }
}

function fileSha256(filePath) {
  if (!filePath) return null;
  try {
    return hashFileOrNull(filePath);
  } catch (_) {
    return null;
  }
}

function snapshotFileHashes(filePaths, dataDir = null) {
  const out = {};
  for (const p of filePaths || []) {
    const abs = path.resolve(p);
    out[abs] = hashFileOrNull(abs);
  }
  if (dataDir) {
    for (const name of ['state.json', 'controls.json', 'installation.json', 'heads', 'snapshots', 'revisions']) {
      const abs = path.join(dataDir, name);
      const dirHash = hashDirectoryOrNull(abs);
      if (dirHash !== null) {
        out[`dir:${abs}`] = dirHash;
        continue;
      }
      const fileHash = hashFileOrNull(abs);
      if (fileHash !== null) out[abs] = fileHash;
    }
  }
  return out;
}

function closeFdQuietly(fd) {
  if (fd === undefined || fd === null) return;
  try { fs.closeSync(fd); } catch (_) { /* best-effort */ }
}

function openVerifiedRegularFile(filePath, flags, mode) {
  let fd;
  try {
    fd = mode === undefined ? fs.openSync(filePath, flags) : fs.openSync(filePath, flags, mode);
    const opened = fs.fstatSync(fd, { bigint: true });
    if (!opened.isFile()) throw new Error('provenance_target_not_regular_file');
    const onDisk = fs.lstatSync(filePath, { bigint: true });
    if (onDisk.isSymbolicLink() || !onDisk.isFile()) throw new Error('provenance_target_symlink_or_non_file');
    if (opened.dev !== onDisk.dev || opened.ino !== onDisk.ino) throw new Error('provenance_target_identity_mismatch');
    if (opened.ino === 0n && onDisk.ino === 0n) throw new Error('provenance_target_inode_unavailable');
    return { fd, stat: opened };
  } catch (error) {
    closeFdQuietly(fd);
    throw error;
  }
}

function splitLines(raw) {
  return String(raw || '').split('\n').filter((line) => line.trim());
}

function readVerifiedTarget(filePath) {
  let st;
  try {
    st = fs.lstatSync(filePath, { bigint: true });
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      return {
        exists: false,
        dev: null,
        ino: null,
        size: 0n,
        mtimeNs: null,
        sha256: null,
        raw: '',
        lines: []
      };
    }
    throw error;
  }
  if (st.isSymbolicLink()) throw new Error('provenance_target_unsafe_symlink');
  if (!st.isFile()) throw new Error('provenance_target_not_regular_file');
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
  let opened;
  try {
    opened = openVerifiedRegularFile(filePath, flags);
    const raw = fs.readFileSync(opened.fd, 'utf8');
    const finalStat = fs.fstatSync(opened.fd, { bigint: true });
    return {
      exists: true,
      dev: finalStat.dev,
      ino: finalStat.ino,
      size: finalStat.size,
      mtimeNs: finalStat.mtimeNs,
      sha256: sha256Hex(raw),
      raw,
      lines: splitLines(raw)
    };
  } finally {
    if (opened) closeFdQuietly(opened.fd);
  }
}

function reportableIdentity(target) {
  if (!target || !target.exists) return { exists: false, dev: null, ino: null, size: '0', mtime_ns: null, sha256: null };
  return {
    exists: true,
    dev: String(target.dev),
    ino: String(target.ino),
    size: String(target.size),
    mtime_ns: String(target.mtimeNs),
    sha256: target.sha256 || null
  };
}

function sameTargetIdentity(a, b) {
  if (!a || !b) return false;
  if (Boolean(a.exists) !== Boolean(b.exists)) return false;
  if (!a.exists) return true;
  return String(a.dev) === String(b.dev)
    && String(a.ino) === String(b.ino)
    && String(a.size) === String(b.size)
    && String(a.mtimeNs) === String(b.mtimeNs)
    && a.sha256 === b.sha256;
}

function copyProvenanceState(sourceDir, stagingDir) {
  fs.mkdirSync(stagingDir, { recursive: true, mode: 0o700 });
  for (const name of [...PROVENANCE_TARGET_FILES, PENDING_OUTBOX]) {
    const src = path.join(sourceDir, name);
    if (!fs.existsSync(src)) continue;
    const st = fs.lstatSync(src);
    if (st.isSymbolicLink() || !st.isFile()) throw new Error(`provenance_target_unsafe_path:${name}`);
    fs.copyFileSync(src, path.join(stagingDir, name));
  }
}

function readRawJsonlLines(filePath) {
  if (!fs.existsSync(filePath)) return [];
  return fs.readFileSync(filePath, 'utf8').split('\n').filter((line) => line.trim());
}

function baselineTargetForCopy(sourceDir, stagingDir, name) {
  const sourcePath = path.join(sourceDir, name);
  const baseline = readVerifiedTarget(sourcePath);
  const stagedPath = path.join(stagingDir, name);
  if (baseline.exists) {
    const staged = readVerifiedTarget(stagedPath);
    if (!staged.exists || staged.sha256 !== baseline.sha256) throw new Error('staging_copy_identity_mismatch');
  }
  return baseline;
}

function appendTextForDelta(baseline, newLines) {
  if (!newLines || newLines.length === 0) return '';
  const prefix = baseline.raw && !baseline.raw.endsWith('\n') ? '\n' : '';
  return `${prefix}${newLines.join('\n')}\n`;
}

/**
 * Append new JSONL lines to one target under verified file identity checks.
 * Exported so transaction/rollback tests can inject an append failure.
 */
function appendVerifiedTarget({ filePath, baseline, newLines }) {
  const text = appendTextForDelta(baseline, newLines);
  if (!text) return { appended: 0, text: '', sha256: baseline.sha256 };
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  let opened;
  try {
    if (baseline.exists) {
      const flags = fs.constants.O_WRONLY | fs.constants.O_APPEND | (fs.constants.O_NOFOLLOW || 0);
      opened = openVerifiedRegularFile(filePath, flags);
      if (opened.stat.dev !== baseline.dev || opened.stat.ino !== baseline.ino) {
        throw new Error('provenance_target_identity_changed');
      }
    } else {
      const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL
        | (fs.constants.O_NOFOLLOW || 0);
      try {
        opened = openVerifiedRegularFile(filePath, flags, 0o600);
      } catch (error) {
        if (error && error.code === 'EEXIST') throw new Error('provenance_target_created_concurrently');
        throw error;
      }
    }
    fs.writeFileSync(opened.fd, text, 'utf8');
    fs.fsyncSync(opened.fd);
    const after = fs.fstatSync(opened.fd, { bigint: true });
    return {
      appended: newLines.length,
      text,
      dev: after.dev,
      ino: after.ino,
      size: after.size,
      mtimeNs: after.mtimeNs,
      sha256: sha256Hex(baseline.raw + text)
    };
  } finally {
    if (opened) closeFdQuietly(opened.fd);
  }
}

function rollbackAppendedTarget({ filePath, baseline, written }) {
  if (!written || !written.appended) return;
  let st;
  try {
    st = fs.lstatSync(filePath, { bigint: true });
  } catch (error) {
    if (!baseline.exists && error && error.code === 'ENOENT') return;
    throw error;
  }
  if (st.isSymbolicLink() || !st.isFile()) throw new Error('rollback_target_unsafe_path');
  if (!baseline.exists) {
    if (st.dev !== written.dev || st.ino !== written.ino) throw new Error('rollback_target_identity_changed');
    fs.unlinkSync(filePath);
    return;
  }
  if (st.dev !== baseline.dev || st.ino !== baseline.ino) throw new Error('rollback_target_identity_changed');
  const flags = fs.constants.O_RDWR | (fs.constants.O_NOFOLLOW || 0);
  const opened = openVerifiedRegularFile(filePath, flags);
  try {
    const current = fs.fstatSync(opened.fd, { bigint: true });
    if (current.dev !== baseline.dev || current.ino !== baseline.ino) {
      throw new Error('rollback_target_identity_changed');
    }
    if (current.size < baseline.size) throw new Error('rollback_target_truncated_externally');
    fs.ftruncateSync(opened.fd, Number(baseline.size));
    fs.fsyncSync(opened.fd);
  } finally {
    closeFdQuietly(opened.fd);
  }
  const restored = readVerifiedTarget(filePath);
  if (restored.sha256 !== baseline.sha256) throw new Error('rollback_sha256_mismatch');
}


function publicTransaction(transaction) {
  if (!transaction) return null;
  return {
    committed: Boolean(transaction.committed),
    rolled_back: Boolean(transaction.rolled_back),
    rollback_errors: Array.isArray(transaction.rollback_errors) ? transaction.rollback_errors.slice() : [],
    appended_targets: Array.isArray(transaction.appended_targets)
      ? transaction.appended_targets.map((item) => ({
          name: item.name,
          appended: Number(item.written && item.written.appended || 0),
          sha256: item.written && item.written.sha256 ? item.written.sha256 : null
        }))
      : []
  };
}
function withAllTargetLocks(lockPaths, lockOptions, fn) {
  const run = (index) => {
    if (index >= lockPaths.length) return fn();
    return withExclusiveLockSync(lockPaths[index], () => run(index + 1), lockOptions);
  };
  return run(0);
}

/**
 * Commit staged provenance deltas as one locked, identity-verified append
 * transaction. On any failure, every target appended in this transaction is
 * rolled back to its exact baseline bytes before the error propagates.
 */
function commitStagedProvenanceDelta({
  liveDir,
  stagedLinesByName,
  baselineByName,
  protectedFiles = [],
  protectedBefore = {},
  lockOptions = {},
  appendTargetImpl = appendVerifiedTarget
} = {}) {
  const lockPath = path.join(liveDir, BACKFILL_LOCK_FILE);
  return withExclusiveLockSync(lockPath, () => {
    const protectedNow = snapshotFileHashes(protectedFiles, liveDir);
    if (JSON.stringify(protectedNow) !== JSON.stringify(protectedBefore)) {
      throw new Error('protected_file_mutated');
    }
    const targetLockPaths = PROVENANCE_TARGET_FILES
      .map((name) => `${path.join(liveDir, name)}.lock`)
      .sort();
    return withAllTargetLocks(targetLockPaths, lockOptions, () => {
      // Preflight every target before touching any of them.
      for (const name of PROVENANCE_TARGET_FILES) {
        const targetPath = path.join(liveDir, name);
        const baseline = baselineByName[name];
        const current = readVerifiedTarget(targetPath);
        if (!sameTargetIdentity(current, baseline)) {
          throw new Error(`target_identity_changed:${name}`);
        }
        const stagingLines = stagedLinesByName[name] || [];
        if (stagingLines.length < baseline.lines.length
          || baseline.lines.some((line, i) => stagingLines[i] !== line)) {
          throw new Error(`target_lines_disagree_with_baseline:${name}`);
        }
      }
      const appended = {};
      const transaction = {
        committed: false,
        rolled_back: false,
        rollback_errors: [],
        appended_targets: []
      };
      for (const name of PROVENANCE_TARGET_FILES) {
        appended[name] = 0;
        const baseline = baselineByName[name];
        const stagingLines = stagedLinesByName[name] || [];
        const newLines = stagingLines.slice(baseline.lines.length);
        if (newLines.length === 0) continue;
        const targetPath = path.join(liveDir, name);
        transaction.appended_targets.push({ name, targetPath, baseline });
        try {
          const written = appendTargetImpl({ filePath: targetPath, baseline, newLines });
          transaction.appended_targets[transaction.appended_targets.length - 1].written = written;
          appended[name] = Number(written && written.appended || 0);
        } catch (error) {
          for (const item of [...transaction.appended_targets].reverse()) {
            if (!item.written) continue;
            try {
              rollbackAppendedTarget({ filePath: item.targetPath, baseline: item.baseline, written: item.written });
            } catch (rollbackError) {
              transaction.rollback_errors.push({
                target: item.name,
                reason: rollbackError && rollbackError.message ? rollbackError.message : String(rollbackError)
              });
            }
          }
          transaction.rolled_back = transaction.rollback_errors.length === 0;
          error.transaction = publicTransaction(transaction);
          throw error;
        }
      }
      // Post-commit identity check: each written target must still be the same
      // inode and match the expected baseline + appended hash.
      for (const item of transaction.appended_targets) {
        const current = readVerifiedTarget(item.targetPath);
        if (String(current.dev) !== String(item.written.dev) || String(current.ino) !== String(item.written.ino)) {
          throw new Error(`target_replaced_during_commit:${item.name}`);
        }
        if (current.sha256 !== item.written.sha256) {
          throw new Error(`target_hash_mismatch_after_append:${item.name}`);
        }
      }
      transaction.committed = true;
      return { appended, transaction: publicTransaction(transaction) };
    });
  }, lockOptions);
}

/**
 * Run a provenance-only backfill for historical rollout files.
 *
 * @param {object} options
 * @param {string} options.dataDir           official-account data dir (live or isolated copy)
 * @param {string[]} options.rolloutFiles    rollout JSONL paths (read-only)
 * @param {string} [options.codexHome]       Codex home used for profile snapshot discovery
 * @param {string|null} [options.officialAccountAlias]
 * @param {boolean} [options.apply=false]    false = isolated dry-run only
 * @param {string[]} [options.protectedFiles] queue/cursor/state files hashed for invariance
 * @param {Function} [options.now]
 * @param {boolean} [options.keepStaging=false]
 * @param {object} [options.lockOptions]      { timeoutMs, staleMs }
 * @param {Function} [options.appendTargetImpl] test-only append fault injection seam
 */
async function runProvenanceBackfill({
  dataDir,
  rolloutFiles = [],
  codexHome = null,
  officialAccountAlias = null,
  apply = false,
  protectedFiles = [],
  now = () => new Date(),
  keepStaging = false,
  lockOptions = {},
  appendTargetImpl = appendVerifiedTarget
} = {}) {
  if (typeof dataDir !== 'string' || !dataDir) throw new Error('dataDir_required');
  const liveDir = path.resolve(dataDir);
  const stagingDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-oai-backfill-stage-'));
  const stagingQueue = path.join(stagingDir, 'replay-rows.jsonl');
  const stagingCursor = path.join(stagingDir, 'replay-cursors.json');
  const protectedBefore = snapshotFileHashes(protectedFiles, liveDir);
  const report = {
    apply,
    aborted: false,
    reason: null,
    staging_dir: stagingDir,
    protected_files_before: protectedBefore,
    protected_files_after: null,
    protected_files_unchanged: false,
    target_identities_before: {},
    target_identities_after: {},
    target_identities_unchanged: false,
    files: {},
    parse: null,
    flush: null,
    appended: {},
    transaction: null
  };
  try {
    // Read-only baseline of each live provenance target before staging.
    const baselineByName = {};
    for (const name of PROVENANCE_TARGET_FILES) {
      const baseline = readVerifiedTarget(path.join(liveDir, name));
      baselineByName[name] = baseline;
      report.target_identities_before[name] = reportableIdentity(baseline);
    }
    copyProvenanceState(liveDir, stagingDir);
    for (const name of PROVENANCE_TARGET_FILES) {
      baselineTargetForCopy(liveDir, stagingDir, name);
    }
    const originalLines = {};
    for (const name of PROVENANCE_TARGET_FILES) {
      originalLines[name] = baselineByName[name].lines.slice();
    }
    const capture = createCodexProvenanceCapture({
      dataDir: stagingDir,
      codexHome,
      officialAccountAlias,
      now
    });
    const cursors = {};
    fs.writeFileSync(stagingQueue, '', { mode: 0o600 });
    fs.writeFileSync(stagingCursor, '{}', { mode: 0o600 });
    const parse = await parseRolloutIncremental({
      rolloutFiles,
      cursors,
      queuePath: stagingQueue,
      projectQueuePath: null,
      provenanceCapture: capture
    });
    // parseRolloutIncremental flushes provenanceCapture internally and returns
    // the summary as `provenanceFlush`; a second flush here covers any pending
    // records not flushed by the parser.
    const parserFlush = parse && parse.provenanceFlush ? parse.provenanceFlush : null;
    const tailFlush = capture.flush();
    const pick = (nested, flat) => Number((nested !== undefined ? nested : flat) || 0);
    const nest = (group, flatPrefix) => ({
      stored: pick(group && group.stored, parserFlush[`${flatPrefix}_stored`]),
      duplicates: pick(group && group.duplicates, parserFlush[`${flatPrefix}_duplicates`]),
      conflicts: pick(group && group.conflicts, parserFlush[`${flatPrefix}_conflicts`])
    });
    const flush = parserFlush ? {
      records: nest(parserFlush.records, 'records'),
      usage_events: nest(parserFlush.usage_events, 'usage_events'),
      pending: {
        records: pick(parserFlush.pending && parserFlush.pending.records, parserFlush.pending_records),
        usage_events: pick(parserFlush.pending && parserFlush.pending.usage_events, parserFlush.pending_usage_events)
      },
      errors: Array.isArray(parserFlush.error_codes) ? parserFlush.error_codes.map((code) => ({ code })) : []
    } : tailFlush;
    report.parse = {
      files_processed: parse && (parse.filesProcessed ?? parse.files_processed) || 0,
      events_aggregated: parse && (parse.eventsAggregated ?? parse.events_aggregated) || 0,
      buckets_queued: parse && (parse.bucketsQueued ?? parse.buckets_queued) || 0
    };
    report.flush = flush;
    const conflictCount = (flush.records && flush.records.conflicts || 0)
      + (flush.usage_events && flush.usage_events.conflicts || 0);
    if (conflictCount > 0) {
      report.aborted = true;
      report.reason = 'provenance_conflict';
    }
    if (!report.aborted && flush.errors && flush.errors.length > 0) {
      report.aborted = true;
      report.reason = 'provenance_store_error';
    }
    const stagedLinesByName = {};
    for (const name of PROVENANCE_TARGET_FILES) {
      stagedLinesByName[name] = readRawJsonlLines(path.join(stagingDir, name));
    }
    if (!report.aborted && apply) {
      const committed = commitStagedProvenanceDelta({
        liveDir,
        stagedLinesByName,
        baselineByName,
        protectedFiles,
        protectedBefore,
        lockOptions,
        appendTargetImpl
      });
      report.appended = committed.appended;
      report.transaction = committed.transaction;
    } else if (!report.aborted) {
      for (const name of PROVENANCE_TARGET_FILES) {
        report.appended[name] = Math.max(0, stagedLinesByName[name].length - originalLines[name].length);
      }
      report.transaction = { committed: false, dry_run: true, rolled_back: false, rollback_errors: [], appended_targets: [] };
    } else {
      for (const name of PROVENANCE_TARGET_FILES) report.appended[name] = 0;
      report.transaction = { committed: false, aborted_before_commit: true, rolled_back: false, rollback_errors: [], appended_targets: [] };
    }
  } catch (error) {
    report.aborted = true;
    report.reason = error && error.message ? error.message : String(error);
    if (error && error.transaction) report.transaction = error.transaction;
  } finally {
    report.protected_files_after = snapshotFileHashes(protectedFiles, liveDir);
    report.protected_files_unchanged = JSON.stringify(report.protected_files_before) === JSON.stringify(report.protected_files_after);
    if (!report.protected_files_unchanged && !report.aborted) {
      report.aborted = true;
      report.reason = 'protected_file_mutated';
    }
    for (const name of PROVENANCE_TARGET_FILES) {
      try {
        report.target_identities_after[name] = reportableIdentity(readVerifiedTarget(path.join(liveDir, name)));
      } catch (error) {
        report.target_identities_after[name] = { error: error && error.message ? error.message : String(error) };
      }
    }
    report.target_identities_unchanged = JSON.stringify(report.target_identities_before) === JSON.stringify(report.target_identities_after);
    if (!keepStaging) {
      try { fs.rmSync(stagingDir, { recursive: true, force: true }); } catch (_) {}
    }
  }
  return report;
}

module.exports = {
  PROVENANCE_TARGET_FILES,
  PENDING_OUTBOX,
  BACKFILL_LOCK_FILE,
  snapshotFileHashes,
  readVerifiedTarget,
  appendVerifiedTarget,
  commitStagedProvenanceDelta,
  runProvenanceBackfill
};
