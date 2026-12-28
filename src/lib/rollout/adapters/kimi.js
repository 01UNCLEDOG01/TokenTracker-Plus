"use strict";
// TT-ENG-V1 E3-A.2 Batch 7: Kimi + KimiCode wire readers (verbatim).
const fssync = require("node:fs");
const path = require("node:path");
const wsl = require("../../wsl-probe");
const { ensureDir } = require("../../fs");
const {
  OMP_LIKE_MAX_RECORD_BYTES,
  scanOmpLikeTranscript,
} = require("../core/jsonl-scan");
const {
  expandHomePath, toNonNegativeInt, normalizeModelInput,
  toUtcHalfHourStart, getHourlyBucket, addTotals, bucketKey,
  getProjectBucket, projectBucketKey,
  initTotals, subtractTotals, totalsKey,
} = require("../core/shared");
const { pickWin32ProviderPath } = require("../core/pi-style");

function resolveKimiDefaultModel(env = process.env) {
  const fallback = "kimi-for-coding";
  try {
    const home = env.HOME || require("node:os").homedir();
    const cfgPath = path.join(env.KIMI_HOME || path.join(home, ".kimi"), "config.toml");
    const raw = fssync.readFileSync(cfgPath, "utf8");
    const defaultMatch = raw.match(/^\s*default_model\s*=\s*"([^"]+)"/m);
    if (!defaultMatch) return fallback;
    const sectionKey = defaultMatch[1];
    const escaped = sectionKey.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const sectionRe = new RegExp(
      `\\[models\\."${escaped}"\\]([\\s\\S]*?)(?:\\n\\[|$)`,
    );
    const section = raw.match(sectionRe);
    if (section) {
      const modelMatch = section[1].match(/^\s*model\s*=\s*"([^"]+)"/m);
      if (modelMatch && modelMatch[1]) return modelMatch[1];
    }
    if (sectionKey.includes("/")) return sectionKey.split("/").pop();
    return sectionKey || fallback;
  } catch {
    return fallback;
  }
}

function resolveKimiHome(env = process.env) {
  const home = require("node:os").homedir();
  const explicit = typeof env?.KIMI_HOME === "string" ? env.KIMI_HOME.trim() : "";
  if (explicit) return path.resolve(explicit);
  if (process.platform === "win32") {
    return pickWin32ProviderPath({
      env,
      nativeValue: path.join(home, ".kimi"),
      wslProviderDir: ".kimi",
    });
  }
  return path.join(home, ".kimi");
}

function resolveKimiWireFiles(env = process.env) {
  const kimiHome = resolveKimiHome(env);
  if (!kimiHome) return [];
  const sessionsDir = path.join(kimiHome, "sessions");
  if (!fssync.existsSync(sessionsDir)) return [];
  const files = [];
  try {
    for (const ws of fssync.readdirSync(sessionsDir)) {
      const wsDir = path.join(sessionsDir, ws);
      let wsStat;
      try { wsStat = fssync.statSync(wsDir); } catch { continue; }
      if (!wsStat.isDirectory()) continue;
      for (const sess of fssync.readdirSync(wsDir)) {
        const wireFile = path.join(wsDir, sess, "wire.jsonl");
        if (fssync.existsSync(wireFile)) files.push(wireFile);
      }
    }
  } catch { /* ignore */ }
  return files;
}

function resolveKimiCodeHome(env = process.env) {
  const home = require("node:os").homedir();
  const explicit = typeof env?.KIMI_CODE_HOME === "string" ? env.KIMI_CODE_HOME.trim() : "";
  if (explicit) return path.resolve(explicit);
  if (process.platform === "win32") {
    return pickWin32ProviderPath({
      env,
      nativeValue: path.join(home, ".kimi-code"),
      wslProviderDir: ".kimi-code",
    });
  }
  return path.join(home, ".kimi-code");
}

function walkKimiCodeWireFiles(sessionsDir) {
  const files = [];
  if (!sessionsDir || !fssync.existsSync(sessionsDir)) return files;
  const walk = (dir, depth) => {
    if (depth > 5) return;
    let entries;
    try { entries = fssync.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full, depth + 1);
      else if (ent.name === "wire.jsonl") files.push(full);
    }
  };
  walk(sessionsDir, 0);
  return files;
}

function resolveKimiDesktopHome(env = process.env) {
  const appData = typeof env?.APPDATA === "string" ? env.APPDATA.trim() : "";
  if (!appData) return null;
  return path.join(appData, "kimi-desktop", "daimon-share", "daimon", "runtime", "kimi-code", "home");
}

function resolveKimiCodeWireFiles(env = process.env) {
  const kimiHome = resolveKimiCodeHome(env);
  const files = walkKimiCodeWireFiles(kimiHome ? path.join(kimiHome, "sessions") : null);
  const explicit = typeof env?.KIMI_CODE_HOME === "string" ? env.KIMI_CODE_HOME.trim() : "";
  if (!explicit) {
    const desktopHome = resolveKimiDesktopHome(env);
    if (desktopHome && path.resolve(desktopHome) !== path.resolve(kimiHome || "")) {
      for (const file of walkKimiCodeWireFiles(path.join(desktopHome, "sessions"))) {
        if (!files.includes(file)) files.push(file);
      }
    }
  }
  return files;
}

function resolveKimiCodeDefaultModel(env = process.env) {
  const fallback = "kimi-for-coding";
  try {
    const kimiHome = resolveKimiCodeHome(env);
    if (!kimiHome) return fallback;
    const cfgPath = path.join(kimiHome, "config.toml");
    const raw = fssync.readFileSync(cfgPath, "utf8");
    const m = raw.match(/^\s*default_model\s*=\s*"([^"]+)"/m);
    if (!m) return fallback;
    return m[1].includes("/") ? m[1].split("/").pop() : m[1] || fallback;
  } catch {
    return fallback;
  }
}

function kimiCodeModelAlias(value) {
  if (typeof value !== "string" || !value) return null;
  return value.includes("/") ? value.split("/").pop() : value;
}

function createKimiAdapter({ normalizeHourlyState, enqueueTouchedBuckets, enqueueTouchedProjectBuckets, normalizeProjectState, resolveProjectContextForPath }) {
  async function parseKimiIncremental({ wireFiles, cursors, queuePath, projectQueuePath, publicRepoResolver, onProgress, env, model } = {}) {
    await ensureDir(path.dirname(queuePath));
    const kimiState = cursors.kimi && typeof cursors.kimi === "object" ? cursors.kimi : {};
    const seenIds = new Set(Array.isArray(kimiState.seenIds) ? kimiState.seenIds : []);
    const fileOffsets =
      kimiState.fileOffsets && typeof kimiState.fileOffsets === "object"
        ? { ...kimiState.fileOffsets }
        : {};

    const files = Array.isArray(wireFiles)
      ? wireFiles
      : resolveKimiWireFiles(env || process.env);
    const kimiModel = model || resolveKimiDefaultModel(env || process.env);
    if (files.length === 0) {
      cursors.kimi = { ...kimiState, seenIds: Array.from(seenIds), fileOffsets, updatedAt: new Date().toISOString() };
      return { recordsProcessed: 0, eventsAggregated: 0, bucketsQueued: 0 };
    }

    const hourlyState = normalizeHourlyState(cursors?.hourly);
    const touchedBuckets = new Set();
    const projectEnabled = typeof projectQueuePath === "string" && projectQueuePath.length > 0;
    const projectState = projectEnabled ? normalizeProjectState(cursors?.projectHourly) : null;
    const projectTouchedBuckets = projectEnabled ? new Set() : null;
    const projectMetaCache = projectEnabled ? new Map() : null;
    const publicRepoCache = projectEnabled ? new Map() : null;
    const projectContextByCwd = projectEnabled ? new Map() : null;
    const cb = typeof onProgress === "function" ? onProgress : null;
    let recordsProcessed = 0;
    let eventsAggregated = 0;

    for (let fileIdx = 0; fileIdx < files.length; fileIdx++) {
      const filePath = files[fileIdx];
      let stat;
      try { stat = fssync.statSync(filePath); } catch { continue; }

      const prevEntry = fileOffsets[filePath] || {};
      const prevSize = Number(prevEntry.size) || 0;
      const prevIno = prevEntry.ino;
      const inodeChanged = typeof prevIno === "number" && prevIno !== stat.ino;
      const startOffset = stat.size < prevSize || inodeChanged ? 0 : prevSize;
      if (stat.size <= startOffset) continue;

      let fileCwd = null;
      let fileProjectScope = null;
      const committedEndOffset = await scanOmpLikeTranscript(
        filePath,
        startOffset,
        OMP_LIKE_MAX_RECORD_BYTES,
        async (entry) => {
          // The loop event stamps the workspace cwd; the first one seen wins and
          // attributes every delta this file contributes to the project queue.
          if (!fileCwd) {
            const recordCwd = entry?.event?.display?.cwd || entry?.cwd || null;
            if (typeof recordCwd === "string" && recordCwd) {
              fileCwd = recordCwd;
              if (projectEnabled && projectState) {
                const cached = projectContextByCwd.get(fileCwd);
                if (cached !== undefined) {
                  fileProjectScope = cached;
                } else {
                  const projectContext = await resolveProjectContextForPath({
                    startDir: wsl.mapWslCwdToUnc(fileCwd, filePath),
                    projectMetaCache,
                    publicRepoCache,
                    publicRepoResolver,
                    projectState,
                  });
                  fileProjectScope = {
                    projectRef: projectContext?.projectRef || null,
                    projectKey: projectContext?.projectKey || null,
                  };
                  projectContextByCwd.set(fileCwd, fileProjectScope);
                }
              }
            }
          }

          const msg = entry.message;
          if (!msg || msg.type !== "StatusUpdate") return;

          const payload = msg.payload;
          if (!payload) return;
          const { token_usage, message_id } = payload;
          if (!token_usage || !message_id) return;
          if (seenIds.has(message_id)) return;

          recordsProcessed++;

          const input = toNonNegativeInt(token_usage.input_other);
          const output = toNonNegativeInt(token_usage.output);
          const cacheRead = toNonNegativeInt(token_usage.input_cache_read);
          const cacheCreation = toNonNegativeInt(token_usage.input_cache_creation);
          if (input === 0 && output === 0 && cacheRead === 0 && cacheCreation === 0) {
            seenIds.add(message_id);
            return;
          }

          const epochSec = entry.timestamp ?? payload.timestamp;
          if (epochSec == null || !Number.isFinite(Number(epochSec))) return;
          const tsIso = new Date(Number(epochSec) * 1000).toISOString();
          const bucketStart = toUtcHalfHourStart(tsIso);
          if (!bucketStart) return;

          const delta = {
            input_tokens: input,
            cached_input_tokens: cacheRead,
            cache_creation_input_tokens: cacheCreation,
            output_tokens: output,
            reasoning_output_tokens: 0,
            total_tokens: input + output + cacheRead + cacheCreation,
            conversation_count: 1,
          };

          const bucket = getHourlyBucket(hourlyState, "kimi", kimiModel, bucketStart);
          addTotals(bucket.totals, delta);
          touchedBuckets.add(bucketKey("kimi", kimiModel, bucketStart));
          if (fileProjectScope?.projectRef && fileProjectScope?.projectKey) {
            const projectBucket = getProjectBucket(
              projectState,
              fileProjectScope.projectKey,
              "kimi",
              bucketStart,
              fileProjectScope.projectRef,
            );
            addTotals(projectBucket.totals, delta);
            projectTouchedBuckets.add(projectBucketKey(fileProjectScope.projectKey, "kimi", bucketStart));
          }
          seenIds.add(message_id);
          eventsAggregated++;

          if (cb) {
            cb({
              index: fileIdx + 1,
              total: files.length,
              recordsProcessed,
              eventsAggregated,
              bucketsQueued: touchedBuckets.size,
            });
          }
        },
      );

      let postStat = stat;
      try { postStat = fssync.statSync(filePath); } catch {}
      const inodeReplaced =
        typeof postStat.ino === "number" &&
        typeof stat.ino === "number" &&
        postStat.ino !== stat.ino;
      fileOffsets[filePath] = inodeReplaced
        ? { size: 0, mtimeMs: 0, ino: postStat.ino }
        : {
            size: Math.min(committedEndOffset, postStat.size),
            mtimeMs: postStat.mtimeMs,
            ino: postStat.ino,
          };
    }

    // Cap seenIds to last 10k to bound cursor state size
    const seenArr = Array.from(seenIds);
    const cappedSeen = seenArr.length > 10_000 ? seenArr.slice(seenArr.length - 10_000) : seenArr;

    const bucketsQueued = await enqueueTouchedBuckets({ queuePath, hourlyState, touchedBuckets });
    const projectBucketsQueued = projectEnabled
      ? await enqueueTouchedProjectBuckets({ projectQueuePath, projectState, projectTouchedBuckets })
      : 0;
    const updatedAt = new Date().toISOString();
    hourlyState.updatedAt = updatedAt;
    cursors.hourly = hourlyState;
    if (projectState) {
      projectState.updatedAt = updatedAt;
      cursors.projectHourly = projectState;
    }
    cursors.kimi = { ...kimiState, seenIds: cappedSeen, fileOffsets, updatedAt };

    return { recordsProcessed, eventsAggregated, bucketsQueued, projectBucketsQueued };
  }

  async function parseKimiCodeIncremental({ wireFiles, cursors, queuePath, onProgress, env, model } = {}) {
    await ensureDir(path.dirname(queuePath));
    const state = cursors.kimiCode && typeof cursors.kimiCode === "object" ? cursors.kimiCode : {};
    const seenIds = new Set(Array.isArray(state.seenIds) ? state.seenIds : []);
    const fileOffsets =
      state.fileOffsets && typeof state.fileOffsets === "object" ? { ...state.fileOffsets } : {};

    const files = Array.isArray(wireFiles) ? wireFiles : resolveKimiCodeWireFiles(env || process.env);
    const fallbackModel = model || resolveKimiCodeDefaultModel(env || process.env);
    if (files.length === 0) {
      cursors.kimiCode = { ...state, seenIds: Array.from(seenIds), fileOffsets, updatedAt: new Date().toISOString() };
      return { recordsProcessed: 0, eventsAggregated: 0, bucketsQueued: 0 };
    }

    const hourlyState = normalizeHourlyState(cursors?.hourly);
    const touchedBuckets = new Set();
    const cb = typeof onProgress === "function" ? onProgress : null;
    let recordsProcessed = 0;
    let eventsAggregated = 0;

    for (let fileIdx = 0; fileIdx < files.length; fileIdx++) {
      const filePath = files[fileIdx];
      let stat;
      try { stat = fssync.statSync(filePath); } catch { continue; }

      const prevEntry = fileOffsets[filePath] || {};
      const prevSize = Number(prevEntry.size) || 0;
      const prevIno = prevEntry.ino;
      const inodeChanged = typeof prevIno === "number" && prevIno !== stat.ino;
      const startOffset = stat.size < prevSize || inodeChanged ? 0 : prevSize;
      // Persist the latest config/profile/request model so an incremental read
      // starting after that declaration keeps the same attribution.
      let fileModel = (typeof prevEntry.model === "string" && prevEntry.model) || fallbackModel;
      if (stat.size <= startOffset) continue;

      const committedEndOffset = await scanOmpLikeTranscript(
        filePath,
        startOffset,
        OMP_LIKE_MAX_RECORD_BYTES,
        (entry) => {
          // Kimi Code 2.x can bind or reroute the model without config.update.
          // These records precede step.end and carry the model actually requested.
          if (["config.update", "profile.bind", "llm.request"].includes(entry.type)) {
            const alias = kimiCodeModelAlias(entry.modelAlias || entry.model);
            if (alias) fileModel = alias;
            return;
          }

          const evt =
            entry.type === "context.append_loop_event" && entry.event && typeof entry.event === "object"
              ? entry.event
              : entry;
          if (!evt || evt.type !== "step.end") return;
          const usage = evt.usage;
          if (!usage || typeof usage !== "object") return;
          const id = evt.uuid;
          if (!id || seenIds.has(id)) return;

          recordsProcessed++;

          // kimi-code's wire usage comes in two shapes across versions:
          //  - camelCase (proto 0.6.0+, current): { inputOther, inputCacheRead,
          //    inputCacheCreation, output } where inputOther is already fresh
          //    (non-cached) input — this is `response.usage` straight from the LLM
          //    adapter (verified in @moonshot-ai/kimi-code 0.6.0/0.7.0/0.9.0).
          //  - Anthropic-style (older): { input_tokens, output_tokens,
          //    cache_read_input_tokens, cache_creation_input_tokens }. OpenAI-compat
          //    models fold cached reads into input_tokens and expose them via
          //    input_tokens_details.cached_tokens — subtract so we never double-count.
          // step.end and usage.record carry the SAME per-step usage object, so we
          // read only step.end here (reading both would double-count ~2x).
          let cacheCreation;
          let cacheRead;
          let input;
          let output;
          if (usage.inputOther != null) {
            input = toNonNegativeInt(usage.inputOther);
            cacheRead = toNonNegativeInt(usage.inputCacheRead);
            cacheCreation = toNonNegativeInt(usage.inputCacheCreation);
            output = toNonNegativeInt(usage.output);
          } else {
            cacheCreation = toNonNegativeInt(usage.cache_creation_input_tokens);
            if (usage.cache_read_input_tokens != null) {
              cacheRead = toNonNegativeInt(usage.cache_read_input_tokens);
              input = toNonNegativeInt(usage.input_tokens);
            } else {
              const details =
                usage.input_tokens_details && typeof usage.input_tokens_details === "object"
                  ? usage.input_tokens_details
                  : null;
              const cached = toNonNegativeInt(details ? details.cached_tokens : 0);
              cacheRead = cached;
              input = Math.max(0, toNonNegativeInt(usage.input_tokens) - cached);
            }
            output = toNonNegativeInt(usage.output_tokens);
          }
          if (input === 0 && output === 0 && cacheRead === 0 && cacheCreation === 0) {
            seenIds.add(id);
            return;
          }

          const ms = entry.time ?? evt.time;
          if (ms == null || !Number.isFinite(Number(ms))) return;
          const tsIso = new Date(Number(ms)).toISOString();
          const bucketStart = toUtcHalfHourStart(tsIso);
          if (!bucketStart) return;

          const delta = {
            input_tokens: input,
            cached_input_tokens: cacheRead,
            cache_creation_input_tokens: cacheCreation,
            output_tokens: output,
            reasoning_output_tokens: 0,
            total_tokens: input + output + cacheRead + cacheCreation,
            conversation_count: 1,
          };

          const bucket = getHourlyBucket(hourlyState, "kimi", fileModel, bucketStart);
          addTotals(bucket.totals, delta);
          touchedBuckets.add(bucketKey("kimi", fileModel, bucketStart));
          seenIds.add(id);
          eventsAggregated++;

          if (cb) {
            cb({
              index: fileIdx + 1,
              total: files.length,
              recordsProcessed,
              eventsAggregated,
              bucketsQueued: touchedBuckets.size,
            });
          }
        },
      );

      let postStat = stat;
      try { postStat = fssync.statSync(filePath); } catch {}
      const inodeReplaced =
        typeof postStat.ino === "number" &&
        typeof stat.ino === "number" &&
        postStat.ino !== stat.ino;
      fileOffsets[filePath] = inodeReplaced
        ? { size: 0, mtimeMs: 0, ino: postStat.ino, model: fileModel }
        : {
            size: Math.min(committedEndOffset, postStat.size),
            mtimeMs: postStat.mtimeMs,
            ino: postStat.ino,
            model: fileModel,
          };
    }

    const seenArr = Array.from(seenIds);
    const cappedSeen = seenArr.length > 10_000 ? seenArr.slice(seenArr.length - 10_000) : seenArr;

    const bucketsQueued = await enqueueTouchedBuckets({ queuePath, hourlyState, touchedBuckets });
    const updatedAt = new Date().toISOString();
    hourlyState.updatedAt = updatedAt;
    cursors.hourly = hourlyState;
    cursors.kimiCode = { ...state, seenIds: cappedSeen, fileOffsets, updatedAt };

    return { recordsProcessed, eventsAggregated, bucketsQueued };
  }

  return { parseKimiIncremental, parseKimiCodeIncremental };
}

module.exports = {
  resolveKimiHome, resolveKimiWireFiles, resolveKimiDefaultModel,
  resolveKimiCodeHome, resolveKimiCodeWireFiles, resolveKimiCodeDefaultModel,
  createKimiAdapter,
};
