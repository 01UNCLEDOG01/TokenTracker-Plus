"use strict";

// AStudio (iFLYTEK astron-studio desktop) points balance + observed local
// consumption. Two independent sources, deliberately kept apart:
//
// 1. ONLINE authoritative balance — the same consumer endpoint the app's own
//    account panel reads:
//      GET https://agent.xfyun.cn/xingchen-studio/points/balance
//    Auth is a Cookie header (ssoSessionId / sso_sessionid / account_id / token)
//    built from userdata/astron-session.json, plus clientType=21 (win32) and
//    studioVersion identity headers. The envelope is {flag:true, code:0, data}.
//    data carries totalAmount/totalBalance and per-source member/buy/activity/
//    spark balances — a cumulative pool with NO resetting validity window, so
//    there is no honest used_percent: the card renders a balance status line
//    (same shape as raccoon's wallets), never a fake bar.
//
// 2. LOCAL observed consumption — userdata/state.sqlite turn_billing_workflows
//    records each settled turn's chargedPoints/deductions. This is real local
//    data (source "local-database" → observed) and is available even when the
//    online session has expired.
//
// Session expiry is handled honestly: the SSO cookie can lapse while the app is
// closed (the long-lived modelBearerToken is a different credential and is NOT
// accepted by points/balance). When the online read is rejected we do NOT fall
// back to the stale local outbox balanceAfter — that snapshot is contradicted by
// later charges and would mislead. We surface the observed local consumption and
// flag that the balance needs an AStudio re-login to refresh. No fabricated number.
//
// Data-root discovery mirrors the app: ASTUDIO_HOME (or legacy SYNARA_HOME) env
// override wins; otherwise the Windows storage registry record the installer
// writes (HKCU\Software\AStudioStorage → ProductionDataRoot). A non-win32 host
// without the env override stays invisible ({configured:false}) — we only
// auto-discover where the app's own location record is readable. The registry
// lane additionally requires the real user home: an overridden home is an
// isolated tree, never a licence to read the machine's live install.

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { getTrackerRootDir } = require("./tracker-paths");
const { runCommand } = require("./command-runner");
const { InvalidLimitResponse, classifyLimitRefreshFailure } = require("./limit-refresh-failure");
const { readSqliteJsonRowsAsync } = require("./sqlite-reader");

const STUDIO_API_BASE = "https://agent.xfyun.cn/xingchen-studio/";
const POINTS_BALANCE_PATH = "points/balance";
const DEFAULT_STUDIO_VERSION = "3.7.3";
const DEFAULT_CLIENT_TYPE = "21"; // win32; darwin is 22
const DEFAULT_REQUEST_TIMEOUT_MS = 12_000;
const REGISTRY_TIMEOUT_MS = 5_000;
const REGISTRY_KEY = "HKCU\\Software\\AStudioStorage";
// The online balance is a live read; the last-good fallback ages out through the
// shared provenance pass (10-minute rule) once cached_at goes stale.
const LAST_GOOD_MAX_AGE_MS = 24 * 3600 * 1000;
const RECENT_WORKFLOW_LIMIT = 200;

function lastGoodPath(home) {
  return path.join(getTrackerRootDir({ home }), "astudio-last-good.json");
}

function readLastGood(home) {
  try {
    const raw = JSON.parse(fs.readFileSync(lastGoodPath(home), "utf8"));
    if (!raw || typeof raw !== "object") return null;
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

// Parse `reg query` output for the production data root (canary/dev fallbacks).
function parseRegistryDataRoot(stdout) {
  const text = typeof stdout === "string" ? stdout : Buffer.isBuffer(stdout) ? stdout.toString("utf8") : "";
  const values = {};
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*(\S+)\s+REG_(?:SZ|EXPAND_SZ)\s+(.+?)\s*$/u.exec(line);
    if (match) values[match[1].toLowerCase()] = match[2];
  }
  for (const prefix of ["production", "canary", "development"]) {
    const root = values[`${prefix}dataroot`];
    if (typeof root === "string" && root.trim()) return root.trim();
  }
  return null;
}

function defaultRegistryRunner({ timeoutMs = REGISTRY_TIMEOUT_MS, signal } = {}) {
  if (process.platform !== "win32") return Promise.resolve({ status: 1, stdout: "" });
  return runCommand(null, "reg.exe", ["query", REGISTRY_KEY, "/reg:64"], {
    encoding: "utf8", timeout: timeoutMs, windowsHide: true, signal,
  });
}

async function readRegistryDataRoot({ registryRunner, timeoutMs, signal } = {}) {
  const runner = typeof registryRunner === "function" ? registryRunner : defaultRegistryRunner;
  try {
    const result = await runner({ timeoutMs, signal });
    if (!result || result.error || result.status !== 0) return null;
    return parseRegistryDataRoot(result.stdout);
  } catch {
    return null;
  }
}

// Resolve the AStudio data root and its userdata artifacts. ASTUDIO_HOME /
// SYNARA_HOME (the app's own override) wins; otherwise the Windows registry
// record. Injected registryRunner keeps this testable off-Windows.
//
// The registry record is machine-global (HKCU), so it must not leak into an
// isolated run: an overridden home means "read only that tree", the same
// convention the session scanners follow. The comparison runs against the
// boot-time homedir because tests relocate os.homedir() (withHome swaps
// USERPROFILE/HOME) — comparing against the live value would let an isolated
// home pass as "real" and read the machine's live install.
const BOOT_HOMEDIR = os.homedir();
async function resolveAStudioPaths({ home, env = process.env, platform = process.platform, registryRunner, signal } = {}) {
  const explicit = ["ASTUDIO_HOME", "SYNARA_HOME"]
    .map((key) => (typeof env[key] === "string" ? env[key].trim() : ""))
    .find(Boolean);
  let baseDir = explicit ? path.resolve(explicit) : "";
  const homeIsReal = !home || path.resolve(String(home)) === path.resolve(BOOT_HOMEDIR);
  if (!baseDir && platform === "win32" && homeIsReal) {
    baseDir = (await readRegistryDataRoot({ registryRunner, signal })) || "";
  }
  if (!baseDir) return null;
  const userdataDir = path.join(baseDir, "userdata");
  return {
    baseDir,
    userdataDir,
    dbPath: path.join(userdataDir, "state.sqlite"),
    sessionPath: path.join(userdataDir, "astron-session.json"),
  };
}

function readSession(sessionPath) {
  try {
    const raw = JSON.parse(fs.readFileSync(sessionPath, "utf8"));
    const loginMethod = typeof raw?.loginMethod === "string" ? raw.loginMethod : "";
    if (!["sms", "password", "wechat"].includes(loginMethod)) return null;
    const accountId = typeof raw?.accountId === "string" ? raw.accountId.trim() : "";
    const token = typeof raw?.token === "string" ? raw.token.trim() : "";
    if (!accountId || !token) return null;
    return {
      accountId,
      uid: typeof raw?.uid === "string" ? raw.uid.trim() : "",
      token,
      ssoSessionId: typeof raw?.ssoSessionId === "string" ? raw.ssoSessionId.trim() : "",
      loginMethod,
    };
  } catch {
    return null;
  }
}

function buildCookie(session) {
  return [
    session.ssoSessionId ? `ssoSessionId=${session.ssoSessionId}` : null,
    session.ssoSessionId ? `sso_sessionid=${session.ssoSessionId}` : null,
    `account_id=${session.accountId}`,
    `token=${session.token}`,
  ].filter((value) => value !== null).join("; ");
}

function buildHeaders(session, { studioVersion, clientType }) {
  return {
    Accept: "application/json",
    Cookie: buildCookie(session),
    clientType: clientType || DEFAULT_CLIENT_TYPE,
    studioVersion: studioVersion || DEFAULT_STUDIO_VERSION,
  };
}

// Online balance read. Returns {ok:true, data} on success, {ok:false, expired}
// when the session is rejected (code 80000 / 1002 / 1005 or HTTP 401/403), and
// throws on a transport/shape failure so the caller can serve last-good.
async function fetchOnlineBalance(fetchImpl, session, { studioVersion, clientType, timeoutMs }) {
  const res = await fetchImpl(`${STUDIO_API_BASE}${POINTS_BALANCE_PATH}`, {
    method: "GET",
    headers: buildHeaders(session, { studioVersion, clientType }),
    // The SSO session rides in a Cookie header; never let a redirect carry it
    // to another origin (same rule as the other credential readers).
    redirect: "error",
    signal: AbortSignal.timeout(timeoutMs),
  });
  // HTTP authorization status is authoritative even when the response is an
  // empty or non-JSON error page; never revive a cached online balance then.
  if (res.status === 401 || res.status === 403) return { ok: false, expired: true };
  let body;
  try {
    body = await res.json();
  } catch (error) {
    if (error?.name === "TimeoutError") throw error;
    throw new InvalidLimitResponse();
  }
  const code = body?.code;
  const sessionRejected = code === 80000 || code === 1002 || code === 1005;
  if (sessionRejected) return { ok: false, expired: true };
  if (!res.ok || body?.flag !== true || code !== 0 || !body?.data) {
    throw new Error("AStudio points request rejected");
  }
  return { ok: true, data: body.data };
}

function finiteInt(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

// Normalize the cumulative pool into a balance + per-source breakdown. Only
// sources with a finite balance are kept; spark is optional upstream.
function normalizeBalance(data) {
  const balance = finiteInt(data?.totalBalance);
  const total = finiteInt(data?.totalAmount);
  const sources = [
    { type: "member", balance: finiteInt(data?.memberBalance) },
    { type: "buy", balance: finiteInt(data?.buyBalance) },
    { type: "activity", balance: finiteInt(data?.activityBalance) },
    { type: "spark", balance: finiteInt(data?.sparkTotalBalance) },
  ].filter((entry) => entry.balance !== null);
  return { balance, total, breakdown: sources };
}

// Observed local consumption from the settled-turn workflow records. This is
// real local data, independent of the online session.
async function readLocalConsumption(dbPath, { nowMs } = {}) {
  if (!dbPath || !fs.existsSync(dbPath)) return null;
  let rows;
  try {
    rows = await readSqliteJsonRowsAsync(
      dbPath,
      `SELECT root_turn_id, record_json, updated_at FROM turn_billing_workflows ORDER BY updated_at DESC LIMIT ${RECENT_WORKFLOW_LIMIT}`,
      { label: "AStudio", timeout: 10_000, maxBuffer: 8 * 1024 * 1024, readOnly: true, throwOnReadFailure: true },
    );
  } catch {
    return null;
  }
  if (!Array.isArray(rows) || !rows.length) return null;
  let consumed = 0;
  let turns = 0;
  let lastSettledMs = 0;
  for (const row of rows) {
    let record;
    try {
      record = JSON.parse(row.record_json);
    } catch {
      continue;
    }
    const result = record?.result;
    if (!result || record?.outcome !== "success") continue;
    const charged = Number(result.chargedPoints);
    if (!Number.isFinite(charged) || charged < 0) continue;
    consumed += charged;
    turns += 1;
    const settledMs = Date.parse(result.settledAt || row.updated_at || "");
    if (Number.isFinite(settledMs) && settledMs > lastSettledMs) lastSettledMs = settledMs;
  }
  if (!turns) return null;
  return {
    consumed,
    turns,
    lastSettledAt: lastSettledMs > 0 ? new Date(lastSettledMs).toISOString() : null,
  };
}

// Returns the shared usage-limits shape, or {configured:false} when AStudio is
// absent (no data root / no db and no session). A transport blip serves the
// last-good online balance as stale; an expired session is NOT a blip — it drops
// the balance and keeps only the observed local consumption, flagged for re-login.
async function fetchAStudioLimits({
  home,
  env = process.env,
  platform = process.platform,
  fetchImpl = fetch,
  registryRunner,
  dbPath,
  sessionPath,
  studioVersion,
  clientType,
  nowMs,
  timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  signal,
} = {}) {
  // A fixed clock is useful for deterministic callers/tests. Otherwise observe
  // time where data is actually read or captured, not when the poll began.
  const clock = () => Number.isFinite(nowMs) ? nowMs : Date.now();
  const startedAtMs = clock();
  const paths = await resolveAStudioPaths({ home, env, platform, registryRunner, signal });
  const effectiveDb = dbPath || paths?.dbPath || "";
  const effectiveSession = sessionPath || paths?.sessionPath || "";
  const dbPresent = effectiveDb && fs.existsSync(effectiveDb);
  const session = effectiveSession ? readSession(effectiveSession) : null;
  if (!dbPresent && !session) return { configured: false, error: null };

  const local = dbPresent ? await readLocalConsumption(effectiveDb, { nowMs: startedAtMs }) : null;

  const serveLastGood = (staleReason) => {
    const lastGood = readLastGood(home);
    if (lastGood && Array.isArray(lastGood.astudio_points_breakdown)) {
      const capturedMs = Date.parse(lastGood.captured_at || "");
      const observedAtMs = clock();
      const fresh = Number.isFinite(capturedMs) && capturedMs <= observedAtMs && observedAtMs - capturedMs <= LAST_GOOD_MAX_AGE_MS;
      return {
        configured: true,
        ...lastGood,
        ...(local ? localFields(local) : {}),
        astudio_balance_online: false,
        astudio_session_state: "unknown",
        stale: true,
        source: "local-database",
        stale_reason: staleReason,
        ...(fresh ? {} : { error: "AStudio request failed" }),
      };
    }
    return null;
  };

  let online = null;
  let sessionState = "absent";
  let staleReason;
  if (session) {
    sessionState = "ok";
    try {
      const result = await fetchOnlineBalance(fetchImpl, session, { studioVersion, clientType, timeoutMs });
      if (result.ok) {
        online = normalizeBalance(result.data);
      } else {
        sessionState = "expired";
      }
    } catch (error) {
      staleReason = classifyLimitRefreshFailure(error);
      const lastGood = serveLastGood(staleReason);
      if (lastGood) return lastGood;
      sessionState = "unknown";
    }
  }

  // No online balance and no last-good: an expired/absent session still shows the
  // observed local consumption when the db carries settled turns.
  if (!online) {
    if (!local) {
      // Nothing trustworthy to show (no balance, no consumption). Stay invisible
      // rather than render an empty card.
      if (sessionState === "expired") {
        return { configured: true, plan_name: null, astudio_balance_online: false, astudio_session_state: "expired", source: "local-database", stale: true };
      }
      return { configured: false, error: null };
    }
    return {
      configured: true,
      plan_name: null,
      ...localFields(local),
      astudio_balance_online: false,
      astudio_session_state: sessionState,
      source: "local-database",
      stale: sessionState !== "ok",
      ...(staleReason ? { stale_reason: staleReason } : {}),
    };
  }

  const capturedAt = new Date(clock()).toISOString();
  const result = {
    configured: true,
    plan_name: null,
    astudio_points_balance: online.balance,
    astudio_points_total: online.total,
    astudio_points_breakdown: online.breakdown,
    ...(local ? localFields(local) : {}),
    astudio_balance_online: true,
    astudio_session_state: "ok",
    source: "provider-api",
    stale: false,
    cached_at: capturedAt,
  };
  writeLastGood(home, {
    astudio_points_balance: result.astudio_points_balance,
    astudio_points_total: result.astudio_points_total,
    astudio_points_breakdown: result.astudio_points_breakdown,
    captured_at: capturedAt,
  });
  return result;
}

function localFields(local) {
  return {
    astudio_consumed_points: local.consumed,
    astudio_consumed_turns: local.turns,
    astudio_last_settled_at: local.lastSettledAt,
  };
}

module.exports = {
  fetchAStudioLimits,
  resolveAStudioPaths,
  parseRegistryDataRoot,
  normalizeBalance,
  buildCookie,
  buildHeaders,
  readSession,
  STUDIO_API_BASE,
  DEFAULT_STUDIO_VERSION,
  REGISTRY_KEY,
};