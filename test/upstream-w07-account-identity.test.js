"use strict";

// W07-A counterexample: an official `agy` CLI reading must never be attributed
// to (or silently replace) a different Antigravity account than the one already
// verified locally. Before the fix the CLI source wins unconditionally and the
// verified account identity is dropped from the payload.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const { fetchAntigravityLimits } = require("../src/lib/usage-limits");
const { parseAntigravityCliUsage } = require("../src/lib/antigravity-cli-quota");

const binaryProbe = process.platform === "win32" ? "where" : "which";


function seedVerifiedCache(home) {
  const dir = path.join(home, ".tokentracker", "tracker");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "usage-limits-cache.json"), JSON.stringify({
    antigravity: {
      account_email: "a@example.com",
      account_plan: null,
      primary_window: { used_percent: 10, reset_at: "2026-12-25T00:00:00.000Z" },
      secondary_window: null,
      tertiary_window: null,
      quaternary_window: null,
      cached_at: "2026-12-18T00:00:00.000Z",
    },
  }), "utf8");
}
function cliReport({ email } = {}) {
  const data = {
    groups: [
      {
        name: "Claude/GPT",
        buckets: [
          { id: "3p-weekly", remaining_fraction: 0.75, reset_time: "2026-12-25T00:00:00.000Z", disabled: false },
        ],
      },
    ],
  };
  if (email) data.account = { email };
  return { status: "SUCCESS", num_turns: 0, command: { data } };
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

test("W07-A: agy CLI identity is extracted when the report carries it", () => {
  const parsed = parseAntigravityCliUsage(JSON.stringify(cliReport({ email: "b@example.com" })));
  assert.ok(parsed, "valid CLI report should parse");
  assert.equal(parsed.accountEmail, "b@example.com");
  const anonymous = parseAntigravityCliUsage(JSON.stringify(cliReport()));
  assert.ok(anonymous);
  assert.equal(anonymous.accountEmail, null);
});

test("W07-A: a CLI reading for another account does not override the verified IDE account", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tt-w07-acct-"));
  try {
    seedVerifiedCache(tmp);

    let cliCalls = 0;
    const result = await fetchAntigravityLimits({
      platform: "linux",
      home: tmp,
      providerTimeoutMs: 20_000,
      commandRunner: ideCommandRunner(),
      requestFn: ideRequestFn(0.5),
      fetchImpl: async () => ({ ok: false, status: 503, async json() { return {}; } }),
      securityRunner: () => ({ status: 1, stdout: "" }),
      secretToolRunner: async () => ({ status: 1, stdout: "" }),
      cliQuotaReader: async () => {
        cliCalls += 1;
        return { groups: parseAntigravityCliUsage(JSON.stringify(cliReport({ email: "b@example.com" }))).groups, accountEmail: "b@example.com" };
      },
      nowMs: Date.parse("2026-12-18T00:00:00.000Z"),
    });

    assert.equal(cliCalls, 1, "CLI is still probed");
    assert.equal(result.account_email, "a@example.com", "verified local account must survive a foreign CLI reading");
    assert.equal(result.primary_window?.used_percent, 50, "quota must come from the verified account, not the foreign CLI");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("W07-A: a CLI reading with no identity never takes over a cached account (W07-E semantics)", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tt-w07-acct-anon-"));
  try {
    seedVerifiedCache(tmp);

    const result = await fetchAntigravityLimits({
      platform: "linux",
      home: tmp,
      providerTimeoutMs: 20_000,
      commandRunner: ideCommandRunner(),
      requestFn: ideRequestFn(0.5),
      fetchImpl: async () => ({ ok: false, status: 503, async json() { return {}; } }),
      securityRunner: () => ({ status: 1, stdout: "" }),
      secretToolRunner: async () => ({ status: 1, stdout: "" }),
      cliQuotaReader: async () => ({ groups: parseAntigravityCliUsage(JSON.stringify(cliReport())).groups, accountEmail: null }),
      nowMs: Date.parse("2026-12-18T00:00:00.000Z"),
    });

    assert.equal(result.configured, true);
    assert.equal(result.account_email, "a@example.com", "the verified account keeps its identity");
    assert.equal(result.primary_window?.used_percent, 50, "an unattributable CLI reading never displaces the verified account");
    assert.equal(result.quota_source, undefined, "the CLI source is not reported for the verified account");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});


