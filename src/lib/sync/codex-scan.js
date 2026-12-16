"use strict";
// E3-C follow-up C6: read-only Codex rollout scan and snapshot validation
// helpers extracted from src/commands/sync.js. Function bodies are byte-identical
// to the frozen first-stage baseline; only module imports were added.
const fs = require("node:fs/promises");
const fssync = require("node:fs");
const { readCodexRolloutSnapshot } = require("../scan-roots");
const { extractTokenCount } = require("../codex-rollout-parser");
const { consumeUsageDelta, createUsageDeltaState } = require("../codex-token-usage");
const { physicalJsonlRecords } = require("../jsonl-lines");
const { streamQueueScan } = require("../queue-stream-rewrite");
const { projectUsageKeyFromFields } = require("./helpers");

async function scanForInterleavedCodexUsage(
  rolloutFiles,
  { maxLineageScanBytes = Infinity } = {},
) {
  let affected = false;
  let remainingBytes = Number.isFinite(maxLineageScanBytes)
    ? Math.max(0, maxLineageScanBytes)
    : Infinity;
  const fileSnapshots = new Map();
  const seenPaths = new Set();

  for (const entry of Array.isArray(rolloutFiles) ? rolloutFiles : []) {
    const fp = typeof entry === "string" ? entry : entry?.path;
    const src = typeof entry === "string" ? "codex" : String(entry?.source || "codex");
    if (!fp || src !== "codex" || seenPaths.has(fp)) continue;
    seenPaths.add(fp);

    const lineage = await scanCodexUsageLineages(fp, remainingBytes);
    if (lineage.indeterminate) {
      return { affected: false, indeterminate: true, fileSnapshots: new Map() };
    }
    affected ||= lineage.affected;
    fileSnapshots.set(fp, lineage.fileSnapshot);
    if (Number.isFinite(remainingBytes)) {
      remainingBytes = Math.max(0, remainingBytes - lineage.bytesRead);
    }
  }
  return { affected, indeterminate: false, fileSnapshots };
}

async function scanCodexUsageLineages(filePath, maxBytes = Infinity) {
  let stream = null;
  try {
    const before = await readCodexFileSnapshot(filePath);
    const state = createUsageDeltaState();
    const byteLimit = Number.isFinite(maxBytes) ? Math.max(0, maxBytes) : Infinity;
    let bytesRead = 0;
    let affected = false;
    const isCompressed = typeof filePath === "string" && /\.jsonl\.zstd?$/i.test(filePath);
    if (isCompressed) {
      // Honor the background-sync lineage budget against compressed size so a
      // pending repair with large archives stays bounded and returns
      // indeterminate until a full sync can finish the scan.
      if (!(byteLimit > 0) || before.size > byteLimit) {
        return { affected: false, indeterminate: true };
      }
      const snapshot = await readCodexRolloutSnapshot(filePath);
      if (!snapshot) return { affected: false, indeterminate: true };
      for (const raw of snapshot.lines) {
        const line = typeof raw === "string" ? raw : "";
        if (!line.trim()) continue;
        let obj;
        try {
          obj = JSON.parse(line);
        } catch (_e) {
          return { affected: false, indeterminate: true };
        }
        const token = extractTokenCount(obj);
        const info = token?.info;
        if (!info || typeof info !== "object") continue;
        consumeUsageDelta(state, info.last_token_usage, info.total_token_usage);
        if (state.sawInterleaved || state.sawDivergentCumulative) {
          affected = true;
        }
      }
      bytesRead = snapshot.size;
    } else {
      stream = fssync.createReadStream(filePath, { highWaterMark: 32 * 1024 });
      for await (const record of physicalJsonlRecords(stream, {
        maxPhysicalBytes: byteLimit,
      })) {
        const { line } = record;
        bytesRead += record.physicalBytes;
        if (bytesRead > byteLimit) return { affected: false, indeterminate: true };
        if (!line.trim()) continue;
        let obj;
        try {
          obj = JSON.parse(line);
        } catch (_e) {
          return { affected: false, indeterminate: true };
        }
        const token = extractTokenCount(obj);
        const info = token?.info;
        if (!info || typeof info !== "object") continue;
        consumeUsageDelta(state, info.last_token_usage, info.total_token_usage);
        if (state.sawInterleaved || state.sawDivergentCumulative) {
          affected = true;
        }
      }
    }
    const after = await readCodexFileSnapshot(filePath);
    if (!sameCodexFileSnapshot(before, after)) {
      return { affected: false, indeterminate: true };
    }
    return {
      affected,
      indeterminate: false,
      bytesRead,
      fileSnapshot: after,
    };
  } catch (_e) {
    return { affected: false, indeterminate: true };
  } finally {
    if (stream) stream.destroy();
  }
}

async function readCodexFileSnapshot(filePath) {
  const stat = await fs.stat(filePath);
  return {
    size: Number(stat.size),
    mtimeMs: Number(stat.mtimeMs),
    ctimeMs: Number(stat.ctimeMs),
    ino: Number(stat.ino),
    dev: Number(stat.dev),
  };
}

function sameCodexFileSnapshot(left, right) {
  return Boolean(
    left &&
      right &&
      left.size === right.size &&
      left.mtimeMs === right.mtimeMs &&
      left.ctimeMs === right.ctimeMs &&
      left.ino === right.ino &&
      left.dev === right.dev
  );
}

async function validateCodexRebuildFileSnapshots(rebuiltFiles, expectedSnapshots) {
  for (const [filePath, expected] of expectedSnapshots) {
    let actual;
    try {
      actual = await readCodexFileSnapshot(filePath);
    } catch (_e) {
      return { ok: false, reason: "a scanned rollout became unreadable during rebuild" };
    }
    if (!sameCodexFileSnapshot(expected, actual)) {
      return { ok: false, reason: "a scanned rollout changed during rebuild" };
    }
    const rebuiltCursor = rebuiltFiles?.[filePath];
    if (!rebuiltCursor) {
      return { ok: false, reason: "the rebuild omitted a scanned rollout cursor" };
    }
    if (Number(rebuiltCursor.offset) !== expected.size) {
      return { ok: false, reason: "the rebuild did not consume a scanned rollout through EOF" };
    }
  }
  return { ok: true };
}

async function scanForForkedCodexRollout(rolloutFiles) {
  const HEAD_BYTES = 65536;
  let indeterminate = false;
  for (const entry of Array.isArray(rolloutFiles) ? rolloutFiles : []) {
    const fp = typeof entry === "string" ? entry : entry?.path;
    const src = typeof entry === "string" ? "codex" : String(entry?.source || "codex");
    if (!fp || src !== "codex") continue;
    let fh = null;
    try {
      if (typeof fp === "string" && /\.jsonl\.zstd?$/i.test(fp)) {
        const snapshot = await readCodexRolloutSnapshot(fp);
        if (!snapshot) {
          indeterminate = true;
          continue;
        }
        // Fork marker is in early session_meta; scan a bounded prefix of lines.
        let head = "";
        for (const raw of snapshot.lines) {
          head += (typeof raw === "string" ? raw : "") + "\n";
          if (head.length >= HEAD_BYTES) break;
        }
        if (head.includes('"forked_from_id"')) {
          return { forked: true, indeterminate: false };
        }
        continue;
      }
      fh = await fs.open(fp, "r");
      const buf = Buffer.alloc(HEAD_BYTES);
      const { bytesRead } = await fh.read(buf, 0, HEAD_BYTES, 0);
      if (buf.toString("utf8", 0, bytesRead).includes('"forked_from_id"')) {
        return { forked: true, indeterminate: false };
      }
    } catch (_e) {
      indeterminate = true;
    } finally {
      if (fh) await fh.close().catch(() => {});
    }
  }
  return { forked: false, indeterminate };
}

async function projectUsageKeysFromQueuePath(queuePath, source) {
  if (typeof queuePath !== "string" || !queuePath) return [];
  const keys = [];
  try {
    await streamQueueScan(queuePath, (row) => {
      const key = projectUsageKeyFromFields({
        projectKey: row?.project_key,
        source: row?.source,
        hourStart: row?.hour_start,
      });
      if (key && row?.source === source) keys.push(key);
      return true;
    });
  } catch (e) {
    if (e?.code !== "ENOENT") throw e;
    return [];
  }
  return keys;
}

async function countMalformedCodexProjectQueueRows(queuePath) {
  if (typeof queuePath !== "string" || !queuePath) return 0;
  let count = 0;
  try {
    await streamQueueScan(queuePath, (row) => {
      if (row?.source !== "codex") return true;
      const key = projectUsageKeyFromFields({
        projectKey: row?.project_key,
        source: row?.source,
        hourStart: row?.hour_start,
      });
      if (!key) count += 1;
      return true;
    });
  } catch (e) {
    if (e?.code !== "ENOENT") throw e;
    return 0;
  }
  return count;
}

module.exports = {
  readCodexFileSnapshot,
  sameCodexFileSnapshot,
  validateCodexRebuildFileSnapshots,
  scanCodexUsageLineages,
  scanForForkedCodexRollout,
  scanForInterleavedCodexUsage,
  projectUsageKeysFromQueuePath,
  countMalformedCodexProjectQueueRows,
};
