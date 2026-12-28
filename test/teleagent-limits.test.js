"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");

const {
  fetchTeleagentLimits,
  resolveTeleagentPaths,
  decryptTokenBlob,
  normalizePointsWindows,
  buildHeaders,
  KEY_RUNNER_TIMEOUT_MS,
} = require("../src/lib/teleagent-limits");

const KEY = crypto.randomBytes(32);

// Build a Chromium os_crypt "v10" blob: nonce(12) + ciphertext + tag(16).
function encryptToken(token, key = KEY) {
  const nonce = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, nonce);
  const ct = Buffer.concat([cipher.update(Buffer.from(token, "utf8")), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([Buffer.from("v10", "ascii"), nonce, ct, tag]).toString("base64");
}

function makeInstall({ token = "jwt.abc.def", loggedIn = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "teleagent-limits-"));
  const home = path.join(root, "user");
  const dataRoot = path.join(home, ".local", "share", "TeleAgent");
  fs.mkdirSync(dataRoot, { recursive: true });
  // Local State is only read by the real key runner; tests inject a mock key.
  fs.writeFileSync(path.join(dataRoot, "Local State"), JSON.stringify({ os_crypt: { encrypted_key: "DPAPIxxx" } }));
  fs.writeFileSync(path.join(dataRoot, "desktop-device-id.json"), JSON.stringify({ deviceId: "dev-123" }));
  const userDir = path.join(dataRoot, "users", "v1_public_1");
  if (loggedIn) {
    fs.mkdirSync(path.join(userDir, "app-auth"), { recursive: true });
    fs.writeFileSync(path.join(userDir, "app-auth", "token.json"), JSON.stringify({ version: 1, encryptedToken: encryptToken(token), encrypted: true, scheme: "safe_storage" }));
  } else {
    fs.mkdirSync(userDir, { recursive: true });
  }
  return { root, home, dataRoot };
}

const POINTS_BODY = {
  code: 200,
  data: {
    pointsBalance: 5396.66,
    userRole: "INDIVIDUAL",
    groups: [{
      type: "campaign", typeName: "积分福利社",
      active: [{ name: "积分福利社", isAggregated: true, totalQuota: 6400, usedQuota: 1003.34, balance: 5396.66, usedRate: 15.68, effectiveEnd: "2026-12-31 23:59:59", subItems: [{ name: "月度积分赠礼", totalQuota: 3000 }] }],
      invalid: [],
    }],
  },
};

function mockFetch(body = POINTS_BODY, { ok = true, status = 200 } = {}) {
  return async () => ({ ok, status, json: async () => body });
}
const mockKeyRunner = async () => ({ status: 0, stdout: "teleagent-key-b64:" + KEY.toString("base64") });

test("decryptTokenBlob round-trips a v10 AES-256-GCM blob", () => {
  const blob = encryptToken("header.payload.signature");
  assert.equal(decryptTokenBlob(blob, KEY), "header.payload.signature");
});

test("decryptTokenBlob rejects a wrong key, bad prefix, or short blob", () => {
  const blob = encryptToken("tok");
  assert.equal(decryptTokenBlob(blob, crypto.randomBytes(32)), null);
  assert.equal(decryptTokenBlob(Buffer.concat([Buffer.from("v11"), crypto.randomBytes(40)]).toString("base64"), KEY), null);
  assert.equal(decryptTokenBlob(Buffer.from("v10").toString("base64"), KEY), null);
  assert.equal(decryptTokenBlob(null, KEY), null);
});

test("buildHeaders uses X-Token, never Authorization Bearer", () => {
  const h = buildHeaders("the-jwt", { deviceId: "dev-123", nowMs: 1_800_000_000_000 });
  assert.equal(h["X-Token"], "the-jwt");
  assert.equal(h["X-SuperAgent-Device-Id"], "dev-123");
  assert.equal(h["X-Timestamp"], "1800000000");
  assert.ok(h["X-Nonce"]);
  assert.equal(h.Authorization, undefined);
});

test("normalizePointsWindows prefers aggregate pools and computes an honest percent", () => {
  const windows = normalizePointsWindows(POINTS_BODY.data);
  assert.equal(windows.length, 1);
  assert.equal(windows[0].label, "积分福利社");
  assert.equal(windows[0].used_percent, 15.68);
  assert.equal(windows[0].limit_credits, 6400);
  assert.equal(windows[0].remaining_credits, 5396.66);
  assert.equal(windows[0].unit, "points");
  assert.ok(windows[0].reset_at);
});

test("normalizePointsWindows falls back to used/total when usedRate is absent and skips empty pools", () => {
  const windows = normalizePointsWindows({ groups: [{ active: [
    { name: "A", totalQuota: 200, usedQuota: 50, balance: 150 },
    { name: "empty", totalQuota: 0, usedQuota: 0, balance: 0 },
  ] }] });
  assert.equal(windows.length, 1);
  assert.equal(windows[0].used_percent, 25);
});

test("resolveTeleagentPaths enumerates per-account token files", (t) => {
  const { root, home, dataRoot } = makeInstall();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const paths = resolveTeleagentPaths({ home, env: {} });
  assert.equal(paths.root, dataRoot);
  assert.equal(paths.tokenPaths.length, 1);
  assert.ok(paths.tokenPaths[0].endsWith(path.join("app-auth", "token.json")));
});

test("fetchTeleagentLimits is invisible on a non-win32 host without an injected key runner", async () => {
  const out = await fetchTeleagentLimits({ home: os.homedir(), platform: "linux" });
  assert.equal(out.configured, false);
});

test("fetchTeleagentLimits is invisible when no account is logged in", async (t) => {
  const { root, home } = makeInstall({ loggedIn: false });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const out = await fetchTeleagentLimits({ home, env: {}, platform: "win32", keyRunner: mockKeyRunner, fetchImpl: mockFetch() });
  assert.equal(out.configured, false);
});

test("fetchTeleagentLimits returns a live points card with provider-api provenance", async (t) => {
  const { root, home } = makeInstall();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const out = await fetchTeleagentLimits({ home, env: {}, platform: "win32", keyRunner: mockKeyRunner, fetchImpl: mockFetch(), nowMs: Date.now() });
  assert.equal(out.configured, true);
  assert.equal(out.source, "provider-api");
  assert.equal(out.stale, false);
  assert.equal(out.teleagent_points_balance, 5396.66);
  assert.equal(out.teleagent_points_windows.length, 1);
  assert.ok(out.cached_at);
});

test("fetchTeleagentLimits serves the last-good snapshot as stale on a network blip", async (t) => {
  const { root, home } = makeInstall();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const good = await fetchTeleagentLimits({ home, env: {}, platform: "win32", keyRunner: mockKeyRunner, fetchImpl: mockFetch() });
  assert.equal(good.stale, false);
  const failing = await fetchTeleagentLimits({ home, env: {}, platform: "win32", keyRunner: mockKeyRunner, fetchImpl: mockFetch({}, { ok: false, status: 500 }) });
  assert.equal(failing.configured, true);
  assert.equal(failing.stale, true);
  assert.equal(failing.teleagent_points_balance, 5396.66);
  assert.equal(failing.stale_reason, "request_failed");
});

test("fetchTeleagentLimits surfaces an error when the key cannot be unprotected and no cache exists", async (t) => {
  const { root, home } = makeInstall();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const out = await fetchTeleagentLimits({ home, env: {}, platform: "win32", keyRunner: async () => ({ status: 1, stdout: "" }), fetchImpl: mockFetch() });
  assert.equal(out.configured, true);
  assert.ok(out.error);
});

test("TeleAgent key-runner budget leaves room for the network read inside the provider timeout", () => {
  // Regression (2026-12-06): the DPAPI key step was budgeted 4s, but it measurably
  // takes 2280-3158ms on the owner's machine (7 runs, median ~2.4s). Under app load
  // it timed out, readOsCryptKey returned null, and the card silently served a
  // disk-cache snapshot instead of live points. local-api.js gives this whole
  // provider 6500ms, and the points read after the key step costs ~316ms, so the
  // key budget must stay high enough to survive the measured worst case yet leave
  // >=1s for the network leg.
  const PROVIDER_TIMEOUT_MS = 6500; // src/lib/local-api.js -> providerTimeoutMs
  assert.ok(
    KEY_RUNNER_TIMEOUT_MS >= 4500,
    `key budget ${KEY_RUNNER_TIMEOUT_MS}ms is too tight for a measured 2.3-3.2s DPAPI step`
  );
  assert.ok(
    PROVIDER_TIMEOUT_MS - KEY_RUNNER_TIMEOUT_MS >= 1000,
    `key budget ${KEY_RUNNER_TIMEOUT_MS}ms leaves under 1s of the ${PROVIDER_TIMEOUT_MS}ms provider budget for the network read`
  );
});
test("TeleAgent points read refuses redirects so the X-Token JWT cannot follow one", async (t) => {
  const { root, home } = makeInstall();
  t.after(() => require("node:fs").rmSync(root, { recursive: true, force: true }));
  let seenInit = null;
  const recordingFetch = async (_url, init) => {
    seenInit = init;
    return { ok: true, status: 200, json: async () => POINTS_BODY };
  };
  await fetchTeleagentLimits({ home, env: {}, platform: "win32", keyRunner: mockKeyRunner, fetchImpl: recordingFetch });
  assert.equal(seenInit.redirect, "error");
});

test("TeleAgent redirect rejection degrades to last-good instead of throwing", async (t) => {
  const { root, home } = makeInstall();
  t.after(() => require("node:fs").rmSync(root, { recursive: true, force: true }));
  const good = await fetchTeleagentLimits({ home, env: {}, platform: "win32", keyRunner: mockKeyRunner, fetchImpl: mockFetch() });
  assert.equal(good.stale, false);
  const redirecting = async () => { throw new TypeError("unexpected redirect"); };
  const out = await fetchTeleagentLimits({ home, env: {}, platform: "win32", keyRunner: mockKeyRunner, fetchImpl: redirecting });
  assert.equal(out.configured, true);
  assert.equal(out.stale, true);
  assert.equal(out.teleagent_points_balance, 5396.66);
});

test("readOsCryptKey caches default-runner key by mtime/size and invalidates when Local State changes", async (t) => {
  if (process.platform !== "win32") return;
  const cp = require("node:child_process");
  const { EventEmitter } = require("node:events");
  const { readOsCryptKey, clearOsCryptKeyCache } = require("../src/lib/teleagent-limits");
  const { resetCommandRunnerState } = require("../src/lib/command-runner");
  const { root, dataRoot } = makeInstall();
  const localState = path.join(dataRoot, "Local State");
  clearOsCryptKeyCache();
  resetCommandRunnerState();

  let spawns = 0;
  const origSpawn = cp.spawn;
  cp.spawn = () => {
    spawns += 1;
    const child = new EventEmitter();
    child.pid = 7000 + spawns;
    child.stdout = Object.assign(new EventEmitter(), { setEncoding() {}, destroy() {} });
    child.stderr = Object.assign(new EventEmitter(), { setEncoding() {}, destroy() {} });
    child.kill = () => true;
    queueMicrotask(() => {
      child.stdout.emit("data", "teleagent-key-b64:" + KEY.toString("base64"));
      child.emit("close", 0);
    });
    return child;
  };
  t.after(() => {
    cp.spawn = origSpawn;
    clearOsCryptKeyCache();
    resetCommandRunnerState();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const k1 = await readOsCryptKey(localState);
  const k2 = await readOsCryptKey(localState);
  assert.ok(Buffer.isBuffer(k1) && k1.equals(KEY));
  assert.ok(Buffer.isBuffer(k2) && k2.equals(KEY));
  assert.equal(spawns, 1, "second read with unchanged Local State must hit cache");

  const nextTime = new Date(Date.now() + 5000);
  fs.writeFileSync(localState, JSON.stringify({ os_crypt: { encrypted_key: "DPAPIyyy" } }));
  fs.utimesSync(localState, nextTime, nextTime);
  const k3 = await readOsCryptKey(localState);
  assert.ok(Buffer.isBuffer(k3) && k3.equals(KEY));
  assert.equal(spawns, 2, "changed Local State mtime/size must invalidate cache");
});

test("TeleAgent fallback preserves safe refresh cause and original capture time", async (t) => {
  const { root, home } = makeInstall();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const captured = Date.parse("2026-12-28T10:00:00Z");
  const nowMs = captured + 2 * 3600_000;
  const fixture = { home, env: {}, platform: "win32", keyRunner: mockKeyRunner };
  await fetchTeleagentLimits({ ...fixture, fetchImpl: mockFetch(), nowMs: captured });
  const failure = await fetchTeleagentLimits({
    ...fixture, nowMs,
    fetchImpl: async () => { throw new DOMException("SENSITIVE-FIXTURE", "TimeoutError"); },
  });
  assert.equal(failure.stale_reason, "request_timeout");
  assert.equal(failure.captured_at, new Date(captured).toISOString());
  assert.equal(failure.teleagent_points_balance, 5396.66);
  assert.equal(failure.error, undefined);
  assert.ok(!JSON.stringify(failure).includes("SENSITIVE-FIXTURE"));
  const { attachUsageLimitsProvenance } = require("../src/lib/usage-limits");
  attachUsageLimitsProvenance({ fetched_at: new Date(nowMs).toISOString(), teleagent: failure }, nowMs);
  assert.equal(failure.provenance.age_seconds, 7200);
  assert.equal(failure.provenance.source, "disk-cache");
  const recovered = await fetchTeleagentLimits({ ...fixture, nowMs, fetchImpl: mockFetch() });
  assert.equal(recovered.stale, false);
  assert.equal(recovered.stale_reason, undefined);
});

test("TeleAgent fallback distinguishes unusable local sign-in and invalid response without exposing errors", async (t) => {
  const { root, home } = makeInstall();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const captured = Date.parse("2026-12-28T10:00:00Z");
  const fixture = { home, env: {}, platform: "win32", keyRunner: mockKeyRunner, nowMs: captured };
  await fetchTeleagentLimits({ ...fixture, fetchImpl: mockFetch() });
  const unreadable = await fetchTeleagentLimits({ ...fixture, keyRunner: async () => ({ status: 1, stdout: "" }), fetchImpl: async () => assert.fail("must not fetch") });
  assert.equal(unreadable.stale_reason, "local_auth_unavailable");
  assert.equal(unreadable.error, undefined);
  const badJson = async () => ({
    ok: true,
    json: async () => { throw new SyntaxError("SENSITIVE-FIXTURE"); },
  });
  const malformed = await fetchTeleagentLimits({ ...fixture, fetchImpl: badJson });
  assert.equal(malformed.stale_reason, "invalid_response");
  assert.equal(malformed.error, undefined);
  const tooOld = await fetchTeleagentLimits({ ...fixture, nowMs: captured + 25 * 3600_000, fetchImpl: badJson });
  assert.equal(tooOld.stale_reason, "invalid_response");
  assert.ok(tooOld.error);
  assert.ok(!JSON.stringify(tooOld).includes("SENSITIVE-FIXTURE"));
});

test("TeleAgent preserves hard 401/403 authorization evidence only without a useful cache", async (t) => {
  for (const status of [401, 403]) {
    const { root, home } = makeInstall();
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const captured = Date.parse("2026-12-28T10:00:00Z");
    const fixture = { home, env: {}, platform: "win32", keyRunner: mockKeyRunner };
    const rejected = async () => ({ ok: false, status, json: async () => assert.fail("do not inspect the rejected response") });
    const noCache = await fetchTeleagentLimits({ ...fixture, nowMs: captured, fetchImpl: rejected });
    assert.equal(noCache.error, "TeleAgent HTTP " + status);
    await fetchTeleagentLimits({ ...fixture, nowMs: captured, fetchImpl: mockFetch() });
    const recent = await fetchTeleagentLimits({ ...fixture, nowMs: captured + 1000, fetchImpl: rejected });
    assert.equal(recent.error, undefined);
    assert.equal(recent.stale, true);
    assert.equal(recent.teleagent_points_balance, 5396.66);
    const old = await fetchTeleagentLimits({ ...fixture, nowMs: captured + 25 * 3600_000, fetchImpl: rejected });
    assert.equal(old.error, "TeleAgent HTTP " + status);
    assert.equal(old.stale_reason, "request_failed");
    const transient = await fetchTeleagentLimits({
      ...fixture, nowMs: captured + 25 * 3600_000,
      fetchImpl: async () => { throw new Error("TeleAgent HTTP 403"); },
    });
    assert.equal(transient.error, "TeleAgent request failed");
  }
});

test("TeleAgent does not treat a future capture time as a useful cache", async (t) => {
  const { root, home } = makeInstall();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const fixture = { home, env: {}, platform: "win32", keyRunner: mockKeyRunner };
  const nowMs = Date.parse("2026-12-28T10:00:00Z");
  await fetchTeleagentLimits({ ...fixture, nowMs: nowMs + 3600_000, fetchImpl: mockFetch() });
  const failure = await fetchTeleagentLimits({ ...fixture, nowMs, fetchImpl: mockFetch({}, { ok: false, status: 503 }) });
  assert.ok(failure.error, "future cache age must not qualify as fresh");
});

test("teleagent-limits observes a concurrently refreshed cache at fallback time", async (t) => {
  const { root, home } = makeInstall();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const started = Date.parse("2026-12-28T10:00:00Z");
  let clock = started;
  t.mock.method(Date, "now", () => clock);
  const fixture = { home, env: {}, platform: "win32", keyRunner: mockKeyRunner };
  let newer;
  const failed = await fetchTeleagentLimits({
    ...fixture,
    fetchImpl: async () => {
      clock = started + 1000;
      newer = await fetchTeleagentLimits({
        ...fixture,
        fetchImpl: async () => {
          clock = started + 2000;
          return mockFetch()();
        },
      });
      clock = started + 3000;
      throw new Error("synthetic network failure");
    },
  });
  assert.equal(failed.error, undefined);
  assert.equal(failed.stale_reason, "request_failed");
  assert.equal(failed.stale, true);
  assert.equal(failed.teleagent_points_balance, 5396.66);
  assert.equal(newer.cached_at, new Date(started + 2000).toISOString());
  assert.equal(failed.captured_at, newer.cached_at);
  const fixed = await fetchTeleagentLimits({ ...fixture, nowMs: started, fetchImpl: mockFetch() });
  assert.equal(fixed.cached_at, new Date(started).toISOString());
  const replay = await fetchTeleagentLimits({ ...fixture, nowMs: started, fetchImpl: mockFetch({}, { ok: false, status: 503 }) });
  assert.equal(replay.error, undefined);
  assert.equal(replay.captured_at, fixed.cached_at);

  // Cache age can also cross the upper bound while a refresh is in flight.
  clock = started + 24 * 3600_000 - 500;
  const aged = await fetchTeleagentLimits({
    ...fixture,
    fetchImpl: async () => {
      clock = started + 24 * 3600_000 + 500;
      throw new Error("synthetic network failure");
    },
  });
  assert.ok(aged.error, "cache must not remain usable beyond its age budget");
  assert.equal(aged.captured_at, fixed.cached_at);
});
