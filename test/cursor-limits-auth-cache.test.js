"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { describe, it } = require("node:test");
const { fetchCursorLimits, writeCursorLimitsCache } = require("../src/lib/usage-limits");
const { CURSOR_SAFE_STORAGE_PREFIX } = require("../src/lib/cursor-safe-storage");
const { resolveCursorPaths } = require("../src/lib/cursor-config");

function makeJwt(userId = "user_CACHE") {
  const header = Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify({ sub: `auth0|${userId}` })).toString("base64url");
  return `${header}.${payload}.sig`;
}

function sandbox() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "tt-cursor-auth-cache-"));
  const { appDir, stateDbPath } = resolveCursorPaths({ home, env: {} });
  fs.mkdirSync(path.dirname(stateDbPath), { recursive: true });
  fs.writeFileSync(stateDbPath, "", "utf8");
  return { home, appDir };
}

function sqliteDeps(values) {
  return {
    execFileSync: (_cmd, args) => {
      const sql = String(args?.[2] || "");
      for (const [needle, value] of Object.entries(values)) {
        if (sql.includes(needle)) return JSON.stringify([{ value }]);
      }
      return "[]";
    },
    requireFn: () => {
      throw new Error("sqlite3 CLI used");
    },
    env: {},
  };
}

const LIVE = {
  configured: true,
  error: null,
  membership_type: "pro",
  primary_window: { used_percent: 12, reset_at: "2099-01-01T00:00:00.000Z" },
  secondary_window: { used_percent: 3, reset_at: "2099-01-01T00:00:00.000Z" },
  tertiary_window: { used_percent: 1, reset_at: "2099-01-01T00:00:00.000Z" },
};

describe("fetchCursorLimits auth and cache", () => {
  it("serves same-account stale cache when the encrypted credential cannot be read", async () => {
    const { home } = sandbox();
    try {
      writeCursorLimitsCache(LIVE, { home, identity: "user_CACHE" });
      const result = await fetchCursorLimits({
        home,
        deps: sqliteDeps({
          "cursorAuth/accessToken": `${CURSOR_SAFE_STORAGE_PREFIX}c3ludGhldGlj`,
          "adminSettings.cachedAuthId": "auth0|user_CACHE",
        }),
        fetchImpl: async () => {
          throw new Error("live fetch must not run without a readable credential");
        },
      });
      assert.equal(result.configured, true);
      assert.equal(result.stale, true);
      assert.equal(result.primary_window.used_percent, 12);
      assert.equal(result.credential_unavailable, true);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("does not reuse another account cache when credential read fails", async () => {
    const { home } = sandbox();
    try {
      writeCursorLimitsCache(LIVE, { home, identity: "user_OTHER" });
      const result = await fetchCursorLimits({
        home,
        deps: sqliteDeps({
          "cursorAuth/accessToken": `${CURSOR_SAFE_STORAGE_PREFIX}c3ludGhldGlj`,
          "adminSettings.cachedAuthId": "auth0|user_CACHE",
        }),
      });
      assert.equal(result.configured, true);
      assert.equal(result.credential_unavailable, true);
      assert.equal(result.primary_window, undefined);
      assert.match(String(result.error || ""), /credential could not be read/);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("treats a missing login as not connected rather than a credential error", async () => {
    const { home } = sandbox();
    try {
      const result = await fetchCursorLimits({
        home,
        deps: sqliteDeps({}),
      });
      assert.deepEqual(result, { configured: false });
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("keeps plaintext JWT extraction working for older clients", async () => {
    const { home } = sandbox();
    const jwt = makeJwt("user_PLAIN");
    try {
      const result = await fetchCursorLimits({
        home,
        deps: sqliteDeps({
          "cursorAuth/accessToken": jwt,
        }),
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          headers: { get: () => null },
          json: async () => ({
            membershipType: "pro",
            billingCycleStart: "2098-12-01T00:00:00.000Z",
            billingCycleEnd: "2099-01-01T00:00:00.000Z",
            individualUsage: {
              plan: { totalPercentUsed: 10, autoPercentUsed: 8, apiPercentUsed: 2 },
            },
          }),
        }),
      });
      assert.equal(result.configured, true);
      assert.equal(result.error, null);
      assert.equal(result.stale, false);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("Cursor usage belongs to the account that initiated the request", () => {
  it("rejects success and failure from A after switching to B or signing out", async () => {
    for (const next of ["user_B", null]) {
      for (const fail of [false, true]) {
        const { home } = sandbox();
        try {
          const values = { "cursorAuth/accessToken": makeJwt("user_A") };
          writeCursorLimitsCache(LIVE, { home, identity: "user_A" });
          const result = await fetchCursorLimits({
            home, deps: sqliteDeps(values),
            fetchImpl: async (url) => {
              if (!String(url).includes("/api/usage-summary")) throw new Error("synthetic Sand unavailable");
              values["cursorAuth/accessToken"] = next ? makeJwt(next) : "";
              if (fail) throw new Error("synthetic network failure");
              return {
                ok: true, status: 200, headers: { get: () => null },
                json: async () => ({ membershipType: "pro", billingCycleStart: "2098-12-01T00:00:00.000Z",
                  billingCycleEnd: "2099-01-01T00:00:00.000Z", individualUsage: {
                    plan: { totalPercentUsed: 42, autoPercentUsed: 30, apiPercentUsed: 12 },
                  } }),
              };
            },
          });
          assert.equal(result.configured, true);
          assert.match(result.error, /account changed or could not be confirmed/i);
          assert.equal(result.primary_window, undefined);
          assert.equal(result.quaternary_window, undefined);
        } finally { fs.rmSync(home, { recursive: true, force: true }); }
      }
    }
  });
  it("preserves same-account last-good bars on temporary network failure", async () => {
    const { home } = sandbox();
    try {
      const values = { "cursorAuth/accessToken": makeJwt("user_CACHE") };
      writeCursorLimitsCache(LIVE, { home, identity: "user_CACHE" });
      const result = await fetchCursorLimits({
        home, deps: sqliteDeps(values), fetchImpl: async () => { throw new Error("synthetic timeout"); },
      });
      assert.equal(result.error, null);
      assert.equal(result.stale, true);
      assert.equal(result.primary_window.used_percent, 12);
    } finally { fs.rmSync(home, { recursive: true, force: true }); }
  });
});
