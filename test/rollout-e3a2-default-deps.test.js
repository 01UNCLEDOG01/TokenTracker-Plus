"use strict";

// TT-ENG-V1 E3-A.2 default-dependency regression guard.
//
// Every other TRAE / TRAE-CN test injects a `readUsageRows` / `readRowsImpl`
// stub, which masked a missing `require` in the extracted adapter: the default
// parameter `readUsageRows = readTraeUsageRows` only evaluates when the caller
// omits the argument, so stub-based tests never touched it. These tests call
// the real parser entry points WITHOUT the stub, against real SQLite fixtures,
// so the default dependency path is exercised (and a missing require fails).
//
// No external dependency is introduced: sql.js is already used by the repo's
// TRAE SQLite tests.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { test } = require("node:test");
const initSqlJs = require("sql.js");

const { parseTraeIncremental, parseTraeCnLocalIncremental } = require("../src/lib/rollout");

let sqlPromise;
function loadSql() {
  sqlPromise ||= initSqlJs();
  return sqlPromise;
}

async function sqliteBytes(run) {
  const SQL = await loadSql();
  const db = new SQL.Database();
  try {
    run(db);
    return Buffer.from(db.export());
  } finally {
    db.close();
  }
}

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-e3a2-default-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function readJsonl(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
}

test("E3-A.2 default deps: TRAE parser resolves readTraeUsageRows without an injected stub", async (t) => {
  const dir = tempDir(t);
  const dbPath = path.join(dir, "database.db");
  const bytes = await sqliteBytes((db) => {
    db.run(`PRAGMA page_size=4096;
      CREATE TABLE chat_turn (id INTEGER PRIMARY KEY, session_id TEXT, turn_id TEXT,
        created_at INTEGER, updated_at INTEGER, context TEXT);`);
    db.run("INSERT INTO chat_turn (id, session_id, turn_id, created_at, updated_at, context) VALUES (?, ?, ?, ?, ?, ?)", [
      1,
      "sess-default",
      "turn-1",
      1770000000000,
      1770000000100,
      JSON.stringify({
        model_name: "test-model",
        token_usage: { prompt_tokens: 400, completion_tokens: 100, total_tokens: 500 },
      }),
    ]);
  });
  fs.writeFileSync(dbPath, bytes);

  const queuePath = path.join(dir, "queue.jsonl");
  const cursors = {};
  const res = await parseTraeIncremental({ dbPaths: [dbPath], cursors, queuePath, env: {} });

  assert.equal(res.recordsProcessed, 1, "real default reader must process the fixture turn");
  assert.equal(res.eventsAggregated, 1);
  assert.deepEqual(res.errors, [], "default reader path must not record read errors");
  const rows = readJsonl(queuePath);
  assert.ok(rows.some((row) => row.source === "trae" && row.total_tokens === 500));
});

test("E3-A.2 default deps: TRAE-CN Local resolves readTraeCnUsageRows without an injected stub", async (t) => {
  const dir = tempDir(t);
  const dbPath = path.join(dir, "database.db");
  const bytes = await sqliteBytes((db) => {
    db.run(`PRAGMA page_size=4096;
      CREATE TABLE server_history_info (
        conversation_id TEXT, created_at INTEGER, updated_at INTEGER,
        token_usage INTEGER, item_token_usage INTEGER, extra_info TEXT);
      CREATE TABLE chat_session (session_id TEXT, project_id TEXT);
      CREATE TABLE project (project_id TEXT, absolute_path TEXT);`);
    db.run("INSERT INTO server_history_info VALUES (?, ?, ?, ?, ?, ?)", [
      "sess-default",
      1770000000,
      1770000010,
      500,
      100,
      JSON.stringify({ config_name: "test-model" }),
    ]);
  });
  fs.writeFileSync(dbPath, bytes);

  const queuePath = path.join(dir, "queue.jsonl");
  const projectQueuePath = path.join(dir, "project.queue.jsonl");
  const cursors = {};
  const res = await parseTraeCnLocalIncremental({
    dbPath,
    cursors,
    queuePath,
    projectQueuePath,
    nowMs: Date.UTC(2026, 11, 16, 12, 0, 0),
  });

  assert.ok(res.recordsProcessed >= 1, "real default reader must process the server_history_info row");
  const rows = readJsonl(queuePath);
  assert.ok(rows.some((row) => row.source === "trae-cn" && row.total_tokens > 0));
});

test("E3-A.2 default deps: default callbacks evaluate on call without throwing ReferenceError", async (t) => {
  // Default parameter expressions evaluate at call time when the caller omits
  // them. This quick guard fails with ReferenceError if a required symbol is
  // dropped from the adapter header.
  const dir = tempDir(t);
  const queuePath = path.join(dir, "queue.jsonl");
  const cursors = {};
  const trae = await parseTraeIncremental({ dbPaths: [], cursors, queuePath, env: {} });
  assert.equal(trae.eventsAggregated, 0);
  const cn = await parseTraeCnLocalIncremental({
    dbPath: path.join(dir, "absent.db"),
    cursors: {},
    queuePath,
    projectQueuePath: path.join(dir, "project.queue.jsonl"),
    nowMs: Date.UTC(2026, 11, 16, 12, 0, 0),
  });
  assert.ok(cn && typeof cn === "object");
});
