"use strict";

// W04 regression tests for Antigravity 2.34+ compatibility and the optional
// official `agy` CLI quota source.
// - 2.34+ hub process flags (--hub-port / --https_server_port) are parsed.
// - Hub daemon discovery can recover the token from a port-matching record and
//   never attaches a contradictory stale record from another process.
// - Port probe falls back from GetUserStatus (404) to GetStatus without using
//   the removed GetUnleashData endpoint.
// - Hub HTTP port probes carry the recovered CSRF token.
// - Official CLI quota (agy usage --json) is validated and preferred over the
//   local IDE RPC, without merging/double-counting both sources.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const {
  detectAntigravityProcess,
  fetchAntigravityLimits,
  probeAntigravityPortResult,
} = require("../src/lib/usage-limits");
const {
  readAntigravityCliQuota,
  parseAntigravityCliUsage,
} = require("../src/lib/antigravity-cli-quota");

const binaryProbe = process.platform === "win32" ? "where" : "which";

function quotaSummaryPayload() {
  return {
    response: {
      groups: [
        {
          displayName: "Claude/GPT",
          buckets: [
            { bucketId: "3p-weekly", remainingFraction: 0.5, resetTime: "2026-12-25T00:00:00.000Z" },
            { bucketId: "3p-5h", remainingFraction: 0.8, resetTime: "2026-12-18T12:00:00.000Z" },
          ],
        },
        {
          displayName: "Gemini",
          buckets: [
            { bucketId: "gemini-weekly", remainingFraction: 0.6, resetTime: "2026-12-25T00:00:00.000Z" },
            { bucketId: "gemini-5h", remainingFraction: 0.9, resetTime: "2026-12-18T12:00:00.000Z" },
          ],
        },
      ],
    },
  };
}

function writeHubFile(home, port, record) {
  const dir = path.join(home, ".gemini", "antigravity", "daemon");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `hub_${port}.json`), JSON.stringify(record), "utf8");
}

test("detectAntigravityProcess parses 2.34+ hub flags from equals-separated args", async () => {
  const commandRunner = () => ({
    stdout: "654 agy --hub --hub-port=18765 --https_server_port=18766 --app_data_dir antigravity --subclient_type hub\n",
    status: 0,
  });
  const result = await detectAntigravityProcess({ commandRunner, platform: "linux" });
  assert.equal(result.configured, true);
  assert.equal(result.pid, 654);
  assert.equal(result.csrfToken, null);
  assert.equal(result.hubPort, 18765);
  assert.equal(result.httpPort, 18765);
  assert.equal(result.httpsPort, 18766);
});

test("probeAntigravityPortResult falls back to GetStatus when GetUserStatus is 404", async () => {
  const probed = [];
  const requestFn = async ({ path: requestPath }) => {
    probed.push(requestPath.split("/").pop());
    if (requestPath.includes("GetUserStatus")) throw new Error("HTTP 404: gone");
    if (requestPath.includes("GetStatus")) return { code: 0 };
    throw new Error(`unexpected ${requestPath}`);
  };
  const result = await probeAntigravityPortResult(18765, "hub-token", { requestFn, timeoutMs: 1000 });
  assert.deepEqual(result, { ok: true, responded: true });
  assert.deepEqual(probed, ["GetUserStatus", "GetStatus"]);
  assert.ok(!probed.includes("GetUnleashData"));
});

test("probeAntigravityPortResult does not treat 401 CSRF rejection as unimplemented", async () => {
  const probed = [];
  const requestFn = async ({ path: requestPath }) => {
    probed.push(requestPath.split("/").pop());
    throw new Error("HTTP 401: unauthorized");
  };
  const result = await probeAntigravityPortResult(18765, "wrong-token", { requestFn, timeoutMs: 1000 });
  assert.deepEqual(result, { ok: false, responded: true });
  assert.deepEqual(probed, ["GetUserStatus"]);
});

test("antigravity hub fetch recovers a port-matching token and probes HTTP with it", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tt-w04-hub-http-"));
  try {
    writeHubFile(tmp, 18765, {
      pid: 999, // stale pid from an earlier run; the port still matches this hub
      httpPort: 18765,
      httpsPort: 18766,
      csrfToken: "hub-token",
      lsVersion: "2.41.1",
    });
    const commandRunner = (command) => {
      if (command === "/bin/ps") {
        return { status: 0, stdout: "456 agy --hub --hub-port=18765 --app_data_dir antigravity\n" };
      }
      if (command === binaryProbe) return { status: 0, stdout: "/usr/bin/lsof\n" };
      if (String(command).endsWith("lsof")) {
        return { status: 0, stdout: "agy 456 me 14u IPv4 0x1 0t0 TCP 127.0.0.1:18765 (LISTEN)\n" };
      }
      return { status: 1, stdout: "", stderr: "" };
    };
    const calls = [];
    const requestFn = async ({ path: requestPath, csrfToken, scheme, port }) => {
      calls.push({ endpoint: requestPath.split("/").pop(), csrfToken, scheme, port });
      if (csrfToken !== "hub-token") throw new Error("HTTP 401: unauthorized");
      if (requestPath.includes("GetUserStatus")) return { code: 0, userStatus: {} };
      if (requestPath.includes("RetrieveUserQuotaSummary")) return quotaSummaryPayload();
      throw new Error(`unexpected ${requestPath}`);
    };
    const result = await fetchAntigravityLimits({
      platform: "linux",
      home: tmp,
      commandRunner,
      requestFn,
      fetchImpl: async () => ({ ok: false, status: 503, async json() { return {}; } }),
      securityRunner: () => ({ status: 1, stdout: "" }),
      secretToolRunner: async () => ({ status: 1, stdout: "" }),
      nowMs: Date.parse("2026-12-18T00:00:00.000Z"),
    });
    assert.equal(result.configured, true);
    assert.equal(result.error, null);
    assert.equal(result.primary_window.used_percent, 50);
    assert.ok(calls.length > 0);
    assert.ok(calls.every((call) => call.csrfToken === "hub-token"), `unexpected unauthenticated probe: ${JSON.stringify(calls)}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("antigravity hub fetch does not attach a contradictory stale record from another pid/port", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tt-w04-stale-hub-"));
  try {
    writeHubFile(tmp, 18765, {
      pid: 999,
      httpPort: 18765,
      httpsPort: 18766,
      csrfToken: "stale-token",
    });
    const commandRunner = (command) => {
      if (command === "/bin/ps") return { status: 0, stdout: "456 agy\n" };
      if (command === binaryProbe) return { status: 0, stdout: "/usr/bin/lsof\n" };
      if (String(command).endsWith("lsof")) {
        return { status: 0, stdout: "agy 456 me 14u IPv4 0x1 0t0 TCP 127.0.0.1:35345 (LISTEN)\n" };
      }
      return { status: 1, stdout: "", stderr: "" };
    };
    const calls = [];
    const requestFn = async ({ path: requestPath, csrfToken, port }) => {
      calls.push({ endpoint: requestPath.split("/").pop(), csrfToken, port });
      if (csrfToken) throw new Error("HTTP 401: stale token attached");
      if (requestPath.includes("GetUserStatus")) {
        return {
          code: 0,
          userStatus: {
            cascadeModelConfigData: {
              clientModelConfigs: [{
                label: "Gemini 3 Pro",
                modelOrAlias: { model: "gemini-3-pro" },
                quotaInfo: { remainingFraction: 0.5, resetTime: "2026-12-25T00:00:00.000Z" },
              }],
            },
          },
        };
      }
      if (requestPath.includes("RetrieveUserQuotaSummary")) throw new Error("HTTP 404: not found");
      throw new Error(`unexpected ${requestPath}`);
    };
    const result = await fetchAntigravityLimits({
      platform: "linux",
      home: tmp,
      commandRunner,
      requestFn,
      fetchImpl: async () => ({ ok: false, status: 503, async json() { return {}; } }),
      securityRunner: () => ({ status: 1, stdout: "" }),
      secretToolRunner: async () => ({ status: 1, stdout: "" }),
      nowMs: Date.parse("2026-12-18T00:00:00.000Z"),
    });
    assert.equal(result.configured, true);
    assert.equal(result.error, null);
    assert.ok(result.primary_window || result.tertiary_window);
    assert.ok(calls.every((call) => call.csrfToken == null && call.port === 35345));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("readAntigravityCliQuota runs version-gated agy usage --json and parses quota groups", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tt-w04-agy-cli-"));
  try {
    const binDir = path.join(tmp, "bin");
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(path.join(binDir, "agy"), "", "utf8");
    const calls = [];
    const report = {
      status: "SUCCESS",
      num_turns: 0,
      command: {
        data: {
          groups: [
            {
              name: "Claude/GPT",
              buckets: [
                { id: "3p-weekly", window: "weekly", remaining_fraction: 0.5, reset_time: "2026-12-25T00:00:00.000Z", disabled: false },
                { id: "3p-5h", window: "session", remaining_fraction: 0.8, reset_time: "2026-12-18T12:00:00.000Z", disabled: false },
              ],
            },
            {
              name: "Gemini",
              buckets: [
                { id: "gemini-weekly", window: "weekly", remaining_fraction: 0.6, reset_time: "2026-12-25T00:00:00.000Z", disabled: false },
                { id: "gemini-5h", window: "session", remaining_fraction: 0.9, reset_time: "2026-12-18T12:00:00.000Z", disabled: false },
              ],
            },
          ],
        },
      },
    };
    const execFile = (command, args, options, callback) => {
      calls.push({ command, args, options });
      if (args[0] === "--version") return callback(null, "1.5.22\n", "");
      if (args[0] === "usage") return callback(null, JSON.stringify(report), "");
      return callback(new Error(`unexpected args ${args.join(" ")}`));
    };
    const result = await readAntigravityCliQuota({
      env: { PATH: binDir, HOME: tmp },
      platform: "linux",
      execFile,
    });
    assert.ok(result);
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[0].args, ["--version"]);
    assert.deepEqual(calls[1].args, ["usage", "--json"]);
    assert.equal(calls[1].options.env.AGY_CLI_DISABLE_AUTO_UPDATE, "true");
    assert.equal(calls[1].options.windowsHide, true);
    assert.equal(calls[1].options.cwd, os.tmpdir());
    assert.deepEqual(result.groups[0].buckets[0], {
      bucketId: "3p-weekly",
      remainingFraction: 0.5,
      resetTime: "2026-12-25T00:00:00.000Z",
    });
    assert.equal(parseAntigravityCliUsage("not json"), null);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("readAntigravityCliQuota gates legacy print-mode /usage and rejects invalid reports", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tt-w04-agy-legacy-"));
  try {
    const binDir = path.join(tmp, "bin");
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(path.join(binDir, "agy"), "", "utf8");
    const calls = [];
    const execFile = (command, args, options, callback) => {
      calls.push({ command, args });
      if (args[0] === "--version") return callback(null, "1.5.21\n", "");
      return callback(null, "{}", "");
    };
    await assert.rejects(
      readAntigravityCliQuota({ env: { PATH: binDir, HOME: tmp }, platform: "linux", execFile }),
      /no usable quota/i,
    );
    assert.deepEqual(calls[1].args, ["-p", "/usage", "--output-format", "json", "--log-file", os.devNull]);

    calls.length = 0;
    const tooOld = (command, args, options, callback) => {
      calls.push({ command, args });
      callback(null, "1.0.10\n", "");
    };
    const oldResult = await readAntigravityCliQuota({
      env: { PATH: binDir, HOME: tmp },
      platform: "linux",
      execFile: tooOld,
    });
    assert.equal(oldResult, null);
    assert.equal(calls.length, 1, "unsupported old CLI never runs /usage as a prompt");

    const badReport = {
      status: "SUCCESS",
      num_turns: 1,
      command: { data: { groups: [] } },
    };
    assert.equal(parseAntigravityCliUsage(JSON.stringify(badReport)), null);
    const withConversation = {
      status: "SUCCESS",
      num_turns: 0,
      conversation_id: "conv-1",
      command: { data: { groups: [] } },
    };
    assert.equal(parseAntigravityCliUsage(JSON.stringify(withConversation)), null);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("fetchAntigravityLimits prefers a valid agy CLI reading over local IDE RPC", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tt-w04-agy-pref-"));
  try {
    let commandCalls = 0;
    let requestCalls = 0;
    const result = await fetchAntigravityLimits({
      platform: "linux",
      home: tmp,
      providerTimeoutMs: 20_000,
      commandRunner() {
        commandCalls += 1;
        return { status: 1, stdout: "", stderr: "" };
      },
      requestFn() {
        requestCalls += 1;
        throw new Error("local RPC must not be queried when CLI succeeded");
      },
      fetchImpl: async () => ({ ok: false, status: 503, async json() { return {}; } }),
      securityRunner: () => ({ status: 1, stdout: "" }),
      secretToolRunner: async () => ({ status: 1, stdout: "" }),
      cliQuotaReader: async () => ({
        groups: [{
          displayName: "Claude/GPT",
          buckets: [{
            bucketId: "3p-weekly",
            remainingFraction: 0.75,
            resetTime: "2026-12-25T00:00:00.000Z",
          }],
        }],
      }),
      nowMs: Date.parse("2026-12-18T00:00:00.000Z"),
    });
    assert.equal(result.configured, true);
    assert.equal(result.error, null);
    assert.equal(result.primary_window.used_percent, 25);
    assert.equal(result.account_email, null);
    assert.equal(commandCalls, 0);
    assert.equal(requestCalls, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});