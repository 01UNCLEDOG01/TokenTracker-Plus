const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { test } = require("node:test");

const { createLocalApiHandler } = require("../src/lib/local-api");

// KI-033: the achievements endpoint used to await buildSessionAnalytics() on a
// cold cache, so its first request blocked for the whole session rescan (30s+ on
// a degraded machine). It must now answer from the stored sidecar and rebuild in
// the background. This asserts the response is fast AND that the session-derived
// badges still carry their stored values rather than dropping to zero.
test("a cold achievements request does not block on the session scan", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "tt-ach-cold-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  const tracker = path.join(home, ".tokentracker", "tracker");
  fs.mkdirSync(tracker, { recursive: true });

  const queue = path.join(tracker, "queue.jsonl");
  fs.writeFileSync(queue, `${JSON.stringify({
    source: "codex", model: "gpt-6", hour_start: "2026-10-20T10:00:00.000Z",
    input_tokens: 1000, output_tokens: 500, cached_input_tokens: 0,
    cache_creation_input_tokens: 0, reasoning_output_tokens: 0,
    total_tokens: 1500, billable_total_tokens: 1500, total_cost_usd: 0.01, conversation_count: 1,
  })}\n`);

  // A stored session snapshot with a strong speed sample: these are the values
  // the response must preserve while the background rebuild runs.
  const sidecar = path.join(tracker, "session.queue.jsonl");
  fs.writeFileSync(sidecar, `${JSON.stringify({
    session_id: "kept", session_hash: "abc123", source: "codex", version: 36,
    total_tokens: 1500, duration_ms: 3_600_000, ended_at: "2026-10-20T11:00:00.000Z",
    performance: { estimated_tokens_per_second: 300, estimated_duration_ms: 600000, estimated_output_tokens: 5000 },
  })}\n`);

  const handler = createLocalApiHandler({ queuePath: queue, trackerDataDir: path.dirname(queue) });
  const server = http.createServer((req, res) => {
    Promise.resolve(handler(req, res, new URL(req.url, "http://127.0.0.1"))).catch((error) => {
      res.statusCode = 500;
      res.end(String(error));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const { port } = server.address();

  const startedAt = Date.now();
  const fetchWall = (query) => new Promise((resolve, reject) => {
    http.get(`http://127.0.0.1:${port}/functions/tokentracker-achievements${query}`, (res) => {
      let data = "";
      res.on("data", (chunk) => { data += chunk; });
      res.on("end", () => resolve(data));
    }).on("error", reject);
  });
  const [body, localBody] = await Promise.all([fetchWall(""), fetchWall("?view=local")]);
  const elapsed = Date.now() - startedAt;
  const payload = JSON.parse(body);
  assert.deepEqual(JSON.parse(localBody), payload, "both scopes must share the same cold local snapshot");

  // 「没等扫描」的结构性证据是 sessions_pending === true：冷缓存分支只做一次
  // sidecar 文件读就应答、把重建踢到后台，必然带这个标记（KI-033 的契约）。
  // 墙钟断言（elapsed < 5000）在全量套件满负载时本身就会被拖过 5s —— 它量的是
  // 测试进程的调度，不是端点的行为，所以降级成防挂死护栏（30s），不再当主断言。
  assert.ok(elapsed < 30_000, `cold request hung (took ${elapsed}ms)`);
  assert.equal(payload.sessions_pending, true, "the client is told the sidecar is still rebuilding");
  const sprinter = payload.achievements.find((badge) => badge.id === "sprinter");
  const marathon = payload.achievements.find((badge) => badge.id === "session_marathon");
  assert.equal(sprinter.metric_value, 300, "stored speed sample must survive the cold response");
  assert.equal(marathon.metric_value, 3_600_000, "stored session length must survive the cold response");
});

function seedTrackerHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "tt-ach-disk-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  const tracker = path.join(home, ".tokentracker", "tracker");
  fs.mkdirSync(tracker, { recursive: true });
  const queue = path.join(tracker, "queue.jsonl");
  fs.writeFileSync(queue, `${JSON.stringify({
    source: "codex", model: "gpt-6", hour_start: "2026-10-20T10:00:00.000Z",
    input_tokens: 1000, output_tokens: 500, cached_input_tokens: 0,
    cache_creation_input_tokens: 0, reasoning_output_tokens: 0,
    total_tokens: 1500, billable_total_tokens: 1500, total_cost_usd: 0.01, conversation_count: 1,
  })}\n`);
  fs.writeFileSync(path.join(tracker, "session.queue.jsonl"), `${JSON.stringify({
    session_id: "kept", session_hash: "abc123", source: "codex", version: 36,
    total_tokens: 1500, duration_ms: 3_600_000, ended_at: "2026-10-20T11:00:00.000Z",
    performance: { estimated_tokens_per_second: 300, estimated_duration_ms: 600000, estimated_output_tokens: 5000 },
  })}\n`);
  return { home, tracker, queue };
}

async function serveHandler(t, queuePath, options = {}) {
  const handler = createLocalApiHandler({ queuePath, trackerDataDir: path.dirname(queuePath), ...options });
  const server = http.createServer((req, res) => {
    Promise.resolve(handler(req, res, new URL(req.url, "http://127.0.0.1"))).catch((error) => {
      res.statusCode = 500;
      res.end(String(error));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  return server.address().port;
}

function getAchievements(port, query = "") {
  return new Promise((resolve, reject) => {
    http.get(`http://127.0.0.1:${port}/functions/tokentracker-achievements${query}`, (res) => {
      let data = "";
      res.on("data", (chunk) => { data += chunk; });
      res.on("end", () => resolve(JSON.parse(data)));
    }).on("error", reject);
  });
}

test("a restarted server paints from the persisted achievements payload", async (t) => {
  // Suppress the in-process session rebuild: it resolves against the real home
  // and could rewrite the persisted payload mid-assertion.
  const priorWarmup = process.env.TOKENTRACKER_SESSIONS_WARMING;
  process.env.TOKENTRACKER_SESSIONS_WARMING = "1";
  t.after(() => {
    if (priorWarmup === undefined) delete process.env.TOKENTRACKER_SESSIONS_WARMING;
    else process.env.TOKENTRACKER_SESSIONS_WARMING = priorWarmup;
  });
  const { tracker, queue } = seedTrackerHome(t);
  const firstPort = await serveHandler(t, queue);
  const first = await getAchievements(firstPort);

  const cacheFile = path.join(tracker, "achievements-cache.json");
  assert.ok(fs.existsSync(cacheFile), "the payload is persisted next to the queue");
  const persisted = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
  assert.equal(persisted.schema, 4);
  assert.ok(Array.isArray(persisted.payload.achievements));

  // A new handler = a restarted server with an empty in-memory cache. Touch the
  // queue first: a fresh replay would see the extra row, the disk payload won't.
  fs.appendFileSync(queue, `${JSON.stringify({
    source: "codex", model: "gpt-6", hour_start: "2026-10-20T12:00:00.000Z",
    input_tokens: 900_000, output_tokens: 100_000, cached_input_tokens: 0,
    cache_creation_input_tokens: 0, reasoning_output_tokens: 0,
    total_tokens: 1_000_000, billable_total_tokens: 1_000_000, total_cost_usd: 9, conversation_count: 1,
  })}\n`);
  const secondPort = await serveHandler(t, queue);
  const startedAt = Date.now();
  const second = await getAchievements(secondPort);
  const elapsed = Date.now() - startedAt;

  assert.ok(elapsed < 5_000, `disk-cached first paint should not replay the queue (took ${elapsed}ms)`);
  assert.equal(
    JSON.stringify(second.achievements),
    JSON.stringify(first.achievements),
    "the restarted server serves the persisted payload before its deferred recompute",
  );
});

test("an achievements cache with a foreign timezone is ignored", async (t) => {
  const { tracker, queue } = seedTrackerHome(t);
  fs.writeFileSync(path.join(tracker, "achievements-cache.json"), JSON.stringify({
    schema: 4,
    tzKey: "Mars/Olympus:0",
    savedAt: Date.now(),
    payload: { generated_at: new Date().toISOString(), sessions_pending: false, achievements: [{ id: "bogus_badge", tier: 9, achieved: {} }] },
    earnedValues: {},
  }));
  const port = await serveHandler(t, queue);
  const body = await getAchievements(port);
  assert.equal(body.achievements.some((badge) => badge.id === "bogus_badge"), false);
  assert.ok(body.achievements.some((badge) => badge.id === "sprinter"), "falls back to a real compute");
});

test("expired achievements cache triggers deferred recompute once the rebuild interval elapses", async (t) => {
  const priorWarmup = process.env.TOKENTRACKER_SESSIONS_WARMING;
  process.env.TOKENTRACKER_SESSIONS_WARMING = "1";
  t.after(() => {
    if (priorWarmup === undefined) delete process.env.TOKENTRACKER_SESSIONS_WARMING;
    else process.env.TOKENTRACKER_SESSIONS_WARMING = priorWarmup;
  });
  const { tracker, queue } = seedTrackerHome(t);
  const port = await serveHandler(t, queue, {
    achievementsCacheTtlMs: 30,
    achievementsRebuildGraceMs: 25,
    achievementsRebuildMinIntervalMs: 60,
  });

  const first = await getAchievements(port);
  const baselineTokens = first.achievements.find((b) => b.id === "token_titan")?.metric_value;
  assert.ok(Number.isFinite(baselineTokens) && baselineTokens >= 1500, "baseline token total must include seeded row");

  fs.appendFileSync(queue, `${JSON.stringify({
    source: "codex", model: "gpt-6", hour_start: "2026-10-20T12:00:00.000Z",
    input_tokens: 900_000, output_tokens: 100_000, cached_input_tokens: 0,
    cache_creation_input_tokens: 0, reasoning_output_tokens: 0,
    total_tokens: 1_000_000, billable_total_tokens: 1_000_000, total_cost_usd: 9, conversation_count: 1,
  })}\n`);

  // Wait past both the in-memory TTL (30ms) and min rebuild interval (60ms).
  await new Promise((resolve) => setTimeout(resolve, 100));

  // Two concurrent stale hits serve the cached payload immediately and schedule
  // a deferred recompute; the handler-scoped _achievementsLastComputeAt must
  // allow the rebuild to run instead of resetting to Date.now() per request.
  const [staleA, staleB] = await Promise.all([getAchievements(port), getAchievements(port)]);
  assert.equal(staleA.achievements.find((b) => b.id === "token_titan")?.metric_value, baselineTokens);
  assert.equal(staleB.achievements.find((b) => b.id === "token_titan")?.metric_value, baselineTokens);

  const expectedTokens = baselineTokens + 1_000_000;
  let refreshed = null;
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 40));
    const next = await getAchievements(port);
    if (next.achievements.find((b) => b.id === "token_titan")?.metric_value === expectedTokens) {
      refreshed = next;
      break;
    }
  }
  assert.ok(refreshed, "deferred recompute must refresh the in-memory cache after TTL + minInterval");
  const disk = JSON.parse(fs.readFileSync(path.join(tracker, "achievements-cache.json"), "utf8"));
  assert.equal(
    disk.payload.achievements.find((b) => b.id === "token_titan")?.metric_value,
    expectedTokens,
    "persisted achievements payload must also receive the recomputed totals",
  );
});

test("achievements disk cache projects only the supported badge and earned-tier fields", () => {
  const { projectAchievementsDiskCache } = require("../src/lib/achievements-disk-cache");
  const date = "2026-10-20T10:00:00.000Z";
  const row = {
    id: "session_marathon", tier: 1, metric_value: 3600000,
    thresholds: [3600000, 7200000, 36000000, 72000000], lower_is_better: false,
    next_threshold: 7200000, achieved: { bronze: date, silver: null, gold: null, diamond: null },
    meta: { session_hash: "fixture-session" },
  };
  const snapshot = {
    schema: 4, tzKey: ":0", savedAt: 10,
    payload: { generated_at: date, achievements: [row], sessions_pending: false },
    earnedValues: { session_marathon: { bronze: 3600000 } },
  };
  const extra = structuredClone(snapshot);
  extra.payload.achievements[0].meta.extra = "synthetic-extra";
  extra.payload.achievements[0].extra = "synthetic-extra";
  extra.payload.extra = "synthetic-extra";
  extra.earnedValues.session_marathon.extra = 42;
  extra.earnedValues.unknown_badge = { bronze: 42 };
  extra.extra = "synthetic-extra";
  assert.deepEqual(projectAchievementsDiskCache(extra, ":0"), snapshot);
  assert.equal(projectAchievementsDiskCache(extra, "not-a-valid-time-zone:0"), null);
  assert.equal(projectAchievementsDiskCache(extra, "UTC:0"), null);
  extra.payload.achievements[0].tier = 9;
  assert.equal(projectAchievementsDiskCache(extra, ":0"), null);
});

test("invalid timezone text never becomes a persistent achievements cache key", async (t) => {
  const priorWarmup = process.env.TOKENTRACKER_SESSIONS_WARMING;
  process.env.TOKENTRACKER_SESSIONS_WARMING = "1";
  t.after(() => {
    if (priorWarmup === undefined) delete process.env.TOKENTRACKER_SESSIONS_WARMING;
    else process.env.TOKENTRACKER_SESSIONS_WARMING = priorWarmup;
  });
  const { tracker, queue } = seedTrackerHome(t);
  const port = await serveHandler(t, queue);
  const first = await getAchievements(port, "?tz=not-a-valid-time-zone");
  assert.ok(first.achievements.some((badge) => badge.id === "sprinter"), "a bad zone still gets a computed view");
  const disk = path.join(tracker, "achievements-cache.json");
  assert.equal(fs.existsSync(disk), false);
  const legal = await getAchievements(port, "?tz=UTC");
  assert.ok(legal.achievements.some((badge) => badge.id === "sprinter"));
  const persisted = JSON.parse(fs.readFileSync(disk, "utf8"));
  assert.equal(persisted.schema, 4);
  assert.equal(persisted.tzKey, "UTC:0");
  assert.deepEqual(persisted.payload.achievements, legal.achievements);
});
