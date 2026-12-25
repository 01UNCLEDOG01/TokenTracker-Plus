"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

let DatabaseSync = null;
try {
  ({ DatabaseSync } = require("node:sqlite"));
} catch (_e) { }

const sqliteTest = typeof DatabaseSync === "function" ? test : test.skip;
const {
  discoverMinimaxSessionFiles,
  readMinimaxCodeSession,
} = require("../src/lib/minimax-session");
const { scanMinimaxCodeSession } = require("../src/lib/session-analytics");

function createFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tt-minimax-session-"));
  const sessionDir = path.join(root, "v2", "sessions", "2026", "10", "01", "10-00-00-000-session_bXZzX2RlbW8");
  fs.mkdirSync(sessionDir, { recursive: true });
  const messagesPath = path.join(sessionDir, "messages.jsonl");
  const lines = [
    { message_id: "u1", turn_id: "t1", message: { role: "user", content: "审查表单", timestamp: 1793000000000 } },
    {
      message_id: "a1",
      turn_id: "t1",
      message: {
        role: "assistant",
        model: "MiniMax-M3.1-Flash",
        timestamp: 1793000001000,
        usage: { input: 100, output: 10, cacheRead: 20, cacheWrite: 5, totalTokens: 135 },
      },
    },
    // replay copy of the same assistant reply must not count twice
    {
      message_id: "a1",
      turn_id: "t1",
      message: {
        role: "assistant",
        model: "MiniMax-M3.1-Flash",
        timestamp: 1793000001000,
        usage: { input: 100, output: 10, cacheRead: 20, cacheWrite: 5, totalTokens: 135 },
      },
    },
    {
      message_id: "a2",
      turn_id: "t2",
      message: {
        role: "assistant",
        model: "MiniMax-M3.1-Flash",
        timestamp: 1793000005000,
        usage: { input: 50, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 55 },
      },
    },
    { message_id: "tr1", turn_id: "t2", message: { role: "toolResult", toolName: "bash", isError: false, timestamp: 1793000004000 } },
  ];
  fs.writeFileSync(messagesPath, lines.map((line) => JSON.stringify(line)).join("\n") + "\n");
  fs.writeFileSync(
    path.join(sessionDir, "manifest.json"),
    JSON.stringify({ schemaVersion: 1, sessionId: "mvs_demo", createdAtMs: 1793000000000 }),
  );
  const dbPath = path.join(root, "v2", "sqlite", "runtime-state.sqlite");
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(
    "CREATE TABLE local_runtime_sessions (" +
      "session_id TEXT PRIMARY KEY, title TEXT, workspace_dir TEXT, project_id INTEGER, " +
      "created_at_ms INTEGER, updated_at_ms INTEGER, archived INTEGER, status TEXT, " +
      "error_message TEXT, error_code INTEGER, session_type TEXT, parent_session_id TEXT, extra_data_json TEXT);",
  );
  db.prepare(
    "INSERT INTO local_runtime_sessions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(
    "mvs_demo",
    "审查账号表单与登录注册交互",
    "F:\\work\\demo",
    1,
    1793000000000,
    1793000006000,
    1,
    "idle",
    "Cron definition was deleted before execution",
    50110,
    "branch",
    null,
    '{"effectiveModel":"minimax/MiniMax-M3.1-Flash"}',
  );
  db.close();
  return { root, messagesPath };
}

sqliteTest("reads title/workspace/tokens/calls from MiniMax messages + runtime sessions", async () => {
  const { root, messagesPath } = createFixture();
  try {
    const row = await readMinimaxCodeSession(messagesPath);
    assert.equal(row.session_id, "mvs_demo");
    assert.equal(row.title, "审查账号表单与登录注册交互");
    assert.equal(row.project_ref, "F:\\work\\demo");
    assert.equal(row.model_calls, 2);
    assert.equal(row.turns, 1);
    assert.equal(row.tool_calls, 1);
    assert.equal(row.tokens.input_tokens, 150);
    assert.equal(row.tokens.cached_input_tokens, 20);
    assert.equal(row.tokens.cache_creation_input_tokens, 5);
    assert.equal(row.tokens.output_tokens, 15);
    assert.equal(row.tokens.total_tokens, 190);
    assert.equal(row.model, "MiniMax-M3.1-Flash");
    assert.equal(row.archived, true);
    assert.equal(row.error, "Cron definition was deleted before execution");

    const finalized = await scanMinimaxCodeSession(messagesPath);
    assert.equal(finalized.performance_source, "wall-clock");
    assert.equal(finalized.performance.estimated_tokens_per_second, 3);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

sqliteTest("discovers sessions under an explicit MINIMAX_DATA_DIR", () => {
  const { root, messagesPath } = createFixture();
  try {
    const files = discoverMinimaxSessionFiles({ MINIMAX_DATA_DIR: root });
    // `os.tmpdir()` hands back the 8.3 short form on some shells (`C:\Users\ADMINI~1\…`)
    // while the scanner resolves the long form, so compare both after realpath.
    const real = (p) => (fs.realpathSync.native ? fs.realpathSync.native(p) : fs.realpathSync(p));
    assert.deepEqual(files.map(real), [real(path.resolve(messagesPath))]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

sqliteTest("counts advisor toolResult usage under the advisor model, dedupes replays, and ignores invalid toolResults", async () => {
  const { root, messagesPath } = createFixture();
  try {
    const extra = [
      {
        message_id: "adv1",
        turn_id: "t2",
        message: {
          role: "toolResult",
          toolName: "advisor",
          isError: false,
          timestamp: 1793000005500,
          details: {
            providerId: "openai-codex",
            modelId: "gpt-5.4",
            inputTokens: 1200,
            outputTokens: 350,
          },
        },
      },
      // Replay copy with same message_id must not double-count.
      {
        message_id: "adv1",
        turn_id: "t2",
        message: {
          role: "toolResult",
          toolName: "advisor",
          isError: false,
          timestamp: 1793000005500,
          details: {
            providerId: "openai-codex",
            modelId: "gpt-5.4",
            inputTokens: 1200,
            outputTokens: 350,
          },
        },
      },
      // Malformed / missing / non-advisor toolResults must add 0 tokens but still count tool_calls / tool_failures.
      {
        message_id: "adv-bad",
        turn_id: "t2",
        message: {
          role: "toolResult",
          toolName: "advisor",
          isError: true,
          timestamp: 1793000005600,
          details: {
            providerId: "openai-codex",
            modelId: "",
            inputTokens: 500,
            outputTokens: 100,
          },
        },
      },
      {
        message_id: "adv-bool",
        turn_id: "t2",
        message: {
          role: "toolResult",
          toolName: "advisor",
          isError: false,
          timestamp: 1793000005700,
          details: {
            providerId: "openai-codex",
            modelId: "gpt-5.4",
            inputTokens: true,
            outputTokens: 100,
          },
        },
      },
      {
        message_id: "adv-arr",
        turn_id: "t2",
        message: {
          role: "toolResult",
          toolName: "advisor",
          isError: false,
          timestamp: 1793000005800,
          details: {
            providerId: "openai-codex",
            modelId: "gpt-5.4",
            inputTokens: [10],
            outputTokens: 100,
          },
        },
      },
      {
        message_id: "adv-hex",
        turn_id: "t2",
        message: {
          role: "toolResult",
          toolName: "advisor",
          isError: false,
          timestamp: 1793000005900,
          details: {
            providerId: "openai-codex",
            modelId: "gpt-5.4",
            inputTokens: "0x10",
            outputTokens: 100,
          },
        },
      },
    ];
    fs.appendFileSync(messagesPath, extra.map((line) => JSON.stringify(line)).join("\n") + "\n");

    const row = await readMinimaxCodeSession(messagesPath);
    assert.equal(row.model, "mixed");
    assert.equal(row.model_calls, 3);
    assert.equal(row.tool_calls, 6);
    assert.equal(row.tool_failures, 1);
    assert.equal(row.tokens.input_tokens, 150 + 1200);
    assert.equal(row.tokens.output_tokens, 15 + 350);
    assert.equal(row.tokens.total_tokens, 190 + 1550);

    const mainModel = row.model_usage.find((m) => m.model === "MiniMax-M3.1-Flash");
    const advModel = row.model_usage.find((m) => m.model === "gpt-5.4");
    assert.ok(mainModel && advModel);
    assert.equal(mainModel.total_tokens, 190);
    assert.equal(advModel.input_tokens, 1200);
    assert.equal(advModel.output_tokens, 350);
    assert.equal(advModel.total_tokens, 1550);
    assert.equal(advModel.usage_events, 1);
    assert.ok(row.usage_buckets.some((b) => b.model === "gpt-5.4" && b.total_tokens === 1550));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
