"use strict";

// W07-E counterexamples: the official `agy` CLI report may carry no account
// identity at all. An anonymous reading must never be attributed to the account
// already verified on this machine, must never replace that account's cached
// quota (not even while the IDE language server is unreachable), and must be
// marked as unverified when there is no verified account on record to protect.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const { fetchAntigravityLimits } = require("../src/lib/usage-limits");
const { parseAntigravityCliUsage } = require("../src/lib/antigravity-cli-quota");

const binaryProbe = process.platform === "win32" ? "where" : "which";
const NOW_MS = Date.parse("2026-12-18T00:00:00.000Z");

function cachePath(home) {
  return path.join(home, ".tokentracker", "tracker", "usage-limits-cache.json");
}

function seedVerifiedCache(home, { email = "a@example.com", usedPercent = 10 } = {}) {
  const dir = path.dirname(cachePath(home));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(cachePath(home), JSON.stringify({
    antigravity: {
      account_email: email,
      account_plan: null,
      primary_window: { used_percent: usedPercent, reset_at: "2026-12-25T00:00:00.000Z" },
      secondary_window: null,
      tertiary_window: null,
      quaternary_window: null,
      cached_at: "2026-12-18T00:00:00.000Z",
    },
  }), "utf8");
}

function readCache(home) {
  try {
    return JSON.parse(fs.readFileSync(cachePath(home), "utf8"));
  } catch {
    return null;
  }
}

function cliGroups({ remainingFraction = 0.75 } = {}) {
  const report = {
    status: "SUCCESS",
    num_turns: 0,
    command: {
      data: {
        groups: [
          {
            name: "Claude/GPT",
            buckets: [
              { id: "3p-weekly", remaining_fraction: remainingFraction, reset_time: "2026-12-25T00:00:00.000Z", disabled: false },
            ],
          },
        ],
      },
    },
  };
  const parsed = parseAntigravityCliUsage(JSON.stringify(report));
  assert.ok(parsed, "fixture report must parse");
  return parsed.groups;
}

// No IDE: no language-server process can be discovered and every RPC fails.
function unavailableCommandRunner() {
  return () => ({ status: 1, stdout: "", stderr: "" });
}

function ideCommandRunner() {
  return (command) => {
    if (command === "/bin/ps") return { status: 0, stdout: "654 agy --hub --hub-port=18765\n" };
    if (command === binaryProbe) return { status: 0, stdout: "/usr/bin/lsof\n" };
    if (String(command).endsWith("lsof")) {
      return { status: 0, stdout: "agy 654 me 14u IPv4 0x1 0t0 TCP 127.0.0.1:18765 (LISTEN)\n" };
    }
    return { status: 1, stdout: "", stderr: "" };
  };
}

function ideRequestFn(remainingFraction) {
  return async ({ path: requestPath }) => {
    if (requestPath.includes("GetUserStatus")) {
      return {
        code: 0,
        userStatus: {
          email: "a@example.com",
          cascadeModelConfigData: {
            clientModelConfigs: [{
              label: "Gemini 3 Pro",
              modelOrAlias: { model: "gemini-3-pro" },
              quotaInfo: { remainingFraction, resetTime: "2026-12-25T00:00:00.000Z" },
            }],
          },
        },
      };
    }
    if (requestPath.includes("RetrieveUserQuotaSummary")) return { code: 0, response: { groups: [] } };
    throw new Error(`unexpected ${requestPath}`);
  };
}

function failingRemote() {
  return async () => ({ ok: false, status: 503, async json() { return {}; } });
}

test("W07-E: an anonymous CLI reading never replaces a verified account's quota while the IDE is down", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tt-w07e-anon-"));
  try {
    seedVerifiedCache(tmp, { usedPercent: 10 });
    const before = readCache(tmp);

    const result = await fetchAntigravityLimits({
      platform: "linux",
      home: tmp,
      providerTimeoutMs: 20_000,
      commandRunner: unavailableCommandRunner(),
      requestFn: async () => { throw new Error("no language server"); },
      fetchImpl: failingRemote(),
      securityRunner: () => ({ status: 1, stdout: "" }),
      secretToolRunner: async () => ({ status: 1, stdout: "" }),
      cliQuotaReader: async () => ({ groups: cliGroups({ remainingFraction: 0.75 }), accountEmail: null }),
      nowMs: NOW_MS,
    });

    assert.equal(result.configured, true);
    assert.equal(result.account_email, "a@example.com", "the verified account must keep its identity");
    assert.equal(result.primary_window?.used_percent, 10, "an anonymous CLI reading must not displace account A's quota");
    assert.equal(result.quota_source, undefined, "the CLI source must not be reported as this account's reading");

    const after = readCache(tmp);
    assert.equal(after.antigravity.account_email, "a@example.com", "cache identity must survive the anonymous CLI run");
    assert.equal(after.antigravity.primary_window.used_percent, 10);
    assert.equal(after.antigravity.cached_at, before.antigravity.cached_at, "the anonymous reading must not rewrite account A's cache");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("W07-E: an anonymous CLI reading keeps the verified account's live IDE numbers", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tt-w07e-live-"));
  try {
    seedVerifiedCache(tmp, { usedPercent: 10 });

    const result = await fetchAntigravityLimits({
      platform: "linux",
      home: tmp,
      providerTimeoutMs: 20_000,
      commandRunner: ideCommandRunner(),
      requestFn: ideRequestFn(0.5),
      fetchImpl: failingRemote(),
      securityRunner: () => ({ status: 1, stdout: "" }),
      secretToolRunner: async () => ({ status: 1, stdout: "" }),
      cliQuotaReader: async () => ({ groups: cliGroups({ remainingFraction: 0.75 }), accountEmail: null }),
      nowMs: NOW_MS,
    });

    assert.equal(result.account_email, "a@example.com");
    assert.equal(result.primary_window?.used_percent, 50, "verified IDE numbers must win over an anonymous CLI reading");
    assert.equal(readCache(tmp).antigravity.primary_window.used_percent, 50);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("W07-E: a known-account conflict is still blocked when the CLI names another account", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tt-w07e-conflict-"));
  try {
    seedVerifiedCache(tmp, { usedPercent: 10 });

    const result = await fetchAntigravityLimits({
      platform: "linux",
      home: tmp,
      providerTimeoutMs: 20_000,
      commandRunner: unavailableCommandRunner(),
      requestFn: async () => { throw new Error("no language server"); },
      fetchImpl: failingRemote(),
      securityRunner: () => ({ status: 1, stdout: "" }),
      secretToolRunner: async () => ({ status: 1, stdout: "" }),
      cliQuotaReader: async () => ({ groups: cliGroups({ remainingFraction: 0.75 }), accountEmail: "b@example.com" }),
      nowMs: NOW_MS,
    });

    assert.equal(result.account_email, "a@example.com");
    assert.equal(result.primary_window?.used_percent, 10);
    assert.equal(readCache(tmp).antigravity.account_email, "a@example.com");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("W07-E: with no trusted account on record an anonymous reading stays explicitly unverified", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tt-w07e-unverified-"));
  try {
    const result = await fetchAntigravityLimits({
      platform: "linux",
      home: tmp,
      providerTimeoutMs: 20_000,
      commandRunner: unavailableCommandRunner(),
      requestFn: async () => { throw new Error("no language server"); },
      fetchImpl: failingRemote(),
      securityRunner: () => ({ status: 1, stdout: "" }),
      secretToolRunner: async () => ({ status: 1, stdout: "" }),
      cliQuotaReader: async () => ({ groups: cliGroups({ remainingFraction: 0.75 }), accountEmail: null }),
      nowMs: NOW_MS,
    });

    assert.equal(result.configured, true);
    assert.equal(result.primary_window?.used_percent, 25, "an anonymous reading is still usable when nothing is at risk");
    assert.equal(result.account_email, null, "an anonymous reading must not claim a concrete account");
    assert.equal(result.account_identity, "unverified", "the payload must label the identity as unverified");

    const after = readCache(tmp);
    const email = after?.antigravity?.account_email ?? null;
    assert.equal(email, null, "an unverified reading must not be cached as a named account");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("W07-E: verified attribution survives a restart and blocks the next anonymous reading", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tt-w07e-restart-"));
  try {
    const first = await fetchAntigravityLimits({
      platform: "linux",
      home: tmp,
      providerTimeoutMs: 20_000,
      commandRunner: unavailableCommandRunner(),
      requestFn: async () => { throw new Error("no language server"); },
      fetchImpl: failingRemote(),
      securityRunner: () => ({ status: 1, stdout: "" }),
      secretToolRunner: async () => ({ status: 1, stdout: "" }),
      cliQuotaReader: async () => ({ groups: cliGroups({ remainingFraction: 0.5 }), accountEmail: "a@example.com" }),
      nowMs: NOW_MS,
    });
    assert.equal(first.account_email, "a@example.com");
    assert.equal(first.account_identity, "verified");
    assert.equal(first.primary_window?.used_percent, 50);
    assert.equal(readCache(tmp).antigravity.account_email, "a@example.com", "a verified CLI identity is cached");

    const second = await fetchAntigravityLimits({
      platform: "linux",
      home: tmp,
      providerTimeoutMs: 20_000,
      commandRunner: unavailableCommandRunner(),
      requestFn: async () => { throw new Error("no language server"); },
      fetchImpl: failingRemote(),
      securityRunner: () => ({ status: 1, stdout: "" }),
      secretToolRunner: async () => ({ status: 1, stdout: "" }),
      cliQuotaReader: async () => ({ groups: cliGroups({ remainingFraction: 0.2 }), accountEmail: null }),
      nowMs: NOW_MS,
    });
    assert.equal(second.account_email, "a@example.com", "restart attribution keeps the verified account");
    assert.equal(second.primary_window?.used_percent, 50, "the anonymous reading after restart must not take over");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
