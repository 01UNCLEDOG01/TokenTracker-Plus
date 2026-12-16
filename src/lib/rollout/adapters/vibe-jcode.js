"use strict";
// TT-ENG-V1 E3-A.2 Batch 5: Mistral Vibe + Jcode passive readers extracted
// verbatim from rollout.js. Queue hourly-state writeback is injected via
// createVibeJcodeAdapter({ normalizeHourlyState, enqueueTouchedBuckets }).

const fssync = require("node:fs");
const path = require("node:path");
const { ensureDir } = require("../../fs");
const {
  expandHomePath,
  normalizeModelInput,
  toUtcHalfHourStart,
  getHourlyBucket,
  addTotals,
  bucketKey,
  statAndReadFileIfChangedSync,
  jcodeTimestampMs,
} = require("../core/shared");
const { pickWin32ProviderPath } = require("../core/pi-style");
const {
  OMP_LIKE_MAX_RECORD_BYTES,
  scanOmpLikeTranscript,
} = require("../core/jsonl-scan");

const VIBE_SOURCE = "vibe";
const VIBE_DEFAULT_MODEL = "mistral-medium-latest";
const VIBE_MAX_SESSION_DEPTH = 4;

const JCODE_SOURCE = "jcode";
const JCODE_MAX_SEEN_IDS = 20_000;

function resolveVibeSessionFiles(env = process.env) {
  const home = env.HOME || require("node:os").homedir();
  const vibeHome = env.VIBE_HOME
    ? expandHomePath(env.VIBE_HOME, env)
    : (process.platform === "win32"
      ? pickWin32ProviderPath({ env, nativeValue: path.join(home, ".vibe"), wslProviderDir: ".vibe" })
      : path.join(home, ".vibe"));
  if (!vibeHome) return [];
  const root = path.join(vibeHome, "logs", "session");
  if (!fssync.existsSync(root)) return [];
  const files = [];
  const walk = (dir, depth) => {
    let entries;
    try { entries = fssync.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full, depth + 1);
        const meta = path.join(full, "meta.json");
        if (fssync.existsSync(meta)) files.push(meta);
      } else if (
        entry.isFile()
        && depth === 0
        && /_.*\.json$/.test(entry.name)
        && !entry.name.endsWith(".json.tmp")
        && entry.name !== "session_index.json"
      ) {
        // Vibe 1.x legacy: flat <agent>_<id>.json at the session root. The
        // prefix is the agent (subagent) name, so only the underscore and the
        // exclusions separate these from unrelated JSON the user dropped here.
        files.push(full);
      }
    }
  };
  walk(root, 0);
  return files.sort((a, b) => a.localeCompare(b));
}

function vibeStatsFromDocument(doc) {
  if (!doc || typeof doc !== "object") return null;
  const stats = (doc.stats && typeof doc.stats === "object" && doc.stats)
    || (doc.metadata && typeof doc.metadata === "object" && doc.metadata.stats && typeof doc.metadata.stats === "object" && doc.metadata.stats)
    || null;
  if (!stats) return null;
  const int = (value) => (Number.isFinite(Number(value)) ? Math.max(0, Math.floor(Number(value))) : 0);
  const prompt = int(stats.session_prompt_tokens);
  const completion = int(stats.session_completion_tokens);
  const cached = Math.min(prompt, int(stats.session_cached_tokens));
  return {
    input_tokens: prompt - cached,
    cached_input_tokens: cached,
    cache_creation_input_tokens: 0,
    output_tokens: completion,
    reasoning_output_tokens: 0,
    total_tokens: (prompt - cached) + cached + completion,
    conversation_count: 1,
  };
}

function vibeModelFromDocument(doc) {
  const config = (doc && typeof doc === "object" && doc.config && typeof doc.config === "object") ? doc.config : null;
  const metaConfig = (doc && typeof doc === "object" && doc.metadata && typeof doc.metadata === "object" && doc.metadata.config && typeof doc.metadata.config === "object") ? doc.metadata.config : null;
  for (const source of [config, metaConfig]) {
    if (!source) continue;
    if (typeof source.active_model === "string" && source.active_model.trim()) {
      return source.active_model;
    }
    if (Array.isArray(source.models) && source.models.length === 1 && source.models[0] && typeof source.models[0].alias === "string") {
      return source.models[0].alias;
    }
  }
  return VIBE_DEFAULT_MODEL;
}

function vibeTimestampMs(doc, stat) {
  const raw = (doc && typeof doc === "object" && (doc.end_time || doc.start_time))
    || (doc && doc.metadata && (doc.metadata.end_time || doc.metadata.start_time))
    || null;
  const parsed = typeof raw === "string" ? Date.parse(raw) : Number(raw);
  if (Number.isFinite(parsed) && parsed > 0) return parsed;
  return stat.mtimeMs;
}

function resolveJcodeHome(env = process.env) {
  if (env.TOKENTRACKER_JCODE_HOME) return expandHomePath(env.TOKENTRACKER_JCODE_HOME, env);
  const home = env.HOME || require("node:os").homedir();
  if (process.platform === "win32") {
    return pickWin32ProviderPath({ env, nativeValue: path.join(home, ".jcode"), wslProviderDir: ".jcode" });
  }
  return path.join(home, ".jcode");
}

function resolveJcodeSessionFiles(env = process.env) {
  const jcodeHome = resolveJcodeHome(env);
  if (!jcodeHome) return [];
  const sessionsDir = path.join(jcodeHome, "sessions");
  let entries;
  try { entries = fssync.readdirSync(sessionsDir, { withFileTypes: true }); } catch { return []; }
  const files = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (entry.name.startsWith("session_") && entry.name.endsWith(".json")) files.push(path.join(sessionsDir, entry.name));
    if (entry.name.startsWith("session_") && entry.name.endsWith(".journal.jsonl")) files.push(path.join(sessionsDir, entry.name));
  }
  return files.sort((a, b) => a.localeCompare(b));
}

function jcodeSessionKey(filePath) {
  return path.basename(filePath).replace(/\.journal\.jsonl$/, "").replace(/\.json$/, "");
}

function jcodeDeltaFromUsage(tokenUsage) {
  if (!tokenUsage || typeof tokenUsage !== "object") return null;
  const int = (value) => (Number.isFinite(Number(value)) ? Math.max(0, Math.floor(Number(value))) : 0);
  const reportedInput = int(tokenUsage.input_tokens);
  const output = int(tokenUsage.output_tokens);
  const cacheRead = Math.min(int(tokenUsage.cache_read_input_tokens), reportedInput);
  const hasCreationField = Object.prototype.hasOwnProperty.call(tokenUsage, "cache_creation_input_tokens");
  let input;
  let cacheWrite;
  if (hasCreationField || int(tokenUsage.cache_read_input_tokens) > reportedInput) {
    // Split accounting: all four buckets are independent.
    input = reportedInput;
    cacheWrite = int(tokenUsage.cache_creation_input_tokens);
  } else {
    // Subset accounting: cache reads ride inside input_tokens.
    input = reportedInput - cacheRead;
    cacheWrite = 0;
  }
  const reasoning = int(tokenUsage.reasoning_output_tokens);
  const total = input + output + cacheRead + cacheWrite + reasoning;
  if (total <= 0) return null;
  return {
    input_tokens: input,
    cached_input_tokens: cacheRead,
    cache_creation_input_tokens: cacheWrite,
    output_tokens: output,
    reasoning_output_tokens: reasoning,
    total_tokens: total,
    conversation_count: 1,
  };
}

function createVibeJcodeAdapter({ normalizeHourlyState, enqueueTouchedBuckets }) {
  async function parseVibeIncremental({ sessionFiles, cursors, queuePath, onProgress, env } = {}) {
    await ensureDir(path.dirname(queuePath));
    const state = cursors.vibe && typeof cursors.vibe === "object" ? cursors.vibe : {};
    const fileState =
      state.files && typeof state.files === "object" ? { ...state.files } : {};
    const hourlyState = normalizeHourlyState(cursors?.hourly);
    const touchedBuckets = new Set();
    const cb = typeof onProgress === "function" ? onProgress : null;
    let recordsProcessed = 0;
    let eventsAggregated = 0;

    const files = Array.isArray(sessionFiles)
      ? sessionFiles
      : resolveVibeSessionFiles(env || process.env);

    for (let fileIdx = 0; fileIdx < files.length; fileIdx++) {
      const filePath = files[fileIdx];
      const prev = fileState[filePath] || {};
      const readRes = statAndReadFileIfChangedSync(filePath, (st) => !(
        Number(prev.size) === st.size &&
        Number(prev.mtimeMs) === st.mtimeMs &&
        typeof prev.baseline === "object" && prev.baseline
      ));
      if (!readRes || readRes.skipped) continue;
      const { stat, raw } = readRes;
      let doc;
      try {
        doc = JSON.parse(raw);
      } catch {
        // A meta.json rewritten mid-read is not authoritative; retry next sync
        // with the old baseline intact instead of committing a partial delta.
        continue;
      }

      const totals = vibeStatsFromDocument(doc);
      if (!totals) {
        // Not a Vibe session document (legacy-prefix false positive, index
        // file, user JSON). Remember its identity so it is not re-read every
        // sync, but never invent a baseline for it.
        fileState[filePath] = { size: stat.size, mtimeMs: stat.mtimeMs, ino: stat.ino, baseline: { input_tokens: 0, cached_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0 } };
        continue;
      }

      const base = prev.baseline && typeof prev.baseline === "object" ? prev.baseline : {};
      const delta = {
        input_tokens: Math.max(0, totals.input_tokens - (Number(base.input_tokens) || 0)),
        cached_input_tokens: Math.max(0, totals.cached_input_tokens - (Number(base.cached_input_tokens) || 0)),
        cache_creation_input_tokens: 0,
        output_tokens: Math.max(0, totals.output_tokens - (Number(base.output_tokens) || 0)),
        reasoning_output_tokens: 0,
        conversation_count: Math.max(0, 1),
      };
      delta.total_tokens = delta.input_tokens + delta.cached_input_tokens + delta.output_tokens;

      if (delta.total_tokens > 0) {
        const tsMs = vibeTimestampMs(doc, stat);
        const tsIso = new Date(tsMs).toISOString();
        const bucketStart = toUtcHalfHourStart(tsIso);
        if (bucketStart) {
          const model = normalizeModelInput(vibeModelFromDocument(doc)) || VIBE_DEFAULT_MODEL;
          const bucket = getHourlyBucket(hourlyState, VIBE_SOURCE, model, bucketStart);
          addTotals(bucket.totals, delta);
          touchedBuckets.add(bucketKey(VIBE_SOURCE, model, bucketStart));
          recordsProcessed += 1;
          eventsAggregated += 1;
        }
      }

      fileState[filePath] = {
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        ino: stat.ino,
        baseline: {
          input_tokens: totals.input_tokens,
          cached_input_tokens: totals.cached_input_tokens,
          cache_creation_input_tokens: 0,
          output_tokens: totals.output_tokens,
          reasoning_output_tokens: 0,
        },
      };

      if (cb) {
        cb({ index: fileIdx + 1, total: files.length, recordsProcessed, eventsAggregated, bucketsQueued: touchedBuckets.size });
      }
    }

    const bucketsQueued = await enqueueTouchedBuckets({ queuePath, hourlyState, touchedBuckets });
    const updatedAt = new Date().toISOString();
    hourlyState.updatedAt = updatedAt;
    cursors.hourly = hourlyState;
    cursors.vibe = { ...state, files: fileState, updatedAt };
    return { recordsProcessed, eventsAggregated, bucketsQueued, filesProcessed: files.length };
  }

  async function parseJcodeIncremental({ sessionFiles, cursors, queuePath, onProgress, env } = {}) {
    await ensureDir(path.dirname(queuePath));
    const state = cursors.jcode && typeof cursors.jcode === "object" ? cursors.jcode : {};
    const seenIds = new Set(Array.isArray(state.seenIds) ? state.seenIds : []);
    const fileState =
      state.files && typeof state.files === "object" ? { ...state.files } : {};
    const hourlyState = normalizeHourlyState(cursors?.hourly);
    const touchedBuckets = new Set();
    const cb = typeof onProgress === "function" ? onProgress : null;
    let recordsProcessed = 0;
    let eventsAggregated = 0;

    const files = Array.isArray(sessionFiles)
      ? sessionFiles
      : resolveJcodeSessionFiles(env || process.env);

    const countMessage = (sessionKey, message, modelFallback, fallbackMs) => {
      if (!message || typeof message !== "object") return false;
      if (message.role !== "assistant") return false;
      const delta = jcodeDeltaFromUsage(message.token_usage);
      if (!delta) return false;
      // One namespace across snapshots and journals: a message that migrates
      // from the journal into a rewritten snapshot must not count twice.
      const messageKey = (typeof message.id === "string" && message.id)
        || `${message.timestamp || ""}|${delta.total_tokens}`;
      const dedupKey = `jcode:${sessionKey}:${messageKey}`;
      if (seenIds.has(dedupKey)) return false;
      seenIds.add(dedupKey);

      const tsMs = jcodeTimestampMs(message.timestamp, fallbackMs);
      const bucketStart = toUtcHalfHourStart(new Date(tsMs).toISOString());
      if (!bucketStart) return true;
      const model = normalizeModelInput(modelFallback) || "jcode-unknown";
      const bucket = getHourlyBucket(hourlyState, JCODE_SOURCE, model, bucketStart);
      addTotals(bucket.totals, delta);
      touchedBuckets.add(bucketKey(JCODE_SOURCE, model, bucketStart));
      eventsAggregated += 1;
      return true;
    };

    for (let fileIdx = 0; fileIdx < files.length; fileIdx++) {
      const filePath = files[fileIdx];
      const isJournal = filePath.endsWith(".journal.jsonl");
      const prev = fileState[filePath] || {};
      if (isJournal) {
        let stat;
        try { stat = fssync.statSync(filePath); } catch { continue; }
        const inodeChanged = typeof prev.ino === "number" && prev.ino !== stat.ino;
        const startOffset = stat.size < Number(prev.size) || inodeChanged ? 0 : Number(prev.size) || 0;
        if (stat.size <= startOffset) continue;
        const sessionKey = jcodeSessionKey(filePath);
        let journalModel = null;
        const committedEndOffset = await scanOmpLikeTranscript(
          filePath,
          startOffset,
          OMP_LIKE_MAX_RECORD_BYTES,
          (entry) => {
            if (!entry || typeof entry !== "object") return;
            const meta = entry.meta && typeof entry.meta === "object" ? entry.meta : {};
            if (typeof meta.model === "string" && meta.model) journalModel = meta.model;
            const messages = Array.isArray(entry.append_messages) ? entry.append_messages : [];
            for (const message of messages) {
              if (countMessage(sessionKey, message, meta.model || journalModel, stat.mtimeMs)) {
                recordsProcessed += 1;
              }
            }
          },
        );
        fileState[filePath] = {
          size: Math.min(committedEndOffset, stat.size),
          mtimeMs: stat.mtimeMs,
          ino: stat.ino,
        };
      } else {
        const readRes = statAndReadFileIfChangedSync(filePath, (st) => !(
          Number(prev.size) === st.size &&
          Number(prev.mtimeMs) === st.mtimeMs &&
          prev.scanned === true
        ));
        if (!readRes || readRes.skipped) continue;
        const { stat, raw } = readRes;
        let doc;
        try {
          doc = JSON.parse(raw);
        } catch {
          continue; // Snapshot rewritten mid-read; retry next sync.
        }
        const sessionKey = jcodeSessionKey(filePath);
        const messages = Array.isArray(doc?.messages) ? doc.messages : [];
        for (const message of messages) {
          if (countMessage(sessionKey, message, doc?.model, stat.mtimeMs)) {
            recordsProcessed += 1;
          }
        }
        fileState[filePath] = { size: stat.size, mtimeMs: stat.mtimeMs, ino: stat.ino, scanned: true };
      }

      if (cb) {
        cb({ index: fileIdx + 1, total: files.length, recordsProcessed, eventsAggregated, bucketsQueued: touchedBuckets.size });
      }
    }

    const bucketsQueued = await enqueueTouchedBuckets({ queuePath, hourlyState, touchedBuckets });
    const updatedAt = new Date().toISOString();
    hourlyState.updatedAt = updatedAt;
    cursors.hourly = hourlyState;
    const seenArr = Array.from(seenIds);
    cursors.jcode = {
      ...state,
      seenIds: seenArr.length > JCODE_MAX_SEEN_IDS ? seenArr.slice(seenArr.length - JCODE_MAX_SEEN_IDS) : seenArr,
      files: fileState,
      updatedAt,
    };
    return { recordsProcessed, eventsAggregated, bucketsQueued };
  }

  return { parseVibeIncremental, parseJcodeIncremental };
}

module.exports = {
  VIBE_SOURCE, VIBE_DEFAULT_MODEL, VIBE_MAX_SESSION_DEPTH,
  resolveVibeSessionFiles, vibeStatsFromDocument, vibeModelFromDocument, vibeTimestampMs,
  JCODE_SOURCE, JCODE_MAX_SEEN_IDS, resolveJcodeHome, resolveJcodeSessionFiles,
  jcodeSessionKey, jcodeDeltaFromUsage,
  createVibeJcodeAdapter,
};
