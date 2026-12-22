const os = require("node:os");
const { isLoopbackHostname } = require("../loopback-host");
const { getPricingRevision } = require("../pricing");

const MAX_DEVICE_NAME_LENGTH = 128;

const DAY_MS = 24 * 60 * 60 * 1000;

const ESTIMATE_REPORTING_SOURCES = new Set(["cursor", "antigravity"]);

const QUEUE_SKIP_KINDS = new Set(["account_session_state", "account_sync_watermark", "astudio_undated"]);

const LEADERBOARD_PROVIDER_COLUMNS = [
  ["gpt_tokens", (source) => source === "codex" || source === "every-code" || source === "openai"],
  ["claude_tokens", (source) => source.startsWith("claude") || source === "pi-anthropic"],
  ["gemini_tokens", (source) => source.startsWith("gemini")],
  ["cursor_tokens", (source) => source === "cursor"],
  ["kiro_tokens", (source) => source.startsWith("kiro")],
  ["copilot_tokens", (source) => source === "copilot" || source === "github-copilot" || source === "pi-github-copilot" || source === "pi-copilot"],
  ["kimi_tokens", (source) => source.startsWith("kimi")],
  ["opencode_tokens", (source) => source.startsWith("opencode") || source === "loomy"],
  ["openclaw_tokens", (source) => source.startsWith("openclaw") || source === "clawd"],
  ["hermes_tokens", (source) => source.startsWith("hermes")],
  ["zcode_tokens", (source) => source === "zcode"],
  ["dsh_tokens", (source) => source === "dsh"],
  ["trae_cn_tokens", (source) => source === "trae-cn" || source === "trae_cn"],
  ["workbuddy_tokens", (source) => source === "workbuddy"],
  ["workbuddy_ai_tokens", (source) => source === "workbuddy-ai" || source === "workbuddy_ai"],
  ["antigravity_tokens", (source) => source === "antigravity"],
  ["qoder_tokens", (source) => source === "qoder"],
  ["qoder_cn_tokens", (source) => source === "qoder-cn" || source === "qoder_cn"],
  ["codearts_tokens", (source) => source === "codearts"],
  ["agent2api_tokens", (source) => source === "agent2api"],
];

const HOP_BY_HOP_HEADERS = new Set([
  "host",
  "connection",
  "keep-alive",
  "content-length",
  "transfer-encoding",
  "upgrade",
  "proxy-authorization",
  "proxy-authenticate",
  "proxy-connection",
  "te",
  "trailer",
  "trailers",
]);

function getSystemDeviceName() {
  try {
    const hostname = os.hostname()
      .replace(/[\u0000-\u001f\u007f]/g, "")
      .trim()
      .slice(0, MAX_DEVICE_NAME_LENGTH);
    return hostname || null;
  } catch {
    return null;
  }
}

function utcDayKey(hourStart) {
  const key = String(hourStart || "").slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(key) ? key : "";
}

function isoWeekStartMs(dayMs) {
  // ISO weeks start Monday; 1970-01-01 was a Thursday, so shift by 4 days.
  const shifted = dayMs - 4 * DAY_MS;
  return Math.floor(shifted / (7 * DAY_MS)) * (7 * DAY_MS) + 4 * DAY_MS;
}

function tierForValue(value, thresholds, lowerIsBetter = false) {
  let tier = 0;
  for (let i = 0; i < thresholds.length; i += 1) {
    const met = lowerIsBetter ? value <= thresholds[i] : value >= thresholds[i];
    if (met) tier = i + 1;
  }
  return tier;
}

function leaderboardProviderColumn(source) {
  const normalized = String(source || "").trim().toLowerCase();
  for (const [column, matches] of LEADERBOARD_PROVIDER_COLUMNS) {
    if (matches(normalized)) return column;
  }
  return "other_tokens";
}

function leaderboardWindow(period, nowMs) {
  const now = new Date(nowMs);
  if (period === "week") {
    const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    start.setUTCDate(start.getUTCDate() - ((start.getUTCDay() + 6) % 7));
    const end = new Date(start);
    end.setUTCDate(end.getUTCDate() + 6);
    return { from: start.toISOString().slice(0, 10), to: end.toISOString().slice(0, 10) };
  }
  if (period === "month") {
    return {
      from: `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}-01`,
      to: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0))
        .toISOString()
        .slice(0, 10),
    };
  }
  return { from: null, to: now.toISOString().slice(0, 10) };
}

function boundedCacheSet(cache, key, value, maxEntries) {
  if (cache.has(key)) cache.delete(key);
  cache.set(key, value);
  while (cache.size > maxEntries) {
    cache.delete(cache.keys().next().value);
  }
}

function timeZoneContextKey({ timeZone, offsetMinutes } = {}) {
  return `${timeZone || ""}|${Number.isFinite(offsetMinutes) ? offsetMinutes : ""}|p${getPricingRevision()}`;
}

function trimOutput(value, max = 4000) {
  const t = String(value || "");
  return t.length <= max ? t : t.slice(t.length - max);
}

function normalizeRemoteHttpBaseUrl(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    url.username = "";
    url.password = "";
    url.hash = "";
    return url.toString().replace(/\/$/, "");
  } catch (_e) {
    return null;
  }
}

function parseCookieHeader(value) {
  const out = new Map();
  if (typeof value !== "string" || !value.trim()) return out;
  for (const part of value.split(";")) {
    const idx = part.indexOf("=");
    if (idx < 1) continue;
    const key = part.slice(0, idx).trim();
    const rawValue = part.slice(idx + 1).trim();
    if (key) out.set(key, rawValue);
  }
  return out;
}

function parseHostPort(hostHeader) {
  if (typeof hostHeader !== "string") return "";
  const raw = hostHeader.trim().toLowerCase();
  if (!raw) return "";
  if (raw.startsWith("[")) {
    const end = raw.indexOf("]");
    return end === -1 ? "" : raw.slice(end + 1).replace(/^:/, "");
  }
  const at = raw.lastIndexOf(":");
  return at === -1 ? "" : raw.slice(at + 1);
}

function originPortOf(url) {
  return url.port || (url.protocol === "http:" ? "80" : "443");
}

function hasAllowedLoopbackOrigin(headers = {}) {
  const candidates = [headers.origin, headers.referer];
  // 审计 2026-10-25 S2：同机异端口的本地页面（如 :5173 的 dev server）同样是跨源
  // ——origin 的端口必须与 Host 头的端口一致（主机名的 loopback 白名单维持原判）。
  // 缺失 Origin 的非浏览器调用方（C# 壳、脚本）与缺失 Host 头的夹具不受影响。
  const hostPort = parseHostPort(headers.host);
  for (const raw of candidates) {
    if (raw == null || raw === "") continue;
    try {
      const url = new URL(String(raw));
      if (url.protocol !== "http:" || !isLoopbackHostname(url.hostname)) return false;
      if (hostPort && originPortOf(url) !== hostPort) return false;
    } catch (_e) {
      return false;
    }
  }
  return true;
}

function json(res, data, status) {
  // Usage and cost payloads change on every sync, and cost is re-priced on
  // every read (pricing is applied per request, never stored in the queue) —
  // so a cached response can pin stale costs on screen indefinitely. WebView2
  // caches responses that carry no freshness directive, and the dashboard's
  // local fetch path omits `cache: "no-store"` (only the cloud path sets it).
  // Endpoints that care already set this header by hand; do it once here so
  // every JSON response is covered.

  // An ?account=1 request that failed over to the local handler carries only
  // headers by contract — but the dashboard's fetch helper reads no headers,
  // so a fallback used to render as genuine account data (owner report
  // 2026-11-20: account cards pinned to this machine's four sources). Mirror
  // the fallback reason into the body so clients can refuse to cache or can
  // badge it. Local (non-account) responses are untouched.
  if (res && res.accountViewFallback && data && typeof data === "object" && !Array.isArray(data)) {
    data = { ...data, account_view_fallback: res.accountViewFallback };
  }

  res.writeHead(status || 200, {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(data));
}

function buildProxyHeaders(headers) {
  const entries =
    headers && typeof headers.entries === "function"
      ? Array.from(headers.entries())
      : Object.entries(headers || {});

  const connectionNamed = new Set();
  const normalized = [];
  for (const [rawKey, rawValue] of entries) {
    if (rawValue == null) continue;
    const key = String(rawKey).toLowerCase();
    normalized.push([key, rawValue]);
    if (key === "connection") {
      const values = Array.isArray(rawValue) ? rawValue : [rawValue];
      for (const v of values) {
        String(v)
          .split(",")
          .map((part) => part.trim().toLowerCase())
          .filter(Boolean)
          .forEach((part) => connectionNamed.add(part));
      }
    }
  }

  const out = {};
  for (const [key, rawValue] of normalized) {
    if (HOP_BY_HOP_HEADERS.has(key) || connectionNamed.has(key)) continue;
    if (Array.isArray(rawValue)) {
      const joined = rawValue.filter((e) => e != null).map(String).join(", ");
      if (joined) out[key] = joined;
      continue;
    }
    out[key] = String(rawValue);
  }
  return out;
}

function isLegacyInclusiveCodexRow(row) {
  if (!row || (row.source !== "codex" && row.source !== "every-code")) return false;
  const inputTokens = Number(row.input_tokens || 0);
  const cachedInputTokens = Number(row.cached_input_tokens || 0);
  const outputTokens = Number(row.output_tokens || 0);
  const totalTokens = Number(row.total_tokens || 0);
  if (!Number.isFinite(inputTokens) || !Number.isFinite(cachedInputTokens)) return false;
  if (cachedInputTokens <= 0 || inputTokens < cachedInputTokens) return false;
  // Legacy Codex queue rows stored input inclusive of cache reads, while
  // total_tokens remained input + output. Canonical rows keep input as pure
  // non-cached input, so cache-heavy legacy rows can be identified by this
  // exact invariant.
  return totalTokens === inputTokens + outputTokens;
}

function normalizeQueueRow(row) {
  let normalized = row;
  if (isLegacyInclusiveCodexRow(normalized)) {
    normalized = {
      ...normalized,
      input_tokens:
        Number(normalized.input_tokens || 0) - Number(normalized.cached_input_tokens || 0),
    };
  }
  // Legacy Cursor rows from versions ≤ 0.26.5 wrote billable_total_tokens = 0
  // for "Included in Pro" / "Enterprise" / "no charge" records (kind-based
  // gating in cursor-config.js#normalizeCursorUsage). The dashboard headline
  // sums billable_total_tokens across sources, so those rows silently
  // disappeared from the displayed total once any other source contributed
  // non-zero billable usage (GitHub issue #106). Treat billing and usage as
  // orthogonal: bump billable up to total_tokens at read time so historical
  // queue.jsonl entries render correctly without requiring a file rewrite.
  // Antigravity had the same symptom from e69e2746a (billable deleted during
  // the O(N) refactoring, leaving 167 local rows with billable=0 until the
  // parser fix). Apply the same read-time healing so upgraded installs show
  // correct heatmap / rolling numbers without a queue rewrite.
  const sourceName = String(normalized.source || "").toLowerCase();
  if (sourceName === "cursor" || sourceName === "antigravity") {
    const totalTokens = Number(normalized.total_tokens || 0);
    const billable = Number(normalized.billable_total_tokens || 0);
    if (totalTokens > 0 && billable < totalTokens) {
      normalized = { ...normalized, billable_total_tokens: totalTokens };
    }
  }
  return normalized;
}

function resolveQueueRow(existing, incoming) {
  const source = String(incoming?.source || "").toLowerCase();
  if (!ESTIMATE_REPORTING_SOURCES.has(source)) return incoming;
  const retracted = source === "antigravity" && incoming.usage_retracted === true &&
    ["total_tokens", "input_tokens", "cached_input_tokens", "cache_creation_input_tokens",
      "output_tokens", "reasoning_output_tokens", "billable_total_tokens", "total_cost_usd"]
      .every((field) => (Number(incoming[field]) || 0) === 0);
  if (!retracted && existing && (Number(existing.total_tokens) || 0) > 0 && (Number(incoming.total_tokens) || 0) === 0) {
    return existing;
  }
  return incoming;
}

function queueRowFoldKey(row) {
  if (row?.kind && QUEUE_SKIP_KINDS.has(row.kind)) return null;
  return `${row.source || ""}|${row.model || ""}|${row.hour_start || ""}`;
}

module.exports = {
  DAY_MS,
  LEADERBOARD_PROVIDER_COLUMNS,
  getSystemDeviceName,
  utcDayKey,
  isoWeekStartMs,
  tierForValue,
  leaderboardProviderColumn,
  leaderboardWindow,
  boundedCacheSet,
  timeZoneContextKey,
  trimOutput,
  normalizeRemoteHttpBaseUrl,
  parseCookieHeader,
  parseHostPort,
  originPortOf,
  hasAllowedLoopbackOrigin,
  json,
  buildProxyHeaders,
  isLegacyInclusiveCodexRow,
  normalizeQueueRow,
  resolveQueueRow,
  queueRowFoldKey,
};
