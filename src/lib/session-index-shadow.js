"use strict";

// Offline shadow index for the session browser. This module never rebuilds the
// original provider databases and never serves production traffic. It reads
// the existing session sidecar, applies the same Qoder/speed preprocessing as
// local-api, and persists MERGED logical sessions so date-scoped projections
// can be compared without another full fragment merge.

const crypto = require("node:crypto");
const fs = require("node:fs/promises");
const fssync = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { setImmediate: yieldToRequests } = require("node:timers/promises");

const { streamQueueScan } = require("./queue-stream-rewrite");
const {
  SIDECAR_VERSION,
  applyQoderSessionUsageEstimates,
  applyWallClockSpeed,
  buildMergedSessionIndex,
  repriceSessionRecord,
} = require("./session-analytics");
const {
  qoderCnEstimatedRows,
  qoderCnLimitsCacheFile,
  qoderCnEstimateMirrorFile,
  qoderCnAnchorFile,
} = require("./qoder-cn-estimate");
const { qoderIntlCreditRows, qoderIntlCreditMirrorFile } = require("./qoder-intl-credits");
const { resolveQoderProjectsDir } = require("./rollout");

const SESSION_INDEX_VERSION = 1;
const MAX_DIFFS = 200;

function indexError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function checksumPayload(payload) {
  const copy = { ...payload };
  delete copy.checksum;
  return crypto.createHash("sha256").update(JSON.stringify(copy)).digest("hex");
}

function defaultSessionIndexPath(home = os.homedir()) {
  return path.join(home, ".tokentracker", "tracker", "read-model", "session-index-v1.json");
}

async function statSidecar(sidecarPath) {
  const stat = await fs.stat(sidecarPath, { bigint: true });
  if (!stat.isFile()) throw indexError("SESSION_SIDECAR_NOT_FILE", "session sidecar is not a file");
  return {
    size: Number(stat.size),
    mtimeNs: stat.mtimeNs.toString(),
    ctimeNs: stat.ctimeNs.toString(),
  };
}

function sameStat(a, b) {
  return a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

async function readSidecarFragments(sidecarPath) {
  const fragments = [];
  let invalidRows = 0;
  let legacyRows = 0;
  let processed = 0;
  const scan = await streamQueueScan(sidecarPath, async (row) => {
    if (!row || typeof row !== "object" || Array.isArray(row)) {
      invalidRows += 1;
      return true;
    }
    if (typeof row.session_hash !== "string" || !row.session_hash.trim()) {
      throw indexError("SESSION_IDENTITY", "session sidecar row has no session_hash");
    }
    if (row.version == null) legacyRows += 1;
    fragments.push(repriceSessionRecord(row));
    processed += 1;
    if (processed % 100 === 0) await yieldToRequests();
    return true;
  });
  if (invalidRows > 0 || scan.malformed > 0) {
    throw indexError("SESSION_MALFORMED", `session sidecar has ${invalidRows + scan.malformed} malformed row(s)`);
  }
  return {
    fragments,
    lines: scan.lines,
    parsed: scan.rows,
    malformed: scan.malformed,
    legacyRows,
  };
}

function qoderQueueRows(queueModel) {
  if (!queueModel?.rows) return [];
  const rows = [];
  const iterable = queueModel.rows instanceof Map ? queueModel.rows.values() : queueModel.rows;
  for (const row of iterable) {
    if (row?.source === "qoder" || row?.source === "qoder-cn") rows.push(row);
  }
  return rows;
}

function listFilesRecursive(dir, out = []) {
  let entries;
  try {
    entries = fssync.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) listFilesRecursive(full, out);
    else if (entry.isFile() && entry.name.endsWith(".jsonl")) out.push(full);
  }
  return out.sort();
}

function captureQoderInputState({ home, env = process.env }) {
  const files = [
    qoderCnLimitsCacheFile({ home }),
    qoderCnEstimateMirrorFile({ home }),
    qoderCnAnchorFile({ home }),
    qoderIntlCreditMirrorFile({ home }),
  ];
  const projectsDir = resolveQoderProjectsDir({ home, env, platform: process.platform });
  files.push(...listFilesRecursive(projectsDir));
  return files.map((file) => {
    try {
      const stat = fssync.statSync(file, { bigint: true });
      return `${file}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
    } catch {
      return `${file}:missing`;
    }
  });
}

function prepareFragments(fragments, { home, env = process.env, queueModel }) {
  const qoderRows = qoderQueueRows(queueModel);
  const cnEstimated = qoderCnEstimatedRows(qoderRows, { home, persist: false });
  const intlEstimated = qoderIntlCreditRows(qoderRows, {
    home,
    projectsDir: resolveQoderProjectsDir({ home, env, platform: process.platform }),
    persist: false,
  });
  const queueRows = qoderRows.concat(cnEstimated, intlEstimated);
  applyQoderSessionUsageEstimates(fragments, queueRows);
  for (const fragment of fragments) applyWallClockSpeed(fragment);
  return { qoderEstimateRows: cnEstimated.length + intlEstimated.length };
}

async function readSidecarMeta(sidecarPath) {
  try {
    const raw = await fs.readFile(`${sidecarPath}.meta.json`, "utf8");
    const meta = JSON.parse(raw);
    return {
      version: meta?.version ?? null,
      generatedAt: meta?.generated_at || null,
      checkedAt: meta?.checked_at || null,
      fileKeys: meta?.files && typeof meta.files === "object" ? Object.keys(meta.files).length : 0,
    };
  } catch {
    return null;
  }
}

async function writeIndexAtomic(indexPath, payload) {
  const serialized = `${JSON.stringify(payload)}\n`;
  await fs.mkdir(path.dirname(indexPath), { recursive: true, mode: 0o700 });
  const tmp = `${indexPath}.tmp.${process.pid}.${Date.now()}.${crypto.randomUUID()}`;
  try {
    await fs.writeFile(tmp, serialized, { encoding: "utf8", mode: 0o600 });
    const handle = await fs.open(tmp, "r+");
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fs.rename(tmp, indexPath);
  } catch (error) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
  return Buffer.byteLength(serialized, "utf8");
}

async function buildSessionIndexShadow({
  sidecarPath = path.join(os.homedir(), ".tokentracker", "tracker", "session.queue.jsonl"),
  indexPath = defaultSessionIndexPath(),
  queueModel,
  home = os.homedir(),
  env = process.env,
  beforePublish = null,
} = {}) {
  if (!queueModel?.rows) throw new Error("queueModel is required");
  const before = await statSidecar(sidecarPath);
  const meta = await readSidecarMeta(sidecarPath);
  const qoderInputBefore = captureQoderInputState({ home, env });
  const read = await readSidecarFragments(sidecarPath);
  const prepared = prepareFragments(read.fragments, { home, env, queueModel });
  const sessions = buildMergedSessionIndex(read.fragments);
  const after = await statSidecar(sidecarPath);
  if (!sameStat(before, after)) {
    throw indexError("SESSION_SIDECAR_CHANGED", "session sidecar changed while building the index");
  }
  if (typeof beforePublish === "function") await beforePublish();
  const publishStat = await statSidecar(sidecarPath);
  if (!sameStat(before, publishStat)) {
    throw indexError("SESSION_SIDECAR_CHANGED", "session sidecar changed before index publication");
  }
  const qoderInputAfter = captureQoderInputState({ home, env });
  if (qoderInputBefore.join("|") !== qoderInputAfter.join("|")) {
    throw indexError("SESSION_QODER_INPUT_CHANGED", "Qoder estimate inputs changed while building the index");
  }

  const bySource = {};
  for (const session of sessions) {
    const source = String(session.source || "unknown");
    bySource[source] = (bySource[source] || 0) + 1;
  }
  const warnings = [];
  if (meta?.version != null && meta.version !== SIDECAR_VERSION) {
    warnings.push(`sidecar version ${meta.version} differs from current ${SIDECAR_VERSION}`);
  }
  for (const suffix of ["zcode-incomplete", "opencode-incomplete", "kimi-incomplete", "omp-incomplete", "astudio-incomplete"]) {
    try {
      await fs.access(`${sidecarPath}.meta.json.${suffix}`);
      warnings.push(suffix);
    } catch { /* no marker */ }
  }

  const payload = {
    version: SESSION_INDEX_VERSION,
    generatedAt: new Date().toISOString(),
    sidecar: { ...before, meta },
    queueModel: {
      generatedAt: queueModel.payload?.generatedAt || null,
      checksum: queueModel.payload?.checksum ? String(queueModel.payload.checksum).slice(0, 12) : null,
    },
    warnings,
    counts: {
      lines: read.lines,
      parsed: read.parsed,
      malformed: read.malformed,
      fragments: read.fragments.length,
      legacyRows: read.legacyRows,
      mergedSessions: sessions.length,
      qoderEstimateRows: prepared.qoderEstimateRows,
      bySource,
    },
    sessions,
  };
  payload.checksum = checksumPayload(payload);
  const bytes = await writeIndexAtomic(indexPath, payload);
  return {
    ...payload.counts,
    merged: sessions.length,
    bytes,
    checksum: payload.checksum,
    warnings,
    // Internal-only baselines for same-process verification. Never serialize
    // these whole arrays into a public report (they contain local paths).
    sessions,
    fragmentRows: read.fragments,
  };
}

async function loadSessionIndex(indexPath) {
  if (typeof indexPath !== "string" || !indexPath) throw new Error("indexPath is required");
  const raw = await fs.readFile(indexPath, "utf8");
  const payload = JSON.parse(raw);
  if (payload?.version !== SESSION_INDEX_VERSION) {
    throw indexError("SESSION_INDEX_VERSION", `unsupported session index version: ${payload?.version}`);
  }
  if (payload.checksum !== checksumPayload(payload)) {
    throw indexError("SESSION_INDEX_CHECKSUM", "session index checksum mismatch");
  }
  if (!Array.isArray(payload.sessions)) {
    throw indexError("SESSION_INDEX_SHAPE", "session index has no sessions array");
  }
  return payload;
}

function flattenDifferences(value, expected, prefix, out) {
  if (Object.is(value, expected)) return;
  // Floating-point aggregation may produce -0 while JSON/HTTP renders 0.
  if (typeof value === "number" && typeof expected === "number" && value === 0 && expected === 0) return;
  if (value && expected && typeof value === "object" && typeof expected === "object"
    && Array.isArray(value) === Array.isArray(expected)) {
    const keys = new Set([...Object.keys(value), ...Object.keys(expected)]);
    for (const key of keys) flattenDifferences(value[key], expected[key], prefix ? `${prefix}.${key}` : key, out);
    return;
  }
  out.push({ field: prefix || "$", actual: value, expected });
}

function compareSessionProjections(actual, expected) {
  const actualRows = Array.isArray(actual?.sessions) ? actual.sessions : [];
  const expectedRows = Array.isArray(expected?.sessions) ? expected.sessions : [];
  const actualByHash = new Map(actualRows.map((row) => [row.session_hash, row]));
  const expectedByHash = new Map(expectedRows.map((row) => [row.session_hash, row]));
  const missing = [];
  const extra = [];
  const changed = [];
  let missingCount = 0;
  let extraCount = 0;
  let changedCount = 0;
  for (const [hash, row] of expectedByHash) {
    if (!actualByHash.has(hash)) {
      missingCount += 1;
      if (missing.length < MAX_DIFFS) missing.push(hash);
      continue;
    }
    const diffs = [];
    flattenDifferences(actualByHash.get(hash), row, "", diffs);
    if (diffs.length) {
      changedCount += 1;
      const directTokenDifference = diffs.find((d) => d.field === "total_tokens")
        || diffs.find((d) => !d.field.includes(".") && d.field.endsWith("_tokens"));
      const first = directTokenDifference || diffs[0];
      if (changed.length < MAX_DIFFS) {
        changed.push({
          hash,
          fields: diffs.map((d) => d.field).slice(0, 30),
          field: first.field,
          diffs: diffs.slice(0, 30),
        });
      }
    }
  }
  for (const hash of actualByHash.keys()) {
    if (expectedByHash.has(hash)) continue;
    extraCount += 1;
    if (extra.length < MAX_DIFFS) extra.push(hash);
  }
  return {
    ok: missingCount === 0 && extraCount === 0 && changedCount === 0
      && actual?.session_count === expected?.session_count
      && actual?.returned_count === expected?.returned_count,
    actualCount: actual?.session_count ?? actualRows.length,
    expectedCount: expected?.session_count ?? expectedRows.length,
    missing,
    extra,
    changed,
    missingCount,
    extraCount,
    changedCount,
  };
}

module.exports = {
  SESSION_INDEX_VERSION,
  defaultSessionIndexPath,
  checksumPayload,
  buildSessionIndexShadow,
  loadSessionIndex,
  compareSessionProjections,
};
