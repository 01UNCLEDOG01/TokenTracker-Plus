"use strict";

// W03 regression tests for SQLite cache correctness (TT #1291 / TM #2101):
// - SQLite -shm read marks and empty 0-byte -wal timestamp churn must not
//   invalidate fingerprints or session-analytics cache entries.
// - Real database writes (insert/update/delete/checkpoint) must still change
//   fingerprints and trigger a refresh.
// - A read-only scan that materializes -shm + a 0-byte -wal must not create a
//   self-invalidating cache loop.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

let DatabaseSync = null;
try {
  ({ DatabaseSync } = require("node:sqlite"));
} catch (_e) { /* Node < 22.5 skips the SQLite-backed cases */ }

const {
  buildSessionAnalytics,
  resolveSessionSidecarPath,
  analyticsEntryStatKey,
} = require("../src/lib/session-analytics");
const {
  sqliteSidecarFingerprint,
  sameSqliteFingerprint,
} = require("../src/lib/rollout/core/sqlite");

const sqliteTest = DatabaseSync ? test : test.skip;
const T0 = Date.UTC(2026, 9, 8, 10, 0, 0);

function makeWritableDb(t, sql) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-w03-sqlite-"));
  const dbPath = path.join(dir, "store.db");
  const db = new DatabaseSync(dbPath);
  db.exec(sql);
  return { dir, dbPath, db };
}

function touchFuture(filePath, seconds) {
  const stamp = new Date(Date.now() + seconds * 1000);
  fs.utimesSync(filePath, stamp, stamp);
}

sqliteTest("sqliteSidecarFingerprint ignores -shm and empty-WAL churn but tracks real database writes", (t) => {
  const { dir, dbPath, db } = makeWritableDb(t, `
    PRAGMA journal_mode=WAL;
    CREATE TABLE items (id INTEGER PRIMARY KEY, value TEXT);
    INSERT INTO items VALUES (1, 'a');
    PRAGMA wal_checkpoint(TRUNCATE);
  `);
  db.close();

  // A read-only connection materializes a valid -shm and a 0-byte -wal.
  const reader = new DatabaseSync(dbPath);
  t.after(() => {
    try { reader.close(); } catch (_e) {}
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  assert.deepEqual(reader.prepare("SELECT count(*) AS n FROM items").get().n ? [1] : [], [1]);
  assert.equal(fs.existsSync(`${dbPath}-shm`), true, "read-only WAL open creates -shm");
  assert.equal(fs.existsSync(`${dbPath}-wal`), true, "read-only WAL open creates -wal");
  assert.equal(fs.statSync(`${dbPath}-wal`).size, 0, "fresh read-only sidecar -wal is empty");

  const baseFingerprint = sqliteSidecarFingerprint(dbPath);
  assert.equal(Object.prototype.hasOwnProperty.call(baseFingerprint, "-shm"), false, "-shm is reader bookkeeping only");
  assert.equal(Object.prototype.hasOwnProperty.call(baseFingerprint, "-wal"), false, "0-byte -wal is equivalent to absent");

  const baseKey = analyticsEntryStatKey("opencode", dbPath);
  const baseZcodeKey = analyticsEntryStatKey("zcode", dbPath);
  assert.ok(baseKey);
  assert.ok(baseZcodeKey);

  // Sidecar timestamp churn (reader marks / empty WAL) must not invalidate.
  touchFuture(`${dbPath}-shm`, 5);
  touchFuture(`${dbPath}-wal`, 10);
  const churned = sqliteSidecarFingerprint(dbPath);
  assert.equal(sameSqliteFingerprint(churned, baseFingerprint), true);
  assert.equal(analyticsEntryStatKey("opencode", dbPath), baseKey);
  assert.equal(analyticsEntryStatKey("zcode", dbPath), baseZcodeKey);

  // A real WAL write (insert) must be detected.
  reader.prepare("INSERT INTO items VALUES (2, 'two')").run();
  assert.ok(fs.statSync(`${dbPath}-wal`).size > 0, "write leaves frames in -wal");
  const afterInsert = sqliteSidecarFingerprint(dbPath);
  assert.equal(sameSqliteFingerprint(afterInsert, churned), false, "insert changes the fingerprint");
  const insertKey = analyticsEntryStatKey("opencode", dbPath);
  assert.notEqual(insertKey, baseKey, "insert changes the session cache key");

  // An update with a different payload size must be detected too.
  reader.prepare("UPDATE items SET value = 'two-longer-payload' WHERE id = 2").run();
  const afterUpdate = sqliteSidecarFingerprint(dbPath);
  assert.equal(sameSqliteFingerprint(afterUpdate, afterInsert), false, "update changes the fingerprint");
  const updateKey = analyticsEntryStatKey("opencode", dbPath);
  assert.notEqual(updateKey, insertKey, "update changes the session cache key");

  // A delete is a real change as well.
  reader.prepare("DELETE FROM items WHERE id = 2").run();
  const afterDelete = sqliteSidecarFingerprint(dbPath);
  assert.equal(sameSqliteFingerprint(afterDelete, afterUpdate), false, "delete changes the fingerprint");
  const deleteKey = analyticsEntryStatKey("opencode", dbPath);
  assert.notEqual(deleteKey, updateKey, "delete changes the session cache key");

  // Checkpoint truncates the WAL (back to 0 bytes / absent) and rewrites DB.
  const beforeCheckpoint = sqliteSidecarFingerprint(dbPath);
  reader.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  const afterCheckpoint = sqliteSidecarFingerprint(dbPath);
  assert.equal(sameSqliteFingerprint(afterCheckpoint, beforeCheckpoint), false, "checkpoint changes the fingerprint");
  assert.notEqual(analyticsEntryStatKey("opencode", dbPath), deleteKey, "checkpoint changes the session cache key");

  // Non-empty WAL timestamp change must still invalidate (not "ignore all WAL").
  reader.prepare("INSERT INTO items VALUES (3, 'three')").run();
  const beforeWalTouch = sqliteSidecarFingerprint(dbPath);
  touchFuture(`${dbPath}-wal`, 20);
  const afterWalTouch = sqliteSidecarFingerprint(dbPath);
  assert.equal(sameSqliteFingerprint(afterWalTouch, beforeWalTouch), false, "non-empty WAL changes stay observable");
});

function writeOpencodeFixture(home) {
  const dbPath = path.join(home, ".local", "share", "opencode", "opencode.db");
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode=WAL;
    CREATE TABLE session (id TEXT PRIMARY KEY, parent_id TEXT, title TEXT, directory TEXT, time_created INTEGER, time_updated INTEGER);
    CREATE TABLE message (id TEXT, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
    INSERT INTO session VALUES ('ses_root', NULL, 'Agent-authored title', 'C:\\repo\\opencode-app', ${T0}, ${T0 + 10000});
  `);
  const message = (id, start, tokens) => {
    const data = {
      id,
      sessionID: "ses_root",
      role: "assistant",
      modelID: "claude-sonnet-4-5",
      providerID: "anthropic",
      time: { created: start, completed: start + 5000 },
      path: { cwd: "C:\\repo\\opencode-app" },
      tokens,
    };
    db.prepare("INSERT INTO message VALUES (?, ?, ?, ?, ?)")
      .run(id, "ses_root", start, start + 5000, JSON.stringify(data));
  };
  message("m1", T0, { input: 100, output: 50, reasoning: 10, cache: { read: 25, write: 5 } });
  db.close();
  return dbPath;
}

function stampSentinelTitle(home) {
  const sidecarPath = resolveSessionSidecarPath(home);
  const rows = fs.readFileSync(sidecarPath, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse);
  for (const row of rows) row.title = "cached-proof";
  fs.writeFileSync(sidecarPath, `${rows.map(JSON.stringify).join("\n")}\n`);
  // The sentinel models a committed cache entry, not a torn write.
  const metaPath = sidecarPath + ".meta.json";
  const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
  meta.hashes.sidecar = require("node:crypto").createHash("sha256").update(fs.readFileSync(sidecarPath)).digest("hex");
  fs.writeFileSync(metaPath, JSON.stringify(meta));
}

function sidecarTitles(home) {
  const sidecarPath = resolveSessionSidecarPath(home);
  return fs.readFileSync(sidecarPath, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

function opencodeTitle(home) {
  const row = sidecarTitles(home).find((entry) => entry.source === "opencode");
  return row && row.title;
}

function writeClaudeSession(home, marker) {
  const dir = path.join(home, ".claude", "projects", "project-signature");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "claude-session.jsonl"), `${JSON.stringify({
    type: "user",
    sessionId: `claude-${marker}`,
    cwd: dir,
    timestamp: "2026-07-18T05:00:00Z",
    message: { content: marker },
  })}\n`);
}

sqliteTest("session analytics reuses snapshots across -shm / empty-WAL churn and refreshes on real writes", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "tt-w03-analytics-"));
  const dbPath = writeOpencodeFixture(home);

  // Real reader connection keeps valid -shm + 0-byte -wal present, like an
  // in-process read-only scanner.
  const keeper = new DatabaseSync(dbPath);
  t.after(() => {
    try { keeper.close(); } catch (_e) {}
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  keeper.exec("SELECT count(*) FROM session");
  assert.equal(fs.existsSync(`${dbPath}-shm`), true);
  assert.equal(fs.existsSync(`${dbPath}-wal`), true);
  assert.equal(fs.statSync(`${dbPath}-wal`).size, 0);

  const first = await buildSessionAnalytics({ home, force: true });
  const firstRow = first.find((row) => row.source === "opencode");
  assert.ok(firstRow);
  const firstTotal = firstRow.total_tokens;
  assert.ok(firstTotal > 0);

  // Warm non-forced build: sidecar timestamp churn alone must hit the cached
  // snapshot rather than re-parsing the database.
  stampSentinelTitle(home);
  touchFuture(`${dbPath}-shm`, 30);
  touchFuture(`${dbPath}-wal`, 40);
  const warm = await buildSessionAnalytics({ home, cacheTtlMs: 0 });
  assert.equal(warm.find((row) => row.source === "opencode").total_tokens, firstTotal);
  assert.equal(opencodeTitle(home), "cached-proof", "empty WAL / shm churn must not rescan");

  // Even when another source changes and the whole-build signature differs,
  // the per-file stat_key for the unchanged SQLite source must still reuse its
  // cached rows despite shm / empty-WAL timestamp churn.
  stampSentinelTitle(home);
  touchFuture(`${dbPath}-shm`, 50);
  touchFuture(`${dbPath}-wal`, 60);
  writeClaudeSession(home, "signature-one");
  const partial = await buildSessionAnalytics({ home, cacheTtlMs: 0 });
  assert.equal(partial.find((row) => row.source === "opencode").total_tokens, firstTotal);
  assert.equal(opencodeTitle(home), "cached-proof", "per-file stat_key must ignore sidecar churn");

  // Real insert in the WAL must trigger a rescan and update usage.
  keeper.prepare("INSERT INTO message VALUES (?, ?, ?, ?, ?)").run(
    "m2",
    "ses_root",
    T0 + 20000,
    T0 + 25000,
    JSON.stringify({
      id: "m2",
      sessionID: "ses_root",
      role: "assistant",
      modelID: "claude-sonnet-4-5",
      providerID: "anthropic",
      time: { created: T0 + 20000, completed: T0 + 25000 },
      path: { cwd: "C:\\repo\\opencode-app" },
      tokens: { input: 20, output: 5, reasoning: 0, cache: { read: 0, write: 0 } },
    }),
  );
  const inserted = await buildSessionAnalytics({ home, cacheTtlMs: 0 });
  assert.equal(inserted.find((row) => row.source === "opencode").total_tokens, firstTotal + 25);
  assert.notEqual(opencodeTitle(home), "cached-proof", "real WAL insert triggers refresh");

  // Update the WAL-resident message; the refreshed total must reflect it.
  keeper.prepare("UPDATE message SET data = ? WHERE id = 'm2'").run(JSON.stringify({
    id: "m2",
    sessionID: "ses_root",
    role: "assistant",
    modelID: "claude-sonnet-4-5",
    providerID: "anthropic",
    time: { created: T0 + 20000, completed: T0 + 25000 },
    path: { cwd: "C:\\repo\\opencode-app" },
    tokens: { input: 30, output: 7, reasoning: 0, cache: { read: 0, write: 0 } },
  }));
  const updated = await buildSessionAnalytics({ home, cacheTtlMs: 0 });
  assert.equal(updated.find((row) => row.source === "opencode").total_tokens, firstTotal + 37);

  // Delete returns to the original total (not stale cached rows).
  keeper.prepare("DELETE FROM message WHERE id = 'm2'").run();
  const deleted = await buildSessionAnalytics({ home, cacheTtlMs: 0 });
  assert.equal(deleted.find((row) => row.source === "opencode").total_tokens, firstTotal);

  // Checkpoint truncates & writes the DB: must refresh and drop sentinel title.
  stampSentinelTitle(home);
  keeper.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  const checkpointed = await buildSessionAnalytics({ home, cacheTtlMs: 0 });
  assert.equal(checkpointed.find((row) => row.source === "opencode").total_tokens, firstTotal);
  assert.equal(opencodeTitle(home), "Agent-authored title", "checkpoint refreshes the cached snapshot");
});