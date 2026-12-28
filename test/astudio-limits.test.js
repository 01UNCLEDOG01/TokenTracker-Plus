"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  fetchAStudioLimits,
  resolveAStudioPaths,
  parseRegistryDataRoot,
  normalizeBalance,
  buildCookie,
  buildHeaders,
  readSession,
} = require("../src/lib/astudio-limits");

const { DatabaseSync } = require("node:sqlite");

const BALANCE_DATA = {
  totalAmount: 1200,
  totalBalance: 780,
  memberTotal: 500,
  memberBalance: 300,
  buyTotal: 400,
  buyBalance: 280,
  activityTotal: 300,
  activityBalance: 200,
  sparkTotalAmount: 100,
  sparkTotalBalance: 0,
};

function makeInstall({ loggedIn = true, withDb = true, sessionOverride } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "astudio-limits-"));
  const home = path.join(root, "user");
  fs.mkdirSync(home, { recursive: true });
  const baseDir = path.join(root, "AStudio Data");
  const userdata = path.join(baseDir, "userdata");
  fs.mkdirSync(userdata, { recursive: true });
  const dbPath = path.join(userdata, "state.sqlite");
  const sessionPath = path.join(userdata, "astron-session.json");
  if (withDb) {
    const db = new DatabaseSync(dbPath);
    db.exec("CREATE TABLE turn_billing_workflows (root_turn_id TEXT, record_json TEXT, needs_projection INTEGER, created_at TEXT, updated_at TEXT)");
    const insert = db.prepare("INSERT INTO turn_billing_workflows VALUES (?, ?, 0, ?, ?)");
    const rows = [
      { id: "t1", charged: 10, settled: "2026-12-05T17:46:29.461Z", updated: "2026-12-05T17:46:29.520Z" },
      { id: "t2", charged: 2, settled: "2026-12-05T17:45:36.341Z", updated: "2026-12-05T17:45:36.373Z" },
      { id: "t3", charged: 106, settled: "2026-12-05T17:35:08.255Z", updated: "2026-12-05T17:35:29.137Z" },
    ];
    for (const r of rows) {
      insert.run(r.id, JSON.stringify({ outcome: "success", result: { chargedPoints: r.charged, deductions: [{ assetCode: "GENERAL_POINTS", amount: r.charged }], settledAt: r.settled } }), r.updated, r.updated);
    }
    db.close();
  }
  if (loggedIn) {
    const session = sessionOverride || {
      accountId: "12345678901", uid: "12345678901", token: "tok-36", ssoSessionId: "sso-36",
      loginMethod: "wechat", modelBearerToken: "a.b.c", loggedInAt: "2026-11-06T21:39:00Z", banned: false,
    };
    fs.writeFileSync(sessionPath, JSON.stringify(session));
  }
  return { root, home, baseDir, userdata, dbPath, sessionPath };
}

function mockFetch(body, { ok = true, status = 200 } = {}) {
  return async () => ({ ok, status, json: async () => body });
}
const okBalance = () => mockFetch({ flag: true, code: 0, data: BALANCE_DATA });
const expiredBalance = () => mockFetch({ flag: false, code: 80000, desc: "登录异常，请重新登录" });
const registryRunner = (root) => async () => ({ status: 0, stdout: `\r\nHKEY_CURRENT_USER\\Software\\AStudioStorage\r\n    ProductionDataRoot    REG_SZ    ${root}\r\n    ProductionLegacyData    REG_DWORD    0x0\r\n` });

test("parseRegistryDataRoot reads the production data root", () => {
  const out = "\r\n    ProductionSchemaVersion    REG_DWORD    0x1\r\n    ProductionDataRoot    REG_SZ    D:\\AStudio Data\r\n";
  assert.equal(parseRegistryDataRoot(out), "D:\\AStudio Data");
  assert.equal(parseRegistryDataRoot("no values here"), null);
});

test("buildCookie and buildHeaders mirror the app's account request (no Bearer)", () => {
  const session = { accountId: "acc", token: "tok", ssoSessionId: "sso", uid: "u" };
  assert.equal(buildCookie(session), "ssoSessionId=sso; sso_sessionid=sso; account_id=acc; token=tok");
  const h = buildHeaders(session, {});
  assert.equal(h.clientType, "21");
  assert.ok(h.studioVersion);
  assert.equal(h.Authorization, undefined);
});

test("normalizeBalance keeps finite per-source balances", () => {
  const out = normalizeBalance(BALANCE_DATA);
  assert.equal(out.balance, 780);
  assert.equal(out.total, 1200);
  assert.deepEqual(out.breakdown.map((b) => b.type), ["member", "buy", "activity", "spark"]);
  assert.equal(out.breakdown.find((b) => b.type === "member").balance, 300);
});

test("readSession rejects a retired login method", (t) => {
  const { root, sessionPath } = makeInstall({ sessionOverride: { accountId: "a", token: "t", loginMethod: "qr" } });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  assert.equal(readSession(sessionPath), null);
});

test("resolveAStudioPaths honors the ASTUDIO_HOME override", async (t) => {
  const { root, baseDir, dbPath } = makeInstall();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const paths = await resolveAStudioPaths({ env: { ASTUDIO_HOME: baseDir }, platform: "linux" });
  assert.equal(paths.baseDir, baseDir);
  assert.equal(paths.dbPath, dbPath);
});

test("resolveAStudioPaths discovers the data root from the Windows registry", async (t) => {
  const { root, baseDir } = makeInstall();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const paths = await resolveAStudioPaths({ env: {}, platform: "win32", registryRunner: registryRunner(baseDir) });
  assert.equal(paths.baseDir, baseDir);
});

test("fetchAStudioLimits is invisible when no data root resolves", async () => {
  const out = await fetchAStudioLimits({ env: {}, platform: "linux" });
  assert.equal(out.configured, false);
});

test("fetchAStudioLimits returns a live balance card with observed local consumption", async (t) => {
  const { root, home, baseDir } = makeInstall();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const out = await fetchAStudioLimits({ home, env: { ASTUDIO_HOME: baseDir }, platform: "win32", fetchImpl: okBalance(), nowMs: Date.now() });
  assert.equal(out.configured, true);
  assert.equal(out.source, "provider-api");
  assert.equal(out.stale, false);
  assert.equal(out.astudio_points_balance, 780);
  assert.equal(out.astudio_balance_online, true);
  assert.equal(out.astudio_session_state, "ok");
  assert.equal(out.astudio_consumed_points, 118);
  assert.equal(out.astudio_consumed_turns, 3);
  assert.ok(out.cached_at);
});

test("fetchAStudioLimits drops the balance on an expired session but keeps observed consumption", async (t) => {
  const { root, home, baseDir } = makeInstall();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const out = await fetchAStudioLimits({ home, env: { ASTUDIO_HOME: baseDir }, platform: "win32", fetchImpl: expiredBalance(), nowMs: Date.now() });
  assert.equal(out.configured, true);
  assert.equal(out.astudio_balance_online, false);
  assert.equal(out.astudio_session_state, "expired");
  assert.equal(out.astudio_points_balance, undefined);
  assert.equal(out.astudio_consumed_points, 118);
  assert.equal(out.source, "local-database");
  assert.equal(out.stale, true);
});

test("fetchAStudioLimits serves the last-good balance as stale on a transport blip", async (t) => {
  const { root, home, baseDir } = makeInstall();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const good = await fetchAStudioLimits({ home, env: { ASTUDIO_HOME: baseDir }, platform: "win32", fetchImpl: okBalance() });
  assert.equal(good.stale, false);
  const blip = await fetchAStudioLimits({ home, env: { ASTUDIO_HOME: baseDir }, platform: "win32", fetchImpl: mockFetch({}, { ok: false, status: 500 }) });
  assert.equal(blip.configured, true);
  assert.equal(blip.stale, true);
  assert.equal(blip.astudio_points_balance, 780);
  assert.equal(blip.astudio_consumed_points, 118);
});

test("fetchAStudioLimits stays invisible when only an expired session and no local billing exist", async (t) => {
  const { root, home, baseDir } = makeInstall({ withDb: false });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const out = await fetchAStudioLimits({ home, env: { ASTUDIO_HOME: baseDir }, platform: "win32", fetchImpl: expiredBalance() });
  assert.equal(out.configured, true);
  assert.equal(out.astudio_session_state, "expired");
  assert.equal(out.astudio_consumed_points, undefined);
});
test("AStudio balance read refuses redirects so the SSO cookie cannot follow one", async (t) => {
  const { root, home, baseDir } = makeInstall();
  t.after(() => require("node:fs").rmSync(root, { recursive: true, force: true }));
  let seenInit = null;
  const recordingFetch = async (_url, init) => {
    seenInit = init;
    return { ok: true, status: 200, json: async () => ({ flag: true, code: 0, data: BALANCE_DATA }) };
  };
  await fetchAStudioLimits({ home, env: { ASTUDIO_HOME: baseDir }, platform: "win32", fetchImpl: recordingFetch });
  assert.equal(seenInit.redirect, "error");
});

test("AStudio fallback keeps balance, local usage, safe reason and capture time", async (t) => {
  const { root, home, baseDir } = makeInstall();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const captured = Date.parse("2026-12-28T10:00:00Z");
  const nowMs = captured + 2 * 3600_000;
  const fixture = { home, env: { ASTUDIO_HOME: baseDir }, platform: "win32" };
  await fetchAStudioLimits({ ...fixture, nowMs: captured, fetchImpl: okBalance() });
  const failure = await fetchAStudioLimits({
    ...fixture, nowMs, fetchImpl: mockFetch({ desc: "SENSITIVE-FIXTURE" }, { ok: false, status: 503 }),
  });
  assert.equal(failure.stale_reason, "request_failed");
  assert.equal(failure.captured_at, new Date(captured).toISOString());
  assert.equal(failure.astudio_points_balance, 780);
  assert.equal(failure.astudio_consumed_points, 118);
  assert.equal(failure.error, undefined);
  assert.ok(!JSON.stringify(failure).includes("SENSITIVE-FIXTURE"));
  const { attachUsageLimitsProvenance } = require("../src/lib/usage-limits");
  attachUsageLimitsProvenance({ fetched_at: new Date(nowMs).toISOString(), astudio: failure }, nowMs);
  assert.equal(failure.provenance.age_seconds, 7200);
  assert.equal(failure.astudio_session_state, "unknown");
  const expired = await fetchAStudioLimits({ ...fixture, nowMs, fetchImpl: expiredBalance() });
  assert.equal(expired.astudio_points_balance, undefined);
  assert.equal(expired.astudio_consumed_points, 118);
  assert.equal(expired.astudio_session_state, "expired");
  assert.equal(expired.stale_reason, undefined);
});

test("AStudio refresh error stays non-sensitive even after cache exceeds its useful age", async (t) => {
  const { root, home, baseDir } = makeInstall();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const captured = Date.parse("2026-12-28T10:00:00Z");
  const fixture = { home, env: { ASTUDIO_HOME: baseDir }, platform: "win32" };
  await fetchAStudioLimits({ ...fixture, nowMs: captured, fetchImpl: okBalance() });
  const fetchImpl = async () => ({
    ok: true,
    json: async () => { throw new SyntaxError("SENSITIVE-FIXTURE"); },
  });
  const malformed = await fetchAStudioLimits({ ...fixture, nowMs: captured + 1000, fetchImpl });
  assert.equal(malformed.stale_reason, "invalid_response");
  assert.equal(malformed.error, undefined);
  const tooOld = await fetchAStudioLimits({ ...fixture, nowMs: captured + 25 * 3600_000, fetchImpl });
  assert.equal(tooOld.stale_reason, "invalid_response");
  assert.ok(tooOld.error);
  assert.ok(!JSON.stringify(tooOld).includes("SENSITIVE-FIXTURE"));
});

test("AStudio HTTP 401/403 revokes the online balance even if the body is not JSON", async (t) => {
  const { root, home, baseDir } = makeInstall();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const fixture = { home, env: { ASTUDIO_HOME: baseDir }, platform: "win32" };
  await fetchAStudioLimits({ ...fixture, fetchImpl: okBalance() });
  for (const status of [401, 403]) {
    const expired = await fetchAStudioLimits({
      ...fixture,
      fetchImpl: async () => ({ ok: false, status, json: async () => { throw new SyntaxError("SENSITIVE-FIXTURE"); } }),
    });
    assert.equal(expired.astudio_points_balance, undefined);
    assert.equal(expired.astudio_session_state, "expired");
    assert.equal(expired.astudio_consumed_points, 118);
    assert.equal(expired.stale_reason, undefined);
  }
});
test("AStudio does not treat a future capture time as a useful cache", async (t) => {
  const { root, home, baseDir } = makeInstall();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const fixture = { home, env: { ASTUDIO_HOME: baseDir }, platform: "win32" };
  const nowMs = Date.parse("2026-12-28T10:00:00Z");
  await fetchAStudioLimits({ ...fixture, nowMs: nowMs + 3600_000, fetchImpl: okBalance() });
  const failure = await fetchAStudioLimits({ ...fixture, nowMs, fetchImpl: mockFetch({}, { ok: false, status: 503 }) });
  assert.ok(failure.error, "future cache age must not qualify as fresh");
});

test("astudio-limits observes a concurrently refreshed cache at fallback time", async (t) => {
  const { root, home, baseDir } = makeInstall();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const started = Date.parse("2026-12-28T10:00:00Z");
  let clock = started;
  t.mock.method(Date, "now", () => clock);
  const fixture = { home, env: { ASTUDIO_HOME: baseDir }, platform: "win32" };
  let newer;
  const failed = await fetchAStudioLimits({
    ...fixture,
    fetchImpl: async () => {
      clock = started + 1000;
      newer = await fetchAStudioLimits({
        ...fixture,
        fetchImpl: async () => {
          clock = started + 2000;
          return okBalance()();
        },
      });
      clock = started + 3000;
      throw new Error("synthetic network failure");
    },
  });
  assert.equal(failed.error, undefined);
  assert.equal(failed.stale_reason, "request_failed");
  assert.equal(failed.stale, true);
  assert.equal(failed.astudio_points_balance, 780);
  assert.equal(failed.astudio_consumed_points, 118);
  assert.equal(newer.cached_at, new Date(started + 2000).toISOString());
  assert.equal(failed.captured_at, newer.cached_at);
  const fixed = await fetchAStudioLimits({ ...fixture, nowMs: started, fetchImpl: okBalance() });
  assert.equal(fixed.cached_at, new Date(started).toISOString());
  const replay = await fetchAStudioLimits({ ...fixture, nowMs: started, fetchImpl: mockFetch({}, { ok: false, status: 503 }) });
  assert.equal(replay.error, undefined);
  assert.equal(replay.captured_at, fixed.cached_at);

  // Cache age can also cross the upper bound while a refresh is in flight.
  clock = started + 24 * 3600_000 - 500;
  const aged = await fetchAStudioLimits({
    ...fixture,
    fetchImpl: async () => {
      clock = started + 24 * 3600_000 + 500;
      throw new Error("synthetic network failure");
    },
  });
  assert.ok(aged.error, "cache must not remain usable beyond its age budget");
  assert.equal(aged.captured_at, fixed.cached_at);
});
