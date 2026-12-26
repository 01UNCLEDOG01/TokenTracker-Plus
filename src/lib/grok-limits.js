const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { writeJsonAtomicSync } = require("./atomic-json");

const DEFAULT_BILLING_BASE_URL = "https://cli-chat-proxy.grok.com";
const DEFAULT_BILLING_TIMEOUT_MS = 15_000;
const DEFAULT_SETTINGS_TIMEOUT_MS = 2_000;
const DEFAULT_OIDC_ISSUER = "https://auth.x.ai";
const DEFAULT_TOKEN_ENDPOINT = "https://auth.x.ai/oauth2/token";
// Refresh slightly before wall-clock expiry so Limits doesn't race a just-expired JWT.
const ACCESS_TOKEN_EXPIRY_SKEW_MS = 60_000;

function grokAuthError() {
  const error = new Error("Not logged in to Grok Build. Run `grok login` in Terminal to authenticate.");
  error.code = "GROK_AUTH_REQUIRED";
  return error;
}

function grokReauthError() {
  const error = new Error(
    "Grok session expired. Run `grok login` in Terminal to re-authenticate.",
  );
  error.code = "GROK_REAUTH_REQUIRED";
  return error;
}

function grokBillingTimeoutError() {
  const error = new Error("Grok billing request timed out.");
  error.code = "GROK_BILLING_TIMEOUT";
  return error;
}

async function runBeforeBillingDeadline(operation, deadlineMs) {
  const remainingMs = Math.ceil(deadlineMs - Date.now());
  if (remainingMs <= 0) throw grokBillingTimeoutError();

  const controller = new AbortController();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const error = grokBillingTimeoutError();
      controller.abort(error);
      reject(error);
    }, remainingMs);
  });

  try {
    return await Promise.race([operation(controller.signal), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

async function fetchGrokBillingAttempt(fetchImpl, url, headers, deadlineMs) {
  return runBeforeBillingDeadline(async (signal) => {
    const response = await fetchImpl(url, { method: "GET", headers, signal });
    if (!response.ok) {
      try {
        await response.body?.cancel?.();
      } catch (_error) {
        // The status remains authoritative even if discarding the body fails.
      }
      if (response.status === 401 || response.status === 403) throw grokAuthError();
      return { ok: false, status: response.status };
    }
    return { ok: true, body: await response.json() };
  }, deadlineMs);
}

function resolveGrokHome({ home, env = process.env } = {}) {
  if (typeof env.TOKENTRACKER_GROK_HOME === "string" && env.TOKENTRACKER_GROK_HOME.trim()) {
    return path.resolve(env.TOKENTRACKER_GROK_HOME.trim());
  }
  if (typeof env.GROK_HOME === "string" && env.GROK_HOME.trim()) {
    return path.resolve(env.GROK_HOME.trim());
  }
  return path.join(home || os.homedir(), ".grok");
}

function resolveGrokBillingBaseUrl(env = process.env) {
  const explicit =
    typeof env.GROK_CLI_CHAT_PROXY_BASE_URL === "string"
      ? env.GROK_CLI_CHAT_PROXY_BASE_URL.trim()
      : typeof env.TOKENTRACKER_GROK_BILLING_BASE_URL === "string"
        ? env.TOKENTRACKER_GROK_BILLING_BASE_URL.trim()
        : "";
  if (explicit) return explicit.replace(/\/$/, "");
  return DEFAULT_BILLING_BASE_URL;
}

function grokValNumber(value) {
  if (value == null) return null;
  if (typeof value === "object" && "val" in value) {
    return grokValNumber(value.val);
  }
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function grokIsoReset(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  const ts = Date.parse(value.trim());
  return Number.isFinite(ts) && ts > 0 ? new Date(ts).toISOString() : null;
}

function clampPercent(value) {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  if (n <= 0) return 0;
  if (n >= 100) return 100;
  return n;
}

function buildWindow({ usedPercent, resetAt }) {
  const pct = clampPercent(usedPercent);
  if (pct === null) return null;
  return {
    used_percent: pct,
    reset_at: typeof resetAt === "string" && resetAt ? resetAt : null,
  };
}

/**
 * Map Grok's USAGE_PERIOD_TYPE_* enum (or a bare "weekly"/"monthly" string)
 * into a short period key the UI can switch labels on.
 *
 * Only daily / weekly / monthly are recognized end-to-end (dashboard + macOS).
 * Hourly (and other unknown) types return null so the UI can display an
 * unknown period instead of inventing an unsupported period key.
 */
function normalizeGrokPeriodType(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  const upper = value.trim().toUpperCase().replace(/^USAGE_PERIOD_TYPE_/, "");
  if (upper === "WEEK" || upper === "WEEKLY") return "weekly";
  if (upper === "MONTH" || upper === "MONTHLY") return "monthly";
  if (upper === "DAY" || upper === "DAILY") return "daily";
  return null;
}

/**
 * Infer daily / weekly / monthly from period length when the API omits
 * `currentPeriod.type` (legacy payloads only expose start/end dates).
 *
 * Windows used by Grok today: ~1d, ~7d, ~calendar month. Boundaries leave
 * gaps for odd lengths (e.g. 12d, 2h) so we do not mislabel them.
 */
function inferGrokPeriodTypeFromDates(startIso, endIso) {
  if (!startIso || !endIso) return null;
  const startMs = Date.parse(startIso);
  const endMs = Date.parse(endIso);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return null;
  const days = (endMs - startMs) / 86_400_000;
  if (days > 0.5 && days <= 1.5) return "daily";
  if (days >= 6 && days <= 8) return "weekly";
  if (days >= 25 && days <= 35) return "monthly";
  return null;
}

/**
 * Sum per-product attribution percentages into the shared pool total.
 * productUsage breaks down the same cap (GrokBuild + GrokChat + …), not
 * independent quotas — a single product entry undercounts the pool.
 */
function sumProductUsagePercent(productUsage) {
  const { rows, complete } = readGrokProductShares(productUsage);
  // An incomplete or contradictory attribution list cannot establish the
  // entire pool. The authoritative creditUsagePercent still takes precedence.
  return complete && rows.length ? clampPercent(rows.reduce((sum, row) => sum + row.pct, 0)) : null;
}

function isGrokInstalled({ home, env } = {}) {
  const grokHome = resolveGrokHome({ home, env });
  const authPath = path.join(grokHome, "auth.json");
  if (fs.existsSync(authPath)) return true;
  return fs.existsSync(path.join(grokHome, "sessions"));
}

function loadGrokAuthEntry({ home, env } = {}) {
  const authPath = path.join(resolveGrokHome({ home, env }), "auth.json");
  if (!fs.existsSync(authPath)) return null;
  let fallback = null;
  try {
    const parsed = JSON.parse(fs.readFileSync(authPath, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    for (const [scopeKey, value] of Object.entries(parsed)) {
      if (!value || typeof value !== "object" || Array.isArray(value)) continue;
      const key = typeof value.key === "string" ? value.key.trim() : "";
      const refreshToken =
        typeof value.refresh_token === "string" ? value.refresh_token.trim() : "";
      // Entries with an access token win outright. A refresh-token-only entry
      // is only usable when a client id is resolvable, and must not shadow a
      // later keyed entry — keep it as a fallback instead.
      if (key) {
        return { entry: value, authPath, scopeKey, authFile: parsed };
      }
      if (refreshToken && !fallback && resolveGrokOidcClientId(value, scopeKey)) {
        fallback = { entry: value, authPath, scopeKey, authFile: parsed };
      }
    }
  } catch (_error) {
    return null;
  }
  return fallback;
}

function readGrokAccessToken({ home, env } = {}) {
  const loaded = loadGrokAuthEntry({ home, env });
  const key = typeof loaded?.entry?.key === "string" ? loaded.entry.key.trim() : "";
  return key || null;
}

function isGrokAccessTokenExpired(expiresAt, nowMs = Date.now(), skewMs = ACCESS_TOKEN_EXPIRY_SKEW_MS) {
  if (expiresAt == null || expiresAt === "") return false;
  const ts = typeof expiresAt === "number" ? expiresAt : Date.parse(String(expiresAt));
  if (!Number.isFinite(ts)) return false;
  const skew = Number.isFinite(skewMs) && skewMs >= 0 ? skewMs : ACCESS_TOKEN_EXPIRY_SKEW_MS;
  return ts <= nowMs + skew;
}

function resolveGrokOidcClientId(entry, scopeKey) {
  if (entry && typeof entry.oidc_client_id === "string" && entry.oidc_client_id.trim()) {
    return entry.oidc_client_id.trim();
  }
  if (typeof scopeKey === "string" && scopeKey.includes("::")) {
    const suffix = scopeKey.slice(scopeKey.lastIndexOf("::") + 2).trim();
    if (suffix) return suffix;
  }
  return null;
}

function resolveGrokOidcIssuer(entry) {
  if (entry && typeof entry.oidc_issuer === "string" && entry.oidc_issuer.trim()) {
    return entry.oidc_issuer.trim().replace(/\/$/, "");
  }
  return DEFAULT_OIDC_ISSUER;
}

function resolveGrokTokenEndpoint(entry, env = process.env) {
  if (typeof env.TOKENTRACKER_GROK_TOKEN_ENDPOINT === "string" && env.TOKENTRACKER_GROK_TOKEN_ENDPOINT.trim()) {
    return env.TOKENTRACKER_GROK_TOKEN_ENDPOINT.trim();
  }
  if (typeof env.GROK_OIDC_TOKEN_ENDPOINT === "string" && env.GROK_OIDC_TOKEN_ENDPOINT.trim()) {
    return env.GROK_OIDC_TOKEN_ENDPOINT.trim();
  }
  const issuer = resolveGrokOidcIssuer(entry);
  if (issuer === DEFAULT_OIDC_ISSUER) return DEFAULT_TOKEN_ENDPOINT;
  return `${issuer}/oauth2/token`;
}

function grokEntryRefreshToken(entry) {
  return entry && typeof entry.refresh_token === "string" ? entry.refresh_token.trim() : "";
}

function grokEntryAccessToken(entry) {
  return entry && typeof entry.key === "string" ? entry.key.trim() : "";
}

/**
 * Public xAI OIDC client refresh (auth method "none").
 * Matches Grok Build CLI's refresh against https://auth.x.ai/oauth2/token.
 */
async function refreshGrokTokens({
  refreshToken,
  clientId,
  tokenEndpoint = DEFAULT_TOKEN_ENDPOINT,
  fetchImpl = fetch,
  timeoutMs = DEFAULT_BILLING_TIMEOUT_MS,
} = {}) {
  if (typeof refreshToken !== "string" || !refreshToken.trim()) {
    const err = new Error("Grok refresh skipped: no refresh_token in auth.json");
    err.code = "NO_REFRESH_TOKEN";
    throw err;
  }
  if (typeof clientId !== "string" || !clientId.trim()) {
    const err = new Error("Grok refresh skipped: missing oidc_client_id");
    err.code = "NO_CLIENT_ID";
    throw err;
  }

  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: refreshToken.trim(),
    client_id: clientId.trim(),
  });

  // Same abort deadline discipline as fetchGrokBilling — a stalled token
  // endpoint must not block fetchGrokLimits (and its poller) indefinitely.
  // The timer stays armed through the body reads below, not just the headers.
  const normalizedTimeoutMs =
    Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_BILLING_TIMEOUT_MS;
  const controller = new AbortController();
  const timeoutError = new Error("Grok token refresh timed out.");
  timeoutError.code = "GROK_REFRESH_TIMEOUT";
  const timer = setTimeout(() => controller.abort(timeoutError), normalizedTimeoutMs);

  try {
    const res = await fetchImpl(tokenEndpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: body.toString(),
      signal: controller.signal,
    });

    if (res.status === 400 || res.status === 401) {
      let oauthError = null;
      try {
        const payload = await res.json();
        oauthError =
          (typeof payload?.error === "string" && payload.error) ||
          (payload?.error && typeof payload.error === "object" && payload.error.code) ||
          null;
      } catch (_error) {
        // Status remains authoritative.
      }
      const err = grokReauthError();
      err.oauthError = oauthError;
      err.status = res.status;
      throw err;
    }

    if (!res.ok) {
      const err = new Error(`Grok token refresh failed: HTTP ${res.status}`);
      err.code = "REFRESH_HTTP_ERROR";
      err.status = res.status;
      throw err;
    }

    const payload = await res.json();
    const accessToken =
      typeof payload?.access_token === "string" ? payload.access_token.trim() : "";
    if (!accessToken) {
      const err = new Error("Grok token refresh response missing access_token");
      err.code = "REFRESH_INVALID_RESPONSE";
      throw err;
    }

    const nextRefresh =
      typeof payload?.refresh_token === "string" && payload.refresh_token.trim()
        ? payload.refresh_token.trim()
        : refreshToken.trim();

    let expiresAt = null;
    const expiresIn = Number(payload?.expires_in);
    if (Number.isFinite(expiresIn) && expiresIn > 0) {
      expiresAt = new Date(Date.now() + expiresIn * 1000).toISOString();
    } else if (typeof payload?.expires_at === "string" && payload.expires_at.trim()) {
      const parsed = Date.parse(payload.expires_at.trim());
      if (Number.isFinite(parsed)) expiresAt = new Date(parsed).toISOString();
    }

    return {
      access_token: accessToken,
      refresh_token: nextRefresh,
      expires_at: expiresAt,
      token_type: typeof payload?.token_type === "string" ? payload.token_type : null,
    };
  } catch (error) {
    if (controller.signal.aborted && controller.signal.reason === timeoutError) {
      throw timeoutError;
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function persistGrokRefreshedAuth(authPath, authFile, scopeKey, entry, newTokens) {
  if (!authPath || !scopeKey || !entry || !newTokens?.access_token) {
    throw new Error("Grok auth persist requires auth path, scope, entry, and access_token");
  }
  const nextEntry = {
    ...entry,
    key: newTokens.access_token,
    refresh_token: newTokens.refresh_token || entry.refresh_token,
  };
  if (newTokens.expires_at) {
    nextEntry.expires_at = newTokens.expires_at;
  } else {
    // Unknown new lifetime: drop the stale timestamp, otherwise the next poll
    // sees an already-expired expires_at next to a fresh key and refreshes
    // again on every cycle (burning a rotation each time).
    delete nextEntry.expires_at;
  }
  const merged = {
    ...authFile,
    [scopeKey]: nextEntry,
  };
  const tmp = `${authPath}.tmp.${process.pid}.${Date.now()}`;
  try {
    await fs.promises.writeFile(tmp, `${JSON.stringify(merged, null, 2)}\n`, { mode: 0o600 });
    await fs.promises.rename(tmp, authPath);
  } catch (error) {
    // Never leave a tmp file holding fresh tokens behind.
    await fs.promises.rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
  try {
    await fs.promises.chmod(authPath, 0o600);
  } catch (_error) {
    // Best-effort; some filesystems reject chmod on rename targets.
  }
  return { entry: nextEntry, authFile: merged, authPath, scopeKey };
}

/**
 * Return a usable access token, refreshing via OIDC when expired or forced.
 * Does not throw for missing install; throws GROK_REAUTH_REQUIRED when refresh is rejected.
 */
async function resolveGrokAccessToken({
  home,
  env = process.env,
  fetchImpl = fetch,
  forceRefresh = false,
  nowMs = Date.now(),
} = {}) {
  const loaded = loadGrokAuthEntry({ home, env });
  if (!loaded) {
    return {
      accessToken: null,
      configured: false,
      canRefresh: false,
      refreshed: false,
    };
  }

  const accessToken = grokEntryAccessToken(loaded.entry);
  const refreshToken = grokEntryRefreshToken(loaded.entry);
  const expired = isGrokAccessTokenExpired(loaded.entry.expires_at, nowMs);
  const canRefresh = Boolean(refreshToken && resolveGrokOidcClientId(loaded.entry, loaded.scopeKey));
  const needsRefresh = forceRefresh || !accessToken || expired;

  if (!needsRefresh) {
    return {
      accessToken,
      configured: true,
      canRefresh,
      refreshed: false,
      loaded,
    };
  }

  if (!canRefresh) {
    if (accessToken) {
      // Stale key still present — let billing decide (may 401).
      return {
        accessToken,
        configured: true,
        canRefresh: false,
        refreshed: false,
        loaded,
      };
    }
    return {
      accessToken: null,
      configured: true,
      canRefresh: false,
      refreshed: false,
      loaded,
      error: grokAuthError(),
    };
  }

  const clientId = resolveGrokOidcClientId(loaded.entry, loaded.scopeKey);
  const tokens = await refreshGrokTokens({
    refreshToken,
    clientId,
    tokenEndpoint: resolveGrokTokenEndpoint(loaded.entry, env),
    fetchImpl,
  });
  const persisted = await persistGrokRefreshedAuth(
    loaded.authPath,
    loaded.authFile,
    loaded.scopeKey,
    loaded.entry,
    tokens,
  );

  return {
    accessToken: tokens.access_token,
    configured: true,
    canRefresh: true,
    refreshed: true,
    loaded: persisted,
  };
}

// Grok Build enriches billing with a display tier from remote settings. The
// billing HTTP response itself may contain only `config`.
const GROK_PLAN_TIERS = new Map([
  ["supergrokheavy", "SuperGrok Heavy"],
  ["supergrokplus", "SuperGrok Plus"],
  ["supergroklite", "SuperGrok Lite"],
  ["supergrok", "SuperGrok"],
  ["xpremiumplus", "X Premium+"],
  ["premiumplus", "X Premium+"],
  ["xpremium", "X Premium+"],
  ["apikey", "API Key"],
  ["free", "Free"],
]);

/**
 * Map xAI's subscription tier to the name its own UI shows.
 *
 * Separators are folded away before matching so the same table covers whichever
 * casing the API returns ("SuperGrok Heavy", "SUPER_GROK_HEAVY", "superGrokHeavy").
 * Unknown values return null rather than being passed through: the Limits panel
 * falls back to the bare brand name, which is better than rendering a raw enum
 * (issue #130 shipped "Kimi Type_event" that way).
 */
function deriveGrokPlanLabel(rawTier) {
  if (rawTier == null) return null;
  const key = String(rawTier).toLowerCase().replace(/[^a-z0-9]+/g, "");
  if (!key) return null;
  // Exact match only. Prefix matching would read an unseen tier such as
  // "SuperGrok Business" as plain "SuperGrok", and a confidently wrong plan on
  // the card is worse than no plan at all.
  return GROK_PLAN_TIERS.get(key) ?? null;
}

// Billing product ids → the name grok.com shows in the usage legend.
// Unknown ids are humanized below so a new product still gets a row.
const GROK_PRODUCT_LABELS = new Map([
  ["GrokBuild", "Grok Build"],
  ["GrokBot", "Grok Bot"],
  ["GrokChat", "Chat"],
  ["GrokImagine", "Imagine"],
  ["GrokVoice", "Voice"],
  ["Cursor", "Cursor"],
]);

function normalizeGrokProductId(value) {
  if (typeof value !== "string") return null;
  const id = value.trim();
  if (!/^[A-Za-z][A-Za-z0-9]{0,31}$/.test(id)) return null;
  return id;
}

function humanizeGrokProductId(productId) {
  const spaced = productId
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return spaced.slice(0, 40) || null;
}

// Billing productUsage attributes one pool — repeated product rows cannot
// create another allowance. Equal repeats are harmless; disagreements are
// unknown rather than guessed. The same validated set feeds total fallback
// and product details, including an explicit zero when supplied.
function readGrokProductShares(productUsage) {
  const byProduct = new Map();
  const conflicting = new Set();
  let complete = Array.isArray(productUsage);
  for (const entry of Array.isArray(productUsage) ? productUsage : []) {
    const product = normalizeGrokProductId(entry?.product);
    const raw = entry?.usagePercent;
    const pct = (typeof raw === "number" || (typeof raw === "string" && raw.trim())) ? clampPercent(raw) : null;
    if (!product || pct === null || Number(raw) < 0) {
      complete = false;
      continue;
    }
    if (byProduct.has(product)) {
      if (byProduct.get(product) !== pct) {
        conflicting.add(product);
        complete = false;
      }
      continue;
    }
    byProduct.set(product, pct);
  }
  const rows = Array.from(byProduct, ([product, pct]) => ({ product, pct }))
    .filter(({ product }) => !conflicting.has(product));
  return { rows, complete };
}

/** Per-product used percentage points of the same pool, never another quota. */
function normalizeGrokProductUsage(productUsage, resetAt) {
  const { rows } = readGrokProductShares(productUsage);
  return rows.filter(({ pct }) => pct > 0).map(({ product, pct }) => ({
    product,
    label: GROK_PRODUCT_LABELS.get(product) || humanizeGrokProductId(product),
    window: buildWindow({ usedPercent: pct, resetAt }),
  }));
}

function grokPoolProducts(products, primaryWindow) {
  if (!primaryWindow) return [];
  const total = products.reduce((sum, row) => sum + row.window.used_percent, 0);
  // Do not draw a segmented used bar beyond the authoritative total.
  return total <= primaryWindow.used_percent + 1e-6 ? products : [];
}

/**
 * Parse either:
 *   - Unified billing (`?format=credits`): weekly/monthly period + creditUsagePercent
 *   - Legacy monthly credits: monthlyLimit / used + calendar-month billingPeriod*
 *
 * Prefer the unified shape; legacy remains as a fallback for older accounts.
 */
function normalizeGrokBillingResponse(body) {
  const config = body?.config;
  if (!config || typeof config !== "object") {
    throw new Error("Could not parse Grok billing: missing config");
  }

  const currentPeriod =
    config.currentPeriod && typeof config.currentPeriod === "object" ? config.currentPeriod : null;

  const periodStart =
    grokIsoReset(currentPeriod?.start) || grokIsoReset(config.billingPeriodStart);
  const resetAt = grokIsoReset(currentPeriod?.end) || grokIsoReset(config.billingPeriodEnd);

  let periodType = normalizeGrokPeriodType(currentPeriod?.type);
  const rawPeriodType = currentPeriod?.type;
  if (!periodType && (rawPeriodType == null || rawPeriodType === "")) {
    periodType = inferGrokPeriodTypeFromDates(periodStart, resetAt);
  }

  // Unified billing: overall pool percent is what gates "You hit your weekly limit".
  // productUsage is attribution across products that share the same pool — sum it.
  let usedPercent = clampPercent(config.creditUsagePercent);
  if (usedPercent === null) {
    usedPercent = sumProductUsagePercent(config.productUsage);
  }

  // Legacy monthly credit counters (pre-unified / non-format=credits responses).
  const monthlyLimit = grokValNumber(config.monthlyLimit);
  const used = grokValNumber(config.used);
  if (usedPercent === null && (!currentPeriod || periodType === "monthly") &&
    (periodType === null || periodType === "monthly") &&
    Number.isFinite(monthlyLimit) && monthlyLimit > 0 && Number.isFinite(used)) {
    usedPercent = (used / monthlyLimit) * 100;
    if (!periodType) periodType = "monthly";
  }

  // Unified billing omits creditUsagePercent (and productUsage) entirely when
  // nothing was used this period. A valid currentPeriod window with the usage
  // fields absent means 0%, not an unparseable response. Present-but-malformed
  // fields still fall through to the parse error below.
  if (
    usedPercent === null &&
    currentPeriod &&
    (periodStart || resetAt) &&
    config.creditUsagePercent === undefined &&
    config.productUsage === undefined
  ) {
    usedPercent = 0;
  }

  const onDemandCap = grokValNumber(config.onDemandCap);
  const onDemandUsed = grokValNumber(config.onDemandUsed);

  const primaryWindow = buildWindow({ usedPercent, resetAt });

  let secondaryWindow = null;
  if (Number.isFinite(onDemandCap) && onDemandCap > 0 && Number.isFinite(onDemandUsed)) {
    secondaryWindow = buildWindow({
      usedPercent: (onDemandUsed / onDemandCap) * 100,
      resetAt,
    });
  }

  if (!primaryWindow && !secondaryWindow) {
    throw new Error("Could not parse Grok billing: no quota windows in response");
  }

  return {
    // Read from the response root, not from `config`.
    plan_label: deriveGrokPlanLabel(body?.subscriptionTier),
    period_type: periodType,
    monthly_credits_limit: monthlyLimit,
    monthly_credits_used: used,
    // Effective percent used for the primary bar (API creditUsagePercent, or
    // productUsage / legacy monthly counters when the raw field is absent).
    credit_usage_percent: usedPercent == null ? null : clampPercent(usedPercent),
    on_demand_cap: onDemandCap,
    on_demand_used: onDemandUsed,
    billing_period_start: periodStart,
    primary_window: primaryWindow,
    secondary_window: secondaryWindow,
    // Shares of primary_window. Do not add these on top of credit_usage_percent.
    products: grokPoolProducts(normalizeGrokProductUsage(config.productUsage, resetAt), primaryWindow),
  };
}

/**
 * Fetch Grok billing. Prefer `?format=credits` (unified weekly/monthly pool
 * used by the Grok Build TUI). Fall back to the bare `/v1/billing` payload for
 * older accounts that only expose monthlyLimit/used.
 */
async function fetchGrokBilling(
  accessToken,
  { fetchImpl = fetch, baseUrl, env, timeoutMs = DEFAULT_BILLING_TIMEOUT_MS } = {},
) {
  const root = (baseUrl || resolveGrokBillingBaseUrl(env)).replace(/\/$/, "");
  const headers = {
    Authorization: `Bearer ${accessToken}`,
    Accept: "application/json",
  };
  const normalizedTimeoutMs =
    Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_BILLING_TIMEOUT_MS;
  const deadlineMs = Date.now() + normalizedTimeoutMs;

  const creditsUrl = `${root}/v1/billing?format=credits`;
  let creditsFailure = "request failed";
  try {
    const creditsResult = await fetchGrokBillingAttempt(
      fetchImpl,
      creditsUrl,
      headers,
      deadlineMs,
    );
    if (creditsResult.ok) {
      // Keep the unified pool even when its fields are malformed. The caller
      // must surface its parse error rather than substitute a legacy pool.
      if (creditsResult.body?.config?.currentPeriod) return creditsResult.body;
      try {
        // Only a response without a unified period is eligible for shape
        // fallback; a parseable legacy response can already be used as-is.
        normalizeGrokBillingResponse(creditsResult.body);
        return creditsResult.body;
      } catch (error) {
        creditsFailure = `unrecognized response (${error?.message || "invalid billing data"})`;
      }
    } else {
      creditsFailure = `HTTP ${creditsResult.status}`;
    }
  } catch (error) {
    if (error?.code === "GROK_AUTH_REQUIRED") throw error;
    if (error?.code === "GROK_BILLING_TIMEOUT") throw error;
  }

  // Non-auth HTTP, network, response-decoding, or shape failure → try the
  // legacy shape once, while sharing the original request deadline.
  let legacyResult;
  try {
    legacyResult = await fetchGrokBillingAttempt(
      fetchImpl,
      `${root}/v1/billing`,
      headers,
      deadlineMs,
    );
  } catch (error) {
    if (error?.code === "GROK_AUTH_REQUIRED" || error?.code === "GROK_BILLING_TIMEOUT") throw error;
    throw new Error(`Grok billing request failed (format=credits: ${creditsFailure})`, {
      cause: error,
    });
  }
  if (!legacyResult.ok) {
    throw new Error(
      `Grok billing API returned ${legacyResult.status} (format=credits: ${creditsFailure})`,
    );
  }
  return legacyResult.body;
}

async function fetchGrokPlanLabel(accessToken, { fetchImpl = fetch, env, timeoutMs } = {}) {
  const root = resolveGrokBillingBaseUrl(env);
  if (timeoutMs <= 0) return null;
  try {
    const result = await fetchGrokBillingAttempt(
      fetchImpl,
      `${root}/v1/settings`,
      { Authorization: `Bearer ${accessToken}`, Accept: "application/json" },
      Date.now() + Math.min(timeoutMs || DEFAULT_SETTINGS_TIMEOUT_MS, DEFAULT_SETTINGS_TIMEOUT_MS),
    );
    if (!result.ok) return null;
    return deriveGrokPlanLabel(
      result.body?.subscription_tier_display ?? result.body?.subscription_tier,
    );
  } catch (_error) {
    // A failed settings lookup must not hide a successfully fetched quota.
    return null;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Last-good disk cache (upstream PR 1003) — mirrors the Cursor/Gemini/Kimi
// pattern in usage-limits.js, but lives here beside its fetcher (WorkBuddy
// precedent). Grok's quota RPC hits cli-chat-proxy.grok.com over the public
// internet; a timeout or 5xx used to flash "fetch failed" until the next poll.

const GROK_LIMITS_CACHE_FILE = "grok-usage-limits-cache.json";
const GROK_LIMITS_CACHE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

// Local copy of usage-limits.js parseTimeMs (the two modules stay decoupled —
// usage-limits requires this file, so this one cannot reach back).
function parseTimeMs(value) {
  if (typeof value !== "string" || !value) return null;
  const ts = Date.parse(value);
  return Number.isFinite(ts) && ts > 0 ? ts : null;
}

// Partition key: the OIDC `sub` claim inside the access token, read with an
// unverified decode. Non-secret and stable across refreshes; opaque tokens
// yield null, and there is deliberately no token-fingerprint fallback (CodeQL
// js/insufficient-password-hash precedent) — an unattributable login must
// never pin another account's bars, so both sides fail closed.
function grokTokenSubject(token) {
  if (typeof token !== "string" || !token) return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    return typeof payload?.sub === "string" && payload.sub ? payload.sub : null;
  } catch (_error) {
    return null;
  }
}

// Failure-only re-derivation: when the slot's result came from the outer
// timeout race the fetch-carried identity is gone, so decode the (still-local)
// access token without triggering a refresh — a network blip must not turn
// into a token endpoint round-trip here.
function resolveGrokCacheIdentity({ home, env } = {}) {
  try {
    const loaded = loadGrokAuthEntry({ home, env });
    return grokTokenSubject(grokEntryAccessToken(loaded?.entry));
  } catch (_error) {
    return null;
  }
}

function isGrokAuthErrorCode(error) {
  return error?.code === "GROK_AUTH_REQUIRED" || error?.code === "GROK_REAUTH_REQUIRED";
}

function resolveGrokLimitsCachePath({ home } = {}) {
  return path.join(home || os.homedir(), ".tokentracker", "tracker", GROK_LIMITS_CACHE_FILE);
}

function hasGrokWindow(limits) {
  return Boolean(limits?.primary_window || limits?.secondary_window);
}

function isGrokCacheWindowUsable(window, { nowMs } = {}) {
  if (!window || typeof window !== "object" || typeof window.used_percent !== "number" ||
      !Number.isFinite(window.used_percent)) return false;
  const resetAtMs = parseTimeMs(window.reset_at);
  if (resetAtMs === null) return true;
  return resetAtMs > nowMs;
}

function normalizeGrokCachedLimits(
  raw,
  { nowMs = Date.now(), maxAgeMs = GROK_LIMITS_CACHE_MAX_AGE_MS } = {},
) {
  const cachedAtMs = parseTimeMs(raw?.cached_at);
  if (!Number.isFinite(cachedAtMs)) return null;
  if (cachedAtMs > nowMs + 60_000) return null;
  if (nowMs - cachedAtMs > maxAgeMs) return null;

  // Product rows attribute to the pool window, so each is gated by the same
  // reset stamp as the window it shares (upstream PR 1003).
  const primaryWindow = isGrokCacheWindowUsable(raw?.primary_window, { nowMs }) ? raw.primary_window : null;
  const sameReset = (window) => {
    if (!primaryWindow || !window) return false;
    if (primaryWindow.reset_at == null && window.reset_at == null) return true;
    const primaryReset = parseTimeMs(primaryWindow.reset_at);
    return primaryReset !== null && primaryReset === parseTimeMs(window.reset_at);
  };
  const attribution = Array.isArray(raw?.products)
    ? raw.products.filter((entry) => sameReset(entry?.window) && isGrokCacheWindowUsable(entry?.window, { nowMs }))
      .map((entry) => ({ product: entry.product, usagePercent: entry.window.used_percent }))
    : [];
  const products = grokPoolProducts(normalizeGrokProductUsage(attribution, primaryWindow?.reset_at), primaryWindow);
  const cached = {
    configured: true,
    error: null,
    plan_label: typeof raw?.plan_label === "string" ? raw.plan_label : null,
    period_type: typeof raw?.period_type === "string" ? raw.period_type : null,
    monthly_credits_limit: Number.isFinite(raw?.monthly_credits_limit) ? raw.monthly_credits_limit : null,
    monthly_credits_used: Number.isFinite(raw?.monthly_credits_used) ? raw.monthly_credits_used : null,
    credit_usage_percent: primaryWindow?.used_percent ?? null,
    on_demand_cap: Number.isFinite(raw?.on_demand_cap) ? raw.on_demand_cap : null,
    on_demand_used: Number.isFinite(raw?.on_demand_used) ? raw.on_demand_used : null,
    billing_period_start: typeof raw?.billing_period_start === "string" ? raw.billing_period_start : null,
    primary_window: primaryWindow,
    secondary_window: isGrokCacheWindowUsable(raw?.secondary_window, { nowMs }) ? raw.secondary_window : null,
    products,
    stale: true,
    cached_at: raw.cached_at,
  };
  return hasGrokWindow(cached) ? cached : null;
}

function readGrokLimitsCache({ home, nowMs = Date.now(), identity, env } = {}) {
  if (!identity) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(resolveGrokLimitsCachePath({ home }), "utf8"));
    const entry = parsed?.grok;
    if (entry?.identity !== identity) return null;
    return normalizeGrokCachedLimits(entry, { nowMs });
  } catch (_error) {
    return null;
  }
}

function writeGrokLimitsCache(limits, { home, nowMs = Date.now(), identity } = {}) {
  if (!identity) return;
  if (!limits?.configured || limits.error || !hasGrokWindow(limits)) return;
  const cachePath = resolveGrokLimitsCachePath({ home });
  const payload = {
    grok: {
      identity,
      plan_label: limits.plan_label || null,
      period_type: limits.period_type || null,
      monthly_credits_limit: limits.monthly_credits_limit ?? null,
      monthly_credits_used: limits.monthly_credits_used ?? null,
      credit_usage_percent: limits.credit_usage_percent ?? null,
      on_demand_cap: limits.on_demand_cap ?? null,
      on_demand_used: limits.on_demand_used ?? null,
      billing_period_start: limits.billing_period_start || null,
      primary_window: limits.primary_window || null,
      secondary_window: limits.secondary_window || null,
      products: Array.isArray(limits.products) ? limits.products : [],
      cached_at: new Date(nowMs).toISOString(),
    },
  };
  try {
    writeJsonAtomicSync(cachePath, payload);
  } catch (_error) {}
}

async function fetchGrokLimits({ home, env, fetchImpl = fetch, timeoutMs, nowMs } = {}) {
  if (!isGrokInstalled({ home, env })) {
    return { configured: false };
  }

  let resolved;
  try {
    resolved = await resolveGrokAccessToken({ home, env, fetchImpl, nowMs });
  } catch (error) {
    return {
      configured: true,
      error: error?.message || "Unknown error",
      // A 400/401 from the token endpoint is a dead login (GROK_REAUTH_REQUIRED)
      // and is actionable; a network/timeout refresh failure is a blip the
      // account is still signed in through — that one may fall back to cache.
      ...(isGrokAuthErrorCode(error) ? { auth_error: true } : {}),
      cache_identity: resolveGrokCacheIdentity({ home, env }),
    };
  }

  if (!resolved.configured) {
    return { configured: false };
  }
  if (!resolved.accessToken) {
    return {
      configured: true,
      error: resolved.error?.message || grokAuthError().message,
      // No token on disk means no sign-in: actionable, and there is no `sub`
      // to attribute a fallback read to anyway (fail closed).
      auth_error: true,
      cache_identity: null,
    };
  }

  const startedAtMs = Date.now();
  try {
    let body;
    let accessToken = resolved.accessToken;
    try {
      body = await fetchGrokBilling(resolved.accessToken, { fetchImpl, env, timeoutMs });
    } catch (error) {
      // Access token rejected — refresh once when a refresh_token is available.
      if (
        error?.code === "GROK_AUTH_REQUIRED" &&
        resolved.canRefresh &&
        !resolved.refreshed
      ) {
        const retry = await resolveGrokAccessToken({
          home,
          env,
          fetchImpl,
          forceRefresh: true,
          nowMs,
        });
        if (!retry.accessToken) {
          throw retry.error || grokReauthError();
        }
        accessToken = retry.accessToken;
        body = await fetchGrokBilling(retry.accessToken, { fetchImpl, env, timeoutMs });
      } else {
        throw error;
      }
    }
    const limits = normalizeGrokBillingResponse(body);
    if (!limits.plan_label) {
      const remainingMs = Number.isFinite(timeoutMs)
        ? timeoutMs - (Date.now() - startedAtMs) - 100
        : DEFAULT_SETTINGS_TIMEOUT_MS;
      limits.plan_label = await fetchGrokPlanLabel(accessToken, {
        fetchImpl, env, timeoutMs: remainingMs,
      });
    }
    // The billing reply belongs to the token that made the request. For a
    // known subject allow a same-account refresh; for opaque credentials
    // require the exact same local token without exporting or caching it.
    const snapshotIdentity = grokTokenSubject(accessToken);
    const currentToken = readGrokAccessToken({ home, env });
    if (snapshotIdentity !== grokTokenSubject(currentToken) ||
        (!snapshotIdentity && currentToken !== accessToken)) {
      return {
        configured: true,
        error: "Grok account changed or could not be confirmed while checking usage. Refresh to confirm.",
        auth_error: true,
      };
    }
    return {
      configured: true,
      error: null,
      ...limits,
      cache_identity: snapshotIdentity,
    };
  } catch (error) {
    return {
      configured: true,
      error: error?.message || "Unknown error",
      // A rejected or unrecoverable login is actionable and must surface
      // instead of being masked by stale bars (kimi auth_error precedent).
      ...(isGrokAuthErrorCode(error) ? { auth_error: true } : {}),
      cache_identity: resolveGrokCacheIdentity({ home, env }),
    };
  }
}

module.exports = {
  resolveGrokHome,
  resolveGrokBillingBaseUrl,
  DEFAULT_TOKEN_ENDPOINT,
  ACCESS_TOKEN_EXPIRY_SKEW_MS,
  isGrokInstalled,
  loadGrokAuthEntry,
  readGrokAccessToken,
  isGrokAccessTokenExpired,
  resolveGrokOidcClientId,
  resolveGrokOidcIssuer,
  resolveGrokTokenEndpoint,
  refreshGrokTokens,
  persistGrokRefreshedAuth,
  resolveGrokAccessToken,
  normalizeGrokPeriodType,
  inferGrokPeriodTypeFromDates,
  sumProductUsagePercent,
  deriveGrokPlanLabel,
  normalizeGrokProductUsage,
  normalizeGrokBillingResponse,
  fetchGrokBilling,
  fetchGrokLimits,
  grokTokenSubject,
  resolveGrokCacheIdentity,
  hasGrokWindow,
  readGrokLimitsCache,
  writeGrokLimitsCache,
  normalizeGrokCachedLimits,
  resolveGrokLimitsCachePath,
  GROK_LIMITS_CACHE_FILE,
};
