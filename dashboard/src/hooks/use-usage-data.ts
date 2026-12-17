import { useCallback, useEffect, useRef, useState } from "react";
import { isAccessTokenReady, resolveAuthAccessToken } from "../lib/auth-token";
import { formatDateLocal, formatDateUTC } from "../lib/date-range";
import { isMockEnabled } from "../lib/mock-data";
import { getLocalDayKey, getTimeZoneCacheKey } from "../lib/timezone";
import {
  fetchCloudUsageDaily,
  fetchCloudUsageSummary,
  getUsageDaily,
  getUsageSummary,
} from "../lib/api";
import { useLatestRequestGuard } from "./use-latest-request-guard";
import { adoptOrphanCacheKeys, touchLocalStorageCacheKey } from "../lib/local-storage-lru";

// Bounds the per-range response cache keys (they embed from/to/tz/device, so
// every period/device switch mints one) — see lib/local-storage-lru.ts.
const USAGE_CACHE_INDEX_KEY = "tokentracker.usage-cache-index";
const USAGE_CACHE_MAX_ENTRIES = 24;
let usageOrphansAdopted = false;
function ensureUsageOrphansAdopted(): void {
  if (usageOrphansAdopted || typeof window === "undefined") return;
  // Keys minted before this hook was wired into the LRU would otherwise keep
  // the storage full forever (2026-11-10 quota incident). Retries until the
  // prefix converges — see use-usage-model-breakdown.ts.
  usageOrphansAdopted = adoptOrphanCacheKeys(
    USAGE_CACHE_INDEX_KEY,
    "tokentracker.usage.",
    USAGE_CACHE_MAX_ENTRIES,
  );
}

export function useUsageData({
  baseUrl,
  accessToken,
  guestAllowed = false,
  from,
  to,
  includeDaily = true,
  includeSummary = true,
  allTime = false,
  cacheKey,
  timeZone,
  tzOffsetMinutes,
  now,
  accountView = false,
  accountAccessToken = null,
  accountRevision = 0,
  accountViewResolving = false,
  deviceId = null,
}: any = {}) {
  const useCloud = Boolean(accountView && accountAccessToken);
  const scopeKey = useCloud ? "cloud" : "local";
  const [daily, setDaily] = useState<any[]>([]);
  const [summary, setSummary] = useState<any | null>(null);
  const [rolling, setRolling] = useState<any | null>(null);
  const [source, setSource] = useState<string>("edge");
  const [fetchedAt, setFetchedAt] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // True when the account-view fetch fell back to this machine's data (the
  // server marks such responses with `account_view_fallback`). Cloud-scope
  // caches must not hold it, and the UI must badge it instead of passing
  // local numbers off as the account aggregate.
  const [accountFallback, setAccountFallback] = useState(false);
  // True when the account view was served from the last successful cloud
  // payload because the latest cloud read failed (the server marks such
  // responses with `account_view_stale`). The numbers are still the account
  // aggregate, only older — the UI must say that instead of falling back to
  // this machine's data.
  const [accountStale, setAccountStale] = useState(false);
  const hasDataRef = useRef(false);
  hasDataRef.current = summary != null || (Array.isArray(daily) && daily.length > 0);
  const mockEnabled = isMockEnabled();
  const tokenReady = isAccessTokenReady(accessToken);
  const cacheAllowed = !guestAllowed && !mockEnabled;

  const deviceScope = deviceId || "all";
  const storageKey = (() => {
    if (!cacheKey) return null;
    const host = safeHost(baseUrl) || "default";
    const dataKey = includeDaily
      ? includeSummary ? "daily-summary" : "daily-only"
      : "summary";
    const tzKey = getTimeZoneCacheKey({ timeZone, offsetMinutes: tzOffsetMinutes });
    return `tokentracker.usage.${cacheKey}.${scopeKey}.${host}.${from}.${to}.${dataKey}${allTime ? "-alltime" : ""}.${tzKey}.${deviceScope}`;
  })();

  // Wipe state when the scope flips so the previously-rendered local data
  // doesn't visually persist while the cloud fetch is in flight (and vice
  // versa). The dependent fetcher will repopulate via refresh() below.
  const lastScopeRef = useRef(scopeKey);
  useEffect(() => {
    if (lastScopeRef.current === scopeKey) return;
    lastScopeRef.current = scopeKey;
    setDaily([]);
    setSummary(null);
    setRolling(null);
    setSource("edge");
    setFetchedAt(null);
    setError(null);
    setAccountFallback(false);
    setLoading(true);
  }, [scopeKey]);

  const readCache = useCallback(() => {
    if (!storageKey || typeof window === "undefined") return null;
    ensureUsageOrphansAdopted();
    try {
      const raw = window.localStorage.getItem(storageKey);
      if (raw) {
        const parsed = JSON.parse(raw);
        const hasRequestedData = includeSummary
          ? Boolean(parsed?.summary)
          : Array.isArray(parsed?.daily);
        if (parsed && hasRequestedData && !parsed.accountViewFallback) {
          // Payloads written from a fallback response are this machine's data,
          // not the account aggregate — a miss so they self-heal.
          touchLocalStorageCacheKey(USAGE_CACHE_INDEX_KEY, storageKey, USAGE_CACHE_MAX_ENTRIES);
          return parsed;
        }
      }
      // SWR fallback for long range / total period when today has no exact match yet:
      if (!allTime && cacheKey && from && storageKey.includes("." + from + ".")) {
        const host = safeHost(baseUrl) || "default";
        const prefix = `tokentracker.usage.${cacheKey}.${scopeKey}.${host}.${from}.`;
        for (let i = 0; i < window.localStorage.length; i++) {
          const k = window.localStorage.key(i);
          if (k && k.startsWith(prefix) && k.endsWith(`.${deviceScope}`)) {
            const candidateRaw = window.localStorage.getItem(k);
            if (candidateRaw) {
              const candidate = JSON.parse(candidateRaw);
              if (candidate && (includeSummary ? Boolean(candidate.summary) : Array.isArray(candidate.daily))) {
                return candidate;
              }
            }
          }
        }
      }
      // SWR fallback for sub-ranges (e.g. day or week from an already-cached month):
      if (!allTime && cacheKey && from && to) {
        const host = safeHost(baseUrl) || "default";
        const scopePrefix = `tokentracker.usage.${cacheKey}.${scopeKey}.${host}.`;
        for (let i = 0; i < window.localStorage.length; i++) {
          const k = window.localStorage.key(i);
          if (k && k.startsWith(scopePrefix) && k.endsWith(`.${deviceScope}`)) {
            const parts = k.slice(scopePrefix.length).split(".");
            if (parts.length >= 2) {
              const cFrom = parts[0];
              const cTo = parts[1];
              if (cFrom <= from && cTo >= to && (cFrom !== from || cTo !== to)) {
                const candidateRaw = window.localStorage.getItem(k);
                if (candidateRaw) {
                  try {
                    const candidate = JSON.parse(candidateRaw);
                    if (Array.isArray(candidate?.daily) && candidate.daily.length > 0) {
                      const slicedDaily = candidate.daily.filter((d: any) => d.day >= from && d.day <= to);
                      if (slicedDaily.length > 0) {
                        const subTotals = slicedDaily.reduce((acc: any, r: any) => {
                          acc.total_tokens += Number(r.total_tokens) || 0;
                          acc.billable_total_tokens += Number(r.billable_total_tokens) || 0;
                          acc.total_cost_usd += Number(r.total_cost_usd) || 0;
                          acc.input_tokens += Number(r.input_tokens) || 0;
                          acc.output_tokens += Number(r.output_tokens) || 0;
                          acc.cached_input_tokens += Number(r.cached_input_tokens) || 0;
                          acc.conversation_count += Number(r.conversation_count) || 0;
                          return acc;
                        }, { total_tokens: 0, billable_total_tokens: 0, total_cost_usd: 0, input_tokens: 0, output_tokens: 0, cached_input_tokens: 0, conversation_count: 0 });
                        subTotals.total_cost_usd = String(Number(subTotals.total_cost_usd).toFixed(6));
                        return {
                          daily: slicedDaily,
                          summary: { from, to, days: slicedDaily.length, totals: subTotals, rolling: candidate.summary?.rolling },
                          fetchedAt: candidate.fetchedAt,
                        };
                      }
                    }
                  } catch {
                    // Ignore malformed per-device cache entries.
                  }
                }
              }
            }
          }
        }
      }
      return null;
    } catch (_e) {
      return null;
    }
  }, [baseUrl, cacheKey, deviceScope, from, includeSummary, scopeKey, storageKey, to]);

  const writeCache = useCallback(
    (payload: any) => {
      if (!storageKey || typeof window === "undefined") return;
      ensureUsageOrphansAdopted();
      try {
        window.localStorage.setItem(storageKey, JSON.stringify(payload));
        touchLocalStorageCacheKey(USAGE_CACHE_INDEX_KEY, storageKey, USAGE_CACHE_MAX_ENTRIES);
      } catch (_e) {
        // ignore write errors (quota/private mode)
      }
    },
    [storageKey],
  );

  const clearCache = useCallback(() => {
    if (!storageKey || typeof window === "undefined") return;
    try {
      window.localStorage.removeItem(storageKey);
    } catch (_e) {
      // ignore remove errors (quota/private mode)
    }
  }, [storageKey]);

  const isLocalMode = typeof window !== "undefined" &&
    (window.location.hostname === "localhost" || window.location.hostname === "127.0.0.1");

  const beginRequest = useLatestRequestGuard([
    baseUrl,
    allTime,
    from,
    to,
    includeDaily,
    includeSummary,
    scopeKey,
    accessToken,
    accountAccessToken,
    accountRevision,
    deviceId,
    timeZone,
    tzOffsetMinutes,
    // These gates change which source is allowed to render. Invalidate an
    // in-flight response when auth/mock/scope resolution changes so a late
    // local response cannot leak into a guest or cloud view.
    guestAllowed,
    mockEnabled,
    cacheAllowed,
    accountViewResolving,
    tokenReady,
    isLocalMode,
  ]);

  const refresh = useCallback(async () => {
    const isCurrent = beginRequest();
    const resolvedToken = await resolveAuthAccessToken(accessToken);
    const cloudToken = useCloud ? await resolveAuthAccessToken(accountAccessToken) : null;
    if (!isCurrent()) return;
    // 本地模式允许空 token；云端模式必须 resolve 到一个 JWT 字符串
    if (!resolvedToken && !mockEnabled && !isLocalMode && !useCloud) return;
    if (useCloud && !cloudToken) {
      // Cloud scope but the JWT could not be resolved/refreshed (refresh token
      // also dead). Surface an explicit error + stop loading instead of a bare
      // return, which previously left the panel stuck in a silent spinner.
      setError("Your session expired. Please sign in again to view account data.");
      setLoading(false);
      return;
    }
    const dailyFetcher = useCloud ? fetchCloudUsageDaily : getUsageDaily;
    const summaryFetcher = useCloud ? fetchCloudUsageSummary : getUsageSummary;
    const tokenForFetch = useCloud ? cloudToken : resolvedToken;
    if (!hasDataRef.current) {
      setLoading(true);
    }
    setError(null);
    try {
      let dailyRes = null;
      let summaryRes = null;
      if (includeDaily) {
        if (includeSummary) {
          const [dailyResult, summaryResult] = await Promise.allSettled([
            dailyFetcher({
              baseUrl,
              accessToken: tokenForFetch,
              from,
              to,
              device: deviceId,
              timeZone,
              tzOffsetMinutes,
            }),
            summaryFetcher({
              baseUrl,
              accessToken: tokenForFetch,
              from,
              to,
              device: deviceId,
              timeZone,
              tzOffsetMinutes,
              rolling: true,
              ...(allTime ? { allTime: true } : {}),
            }),
          ]);
          if (dailyResult.status === "rejected") throw dailyResult.reason;
          dailyRes = dailyResult.value;
          summaryRes = summaryResult.status === "fulfilled" ? summaryResult.value : null;
        } else {
          dailyRes = await dailyFetcher({
            baseUrl,
            accessToken: tokenForFetch,
            from,
            to,
            device: deviceId,
            timeZone,
            tzOffsetMinutes,
          });
        }
      } else if (includeSummary) {
        summaryRes = await summaryFetcher({
          baseUrl,
          accessToken: tokenForFetch,
          from,
          to,
          device: deviceId,
          timeZone,
          tzOffsetMinutes,
          rolling: true,
          ...(allTime ? { allTime: true } : {}),
        });
      }

      let nextDaily = includeDaily && Array.isArray(dailyRes?.data) ? dailyRes.data : [];
      if (includeDaily) {
        nextDaily = fillDailyGaps(nextDaily, from, to, {
          timeZone,
          offsetMinutes: tzOffsetMinutes,
          now,
        });
      }
      let nextSummary = includeSummary
        ? summaryRes?.totals || dailyRes?.summary?.totals || null
        : null;
      let nextRolling = includeSummary
        ? summaryRes?.rolling || dailyRes?.summary?.rolling || null
        : null;
      if (includeSummary && includeDaily && !nextSummary && !summaryRes) {
        try {
          const fallback = await summaryFetcher({
            baseUrl,
            accessToken: tokenForFetch,
            from,
            to,
            device: deviceId,
            timeZone,
            tzOffsetMinutes,
            rolling: true,
            ...(allTime ? { allTime: true } : {}),
          });
          nextSummary = fallback?.totals || null;
          nextRolling = fallback?.rolling || nextRolling;
        } catch (_e) {
          // Ignore summary fallback errors when daily data is available.
        }
      }
      const nowIso = new Date().toISOString();

      if (!isCurrent()) return;

      setDaily(nextDaily);
      setSummary(nextSummary);
      setRolling(nextRolling);
      setSource("edge");
      setFetchedAt(nowIso);

      const accountFallbackReason = useCloud && (summaryRes?.account_view_fallback || dailyRes?.account_view_fallback || null);
      setAccountFallback(Boolean(accountFallbackReason));
      const accountStaleReason = useCloud && (summaryRes?.account_view_stale || dailyRes?.account_view_stale || null);
      setAccountStale(Boolean(accountStaleReason));
      // A stale payload must not be cached as if it were fresh: the next load
      // has to ask the cloud again and badge the age itself.
      if ((nextSummary || (!includeSummary && includeDaily)) && cacheAllowed && !accountFallbackReason && !accountStaleReason) {
        writeCache({
          summary: nextSummary,
          accountViewFallback: null,
          rolling: nextRolling,
          daily: nextDaily,
          from,
          to,
          includeDaily,
          includeSummary,
          fetchedAt: nowIso,
        });
      } else if (!cacheAllowed || accountFallbackReason || accountStaleReason) {
        clearCache();
      }
    } catch (e) {
      if (!isCurrent()) return;
      if (cacheAllowed) {
        const cached = readCache();
        if (cached?.summary || (!includeSummary && Array.isArray(cached?.daily))) {
          setSummary(cached.summary);
          setRolling(cached.rolling || null);
          const cachedDaily = Array.isArray(cached.daily) ? cached.daily : [];
          const filledDaily = includeDaily
            ? fillDailyGaps(cachedDaily, cached.from || from, cached.to || to, {
                timeZone,
                offsetMinutes: tzOffsetMinutes,
                now,
              })
            : cachedDaily;
          setDaily(filledDaily);
          setSource("cache");
          setFetchedAt(cached.fetchedAt || null);
          setError(null);
        } else {
          const err = e as any;
          setError(err?.message || String(err));
          setDaily([]);
          setSummary(null);
          setRolling(null);
          setSource("edge");
          setFetchedAt(null);
        }
      } else {
        const err = e as any;
        setError(err?.message || String(err));
        setDaily([]);
        setSummary(null);
        setRolling(null);
        setSource("edge");
        setFetchedAt(null);
      }
    } finally {
      if (isCurrent()) setLoading(false);
    }
  }, [
    allTime,
    accessToken,
    baseUrl,
    from,
    includeDaily,
    includeSummary,
    mockEnabled,
    guestAllowed,
    cacheAllowed,
    now,
    readCache,
    tokenReady,
    timeZone,
    to,
    tzOffsetMinutes,
    clearCache,
    writeCache,
    isLocalMode,
    useCloud,
    accountAccessToken,
    accountRevision,
    deviceId,
    beginRequest,
  ]);

  useEffect(() => {
    if (accountViewResolving) {
      // Scope not yet resolved (auth loading, cloud likely). Hold a loading
      // state without reading the local cache or firing the local fetch, so we
      // don't paint local data that the cloud flip would immediately wipe.
      setLoading(true);
      return;
    }
    const isLocalMode = typeof window !== "undefined" &&
      (window.location.hostname === "localhost" || window.location.hostname === "127.0.0.1");
    const isLocalModeCheck = typeof window !== "undefined" &&
      (window.location.hostname === "localhost" || window.location.hostname === "127.0.0.1");
    if (!tokenReady && !guestAllowed && !mockEnabled && !isLocalModeCheck && !useCloud) {
      setDaily([]);
      setSummary(null);
      setRolling(null);
      setError(null);
      setLoading(false);
      setSource("edge");
      setFetchedAt(null);
      return;
    }
    if (!cacheAllowed) {
      clearCache();
      setDaily([]);
      setSummary(null);
      setRolling(null);
      setError(null);
      setSource("edge");
      setFetchedAt(null);
    } else {
      const cached = readCache();
      if (cached?.summary || (!includeSummary && Array.isArray(cached?.daily))) {
        setSummary(cached.summary);
        setRolling(cached.rolling || null);
        const cachedDaily = Array.isArray(cached.daily) ? cached.daily : [];
        const filledDaily = includeDaily
          ? fillDailyGaps(cachedDaily, cached.from || from, cached.to || to, {
              timeZone,
              offsetMinutes: tzOffsetMinutes,
              now,
            })
          : cachedDaily;
        setDaily(filledDaily);
        setSource("cache");
        setFetchedAt(cached.fetchedAt || null);
        setError(null);
        setLoading(false);
      } else {
        // The selected range has no matching cache. Remove the previous
        // range immediately so its numbers never render under the new tab.
        setDaily([]);
        setSummary(null);
        setRolling(null);
        setSource("edge");
        setFetchedAt(null);
        setError(null);
        setLoading(true);
      }
    }
    refresh();
  }, [
    accessToken,
    mockEnabled,
    readCache,
    refresh,
    tokenReady,
    guestAllowed,
    cacheAllowed,
    clearCache,
    isLocalMode,
    accountViewResolving,
    includeSummary,
  ]);

  // Auto-refresh when the dashboard regains focus / becomes visible again.
  // Usage data otherwise only re-fetches on param changes, so a left-open
  // dashboard never picks up usage that synced after page load — the user had
  // to manually reload (the "open dashboard shows stale numbers" report).
  // Upload itself is already near-real-time (the notify hook runs `sync` at
  // most every ~20s); this closes the *display* refresh gap. Throttled so
  // rapid window switches don't hammer the edge.
  useEffect(() => {
    if (typeof window === "undefined" || typeof document === "undefined") return;
    const MIN_GAP_MS = 15_000;
    let lastAt = Date.now(); // mount already fired the initial fetch above
    const maybeRefresh = () => {
      if (document.visibilityState !== "visible") return;
      const nowMs = Date.now();
      if (nowMs - lastAt < MIN_GAP_MS) return;
      lastAt = nowMs;
      void refresh();
    };
    window.addEventListener("focus", maybeRefresh);
    document.addEventListener("visibilitychange", maybeRefresh);
    return () => {
      window.removeEventListener("focus", maybeRefresh);
      document.removeEventListener("visibilitychange", maybeRefresh);
    };
  }, [refresh]);

  const normalizedSource = mockEnabled ? "mock" : source;

  return {
    daily,
    summary,
    rolling,
    source: normalizedSource,
    fetchedAt,
    loading,
    error,
    accountFallback,
    accountStale,
    refresh,
  };
}

function safeHost(baseUrl: any) {
  try {
    const u = new URL(baseUrl);
    return u.host;
  } catch (_e) {
    return null;
  }
}

function parseUtcDate(yyyyMmDd: any) {
  if (!yyyyMmDd) return null;
  const raw = String(yyyyMmDd).trim();
  const parts = raw.split("-");
  if (parts.length !== 3) return null;
  const y = Number(parts[0]);
  const m = Number(parts[1]) - 1;
  const d = Number(parts[2]);
  if (!Number.isFinite(y) || !Number.isFinite(m) || !Number.isFinite(d)) {
    return null;
  }
  const dt = new Date(Date.UTC(y, m, d));
  if (!Number.isFinite(dt.getTime())) return null;
  return formatDateUTC(dt) === raw ? dt : null;
}

function addUtcDays(date: Date, days: number) {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + days));
}

function fillDailyGaps(
  rows: any[],
  from: any,
  to: any,
  { timeZone, offsetMinutes, now }: any = {},
) {
  const start = parseUtcDate(from);
  const end = parseUtcDate(to);
  if (!start || !end || end < start) return Array.isArray(rows) ? rows : [];

  const baseDate = now instanceof Date && Number.isFinite(now.getTime()) ? now : new Date();
  const todayKey = getLocalDayKey({ timeZone, offsetMinutes, date: baseDate });
  const today = parseUtcDate(todayKey);
  const todayTime = today ? today.getTime() : baseDate.getTime();

  const byDay = new Map();
  for (const row of rows || []) {
    if (row?.day) byDay.set(row.day, row);
  }

  const filled = [];
  for (let cursor = start; cursor <= end; cursor = addUtcDays(cursor, 1)) {
    const day = formatDateUTC(cursor);
    const existing = byDay.get(day);
    const isFuture = cursor.getTime() > todayTime;
    if (existing) {
      filled.push({ ...existing, missing: false, future: isFuture });
      continue;
    }
    filled.push({
      day,
      total_tokens: null,
      billable_total_tokens: null,
      input_tokens: null,
      cached_input_tokens: null,
      output_tokens: null,
      reasoning_output_tokens: null,
      missing: !isFuture,
      future: isFuture,
    });
  }

  return filled;
}
