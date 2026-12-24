"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { DatabaseSync } = require("node:sqlite");

const { buildSessionAnalytics } = require("../src/lib/session-analytics");

function createAntigravityFixture(home, uuid, lines, { dbBytes = 0 } = {}) {
  const root = path.join(home, ".gemini", "antigravity");
  const logsDir = path.join(root, "brain", uuid, ".system_generated", "logs");
  fs.mkdirSync(logsDir, { recursive: true });
  const transcriptPath = path.join(logsDir, "transcript.jsonl");
  const content = lines.map((line, i) => JSON.stringify({
    type: "PLANNER_RESPONSE",
    step_index: i,
    created_at: line.ts,
    content: line.content || `planner response chunk ${i} with enough tokens for counting in session analytics`,
  })).join("\n") + "\n";
  fs.writeFileSync(transcriptPath, content, "utf8");

  const conversationsDir = path.join(root, "conversations");
  fs.mkdirSync(conversationsDir, { recursive: true });
  const dbPath = path.join(conversationsDir, `${uuid}.db`);
  if (dbBytes > 0) {
    const db = new DatabaseSync(dbPath);
    db.exec("CREATE TABLE IF NOT EXISTS gen_metadata(idx INTEGER PRIMARY KEY, data BLOB)");
    db.close();
  } else {
    fs.writeFileSync(dbPath, "");
  }
  return { root, transcriptPath, dbPath };
}

function writeSummaryDb(home, rows) {
  const summaryDb = path.join(home, ".gemini", "antigravity", "conversation_summaries.db");
  fs.mkdirSync(path.dirname(summaryDb), { recursive: true });
  const db = new DatabaseSync(summaryDb);
  db.exec(`CREATE TABLE IF NOT EXISTS conversation_summaries(
    conversation_id TEXT PRIMARY KEY, title TEXT, preview TEXT, agent_name TEXT,
    status TEXT, not_fully_idle INTEGER, last_user_input_time TEXT, last_modified_time TEXT,
    workspace_uris TEXT, parent_conversation_id TEXT
  )`);
  db.exec("DELETE FROM conversation_summaries");
  const stmt = db.prepare("INSERT INTO conversation_summaries VALUES(?,?,?,?,?,?,?,?,?,?)");
  for (const row of rows) {
    stmt.run(
      row.id,
      row.title ?? null,
      row.preview ?? null,
      row.agent_name ?? null,
      row.status ?? null,
      row.not_fully_idle ?? 0,
      row.last_user_input_time ?? null,
      row.last_modified_time ?? null,
      row.workspace_uris ?? null,
      row.parent_conversation_id ?? null,
    );
  }
  db.close();
  return summaryDb;
}

function spyFileReads(t, targets) {
  const targetSet = new Set(targets.map((p) => path.resolve(p)));
  const counts = new Map(targets.map((p) => [path.resolve(p), 0]));
  const bump = (target) => {
    const resolved = path.resolve(String(target));
    if (targetSet.has(resolved)) counts.set(resolved, (counts.get(resolved) || 0) + 1);
  };
  const origReadFileSync = fs.readFileSync;
  const origFspReadFile = fsp.readFile;
  t.mock.method(fs, "readFileSync", function (target, ...args) {
    bump(target);
    return origReadFileSync.call(this, target, ...args);
  });
  t.mock.method(fsp, "readFile", function (target, ...args) {
    bump(target);
    return origFspReadFile.call(this, target, ...args);
  });
  return {
    reset() { for (const k of counts.keys()) counts.set(k, 0); },
    get(p) { return counts.get(path.resolve(p)) || 0; },
  };
}

function bumpMtime(filePath, deltaMs = 2000) {
  const st = fs.statSync(filePath);
  const next = new Date(st.mtimeMs + deltaMs);
  fs.utimesSync(filePath, next, next);
}

function byId(rows) {
  return new Map(rows.map((r) => [r.session_id, r]));
}

test("Antigravity per-session cache tracks transcripts, non-empty WAL, 0-byte WAL stability, and summary overlay", async (t) => {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), "tt-ag-cache-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));

  const idA = "aaaaaaaa-1111-4111-8111-111111111111";
  const idB = "bbbbbbbb-2222-4222-8222-222222222222";
  const fixA = createAntigravityFixture(home, idA, [{ ts: "2026-12-20T01:00:00.000Z" }], { dbBytes: 1 });
  const fixB = createAntigravityFixture(home, idB, [{ ts: "2026-12-20T02:00:00.000Z" }], { dbBytes: 1 });
  // Put B in WAL mode so a real non-empty -wal survives readOnly scans.
  const walInitDb = new DatabaseSync(fixB.dbPath);
  walInitDb.exec("PRAGMA journal_mode=WAL;");
  walInitDb.close();
  const nowIso = new Date().toISOString();
  const summaryDb = writeSummaryDb(home, [
    { id: idA, title: "Title A v1", status: "CASCADE_RUN_STATUS_IDLE", not_fully_idle: 0, last_user_input_time: nowIso, last_modified_time: nowIso },
  ]);

  const initial = byId(await buildSessionAnalytics({ home, force: false, cacheTtlMs: 0 }));
  assert.equal(initial.get(idA).title, "Title A v1");
  assert.ok(initial.get(idA).total_tokens > 0);
  const initialTokensB = initial.get(idB).total_tokens;

  const spy = spyFileReads(t, [fixA.transcriptPath, fixB.transcriptPath]);

  // 1. Adding a 0-byte -wal file beside A (non-WAL DB, zero -shm churn) must NOT invalidate or re-parse A.
  const walA = `${fixA.dbPath}-wal`;
  fs.writeFileSync(walA, "");
  bumpMtime(walA, 5000);
  await buildSessionAnalytics({ home, force: false, cacheTtlMs: 0 });
  assert.equal(spy.get(fixA.transcriptPath), 0, "0-byte -wal must not trigger re-parse");
  assert.equal(spy.get(fixB.transcriptPath), 0);

  // 2. Updating A's transcript re-parses ONLY A; B stays cached.
  spy.reset();
  fs.appendFileSync(fixA.transcriptPath, JSON.stringify({
    type: "PLANNER_RESPONSE",
    step_index: 1,
    created_at: "2026-12-20T01:10:00.000Z",
    content: "additional planner response appended to session A so whole-build signature and session A tokens increase",
  }) + "\n");
  bumpMtime(fixA.transcriptPath, 3000);
  const afterA = byId(await buildSessionAnalytics({ home, force: false, cacheTtlMs: 0 }));
  assert.ok(afterA.get(idA).total_tokens > initial.get(idA).total_tokens, "session A update must be detected by filesSignature");
  assert.equal(afterA.get(idB).total_tokens, initialTokensB);
  assert.ok(spy.get(fixA.transcriptPath) >= 1, "modified session A must be re-read");
  assert.equal(spy.get(fixB.transcriptPath), 0, "unchanged session B must stay cached");

  // 3. Writing a real live SQLite WAL frame to B (keeping reader open so -wal stays active) re-parses ONLY B.
  spy.reset();
  const walB = `${fixB.dbPath}-wal`;
  const walReader = new DatabaseSync(fixB.dbPath, { readOnly: true });
  try {
    walReader.prepare("SELECT count(*) FROM gen_metadata").get();
    const walWriteDb = new DatabaseSync(fixB.dbPath);
    walWriteDb.exec("PRAGMA wal_autocheckpoint=0; INSERT INTO gen_metadata(idx, data) VALUES(1, X'01');");
    walWriteDb.close();
    assert.ok(fs.existsSync(walB) && fs.statSync(walB).size > 0, "expected real non-empty -wal file for B");
    await buildSessionAnalytics({ home, force: false, cacheTtlMs: 0 });
    assert.equal(spy.get(fixA.transcriptPath), 0, "session A must stay cached when only B's -wal changed");
    assert.ok(spy.get(fixB.transcriptPath) >= 1, "session B must re-parse when non-empty -wal changes");
  } finally {
    try { walReader.close(); } catch {}
  }

  // 4. Updating conversation_summaries.db overlays title/live_status with 0 transcript re-reads.
  spy.reset();
  const nextIso = new Date(Date.now() + 1000).toISOString();
  writeSummaryDb(home, [
    { id: idA, title: "Title A v2", status: "CASCADE_RUN_STATUS_RUNNING", not_fully_idle: 1, last_user_input_time: nextIso, last_modified_time: nextIso },
  ]);
  bumpMtime(summaryDb, 4000);
  const overlaid = byId(await buildSessionAnalytics({ home, force: false, cacheTtlMs: 0 }));
  assert.equal(overlaid.get(idA).title, "Title A v2");
  assert.equal(overlaid.get(idA).live_status, "running");
  assert.equal(spy.get(fixA.transcriptPath), 0, "summary overlay must not re-read transcript A");
  assert.equal(spy.get(fixB.transcriptPath), 0, "summary overlay must not re-read transcript B");
});

test("Antigravity unreadable non-empty DB retains cached row, writes .antigravity-incomplete, and recovers", async (t) => {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), "tt-ag-incomplete-"));
  const idA = "cccccccc-3333-4333-8333-333333333333";
  const idB = "dddddddd-4444-4444-8444-444444444444";
  const fixA = createAntigravityFixture(home, idA, [{ ts: "2026-12-20T01:00:00.000Z" }], { dbBytes: 1 });
  const fixB = createAntigravityFixture(home, idB, [{ ts: "2026-12-20T02:00:00.000Z" }], { dbBytes: 1 });
  const originalDbB = fs.readFileSync(fixB.dbPath);
  const markerPath = path.join(home, ".tokentracker", "tracker", "session.queue.jsonl.meta.json.antigravity-incomplete");

  t.after(() => {
    try { fs.writeFileSync(fixB.dbPath, originalDbB); } catch {}
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  const initial = byId(await buildSessionAnalytics({ home, force: false, cacheTtlMs: 0 }));
  assert.ok(initial.get(idA));
  assert.ok(initial.get(idB));
  const initialTokensB = initial.get(idB).total_tokens;
  assert.equal(fs.existsSync(markerPath), false);

  const spy = spyFileReads(t, [fixA.transcriptPath, fixB.transcriptPath]);

  // Make session B's transcript change while DB B is unreadable/corrupt (cross-platform: fails SQLite open on Windows & POSIX).
  fs.appendFileSync(fixB.transcriptPath, JSON.stringify({
    type: "PLANNER_RESPONSE",
    step_index: 1,
    created_at: "2026-12-20T02:10:00.000Z",
    content: "new response written while db B is temporarily locked or unreadable",
  }) + "\n");
  bumpMtime(fixB.transcriptPath, 3000);
  fs.writeFileSync(fixB.dbPath, Buffer.from("not-a-valid-sqlite-database-file-header"));
  bumpMtime(fixB.dbPath, 4000);

  const degraded = await buildSessionAnalytics({ home, force: false, cacheTtlMs: 0 });
  const degradedMap = byId(degraded);
  assert.ok(degradedMap.get(idB), "failed session B must retain its previous complete row");
  assert.equal(degradedMap.get(idB).total_tokens, initialTokensB, "must not overwrite with partial degraded row");
  assert.equal(spy.get(fixA.transcriptPath), 0, "healthy session A must still reuse its cache");
  assert.equal(fs.existsSync(markerPath), true, ".antigravity-incomplete marker must be written");

  // Restore DB B readability -> next build retries B, picks up new tokens, and clears marker.
  fs.writeFileSync(fixB.dbPath, originalDbB);
  bumpMtime(fixB.dbPath, 5000);
  const recovered = byId(await buildSessionAnalytics({ home, force: false, cacheTtlMs: 0 }));
  assert.ok(recovered.get(idB).total_tokens > initialTokensB, "recovered session B must re-scan new transcript");
  assert.equal(fs.existsSync(markerPath), false, ".antigravity-incomplete marker must clear on recovery");
});

test("Antigravity failed_keys keep marker alive across healthy sibling edits and schema-less DBs do not falsely arm it", async (t) => {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), "tt-ag-failed-keys-"));
  const idA = "eeeeeeee-5555-4555-8555-555555555555";
  const idB = "ffffffff-6666-4666-8666-666666666666";
  const fixA = createAntigravityFixture(home, idA, [{ ts: "2026-12-20T01:00:00.000Z" }], { dbBytes: 1 });
  const fixB = createAntigravityFixture(home, idB, [{ ts: "2026-12-20T02:00:00.000Z" }], { dbBytes: 1 });
  const originalDbB = fs.readFileSync(fixB.dbPath);
  // Create a valid non-empty SQLite DB WITHOUT gen_metadata table.
  const idSchemaLess = "12121212-7777-4777-8777-777777777777";
  const fixC = createAntigravityFixture(home, idSchemaLess, [{ ts: "2026-12-20T03:00:00.000Z" }]);
  const emptySchemaDb = new DatabaseSync(fixC.dbPath);
  emptySchemaDb.exec("CREATE TABLE unrelated(id INTEGER PRIMARY KEY)");
  emptySchemaDb.close();

  const markerPath = path.join(home, ".tokentracker", "tracker", "session.queue.jsonl.meta.json.antigravity-incomplete");
  t.after(() => {
    try { fs.writeFileSync(fixB.dbPath, originalDbB); } catch {}
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  // Initial clean build: schema-less DB C must NOT arm .antigravity-incomplete.
  const initial = byId(await buildSessionAnalytics({ home, force: false, cacheTtlMs: 0 }));
  assert.ok(initial.get(idSchemaLess));
  assert.equal(fs.existsSync(markerPath), false, "valid DB lacking gen_metadata must not arm .antigravity-incomplete");

  // Corrupt DB B without editing B's transcript, run forced build -> B fails and records failed_keys.
  fs.writeFileSync(fixB.dbPath, Buffer.from("not-a-valid-sqlite-database-file-header"));
  bumpMtime(fixB.dbPath, 4000);
  await buildSessionAnalytics({ home, force: true, cacheTtlMs: 0 });
  assert.equal(fs.existsSync(markerPath), true);
  const marker1 = JSON.parse(fs.readFileSync(markerPath, "utf8"));
  assert.equal(marker1.failed_keys.length, 1);

  // Edit healthy sibling A while B stays unreadable -> marker MUST remain present!
  fs.appendFileSync(fixA.transcriptPath, JSON.stringify({
    type: "PLANNER_RESPONSE",
    step_index: 1,
    created_at: "2026-12-20T01:10:00.000Z",
    content: "unrelated update to healthy sibling session A while B remains unreadable",
  }) + "\n");
  bumpMtime(fixA.transcriptPath, 3000);
  await buildSessionAnalytics({ home, force: false, cacheTtlMs: 0 });
  assert.equal(fs.existsSync(markerPath), true, "healthy sibling A rescan must NOT clear B's incomplete marker");

  // Restore DB B -> next build retries B via failed_keys and clears the marker.
  fs.writeFileSync(fixB.dbPath, originalDbB);
  bumpMtime(fixB.dbPath, 5000);
  await buildSessionAnalytics({ home, force: false, cacheTtlMs: 0 });
  assert.equal(fs.existsSync(markerPath), false, "marker must clear once failed key B succeeds");
});

test("Antigravity POSIX chmod 000 DB retains cached row and recovers when readable", { skip: process.platform === "win32" || (process.getuid && process.getuid() === 0) }, async (t) => {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), "tt-ag-chmod-"));
  const idA = "23232323-8888-4888-8888-888888888888";
  const fixA = createAntigravityFixture(home, idA, [{ ts: "2026-12-20T01:00:00.000Z" }], { dbBytes: 1 });
  const markerPath = path.join(home, ".tokentracker", "tracker", "session.queue.jsonl.meta.json.antigravity-incomplete");
  t.after(() => {
    try { fs.chmodSync(fixA.dbPath, 0o600); } catch {}
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  const initial = byId(await buildSessionAnalytics({ home, force: false, cacheTtlMs: 0 }));
  const initialTokens = initial.get(idA).total_tokens;
  assert.equal(fs.existsSync(markerPath), false);

  fs.chmodSync(fixA.dbPath, 0o000);
  const degraded = byId(await buildSessionAnalytics({ home, force: true, cacheTtlMs: 0 }));
  assert.equal(degraded.get(idA).total_tokens, initialTokens);
  assert.equal(fs.existsSync(markerPath), true);

  fs.chmodSync(fixA.dbPath, 0o600);
  await buildSessionAnalytics({ home, force: false, cacheTtlMs: 0 });
  assert.equal(fs.existsSync(markerPath), false);
});
