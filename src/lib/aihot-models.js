"use strict";

// Global model leaderboard, second source: AIHOT (aihot.news).
//
// Owner ruling 2026-11-03: the Global Models page keeps BOTH boards — the
// Artificial Analysis intelligence index and AIHOT's 综合榜 — as switchable
// tabs. AIHOT server-renders its whole table into plain HTML (no JSON API, no
// CORS headers), so this module reads the page once per TTL window, parses the
// rows, and caches the last good snapshot exactly like global-models.js. If
// AIHOT changes its markup the parse throws and the cached snapshot is served
// with `stale: true` instead of an empty board.
//
// Row shape (one <tr data-slug=...>): rank / model+provider / release date /
// eval count+coverage / cache price ¥ / input price ¥ / output price ¥ /
// AIHOT score. Prices are CNY per million tokens as published.

const { getTrackerRootDir } = require("./tracker-paths");
const { derivedCachePath, readDerivedJson, writeDerivedJson } = require("./derived-cache");

const SOURCE_URL = "https://aihot.news/leaderboard";
const SOURCE_NAME = "AIHOT Leaderboard";
// SCHEMA 2: the pre-category build wrote snapshots without `category`;
// bumping discards them instead of serving category-less rows to a UI that
// switches per category (the stale-cache hang fixed 2026-11-03).
const SCHEMA = 2;
const CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const DEFAULT_TIMEOUT_MS = 25_000;
const MAX_CACHE_BYTES = 8 * 1024 * 1024;
const MAX_BOARD_ITEMS = 10_000;
// 见 global-models.js 同名字段：上游失败后的冷却窗口 + 单飞刷新。
const FAILURE_COOLDOWN_MS = 60_000;
const refreshesInFlight = new Map();
const recentFailures = new Map();

// 后台刷新推迟到响应写完之后再起（理由同 global-models.js 的 refreshLater）。
function refreshLater(run) {
  const timer = setTimeout(run, 0);
  timer.unref?.();
}

// AIHOT ships one SSR page per category tab (owner request 2026-11-03: surface
// all five boards, not just 综合). Key → path segment + zh label; "overall" is
// the bare /leaderboard page.
const CATEGORIES = {
  overall: { path: "/leaderboard", label: "综合" },
  coding: { path: "/leaderboard/category/coding", label: "编程" },
  reasoning: { path: "/leaderboard/category/reasoning", label: "科研" },
  professional: { path: "/leaderboard/category/professional", label: "专业办公" },
  knowledge: { path: "/leaderboard/category/knowledge", label: "知识问答" },
};

function categoryKey(value) {
  // Return only literals, never a caller's property name or coerced object.
  switch (value) {
    case "coding": return "coding";
    case "reasoning": return "reasoning";
    case "professional": return "professional";
    case "knowledge": return "knowledge";
    default: return "overall";
  }
}

function categorySourceUrl(category) {
  switch (categoryKey(category)) {
    case "coding": return "https://aihot.news/leaderboard/category/coding";
    case "reasoning": return "https://aihot.news/leaderboard/category/reasoning";
    case "professional": return "https://aihot.news/leaderboard/category/professional";
    case "knowledge": return "https://aihot.news/leaderboard/category/knowledge";
    default: return SOURCE_URL;
  }
}

function cachePath(home, category) {
  const root = getTrackerRootDir({ home });
  switch (categoryKey(category)) {
    case "coding": return derivedCachePath(root, "aihot-models-cache-coding.json");
    case "reasoning": return derivedCachePath(root, "aihot-models-cache-reasoning.json");
    case "professional": return derivedCachePath(root, "aihot-models-cache-professional.json");
    case "knowledge": return derivedCachePath(root, "aihot-models-cache-knowledge.json");
    default: return derivedCachePath(root, "aihot-models-cache.json");
  }
}

function boundedText(value, required = false) {
  if (typeof value !== "string" || value.length > 512 || /[\u0000-\u001f\u007f]/.test(value) ||
      (required && !value.trim())) return null;
  return value;
}

function projectedNumber(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

// Project public leaderboard fields only. Do not persist the HTML, opaque
// response fields, arbitrary cache metadata, or caller-selected paths/URLs.
function projectBoardSnapshot(value, category, nowMs) {
  const key = categoryKey(category);
  if (!value || value.schema !== SCHEMA || !Array.isArray(value.items) ||
      !value.items.length || value.items.length > MAX_BOARD_ITEMS ||
      (value.category != null && value.category !== key)) return null;
  const fetchedAt = projectedNumber(value.fetched_at_ms);
  if (fetchedAt === null || fetchedAt < 0 || fetchedAt > nowMs ||
      !Number.isFinite(new Date(fetchedAt).getTime())) return null;
  const items = [];
  for (const row of value.items) {
    const model = boundedText(row?.model, true);
    const displayName = boundedText(row?.display_name, true);
    const provider = boundedText(row?.provider);
    const score = projectedNumber(row?.score);
    if (!model || !displayName || provider === null || score === null ||
        !Number.isInteger(row?.rank) || row.rank < 1) return null;
    items.push({
      rank: row.rank, model, display_name: displayName, provider,
      provider_color: null, score, release_date: boundedText(row.release_date),
      eval_count: projectedNumber(row.eval_count),
      eval_coverage_percent: projectedNumber(row.eval_coverage_percent),
      cache_per_million_cny: projectedNumber(row.cache_per_million_cny),
      input_per_million_cny: projectedNumber(row.input_per_million_cny),
      output_per_million_cny: projectedNumber(row.output_per_million_cny),
    });
  }
  return {
    schema: SCHEMA, fetched_at_ms: fetchedAt, updated_at: new Date(fetchedAt).toISOString(),
    source: SOURCE_NAME, source_url: categorySourceUrl(key), category: key,
    category_label: CATEGORIES[key].label, model_count: items.length, items,
  };
}

function readCache(cacheFile, category, nowMs) {
  return projectBoardSnapshot(readDerivedJson(cacheFile, MAX_CACHE_BYTES), category, nowMs);
}

function writeCache(cacheFile, category, value, nowMs) {
  // Cache is best effort; a failed write only costs the next network call.
  const projected = projectBoardSnapshot(value, category, nowMs);
  if (projected) writeDerivedJson(cacheFile, projected, MAX_CACHE_BYTES);
}

function finite(value) {
  if (value === null || value === undefined || value === "" || typeof value === "boolean") return null;
  const n = Number(String(value).replace(/[,，\s¥￥]/g, ""));
  return Number.isFinite(n) ? n : null;
}

function stripTags(html) {
  return String(html || "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, "\"")
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// One row's cells: [0] rank, [1] model+provider, [2] release date,
// [3] eval count + coverage %, [4..6] cache/input/output prices (CNY),
// [7] AIHOT score (plus a duplicate coverage label from the score bar).
function parseRow(trHtml) {
  const slugMatch = trHtml.match(/data-slug="([^"]*)"/);
  const slug = slugMatch ? slugMatch[1].trim() : "";
  const cells = [];
  const cellRe = /<td[^>]*>([\s\S]*?)<\/td>/g;
  let cell = null;
  while ((cell = cellRe.exec(trHtml)) !== null) cells.push(cell[1]);
  if (cells.length < 8) return null;

  const rank = finite(stripTags(cells[0]));
  if (rank === null) return null;

  const strong = cells[1].match(/<strong[^>]*>([\s\S]*?)<\/strong>/);
  const displayName = strong ? stripTags(strong[1]) : "";
  const model = slug || displayName;
  if (!model) return null;
  // The provider appears in two <small> tags (visible + hidden variants); the
  // first one is the clean lab name, the second appends the release date.
  const providerMatch = cells[1].match(/<small[^>]*>([\s\S]*?)<\/small>/);
  const provider = providerMatch ? stripTags(providerMatch[1]) : "";

  const releaseDateMatch = (cells[2] || "").match(/datetime="([0-9]{4}-[0-9]{2}-[0-9]{2})"/);
  const releaseDate = releaseDateMatch ? releaseDateMatch[1] : stripTags(cells[2]) || null;

  const evalText = stripTags(cells[3]);
  const evalCount = finite((evalText.match(/(\d+)\s*项评测/) || [])[1]);
  const coverage = finite((evalText.match(/覆盖\s*([0-9.]+)\s*%/) || [])[1]);

  const cachePerMillionCny = finite(stripTags(cells[4]));
  const inputPerMillionCny = finite(stripTags(cells[5]));
  const outputPerMillionCny = finite(stripTags(cells[6]));

  // The score cell carries the number plus the coverage label of the score
  // bar; the first float is the score itself.
  const score = finite((stripTags(cells[7]).match(/-?[0-9]+(?:\.[0-9]+)?/) || [])[0]);
  if (score === null) return null;

  return {
    model,
    display_name: displayName || model,
    provider,
    provider_color: null,
    score,
    release_date: releaseDate,
    eval_count: evalCount,
    eval_coverage_percent: coverage,
    cache_per_million_cny: cachePerMillionCny,
    input_per_million_cny: inputPerMillionCny,
    output_per_million_cny: outputPerMillionCny,
  };
}

function parseAihotBoard(html) {
  const rows = [];
  const rowRe = /<tr[^>]*\bdata-slug="[^"]*"[^>]*>([\s\S]*?)<\/tr>/g;
  let row = null;
  while ((row = rowRe.exec(String(html || ""))) !== null) {
    const parsed = parseRow(row[0]);
    if (parsed) rows.push(parsed);
  }
  if (!rows.length) throw new Error("AIHOT leaderboard rows not found");
  return rows
    .sort((a, b) => b.score - a.score || a.display_name.localeCompare(b.display_name))
    .map((item, index) => ({ rank: index + 1, ...item }));
}

async function fetchAihotModels({
  home,
  category = "overall",
  fetchImpl = fetch,
  nowMs: pinnedNowMs,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  force = false,
  // 有快照就立即返回、刷新丢到后台（口径同 global-models.js）。
  serveStaleImmediately = false,
} = {}) {
  const nowMs = pinnedNowMs ?? Date.now();
  const key = categoryKey(category);
  const cacheFile = cachePath(home, key);
  const cached = readCache(cacheFile, key, nowMs);
  if (!force && cached && Number.isFinite(Number(cached.fetched_at_ms)) && nowMs - Number(cached.fetched_at_ms) < CACHE_TTL_MS) {
    // Normalize defensive fields so every served snapshot carries its category
    // even if it was written by a path that somehow omitted them.
    return { ...cached, category: cached.category || key, category_label: cached.category_label || CATEGORIES[key].label, stale: false };
  }
  if (!force && serveStaleImmediately) {
    if (cached) {
      // Follow the actual later clock for normal background refreshes; keep
      // explicitly injected time fixed for deterministic callers/tests.
      refreshLater(() => { void refreshAihotModels({ home, category: key, fetchImpl, nowMs: pinnedNowMs, timeoutMs }); });
      return { ...cached, category: cached.category || key, category_label: cached.category_label || CATEGORIES[key].label, stale: false };
    }
    const failure = recentFailures.get(cacheFile);
    if (failure && nowMs - failure.atMs < FAILURE_COOLDOWN_MS) {
      return {
        ...emptyBoard(key),
        error: failure.message,
        retry_after_ms: FAILURE_COOLDOWN_MS - (nowMs - failure.atMs),
      };
    }
  }
  return fetchAndCacheAihotModels({ cacheFile, key, fetchImpl, nowMs, timeoutMs, cached });
}

function emptyBoard(key) {
  return {
    schema: SCHEMA,
    fetched_at_ms: null,
    updated_at: null,
    source: SOURCE_NAME,
    source_url: categorySourceUrl(key),
    category: key,
    category_label: CATEGORIES[key].label,
    items: [],
    stale: false,
  };
}

/** 后台刷新（不经请求等待），同一分类并发时只打一次上游。 */
function refreshAihotModels({ home, category = "overall", fetchImpl = fetch, nowMs = Date.now(), timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const key = categoryKey(category);
  const cacheFile = cachePath(home, key);
  const running = refreshesInFlight.get(cacheFile);
  if (running) return running;
  const promise = fetchAndCacheAihotModels({ cacheFile, key, fetchImpl, nowMs, timeoutMs, cached: readCache(cacheFile, key, nowMs) })
    .catch(() => null)
    .finally(() => refreshesInFlight.delete(cacheFile));
  refreshesInFlight.set(cacheFile, promise);
  return promise;
}

async function fetchAndCacheAihotModels({ cacheFile, key, fetchImpl = fetch, nowMs = Date.now(), timeoutMs = DEFAULT_TIMEOUT_MS, cached = null }) {
  const sourceUrl = categorySourceUrl(key);
  try {
    const res = await fetchImpl(sourceUrl, {
      headers: {
        Accept: "text/html,application/xhtml+xml,*/*",
        "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0 Safari/537.36",
      },
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.redirected === true || (res.url && res.url !== sourceUrl)) throw new Error("AIHOT models returned an unexpected source");
    if (!res.ok) throw new Error(`AIHOT models HTTP ${res.status}`);
    const html = await res.text();
    const items = parseAihotBoard(html);
    const snapshot = projectBoardSnapshot({
      schema: SCHEMA,
      fetched_at_ms: nowMs,
      updated_at: new Date(nowMs).toISOString(),
      source: SOURCE_NAME,
      source_url: sourceUrl,
      category: key,
      category_label: CATEGORIES[key].label,
      model_count: items.length,
      items,
    }, key, nowMs);
    if (!snapshot) throw new Error("AIHOT models returned invalid data");
    writeCache(cacheFile, key, snapshot, nowMs);
    recentFailures.delete(cacheFile);
    return { ...snapshot, stale: false };
  } catch (error) {
    const message = error?.message || "fetch failed";
    recentFailures.set(cacheFile, { atMs: nowMs, message });
    if (cached) return { ...cached, category: cached.category || key, category_label: cached.category_label || CATEGORIES[key].label, stale: true, error: message };
    return { ...emptyBoard(key), error: message };
  }
}

module.exports = {
  fetchAihotModels,
  refreshAihotModels,
  parseAihotBoard,
  parseRow,
  stripTags,
  cachePath,
  categoryKey,
  categorySourceUrl,
  CATEGORIES,
  CACHE_TTL_MS,
  FAILURE_COOLDOWN_MS,
  SCHEMA,
  SOURCE_URL,
  SOURCE_NAME,
};
