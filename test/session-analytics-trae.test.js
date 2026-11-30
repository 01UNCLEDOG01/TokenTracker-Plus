"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const initSqlJs = require("sql.js");

const {
  scanTraeSessions,
  scanTraeCnSessions,
  discoverSessionFiles,
  buildSessionAnalytics,
  SIDECAR_VERSION,
} = require("../src/lib/session-analytics");

let sql;
function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-trae-sessions-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// Plain-SQLite fixture (same approach as trae-db.test.js): the snapshot reader
// accepts unencrypted stores; the SQLCipher page path is covered by the
// trae-sqlite/trae-snapshot suites. Schema mirrors the live TRAE stores —
// including the deleted_at columns the session layer deliberately ignores.
async function fixtureDb(build) {
  sql ||= initSqlJs();
  const SQL = await sql;
  const db = new SQL.Database();
  try {
    db.run(`CREATE TABLE project (project_id TEXT PRIMARY KEY, absolute_path TEXT);
      CREATE TABLE chat_session (id INTEGER PRIMARY KEY, session_id TEXT, project_id TEXT,
        session_title TEXT, created_at INTEGER, updated_at INTEGER, deleted_at INTEGER);
      CREATE TABLE chat_turn (id INTEGER PRIMARY KEY, session_id TEXT, turn_id TEXT,
        turn_status TEXT, created_at INTEGER, updated_at INTEGER, context TEXT);`);
    build(db);
    return Buffer.from(db.export());
  } finally { db.close(); }
}

async function writeDb(t, build) {
  const dir = temp(t);
  const file = path.join(dir, "database.db");
  fs.writeFileSync(file, await fixtureDb(build));
  return { dir, file };
}

const insertSession = (db, [id, sessionId, projectId, title, created, updated, deleted]) =>
  db.run("INSERT INTO chat_session VALUES (?, ?, ?, ?, ?, ?, ?)", [id, sessionId, projectId, title, created, updated, deleted]);
const insertTurn = (db, [id, sessionId, turnId, status, created, updated, context]) =>
  db.run("INSERT INTO chat_turn VALUES (?, ?, ?, ?, ?, ?, ?)", [id, sessionId, turnId, status, created, updated, JSON.stringify(context)]);

test("TRAE session scan groups turns per session with title, project, usage and a measured rate", async (t) => {
  const { file } = await writeDb(t, (db) => {
    db.run("INSERT INTO project VALUES ('p1', 'C:\\repo\\demo')");
    // Soft-deleted by the merge artifact: still listed, stats visible.
    insertSession(db, [1, "sess-1", "p1", "优化后台管理数据看板-67", 1793200000, 1793285000, 1793285000]);
    insertSession(db, [2, "sess-2", null, "零用量会话", 1793200000, 1793200100, 1793200100]);
    // Prompt fresh-only, cache on top, reasoning reported separately — the
    // exclusive shape the usage queue books without inference.
    insertTurn(db, [1, "sess-1", "turn-1", "completed", 1793280000, 1793280060, {
      model_name: "DeepSeek-V4.1-Flash",
      token_usage: { prompt_tokens: 200, completion_tokens: 600, cache_read_input_tokens: 800, reasoning_tokens: 100, total_tokens: 1700 },
    }]);
    // Activity-only turn: no token_usage object at all — counts as a turn,
    // never as tokens, a usage event, or a speed sample.
    insertTurn(db, [2, "sess-1", "turn-2", "completed", 1793280120, 1793280180, { model_name: "DeepSeek-V4.1-Flash" }]);
    // Counters that do not validate normalize to null usage (activity only).
    insertTurn(db, [3, "sess-1", "turn-3", "error", 1793280240, 1793280250, { token_usage: { prompt_tokens: -1 } }]);
    insertTurn(db, [4, "sess-2", "turn-a", "completed", 1793281000, 1793281010, {
      model_name: "GLM-5.3",
      token_usage: { prompt_tokens: 50, completion_tokens: 10, total_tokens: 60 },
    }]);
  });

  const rows = await scanTraeSessions(file, { source: "trae-cn" });
  assert.equal(rows.length, 2);
  const first = rows.find((row) => row.session_id === "sess-1");
  assert.equal(first.source, "trae-cn");
  assert.equal(first.title, "优化后台管理数据看板-67");
  assert.equal(first.project_ref, "C:\\repo\\demo");
  assert.equal(first.project_key, "demo");
  assert.deepEqual(first.tokens, {
    input_tokens: 200,
    cached_input_tokens: 800,
    cache_creation_input_tokens: 0,
    output_tokens: 600,
    reasoning_output_tokens: 100,
    total_tokens: 1700,
  });
  assert.equal(first.turns, 3);
  assert.equal(first.usage_events, 1);
  assert.equal(first.model_calls, 1);
  assert.equal(first.model, "deepseek-v4.1-flash");
  assert.equal(first.usage_precision, "reported");
  assert.equal(first.model_usage.length, 1);
  assert.equal(first.model_usage[0].model, "deepseek-v4.1-flash");
  assert.equal(first.model_usage[0].usage_events, 1);
  // Speed: the qualifying turn's generation (output 600 + reasoning 100) over
  // its 60s wall-clock span; the two activity-only turns contribute no sample.
  assert.equal(first.performance.estimated_output_tokens, 700);
  assert.equal(first.performance.estimated_duration_ms, 60000);
  assert.equal(first.performance.estimated_request_count, 1);
  assert.ok(Math.abs(first.performance.estimated_tokens_per_second - 700 / 60) < 1e-9);
  assert.equal(first.model_usage[0].performance.estimated_duration_ms, 60000);
  // Display time bridges the <30min gaps (0s → 250s); the rate denominator
  // (speed_active_ms) stays pure working time: unbridged span union
  // 60s + 60s + 10s = 130s — the 挂机/工作 split.
  assert.equal(first.active_ms, 250000);
  assert.equal(first.speed_active_ms, 130000);
  // Seconds-resolution store timestamps surface as ISO bounds and minute
  // buckets carry the turn's usage under its model.
  const startIso = new Date(1793280000 * 1000).toISOString();
  assert.equal(first.started_at, startIso);
  const bucket = first.usage_buckets.find((b) => b.timestamp === startIso);
  assert.equal(bucket.total_tokens, 1700);
  assert.equal(bucket.usage_events, 1);
  // Soft-deleted sessions keep their stats (merge artifact, owner ruling).
  // Their turn span (10s) is below the collector's output threshold, so the
  // rate falls back to the wall-clock estimate: 10 output tokens / 10s.
  const second = rows.find((row) => row.session_id === "sess-2");
  assert.equal(second.title, "零用量会话");
  assert.equal(second.tokens.total_tokens, 60);
  assert.equal(second.project_ref, null);
  assert.equal(second.cost_usd > 0, true);
  assert.equal(second.model_usage[0].pricing.status, "priced");
  assert.equal(second.performance_source, "wall-clock");
  assert.equal(second.performance.estimated_tokens_per_second, 1);
});

test("TRAE CN session scan uses the per-request ledger instead of last-call turn totals", async (t) => {
  const { file } = await writeDb(t, (db) => {
    db.run("INSERT INTO project VALUES ('p1', 'C:\\repo\\trae-cn')");
    insertSession(db, [1, "sess-requests", "p1", "请求账本会话", 1793280000, 1793280030, null]);
    insertSession(db, [2, "sess-empty", null, "空会话", 1793280000, 1793280010, null]);
    insertTurn(db, [1, "sess-requests", "turn-1", "completed", 1793280000, 1793280030, {
      model_name: "DeepSeek-V4.1-Flash",
      token_usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }]);
    db.run(`CREATE TABLE server_history_info (
      conversation_id TEXT, created_at INTEGER, updated_at INTEGER,
      token_usage INTEGER, item_token_usage INTEGER, extra_info TEXT)`);
    const insert = db.prepare("INSERT INTO server_history_info VALUES (?, ?, ?, ?, ?, ?)");
    insert.run(["sess-requests", 1793280000, 1793280010, 1000, 200, JSON.stringify({
      config_name: "DeepSeek-V4.1-Flash", workspace_path: "C:\\repo\\trae-cn",
      exact_prompt_tokens_v1: "800", exact_output_tokens_v1: "200",
      exact_cache_read_input_tokens_v1: "300", exact_reasoning_tokens_v1: "50",
    })]);
    insert.run(["sess-requests", 1793280020, 1793280040, 2000, 400, JSON.stringify({
      config_name: "DeepSeek-V4.1-Flash", workspace_path: "C:\\repo\\trae-cn",
      exact_prompt_tokens_v1: "1600", exact_output_tokens_v1: "400",
      exact_cache_read_input_tokens_v1: "500", exact_reasoning_tokens_v1: "100",
    })]);
  });

  const rows = await scanTraeCnSessions(file);
  assert.equal(rows.length, 2);
  const row = rows.find((item) => item.session_id === "sess-requests");
  const empty = rows.find((item) => item.session_id === "sess-empty");
  assert.equal(empty.total_tokens, 0);
  assert.equal(empty.usage_precision, "unavailable");
  assert.equal(row.source, "trae-cn");
  assert.equal(row.title, "请求账本会话");
  assert.equal(row.project_ref, "C:\\repo\\trae-cn");
  assert.equal(row.turns, 1);
  assert.equal(row.usage_events, 2);
  assert.equal(row.model_calls, 2);
  assert.deepEqual(row.tokens, {
    input_tokens: 1600,
    cached_input_tokens: 800,
    cache_creation_input_tokens: 0,
    output_tokens: 600,
    reasoning_output_tokens: 150,
    total_tokens: 3000,
  });
  assert.equal(row.provenance.usage, "trae-cn-request-ledger");
  assert.equal(row.performance.estimated_output_tokens, 600);
  assert.equal(row.performance.estimated_duration_ms, 30000);
  assert.equal(row.performance.estimated_tokens_per_second, 20);
});

test("TRAE CN database cache keeps every session across forced and warm rebuilds", async (t) => {
  const { dir, file } = await writeDb(t, (db) => {
    insertSession(db, [1, "sess-a", null, "A", 1793200000, 1793200010, null]);
    insertSession(db, [2, "sess-b", null, "B", 1793200000, 1793200010, null]);
    insertTurn(db, [1, "sess-a", "turn-a", "completed", 1793200000, 1793200010, {}]);
    insertTurn(db, [2, "sess-b", "turn-b", "completed", 1793200000, 1793200010, {}]);
    db.run(`CREATE TABLE server_history_info (
      conversation_id TEXT, created_at INTEGER, updated_at INTEGER,
      token_usage INTEGER, item_token_usage INTEGER, extra_info TEXT)`);
    const insert = db.prepare("INSERT INTO server_history_info VALUES (?, ?, ?, ?, ?, ?)");
    insert.run(["sess-a", 1793200000, 1793200010, 100, 20, JSON.stringify({ config_name: "DeepSeek-V4.1-Flash" })]);
    insert.run(["sess-b", 1793200000, 1793200010, 200, 40, JSON.stringify({ config_name: "DeepSeek-V4.1-Flash" })]);
  });
  const previous = process.env.TOKENTRACKER_TRAE_CN_LOCAL_DB;
  process.env.TOKENTRACKER_TRAE_CN_LOCAL_DB = file;
  t.after(() => {
    if (previous === undefined) delete process.env.TOKENTRACKER_TRAE_CN_LOCAL_DB;
    else process.env.TOKENTRACKER_TRAE_CN_LOCAL_DB = previous;
  });

  for (const force of [true, true, false]) {
    const rows = await buildSessionAnalytics({ home: dir, force, cacheTtlMs: 0 });
    const cn = rows.filter((row) => row.source === "trae-cn");
    assert.equal(cn.length, 2, `force=${force} must retain both database sessions`);
    assert.equal(cn.reduce((sum, row) => sum + row.total_tokens, 0), 300);
  }
});

test("TRAE CN session scan falls back to turn totals on older stores", async (t) => {
  const { file } = await writeDb(t, (db) => {
    insertSession(db, [1, "sess-legacy", null, "旧版会话", 1793200000, 1793200100, null]);
    insertTurn(db, [1, "sess-legacy", "turn-1", "completed", 1793200000, 1793200010, {
      model_name: "DeepSeek-V4.1-Flash",
      token_usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
    }]);
  });

  const rows = await scanTraeCnSessions(file);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].tokens.total_tokens, 150);
  assert.equal(rows[0].provenance.usage, "trae-local-db");
});

test("TRAE session scan lists a session whose turns carry no usage at all", async (t) => {
  const { file } = await writeDb(t, (db) => {
    insertSession(db, [1, "sess-empty", null, "空会话", 1793200000, 1793200100, null]);
    insertTurn(db, [1, "sess-empty", "turn-1", "completed", 1793200000, 1793200050, {}]);
  });
  const rows = await scanTraeSessions(file, { source: "trae" });
  assert.equal(rows.length, 1);
  const row = rows[0];
  assert.equal(row.title, "空会话");
  assert.equal(row.tokens.total_tokens, 0);
  assert.equal(row.turns, 1);
  assert.equal(row.usage_events, 0);
  assert.equal(row.usage_precision, "unavailable");
  assert.equal(row.model, "unknown");
  // No output, no rate — the blank column is the honest answer.
  assert.ok(!row.performance.estimated_tokens_per_second);
  // Wall-clock span falls back to the chat_session row's own timestamps.
  assert.equal(row.started_at, new Date(1793200000 * 1000).toISOString());
});

test("TRAE alias counters are booked once, multi-model sessions read as mixed, small outputs rate via wall-clock", async (t) => {
  const { file } = await writeDb(t, (db) => {
    insertSession(db, [1, "sess-mix", null, "混合模型", 1793200000, 1793200200, null]);
    insertTurn(db, [1, "sess-mix", "turn-1", "completed", 1793200000, 1793200060, {
      model_name: "DeepSeek-V4.1-Flash",
      token_usage: { prompt_tokens: 100, input_tokens: 100, completion_tokens: 20, output_tokens: 20, total_tokens: 120 },
    }]);
    insertTurn(db, [2, "sess-mix", "turn-2", "completed", 1793200120, 1793200180, {
      model_name: "GLM-5.3",
      token_usage: { prompt_tokens: 200, completion_tokens: 30, total_tokens: 230 },
    }]);
  });
  const rows = await scanTraeSessions(file, { source: "trae" });
  assert.equal(rows.length, 1);
  const row = rows[0];
  // prompt_tokens and input_tokens are aliases — the input side must be 300,
  // not 600 (normalizeTraeUsage owns the resolution).
  assert.equal(row.tokens.input_tokens, 300);
  assert.equal(row.tokens.output_tokens, 50);
  assert.equal(row.tokens.total_tokens, 350);
  assert.equal(row.model, "mixed");
  assert.equal(row.model_usage.length, 2);
  assert.equal(row.version, SIDECAR_VERSION);
  // Both turns are below the collector's 200-output threshold: the rate comes
  // from the wall-clock estimate over the WORKING time (unbridged span union
  // 60s + 60s = 120s), not the bridged 180s display span.
  assert.equal(row.performance_source, "wall-clock");
  assert.ok(Math.abs(row.performance.estimated_tokens_per_second - 50 / 120) < 1e-9);
  assert.equal(row.speed_active_ms, 120000);
  assert.equal(row.active_ms, 180000);
});

test("span-less intl sessions rate from the chat_session row span", async (t) => {
  // intl TRAE writes created==updated on every turn (no turn-end evidence), so
  // a single-turn session degenerates to an instant. The chat_session row's
  // created→updated span is the remaining store evidence of activity.
  const { file } = await writeDb(t, (db) => {
    insertSession(db, [1, "sess-intl", null, "2.紫微斗数功能构思", 1793197251, 1793198139, 1793198139]);
    insertTurn(db, [1, "sess-intl", "turn-1", "completed", 1793197252, 1793197252, {
      model_name: "MiniMax-M3.1-Flash",
      token_usage: { prompt_tokens: 300, completion_tokens: 400, total_tokens: 700 },
    }]);
  });
  const rows = await scanTraeSessions(file, { source: "trae" });
  assert.equal(rows.length, 1);
  const row = rows[0];
  assert.equal(row.tokens.total_tokens, 700);
  // active_ms falls back to the chat_session row span (888s); speed_active_ms
  // is 0 (no spans) so the rate uses that row span.
  assert.equal(row.active_ms, 1793198139000 - 1793197251000);
  assert.equal(row.speed_active_ms, 0);
  assert.equal(row.performance_source, "wall-clock");
  assert.ok(Math.abs(row.performance.estimated_tokens_per_second - 400 / 888) < 1e-9);
});

test("discovery lists TRAE and Trae CN databases from the environment", async (t) => {
  const home = temp(t);
  const intl = path.join(home, "intl-database.db");
  const cn = path.join(home, "cn-database.db");
  fs.writeFileSync(intl, "not a real store");
  fs.writeFileSync(cn, "not a real store");
  const discovered = await discoverSessionFiles(home, {
    HOME: home,
    TOKENTRACKER_TRAE_DB: intl,
    TOKENTRACKER_TRAE_CN_LOCAL_DB: cn,
  });
  assert.deepEqual(discovered.trae, [intl]);
  assert.deepEqual(discovered.traeCn, [cn]);
  // The explicit CN override wins even on a platform without the merged app path.
  const cnOverride = await discoverSessionFiles(home, {
    HOME: home,
    TOKENTRACKER_TRAE_CN_LOCAL_DB: cn,
  }, { platform: "linux" });
  assert.deepEqual(cnOverride.traeCn, [cn]);
});
