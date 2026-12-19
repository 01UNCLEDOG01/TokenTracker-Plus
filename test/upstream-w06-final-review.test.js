"use strict";

// W06 final-review regression tests:
// - warm-up sidecar fallback stays transient (never persisted as fresh L2);
// - a forced refresh during warm-up preserves the last trusted snapshot;
// - agy CLI quota parsing rejects out-of-range/duplicate buckets and normalizes
//   bad resetTime values;
// - a hung optional CLI cannot consume the budget needed by the IDE RPC fallback.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { setImmediate: yieldTurn } = require("node:timers/promises");

const analytics = require("../src/lib/session-analytics");
const disk = require("../src/lib/sessions-disk-cache");
const { createLocalApiHandler } = require("../src/lib/local-api");
const {
  normalizeAntigravityQuotaSummary,
  fetchAntigravityLimits,
} = require("../src/lib/usage-limits");
const { parseAntigravityCliUsage } = require("../src/lib/antigravity-cli-quota");

const binaryProbe = process.platform === "win32" ? "where" : "which";

function responseRecorder() {
  const headers = {};
  const chunks = [];
  return {
    statusCode: 200,
    headers,
    writableEnded: false,
    setHeader(name, value) { headers[String(name).toLowerCase()] = value; },
    writeHead(statusCode, values = {}) {
      this.statusCode = statusCode;
      for (const [name, value] of Object.entries(values || {})) {
        headers[String(name).toLowerCase()] = value;
      }
      return this;
    },
    write(chunk) {
      if (chunk !== undefined) chunks.push(Buffer.from(chunk));
      return true;
    },
    end(body) {
      if (body !== undefined) chunks.push(typeof body === "string" ? Buffer.from(body) : Buffer.from(body));
      this.writableEnded = true;
    },
    body() { return Buffer.concat(chunks).toString("utf8"); },
  };
}

function makeCall(handler, base = "http://localhost/functions/tokentracker-sessions") {
  return async (suffix = "") => {
    const req = { method: "GET", headers: { host: "localhost" } };
    const res = responseRecorder();
    await handler(req, res, new URL(`${base}${suffix}`));
    return { res, body: res.body() ? JSON.parse(res.body()) : null };
  };
}

function stubBrowserAnalytics(rowsBuilder) {
  const original = {
    build: analytics.buildSessionAnalytics,
    list: analytics.listSessionsForBrowser,
    qoder: analytics.applyQoderSessionUsageEstimates,
    speed: analytics.applyWallClockSpeed,
  };
  analytics.buildSessionAnalytics = rowsBuilder;
  analytics.listSessionsForBrowser = (rows) => ({
    available: true,
    session_count: rows.length,
    returned_count: rows.length,
    sessions: rows,
  });
  analytics.applyQoderSessionUsageEstimates = () => {};
  analytics.applyWallClockSpeed = () => {};
  return () => {
    analytics.buildSessionAnalytics = original.build;
    analytics.listSessionsForBrowser = original.list;
    analytics.applyQoderSessionUsageEstimates = original.qoder;
    analytics.applyWallClockSpeed = original.speed;
  };
}

function cliReport(buckets) {
  return JSON.stringify({
    status: "SUCCESS",
    num_turns: 0,
    command: { data: { groups: [{ displayName: "Claude/GPT", buckets }] } },
  });
}

function quotaSummaryPayload() {
  return {
    response: {
      groups: [{
        displayName: "Claude/GPT",
        buckets: [
          { bucketId: "3p-weekly", remainingFraction: 0.5, resetTime: "2026-12-25T00:00:00.000Z" },
          { bucketId: "3p-5h", remainingFraction: 0.8, resetTime: "2026-12-18T12:00:00.000Z" },
        ],
      }],
    },
  };
}

test("sessions warm-up sidecar fallback is transient and never persisted as a fresh snapshot", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tt-w06-warmup-"));
  const originalDiskCache = disk.createSessionsDiskCache;
  const restoreAnalytics = stubBrowserAnalytics(async () => {
    buildCalls += 1;
    return [{ session_id: "built-1" }, { session_id: "built-2" }];
  });
  let buildCalls = 0;
  const savedRows = [];
  const previousWarming = process.env.TOKENTRACKER_SESSIONS_WARMING;
  try {
    disk.createSessionsDiskCache = () => ({
      async load() { return null; },
      async save(rows) { savedRows.push(rows); },
    });
    fs.writeFileSync(
      path.join(root, "session.queue.jsonl"),
      `${JSON.stringify({ session_id: "sidecar-1", source: "codex", ended_at: "2026-12-18T00:00:00.000Z" })}\n`,
      "utf8",
    );
    process.env.TOKENTRACKER_SESSIONS_WARMING = "1";
    const handler = createLocalApiHandler({
      queuePath: path.join(root, "queue.jsonl"),
      trackerDataDir: root,
    });
    const call = makeCall(handler);

    const duringWarmup = await call();
    assert.equal(duringWarmup.res.statusCode, 200);
    assert.equal(duringWarmup.body.stale, true);
    assert.equal(duringWarmup.body.refreshing, true);
    assert.equal(duringWarmup.body.returned_count, 1);
    await yieldTurn();
    await yieldTurn();
    assert.equal(
      savedRows.length,
      0,
      "warm-up sidecar fallback must not be saved as the complete L2 snapshot",
    );

    delete process.env.TOKENTRACKER_SESSIONS_WARMING;
    const waiting = call("?await_inflight=1");
    await yieldTurn();
    const fresh = await waiting;
    assert.equal(fresh.body.stale, undefined);
    assert.equal(fresh.body.refreshing, undefined);
    assert.equal(fresh.body.returned_count, 2);
    assert.equal(buildCalls, 1, "a warm-up fallback must not suppress the real build after warm-up");
    assert.equal(savedRows.length, 1, "only the completed real build may be persisted");
    assert.deepEqual(savedRows[0].map((row) => row.session_id), ["built-1", "built-2"]);
  } finally {
    if (previousWarming === undefined) delete process.env.TOKENTRACKER_SESSIONS_WARMING;
    else process.env.TOKENTRACKER_SESSIONS_WARMING = previousWarming;
    disk.createSessionsDiskCache = originalDiskCache;
    restoreAnalytics();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("forced refresh during sessions warm-up keeps the last trusted L2 snapshot", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tt-w06-warmup-force-"));
  const originalDiskCache = disk.createSessionsDiskCache;
  const restoreAnalytics = stubBrowserAnalytics(async () => [{ session_id: "built-should-not-run" }]);
  const previousWarming = process.env.TOKENTRACKER_SESSIONS_WARMING;
  let saved = 0;
  try {
    const snapshot = {
      schemaVersion: disk.SCHEMA_VERSION,
      savedAt: "2026-12-18T00:00:00.000Z",
      sessions: [{ session_id: "disk-1" }],
    };
    disk.createSessionsDiskCache = () => ({
      async load() { return snapshot; },
      async save() { saved += 1; },
    });
    fs.writeFileSync(
      path.join(root, "session.queue.jsonl"),
      `${JSON.stringify({ session_id: "sidecar-1", source: "codex", ended_at: "2026-12-18T00:00:00.000Z" })}\n`,
      "utf8",
    );
    process.env.TOKENTRACKER_SESSIONS_WARMING = "1";
    const handler = createLocalApiHandler({
      queuePath: path.join(root, "queue.jsonl"),
      trackerDataDir: root,
    });
    const refresh = await makeCall(handler)("?refresh=1");
    assert.equal(refresh.res.statusCode, 200);
    assert.equal(refresh.body.stale, true);
    assert.equal(refresh.body.refreshing, true);
    assert.equal(refresh.body.sessions[0].session_id, "disk-1");
    assert.equal(saved, 0, "warm-up fallback must not overwrite the durable snapshot");
  } finally {
    if (previousWarming === undefined) delete process.env.TOKENTRACKER_SESSIONS_WARMING;
    else process.env.TOKENTRACKER_SESSIONS_WARMING = previousWarming;
    disk.createSessionsDiskCache = originalDiskCache;
    restoreAnalytics();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("agy CLI quota parser rejects out-of-range or duplicate buckets and normalizes bad resetTime", () => {
  assert.equal(parseAntigravityCliUsage(cliReport([
    { bucketId: "3p-weekly", remainingFraction: -0.1, resetTime: "2026-12-25T00:00:00.000Z" },
  ])), null);
  assert.equal(parseAntigravityCliUsage(cliReport([
    { bucketId: "3p-weekly", remainingFraction: 1.2, resetTime: "2026-12-25T00:00:00.000Z" },
  ])), null);
  assert.equal(parseAntigravityCliUsage(cliReport([
    { bucketId: "3p-weekly", remainingFraction: 0.5, resetTime: "2026-12-25T00:00:00.000Z" },
    { bucketId: "3p-weekly", remainingFraction: 0.4, resetTime: "2026-12-26T00:00:00.000Z" },
  ])), null);
  assert.equal(parseAntigravityCliUsage(cliReport([
    { bucketId: "future-unknown-bucket", remainingFraction: 0.5, resetTime: "2026-12-25T00:00:00.000Z" },
  ])), null);

  const parsed = parseAntigravityCliUsage(cliReport([
    { bucketId: "future-unknown-bucket", remainingFraction: 0.5, resetTime: "not-a-date" },
    { bucketId: "3p-weekly", remainingFraction: 0.5, resetTime: "not-a-date" },
  ]));
  assert.ok(parsed, "unknown buckets may be ignored when a known bucket is present");
  const normalized = normalizeAntigravityQuotaSummary(parsed);
  assert.equal(normalized.primary_window.used_percent, 50);
  assert.equal(normalized.primary_window.reset_at, null);
  assert.equal(normalized.tertiary_window, null);
});

test("a hung optional agy CLI leaves budget for the IDE RPC fallback", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tt-w06-cli-timeout-"));
  let requestCalls = 0;
  let cliBudgetMs = null;
  try {
    const commandRunner = (command) => {
      if (command === "/bin/ps") {
        return { status: 0, stdout: "456 agy --app_data_dir antigravity --csrf_token cli-test --https_server_port 18766\n" };
      }
      if (command === binaryProbe) return { status: 0, stdout: "/usr/bin/lsof\n" };
      if (String(command).endsWith("lsof")) {
        return { status: 0, stdout: "agy 456 me 14u IPv4 0x1 0t0 TCP 127.0.0.1:18766 (LISTEN)\n" };
      }
      return { status: 1, stdout: "", stderr: "" };
    };
    const result = await fetchAntigravityLimits({
      platform: "linux",
      home: tmp,
      providerTimeoutMs: 1500,
      commandRunner,
      requestFn: async ({ path: requestPath }) => {
        requestCalls += 1;
        if (requestPath.includes("GetUserStatus")) return { code: 0, userStatus: {} };
        if (requestPath.includes("RetrieveUserQuotaSummary")) return quotaSummaryPayload();
        throw new Error(`unexpected ${requestPath}`);
      },
      fetchImpl: async () => ({ ok: false, status: 503, async json() { return {}; } }),
      securityRunner: () => ({ status: 1, stdout: "" }),
      secretToolRunner: async () => ({ status: 1, stdout: "" }),
      cliQuotaReader: async ({ timeoutMs }) => {
        cliBudgetMs = timeoutMs;
        await new Promise((resolve) => setTimeout(resolve, timeoutMs));
        throw new Error("agy CLI timed out");
      },
      nowMs: Date.parse("2026-12-18T00:00:00.000Z"),
    });
    assert.equal(result.configured, true);
    assert.equal(result.error, null);
    assert.ok(result.primary_window, "IDE RPC fallback should still provide quota windows");
    assert.ok(requestCalls > 0, "IDE RPC fallback must run after CLI timeout");
    assert.ok(cliBudgetMs > 0 && cliBudgetMs <= 650, `CLI must use a bounded share of the provider budget (got ${cliBudgetMs})`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});