"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { setImmediate: yieldTurn } = require("node:timers/promises");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const analytics = require("../src/lib/session-analytics");
const disk = require("../src/lib/sessions-disk-cache");
const { createLocalApiHandler } = require("../src/lib/local-api");

function makeSession(id, tokens = 100) {
  return {
    version: 53,
    session_hash: `hash-${id}`,
    session_id: id,
    source: "codex",
    model: "gpt-5.2-codex",
    started_at: "2026-12-20T00:00:00.000Z",
    ended_at: "2026-12-20T00:10:00.000Z",
    total_tokens: tokens,
    input_tokens: tokens,
    output_tokens: 0,
    cached_input_tokens: 0,
    cache_creation_input_tokens: 0,
    reasoning_output_tokens: 0,
    turns: 1,
    edit_turns: 0,
  };
}

function createHarness(t, { diskSessions = [makeSession("stale-1", 10)], buildImpl }) {
  const original = {
    build: analytics.buildSessionAnalytics,
    list: analytics.listSessionsForBrowser,
    disk: disk.createSessionsDiskCache,
  };
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "tt-stale-latch-"));
  const savedAt = "2026-12-20T00:00:00.000Z";
  let lists = 0;

  analytics.buildSessionAnalytics = buildImpl;
  analytics.listSessionsForBrowser = (...args) => {
    lists += 1;
    return original.list(...args);
  };
  disk.createSessionsDiskCache = () => ({
    async load() {
      return { schemaVersion: 1, savedAt, sessions: diskSessions };
    },
    async save() {},
  });

  t.after(() => {
    analytics.buildSessionAnalytics = original.build;
    analytics.listSessionsForBrowser = original.list;
    disk.createSessionsDiskCache = original.disk;
    fs.rmSync(dataRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  const handler = createLocalApiHandler({
    queuePath: path.join(dataRoot, "queue.jsonl"),
    trackerDataDir: dataRoot,
  });

  async function call(query = "") {
    let body;
    const headers = {};
    const req = { method: "GET", headers: { host: "localhost" } };
    const res = {
      setHeader(k, v) { headers[String(k).toLowerCase()] = v; },
      end(value) { body = value; },
    };
    await handler(req, res, new URL(`http://localhost/functions/tokentracker-sessions${query}`));
    return { payload: JSON.parse(body), headers };
  }

  return {
    call,
    getLists: () => lists,
    savedAt,
  };
}

async function flushTurns(count = 15) {
  for (let i = 0; i < count; i += 1) await yieldTurn();
}

async function waitForCondition(predicate, { timeoutMs = 5000, label = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await yieldTurn();
  }
  assert.fail(`Timed out waiting for ${label} after ${timeoutMs}ms`);
}

async function waitForFresh(h, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await h.call();
    if (last.payload.stale === undefined) return last;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return last;
}

test("SWR background refresh success promotes fresh payload into L1 without extra rebuilds", async (t) => {
  let builds = 0;
  let release;
  const pending = new Promise((resolve) => { release = resolve; });
  const h = createHarness(t, {
    buildImpl: async () => {
      builds += 1;
      await pending;
      return [makeSession("fresh-1", 500)];
    },
  });

  const r1 = await h.call();
  assert.equal(r1.payload.stale, true);
  assert.equal(r1.payload.asOf, h.savedAt);
  assert.equal(r1.headers["cache-control"], "no-store");
  assert.equal(r1.headers["x-content-type-options"], "nosniff");

  await waitForCondition(() => builds === 1, { label: "background build #1 start" });
  assert.equal(builds, 1);

  release();
  const r2 = await waitForFresh(h);
  assert.equal(r2.payload.stale, undefined);
  assert.equal(r2.payload.sessions[0].session_id, "fresh-1");
  assert.equal(builds, 1);
});

test("failed background refresh does NOT latch stale payload in L1 and subsequent request retries", async (t) => {
  let builds = 0;
  let build1Settled = false;
  const h = createHarness(t, {
    buildImpl: async () => {
      builds += 1;
      if (builds === 1) {
        try {
          throw new Error("simulated transient failure");
        } finally {
          queueMicrotask(() => { build1Settled = true; });
        }
      }
      return [makeSession("recovered-1", 900)];
    },
  });

  // 1st request returns stale immediately and kicks off build #1 (which rejects).
  const r1 = await h.call();
  assert.equal(r1.payload.stale, true);
  await waitForCondition(() => build1Settled, { label: "failed build #1 settlement" });
  await flushTurns(5);
  assert.equal(builds, 1);

  // 2nd request MUST NOT stay latched on stale — it triggers build #2 (which succeeds).
  const r2 = await h.call();
  assert.equal(r2.payload.stale, true);
  await waitForCondition(() => builds === 2, { label: "retry build #2 start" });
  assert.equal(builds, 2, "failed background rebuild must allow a subsequent request to retry");

  // 3rd request serves fresh recovered payload from L1.
  const r3 = await waitForFresh(h);
  assert.equal(r3.payload.stale, undefined);
  assert.equal(r3.payload.sessions[0].session_id, "recovered-1");
  assert.equal(builds, 2);
});

test("concurrent requests coalesce onto one in-flight rebuild without duplicate list calls", async (t) => {
  let builds = 0;
  let release;
  const pending = new Promise((resolve) => { release = resolve; });
  const h = createHarness(t, {
    buildImpl: async () => {
      builds += 1;
      await pending;
      return [makeSession("fresh-c", 200)];
    },
  });

  const [r1, r2, r3] = await Promise.all([h.call(), h.call(), h.call()]);
  assert.equal(r1.payload.stale, true);
  assert.equal(r2.payload.stale, true);
  assert.equal(r3.payload.stale, true);
  assert.equal(h.getLists(), 1, "concurrent SWR requests must share the stale response during rebuild");

  await waitForCondition(() => builds === 1, { label: "coalesced build #1 start" });
  assert.equal(builds, 1);

  release();
  const r4 = await waitForFresh(h);
  assert.equal(r4.payload.stale, undefined);
  assert.equal(builds, 1);
});

test("fresh L1 TTL expiry re-enters SWR cleanly and never mixes stale with fresh cache", async (t) => {
  const realNow = Date.now;
  let nowMs = realNow();
  Date.now = () => nowMs;
  t.after(() => { Date.now = realNow; });

  let builds = 0;
  let build1Done;
  const h = createHarness(t, {
    buildImpl: async () => {
      builds += 1;
      const out = [makeSession(`fresh-${builds}`, 100 * builds)];
      if (builds === 1) build1Done?.();
      return out;
    },
  });

  const firstBuilt = new Promise((resolve) => { build1Done = resolve; });
  const r1 = await h.call();
  assert.equal(r1.payload.stale, true);
  await firstBuilt;
  const r2 = await waitForFresh(h);
  assert.equal(r2.payload.stale, undefined);
  assert.equal(r2.payload.sessions[0].session_id, "fresh-1");
  assert.equal(builds, 1);

  // Advance beyond SESSIONS_CACHE_TTL_MS (30s -> jump 10 minutes to be safe).
  nowMs += 10 * 60_000;

  const r3 = await h.call();
  assert.equal(r3.payload.stale, true, "expired fresh L1 must re-enter SWR");
  await waitForCondition(() => builds === 2, { label: "expired TTL rebuild #2 start" });
  assert.equal(builds, 2);

  const r4 = await waitForFresh(h);
  assert.equal(r4.payload.stale, undefined);
  assert.equal(r4.payload.sessions[0].session_id, "fresh-2");
});

test("refresh=1 waits for in-flight rebuild and returns fresh payload synchronously", async (t) => {
  let builds = 0;
  let releaseFirst;
  const firstPending = new Promise((resolve) => { releaseFirst = resolve; });
  const h = createHarness(t, {
    buildImpl: async ({ force } = {}) => {
      builds += 1;
      if (builds === 1) {
        await firstPending;
        return [makeSession("bg-1", 100)];
      }
      assert.equal(force, true);
      return [makeSession("forced-2", 200)];
    },
  });

  const r1 = await h.call();
  assert.equal(r1.payload.stale, true);
  await waitForCondition(() => builds === 1, { label: "background build #1 start" });
  assert.equal(builds, 1);

  const refreshPromise = h.call("?refresh=1");
  await flushTurns(2);
  assert.equal(builds, 1, "refresh=1 must wait for the in-flight rebuild before starting a forced scan");

  releaseFirst();
  const r2 = await refreshPromise;
  assert.equal(r2.payload.stale, undefined);
  assert.equal(r2.payload.sessions[0].session_id, "forced-2");
  assert.equal(builds, 2);
});
