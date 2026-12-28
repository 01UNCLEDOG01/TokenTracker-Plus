"use strict";

// TeleAgent (the China Telecom desktop super-agent) online points quota, read
// from the consumer portal the app itself uses:
//
//   GET https://agent.teleai.com.cn/superCowork/sapi/user/portal/points/detail
//
// Auth is NOT a Bearer token. The renderer's request wrapper (rh -> O6) puts the
// login JWT in an `X-Token` header alongside a set of companion headers
// (X-Timestamp / X-Nonce / X-App-Version / X-OS-Type / X-SuperAgent-Device-Id /
// X-Channel-Id / X-Runtime-Env / teleagent). A plain `Authorization: Bearer`
// returns 401 code 4001 — verified live 2026-12-06.
//
// The JWT is stored encrypted at rest with Chromium's os_crypt scheme:
//   users/<id>/app-auth/token.json  -> { encryptedToken, scheme:"safe_storage" }
//   Local State                     -> os_crypt.encrypted_key (DPAPI-wrapped)
// The AES-256 key is DPAPI-protected (Windows only); the token blob is
// "v10" + nonce(12) + ciphertext + tag(16), AES-256-GCM. We unprotect the key
// with a short PowerShell call (the same pattern the Antigravity credential
// reader uses) and do the AES-GCM decrypt in Node, so no PowerShell 7 / AesGcm
// dependency is needed — stock Windows PowerShell 5.1 suffices for DPAPI.
//
// The portal returns campaign point pools with an honest total/used/balance and
// a validity window, so the card renders a real used_percent bar (unit "points"),
// never a fake balance-only line. Local desktop session tokens are NOT in this
// endpoint (they live in teleagent.db, tracked by the session layer); this card
// is the authoritative online points balance only.
//
// Windows-only: DPAPI has no cross-platform equivalent here, so a non-win32
// host (or an absent install / login) stays invisible ({configured:false}).

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { getTrackerRootDir } = require("./tracker-paths");
const { runCommand } = require("./command-runner");
const { InvalidLimitResponse, classifyLimitRefreshFailure } = require("./limit-refresh-failure");

const DATA_REL = path.join(".local", "share", "TeleAgent");
const API_BASE = "https://agent.teleai.com.cn/superCowork/sapi";
const POINTS_DETAIL_PATH = "/user/portal/points/detail";
const DEFAULT_APP_VERSION = "3.1.1";
const DEFAULT_REQUEST_TIMEOUT_MS = 12_000;
// DPAPI key decryption via PowerShell measurably takes 2280-3158ms on the owner's
// machine (7 runs, median ~2.4s), so 4s intermittently timed out under app load and
// the card silently served a disk-cache snapshot instead of live points. Budget 5s:
// local-api.js allows this provider 6500ms total and the points read costs ~316ms,
// leaving ~1.2s spare. Pinned by test/teleagent-limits.test.js.
const KEY_RUNNER_TIMEOUT_MS = 5_000;
const TELEAGENT_KEY_BLOB_PREFIX = "teleagent-key-b64:";
// A live portal read is current as of now; the last-good fallback ages out via
// the shared provenance pass (10-minute rule) once cached_at goes stale.
const LAST_GOOD_MAX_AGE_MS = 24 * 3600 * 1000;

function dataRoot(home) {
  return path.join(path.resolve(home || os.homedir()), DATA_REL);
}

function lastGoodPath(home) {
  return path.join(getTrackerRootDir({ home }), "teleagent-last-good.json");
}

function readLastGood(home) {
  try {
    const raw = JSON.parse(fs.readFileSync(lastGoodPath(home), "utf8"));
    if (!raw || typeof raw !== "object" || !Array.isArray(raw.teleagent_points_windows)) return null;
    return raw;
  } catch {
    return null;
  }
}

function writeLastGood(home, value) {
  try {
    const file = lastGoodPath(home);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(value, null, 2));
  } catch {
    // Best effort: a failed write just means the next blip shows an error.
  }
}

// Resolve the TeleAgent data root, its Local State (DPAPI key), the per-account
// token files and the device id. TELEAGENT_HOME (data root) wins when set.
function resolveTeleagentPaths({ home, env = process.env } = {}) {
  const explicit = typeof env.TELEAGENT_HOME === "string" && env.TELEAGENT_HOME.trim()
    ? path.resolve(env.TELEAGENT_HOME.trim())
    : "";
  const root = explicit || dataRoot(home);
  const localState = path.join(root, "Local State");
  const deviceIdFile = path.join(root, "desktop-device-id.json");
  const usersDir = path.join(root, "users");
  const tokenPaths = [];
  try {
    for (const entry of fs.readdirSync(usersDir, { withFileTypes: true })) {
      if (entry && typeof entry.isDirectory === "function" && entry.isDirectory()) {
        tokenPaths.push(path.join(usersDir, entry.name, "app-auth", "token.json"));
      }
    }
  } catch {
    // No users dir — install absent or not logged in.
  }
  return { root, localState, deviceIdFile, tokenPaths };
}

function readDeviceId(deviceIdFile) {
  try {
    const raw = JSON.parse(fs.readFileSync(deviceIdFile, "utf8"));
    return typeof raw?.deviceId === "string" ? raw.deviceId.trim() : "";
  } catch {
    return "";
  }
}

// DPAPI-unprotect the os_crypt AES key via stock Windows PowerShell. The key is
// a secret: it transits the child's stdout (never logged) exactly like the
// Antigravity credential blob, and is consumed in-process only.
const MAX_KEY_CACHE_ENTRIES = 16;
const osCryptKeyCache = new Map();

function clearOsCryptKeyCache() {
  osCryptKeyCache.clear();
}

function getCachedOsCryptKey(cacheKey) {
  if (!osCryptKeyCache.has(cacheKey)) return undefined;
  const value = osCryptKeyCache.get(cacheKey);
  osCryptKeyCache.delete(cacheKey);
  osCryptKeyCache.set(cacheKey, value);
  return value;
}

function setCachedOsCryptKey(cacheKey, key) {
  if (osCryptKeyCache.has(cacheKey)) osCryptKeyCache.delete(cacheKey);
  osCryptKeyCache.set(cacheKey, key);
  while (osCryptKeyCache.size > MAX_KEY_CACHE_ENTRIES) {
    osCryptKeyCache.delete(osCryptKeyCache.keys().next().value);
  }
}

function defaultKeyRunner(localStatePath, { timeoutMs = KEY_RUNNER_TIMEOUT_MS, signal } = {}) {
  if (process.platform !== "win32") return Promise.resolve({ status: 1, stdout: "" });
  const escaped = String(localStatePath).replace(/'/g, "''");
  const script = [
    "$ErrorActionPreference='Stop'",
    "Add-Type -AssemblyName System.Security",
    `$ls = Get-Content -LiteralPath '${escaped}' -Raw | ConvertFrom-Json`,
    "$kb = [Convert]::FromBase64String($ls.os_crypt.encrypted_key)",
    "$prefix = [Text.Encoding]::ASCII.GetString($kb[0..4])",
    "if ($prefix -ne 'DPAPI') { exit 2 }",
    "$key = [Security.Cryptography.ProtectedData]::Unprotect($kb[5..($kb.Length-1)], $null, 'CurrentUser')",
    "[Console]::Out.Write('teleagent-key-b64:' + [Convert]::ToBase64String($key))",
  ].join("\n");
  return runCommand(null, "powershell.exe", [
    "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script,
  ], {
    encoding: "utf8",
    timeout: timeoutMs,
    windowsHide: true,
    signal,
    dedupeKey: `teleagent:os-crypt-key:${localStatePath}`,
  });
}

async function readOsCryptKey(localStatePath, { keyRunner, timeoutMs, signal } = {}) {
  let stat;
  try {
    stat = fs.statSync(localStatePath);
  } catch {
    return null;
  }
  const useCache = typeof keyRunner !== "function";
  const cacheKey = useCache ? `${localStatePath}|${stat.mtimeMs}:${stat.size}` : "";
  if (useCache) {
    const cached = getCachedOsCryptKey(cacheKey);
    if (cached !== undefined) return cached;
  }
  const runner = useCache ? defaultKeyRunner : keyRunner;
  try {
    const result = await runner(localStatePath, { timeoutMs, signal });
    if (!result || result.error || result.status !== 0) return null;
    const stdout = typeof result.stdout === "string"
      ? result.stdout
      : Buffer.isBuffer(result.stdout) ? result.stdout.toString("utf8") : "";
    const trimmed = stdout.trim();
    if (!trimmed.startsWith(TELEAGENT_KEY_BLOB_PREFIX)) return null;
    const key = Buffer.from(trimmed.slice(TELEAGENT_KEY_BLOB_PREFIX.length), "base64");
    if (key.length !== 32) return null;
    if (useCache) setCachedOsCryptKey(cacheKey, key);
    return key;
  } catch {
    return null;
  }
}

// AES-256-GCM decrypt the "v10" token blob. Pure Node crypto — testable with a
// constructed vector, no Windows dependency.
function decryptTokenBlob(encryptedTokenB64, key) {
  if (typeof encryptedTokenB64 !== "string" || !Buffer.isBuffer(key) || key.length !== 32) return null;
  let blob;
  try {
    blob = Buffer.from(encryptedTokenB64, "base64");
  } catch {
    return null;
  }
  if (blob.length < 3 + 12 + 16 + 1) return null;
  if (blob.subarray(0, 3).toString("ascii") !== "v10") return null;
  const nonce = blob.subarray(3, 15);
  const tag = blob.subarray(blob.length - 16);
  const ct = blob.subarray(15, blob.length - 16);
  try {
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, nonce);
    decipher.setAuthTag(tag);
    const out = Buffer.concat([decipher.update(ct), decipher.final()]);
    const token = out.toString("utf8").trim();
    return token.length > 0 ? token : null;
  } catch {
    return null;
  }
}

function readEncryptedToken(tokenPath) {
  try {
    const raw = JSON.parse(fs.readFileSync(tokenPath, "utf8"));
    return typeof raw?.encryptedToken === "string" && raw.encryptedToken ? raw.encryptedToken : null;
  } catch {
    return null;
  }
}

function buildHeaders(token, { deviceId, appVersion, nowMs }) {
  return {
    "X-Timestamp": String(Math.floor(nowMs / 1000)),
    "X-Nonce": crypto.randomUUID(),
    "X-App-Version": appVersion || DEFAULT_APP_VERSION,
    "X-OS-Type": "windows",
    "X-SuperAgent-Device-Id": deviceId || "",
    "X-Token": token,
    "X-Channel-Id": "",
    "X-Runtime-Env": "",
    teleagent: "",
    "Content-Type": "application/json",
  };
}

// Preserve explicit HTTP authorization failures for the existing hard-failure
// consumer, without treating arbitrary exception messages as authorization.
class TeleagentAuthorizationRejected extends Error {}

async function fetchPointsDetail(fetchImpl, token, headers, timeoutMs) {
  const res = await fetchImpl(`${API_BASE}${POINTS_DETAIL_PATH}`, {
    method: "GET",
    headers,
    // The login JWT rides in a custom X-Token header. undici only strips
    // Authorization/Cookie on cross-origin redirects, so following one could
    // hand the token to whatever host the redirect names. Refuse redirects,
    // the same rule the other credential-bearing readers use.
    redirect: "error",
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    if (res.status === 401) throw new TeleagentAuthorizationRejected("TeleAgent HTTP 401");
    if (res.status === 403) throw new TeleagentAuthorizationRejected("TeleAgent HTTP 403");
    throw new Error("TeleAgent request failed");
  }
  let body;
  try {
    body = await res.json();
  } catch (error) {
    if (error?.name === "TimeoutError") throw error;
    throw new InvalidLimitResponse();
  }
  // The portal wraps success as code 200 (points/detail) — accept 0/200/success.
  if (!(body?.code === 0 || body?.code === 200 || body?.success === true)) {
    throw new Error("TeleAgent points request rejected");
  }
  return body?.data || {};
}

function parsePortalTime(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  // "2026-12-31 23:59:59" (local, no zone) or an ISO string.
  const ms = Date.parse(value.trim().replace(" ", "T"));
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function clampPercent(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  return Math.max(0, Math.min(100, n));
}

// Build one honest points window per active pool. Aggregate items (isAggregated)
// are the pool totals; their subItems are breakdowns, not separate windows. When
// a group exposes no aggregate flag, every active item is its own pool.
function normalizePointsWindows(data) {
  const groups = Array.isArray(data?.groups) ? data.groups : [];
  const windows = [];
  for (const group of groups) {
    const active = Array.isArray(group?.active) ? group.active : [];
    const aggregates = active.filter((item) => item && item.isAggregated === true);
    const pools = aggregates.length ? aggregates : active;
    for (const item of pools) {
      if (!item || typeof item !== "object") continue;
      const total = Number(item.totalQuota);
      const used = Number(item.usedQuota);
      const balance = Number(item.balance);
      if (!Number.isFinite(total) || total <= 0) continue;
      const usedPercent = clampPercent(
        Number.isFinite(Number(item.usedRate)) ? Number(item.usedRate) : (used / total) * 100,
      );
      const label = typeof item.name === "string" && item.name.trim()
        ? item.name.trim()
        : typeof group?.typeName === "string" && group.typeName.trim() ? group.typeName.trim() : "";
      windows.push({
        label,
        used_percent: usedPercent,
        reset_at: parsePortalTime(item.effectiveEnd),
        limit_credits: total,
        used_credits: Number.isFinite(used) ? used : 0,
        remaining_credits: Number.isFinite(balance) ? balance : Math.max(0, total - (Number.isFinite(used) ? used : 0)),
        unit: "points",
      });
    }
  }
  return windows;
}

// Returns the shared usage-limits shape, or {configured:false} when TeleAgent is
// absent / not logged in (invisible rather than erroring). A decrypt or network
// blip serves the last-good snapshot as stale; a genuine absence stays invisible.
async function fetchTeleagentLimits({
  home,
  env = process.env,
  platform = process.platform,
  fetchImpl = fetch,
  keyRunner,
  nowMs,
  timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  signal,
} = {}) {
  // A fixed clock is useful for deterministic callers/tests. Otherwise observe
  // time where data is actually read or captured, not when the poll began.
  const clock = () => Number.isFinite(nowMs) ? nowMs : Date.now();
  const startedAtMs = clock();
  if (platform !== "win32" && typeof keyRunner !== "function") {
    return { configured: false, error: null };
  }
  const paths = resolveTeleagentPaths({ home, env });
  const tokenPath = paths.tokenPaths.find((p) => fs.existsSync(p));
  if (!tokenPath) return { configured: false, error: null };

  const serveLastGood = (staleReason, error) => {
    const lastGood = readLastGood(home);
    if (lastGood) {
      const capturedMs = Date.parse(lastGood.captured_at || "");
      const observedAtMs = clock();
      const fresh = Number.isFinite(capturedMs) && capturedMs <= observedAtMs && observedAtMs - capturedMs <= LAST_GOOD_MAX_AGE_MS;
      return { configured: true, ...lastGood, stale: true, stale_reason: staleReason, ...(fresh ? {} : { error }) };
    }
    return { configured: true, error, stale_reason: staleReason };
  };

  const encrypted = readEncryptedToken(tokenPath);
  if (!encrypted) return serveLastGood("local_auth_unavailable", "TeleAgent token unreadable");
  const key = await readOsCryptKey(paths.localState, { keyRunner, timeoutMs: KEY_RUNNER_TIMEOUT_MS, signal });
  if (!key) return serveLastGood("local_auth_unavailable", "TeleAgent key unavailable");
  const token = decryptTokenBlob(encrypted, key);
  if (!token) return serveLastGood("local_auth_unavailable", "TeleAgent token decrypt failed");

  let data;
  try {
    const headers = buildHeaders(token, { deviceId: readDeviceId(paths.deviceIdFile), nowMs: startedAtMs });
    data = await fetchPointsDetail(fetchImpl, token, headers, timeoutMs);
  } catch (error) {
    // Only the locally constructed, fixed HTTP status message can indicate a
    // hard authorization failure. A transport error may contain arbitrary text.
    const safeMessage = error instanceof TeleagentAuthorizationRejected ? error.message : "TeleAgent request failed";
    return serveLastGood(classifyLimitRefreshFailure(error), safeMessage);
  }

  const windows = normalizePointsWindows(data);
  const balance = Number(data?.pointsBalance);
  if (!windows.length && !Number.isFinite(balance)) {
    return serveLastGood("invalid_response", "TeleAgent points/detail carries no pools");
  }
  const capturedAt = new Date(clock()).toISOString();
  const result = {
    configured: true,
    plan_name: null,
    teleagent_points_windows: windows,
    teleagent_points_balance: Number.isFinite(balance) ? balance : windows.reduce((s, w) => s + (w.remaining_credits || 0), 0),
    teleagent_user_role: typeof data?.userRole === "string" ? data.userRole : null,
    source: "provider-api",
    stale: false,
    cached_at: capturedAt,
  };
  writeLastGood(home, {
    teleagent_points_windows: result.teleagent_points_windows,
    teleagent_points_balance: result.teleagent_points_balance,
    teleagent_user_role: result.teleagent_user_role,
    captured_at: capturedAt,
  });
  return result;
}

module.exports = {
  fetchTeleagentLimits,
  resolveTeleagentPaths,
  decryptTokenBlob,
  normalizePointsWindows,
  buildHeaders,
  dataRoot,
  API_BASE,
  DEFAULT_APP_VERSION,
  KEY_RUNNER_TIMEOUT_MS,
  clearOsCryptKeyCache,
  readOsCryptKey,
};