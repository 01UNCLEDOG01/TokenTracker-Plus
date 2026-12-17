import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { isAccessTokenReady, resolveAuthAccessToken } from "../lib/auth-token";
import { isMockEnabled } from "../lib/mock-data";
import { getTimeZoneCacheKey } from "../lib/timezone";
import { fetchCloudUsageModelBreakdown, getUsageModelBreakdown } from "../lib/api";
import { adoptOrphanCacheKeys, touchLocalStorageCacheKey } from "../lib/local-storage-lru";
import { useLatestRequestGuard } from "./use-latest-request-guard";

const MODEL_BREAKDOWN_CACHE_INDEX_KEY = "tokentracker.modelBreakdown-cache-index";
const MODEL_BREAKDOWN_CACHE_MAX_ENTRIES = 24;
let modelBreakdownOrphansAdopted = false;
function ensureModelBreakdownOrphansAdopted(): void {
  if (modelBreakdownOrphansAdopted || typeof window === "undefined") return;
  // Keys minted before the LRU existed would otherwise keep the storage full
  // forever (2026-11-10 quota incident). Keep retrying until the prefix
  // converges: the first round's eviction frees space even when its index
  // write hits the quota, so a later round lands.
  modelBreakdownOrphansAdopted = adoptOrphanCacheKeys(
    MODEL_BREAKDOWN_CACHE_INDEX_KEY,
    "tokentracker.modelBreakdown.",
    MODEL_BREAKDOWN_CACHE_MAX_ENTRIES,
  );
}

export function useUsageModelBreakdown({
  baseUrl,
  accessToken,
  guestAllowed = false,
  from,
  to,
  cacheKey,
  timeZone,
  tzOffsetMinutes,
  accountView = false,
  accountAccessToken = null,
  accountRevision = 0,
  accountViewResolving = false,
  deviceId = null,
  allTime = false,
}: any = {}) {
  const useCloud = Boolean(accountView && accountAccessToken);
  const scopeKey = useCloud ? "cloud" : "local";
  const [breakdown, setBreakdown] = useState<any | null>(null);
  const [source, setSource] = useState<string>("edge");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // True when the account-view fetch fell back to this machine's data (the
  // server marks such responses with `account_view_fallback`). The cloud scope
  // must not cache them, and the UI must say so instead of passing local
  // numbers off as the account aggregate.
  const [accountFallback, setAccountFallback] = useState(false);
  // See use-usage-data: a stale response is still the account aggregate, only
  // older than the freshness window (server marker `account_view_stale`).
  const [accountStale, setAccountStale] = useState(false);
  const hasDataRef = useRef(false);
  hasDataRef.current = breakdown != null;
  const mockEnabled = isMockEnabled();
  const tokenReady = isAccessTokenReady(accessToken);
  const cacheAllowed = !guestAllowed;

  const storageKey = useMemo(() => {
    if (!cacheKey) return null;
    const host = safeHost(baseUrl) || "default";
    const tzKey = getTimeZoneCacheKey({ timeZone, offsetMinutes: tzOffsetMinutes });
    return `tokentracker.modelBreakdown.${cacheKey}.${scopeKey}.${host}.${from}.${to}.${tzKey}.${deviceId || "all"}${allTime ? ".alltime" : ""}`;
  }, [allTime, baseUrl, cacheKey, deviceId, from, scopeKey, timeZone, to, tzOffsetMinutes]);

  const readCache = useCallback(() => {
    if (!storageKey || typeof window === "undefined") return null;
    ensureModelBreakdownOrphansAdopted();
    try {
      const raw = window.localStorage.getItem(storageKey);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!parsed || !parsed.breakdown) return null;
      // Payloads from before the server-side fold (and before the coverage
      // signal) predate the current estimate semantics — serving them pinned
      // the cards to the old measured blend with 0% hit rates and list-price
      // costs until the exact from/to window recurred (owner-reported). A
      // cache entry without the flag is a miss.
      if (parsed.breakdown.trae_estimate_applied !== true) return null;
      // Same contract for the restored per-model conversation counts
      // (2026-12-13 second pass): a payload without the marker has every
      // model total's request count silently zeroed — serve it and the
      // account view goes back to token-only rows. Treat it as a miss.
      if (parsed.breakdown.model_conversations !== true) return null;
      // A fallback payload is this machine's data, not the account aggregate
      // — it must never be served from the cloud-scope cache. The hook stopped
      // writing these (2026-11-20), but entries written by older builds are
      // still on disk; treat them as a miss so they self-heal.
      if (parsed.breakdown.account_view_fallback) return null;
      touchLocalStorageCacheKey(
        MODEL_BREAKDOWN_CACHE_INDEX_KEY,
        storageKey,
        MODEL_BREAKDOWN_CACHE_MAX_ENTRIES,
      );
      return parsed;
    } catch (_e) {
      return null;
    }
  }, [storageKey]);

  const writeCache = useCallback(
    (payload: any) => {
      if (!storageKey || typeof window === "undefined") return;
      try {
        window.localStorage.setItem(storageKey, JSON.stringify(payload));
        touchLocalStorageCacheKey(
          MODEL_BREAKDOWN_CACHE_INDEX_KEY,
          storageKey,
          MODEL_BREAKDOWN_CACHE_MAX_ENTRIES,
        );
      } catch (_e) {
        // ignore write errors
      }
    },
    [storageKey],
  );

  const clearCache = useCallback(() => {
    if (!storageKey || typeof window === "undefined") return;
    try {
      window.localStorage.removeItem(storageKey);
    } catch (_e) {
      // ignore remove errors
    }
  }, [storageKey]);

  const isLocalMode = typeof window !== "undefined" &&
    (window.location.hostname === "localhost" || window.location.hostname === "127.0.0.1");

  const beginRequest = useLatestRequestGuard([
    baseUrl,
    allTime,
    from,
    to,
    scopeKey,
    accessToken,
    accountAccessToken,
    accountRevision,
    deviceId,
    allTime,
    timeZone,
    tzOffsetMinutes,
    // Keep auth and scope gates in the request identity so an old provider
    // response cannot repopulate the card after a view transition.
    guestAllowed,
    mockEnabled,
    cacheAllowed,
    accountViewResolving,
    tokenReady,
    isLocalMode,
  ]);

  // Wipe state when the scope flips so the prior buckets don't render
  // while the new fetch is in flight.
  const lastScopeRef = useRef(scopeKey);
  useEffect(() => {
    if (lastScopeRef.current === scopeKey) return;
    lastScopeRef.current = scopeKey;
    setBreakdown(null);
    setSource("edge");
    setError(null);
    setAccountFallback(false);
    setLoading(true);
  }, [scopeKey]);

  const refresh = useCallback(async () => {
    const isCurrent = beginRequest();
    const resolvedToken = await resolveAuthAccessToken(accessToken);
    const cloudToken = useCloud ? await resolveAuthAccessToken(accountAccessToken) : null;
    if (!isCurrent()) return;
    if (!resolvedToken && !mockEnabled && !isLocalMode && !useCloud) return;
    if (useCloud && !cloudToken) {
      setError("Your session expired. Please sign in again to view account data.");
      setLoading(false);
      return;
    }
    const tokenForFetch = useCloud ? cloudToken : resolvedToken;
    const breakdownFetcher = useCloud ? fetchCloudUsageModelBreakdown : getUsageModelBreakdown;
    if (!hasDataRef.current) {
      setLoading(true);
    }
    setError(null);
    try {
      const res = await breakdownFetcher({
        baseUrl,
        accessToken: tokenForFetch,
        from,
        to,
        device: deviceId,
        timeZone,
        tzOffsetMinutes,
        ...(allTime ? { allTime: true } : {}),
      });
      if (!isCurrent()) return;
      // A cloud-scope response marked as fallback is this machine's data —
      // render it (better than an empty panel during a cloud blip) but never
      // cache it under the cloud scope and never present it unbadged.
      const fallbackReason = useCloud && res ? res.account_view_fallback || null : null;
      setAccountFallback(Boolean(fallbackReason));
      const staleReason = useCloud && res ? res.account_view_stale || null : null;
      setAccountStale(Boolean(staleReason));
      setBreakdown(res || null);
      setSource("edge");
      if (res && cacheAllowed && !fallbackReason && !staleReason) {
        writeCache({ breakdown: res, fetchedAt: new Date().toISOString() });
      } else if (!cacheAllowed || fallbackReason || staleReason) {
        clearCache();
      }
    } catch (e) {
      if (!isCurrent()) return;
      if (cacheAllowed) {
        const cached = readCache();
        if (cached?.breakdown) {
          setBreakdown(cached.breakdown);
          setSource("cache");
          setError(null);
        } else {
          setBreakdown(null);
          setSource("edge");
          const err = e as any;
          setError(err?.message || String(err));
        }
      } else {
        setBreakdown(null);
        setSource("edge");
        const err = e as any;
        setError(err?.message || String(err));
      }
    } finally {
      if (isCurrent()) setLoading(false);
    }
  }, [
    accessToken,
    allTime,
    baseUrl,
    from,
    mockEnabled,
    guestAllowed,
    cacheAllowed,
    readCache,
    timeZone,
    to,
    tokenReady,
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
      setLoading(true);
      return;
    }
    if (!tokenReady && !guestAllowed && !mockEnabled && !isLocalMode && !useCloud) {
      setBreakdown(null);
      setSource("edge");
      setError(null);
      setLoading(false);
      return;
    }
    if (!cacheAllowed) {
      clearCache();
      setBreakdown(null);
      setSource("edge");
      setError(null);
      setAccountFallback(false);
    } else {
      const cached = readCache();
      if (cached?.breakdown) {
        setBreakdown(cached.breakdown);
        setSource("cache");
        setError(null);
        setAccountFallback(false);
        setLoading(false);
      } else {
        // Provider cards must never keep the previous range's breakdown.
        setBreakdown(null);
        setSource("edge");
        setError(null);
        setAccountFallback(false);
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
  ]);

  const normalizedSource = mockEnabled ? "mock" : source;

  return {
    breakdown,
    source: normalizedSource,
    loading,
    error,
    accountFallback,
    accountStale,
    refresh,
  };
}

function safeHost(baseUrl: any) {
  try {
    const url = new URL(baseUrl);
    return url.host;
  } catch (_e) {
    return null;
  }
}
