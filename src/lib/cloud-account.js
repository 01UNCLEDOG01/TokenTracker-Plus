"use strict";

// Account-aggregated (cross-device) cloud reads for the local server.
//
// The native menu-bar / tray popover talks only to the local CLI server and
// knows nothing about OAuth/JWT. To make the popover show the SAME cross-device
// totals the dashboard shows in "account view", the local server mints a
// short-lived access token from the InsForge refresh token it already relays
// (see local-api.js cookie relay) and proxies the `tokentracker-account-*` edge
// functions. Those functions mirror the local `tokentracker-usage-*` response
// schema exactly, so the popover renders the cloud payload unchanged.

const { expandHeatmapCompact } = require("./heatmap-compact");
const { detectCloudProvider, functionUrlFor, fetchFunctionResponse } = require("./function-url");
const { instanceFetch } = require("./instance-ca");

const defaultFetchImpl = (url, init) => instanceFetch(url, init);

// usage-* (local CLI) → account-* (cloud) slug map. Only these have a
// cross-device cloud equivalent; project-usage / usage-limits / category
// breakdown remain local-only and are intentionally absent here.
const USAGE_TO_ACCOUNT_SLUG = {
  "tokentracker-usage-summary": "tokentracker-account-summary",
  "tokentracker-usage-daily": "tokentracker-account-daily",
  "tokentracker-usage-hourly": "tokentracker-account-hourly",
  "tokentracker-usage-monthly": "tokentracker-account-monthly",
  "tokentracker-usage-heatmap": "tokentracker-account-heatmap",
  "tokentracker-usage-model-breakdown": "tokentracker-account-model-breakdown",
};

function accountSlugFor(usageSlug) {
  return USAGE_TO_ACCOUNT_SLUG[usageSlug] || null;
}

// Upstream read budget for the account-view proxy. A dashboard refresh fans out
// across several aggregates, and a cold/busy private instance can take longer
// than four seconds even when sequential reads are fast. Cutting that fan-out
// off at 4s used to turn one slow slug into a whole-panel local-data fallback.
// Keep a little headroom for normal slugs; the cross-device model breakdown is
// still the heaviest aggregate (it re-prices every uploaded row across all
// devices). An explicit TOKENTRACKER_HTTP_TIMEOUT_MS override still wins.
// The database side allows the aggregate path 15s (self-host step
// 31-account-cache-ttl). The client budget has to outlast a slow-but-successful
// aggregation, otherwise the read aborts and the panel drops to this machine's
// own data — the 2026-12-01 "云端汇总暂时不可达" report. 12s/20s sit below the
// database ceiling on purpose: the client gives up first and serves the last
// good cloud payload (stale-while-revalidate) instead of waiting for a
// guaranteed error.
const ACCOUNT_VIEW_DEFAULT_TIMEOUT_MS = 12000;
const ACCOUNT_VIEW_HEAVY_TIMEOUT_MS = 20000;
const ACCOUNT_VIEW_HEAVY_SLUGS = new Set(["tokentracker-usage-model-breakdown"]);

// How long a previously successful cloud payload may still stand in for a
// failed read. Beyond this the panel falls back to this machine's data, so a
// long outage never shows a silently ancient aggregate.
const ACCOUNT_STALE_HORIZON_MS = 30 * 60_000;
function accountViewUpstreamTimeoutMs(usageSlug, envTimeoutMs) {
  if (Number.isFinite(envTimeoutMs) && envTimeoutMs > 0) return envTimeoutMs;
  return ACCOUNT_VIEW_HEAVY_SLUGS.has(usageSlug)
    ? ACCOUNT_VIEW_HEAVY_TIMEOUT_MS
    : ACCOUNT_VIEW_DEFAULT_TIMEOUT_MS;
}

// The heatmap renders a 52-week grid out of a handful of active days, so the
// dense form is mostly zero-filled cells and repeated keys: ~42 KB on the wire
// for ~12 KB of data, and this proxy accounts for 94% of those reads. Asking
// for the sparse rows and rebuilding the grid in `expandHeatmapCompact` gives
// the caller a byte-identical payload. An edge that predates the compact branch
// ignores the param and answers densely, which that helper passes through.
const HEATMAP_ACCOUNT_SLUG = "tokentracker-account-heatmap";

// Mirror of dashboard/src/contexts/InsforgeAuthContext.jsx
// `accessTokenFromRefreshPayload`: the refresh response may put the token at the
// top level or nested under `session`, in camelCase or snake_case.
function accessTokenFromRefreshPayload(data) {
  if (!data || typeof data !== "object") return null;
  const session = data.session && typeof data.session === "object" ? data.session : null;
  const raw =
    (typeof data.accessToken === "string" && data.accessToken) ||
    (typeof data.access_token === "string" && data.access_token) ||
    (session && typeof session.accessToken === "string" && session.accessToken) ||
    (session && typeof session.access_token === "string" && session.access_token) ||
    null;
  return raw && raw.length > 0 ? raw : null;
}

function refreshTokenFromRefreshPayload(data) {
  if (!data || typeof data !== "object") return null;
  const session = data.session && typeof data.session === "object" ? data.session : null;
  const raw =
    (typeof data.refreshToken === "string" && data.refreshToken) ||
    (typeof data.refresh_token === "string" && data.refresh_token) ||
    (session && typeof session.refreshToken === "string" && session.refreshToken) ||
    (session && typeof session.refresh_token === "string" && session.refresh_token) ||
    null;
  return raw && raw.length > 0 ? raw : null;
}

function decodeJwtExpMs(token) {
  try {
    const part = String(token || "").split(".")[1];
    if (!part) return 0;
    const json = Buffer.from(part.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
    const payload = JSON.parse(json);
    if (payload && Number.isFinite(payload.exp)) return payload.exp * 1000;
  } catch {
    /* ignore */
  }
  return 0;
}

// The account id the access token was minted for. Used to key the payload cache
// below on something the backend does NOT rotate: the refresh token changes
// under us on rotation, which would throw away a still-warm cache entry on
// exactly the reads that repeat most.
function decodeJwtSub(token) {
  try {
    const part = String(token || "").split(".")[1];
    if (!part) return "";
    const json = Buffer.from(part.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
    const payload = JSON.parse(json);
    if (payload && typeof payload.sub === "string") return payload.sub;
  } catch {
    /* ignore */
  }
  return "";
}

// Module-level access-token cache, keyed by the cloud base URL and refresh token
// that produced it.
// The popover polls frequently, so caching avoids hammering /api/auth/refresh.
let tokenCache = { cacheKey: null, accessToken: null, expMs: 0 };

function seedAccessTokenCache({ baseUrl, refreshToken, accessToken, now = Date.now } = {}) {
  const root = String(baseUrl || "").replace(/\/+$/, "");
  if (!root || !refreshToken || !accessToken) return false;
  const expMs = decodeJwtExpMs(accessToken) || now() + 10 * 60_000;
  tokenCache = { cacheKey: `${root}\0${refreshToken}`, accessToken, expMs };
  return true;
}

// In-flight refresh de-duplication ("single flight"), keyed the same way as
// `tokenCache`. A full popover refresh fires six account reads concurrently; on
// a cold cache every one of them used to POST /api/auth/refresh with the SAME
// refresh token. When the backend rotates refresh tokens, the losers of that
// race present an already-consumed token and fail — which is exactly the
// intermittent "Activity silently dropped to this-machine data" symptom.
const mintInflight = new Map();

// The ceiling for a SHARED refresh flight. Individual callers stop waiting on
// their own budget; this only bounds how long the underlying refresh may live
// when every waiter has already given up. It must exceed the slowest account
// read budget (20s for the cross-device model breakdown) so one short-budget
// reader can never cancel the refresh another reader still needs.
const MINT_FLIGHT_TIMEOUT_MS = 30_000;

// Ordinary cross-device reads may lag by two minutes for summaries and five
// minutes for charts. Uploads and explicit refreshes invalidate this window.
// Serialized copies prevent consumers from changing another consumer's data.
const SUMMARY_PAYLOAD_TTL_MS = 120_000;
const PAYLOAD_TTL_MS = 300_000;
const PAYLOAD_CACHE_MAX = 64;
const payloadCache = new Map();
const payloadInflight = new Map();
const payloadVersions = new Map();
let payloadGeneration = 0;
let sessionGeneration = 0;

// Mirrors the params `fetchAccountFunction` actually puts on the wire, so two
// requests share an entry only when they would have produced the same URL.
function payloadCacheKey({ root, sub, slug, searchParams }) {
  const params = accountFunctionParams(slug, searchParams);
  params.sort();
  return `${root}\0${sub}\0${slug}\0${params}`;
}

function accountFunctionParams(slug, searchParams) {
  const params = new URLSearchParams();
  if (searchParams && typeof searchParams.entries === "function") {
    for (const [key, value] of searchParams.entries()) {
      if (key === "account" || key === "scope" || key === "refresh") continue;
      if (value == null || value === "") continue;
      params.set(key, String(value));
    }
  }
  if (slug === HEATMAP_ACCOUNT_SLUG) params.set("format", "compact");
  return params;
}

function payloadCacheGet(key, now) {
  const hit = payloadCache.get(key);
  if (!hit) return null;
  if (hit.expMs <= now()) {
    // Keep the expired entry around: a failed cloud read may still fall back
    // to it (stale-while-revalidate). The bounded LRU map reclaims it.
    return null;
  }
  // Re-insert so the eviction below drops the coldest entry, not this one.
  payloadCache.delete(key);
  payloadCache.set(key, hit);
  try {
    return JSON.parse(hit.body);
  } catch {
    payloadCache.delete(key);
    return null;
  }
}

function payloadCacheSet(key, data, now, ttlMs) {
  let body;
  try {
    body = JSON.stringify(data);
  } catch {
    return; // Not serializable: skip the cache rather than fail the read.
  }
  if (body === undefined) return;
  payloadCache.set(key, { expMs: now() + ttlMs, createdAtMs: now(), body });
  while (payloadCache.size > PAYLOAD_CACHE_MAX) {
    const oldest = payloadCache.keys().next();
    if (oldest.done) break;
    payloadCache.delete(oldest.value);
  }
}

// The last successful payload for one exact key, even when it is past its
// TTL. Used only when a cloud read fails: the account aggregate is still the
// right scope, and serving it marked stale beats showing this machine's data
// under an "account summary" heading.
function payloadCacheGetStale(key, now) {
  const hit = payloadCache.get(key);
  if (!hit) return null;
  const createdAtMs = Number(hit.createdAtMs ?? hit.expMs);
  if (!Number.isFinite(createdAtMs) || now() - createdAtMs > ACCOUNT_STALE_HORIZON_MS) return null;
  try {
    return JSON.parse(hit.body);
  } catch {
    return null;
  }
}

// The same, but without knowing the token subject (a failed token mint never
// yields one). The key shape is (root, subject, slug, params); the subject is
// skipped, the instance root is not.
function payloadCacheGetStaleByShape(root, slug, searchParams, now) {
  const params = accountFunctionParams(slug, searchParams);
  params.sort();
  const prefix = `${root} `;
  const tail = ` ${slug} ${params.toString()}`;
  for (const [key, hit] of payloadCache) {
    if (!key.startsWith(prefix) || !key.endsWith(tail)) continue;
    const createdAtMs = Number(hit.createdAtMs ?? hit.expMs);
    if (!Number.isFinite(createdAtMs) || now() - createdAtMs > ACCOUNT_STALE_HORIZON_MS) continue;
    try {
      const parsed = JSON.parse(hit.body);
      if (parsed != null) return parsed;
    } catch {
      // A corrupt entry must not shadow a healthy one.
    }
  }
  return null;
}

// The same vocabulary the local server uses for a fallback reason, so a
// stale payload and a local-data fallback name the failure the same way.
function classifyTransientFailure(error) {
  if (!error) return "transient-error";
  if (error.name === "AbortError" || error.name === "TimeoutError" || error.code === "auth_timeout") {
    return "transient-timeout";
  }
  if (typeof error.code === "string" && error.code.startsWith("cloud_")) return error.code.replaceAll("_", "-");
  if (error.code === "auth_network") return "transient-network";
  if (Number.isFinite(error.status) && error.status > 0) return "transient-upstream";
  return "transient-network";
}

// Transient = the cloud could not answer right now (timeout, aborted socket,
// unreachable instance, 5xx/429). Auth failures are NOT transient: a revoked
// or expired session must never be answered with the previous account's data.
function isTransientAccountFailure(error) {
  if (!error) return false;
  if (error.invalidatedSessionGeneration) return false;
  if (error.code === "auth_session_changed" || error.code === "auth_session_expired") return false;
  if (error instanceof AccountAuthError) {
    return error.code === "auth_timeout" || error.code === "auth_network";
  }
  if (typeof error.status === "number") {
    return error.status >= 500 || error.status === 408 || error.status === 429;
  }
  return true;
}

function invalidateCloudAccountPayloadCache({ sessionChanged = false } = {}) {
  if (sessionChanged) {
    sessionGeneration += 1;
    tokenCache = { cacheKey: null, accessToken: null, expMs: 0 };
    mintInflight.clear();
  }
  payloadGeneration += 1;
  payloadCache.clear();
  payloadInflight.clear();
  payloadVersions.clear();
}

function getCloudAccountSessionGeneration() {
  return sessionGeneration;
}

function __resetCloudAccountCacheForTests() {
  tokenCache = { cacheKey: null, accessToken: null, expMs: 0 };
  mintInflight.clear();
  invalidateCloudAccountPayloadCache({ sessionChanged: true });
}

// Failure classes surfaced to local-api so it can tell an intentional local
// view ("signed out", "cloud sync off") apart from a temporary cloud outage.
class AccountAuthError extends Error {
  constructor(code, message, options) {
    super(message || code, options);
    this.name = "AccountAuthError";
    this.code = code;
  }
}

function csrfTokenFromRefreshPayload(data) {
  if (!data || typeof data !== "object") return null;
  const raw =
    (typeof data.csrfToken === "string" && data.csrfToken) ||
    (typeof data.csrf_token === "string" && data.csrf_token) ||
    null;
  return raw && raw.length > 0 ? raw : null;
}

/**
 * Perform the actual refresh POST. Throws a classified `AccountAuthError` on
 * every failure so callers can distinguish a transient outage (timeout,
 * offline, rotated-token rejection) from an intentionally local view.
 */
async function performMint({ root, anonKey, refreshToken, fetchImpl, now, timeoutMs, onAuthPayload }) {
  const mintSessionGeneration = sessionGeneration;
  const headers = { "Content-Type": "application/json", Accept: "application/json" };
  if (anonKey) headers.apikey = anonKey;

  let timeoutId;
  const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
  const signal = controller ? controller.signal : undefined;

  if (controller && timeoutMs && timeoutMs > 0) {
    timeoutId = setTimeout(() => {
      controller.abort();
    }, timeoutMs);
  }

  let res;
  try {
    const isSupabase = detectCloudProvider({ baseUrl: root, anonKey }) === "supabase";
    const refreshUrl = isSupabase ? `${root}/auth/v1/token?grant_type=refresh_token` : `${root}/api/auth/refresh?client_type=mobile`;
    res = await fetchImpl(refreshUrl, {
      method: "POST",
      headers,
      body: JSON.stringify({ refresh_token: refreshToken }),
      signal,
    });
  } catch (e) {
    const aborted = e && (e.name === "AbortError" || e.name === "TimeoutError");
    throw new AccountAuthError(
      aborted ? "auth_timeout" : "auth_network",
      e?.message || "token refresh failed",
      e ? { cause: e } : undefined,
    );
  } finally {
    if (timeoutId) {
      clearTimeout(timeoutId);
    }
  }
  if (!res || !res.ok) {
    let failure = null;
    try {
      const text = res ? await res.text() : "";
      failure = text ? JSON.parse(text) : null;
    } catch {
      // Error bodies are advisory. Keep the HTTP status authoritative.
    }
    const reason = typeof failure?.error === "string"
      ? failure.error
      : typeof failure?.msg === "string"
        ? failure.msg
        : typeof failure?.error_description === "string"
          ? failure.error_description
          : typeof failure?.code === "string"
            ? failure.code
            : typeof failure?.message === "string"
              ? failure.message
              : "";
    const errorCode = typeof failure?.error_code === "string" ? failure.error_code : "";
    const expired = (res?.status === 400 || res?.status === 401) &&
      /invalid_refresh_token|refresh_token_already_used|refresh_token_not_found|session_expired|refresh token is not valid|refresh token.*(?:invalid|expired|already used)/i.test(
        `${reason} ${errorCode}`,
      );
    const err = new AccountAuthError(
      expired ? "auth_session_expired" : "auth_rejected",
      `token refresh failed with HTTP ${res ? res.status : "?"}${reason ? ` (${reason.slice(0, 120)})` : ""}`,
    );
    err.status = res ? res.status : 0;
    throw err;
  }

  let data = null;
  try {
    data = await res.json();
  } catch (e) {
    throw new AccountAuthError("auth_invalid", e?.message || "token refresh returned invalid JSON");
  }

  const accessToken = accessTokenFromRefreshPayload(data);
  if (!accessToken) {
    throw new AccountAuthError("auth_invalid", "token refresh returned no access token");
  }

  const expMs = decodeJwtExpMs(accessToken) || now() + 10 * 60_000;
  if (mintSessionGeneration !== sessionGeneration) {
    throw new AccountAuthError("auth_session_changed", "account session changed during token refresh");
  }
  const rotated = refreshTokenFromRefreshPayload(data);
  // The caller persists a rotation before its next account read. Key the
  // still-valid access token by that current refresh token, not the consumed one.
  tokenCache = { cacheKey: `${root}\0${rotated || refreshToken}`, accessToken, expMs };
  if (typeof onAuthPayload === "function") {
    try { await onAuthPayload(data); } catch { /* payload observer is best-effort */ }
  }
  return {
    accessToken,
    refreshToken: rotated && rotated !== refreshToken ? rotated : null,
    // Rotating the refresh token can invalidate the csrf token paired with the
    // previous session state. Surface the fresh one so the caller can keep the
    // relayed (refresh, csrf) pair in sync — a stale relayed csrf breaks the
    // dashboard's cookie-path refresh with 403 Invalid CSRF.
    csrfToken: csrfTokenFromRefreshPayload(data),
  };
}

async function waitForAccountAuth(pending, timeoutMs) {
  if (!(timeoutMs > 0)) return pending;
  let timer;
  try {
    return await Promise.race([
      pending,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new AccountAuthError("auth_timeout", "token refresh wait timed out")), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Mint (or reuse a cached) InsForge access token from a refresh token.
 *
 * Concurrent callers with the same (baseUrl, refreshToken) share ONE in-flight
 * refresh; see `mintInflight`.
 *
 * @param {boolean} [throwOnFailure] when true, reject with a classified
 *   `AccountAuthError` instead of resolving to `null`.
 * @returns {Promise<{accessToken: string, refreshToken: string|null, csrfToken: string|null}|null>}
 *   null when no refresh token is available or the refresh failed.
 */
async function mintAccessToken({
  baseUrl,
  anonKey,
  refreshToken,
  fetchImpl = defaultFetchImpl,
  now = Date.now,
  skewMs = 60_000,
  timeoutMs,
  throwOnFailure = false,
  onAuthPayload,
} = {}) {
  if (!refreshToken) {
    if (throwOnFailure) throw new AccountAuthError("auth_missing_refresh_token", "not signed in");
    return null;
  }
  const root = String(baseUrl || "").replace(/\/$/, "");
  if (!root) {
    // Local-first: no configured cloud instance means nowhere to mint from.
    if (throwOnFailure) throw new AccountAuthError("cloud_not_configured", "no InsForge instance configured");
    return null;
  }
  const cacheKey = `${root}\0${refreshToken}`;
  if (
    tokenCache.cacheKey === cacheKey &&
    tokenCache.accessToken &&
    tokenCache.expMs - skewMs > now()
  ) {
    return { accessToken: tokenCache.accessToken, refreshToken: null, csrfToken: null };
  }

  let inflight = mintInflight.get(cacheKey);
  if (!inflight) {
    // The shared flight must NOT be bound to the first caller's budget: that
    // caller's abort timer would cancel the underlying refresh for every other
    // waiter (a 12s summary read aborting a 20s model-breakdown read). Give
    // the flight its own ceiling and let each caller stop waiting on its own
    // deadline below; the refresh keeps running so the next caller can reuse
    // the rotated token instead of burning a second refresh.
    const flightTimeoutMs = Math.max(timeoutMs || 0, MINT_FLIGHT_TIMEOUT_MS);
    inflight = performMint({ root, anonKey, refreshToken, fetchImpl, now, timeoutMs: flightTimeoutMs, onAuthPayload })
      .finally(() => {
        // Only clear our own entry: a later caller may already have started a
        // fresh mint after this one settled.
        if (mintInflight.get(cacheKey) === inflight) mintInflight.delete(cacheKey);
      });
    mintInflight.set(cacheKey, inflight);
  }

  try {
    // Wait on the shared flight with THIS caller's own budget. The flight is
    // deduped by (root, refreshToken), so without this the first caller's
    // timeout would decide the deadline for every other waiter: a 20s
    // model-breakdown read waiting behind a 12s summary read would give up at
    // 12s and the whole fan-out would abort in the same millisecond.
    // The underlying refresh keeps running for the next caller to reuse.
    return await waitForAccountAuth(inflight, timeoutMs);
  } catch (e) {
    if (throwOnFailure) throw e;
    return null;
  }
}

/**
 * GET a `tokentracker-account-*` edge function, forwarding the popover's query
 * params (minus `account`/`scope`, which are local-only routing knobs).
 */
async function fetchAccountFunction({
  baseUrl,
  anonKey,
  accessToken,
  slug,
  searchParams,
  // POST support for write-shaped account calls (badge sync uploads the local
  // unlock set). GET remains the default; callers that never pass these are
  // untouched.
  method,
  body,
  fetchImpl = defaultFetchImpl,
  timeoutMs,
} = {}) {
  const root = String(baseUrl || "").replace(/\/$/, "");
  if (!root) {
    // Local-first: no configured cloud instance means nothing to fetch.
    throw Object.assign(new Error("no InsForge instance configured"), { code: "cloud_not_configured" });
  }
  const url = new URL(functionUrlFor(root, slug, { anonKey }));
  url.search = accountFunctionParams(slug, searchParams).toString();
  const headers = { Accept: "application/json", Authorization: `Bearer ${accessToken}` };
  if (anonKey) headers.apikey = anonKey;

  let timeoutId;
  const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
  const signal = controller ? controller.signal : undefined;

  if (controller && timeoutMs && timeoutMs > 0) {
    timeoutId = setTimeout(() => {
      controller.abort();
    }, timeoutMs);
  }

  try {
    const res = await fetchFunctionResponse(
      url.toString(),
      { method: method || "GET", headers, signal, ...(body != null ? { body: JSON.stringify(body) } : {}) },
      fetchImpl,
    );
    if (!res || !res.ok) {
      const err = new Error(`Account fetch failed with HTTP ${res ? res.status : "?"}`);
      err.status = res ? res.status : 0;
      const failure = res?.json ? await res.json().catch(() => ({})) : {};
      if (typeof failure?.code === "string") err.code = failure.code;
      if (typeof failure?.recovery_url === "string") err.recoveryUrl = failure.recovery_url;
      throw err;
    }
  const data = await res.json();
    return slug === HEATMAP_ACCOUNT_SLUG ? expandHeatmapCompact(data) : data;
  } finally {
    if (timeoutId) {
      clearTimeout(timeoutId);
    }
  }
}

/**
 * High-level helper used by local-api: mint a token from `refreshToken`, then
 * fetch the cross-device aggregate matching `usageSlug`.
 *
 * @returns {Promise<{data: any, rotatedRefreshToken: string|null, rotatedCsrfToken: string|null}|null>}
 *   null when there is no cloud equivalent, no refresh token, or the refresh
 *   failed. Throws only when the account endpoint itself errors (so callers can
 *   distinguish "not signed in" from "cloud request failed").
 */
async function fetchAccountUsage({
  usageSlug,
  searchParams,
  baseUrl = "",
  anonKey = "",
  refreshToken,
  fetchImpl = defaultFetchImpl,
  now = Date.now,
  timeoutMs,
  onSessionRefreshed,
  mintAccessTokenImpl = mintAccessToken,
  onAuthPayload,
} = {}) {
  const slug = accountSlugFor(usageSlug);
  if (!slug) return null;
  if (!refreshToken) return null;
  // Local-first: without an explicitly configured cloud instance there is no
  // account view to fetch; report "not signed in" instead of dialing a host.
  // The anon key is not gated here: strict instance/key pairing is validated
  // at the runtime-config layer, and machinery-level callers may exercise the
  // mint/cache pipeline with an explicit baseUrl while managing keys themselves.
  if (!baseUrl) return null;

  const sessionAtStart = sessionGeneration;
  const startTime = now();
  const getRemainingTimeout = () => {
    if (!timeoutMs) return undefined;
    const elapsed = now() - startTime;
    const remaining = timeoutMs - elapsed;
    return remaining > 0 ? remaining : 1;
  };

  // `throwOnFailure` keeps "not signed in" (null, handled above) distinct from
  // "signed in but the refresh call failed" (throws) so the caller does not
  // silently downgrade an account view into a this-machine view.
  let minted;
  try {
    minted = await mintAccessTokenImpl({
      baseUrl,
      anonKey,
      refreshToken,
      fetchImpl,
      now,
      timeoutMs: getRemainingTimeout(),
      throwOnFailure: true,
      onAuthPayload,
    });
  } catch (error) {
    // The instance was unreachable or too slow to mint a token. That is a
    // transient outage, not a scope change: the last successful payload for
    // this account and range is still the account aggregate, so serve it
    // marked stale instead of dropping the panel to this machine's data.
    if (isTransientAccountFailure(error)) {
      const stale = payloadCacheGetStaleByShape(
        String(baseUrl || "").replace(/\/$/, ""),
        slug,
        searchParams,
        now,
      );
      if (stale != null) {
        return {
          data: stale,
          stale: true,
          staleReason: classifyTransientFailure(error),
          rotatedRefreshToken: null,
          rotatedCsrfToken: null,
        };
      }
    }
    throw error;
  }
  if (!minted) return null;
  if (sessionAtStart !== sessionGeneration) {
    throw new AccountAuthError("auth_session_changed", "account session changed during token refresh");
  }

  // The refresh already consumed the old credential. Persist its replacement
  // before an edge read can wait, fail, or overlap a different account query.
  if (typeof onSessionRefreshed === "function" && (minted.refreshToken || minted.csrfToken)) {
    await onSessionRefreshed({ refreshToken: minted.refreshToken, csrfToken: minted.csrfToken });
    if (sessionAtStart !== sessionGeneration) {
      throw new AccountAuthError("auth_session_changed", "account session changed during token persistence");
    }
  }

  // Keyed after the mint so rotation cannot invalidate the entry, and so a
  // revoked session fails here rather than being served from cache.
  const sub = decodeJwtSub(minted.accessToken);
  const cacheKey = sub
    ? payloadCacheKey({ root: String(baseUrl || "").replace(/\/$/, ""), sub, slug, searchParams })
    : null;
  const force = searchParams?.get("refresh") === "1";
  if (cacheKey && !force) {
    const cached = payloadCacheGet(cacheKey, now);
    if (cached !== null) {
      // Still surface a rotation from this mint: dropping it would leave the
      // caller relaying a refresh token the backend has already consumed.
      return {
        data: cached,
        rotatedRefreshToken: minted.refreshToken,
        rotatedCsrfToken: minted.csrfToken,
      };
    }
  }

  const flightKey = cacheKey ? `${cacheKey}\0${payloadGeneration}\0${force ? "refresh" : `normal:${payloadVersions.get(cacheKey) || 0}`}` : null;
  let pending = flightKey && payloadInflight.get(flightKey);
  if (!pending) {
    // A forced read supersedes an older ordinary read of the same account.
    // Keep concurrent forced consumers together without sharing its old flight.
    if (force && cacheKey) {
      // The forced read does not consult the cache, so the entry is kept: a
      // failed forced read may still fall back to it as stale data.
      payloadVersions.set(cacheKey, (payloadVersions.get(cacheKey) || 0) + 1);
    }
    const generation = payloadGeneration;
    const version = payloadVersions.get(cacheKey) || 0;
    pending = (async () => {
      try {
        const data = await fetchAccountFunction({
          baseUrl, anonKey, accessToken: minted.accessToken, slug, searchParams,
          fetchImpl, timeoutMs: getRemainingTimeout(),
        });
        if (generation === payloadGeneration && version === (payloadVersions.get(cacheKey) || 0) && cacheKey && data != null) {
          payloadCacheSet(cacheKey, data, now, slug === "tokentracker-account-summary" ? SUMMARY_PAYLOAD_TTL_MS : PAYLOAD_TTL_MS);
        }
        return { body: JSON.stringify(data), stale: false, reason: null };
      } catch (error) {
        if (error.status === 401 && sessionAtStart === sessionGeneration) {
          invalidateCloudAccountPayloadCache({ sessionChanged: true });
          error.invalidatedSessionGeneration = sessionGeneration;
        }
        // Stale-while-revalidate: the account aggregate is the right scope, so
        // a transient failure serves the last successful payload for the same
        // key rather than letting the caller fall back to local data.
        if (isTransientAccountFailure(error)) {
          const stale = cacheKey
            ? payloadCacheGetStale(cacheKey, now)
            : payloadCacheGetStaleByShape(String(baseUrl || "").replace(/\/$/, ""), slug, searchParams, now);
          if (stale != null) {
            return {
              body: JSON.stringify(stale),
              stale: true,
              reason: classifyTransientFailure(error),
            };
          }
        }
        throw error;
      }
    })();
    if (flightKey) {
      payloadInflight.set(flightKey, pending);
      const cleanup = () => {
        if (payloadInflight.get(flightKey) === pending) payloadInflight.delete(flightKey);
      };
      pending.then(cleanup, cleanup);
    }
  }
  const result = await pending;
  if (sessionAtStart !== sessionGeneration) {
    throw new AccountAuthError("auth_session_changed", "account session changed during account read");
  }
  const body = result && typeof result === "object" && "body" in result ? result.body : result;
  const data = body === undefined ? undefined : JSON.parse(body);
  return {
    data,
    stale: Boolean(result && typeof result === "object" && result.stale),
    staleReason: (result && typeof result === "object" && result.reason) || null,
    rotatedRefreshToken: minted.refreshToken,
    rotatedCsrfToken: minted.csrfToken,
  };
}

module.exports = {
  AccountAuthError,
  USAGE_TO_ACCOUNT_SLUG,
  PAYLOAD_TTL_MS,
  SUMMARY_PAYLOAD_TTL_MS,
  invalidateCloudAccountPayloadCache,
  getCloudAccountSessionGeneration,
  HEATMAP_ACCOUNT_SLUG,
  accountSlugFor,
  accountViewUpstreamTimeoutMs,
  accessTokenFromRefreshPayload,
  refreshTokenFromRefreshPayload,
  decodeJwtExpMs,
  decodeJwtSub,
  seedAccessTokenCache,
  mintAccessToken,
  waitForAccountAuth,
  fetchAccountFunction,
  fetchAccountUsage,
  __resetCloudAccountCacheForTests,
};
