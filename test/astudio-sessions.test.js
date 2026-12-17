"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");

const { readAstudioSessions, USAGE_SOURCE } = require("../src/lib/astudio-sessions");

function makeStudioDb(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "astudio-sessions-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dbPath = path.join(root, "userdata", "state.sqlite");
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE projection_threads (
      thread_id TEXT, project_id TEXT, title TEXT,
      model_selection_json TEXT, created_at TEXT, updated_at TEXT
    );
    CREATE TABLE projection_turns (thread_id TEXT, turn_id TEXT, state TEXT);
    CREATE TABLE projection_projects (project_id TEXT, workspace_root TEXT);
    CREATE TABLE provider_runtime_events (
      sequence INTEGER, thread_id TEXT, event_type TEXT, event_json TEXT
    );
  `);
  db.prepare(
    "INSERT INTO projection_threads (thread_id, project_id, title, model_selection_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
  ).run("thread-a", "proj-1", "有用量的事件会话", '{"provider":"acode","model":"xopdsv4flash0731in"}', "2026-11-04T23:50:00.000Z", "2026-11-18T16:34:00.000Z");
  db.prepare(
    "INSERT INTO projection_threads (thread_id, project_id, title, model_selection_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
  ).run("thread-b", "proj-1", "没有用量事件的会话", '{"provider":"acode","model":"xopdsv4flash0731in"}', "2026-11-05T00:00:00.000Z", "2026-11-05T00:00:00.000Z");
  db.prepare("INSERT INTO projection_turns (thread_id, turn_id, state) VALUES (?, ?, ?)").run("thread-a", "turn-1", "completed");
  db.prepare("INSERT INTO projection_turns (thread_id, turn_id, state) VALUES (?, ?, ?)").run("thread-a", "turn-2", "completed");
  db.prepare("INSERT INTO projection_projects (project_id, workspace_root) VALUES (?, ?)").run("proj-1", "D:\\AStudio Workspaces\\proj1");
  // Two cumulative events for thread-a: the LAST one wins (counters are
  // cumulative, so a sum would double-count every turn boundary).
  db.prepare("INSERT INTO provider_runtime_events (sequence, thread_id, event_type, event_json) VALUES (?, ?, ?, ?)")
    .run(1, "thread-a", "thread.token-usage.updated", JSON.stringify({
      payload: { usage: {
        totalInputTokens: 100, totalCachedInputTokens: 90,
        totalOutputTokens: 10, totalReasoningOutputTokens: 2,
      } },
    }));
  db.prepare("INSERT INTO provider_runtime_events (sequence, thread_id, event_type, event_json) VALUES (?, ?, ?, ?)")
    .run(2, "thread-a", "thread.token-usage.updated", JSON.stringify({
      payload: { usage: {
        totalInputTokens: 200, totalCachedInputTokens: 180,
        totalOutputTokens: 30, totalReasoningOutputTokens: 5,
      } },
    }));
  // An unrelated event kind must be ignored.
  db.prepare("INSERT INTO provider_runtime_events (sequence, thread_id, event_type, event_json) VALUES (?, ?, ?, ?)")
    .run(3, "thread-a", "content.delta", JSON.stringify({ payload: {} }));
  db.close();
  return { root, dbPath };
}

test("readAstudioSessions keeps only threads with token usage, last cumulative event wins", async (t) => {
  const { root, dbPath } = makeStudioDb(t);
  const rows = await readAstudioSessions({ env: { ASTUDIO_HOME: root } });
  assert.equal(rows.length, 1, "thread-b (no usage events) must not become a row");
  const { row } = rows[0];
  assert.equal(row.source, "astudio");
  assert.equal(row.session_id, "thread-a");
  assert.equal(row.title, "有用量的事件会话");
  // No gateway settlement exists in this fixture, so the current selection is
  // not allowed to claim the whole thread's history.
  assert.equal(row.model, "unknown");
  assert.equal(row.selected_model, "xopdsv4flash0731in");
  assert.equal(row.usage_source, USAGE_SOURCE);
  assert.equal(row.usage_precision, "reported");
  // Raw input includes cache reads: canonical non-cached input = 200 - 180.
  assert.equal(row.tokens.input_tokens, 20, "non-cached input");
  assert.equal(row.tokens.cached_input_tokens, 180);
  assert.equal(row.tokens.output_tokens, 30);
  assert.equal(row.tokens.reasoning_output_tokens, 5);
  assert.equal(row.total_tokens, 230, "input + cache + output; reasoning stays a subset");
  assert.equal(row.usage_is_incomplete, true);
  assert.equal(row.model_calls, 0);
  assert.equal(row.model_calls_is_partial, true);
  assert.equal(row.usage_buckets.length, 0, "no dated evidence exists for this fixture");
  assert.equal(row.undated_usage.length, 1);
  assert.equal(row.undated_usage[0].model, "unknown");
  assert.equal(row.undated_usage[0].tokens.total_tokens, 230);
  assert.equal(row.undated_usage[0].date_quality, "unknown");
  assert.equal(row.undated_usage[0].request_count_known, false);
  assert.equal(row.turns, 2);
  assert.equal(row.project_key, "proj-1");
  assert.equal(row.project_ref, "D:\\AStudio Workspaces\\proj1");
  assert.equal(row.started_at, "2026-11-04T23:50:00.000Z");
  assert.equal(row.ended_at, "2026-11-18T16:34:00.000Z");
  assert.equal(row.model_usage.length, 1);
  assert.equal(row.model_usage[0].model, "unknown");
});

test("readAstudioSessions is invisible without an install and caches by db stat key", async (t) => {
  const missing = path.join(os.tmpdir(), "astudio-sessions-missing-" + Date.now());
  const empty = await readAstudioSessions({ env: { ASTUDIO_HOME: missing } });
  assert.deepEqual(empty, []);

  const { root, dbPath } = makeStudioDb(t);
  const first = await readAstudioSessions({ env: { ASTUDIO_HOME: root } });
  assert.equal(first.length, 1);
  // Same stat key inside one process reuses the parsed rows.
  const second = await readAstudioSessions({ env: { ASTUDIO_HOME: root } });
  assert.equal(second.length, 1);
  assert.equal(second[0].row.session_id, first[0].row.session_id);
  assert.equal(second[0].statKey, first[0].statKey);
  // A changed db (new stat key) re-reads.
  const db = new DatabaseSync(dbPath);
  db.prepare("INSERT INTO provider_runtime_events (sequence, thread_id, event_type, event_json) VALUES (?, ?, ?, ?)")
    .run(4, "thread-b", "thread.token-usage.updated", JSON.stringify({
      payload: { usage: {
        totalInputTokens: 50, totalCachedInputTokens: 0,
        totalOutputTokens: 5, totalReasoningOutputTokens: 0,
      } },
    }));
  db.close();
  const third = await readAstudioSessions({ env: { ASTUDIO_HOME: root }, verifyRead: true });
  assert.equal(third.length, 2, "thread-b gains usage and must appear");
});
