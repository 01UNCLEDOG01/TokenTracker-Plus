"use strict";

// Global model leaderboard, sourced from Artificial Analysis.
//
// AA publishes its Intelligence Index only through an API that requires a key
// (api/v2, x-api-key), but the public leaderboard page server-renders the same
// dataset into its React flight payload as `initialModels`. TT-plus reads that
// page, extracts the array, and caches the last good snapshot, so the board
// stays useful offline and costs one request per TTL window. No key, no
// maintenance. If AA changes its page format the fetch throws and the cached
// snapshot is served with `stale: true` instead of an empty page.

const fs = require("node:fs");
const path = require("node:path");
const { getTrackerRootDir } = require("./tracker-paths");

const SOURCE_URL = "https://artificialanalysis.ai/leaderboards/models";
const SOURCE_NAME = "Artificial Analysis Intelligence Index";
// Bumped when the row shape changes: a snapshot written by an older build must
// never be served, or the new columns silently render from missing fields.
// Note the lab→mark mapping deliberately lives in the dashboard, not here: it
// changes with branding work, and baking its output into cached rows is what
// made icon edits silently serve stale marks (twice).
const SCHEMA = 4;
const CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const DEFAULT_TIMEOUT_MS = 25_000;
// 上游刚失败过的冷却窗口：没有快照时，同一源在窗口内不再重试。
// 没有它，被墙/断网的用户每开一次页面就要等满 25 秒超时（站主 2026-12-01
// 反馈「首次加载全球模型榜特别慢」，实测正是这条路径）。
const FAILURE_COOLDOWN_MS = 60_000;

// 单飞：同一份快照的并发刷新只打一次上游。
const refreshesInFlight = new Map();
const recentFailures = new Map();

// 后台刷新推迟到响应写完之后再起：undici 首次初始化连接池要一两百毫秒，
// 同步起刷新会把这笔开销算到用户那次请求头上（实测过期缓存仍要 331ms）。
function refreshLater(run) {
  const timer = setTimeout(run, 0);
  timer.unref?.();
}

// AA names the lab behind every model (modelCreatorName) and ships a brand
// colour per lab. Which mark renders for which lab is decided in the dashboard,
// not here: baking that choice into cached rows is what twice served stale
// marks after an icon-only edit.

function cachePath(home) {
  return path.join(getTrackerRootDir({ home }), "global-models-cache.json");
}

function readCache(home) {
  try {
    const value = JSON.parse(fs.readFileSync(cachePath(home), "utf8"));
    const ok = value && typeof value === "object" && value.schema === SCHEMA && Array.isArray(value.items);
    return ok ? value : null;
  } catch {
    return null;
  }
}

function writeCache(home, value) {
  try {
    const file = cachePath(home);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(value));
  } catch {
    // Cache is best effort; a failed write only costs the next network call.
  }
}

function finite(value) {
  // Number(null) is 0, and AA leaves unmeasured fields null: without this
  // guard every unpriced model would rank as intelligence 0 and bill as $0.
  if (value === null || value === undefined || value === "" || typeof value === "boolean") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

// The page streams its payload as a sequence of `self.__next_f.push([1,"…"])`
// string literals that React decodes and concatenates at runtime; the model
// array can span chunk boundaries, so nothing is searched for until every
// literal has been joined back together.
function extractFlightPayload(html) {
  const chunks = [];
  const re = /self\.__next_f\.push\(\[\d+,\s*("(?:[^"\\]|\\.)*")\s*\]\)/g;
  let match = null;
  while ((match = re.exec(html)) !== null) {
    try {
      chunks.push(JSON.parse(match[1]));
    } catch {
      // A literal we cannot decode carries no model data; skip it.
    }
  }
  return chunks.join("");
}

function matchBalanced(text, startIndex) {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = startIndex; i < text.length; i += 1) {
    const c = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (c === "\\") escaped = true;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') inString = true;
    else if (c === "[" || c === "{") depth += 1;
    else if (c === "]" || c === "}") {
      depth -= 1;
      if (depth === 0) return text.slice(startIndex, i + 1);
    }
  }
  return null;
}

function extractInitialModels(flight) {
  const marker = '"initialModels":[';
  const at = flight.indexOf(marker);
  if (at < 0) return null;
  const raw = matchBalanced(flight, at + marker.length - 1);
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function normalizeModel(model) {
  if (!model || typeof model !== "object") return null;
  const intelligence = finite(model.intelligenceIndex);
  if (intelligence === null) return null;
  if (model.deprecated === true) return null;
  const name = typeof model.name === "string" && model.name.trim() ? model.name.trim() : String(model.slug || "");
  if (!name) return null;
  const creator = typeof model.modelCreatorName === "string" ? model.modelCreatorName : "";
  const color = typeof model.modelCreatorColor === "string" && /^#[0-9a-fA-F]{6}$/.test(model.modelCreatorColor.trim())
    ? model.modelCreatorColor.trim().toLowerCase()
    : null;
  return {
    model: String(model.slug || name),
    display_name: name,
    provider: creator,
    provider_color: color,
    intelligence,
    intelligence_is_estimated: model.intelligenceIndexIsEstimated === true,
    omniscience: finite(model.omniscience),
    is_open_weights: model.isOpenWeights === true,
    is_reasoning: model.isReasoning === true,
    context_window_tokens: finite(model.contextWindowTokens),
    input_per_million_usd: finite(model.price1mInputTokens),
    output_per_million_usd: finite(model.price1mOutputTokens),
    cache_hit_per_million_usd: finite(model.cacheHitPrice),
    cache_write_per_million_usd: finite(model.cacheWritePrice),
    median_output_tokens_per_second: finite(model.medianOutputTokensPerSecond),
  };
}

function buildBoard(models) {
  if (!Array.isArray(models)) return [];
  return models
    .map(normalizeModel)
    .filter(Boolean)
    .sort((a, b) => b.intelligence - a.intelligence || a.display_name.localeCompare(b.display_name))
    .map((row, index) => ({ rank: index + 1, ...row }));
}

async function fetchGlobalModels({
  home,
  fetchImpl = fetch,
  nowMs = Date.now(),
  timeoutMs = DEFAULT_TIMEOUT_MS,
  force = false,
  // 有快照就立即返回、刷新丢到后台（stale-while-revalidate）。默认关闭，让
  // 单元测试保持「调用即决定结果」的确定性；本地服务端会显式打开。
  serveStaleImmediately = false,
} = {}) {
  const cacheFile = cachePath(home);
  const cached = readCache(home);
  const cachedAt = Number(cached?.fetched_at_ms);
  if (!force && cached && Number.isFinite(cachedAt) && nowMs - cachedAt < CACHE_TTL_MS) {
    return { ...cached, stale: false };
  }
  if (!force && serveStaleImmediately) {
    if (cached) {
      refreshLater(() => { void refreshGlobalModels({ home, fetchImpl, nowMs, timeoutMs }); });
      return { ...cached, stale: false };
    }
    const failure = recentFailures.get(cacheFile);
    if (failure && nowMs - failure.atMs < FAILURE_COOLDOWN_MS) {
      return { ...emptySnapshot(), error: failure.message, retry_after_ms: FAILURE_COOLDOWN_MS - (nowMs - failure.atMs) };
    }
  }
  return fetchAndCacheGlobalModels({ home, fetchImpl, nowMs, timeoutMs, cached });
}

function emptySnapshot() {
  return {
    schema: SCHEMA,
    fetched_at_ms: null,
    updated_at: null,
    source: SOURCE_NAME,
    source_url: SOURCE_URL,
    items: [],
    stale: false,
  };
}

/** 后台刷新（不经请求等待），同一份快照并发时只打一次上游。 */
function refreshGlobalModels({ home, fetchImpl = fetch, nowMs = Date.now(), timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const cacheFile = cachePath(home);
  const running = refreshesInFlight.get(cacheFile);
  if (running) return running;
  const promise = fetchAndCacheGlobalModels({
    home,
    fetchImpl,
    nowMs,
    timeoutMs,
    cached: readCache(home),
  })
    .catch(() => null)
    .finally(() => refreshesInFlight.delete(cacheFile));
  refreshesInFlight.set(cacheFile, promise);
  return promise;
}

async function fetchAndCacheGlobalModels({ home, fetchImpl = fetch, nowMs = Date.now(), timeoutMs = DEFAULT_TIMEOUT_MS, cached = null }) {
  const cacheFile = cachePath(home);
  try {
    const res = await fetchImpl(SOURCE_URL, {
      headers: {
        Accept: "text/html,application/xhtml+xml,*/*",
        "Accept-Language": "en-US,en;q=0.9",
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0 Safari/537.36",
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`Global models HTTP ${res.status}`);
    const html = await res.text();
    const models = extractInitialModels(extractFlightPayload(html));
    if (!Array.isArray(models)) throw new Error("Global models payload not found");
    const items = buildBoard(models);
    if (!items.length) throw new Error("Global models response is empty");
    const snapshot = {
      schema: SCHEMA,
      fetched_at_ms: nowMs,
      updated_at: new Date(nowMs).toISOString(),
      source: SOURCE_NAME,
      source_url: SOURCE_URL,
      model_count: models.length,
      items,
    };
    writeCache(home, snapshot);
    recentFailures.delete(cacheFile);
    return { ...snapshot, stale: false };
  } catch (error) {
    const message = error?.message || "fetch failed";
    recentFailures.set(cacheFile, { atMs: nowMs, message });
    if (cached) return { ...cached, stale: true, error: message };
    return { ...emptySnapshot(), error: message };
  }
}

module.exports = {
  fetchGlobalModels,
  refreshGlobalModels,
  buildBoard,
  normalizeModel,
  extractFlightPayload,
  extractInitialModels,
  cachePath,
  CACHE_TTL_MS,
  FAILURE_COOLDOWN_MS,
  SCHEMA,
  SOURCE_URL,
  SOURCE_NAME,
};
