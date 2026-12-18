'use strict';

/**
 * TT-OAI-V3 W08: isolated historical provenance backfill research helper.
 *
 * This helper NEVER touches the live queue / cursor / sync state files. All
 * replay happens in a staging directory; only the provenance-specific files
 * (session-provenance.jsonl, codex-provenance-usage.jsonl,
 * provider-profile-snapshots.jsonl) are candidates for copy-back when
 * `apply === true`.
 *
 * Conflict handling is fail-closed: if the replay reports an immutable record
 * or usage conflict, staging is discarded, the live dataDir is untouched and
 * the result is marked aborted. Protected files are hashed before and after.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const { parseRolloutIncremental } = require('../rollout');
const { createCodexProvenanceCapture } = require('../codex-provenance-capture');
const { sha256Hex } = require('./append-only-store');

const PROVENANCE_TARGET_FILES = [
  'session-provenance.jsonl',
  'codex-provenance-usage.jsonl',
  'provider-profile-snapshots.jsonl'
];
const PENDING_OUTBOX = 'provenance-capture-pending.json';

function fileSha256(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  try {
    return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
  } catch (_) {
    return null;
  }
}

function snapshotFileHashes(filePaths, dataDir = null) {
  const out = {};
  for (const p of filePaths || []) {
    const abs = path.resolve(p);
    out[abs] = fs.existsSync(abs) ? sha256Hex(fs.readFileSync(abs)) : null;
  }
  if (dataDir) {
    for (const name of ['state.json', 'controls.json', 'installation.json', 'heads', 'snapshots', 'revisions']) {
      const abs = path.join(dataDir, name);
      if (!fs.existsSync(abs)) continue;
      const stat = fs.statSync(abs);
      if (stat.isDirectory()) {
        const entries = fs.readdirSync(abs).sort();
        out[`dir:${abs}`] = sha256Hex(entries.join('\n'));
      } else {
        out[abs] = sha256Hex(fs.readFileSync(abs));
      }
    }
  }
  return out;
}

function copyProvenanceState(sourceDir, stagingDir) {
  fs.mkdirSync(stagingDir, { recursive: true, mode: 0o700 });
  for (const name of [...PROVENANCE_TARGET_FILES, PENDING_OUTBOX]) {
    const src = path.join(sourceDir, name);
    if (fs.existsSync(src) && fs.statSync(src).isFile()) {
      fs.copyFileSync(src, path.join(stagingDir, name));
    }
  }
}

function readRawJsonlLines(filePath) {
  if (!fs.existsSync(filePath)) return [];
  return fs.readFileSync(filePath, 'utf8').split('\n').filter((line) => line.trim());
}

function appendStagedDelta(targetPath, stagingPath, originalLines, stagingLines) {
  const targetOriginal = readRawJsonlLines(targetPath);
  if (targetOriginal.length !== originalLines.length
    || targetOriginal.some((line, i) => line !== originalLines[i])) {
    throw new Error('target_changed_during_backfill');
  }
  const newLines = stagingLines.slice(originalLines.length);
  if (newLines.length === 0) return 0;
  fs.mkdirSync(path.dirname(targetPath), { recursive: true, mode: 0o700 });
  fs.appendFileSync(targetPath, `${newLines.join('\n')}\n`, { encoding: 'utf8', mode: 0o600 });
  return newLines.length;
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
 */
async function runProvenanceBackfill({
  dataDir,
  rolloutFiles = [],
  codexHome = null,
  officialAccountAlias = null,
  apply = false,
  protectedFiles = [],
  now = () => new Date(),
  keepStaging = false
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
    files: {},
    parse: null,
    flush: null,
    appended: {}
  };
  try {
    copyProvenanceState(liveDir, stagingDir);
    const originalLines = {};
    for (const name of PROVENANCE_TARGET_FILES) {
      originalLines[name] = readRawJsonlLines(path.join(stagingDir, name));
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
    if (!report.aborted && apply) {
      for (const name of PROVENANCE_TARGET_FILES) {
        const target = path.join(liveDir, name);
        const stagingPath = path.join(stagingDir, name);
        const stagingLines = readRawJsonlLines(stagingPath);
        report.appended[name] = appendStagedDelta(target, stagingPath, originalLines[name], stagingLines);
      }
    } else if (!report.aborted) {
      for (const name of PROVENANCE_TARGET_FILES) {
        const stagingLines = readRawJsonlLines(path.join(stagingDir, name));
        report.appended[name] = Math.max(0, stagingLines.length - originalLines[name].length);
      }
    }
  } catch (error) {
    report.aborted = true;
    report.reason = error && error.message ? error.message : String(error);
  } finally {
    report.protected_files_after = snapshotFileHashes(protectedFiles, liveDir);
    report.protected_files_unchanged = JSON.stringify(report.protected_files_before) === JSON.stringify(report.protected_files_after);
    if (!report.protected_files_unchanged && !report.aborted) {
      report.aborted = true;
      report.reason = 'protected_file_mutated';
    }
    if (!keepStaging) {
      try { fs.rmSync(stagingDir, { recursive: true, force: true }); } catch (_) {}
    }
  }
  return report;
}

module.exports = {
  PROVENANCE_TARGET_FILES,
  PENDING_OUTBOX,
  snapshotFileHashes,
  runProvenanceBackfill
};