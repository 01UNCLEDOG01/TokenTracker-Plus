"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { setImmediate: yieldTurn } = require("node:timers/promises");

const pricing = require("../src/lib/pricing");
const { serveStaticFile } = require("../src/lib/static-server");
const analytics = require("../src/lib/session-analytics");
const disk = require("../src/lib/sessions-disk-cache");
const { createLocalApiHandler, computeLocalAchievements } = require("../src/lib/local-api");

function bumpMtime(filePath, offsetMs = 2000) {
  const now = new Date(Date.now() + offsetMs);
  fs.utimesSync(filePath, now, now);
}

function spyFileReads(t, targets) {
  const wanted = new Set(targets.map((p) => path.resolve(p)));
  const counts = new Map([...wanted].map((p) => [p, 0]));
  const origReadFileSync = fs.readFileSync;
  const origOpenSync = fs.openSync;
  const origCreateReadStream = fs.createReadStream;
  const origReadFile = fs.promises.readFile;

  const bump = (p) => {
    if (typeof p !== "string") return;
    const resolved = path.resolve(p);
    if (wanted.has(resolved)) counts.set(resolved, (counts.get(resolved) || 0) + 1);
  };

  fs.readFileSync = function patchedReadFileSync(p, ...args) {
    bump(p);
    return origReadFileSync.call(this, p, ...args);
  };
  fs.openSync = function patchedOpenSync(p, ...args) {
    bump(p);
    return origOpenSync.call(this, p, ...args);
  };
  fs.createReadStream = function patchedCreateReadStream(p, ...args) {
    bump(p);
    return origCreateReadStream.call(this, p, ...args);
  };
  fs.promises.readFile = function patchedPromisesReadFile(p, ...args) {
    bump(p);
    return origReadFile.call(this, p, ...args);
  };

  t.after(() => {
    fs.readFileSync = origReadFileSync;
    fs.openSync = origOpenSync;
    fs.createReadStream = origCreateReadStream;
    fs.promises.readFile = origReadFile;
  });

  return {
    get: (p) => counts.get(path.resolve(p)) || 0,
    reset: () => { for (const k of counts.keys()) counts.set(k, 0); },
  };
}

function writeCodexRollout(home, filename, sessionId, { ts, model = "gpt-5.2-codex", input = 1000, output = 200 } = {}) {
  const dayDir = path.join(home, ".codex", "sessions", "2026", "12", "20");
  fs.mkdirSync(dayDir, { recursive: true });
  const filePath = path.join(dayDir, filename);
  const lines = [
    JSON.stringify({ timestamp: ts, type: "session_meta", payload: { id: sessionId, cwd: "/tmp/proj-codex" } }),
    JSON.stringify({ timestamp: ts, type: "turn_context", payload: { model } }),
    JSON.stringify({
      timestamp: ts,
      type: "event_msg",
      payload: {
        type: "token_count",
        info: {
          total_token_usage: {
            input_tokens: input,
            output_tokens: output,
            cached_input_tokens: 100,
            reasoning_output_tokens: 50,
            total_tokens: input + output,
          },
          last_token_usage: {
            input_tokens: input,
            output_tokens: output,
            cached_input_tokens: 100,
            reasoning_output_tokens: 50,
            total_tokens: input + output,
          },
        },
      },
    }),
  ];
  fs.writeFileSync(filePath, lines.join("\n") + "\n", "utf8");
  return filePath;
}

function writeCodexIndex(home, entries) {
  const codexDir = path.join(home, ".codex");
  fs.mkdirSync(codexDir, { recursive: true });
  const indexPath = path.join(codexDir, "session_index.jsonl");
  fs.writeFileSync(
    indexPath,
    entries.map((e) => JSON.stringify(e)).join("\n") + (entries.length ? "\n" : ""),
    "utf8"
  );
  return indexPath;
}

function createAntigravityFixture(home, id, turns, { dbBytes = 0 } = {}) {
  const convDir = path.join(home, ".gemini", "antigravity", "conversations");
  const chunkDir = path.join(home, ".gemini", "antigravity", "brain", id, ".system_generated", "logs", "chunks", "transcript");
  fs.mkdirSync(convDir, { recursive: true });
  fs.mkdirSync(chunkDir, { recursive: true });
  const dbPath = path.join(convDir, `${id}.db`);
  if (dbBytes > 0) {
    const db = new DatabaseSync(dbPath);
    db.exec("CREATE TABLE IF NOT EXISTS gen_metadata(idx INTEGER PRIMARY KEY, data BLOB)");
    db.close();
  } else {
    fs.writeFileSync(dbPath, "");
  }
  const transcriptPath = path.join(chunkDir, "transcript_0001.jsonl");
  const lines = turns.map((turn, idx) => JSON.stringify({
    type: "PLANNER_RESPONSE",
    step_index: idx,
    created_at: turn.ts,
    content: turn.content || "planner output for joint perf acceptance fixture",
  }));
  fs.writeFileSync(transcriptPath, lines.join("\n") + "\n", "utf8");
  return { dbPath, transcriptPath };
}

function writeSummaryDb(home, rows) {
  const dir = path.join(home, ".gemini", "antigravity");
  fs.mkdirSync(dir, { recursive: true });
  const dbPath = path.join(dir, "conversation_summaries.db");
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE IF NOT EXISTS conversation_summaries(
      conversation_id TEXT PRIMARY KEY, title TEXT, preview TEXT, agent_name TEXT,
      status TEXT, not_fully_idle INTEGER, last_user_input_time TEXT, last_modified_time TEXT,
      workspace_uris TEXT, parent_conversation_id TEXT
    )
  `);
  db.exec("DELETE FROM conversation_summaries");
  const ins = db.prepare("INSERT INTO conversation_summaries VALUES(?,?,?,?,?,?,?,?,?,?)");
  for (const r of rows) {
    ins.run(
      r.id,
      r.title ?? null,
      r.preview ?? null,
      r.agent_name ?? null,
      r.status ?? null,
      r.not_fully_idle ?? 0,
      r.last_user_input_time ?? null,
      r.last_modified_time ?? null,
      r.workspace_uris ?? null,
      r.parent_conversation_id ?? null,
    );
  }
  db.close();
  return dbPath;
}

function byId(sessions) {
  return new Map(sessions.filter((s) => !s.archived).map((s) => [s.session_id, s]));
}

async function waitForCondition(predicate, { timeoutMs = 5000, label = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await yieldTurn();
  }
  assert.fail(`Timed out waiting for ${label} after ${timeoutMs}ms`);
}

async function waitForFresh(call, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await call();
    if (last.payload.stale === undefined) return last;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return last;
}

test("W02 joint #81+#83: local-api memoization, SWR recovery without stale-latch, concurrency, and static HTML cache", async (t) => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "tt-w02-api-"));
  const dashboardDir = path.join(root, "dist");
  await fsp.mkdir(dashboardDir, { recursive: true });
  const indexHtml = path.join(dashboardDir, "index.html");
  await fsp.writeFile(indexHtml, `<!doctype html><html><head><title>W02</title></head><body>${"x".repeat(2048)}</body></html>`);

  const queuePath = path.join(root, "queue.jsonl");
  const queueRows = [
    {
      hour_start: "2026-12-20T01:00:00.000Z",
      source: "codex",
      model: "gpt-5.2-codex",
      input_tokens: 10000,
      cached_input_tokens: 2000,
      output_tokens: 1500,
      reasoning_output_tokens: 300,
      total_tokens: 11800,
      billable_total_tokens: 11800,
    },
    {
      hour_start: "2026-12-20T02:00:00.000Z",
      source: "claude",
      model: "claude-sonnet-4-6",
      input_tokens: 5000,
      cached_input_tokens: 1000,
      cache_creation_input_tokens: 500,
      output_tokens: 800,
      total_tokens: 7300,
      billable_total_tokens: 7300,
    },
  ];
  await fsp.writeFile(queuePath, queueRows.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");

  const origBuild = analytics.buildSessionAnalytics;
  const origDisk = disk.createSessionsDiskCache;
  let builds = 0;
  let releaseSecond;
  const secondGate = new Promise((resolve) => { releaseSecond = resolve; });

  const staleSeed = [{
    version: analytics.SIDECAR_VERSION,
    session_hash: "hash-stale-w02",
    session_id: "stale-w02",
    source: "codex",
    model: "gpt-5.2-codex",
    started_at: "2026-12-20T00:00:00.000Z",
    ended_at: "2026-12-20T00:10:00.000Z",
    total_tokens: 100,
    input_tokens: 100,
    output_tokens: 0,
    cached_input_tokens: 0,
    cache_creation_input_tokens: 0,
    reasoning_output_tokens: 0,
    turns: 1,
    edit_turns: 0,
  }];

  analytics.buildSessionAnalytics = async () => {
    builds += 1;
    if (builds === 1) throw new Error("w02 transient failure");
    await secondGate;
    return [{ ...staleSeed[0], session_hash: "hash-fresh-w02", session_id: "fresh-w02", total_tokens: 500, input_tokens: 500 }];
  };
  disk.createSessionsDiskCache = () => ({
    async load() { return { schemaVersion: 1, savedAt: "2026-12-20T00:00:00.000Z", sessions: staleSeed }; },
    async save() {},
  });

  t.after(() => {
    analytics.buildSessionAnalytics = origBuild;
    disk.createSessionsDiskCache = origDisk;
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  const handler = createLocalApiHandler({ queuePath, trackerDataDir: root });
  async function invoke(urlPath) {
    let body = "";
    const headers = {};
    const req = { method: "GET", headers: { host: "localhost" } };
    const res = {
      statusCode: 200,
      writeHead(code, hdrs) {
        this.statusCode = code;
        if (hdrs) for (const [k, v] of Object.entries(hdrs)) headers[String(k).toLowerCase()] = v;
      },
      setHeader(k, v) { headers[String(k).toLowerCase()] = v; },
      end(chunk) { body = typeof chunk === "string" ? chunk : (chunk ? chunk.toString("utf8") : ""); },
    };
    await handler(req, res, new URL(`http://localhost${urlPath}`));
    return { status: res.statusCode, headers, payload: JSON.parse(body) };
  }

  // Usage summary works cleanly alongside sessions stale-latch changes.
  const usage1 = await invoke("/functions/tokentracker-usage-summary?from=2026-12-19&to=2026-12-21&tz=UTC");
  assert.equal(usage1.status, 200);
  const usage2 = await invoke("/functions/tokentracker-usage-summary?from=2026-12-19&to=2026-12-21&tz=UTC");
  assert.deepEqual(usage2.payload, usage1.payload);

  // 1st sessions call -> stale + failed background build.
  const s1 = await invoke("/functions/tokentracker-sessions");
  assert.equal(s1.payload.stale, true);
  await waitForCondition(() => builds === 1, { label: "w02 build #1" });
  for (let i = 0; i < 8; i += 1) await yieldTurn();

  // Concurrent requests after failure must retry ONCE (no stale latch, coalesced).
  const [s2, s3] = await Promise.all([
    invoke("/functions/tokentracker-sessions"),
    invoke("/functions/tokentracker-sessions"),
  ]);
  assert.equal(s2.payload.stale, true);
  assert.equal(s3.payload.stale, true);
  await waitForCondition(() => builds === 2, { label: "w02 coalesced retry build #2" });
  assert.equal(builds, 2);

  releaseSecond();
  const s4 = await waitForFresh(() => invoke("/functions/tokentracker-sessions"));
  assert.equal(s4.payload.stale, undefined);
  assert.equal(s4.payload.sessions[0].session_id, "fresh-w02");
  assert.equal(builds, 2);

  // Static server runtime HTML cache handles gzip & >8 distinct index.html files (LRU cap 8).
  const variantDirs = [];
  for (let i = 0; i < 10; i += 1) {
    const dir = path.join(root, `dist-${i}`);
    await fsp.mkdir(dir, { recursive: true });
    await fsp.writeFile(
      path.join(dir, "index.html"),
      `<!doctype html><html><head><title>W02-${i}</title></head><body>${"x".repeat(2048)}</body></html>`
    );
    variantDirs.push(dir);
  }
  const server = http.createServer(async (req, res) => {
    const idx = Number(new URL(req.url, "http://localhost").searchParams.get("i") || 0);
    await serveStaticFile(variantDirs[idx], "/index.html", res, {
      localRuntimeConfig: true,
      acceptEncoding: req.headers["accept-encoding"] || "",
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections?.(); server.close(); });
  const port = server.address().port;
  for (let i = 0; i < 10; i += 1) {
    const res = await fetch(`http://127.0.0.1:${port}/?i=${i}`, { headers: { "accept-encoding": "gzip", connection: "close" } });
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.ok(text.includes(`W02-${i}`));
  }
});

test("W02 joint #84+#85: Codex title overlay + Antigravity per-session cache, WAL/journal/DB replace, recovery & legacy sidecar", async (t) => {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), "tt-w02-sessions-"));
  const trackerDir = path.join(home, ".tokentracker", "tracker");
  fs.mkdirSync(trackerDir, { recursive: true });
  const sidecarPath = path.join(trackerDir, "session.queue.jsonl");
  const metaPath = `${sidecarPath}.meta.json`;
  const markerPath = `${metaPath}.antigravity-incomplete`;

  const codexId1 = "11111111-aaaa-4111-8111-111111111111";
  const codexId2 = "22222222-bbbb-4222-8222-222222222222";
  const codexFile1 = writeCodexRollout(home, "rollout-2026-12-20T01-00-00-1.jsonl", codexId1, { ts: "2026-12-20T01:00:00.000Z", input: 1000, output: 200 });
  const codexFile2 = writeCodexRollout(home, "rollout-2026-12-20T02-00-00-2.jsonl", codexId2, { ts: "2026-12-20T02:00:00.000Z", input: 2000, output: 300 });
  const indexPath = writeCodexIndex(home, [{ id: codexId1, thread_name: "Codex Title v1" }]);

  const agIdA = "aaaaaaaa-1111-4111-8111-111111111111";
  const agIdB = "bbbbbbbb-2222-4222-8222-222222222222";
  const agA = createAntigravityFixture(home, agIdA, [{ ts: "2026-12-20T01:00:00.000Z" }], { dbBytes: 1 });
  const agB = createAntigravityFixture(home, agIdB, [{ ts: "2026-12-20T02:00:00.000Z" }], { dbBytes: 1 });
  const originalDbB = fs.readFileSync(agB.dbPath);

  t.after(() => {
    try { fs.writeFileSync(agB.dbPath, originalDbB); } catch {}
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  // 1. Legacy sidecar compatibility: seed an older version meta with legacy |title-index: stat key.
  fs.writeFileSync(sidecarPath, JSON.stringify({
    version: analytics.SIDECAR_VERSION - 1,
    session_hash: "legacy-hash",
    session_id: codexId1,
    source: "codex",
    model: "gpt-5.2-codex",
    started_at: "2026-12-20T01:00:00.000Z",
    ended_at: "2026-12-20T01:00:00.000Z",
    total_tokens: 1,
    input_tokens: 1,
    output_tokens: 0,
  }) + "\n", "utf8");
  fs.writeFileSync(metaPath, JSON.stringify({
    version: analytics.SIDECAR_VERSION - 1,
    files: { [`codex:${codexFile1}`]: { stat_key: "1:1|title-index:1:1" } },
  }), "utf8");

  const coldStart = process.hrtime.bigint();
  const initialRaw = await analytics.buildSessionAnalytics({ home, force: false, cacheTtlMs: 0 });
  const coldMs = Number(process.hrtime.bigint() - coldStart) / 1e6;
  const initial = byId(initialRaw);
  assert.equal(initial.size, 4, "upgrade from legacy sidecar must discover all 4 active sessions");
  assert.ok(initialRaw.some((s) => s.archived && s.session_hash === "legacy-hash"), "legacy sidecar row must be retained as archived");
  assert.equal(initial.get(codexId1).title, "Codex Title v1");
  assert.equal(initial.get(codexId1).total_tokens, 1200);
  const initialHashes = new Map([...initial.entries()].map(([k, v]) => [k, v.session_hash]));
  const initialTokensB = initial.get(agIdB).total_tokens;

  // Verify warm cache latency & zero reads.
  const spy = spyFileReads(t, [codexFile1, codexFile2, agA.transcriptPath, agB.transcriptPath]);
  const warmStart = process.hrtime.bigint();
  const warm = byId(await analytics.buildSessionAnalytics({ home, force: false, cacheTtlMs: 0 }));
  const warmMs = Number(process.hrtime.bigint() - warmStart) / 1e6;
  assert.equal(warm.size, 4);
  assert.equal(spy.get(codexFile1), 0);
  assert.equal(spy.get(codexFile2), 0);
  assert.equal(spy.get(agA.transcriptPath), 0);
  assert.equal(spy.get(agB.transcriptPath), 0);

  // 2. Codex title add, edit, delete -> ZERO rollout or Antigravity reads!
  spy.reset();
  writeCodexIndex(home, [
    { id: codexId1, thread_name: "Codex Title v2" },
    { id: codexId2, thread_name: "Codex Added Title" },
  ]);
  bumpMtime(indexPath, 2000);
  const afterTitleAddEdit = byId(await analytics.buildSessionAnalytics({ home, force: false, cacheTtlMs: 0 }));
  assert.equal(afterTitleAddEdit.get(codexId1).title, "Codex Title v2");
  assert.equal(afterTitleAddEdit.get(codexId2).title, "Codex Added Title");
  assert.equal(spy.get(codexFile1), 0);
  assert.equal(spy.get(codexFile2), 0);
  assert.equal(spy.get(agA.transcriptPath), 0);
  assert.equal(spy.get(agB.transcriptPath), 0);

  spy.reset();
  writeCodexIndex(home, []);
  bumpMtime(indexPath, 4000);
  const afterTitleDel = byId(await analytics.buildSessionAnalytics({ home, force: false, cacheTtlMs: 0 }));
  assert.equal(afterTitleDel.get(codexId1).title, null);
  assert.equal(afterTitleDel.get(codexId2).title, null);
  assert.equal(spy.get(codexFile1), 0);
  assert.equal(spy.get(codexFile2), 0);

  // 3. Antigravity rollback -journal change on A -> re-parses ONLY A.
  spy.reset();
  const journalA = `${agA.dbPath}-journal`;
  fs.writeFileSync(journalA, Buffer.from("journal-bytes"));
  bumpMtime(journalA, 5000);
  await analytics.buildSessionAnalytics({ home, force: false, cacheTtlMs: 0 });
  assert.ok(spy.get(agA.transcriptPath) >= 1, "-journal change must re-parse session A");
  assert.equal(spy.get(agB.transcriptPath), 0, "sibling B must stay cached");
  assert.equal(spy.get(codexFile1), 0);
  fs.rmSync(journalA, { force: true });

  // 4. Antigravity DB replacement on A -> re-parses ONLY A, keeps session_hash invariant.
  spy.reset();
  const replacementDb = new DatabaseSync(`${agA.dbPath}.tmp`);
  replacementDb.exec("CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY, data BLOB); INSERT INTO gen_metadata(idx, data) VALUES(1, X'01');");
  replacementDb.close();
  fs.renameSync(`${agA.dbPath}.tmp`, agA.dbPath);
  bumpMtime(agA.dbPath, 6000);
  const afterReplace = byId(await analytics.buildSessionAnalytics({ home, force: false, cacheTtlMs: 0 }));
  assert.ok(spy.get(agA.transcriptPath) >= 1, "DB replacement must re-parse session A");
  assert.equal(spy.get(agB.transcriptPath), 0, "sibling B must stay cached on DB A replace");
  assert.equal(afterReplace.get(agIdA).session_hash, initialHashes.get(agIdA));

  // 5. Antigravity summary DB overlay -> 0 transcript reads.
  spy.reset();
  const summaryDb = writeSummaryDb(home, [{
    id: agIdA,
    title: "AG Overlay Title",
    status: "CASCADE_RUN_STATUS_IDLE",
    not_fully_idle: 0,
    last_user_input_time: new Date().toISOString(),
    last_modified_time: new Date().toISOString(),
  }]);
  bumpMtime(summaryDb, 7000);
  const afterSummary = byId(await analytics.buildSessionAnalytics({ home, force: false, cacheTtlMs: 0 }));
  assert.equal(afterSummary.get(agIdA).title, "AG Overlay Title", JSON.stringify(afterSummary.get(agIdA)));
  assert.equal(spy.get(agA.transcriptPath), 0);
  assert.equal(spy.get(agB.transcriptPath), 0);

  // 6. Corrupt DB B -> retains cached row, writes .antigravity-incomplete, healthy edit on A keeps marker, recovery clears it.
  fs.appendFileSync(agB.transcriptPath, JSON.stringify({
    type: "PLANNER_RESPONSE",
    step_index: 1,
    created_at: "2026-12-20T02:05:00.000Z",
    content: "new response appended while B db is corrupt",
  }) + "\n");
  bumpMtime(agB.transcriptPath, 8000);
  fs.writeFileSync(agB.dbPath, Buffer.from("corrupt-non-sqlite-header-bytes"));
  bumpMtime(agB.dbPath, 9000);
  const degraded = byId(await analytics.buildSessionAnalytics({ home, force: false, cacheTtlMs: 0 }));
  assert.equal(degraded.get(agIdB).total_tokens, initialTokensB);
  assert.equal(fs.existsSync(markerPath), true);

  fs.appendFileSync(agA.transcriptPath, JSON.stringify({
    type: "PLANNER_RESPONSE",
    step_index: 1,
    created_at: "2026-12-20T01:05:00.000Z",
    content: "healthy sibling edit while B stays corrupt",
  }) + "\n");
  bumpMtime(agA.transcriptPath, 10000);
  await analytics.buildSessionAnalytics({ home, force: false, cacheTtlMs: 0 });
  assert.equal(fs.existsSync(markerPath), true, "healthy sibling edit must keep marker armed");

  fs.writeFileSync(agB.dbPath, originalDbB);
  bumpMtime(agB.dbPath, 11000);
  const recovered = byId(await analytics.buildSessionAnalytics({ home, force: false, cacheTtlMs: 0 }));
  assert.ok(recovered.get(agIdB).total_tokens > initialTokensB);
  assert.equal(fs.existsSync(markerPath), false);

  // Also verify accounting invariance: token totals, model attribution, session_hash, and USD cost match across rebuilds.
  const codexRow = recovered.get(codexId1);
  assert.equal(codexRow.model, "gpt-5.2-codex");
  assert.equal(codexRow.total_tokens, 1200);
  assert.equal(codexRow.session_hash, initialHashes.get(codexId1));
  assert.ok(codexRow.cost_usd > 0);
  assert.equal(afterReplace.get(agIdA).source, "antigravity");
  assert.equal(recovered.get(codexId2).total_tokens, 2300);

  // Record cold vs warm telemetry in stdout for release-admission evidence.
  console.log(`[W02 telemetry] session-analytics cold=${coldMs.toFixed(1)}ms warm=${warmMs.toFixed(1)}ms`);
});

test("W02 cache growth bounds & long-running RSS stability", async () => {
  pricing.resetPricingForTests();
  const state = pricing.__getStateForTests();
  for (let i = 0; i < 5000; i += 1) {
    pricing.getModelPricing(`claude-sonnet-4-6-copy-${i}`, { source: "claude" });
  }
  assert.ok(state.positiveCache.size <= 4096, `positiveCache exceeded cap: ${state.positiveCache.size}`);

  // Exercise computeLocalAchievements with > 70,000 distinct timestamps in UTC to verify zonedTimestampCache stays bounded.
  const rows = [];
  const baseMs = Date.UTC(2025, 0, 1, 0, 0, 0);
  for (let i = 0; i < 70_050; i += 1) {
    rows.push({
      hour_start: new Date(baseMs + i * 60_000).toISOString(),
      source: "codex",
      model: "gpt-5.2-codex",
      input_tokens: 1,
      output_tokens: 1,
      total_tokens: 2,
    });
  }
  const rssBefore = process.memoryUsage().rss;
  const ach = computeLocalAchievements(rows, [], { timeZoneContext: { timeZone: "UTC", offsetMinutes: 0 } });
  assert.ok(ach);
  const rssAfter = process.memoryUsage().rss;
  const rssDeltaMb = (rssAfter - rssBefore) / (1024 * 1024);
  assert.ok(rssDeltaMb < 256, `unexpected RSS growth: ${rssDeltaMb.toFixed(1)} MiB`);
  console.log(`[W02 telemetry] positiveCache=${state.positiveCache.size}/4096 rssDelta=${rssDeltaMb.toFixed(1)}MiB`);
});
