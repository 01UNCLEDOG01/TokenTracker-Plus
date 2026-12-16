"use strict";

const crypto = require("node:crypto");
const fssync = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { ensureDir } = require("../../fs");
const {
  addTotals,
  bucketKey,
  expandHomePath,
  getHourlyBucket,
  toNonNegativeInt,
  toUtcHalfHourStart,
} = require("../core/shared");

const MUSE_SCAN_MAX_DEPTH = 8;
const MUSE_READ_CHUNK_BYTES = 8 * 1024 * 1024;
const MUSE_WATERMARK_IDS_MAX = 100;
const MUSE_HEAD_FINGERPRINT_BYTES = 256;
const MUSE_PREFIX_FINGERPRINT_MAX_BYTES = 8 * 1024 * 1024;

function resolveMuseHome(env = process.env) {
  if (env.TOKENTRACKER_MUSE_HOME) return expandHomePath(env.TOKENTRACKER_MUSE_HOME, env);
  return path.join(env.HOME || os.homedir(), ".local", "share", "muse");
}

function collectMuseSessionFiles(dir, files, depth = 0) {
  if (depth > MUSE_SCAN_MAX_DEPTH) return;
  let entries;
  try { entries = fssync.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) collectMuseSessionFiles(full, files, depth + 1);
    else if (entry.isFile() && entry.name === "session.jsonl") files.push(full);
  }
}

function resolveMuseSessionFiles(env = process.env) {
  const sessionsDir = path.join(resolveMuseHome(env), "sessions");
  const files = [];
  collectMuseSessionFiles(sessionsDir, files);
  return files;
}

function resolveMuseDefaultModel(env = process.env) {
  const fallback = "muse";
  try {
    const configHome = env.XDG_CONFIG_HOME || path.join(env.HOME || os.homedir(), ".config");
    const settings = JSON.parse(fssync.readFileSync(path.join(configHome, "muse", "settings.json"), "utf8"));
    return typeof settings?.model === "string" && settings.model.trim() ? settings.model.trim() : fallback;
  } catch {
    return fallback;
  }
}

function* museRecords(entry) {
  if (entry && Array.isArray(entry.children) && entry.retained_frame) {
    for (const child of entry.children) {
      if (!child || typeof child.record_json !== "string") continue;
      try { yield JSON.parse(child.record_json); } catch { /* skip */ }
    }
    return;
  }
  yield entry;
}

function museRangeFingerprint(fd, offset, length) {
  const n = Math.max(0, Number(length) || 0);
  if (n <= 0) return null;
  const buf = Buffer.alloc(n);
  const read = fssync.readSync(fd, buf, 0, n, Math.max(0, Number(offset) || 0));
  if (read <= 0) return null;
  return crypto.createHash("sha256").update(buf.subarray(0, read)).digest("hex");
}

function museHeadFingerprint(fd, size) {
  return museRangeFingerprint(fd, 0, Math.min(MUSE_HEAD_FINGERPRINT_BYTES, Math.max(0, Number(size) || 0)));
}

function musePrefixFingerprint(fd, size) {
  const total = Math.max(0, Number(size) || 0);
  if (total <= 0) return null;
  if (total <= MUSE_PREFIX_FINGERPRINT_MAX_BYTES) {
    const hash = crypto.createHash("sha256");
    let offset = 0;
    const chunk = Buffer.alloc(Math.min(64 * 1024, total));
    while (offset < total) {
      const want = Math.min(chunk.length, total - offset);
      const read = fssync.readSync(fd, chunk, 0, want, offset);
      if (read <= 0) break;
      hash.update(chunk.subarray(0, read));
      offset += read;
    }
    return offset === total ? hash.digest("hex") : null;
  }
  const head = museHeadFingerprint(fd, total);
  const tailLen = Math.min(MUSE_HEAD_FINGERPRINT_BYTES, total);
  const tail = museRangeFingerprint(fd, total - tailLen, tailLen);
  return head && tail ? `${head}:${tail}` : null;
}

function museResumeLooksAppendOnly(fd, prevSize, prev, currentPrefixFp, currentMtimeMs, currentSize) {
  if (prev?.forceRewind === true) return false;
  if (!(prevSize > 0)) return true;
  if (typeof prev?.prefixFp === "string" && prev.prefixFp && prev.prefixFp !== currentPrefixFp) return false;
  if (!prev?.prefixFp && typeof prev?.headFp === "string" && prev.headFp) {
    const head = museHeadFingerprint(fd, prevSize);
    if (head && head !== prev.headFp) return false;
  }
  if (
    Number(currentSize) === Number(prevSize) &&
    Number.isFinite(Number(prev?.mtimeMs)) &&
    Number.isFinite(Number(currentMtimeMs)) &&
    Number(prev.mtimeMs) !== Number(currentMtimeMs)
  ) {
    return false;
  }
  const buf = Buffer.alloc(1);
  const read = fssync.readSync(fd, buf, 0, 1, prevSize - 1);
  return read === 1 && buf[0] === 0x0a;
}

function isMuseSubagentSessionFile(filePath, env = process.env) {
  const sessionsRoot = path.join(resolveMuseHome(env), "sessions");
  const relative = path.relative(sessionsRoot, filePath);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
    const parts = filePath.split(path.sep);
    const sessionIdx = parts.lastIndexOf("session.jsonl");
    return sessionIdx > 0 && parts.slice(0, sessionIdx).includes("subagent");
  }
  return relative.split(path.sep).includes("subagent");
}

function createMuseAdapter({ normalizeHourlyState, enqueueTouchedBuckets }) {
  async function parseMuseIncremental({ sessionFiles, cursors, queuePath, onProgress, env } = {}) {
    await ensureDir(path.dirname(queuePath));
    const state = cursors.muse && typeof cursors.muse === "object" ? cursors.muse : {};
    const seenIds = new Set(Array.isArray(state.seenIds) ? state.seenIds : []);
    const fileOffsets =
      state.fileOffsets && typeof state.fileOffsets === "object" ? { ...state.fileOffsets } : {};
    const files = Array.isArray(sessionFiles) ? sessionFiles : resolveMuseSessionFiles(env || process.env);
    const defaultModel = resolveMuseDefaultModel(env || process.env);

    const hourlyState = normalizeHourlyState(cursors?.hourly);
    const touchedBuckets = new Set();
    const cb = typeof onProgress === "function" ? onProgress : null;
    let recordsProcessed = 0;
    let eventsAggregated = 0;

    const handleRecord = (rec, fileState) => {
      if (!rec || typeof rec !== "object") return;
      const payload = rec.payload;
      if (!payload || typeof payload !== "object") return;
      if (rec.payload_type === "run.model.configured") {
        const modelRec = payload.record;
        const runId = modelRec?.run_stream?.id;
        if (typeof modelRec?.model_id === "string" && modelRec.model_id) {
          if (runId) fileState.runModels[runId] = modelRec.model_id;
          fileState.model = modelRec.model_id;
        }
        return;
      }
      if (rec.payload_type !== "runtime.session") return;
      const event = payload.event;
      if (!event || event.kind !== "goal_usage_attribution") return;
      const usage = event.record;
      const quantity = usage?.quantity;
      if (!quantity || usage.usage_family !== "provider" || quantity.reported !== true) return;
      const usageId = typeof usage.usage_id === "string" ? usage.usage_id : null;
      if (!usageId || seenIds.has(usageId)) return;

      const micros = Number(rec.recorded_at);
      if (fileState.skipThrough && Number.isFinite(micros)) {
        if (micros < fileState.skipThrough) return;
        if (micros === fileState.skipThrough && fileState.skipIds.has(usageId)) return;
      }

      recordsProcessed++;
      const inputTotal = toNonNegativeInt(quantity.input_tokens);
      const output = toNonNegativeInt(quantity.output_tokens);
      const cached = Math.min(toNonNegativeInt(quantity.cached_tokens), inputTotal);
      const reasoning = Math.min(toNonNegativeInt(quantity.reasoning_tokens), output);
      seenIds.add(usageId);
      if (inputTotal === 0 && output === 0) return;

      if (!Number.isFinite(micros) || micros <= 0) return;
      const bucketStart = toUtcHalfHourStart(new Date(Math.floor(micros / 1000)).toISOString());
      if (!bucketStart) return;

      const input = inputTotal - cached;
      const model = fileState.runModels[payload.run_id] || fileState.model || defaultModel;
      const conversations = fileState.counted || fileState.isSubagent ? 0 : 1;
      fileState.counted = true;
      const bucket = getHourlyBucket(hourlyState, "muse", model, bucketStart);
      addTotals(bucket.totals, {
        input_tokens: input,
        cached_input_tokens: cached,
        cache_creation_input_tokens: 0,
        output_tokens: output,
        reasoning_output_tokens: reasoning,
        total_tokens: input + cached + output,
        conversation_count: conversations,
      });
      touchedBuckets.add(bucketKey("muse", model, bucketStart));
      eventsAggregated++;
      if (micros > fileState.watermark) {
        fileState.watermark = micros;
        fileState.watermarkIds = [usageId];
      } else if (micros === fileState.watermark && fileState.watermarkIds.length < MUSE_WATERMARK_IDS_MAX) {
        fileState.watermarkIds.push(usageId);
      }
    };

    for (let fileIdx = 0; fileIdx < files.length; fileIdx++) {
      const filePath = files[fileIdx];
      let fd;
      try { fd = fssync.openSync(filePath, "r"); } catch { continue; }
      let stat;
      try { stat = fssync.fstatSync(fd); } catch {
        try { fssync.closeSync(fd); } catch { /* ignore */ }
        continue;
      }

      const prev = fileOffsets[filePath] || {};
      const prevSize = Number(prev.size) || 0;
      const inodeChanged = typeof prev.ino === "number" && prev.ino !== stat.ino;
      const prefixFp = musePrefixFingerprint(fd, Math.min(prevSize, stat.size));
      const headFp = museHeadFingerprint(fd, stat.size);
      const appendOnly = !inodeChanged && stat.size >= prevSize &&
        museResumeLooksAppendOnly(fd, prevSize, prev, prefixFp, stat.mtimeMs, stat.size);
      const rewound = !appendOnly;
      const startOffset = rewound ? 0 : prevSize;
      if (stat.size <= startOffset) {
        const emptyObserved = stat.size <= 0 && prevSize > 0;
        fileOffsets[filePath] = {
          ...prev,
          size: Math.min(prevSize, stat.size),
          mtimeMs: stat.mtimeMs,
          ino: stat.ino,
          headFp,
          prefixFp: stat.size > 0 ? musePrefixFingerprint(fd, stat.size) : null,
          forceRewind: emptyObserved || prev.forceRewind === true || rewound,
        };
        try { fssync.closeSync(fd); } catch { /* ignore */ }
        continue;
      }

      const fileState = {
        model: prev.model || null,
        runModels: { ...(prev.runModels || {}) },
        counted: prev.counted === true,
        watermark: Number(prev.watermark) || 0,
        watermarkIds: Array.isArray(prev.watermarkIds) ? prev.watermarkIds.slice(0, MUSE_WATERMARK_IDS_MAX) : [],
        skipThrough: rewound ? Number(prev.watermark) || 0 : 0,
        skipIds: new Set(rewound && Array.isArray(prev.watermarkIds) ? prev.watermarkIds : []),
        isSubagent: isMuseSubagentSessionFile(filePath, env || process.env),
      };

      let consumed = 0;
      const consumedHash = crypto.createHash("sha256");
      let hashedPrefix = startOffset === 0;
      if (startOffset > 0 && startOffset <= MUSE_PREFIX_FINGERPRINT_MAX_BYTES) {
        let off = 0;
        const pre = Buffer.alloc(Math.min(64 * 1024, startOffset));
        while (off < startOffset) {
          const want = Math.min(pre.length, startOffset - off);
          const read = fssync.readSync(fd, pre, 0, want, off);
          if (read <= 0) break;
          consumedHash.update(pre.subarray(0, read));
          off += read;
        }
        hashedPrefix = off === startOffset;
      } else if (startOffset > MUSE_PREFIX_FINGERPRINT_MAX_BYTES) {
        hashedPrefix = false;
      }
      {
        let position = startOffset;
        let carry = Buffer.alloc(0);
        while (position < stat.size) {
          const length = Math.min(MUSE_READ_CHUNK_BYTES, stat.size - position);
          const chunk = Buffer.alloc(length);
          const read = fssync.readSync(fd, chunk, 0, length, position);
          if (read <= 0) break;
          position += read;
          const data = carry.length ? Buffer.concat([carry, chunk.subarray(0, read)]) : chunk.subarray(0, read);
          const lastNewline = data.lastIndexOf(0x0a);
          if (lastNewline < 0) { carry = data; continue; }
          const complete = data.subarray(0, lastNewline + 1);
          carry = Buffer.from(data.subarray(lastNewline + 1));
          if (hashedPrefix) consumedHash.update(complete);
          consumed += complete.length;
          for (const line of complete.toString("utf8").split("\n")) {
            if (!line.trim()) continue;
            let entry;
            try { entry = JSON.parse(line); } catch { continue; }
            for (const rec of museRecords(entry)) handleRecord(rec, fileState);
          }
        }
      }
      const runModelKeys = Object.keys(fileState.runModels);
      const keptRunModels = {};
      for (const key of runModelKeys.slice(-50)) keptRunModels[key] = fileState.runModels[key];
      const consumedSize = startOffset + consumed;
      let savedPrefixFp = null;
      if (hashedPrefix && consumedSize <= MUSE_PREFIX_FINGERPRINT_MAX_BYTES) {
        savedPrefixFp = consumedHash.digest("hex");
      } else {
        try { savedPrefixFp = musePrefixFingerprint(fd, consumedSize); } catch { /* best-effort */ }
      }
      fileOffsets[filePath] = {
        size: consumedSize,
        mtimeMs: stat.mtimeMs,
        ino: stat.ino,
        headFp,
        prefixFp: savedPrefixFp,
        forceRewind: false,
        model: fileState.model,
        runModels: keptRunModels,
        counted: fileState.counted,
        watermark: fileState.watermark,
        watermarkIds: fileState.watermarkIds,
      };
      try { fssync.closeSync(fd); } catch { /* ignore */ }
      if (cb) {
        cb({ index: fileIdx + 1, total: files.length, recordsProcessed, eventsAggregated, bucketsQueued: touchedBuckets.size });
      }
    }

    const seenArr = Array.from(seenIds);
    const cappedSeen = seenArr.length > 10_000 ? seenArr.slice(seenArr.length - 10_000) : seenArr;
    const bucketsQueued = await enqueueTouchedBuckets({ queuePath, hourlyState, touchedBuckets });
    const updatedAt = new Date().toISOString();
    hourlyState.updatedAt = updatedAt;
    cursors.hourly = hourlyState;
    cursors.muse = { ...state, seenIds: cappedSeen, fileOffsets, updatedAt };
    return { recordsProcessed, eventsAggregated, bucketsQueued };
  }

  return { parseMuseIncremental };
}

module.exports = {
  resolveMuseHome,
  collectMuseSessionFiles,
  resolveMuseSessionFiles,
  resolveMuseDefaultModel,
  museRangeFingerprint,
  museHeadFingerprint,
  musePrefixFingerprint,
  museResumeLooksAppendOnly,
  isMuseSubagentSessionFile,
  createMuseAdapter,
};
