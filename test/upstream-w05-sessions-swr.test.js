"use strict";

// W05 regression tests for Sessions stale-while-revalidate:
// - trusted snapshots return immediately with stale/refreshing flags;
// - concurrent requests share one background scan;
// - await_inflight joins the single-flight scan;
// - failed refreshes keep the last trusted snapshot;
// - a new snapshot invalidates all previously cached query views;
// - peekCachedSessionAnalytics reports metadata freshness without reading rows.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { setImmediate: yieldTurn } = require("node:timers/promises");

const analytics = require("../src/lib/session-analytics");
const disk = require("../src/lib/sessions-disk-cache");
const { createLocalApiHandler } = require("../src/lib/local-api");
const { withHome } = require("./helpers/with-home");

function responseRecorder() {
  const headers = {};
  const chunks = [];
  return {
    statusCode: 200,
    headers,
    destroyed: false,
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

test("sessions SWR serves trusted snapshot, single-flights rebuild, and await_inflight joins it", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tt-w05-swr-"));
  const original = {
    build: analytics.buildSessionAnalytics,
    list: analytics.listSessionsForBrowser,
    qoder: analytics.applyQoderSessionUsageEstimates,
    speed: analytics.applyWallClockSpeed,
    disk: disk.createSessionsDiskCache,
  };
  try {
    const snapshot = {
      schemaVersion: disk.SCHEMA_VERSION,
      savedAt: "2026-12-18T00:00:00.000Z",
      sessions: [{ session_id: "session-a" }],
    };
    let buildCalls = 0;
    let releaseBuild;
    const pendingBuild = new Promise((resolve) => { releaseBuild = resolve; });
    const saved = [];
    analytics.buildSessionAnalytics = async () => {
      buildCalls += 1;
      await pendingBuild;
      return [{ session_id: "session-a" }, { session_id: "session-b" }];
    };
    analytics.listSessionsForBrowser = (rows, options) => ({
      available: true,
      session_count: rows.length,
      returned_count: rows.length,
      sessions: rows,
      limit: options.limit,
    });
    analytics.applyQoderSessionUsageEstimates = () => {};
    analytics.applyWallClockSpeed = () => {};
    disk.createSessionsDiskCache = () => ({
      async load() { return snapshot; },
      async save(rows) { saved.push(rows); },
    });

    const handler = createLocalApiHandler({
      queuePath: path.join(root, "queue.jsonl"),
      trackerDataDir: root,
    });
    const call = makeCall(handler);

    const first = await call();
    assert.equal(first.res.statusCode, 200);
    assert.equal(first.body.stale, true);
    assert.equal(first.body.refreshing, true);
    assert.equal(first.body.asOf, snapshot.savedAt);
    assert.equal(first.body.returned_count, 1);
    await yieldTurn();

    const second = await call("?limit=1");
    assert.equal(second.body.stale, true);
    assert.equal(second.body.refreshing, true);
    await yieldTurn();
    assert.equal(buildCalls, 1, "concurrent stale requests must share one background scan");

    const waiting = call("?await_inflight=1");
    await yieldTurn();
    assert.equal(buildCalls, 1);
    releaseBuild();
    const fresh = (await waiting).body;
    assert.notEqual(fresh.stale, true);
    assert.notEqual(fresh.refreshing, true);
    assert.equal(fresh.returned_count, 2);
    assert.equal(buildCalls, 1);

    // After the snapshot revision advances, the old query view must reflect
    // the new snapshot rather than a cached stale view.
    const after = await call();
    assert.notEqual(after.body.stale, true);
    assert.notEqual(after.body.refreshing, true);
    assert.equal(after.body.returned_count, 2);
    assert.equal(buildCalls, 1);
    assert.deepEqual(saved.at(-1).map((row) => row.session_id), ["session-a", "session-b"]);
  } finally {
    analytics.buildSessionAnalytics = original.build;
    analytics.listSessionsForBrowser = original.list;
    analytics.applyQoderSessionUsageEstimates = original.qoder;
    analytics.applyWallClockSpeed = original.speed;
    disk.createSessionsDiskCache = original.disk;
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("failed explicit refresh keeps the last trusted disk snapshot visible", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tt-w05-refresh-fail-"));
  const original = {
    build: analytics.buildSessionAnalytics,
    list: analytics.listSessionsForBrowser,
    qoder: analytics.applyQoderSessionUsageEstimates,
    speed: analytics.applyWallClockSpeed,
    disk: disk.createSessionsDiskCache,
  };
  try {
    const snapshot = {
      schemaVersion: disk.SCHEMA_VERSION,
      savedAt: "2026-12-18T00:00:00.000Z",
      sessions: [{ session_id: "session-a" }],
    };
    let buildCalls = 0;
    analytics.buildSessionAnalytics = async () => {
      buildCalls += 1;
      throw new Error("disk scan failed");
    };
    analytics.listSessionsForBrowser = (rows) => ({
      available: true,
      session_count: rows.length,
      returned_count: rows.length,
      sessions: rows,
    });
    analytics.applyQoderSessionUsageEstimates = () => {};
    analytics.applyWallClockSpeed = () => {};
    disk.createSessionsDiskCache = () => ({
      async load() { return snapshot; },
      async save() {},
    });

    const handler = createLocalApiHandler({
      queuePath: path.join(root, "queue.jsonl"),
      trackerDataDir: root,
    });
    const call = makeCall(handler);
    const refresh = await call("?refresh=1");
    assert.equal(refresh.res.statusCode, 200);
    assert.equal(refresh.body.stale, true);
    assert.equal(refresh.body.refreshing, false);
    assert.equal(refresh.body.asOf, snapshot.savedAt);
    assert.equal(refresh.body.returned_count, 1);
    assert.equal(buildCalls, 1);

    const after = await call();
    assert.equal(after.res.statusCode, 200);
    assert.equal(after.body.stale, true);
    assert.equal(after.body.returned_count, 1, "failed refresh must not blank the trusted snapshot");
  } finally {
    analytics.buildSessionAnalytics = original.build;
    analytics.listSessionsForBrowser = original.list;
    analytics.applyQoderSessionUsageEstimates = original.qoder;
    analytics.applyWallClockSpeed = original.speed;
    disk.createSessionsDiskCache = original.disk;
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("peekCachedSessionAnalytics reports freshness from sidecar metadata and markers", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "tt-w05-peek-"));
  try {
    const sidecarPath = analytics.resolveSessionSidecarPath(home);
    const metaPath = `${sidecarPath}.meta.json`;
    fs.mkdirSync(path.dirname(sidecarPath), { recursive: true });
    fs.writeFileSync(sidecarPath, "", "utf8");
    const writeMeta = (checkedAt) => fs.writeFileSync(metaPath, JSON.stringify({
      version: analytics.SIDECAR_VERSION,
      signature: "sig",
      generated_at: checkedAt,
      checked_at: checkedAt,
      files: {},
    }), "utf8");

    writeMeta(new Date().toISOString());
    assert.deepEqual(analytics.peekCachedSessionAnalytics({ home, includeRows: false }), {
      rows: null,
      stale: false,
      refreshing: false,
    });
    assert.deepEqual(analytics.peekCachedSessionAnalytics({ home }), {
      rows: [],
      stale: false,
      refreshing: false,
    });

    writeMeta(new Date(Date.now() - 10 * 60_000).toISOString());
    const expired = analytics.peekCachedSessionAnalytics({ home, includeRows: false });
    assert.equal(expired.stale, true);
    assert.equal(expired.refreshing, true);

    writeMeta(new Date().toISOString());
    fs.writeFileSync(`${metaPath}.zcode-incomplete`, "{}\n", "utf8");
    const marked = analytics.peekCachedSessionAnalytics({ home, includeRows: false });
    assert.equal(marked.stale, true);

    fs.rmSync(`${metaPath}.zcode-incomplete`, { force: true });
    fs.writeFileSync(metaPath, "{not-json", "utf8");
    assert.equal(analytics.peekCachedSessionAnalytics({ home }), null);
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("session insights returns stale metadata first and await_inflight converges", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "tt-w05-insights-"));
  const restoreHome = withHome(home);
  const root = path.join(home, "tracker-root");
  fs.mkdirSync(root, { recursive: true });
  const originalBuild = analytics.buildSessionAnalytics;
  const originalDefaultBuild = analytics._defaultBuildSessionAnalytics;
  let buildCalls = 0;
  try {
    // Keep the handler on its default-build SWR path without scanning real data.
    analytics.buildSessionAnalytics = async () => {
      buildCalls += 1;
      return [];
    };
    analytics._defaultBuildSessionAnalytics = analytics.buildSessionAnalytics;
    const sidecarPath = analytics.resolveSessionSidecarPath(home);
    const metaPath = `${sidecarPath}.meta.json`;
    fs.mkdirSync(path.dirname(sidecarPath), { recursive: true });
    fs.writeFileSync(sidecarPath, "", "utf8");
    fs.writeFileSync(metaPath, JSON.stringify({
      version: analytics.SIDECAR_VERSION,
      signature: "stale-sig",
      generated_at: new Date(Date.now() - 10 * 60_000).toISOString(),
      checked_at: new Date(Date.now() - 10 * 60_000).toISOString(),
      files: {},
    }), "utf8");

    const handler = createLocalApiHandler({
      queuePath: path.join(root, "queue.jsonl"),
      trackerDataDir: root,
    });
    const insightsUrl = "http://localhost/functions/tokentracker-session-insights";
    const stale = await makeCall(handler, insightsUrl)();
    assert.equal(stale.res.statusCode, 200);
    assert.equal(stale.body.stale, true);
    assert.equal(stale.body.refreshing, true);

    const fresh = await makeCall(handler, insightsUrl)("?await_inflight=1");
    assert.equal(fresh.res.statusCode, 200);
    assert.equal(fresh.body.stale, undefined);
    assert.equal(fresh.body.refreshing, undefined);
    assert.ok(buildCalls >= 1);
  } finally {
    analytics.buildSessionAnalytics = originalBuild;
    analytics._defaultBuildSessionAnalytics = originalDefaultBuild;
    restoreHome();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});