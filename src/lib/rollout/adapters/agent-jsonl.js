"use strict";
// TT-ENG-V1 E3-A.2 Batch 5: AgentJsonl (autoclaw/cola/tuanjie-cowork/junie/
// opencodereview) + Amp (Sourcegraph) passive readers extracted verbatim from
// rollout.js. Queue hourly-state writeback is injected via
// createAgentJsonlAdapter({ normalizeHourlyState, enqueueTouchedBuckets }).

const fssync = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  resolveAutoClawSessionFiles,
  resolveColaSessionFiles,
  toAgentSessionRecord,
  resolveJunieSessionFiles,
  toJunieRecords,
  resolveOpenCodeReviewSessionFiles,
  toOpenCodeReviewRecord,
  resolveAmpThreadFiles,
  parseAmpThreadUsage,
} = require("../../agent-jsonl-sessions");
const {
  resolveCoworkChatFiles,
  toCoworkSessionRecord,
} = require("../../cowork-sessions");
const { ensureDir } = require("../../fs");
const {
  normalizeModelInput,
  toUtcHalfHourStart,
  getHourlyBucket,
  addTotals,
  bucketKey,
  statAndReadFileIfChangedSync,
} = require("../core/shared");
const {
  OMP_LIKE_MAX_RECORD_BYTES,
  scanOmpLikeTranscript,
} = require("../core/jsonl-scan");

// variant -> resolver + record adapter. `source` is both the variant selector
// and the bucket source key, so the variants never share dedup state.
const AGENT_JSONL_VARIANTS = {
  autoclaw: { resolve: resolveAutoClawSessionFiles, adapt: toAgentSessionRecord },
  cola: { resolve: resolveColaSessionFiles, adapt: toAgentSessionRecord },
  "tuanjie-cowork": { resolve: resolveCoworkChatFiles, adapt: toCoworkSessionRecord },
  junie: { resolve: resolveJunieSessionFiles, adapt: toJunieRecords },
  "opencodereview": { resolve: resolveOpenCodeReviewSessionFiles, adapt: toOpenCodeReviewRecord },
};

const AMP_MAX_SEEN_IDS = 100_000;

function createAgentJsonlAdapter({ normalizeHourlyState, enqueueTouchedBuckets }) {
  async function parseAgentJsonlIncremental({
    projectFiles,
    cursors,
    queuePath,
    env,
    source = "autoclaw",
    onProgress,
  } = {}) {
    await ensureDir(path.dirname(queuePath));
    const variant = Object.prototype.hasOwnProperty.call(AGENT_JSONL_VARIANTS, source) ? source : "autoclaw";
    const { resolve, adapt } = AGENT_JSONL_VARIANTS[variant];
    const state = cursors[variant] && typeof cursors[variant] === "object" ? cursors[variant] : {};
    const seenIds = new Set(Array.isArray(state.seenIds) ? state.seenIds : []);
    const fileOffsets = state.fileOffsets && typeof state.fileOffsets === "object" ? { ...state.fileOffsets } : {};
    const hourlyState = normalizeHourlyState(cursors?.hourly);
    const touchedBuckets = new Set();
    const cb = typeof onProgress === "function" ? onProgress : null;

    const files = Array.isArray(projectFiles)
      ? projectFiles
      : resolve({ env: env || process.env, home: os.homedir() });

    let filesProcessed = 0;
    let eventsAggregated = 0;

    for (let i = 0; i < files.length; i++) {
      const filePath = files[i];
      let stat;
      try { stat = fssync.statSync(filePath); } catch { continue; }

      const prev = fileOffsets[filePath] || {};
      const prevSize = Number(prev.size) || 0;
      const prevIno = prev.ino;
      // Re-read from the start when the file shrank or its inode changed
      // (deleted and recreated); otherwise resume after the last consumed byte.
      const inodeChanged = typeof prevIno === "number" && prevIno !== stat.ino;
      const startOffset = stat.size < prevSize || inodeChanged ? 0 : prevSize;
      if (stat.size <= startOffset) continue;

      // Byte-exact scan with tail protection (see scanOmpLikeTranscript): a
      // half-written tail line stays visible to the next sync instead of being
      // skipped forever once the cursor advances past it.
      let sawRecord = false;
      const committedEndOffset = await scanOmpLikeTranscript(
        filePath,
        startOffset,
        OMP_LIKE_MAX_RECORD_BYTES,
        (entry) => {
        // Adapters receive the file path (Junie's session id lives in the path,
        // not the record) and may return an array when one vendor record holds
        // several usage rows (Junie's per-event modelUsage array).
        const adaptedRecord = adapt(entry, filePath);
        const recordBatch = Array.isArray(adaptedRecord) ? adaptedRecord : (adaptedRecord ? [adaptedRecord] : []);
        for (const record of recordBatch) {
        // A user record carries no usage; only assistant replies open a bucket.
        if (record.type !== "assistant" || !record.message?.usage) continue;

        const usage = record.message.usage;
        const messageId = record.message.id;
        // responseId is the provider's round-trip id. Without it the same reply
        // would be re-counted on every rescan, so an unlabelled record is skipped
        // rather than counted twice.
        if (typeof messageId !== "string" || !messageId || seenIds.has(messageId)) return;

        const ts = record.timestamp;
        const tsIso = typeof ts === "number" ? new Date(ts).toISOString() : String(ts || "");
        const bucketStart = toUtcHalfHourStart(tsIso);
        if (!bucketStart) return;

        const model = normalizeModelInput(record.message.model) || "unknown";
        const delta = {
          input_tokens: usage.input_tokens,
          cached_input_tokens: usage.cache_read_input_tokens,
          cache_creation_input_tokens: usage.cache_creation_input_tokens,
          output_tokens: usage.output_tokens,
          reasoning_output_tokens: usage.output_tokens_details?.reasoning_tokens,
          total_tokens: usage.input_tokens + usage.cache_read_input_tokens +
            usage.cache_creation_input_tokens + usage.output_tokens,
          conversation_count: 1,
        };

        const bucket = getHourlyBucket(hourlyState, variant, model, bucketStart);
        addTotals(bucket.totals, delta);
        touchedBuckets.add(bucketKey(variant, model, bucketStart));
        seenIds.add(messageId);
        eventsAggregated += 1;
        sawRecord = true;
        }
        },
      );

      if (sawRecord || committedEndOffset > startOffset) {
        filesProcessed += 1;
        fileOffsets[filePath] = { size: committedEndOffset, ino: stat.ino, mtime: Math.round(stat.mtimeMs) };
      }
      if (cb) cb({ index: i + 1, total: files.length });
    }

    const bucketsQueued = await enqueueTouchedBuckets({ queuePath, hourlyState, touchedBuckets });
    const updatedAt = new Date().toISOString();
    hourlyState.updatedAt = updatedAt;
    cursors.hourly = hourlyState;
    const seenArr = [...seenIds];
    cursors[variant] = {
      ...state,
      seenIds: seenArr.length > 20_000 ? seenArr.slice(seenArr.length - 20_000) : seenArr,
      fileOffsets,
      updatedAt,
    };

    return { recordsProcessed: eventsAggregated, eventsAggregated, bucketsQueued, filesProcessed };
  }

  async function parseAmpIncremental({
    projectFiles,
    cursors,
    queuePath,
    env,
    onProgress,
  } = {}) {
    await ensureDir(path.dirname(queuePath));
    const variant = "amp";
    const state = cursors[variant] && typeof cursors[variant] === "object" ? cursors[variant] : {};
    const seenIds = new Set(Array.isArray(state.seenIds) ? state.seenIds : []);
    const fileStatKeys = state.fileStatKeys && typeof state.fileStatKeys === "object" ? { ...state.fileStatKeys } : {};
    const hourlyState = normalizeHourlyState(cursors?.hourly);
    const touchedBuckets = new Set();
    const cb = typeof onProgress === "function" ? onProgress : null;

    const files = Array.isArray(projectFiles)
      ? projectFiles
      : resolveAmpThreadFiles({ env: env || process.env, home: os.homedir() });

    let filesProcessed = 0;
    let eventsAggregated = 0;

    for (let i = 0; i < files.length; i++) {
      const filePath = files[i];
      if (cb) cb({ index: i + 1, total: files.length, bucketsQueued: touchedBuckets.size });
      let statKey;
      const readRes = statAndReadFileIfChangedSync(filePath, (st) => {
        statKey = `${st.size}:${st.ino}:${Math.round(st.mtimeMs)}`;
        return fileStatKeys[filePath] !== statKey;
      });
      if (!readRes || readRes.skipped) continue;
      const { stat, raw } = readRes;
      let thread;
      try { thread = JSON.parse(raw); } catch { continue; }
      if (!thread || typeof thread !== "object") continue;
      const rows = parseAmpThreadUsage(thread, { fileMtimeMs: Math.round(stat.mtimeMs) });

      let sawRecord = false;
      for (const record of rows) {
        const messageId = record.message?.id;
        if (typeof messageId !== "string" || !messageId || seenIds.has(messageId)) continue;

        const usage = record.message.usage;
        const ts = record.timestamp;
        const tsIso = typeof ts === "number" ? new Date(ts).toISOString() : String(ts || "");
        const bucketStart = toUtcHalfHourStart(tsIso);
        if (!bucketStart) continue;

        const model = normalizeModelInput(record.message.model) || "unknown";
        const delta = {
          input_tokens: usage.input_tokens,
          cached_input_tokens: usage.cache_read_input_tokens,
          cache_creation_input_tokens: usage.cache_creation_input_tokens,
          output_tokens: usage.output_tokens,
          reasoning_output_tokens: usage.output_tokens_details?.reasoning_tokens,
          total_tokens: usage.input_tokens + usage.cache_read_input_tokens +
            usage.cache_creation_input_tokens + usage.output_tokens,
          conversation_count: 1,
        };

        const bucket = getHourlyBucket(hourlyState, variant, model, bucketStart);
        addTotals(bucket.totals, delta);
        touchedBuckets.add(bucketKey(variant, model, bucketStart));
        seenIds.add(messageId);
        eventsAggregated += 1;
        sawRecord = true;
      }
      if (sawRecord) filesProcessed += 1;
      fileStatKeys[filePath] = statKey;
    }

    const bucketsQueued = await enqueueTouchedBuckets({ queuePath, hourlyState, touchedBuckets });
    const updatedAt = new Date().toISOString();
    hourlyState.updatedAt = updatedAt;
    cursors.hourly = hourlyState;
    const seenArr = [...seenIds];
    cursors[variant] = {
      ...state,
      seenIds: seenArr.length > AMP_MAX_SEEN_IDS ? seenArr.slice(seenArr.length - AMP_MAX_SEEN_IDS) : seenArr,
      fileStatKeys,
      updatedAt,
    };

    return { recordsProcessed: eventsAggregated, eventsAggregated, bucketsQueued, filesProcessed };
  }

  return { parseAgentJsonlIncremental, parseAmpIncremental };
}

module.exports = {
  AGENT_JSONL_VARIANTS,
  AMP_MAX_SEEN_IDS,
  createAgentJsonlAdapter,
};
