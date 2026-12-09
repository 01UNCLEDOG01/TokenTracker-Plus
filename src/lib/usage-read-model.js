"use strict";

// Shadow read model for the append-only usage queue.
//
// This module is deliberately read-only with respect to the production API:
// it folds queue.jsonl with the same last-row-wins contract as local-api,
// writes a compact shadow file, and verifies it against the queue. Nothing in
// local-api consumes it yet; the file is evidence for the P1 shadow period.
//
// Supabase is not involved. Both the self-hosted backend and a user-registered
// Supabase project keep using their existing queue upload path; this prototype
// only reads the local queue.

const crypto = require("node:crypto");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");

const { streamQueueScan } = require("./queue-stream-rewrite");

const READ_MODEL_VERSION = 1;
const SKIP_KINDS = new Set(["account_session_state", "account_sync_watermark"]);

function rowKey(row) {
  return [row?.source ?? "", row?.model ?? "", row?.hour_start ?? ""].join("|");
}

function shouldSkipRow(row) {
  return typeof row?.kind === "string" && SKIP_KINDS.has(row.kind);
}

function foldRows(rows) {
  const folded = new Map();
  for (const row of rows) {
    if (shouldSkipRow(row)) continue;
    folded.set(rowKey(row), row);
  }
  return folded;
}

function checksumPayload(payload) {
  const copy = { ...payload };
  delete copy.checksum;
  return crypto.createHash("sha256").update(JSON.stringify(copy)).digest("hex");
}

async function statQueue(queuePath) {
  const stat = await fs.stat(queuePath, { bigint: true });
  return {
    size: Number(stat.size),
    mtimeNs: stat.mtimeNs.toString(),
    ctimeNs: stat.ctimeNs.toString(),
  };
}

function sameStat(a, b) {
  return a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

function defaultReadModelPath(home = os.homedir()) {
  return path.join(home, ".tokentracker", "tracker", "read-model", "shadow-v1.json");
}

async function buildReadModel({ queuePath, modelPath, allowUnstable = false } = {}) {
  if (typeof queuePath !== "string" || !queuePath) throw new Error("queuePath is required");
  if (typeof modelPath !== "string" || !modelPath) throw new Error("modelPath is required");

  const before = await statQueue(queuePath);
  const folded = new Map();
  let skippedKinds = 0;
  const scan = await streamQueueScan(queuePath, (row) => {
    if (shouldSkipRow(row)) {
      skippedKinds += 1;
      return true;
    }
    folded.set(rowKey(row), row);
    return true;
  });
  const after = await statQueue(queuePath);
  const unstable = !sameStat(before, after);
  if (unstable && !allowUnstable) {
    const error = new Error("queue changed while building the read model");
    error.code = "QUEUE_CHANGED";
    throw error;
  }

  const rows = [...folded.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, row]) => ({ key, row }));
  const payload = {
    version: READ_MODEL_VERSION,
    generatedAt: new Date().toISOString(),
    queue: {
      size: before.size,
      mtimeNs: before.mtimeNs,
      ctimeNs: before.ctimeNs,
      unstable,
    },
    counts: {
      lines: scan.lines,
      parsed: scan.rows,
      malformed: scan.malformed,
      rows: rows.length,
      skippedKinds,
    },
    rows,
  };
  payload.checksum = checksumPayload(payload);

  const serialized = `${JSON.stringify(payload)}\n`;
  await fs.mkdir(path.dirname(modelPath), { recursive: true });
  const tmp = `${modelPath}.tmp.${process.pid}.${Date.now()}.${crypto.randomUUID()}`;
  try {
    await fs.writeFile(tmp, serialized, "utf8");
    const handle = await fs.open(tmp, "r+");
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fs.rename(tmp, modelPath);
  } catch (error) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw error;
  }

  return {
    modelPath,
    rows: rows.length,
    bytes: Buffer.byteLength(serialized, "utf8"),
    checksum: payload.checksum,
    counts: payload.counts,
    unstable,
  };
}

async function loadReadModel(modelPath) {
  if (typeof modelPath !== "string" || !modelPath) throw new Error("modelPath is required");
  const raw = await fs.readFile(modelPath, "utf8");
  const payload = JSON.parse(raw);
  if (payload?.version !== READ_MODEL_VERSION) {
    const error = new Error(`unsupported read model version: ${payload?.version}`);
    error.code = "READ_MODEL_VERSION";
    throw error;
  }
  const expected = checksumPayload(payload);
  if (payload.checksum !== expected) {
    const error = new Error("read model checksum mismatch");
    error.code = "READ_MODEL_CHECKSUM";
    throw error;
  }
  const rows = new Map();
  for (const entry of payload.rows || []) {
    if (typeof entry?.key === "string") rows.set(entry.key, entry.row);
  }
  return { payload, rows };
}

async function verifyReadModel({ queuePath, modelPath } = {}) {
  if (typeof queuePath !== "string" || !queuePath) throw new Error("queuePath is required");
  if (typeof modelPath !== "string" || !modelPath) throw new Error("modelPath is required");

  const loaded = await loadReadModel(modelPath);
  const actual = new Map();
  await streamQueueScan(queuePath, (row) => {
    if (!shouldSkipRow(row)) actual.set(rowKey(row), row);
    return true;
  });
  const missing = [];
  const extra = [];
  const changed = [];
  let missingCount = 0;
  let extraCount = 0;
  let changedCount = 0;
  const MAX_DIFFS = 200;
  for (const [key, row] of actual) {
    const modelRow = loaded.rows.get(key);
    if (!modelRow) {
      missingCount += 1;
      if (missing.length < MAX_DIFFS) missing.push(key);
    } else if (JSON.stringify(row) !== JSON.stringify(modelRow)) {
      changedCount += 1;
      if (changed.length < MAX_DIFFS) changed.push(key);
    }
  }
  for (const key of loaded.rows.keys()) {
    if (!actual.has(key)) {
      extraCount += 1;
      if (extra.length < MAX_DIFFS) extra.push(key);
    }
  }
  return {
    ok: missingCount === 0 && extraCount === 0 && changedCount === 0,
    queueRows: actual.size,
    modelRows: loaded.rows.size,
    missing,
    extra,
    changed,
    missingCount,
    extraCount,
    changedCount,
    generatedAt: loaded.payload.generatedAt,
  };
}

module.exports = {
  READ_MODEL_VERSION,
  SKIP_KINDS,
  rowKey,
  shouldSkipRow,
  foldRows,
  checksumPayload,
  defaultReadModelPath,
  buildReadModel,
  loadReadModel,
  verifyReadModel,
};
