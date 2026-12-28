"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

let DatabaseSync = null;
try {
  ({ DatabaseSync } = require("node:sqlite"));
} catch (_e) { /* Node < 22.5 has no node:sqlite; the suite skips below */ }

const {
  scanZcodeSessions,
  discoverSessionFiles,
  buildSessionAnalytics,
  listSessionsForBrowser,
  summarizeSessions,
  resolveSessionSidecarPath,
} = require("../src/lib/session-analytics");
const { readZcodeDbMessages, parseOpencodeDbIncremental, zcodeDbHasContent, hasZcodeCursorState, resolveZcodeInstallPaths } = require("../src/lib/rollout");
const { multiInstallParse } = require("../src/lib/multi-install-parser");
const { cmdSync } = require("../src/commands/sync");
const { cmdStatus } = require("../src/commands/status");
const { openCursorStore, readCursorStateSummary } = require("../src/lib/cursor-store");
const { withHome } = require("./helpers/with-home");
const { mockPlatform, mockMethod } = require("./helpers/mock");
const wsl = require("../src/lib/wsl-probe");

// engines allow Node >= 20 but node:sqlite (used to build fixture databases
// and by the production sqlite reader fallback) only exists from 22.5 — same
// try-require pattern as test/anythingllm-parser.test.js.
const sqliteTest = DatabaseSync ? test : test.skip;

const T0 = Date.UTC(2026, 9, 8, 10, 0, 0);
const iso = (ms) => new Date(ms).toISOString();

function createFixtureDb(dbPath) {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE session (
      id TEXT PRIMARY KEY,
      parent_id TEXT,
      directory TEXT,
      title TEXT,
      time_created INTEGER,
      time_updated INTEGER
    );
    CREATE TABLE model_usage (
      id TEXT,
      logical_request_id TEXT,
      attempt_index INTEGER,
      session_id TEXT,
      turn_id TEXT,
      query_source TEXT,
      provider_id TEXT,
      model_id TEXT,
      status TEXT,
      started_at INTEGER,
      completed_at INTEGER,
      duration_ms INTEGER,
      time_to_first_token_ms INTEGER,
      input_tokens INTEGER,
      output_tokens INTEGER,
      reasoning_tokens INTEGER,
      cache_creation_input_tokens INTEGER,
      cache_read_input_tokens INTEGER
    );
    CREATE TABLE message (
      id TEXT,
      session_id TEXT,
      time_created INTEGER,
      time_updated INTEGER,
      data TEXT
    );
    CREATE TABLE turn_usage (
      session_id TEXT,
      turn_id TEXT,
      model_retry_count INTEGER
    );
    CREATE TABLE tool_usage (
      id TEXT,
      session_id TEXT,
      turn_id TEXT,
      tool_name TEXT
    );
  `);
  return db;
}

function insertSession(db, { id, parentId = null, directory = null, title = null, created = T0, updated = T0 }) {
  db.prepare("INSERT INTO session (id, parent_id, directory, title, time_created, time_updated) VALUES (?, ?, ?, ?, ?, ?)")
    .run(id, parentId, directory, title, created, updated);
}

function insertModelUsage(db, {
  id, sessionId, startedAt = T0, durationMs = 0, ttfb = null,
  input = 0, output = 0, reasoning = 0, cacheRead = 0, cacheWrite = 0,
  querySource = "main_turn", providerId = "account:bigmodel-individual-coding-plan",
  model = "GLM-5.3", status = "completed",
}) {
  db.prepare(`INSERT INTO model_usage
    (id, session_id, turn_id, query_source, provider_id, model_id, status, started_at, completed_at,
     duration_ms, time_to_first_token_ms, input_tokens, output_tokens, reasoning_tokens,
     cache_creation_input_tokens, cache_read_input_tokens)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(id, sessionId, null, querySource, providerId, model, status, startedAt, startedAt + durationMs,
      durationMs, ttfb, input, output, reasoning, cacheWrite, cacheRead);
}

// The legacy OpenCode `message` table carries inclusive token snapshots
// (input contains cache read+write, output contains reasoning) — the same
// shape readOpencodeDbMessages/appendRows in rollout.js parses.
function insertLegacyMessage(db, {
  id, sessionId, timeUpdated, tokens, cwd = null,
  model = "GLM-5.2", v2Model = null, providerId = "builtin:bigmodel-coding-plan", anthropic = false,
}) {
  const data = {
    id,
    sessionID: sessionId,
    role: "assistant",
    providerID: anthropic ? "anthropic" : providerId,
    time: { created: timeUpdated, completed: timeUpdated },
    tokens,
  };
  // v2Model writes the OpenCode v2 shape (model nested as { id, providerID },
  // no flat modelID) instead of the v1 flat field.
  if (v2Model) data.model = { id: v2Model, providerID: anthropic ? "anthropic" : providerId };
  else data.modelID = model;
  if (cwd) data.path = { cwd };
  db.prepare("INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)")
    .run(id, sessionId, timeUpdated, timeUpdated, JSON.stringify(data));
}

function insertTurn(db, sessionId, turnId, retryCount = 0) {
  db.prepare("INSERT INTO turn_usage (session_id, turn_id, model_retry_count) VALUES (?, ?, ?)")
    .run(sessionId, turnId, retryCount);
}

function insertTool(db, sessionId, turnId, name) {
  db.prepare("INSERT INTO tool_usage (id, session_id, turn_id, tool_name) VALUES (?, ?, ?, ?)")
    .run(`${sessionId}-${turnId}-${name}`, sessionId, turnId, name);
}

function buildDb(t, build) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "tt-zcode-home-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dbPath = path.join(home, ".zcode", "cli", "db", "db.sqlite");
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = createFixtureDb(dbPath);
  build(db);
  db.close();
  return { home, dbPath };
}

sqliteTest("native ZCode session: disjoint tokens, priced cost, tokens/s and turn signals", async (t) => {
  const { dbPath } = buildDb(t, (db) => {
    insertSession(db, { id: "sess-native", directory: "C:\\repo\\demo", title: "Native session", created: T0, updated: T0 + 120000 });
    // Inclusive input (cache read folded in): readZcodeDbMessages splits it so
    // 1100 raw input becomes 100 disjoint input + 1000 cached.
    insertModelUsage(db, { id: "r1", sessionId: "sess-native", startedAt: T0, input: 1100, cacheRead: 1000, output: 1000, durationMs: 10000, ttfb: 1500 });
    // Below the speed threshold (50 < MIN_OUTPUT): tokens count, the sample does not.
    insertModelUsage(db, { id: "r2", sessionId: "sess-native", startedAt: T0 + 60000, input: 600, cacheRead: 500, output: 50, durationMs: 5000 });
    // Compaction request: tokens and duration count, plus compaction_count.
    insertModelUsage(db, { id: "r3", sessionId: "sess-native", startedAt: T0 + 61000, input: 200, output: 300, durationMs: 8000, querySource: "compact" });
    // Failed request: the native reader drops it (status != completed); only error_count sees it.
    insertModelUsage(db, { id: "r4", sessionId: "sess-native", startedAt: T0 + 62000, input: 9999, output: 9999, status: "error", durationMs: 100000 });
    // Sub-agent orchestrated through claude: blocklisted from tokens AND signals.
    insertModelUsage(db, { id: "r5", sessionId: "sess-native", startedAt: T0 + 63000, providerId: "anthropic", model: "claude-sonnet-4-5", input: 5000, output: 5000, durationMs: 60000, ttfb: 9000 });
    // All-zero completed row: the native reader's token predicate drops it.
    insertModelUsage(db, { id: "r6", sessionId: "sess-native", startedAt: T0 + 64000 });
    insertTurn(db, "sess-native", "turn-1", 1);
    insertTurn(db, "sess-native", "turn-2", 0);
    // ZCode writes Capitalized tool names; matching must be case-insensitive.
    insertTool(db, "sess-native", "turn-1", "Edit");
    insertTool(db, "sess-native", "turn-1", "Read");
    insertTool(db, "sess-native", "turn-2", "Bash");
  });

  const rows = await scanZcodeSessions(dbPath);
  assert.equal(rows.length, 1);
  const row = rows[0];
  assert.equal(row.source, "zcode");
  assert.equal(row.session_id, "sess-native");
  assert.equal(row.title, "Native session");
  assert.equal(row.project_ref, "C:\\repo\\demo");
  assert.equal(row.project_key, "demo");
  assert.equal(row.parent_session_id, null);
  assert.deepEqual(row.tokens, {
    input_tokens: 100 + 100 + 200,
    cached_input_tokens: 1000 + 500,
    cache_creation_input_tokens: 0,
    output_tokens: 1000 + 50 + 300,
    reasoning_output_tokens: 0,
    total_tokens: 3250,
  });
  assert.equal(row.model, "GLM-5.3");
  assert.equal(row.model_usage.length, 1);
  assert.equal(row.model_usage[0].model, "GLM-5.3");
  assert.equal(row.model_usage[0].pricing.status, "priced");
  assert.ok(row.cost_usd > 0, `expected a priced estimate, got ${row.cost_usd}`);
  assert.equal(row.cost_source, "model_pricing");
  assert.equal(row.cost_is_partial, false);
  // Speed: (1000 + 300) tokens over (10000 + 8000) ms of completed requests;
  // the 50-token request and every blocked/failed row never become samples.
  assert.equal(row.performance.estimated_output_tokens, 1300);
  assert.equal(row.performance.estimated_duration_ms, 18000);
  assert.equal(row.performance.estimated_request_count, 2);
  assert.ok(Math.abs(row.performance.estimated_tokens_per_second - 1300 / 18) < 1e-9);
  assert.equal(row.performance.first_response_ms, 1500);
  // Signals span every completed non-blocked request (r1..r3).
  assert.equal(row.api_duration_ms, 23000);
  assert.equal(row.error_count, 1);
  assert.equal(row.compaction_count, 1);
  assert.equal(row.turns, 2);
  assert.equal(row.retry_turns, 0);
  assert.equal(row.provenance.retry_confidence, "unavailable");
  assert.equal(row.first_pass, true); // model retry did not repeat the user's request
  assert.equal(row.edit_turns, 1);
  assert.equal(row.productive, true);
  assert.equal(row.usage_precision, "reported");
  assert.equal(row.model_calls, 3);
  assert.equal(row.usage_events, 3);
  // Epoch-ms message timestamps must surface as ISO strings, not be dropped.
  assert.equal(row.started_at, iso(T0));
  // ended_at carries the last request's start + duration (r3: T0+61s + 8s),
  // not just its start instant — the 10s r1 generation widens nothing here but
  // the compact r3 does. Error r4 (T0+62s) and zero-token r6 (T0+64s) end at
  // their start instants, both inside the span.
  assert.equal(row.ended_at, iso(T0 + 69000));
  // Minute buckets for the from/to day filter: r1 lands in the T0 bucket,
  // r2 and r3 share the next minute (blocked r5 and failed r4 never had
  // messages, r6 had no tokens).
  assert.equal(row.usage_buckets.length, 2);
  const bucket1 = row.usage_buckets.find((b) => b.timestamp === iso(T0));
  const bucket2 = row.usage_buckets.find((b) => b.timestamp === iso(T0 + 60000));
  assert.equal(bucket1.total_tokens, 100 + 1000 + 1000);
  assert.equal(bucket2.total_tokens, 100 + 500 + 50 + 200 + 300);
  assert.equal(bucket1.usage_events, 1);
  assert.equal(bucket2.usage_events, 2);
  const day = iso(T0).slice(0, 10);
  assert.equal(listSessionsForBrowser(rows, { from: day, to: day }).sessions[0].model_usage[0].usage_events, 3);
});

sqliteTest("gateway reconciliation credits the input side self-added providers never record", async (t) => {
  const { dbPath } = buildDb(t, (db) => {
    insertSession(db, { id: "sess-gw", directory: "C:\\repo\\gateway", title: "Gateway session", created: T0, updated: T0 + 300000 });
    // new-provider completed rows: the gateway's streamed responses omit
    // usage, so ZCode records output alone (input 0, cache 0).
    insertModelUsage(db, { id: "g1", sessionId: "sess-gw", providerId: "new-provider", model: "glm-5.3-flash", startedAt: T0, output: 3943, durationMs: 20000 });
    insertModelUsage(db, { id: "g2", sessionId: "sess-gw", providerId: "new-provider", model: "glm-5.3-flash", startedAt: T0 + 60000, output: 1513, durationMs: 40000 });
    // A self-certified row: its gateway twin must not credit it twice.
    insertModelUsage(db, { id: "g3", sessionId: "sess-gw", providerId: "new-provider-2", model: "deepseek-flash", startedAt: T0 + 120000, input: 80000, cacheRead: 70000, output: 500, durationMs: 9000 });
    // A second session whose anchor repeats g2's completion at the same
    // instant: the tied gateway row credits nobody. The provider id differs so
    // the fork-copy fingerprint dedup (identical tokens+timestamps+model in a
    // second session reads as a forked copy) keeps both messages as anchors.
    insertSession(db, { id: "sess-other", directory: "C:\\repo\\other", title: "Other session", created: T0, updated: T0 + 120000 });
    insertModelUsage(db, { id: "g4", sessionId: "sess-other", providerId: "new-provider-9", model: "glm-5.3-flash", startedAt: T0 + 60000, output: 1513, durationMs: 10000 });
    // An anchor whose model disagrees with the gateway row: never credited.
    insertModelUsage(db, { id: "g6", sessionId: "sess-gw", providerId: "new-provider", model: "deepseek-flash", startedAt: T0 + 180000, output: 777, durationMs: 5000 });
  });

  const gatewayRows = [
    // Matches g1 (Δ300ms): the input side lands in sess-gw, split fresh/cached.
    { ts: T0 + 300, model: "glm-5.3-flash", prompt: 448660, completion: 3943, cacheRead: 411260 },
    // A logged retry of the same request: g1 is already claimed → dropped.
    { ts: T0 + 700, model: "glm-5.3-flash", prompt: 448660, completion: 3943, cacheRead: 411260 },
    // Equal distance to g2 (sess-gw) and g4 (sess-other) → credit nobody.
    { ts: T0 + 60300, model: "glm-5.3-flash", prompt: 78912, completion: 1513, cacheRead: 78336 },
    // Matches the self-certified g3, which is not an anchor → no candidate.
    { ts: T0 + 120300, model: "deepseek-flash", prompt: 90000, completion: 500, cacheRead: 80000 },
    // Model mismatch against g6 → dropped.
    { ts: T0 + 180300, model: "glm-5.3-flash", prompt: 12345, completion: 777, cacheRead: 12000 },
  ];

  const rows = await scanZcodeSessions(dbPath, { gatewayRows });
  assert.equal(rows.length, 2);
  const credited = rows.find((row) => row.session_id === "sess-gw");
  assert.deepEqual(credited.tokens, {
    // 37400 fresh (448660 - 411260) + the self-certified 10000; nothing from
    // the retry, the tied row, the self-certified twin, or the model mismatch.
    input_tokens: 37400 + 10000,
    cached_input_tokens: 411260 + 70000,
    cache_creation_input_tokens: 0,
    output_tokens: 3943 + 1513 + 500 + 777,
    reasoning_output_tokens: 0,
    total_tokens: 37400 + 10000 + 411260 + 70000 + 3943 + 1513 + 500 + 777,
  });
  // The credit is usage, not a request: counts stay at the message tally.
  assert.equal(credited.usage_events, 4);
  assert.equal(credited.model_calls, 4);
  const glmUsage = credited.model_usage.find((usage) => usage.model === "glm-5.3-flash");
  assert.equal(glmUsage.input_tokens, 37400);
  assert.equal(glmUsage.cached_input_tokens, 411260);
  assert.equal(glmUsage.usage_events, 2);
  // The credit lands in the anchor request's minute bucket, marked with zero
  // usage_events so day-scoped views attribute the tokens, not a phantom call.
  const minuteBucket = credited.usage_buckets.find((bucket) => bucket.timestamp === iso(T0));
  assert.equal(minuteBucket.total_tokens, 3943 + 448660);
  assert.equal(minuteBucket.usage_events, 1);
  // The tied row left sess-other output-only.
  const other = rows.find((row) => row.session_id === "sess-other");
  assert.equal(other.tokens.input_tokens, 0);
  assert.equal(other.tokens.cached_input_tokens, 0);
  assert.equal(other.tokens.output_tokens, 1513);

  // Without injected gateway rows the scan stays output-only (tests, tooling).
  const bare = await scanZcodeSessions(dbPath);
  assert.equal(bare.find((row) => row.session_id === "sess-gw").tokens.input_tokens, 10000);
});

sqliteTest("legacy OpenCode message table feeds sessions that model_usage never covers", async (t) => {
  const { dbPath } = buildDb(t, (db) => {
    insertSession(db, { id: "sess-legacy", directory: null, title: "Legacy session", created: T0, updated: T0 + 3600000 });
    insertLegacyMessage(db, {
      id: "m1", sessionId: "sess-legacy", timeUpdated: T0, cwd: "C:\\repo\\legacy",
      tokens: { input: 1100, output: 400, reasoning: 100, cache: { read: 1000, write: 100 } },
    });
    insertLegacyMessage(db, {
      id: "m2", sessionId: "sess-legacy", timeUpdated: T0 + 60000,
      tokens: { input: 600, output: 200, cache: { read: 500, write: 0 } },
    });
    // A claude turn mirrored into the legacy table is blocklisted.
    insertLegacyMessage(db, {
      id: "m3", sessionId: "sess-legacy", timeUpdated: T0 + 90000, anthropic: true,
      tokens: { input: 9000, output: 9000, cache: { read: 0, write: 0 } },
    });
  });

  const rows = await scanZcodeSessions(dbPath);
  assert.equal(rows.length, 1);
  const row = rows[0];
  assert.deepEqual(row.tokens, {
    input_tokens: 0 + 100,
    cached_input_tokens: 1000 + 500,
    cache_creation_input_tokens: 100 + 0,
    output_tokens: 300 + 200,
    reasoning_output_tokens: 100,
    // Reasoning is part of the usage-queue total (input + output + cache
    // read/write + reasoning), not folded into output_tokens.
    total_tokens: 2200 + 100,
  });
  // Empty directory column: the message's own cwd takes over.
  assert.equal(row.project_ref, "C:\\repo\\legacy");
  assert.equal(row.project_key, "legacy");
  // Model is canonicalised to the pricing key's lowercase form ("glm-5.2"),
  // same as the native-layout and usage-queue paths.
  assert.equal(row.model, "glm-5.2");
  assert.equal(row.usage_precision, "reported");
  assert.equal(row.model_calls, 2);
  // Legacy snapshots carry no durations: estimates stay empty, tokens still count.
  assert.equal(row.api_duration_ms, 0);
  assert.equal(row.performance.estimated_request_count, 0);
  assert.equal(row.performance.estimated_tokens_per_second, null);
  assert.equal(row.turns, 0);
  assert.equal(row.edit_turns, 0);
  assert.equal(row.productive, false);
  assert.ok(row.cost_usd > 0);
  assert.equal(row.started_at, iso(T0));
  assert.equal(row.ended_at, iso(T0 + 60000));
});

sqliteTest("browser rows keep parity with the usage reader and drop usage-less sessions", async (t) => {
  const { dbPath } = buildDb(t, (db) => {
    insertSession(db, { id: "sess-a", directory: "C:\\repo\\a", title: "Root", created: T0, updated: T0 + 60000 });
    insertSession(db, { id: "sess-child", parentId: "sess-a", directory: "C:\\repo\\a", title: "Child", created: T0 + 10000, updated: T0 + 20000 });
    // claude-import migration the importer did not rebuild per-call usage for.
    insertSession(db, { id: "claude-import-abc123", directory: "C:\\repo\\a", title: "Imported", created: T0, updated: T0 + 1000 });
    insertModelUsage(db, { id: "a1", sessionId: "sess-a", startedAt: T0, input: 1200, cacheRead: 1000, output: 800, durationMs: 4000, ttfb: 600 });
    insertModelUsage(db, { id: "c1", sessionId: "sess-child", startedAt: T0 + 10000, input: 300, cacheRead: 200, output: 200, durationMs: 2000 });
  });

  const scanned = await scanZcodeSessions(dbPath);
  assert.equal(scanned.length, 3);
  // Same-source parity: the browser's token total equals the usage sync
  // reader's, by construction (scan consumes readZcodeDbMessages directly).
  const messageSum = readZcodeDbMessages(dbPath).reduce((sum, m) => {
    const tokens = m.data?.tokens || {};
    return sum + (tokens.input || 0) + (tokens.cache?.read || 0) + (tokens.cache?.write || 0) + (tokens.output || 0);
  }, 0);
  assert.equal(scanned.reduce((sum, row) => sum + row.total_tokens, 0), messageSum);

  const browser = listSessionsForBrowser(scanned).sessions;
  assert.equal(browser.length, 2); // the claude-import row has no usage at all
  assert.equal(new Set(browser.map((row) => row.session_hash)).size, browser.length);
  const child = browser.find((row) => row.session_id === "sess-child");
  assert.equal(child.thread_kind, "subagent");
  assert.equal(child.parent_session_id, "sess-a");
  assert.ok(child.started_at); // timestamps survive the browser mapping
  assert.ok(child.ended_at);
  const root = browser.find((row) => row.session_id === "sess-a");
  assert.equal(root.thread_kind, "root");
  assert.equal(root.resume_command, null); // no verified ZCode resume CLI form
  // Lineage folds like Codex threads: the child nests under its parent and
  // the parent row aggregates it (annotateThreadUsage covers zcode too).
  assert.equal(child.parent_session_hash, root.session_hash);
  assert.equal(child.root_session_hash, root.session_hash);
  assert.equal(root.direct_subagent_count, 1);
  assert.equal(root.combined_total_tokens, root.total_tokens + child.total_tokens);
  const summary = summarizeSessions(scanned);
  assert.equal(summary.subagents.length, 1);
  assert.equal(summary.subagents[0].name, "subagent");
  assert.equal(summary.subagents[0].calls, 1);
  assert.equal(summary.subagents[0].sessions, 1);
  assert.equal(summary.subagents[0].total_tokens, child.total_tokens);
  assert.equal(summary.subagents[0].cost_usd, child.cost_usd);
  assert.equal(summary.subagents[0].attribution, "observed-child-session");
});

sqliteTest("degrades gracefully when optional signal tables are missing", async (t) => {
  const { home, dbPath } = buildDb(t, (db) => {
    db.exec("DROP TABLE turn_usage; DROP TABLE tool_usage;");
    insertSession(db, { id: "sess-min", directory: "C:\\repo\\min", created: T0, updated: T0 + 1000 });
    insertModelUsage(db, { id: "m1", sessionId: "sess-min", startedAt: T0, input: 500, output: 400, durationMs: 3000, ttfb: 500 });
  });
  const rows = await scanZcodeSessions(dbPath);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].total_tokens, 900);
  assert.equal(rows[0].turns, 0);
  assert.equal(rows[0].edit_turns, 0);
  assert.ok(Math.abs(rows[0].performance.estimated_tokens_per_second - 400 / 3) < 1e-9);

  // A db without a session table cannot enumerate sessions at all.
  const otherHome = fs.mkdtempSync(path.join(os.tmpdir(), "tt-zcode-nosession-"));
  t.after(() => fs.rmSync(otherHome, { recursive: true, force: true }));
  const otherPath = path.join(otherHome, "db.sqlite");
  const other = new DatabaseSync(otherPath);
  other.exec("CREATE TABLE unrelated (x)");
  other.close();
  assert.deepEqual(await scanZcodeSessions(otherPath), []);
});

sqliteTest("OpenCode v2 nested model shape keeps by-model attribution and pricing", async (t) => {
  const { dbPath } = buildDb(t, (db) => {
    insertSession(db, { id: "sess-v2", directory: "C:\\repo\\v2", title: "V2 session", created: T0, updated: T0 + 60000 });
    // v2 layout: no flat modelID — the model nests as { id, providerID }.
    insertLegacyMessage(db, {
      id: "v2m1", sessionId: "sess-v2", timeUpdated: T0, v2Model: "GLM-4.7",
      tokens: { input: 600, output: 300, cache: { read: 500, write: 0 } },
    });
  });

  const rows = await scanZcodeSessions(dbPath);
  assert.equal(rows.length, 1);
  const row = rows[0];
  assert.equal(row.model, "GLM-4.7");
  assert.equal(row.model_usage.length, 1);
  assert.equal(row.model_usage[0].model, "GLM-4.7");
  assert.equal(row.model_usage[0].pricing.status, "priced");
  assert.ok(row.cost_usd > 0, `v2 model shape must stay priced, got ${row.cost_usd}`);
  assert.equal(row.cost_is_partial, false);
});

sqliteTest("an unreadable db rejects instead of reading as zero sessions", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-zcode-corrupt-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, "db.sqlite");
  fs.writeFileSync(dbPath, "this is not a sqlite database\n");
  // A failed read must propagate: the caller counts the db as skipped and
  // retries next build, never caches "no sessions" for a live database.
  await assert.rejects(scanZcodeSessions(dbPath));
});

sqliteTest("thinking tokens count toward the total, matching the usage queue", async (t) => {
  const { dbPath } = buildDb(t, (db) => {
    insertSession(db, { id: "sess-think", directory: "C:\\repo\\think", created: T0 });
    // Inclusive snapshot: output 1000 contains 300 reasoning tokens.
    insertModelUsage(db, { id: "t1", sessionId: "sess-think", startedAt: T0, input: 1100, cacheRead: 1000, output: 1000, reasoning: 300, durationMs: 5000 });
  });
  const rows = await scanZcodeSessions(dbPath);
  assert.equal(rows.length, 1);
  const row = rows[0];
  assert.equal(row.tokens.output_tokens, 700);
  assert.equal(row.tokens.reasoning_output_tokens, 300);
  // 100 disjoint input + 1000 cached + 700 output + 300 reasoning = 2100: the
  // same total the usage card reports for this request (its total is input +
  // output + cache_creation + cache_read + reasoning_output).
  assert.equal(row.tokens.total_tokens, 2100);
});

sqliteTest("session bounds use request end times so the last generation's duration survives", async (t) => {
  const { dbPath } = buildDb(t, (db) => {
    insertSession(db, { id: "sess-span", directory: "C:\\repo\\span", created: T0 });
    insertModelUsage(db, { id: "s1", sessionId: "sess-span", startedAt: T0, input: 500, output: 400, durationMs: 10000, ttfb: 800 });
  });
  const rows = await scanZcodeSessions(dbPath);
  assert.equal(rows.length, 1);
  const row = rows[0];
  assert.equal(row.started_at, iso(T0));
  // Not iso(T0): message timestamps are request starts, so the 10s request
  // must widen ended_at by its duration or the span reads as zero-length.
  assert.equal(row.ended_at, iso(T0 + 10000));
  // The browser's duration_ms mirrors active_ms: the single request's
  // execution time is the tail past the last message timestamp, and it must
  // count as working time — not 0.
  assert.equal(row.active_ms, 10000);
  assert.equal(row.duration_ms, 10000);
});

sqliteTest("request spans normalize epoch seconds alongside millisecond timestamps", async (t) => {
  const { dbPath } = buildDb(t, (db) => {
    for (const [id, startedAt] of [["seconds", T0 / 1000], ["milliseconds", T0]]) {
      insertSession(db, { id, directory: "/repo/timestamps", created: T0 });
      // Different real requests must not share every field of the ledger's
      // fork-copy fingerprint; this test isolates timestamp-unit handling.
      insertModelUsage(db, { id, sessionId: id, startedAt, input: 500, output: id === "seconds" ? 400 : 450, durationMs: 10000 });
    }
  });
  const rows = await scanZcodeSessions(dbPath);
  assert.equal(rows.length, 2);
  for (const row of rows) {
    assert.equal(row.started_at, iso(T0));
    assert.equal(row.ended_at, iso(T0 + 10000));
    assert.equal(row.active_ms, 10000);
    assert.equal(row.duration_ms, 10000);
    assert.equal(row.project_key, "timestamps");
  }
});

sqliteTest("usage buckets scope day filters instead of billing a whole multi-day session", async (t) => {
  const day2 = T0 + 2 * 86400000;
  const { dbPath } = buildDb(t, (db) => {
    insertSession(db, { id: "sess-multi", directory: "C:\\repo\\multi", created: T0, updated: day2 + 60000 });
    insertModelUsage(db, { id: "d1a", sessionId: "sess-multi", startedAt: T0, input: 1100, cacheRead: 1000, output: 400, durationMs: 4000 });
    insertModelUsage(db, { id: "d1b", sessionId: "sess-multi", startedAt: T0 + 60000, input: 300, output: 100, durationMs: 2000 });
    insertModelUsage(db, { id: "d2a", sessionId: "sess-multi", startedAt: day2, input: 500, output: 200, durationMs: 3000 });
  });
  const rows = await scanZcodeSessions(dbPath);
  assert.equal(rows.length, 1);
  // Lifetime: day1 (100+1000+400 and 300+100) + day2 (500+200) = 2600.
  assert.equal(rows[0].total_tokens, 100 + 1000 + 400 + 300 + 100 + 500 + 200);

  const day1 = new Date(T0).toISOString().slice(0, 10);
  const day2Str = new Date(day2).toISOString().slice(0, 10);
  const day1Rows = listSessionsForBrowser(rows, { from: day1, to: day1 });
  assert.equal(day1Rows.sessions.length, 1);
  assert.equal(day1Rows.sessions[0].total_tokens, 100 + 1000 + 400 + 300 + 100);
  const day2Rows = listSessionsForBrowser(rows, { from: day2Str, to: day2Str });
  assert.equal(day2Rows.sessions.length, 1);
  assert.equal(day2Rows.sessions[0].total_tokens, 500 + 200);
});

sqliteTest("a failed native usage query aborts the scan instead of reading as zero tokens", async (t) => {
  const { dbPath } = buildDb(t, (db) => {
    insertSession(db, { id: "sess-fault", directory: "C:\\repo\\fault", created: T0 });
    // Break only the native row query: the view keeps pragma_table_info happy
    // (layout detection passes) but selecting from it fails on the dropped
    // base table — the exact "usage query failed, everything else fine" case.
    db.exec(`
      ALTER TABLE model_usage RENAME TO _mu_real;
      CREATE VIEW model_usage AS SELECT * FROM _mu_real;
      DROP TABLE _mu_real;
    `);
    insertLegacyMessage(db, { id: "lm1", sessionId: "sess-fault", timeUpdated: T0, tokens: { input: 100, output: 50 } });
  });
  // The usage reader itself still degrades to legacy — its own resilience
  // contract is unchanged.
  const messages = readZcodeDbMessages(dbPath);
  assert.equal(messages.length, 1);
  // The session scanner must not cache that degraded view as the truth: the
  // failure propagates and the caller counts the db as skipped.
  await assert.rejects(scanZcodeSessions(dbPath));
});

sqliteTest("active time unions request durations across idle pauses and overlaps", async (t) => {
  const hour = 3600000;
  const { dbPath } = buildDb(t, (db) => {
    insertSession(db, { id: "sess-union", directory: "C:\\repo\\union", created: T0 });
    // Two 10s requests around a 1h pause: 20s of work, the pause excluded.
    insertModelUsage(db, { id: "u1", sessionId: "sess-union", startedAt: T0, input: 100, output: 100, durationMs: 10000 });
    insertModelUsage(db, { id: "u2", sessionId: "sess-union", startedAt: T0 + hour, input: 100, output: 100, durationMs: 10000 });
    // Parallel requests after another pause: [2h, 2h+10s] ∪ [2h+5s, 2h+15s]
    // collapses to 15s — overlapping generations are not counted twice.
    insertModelUsage(db, { id: "u3", sessionId: "sess-union", startedAt: T0 + 2 * hour, input: 100, output: 100, durationMs: 10000 });
    insertModelUsage(db, { id: "u4", sessionId: "sess-union", startedAt: T0 + 2 * hour + 5000, input: 100, output: 100, durationMs: 10000 });
  });
  const rows = await scanZcodeSessions(dbPath);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].active_ms, 10000 + 10000 + 15000);
  assert.equal(rows[0].duration_ms, 35000);
  // api_duration_ms stays the plain per-request sum (40s) — it is the API
  // clock, not the deduplicated working time.
  assert.equal(rows[0].api_duration_ms, 40000);
});

sqliteTest("a failed legacy v2 layout probe aborts the scan too", async (t) => {
  const { dbPath } = buildDb(t, (db) => {
    insertSession(db, { id: "sess-v2fault", directory: "C:\\repo\\v2f", created: T0 });
    // Pre-native db (model_usage lacks the native columns) whose v1 table is
    // gone and whose v2 layout probe fails hard on a malformed-JSON view —
    // the scanner must reject rather than report a token-less session over a
    // database it failed to read.
    db.exec("ALTER TABLE model_usage DROP COLUMN reasoning_tokens;");
    db.exec("DROP TABLE message;");
    db.exec("CREATE VIEW session_message AS SELECT * FROM json_each('not valid json');");
  });
  // The tolerant usage reader still reads this as "no messages".
  assert.deepEqual(readZcodeDbMessages(dbPath), []);
  await assert.rejects(scanZcodeSessions(dbPath));
});

sqliteTest("a failed legacy v1 query also aborts the scan when no native layout exists", async (t) => {
  const { dbPath } = buildDb(t, (db) => {
    insertSession(db, { id: "sess-legacy-fault", directory: "C:\\repo\\lf", created: T0 });
    // Pre-native database whose legacy read fails hard: the message view
    // explodes on malformed JSON — a real failure, not the "other
    // generation's table is absent" miss.
    db.exec("ALTER TABLE model_usage DROP COLUMN reasoning_tokens;");
    db.exec("DROP TABLE message;");
    db.exec("CREATE VIEW message AS SELECT * FROM json_each('not valid json');");
  });
  assert.deepEqual(readZcodeDbMessages(dbPath), []);
  await assert.rejects(scanZcodeSessions(dbPath));
});

sqliteTest("failed ZCode rebuilds preserve the complete cache and retry unchanged databases", async (t) => {
  const { home, dbPath } = buildDb(t, (db) => {
    insertSession(db, { id: "retry", directory: "/repo/retry", created: T0 });
    insertModelUsage(db, { id: "retry", sessionId: "retry", input: 500, output: 400 });
  });
  const previousZcodeHome = process.env.ZCODE_HOME;
  const previousWslMode = process.env.TOKENTRACKER_WSL_MODE;
  process.env.ZCODE_HOME = path.join(home, ".zcode");
  process.env.TOKENTRACKER_WSL_MODE = "native-only";
  t.after(() => {
    if (previousZcodeHome === undefined) delete process.env.ZCODE_HOME;
    else process.env.ZCODE_HOME = previousZcodeHome;
    if (previousWslMode === undefined) delete process.env.TOKENTRACKER_WSL_MODE;
    else process.env.TOKENTRACKER_WSL_MODE = previousWslMode;
  });
  const first = await buildSessionAnalytics({ home, force: true });
  assert.equal(first.length, 1);
  const sidecarPath = resolveSessionSidecarPath(home);
  const previousSidecar = fs.readFileSync(sidecarPath, "utf8");
  const previousMeta = fs.readFileSync(`${sidecarPath}.meta.json`, "utf8");
  const healthyDb = fs.readFileSync(dbPath);
  fs.writeFileSync(dbPath, "not a sqlite database");

  // The second failed build sees exactly the same stat signature as the
  // first. It must retry and keep reporting the failure, not hit an empty cache.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const failed = await buildSessionAnalytics({ home, cacheTtlMs: 0, force: attempt === 2 });
    assert.equal(failed.skippedFiles, 1);
    assert.equal(failed.length, 1);
    assert.equal(failed[0].session_id, "retry");
    assert.equal(failed[0].total_tokens, first[0].total_tokens);
    assert.equal(fs.readFileSync(sidecarPath, "utf8"), previousSidecar);
    assert.equal(fs.readFileSync(`${sidecarPath}.meta.json`, "utf8"), previousMeta);
  }
  fs.writeFileSync(dbPath, healthyDb);
  const recovered = await buildSessionAnalytics({ home, cacheTtlMs: 0 });
  assert.equal(recovered.skippedFiles, 0);
  assert.equal(recovered.length, 1);
  assert.equal(recovered[0].total_tokens, first[0].total_tokens);
});

sqliteTest("a forced scan under a real SQLite lock invalidates TTL and unchanged-stat reuse until recovery", async (t) => {
  const { home, dbPath } = buildDb(t, (db) => {
    insertSession(db, { id: "locked" });
    insertModelUsage(db, { id: "locked-request", sessionId: "locked", input: 100, output: 200 });
  });
  const previousZcodeHome = process.env.ZCODE_HOME;
  const previousMode = process.env.TOKENTRACKER_WSL_MODE;
  process.env.ZCODE_HOME = path.join(home, ".zcode");
  process.env.TOKENTRACKER_WSL_MODE = "native-only";
  const lock = new DatabaseSync(dbPath);
  try {
    const first = await buildSessionAnalytics({ home, force: true });
    const sidecar = resolveSessionSidecarPath(home);
    const beforeSidecar = fs.readFileSync(sidecar, "utf8");
    const beforeMeta = fs.readFileSync(`${sidecar}.meta.json`, "utf8");
    const stat = fs.statSync(dbPath);
    lock.exec("BEGIN EXCLUSIVE");
    for (const options of [{ force: true }, {}, { cacheTtlMs: 0 }]) {
      const failed = await buildSessionAnalytics({ home, ...options });
      assert.equal(failed.skippedFiles, 1);
      assert.equal(failed[0].total_tokens, first[0].total_tokens);
      assert.equal(fs.readFileSync(sidecar, "utf8"), beforeSidecar);
      assert.equal(fs.readFileSync(`${sidecar}.meta.json`, "utf8"), beforeMeta);
      assert.equal(fs.statSync(dbPath).mtimeMs, stat.mtimeMs);
    }
    lock.exec("ROLLBACK");
    const recovered = await buildSessionAnalytics({ home });
    assert.equal(recovered.skippedFiles, 0);
    assert.equal(recovered[0].total_tokens, first[0].total_tokens);
    assert.equal(fs.existsSync(`${sidecar}.meta.json.zcode-incomplete`), false);
  } finally {
    lock.close();
    if (previousZcodeHome === undefined) delete process.env.ZCODE_HOME;
    else process.env.ZCODE_HOME = previousZcodeHome;
    if (previousMode === undefined) delete process.env.TOKENTRACKER_WSL_MODE;
    else process.env.TOKENTRACKER_WSL_MODE = previousMode;
  }
});

const wslTest = DatabaseSync && process.platform === "win32" ? test : test.skip;

function buildDualDbs(t) {
  const native = buildDb(t, (db) => {
    insertSession(db, { id: "shared", directory: "C:\\repo\\shared", title: "Shared native" });
    insertSession(db, { id: "native-only", directory: "C:\\repo\\native" });
    insertModelUsage(db, { id: "shared-request", sessionId: "shared", input: 100, output: 1000, durationMs: 2000 });
    insertModelUsage(db, { id: "native-tail", sessionId: "shared", startedAt: T0 + 3600000, input: 200, output: 1000, durationMs: 4000 });
    insertModelUsage(db, { id: "native-request", sessionId: "native-only", input: 100, output: 200 });
    insertTurn(db, "shared", "shared-turn", 3);
    insertTurn(db, "shared", "native-turn");
    insertTool(db, "shared", "shared-turn", "Write");
    insertTool(db, "shared", "native-turn", "Edit");
  });
  const other = buildDb(t, (db) => {
    insertSession(db, { id: "shared", directory: "/repo/shared", title: "Shared mirror" });
    insertSession(db, { id: "wsl-only", directory: "/repo/wsl" });
    insertModelUsage(db, { id: "shared-request", sessionId: "shared", input: 100, output: 1000, durationMs: 2000 });
    insertModelUsage(db, { id: "wsl-tail", sessionId: "shared", startedAt: T0 + 7200000, input: 300, output: 1000, durationMs: 6000 });
    insertModelUsage(db, { id: "wsl-request", sessionId: "wsl-only", input: 200, output: 300 });
    insertTurn(db, "shared", "shared-turn", 3);
    insertTurn(db, "shared", "wsl-turn");
    insertTool(db, "shared", "shared-turn", "Write");
    insertTool(db, "shared", "wsl-turn", "Edit");
  });
  return { native, other };
}

sqliteTest("both installs retain distinct sessions and divergent tails without recounting shared event identities", async (t) => {
  const { native, other } = buildDualDbs(t);
  const rows = await scanZcodeSessions([native.dbPath, other.dbPath]);
  assert.equal(rows.length, 3);
  assert.equal(new Set(rows.map((row) => row.session_hash)).size, 3);
  assert.equal(rows.reduce((sum, row) => sum + row.total_tokens, 0), 4400);
  const shared = rows.find((row) => row.session_id === "shared");
  assert.equal(shared.total_tokens, 3600);
  assert.equal(shared.usage_events, 3);
  assert.equal(shared.turns, 3);
  assert.equal(shared.edit_turns, 3);
  assert.equal(shared.retry_turns, 0);
  assert.equal(shared.api_duration_ms, 12000);
  assert.equal(shared.active_ms, 12000);
  assert.equal(shared.performance.estimated_request_count, 3);
  assert.equal(shared.performance.estimated_output_tokens, 3000);
  assert.equal(shared.title, "Shared native");
  assert.equal(listSessionsForBrowser(rows).sessions.length, 3);
});

sqliteTest("ZCode discovery respects every install mode including both on a simulated Windows host", async (t) => {
  const { native, other } = buildDualDbs(t);
  for (const [mode, expected] of [
    ["both", [native.dbPath, other.dbPath]],
    ["native-only", [native.dbPath]],
    ["wsl-only", [other.dbPath]],
    ["native-first", [native.dbPath]],
    ["wsl-first", [other.dbPath]],
  ]) {
    const discovered = await discoverSessionFiles(native.home, {
      ZCODE_HOME: path.join(native.home, ".zcode"), TOKENTRACKER_WSL_MODE: mode,
    }, {
      platform: "win32", probeWsl: true,
      discoverWslHome: (provider) => provider === ".zcode" ? path.join(other.home, ".zcode") : null,
    });
    assert.deepEqual(discovered.zcode, expected, mode);
  }
});

sqliteTest("ZCode content probes distinguish confirmed empty databases from read failures", (t) => {
  const empty = buildDb(t, () => {});
  const populated = buildDb(t, (db) => insertSession(db, { id: "real" }));
  assert.equal(zcodeDbHasContent(empty.dbPath), false);
  assert.equal(zcodeDbHasContent(populated.dbPath), true);
  fs.writeFileSync(empty.dbPath, "unreadable sqlite database");
  assert.equal(zcodeDbHasContent(empty.dbPath), null);
  assert.equal(zcodeDbHasContent(path.join(empty.home, "missing.sqlite")), null);
});

sqliteTest("empty-shell fallback preserves both and exclusive modes in sync and session discovery", async (t) => {
  const populated = buildDb(t, (db) => {
    insertSession(db, { id: "real" });
    insertModelUsage(db, { id: "request", sessionId: "real", input: 500, output: 400 });
  });
  const empty = buildDb(t, () => {});
  for (const [native, other] of [[populated, empty], [empty, populated]]) {
    for (const [mode, expected] of [
      ["both", [native.dbPath, other.dbPath]],
      ["native-only", [native.dbPath]],
      ["wsl-only", [other.dbPath]],
      ["native-first", [populated.dbPath]],
      ["wsl-first", [populated.dbPath]],
    ]) {
      const env = { ZCODE_HOME: path.join(native.home, ".zcode"), TOKENTRACKER_WSL_MODE: mode };
      const paths = resolveZcodeInstallPaths({ nativeValue: native.dbPath, wslValue: other.dbPath }, env, { platform: "win32" });
      assert.deepEqual(Object.values(paths).filter(Boolean), expected, `sync ${mode}`);
      const discovered = await discoverSessionFiles(native.home, env, {
        platform: "win32", probeWsl: true,
        discoverWslHome: (provider) => provider === ".zcode" ? path.join(other.home, ".zcode") : null,
      });
      assert.deepEqual(discovered.zcode, expected, `sessions ${mode}`);
    }
  }
});

sqliteTest("a failed preferred ZCode database remains discoverable instead of being replaced", async (t) => {
  const healthy = buildDb(t, (db) => insertSession(db, { id: "real" }));
  const broken = buildDb(t, () => {});
  fs.writeFileSync(broken.dbPath, "unreadable sqlite database");
  for (const [mode, native, other] of [
    ["wsl-first", healthy, broken],
    ["native-first", broken, healthy],
  ]) {
    const env = { ZCODE_HOME: path.join(native.home, ".zcode"), TOKENTRACKER_WSL_MODE: mode };
    const paths = resolveZcodeInstallPaths({ nativeValue: native.dbPath, wslValue: other.dbPath }, env, { platform: "win32" });
    assert.deepEqual(Object.values(paths).filter(Boolean), [broken.dbPath]);
    const discovered = await discoverSessionFiles(native.home, env, {
      platform: "win32", probeWsl: true,
      discoverWslHome: (provider) => provider === ".zcode" ? path.join(other.home, ".zcode") : null,
    });
    assert.deepEqual(discovered.zcode, [broken.dbPath]);
    await assert.rejects(scanZcodeSessions(discovered.zcode));
  }
});

sqliteTest("both-mode usage sync counts a populated install once beside an empty shell", async (t) => {
  const empty = buildDb(t, () => {});
  const populated = buildDb(t, (db) => {
    insertSession(db, { id: "real" });
    insertModelUsage(db, { id: "request", sessionId: "real", input: 500, output: 400 });
  });
  const paths = resolveZcodeInstallPaths({ nativeValue: empty.dbPath, wslValue: populated.dbPath },
    { TOKENTRACKER_WSL_MODE: "both" }, { platform: "win32" });
  const queuePath = path.join(empty.home, "queue.jsonl");
  const reads = [];
  const cursors = {};
  for (let pass = 0; pass < 2; pass += 1) {
    await multiInstallParse({
      paths, providerName: "zcode", cursors, queuePath,
      getParams: (dbPath) => ({ dbPath }),
      parserFn: async (options) => {
        reads.push(options.dbPath);
        return parseOpencodeDbIncremental({ ...options, dbMessages: readZcodeDbMessages(options.dbPath), source: "zcode", cursorKey: "zcode" });
      },
    });
    const latest = new Map(fs.readFileSync(queuePath, "utf8").trim().split("\n").map((line) => {
      const row = JSON.parse(line);
      return [`${row.source}:${row.model}:${row.hour_start}`, row];
    }));
    assert.equal([...latest.values()].reduce((sum, row) => sum + row.total_tokens, 0), 900);
  }
  assert.deepEqual(reads, [empty.dbPath, populated.dbPath, empty.dbPath, populated.dbPath]);
});

for (const mode of ["wsl-first", "native-first"]) {
  for (const forceV2 of [false, true]) {
    sqliteTest(`${mode} retains cursor ownership after the preferred ZCode db gains data (${forceV2 ? "v2" : "legacy"} cursor store)`, async (t) => {
      const populated = buildDb(t, (db) => {
        insertSession(db, { id: "fallback", directory: "/repo/fallback" });
        insertModelUsage(db, { id: "fallback-request", sessionId: "fallback", input: 500, output: 400 });
      });
      const empty = buildDb(t, () => {});
      const native = mode === "wsl-first" ? populated : empty;
      const other = mode === "wsl-first" ? empty : populated;
      const restoreHome = withHome(native.home);
      const previousEnv = { ZCODE_HOME: process.env.ZCODE_HOME, TOKENTRACKER_WSL_MODE: process.env.TOKENTRACKER_WSL_MODE };
      mockPlatform(t, "win32");
      mockMethod(t, wsl, "discoverWslHome", (provider) => provider === ".zcode" ? path.join(other.home, ".zcode") : null);
      mockMethod(t, global, "fetch", async () => { throw new Error("unexpected network access"); });
      process.env.ZCODE_HOME = path.join(native.home, ".zcode");
      process.env.TOKENTRACKER_WSL_MODE = mode;
      const trackerDir = path.join(native.home, ".tokentracker", "tracker");
      const queuePath = path.join(trackerDir, "queue.jsonl");
      const projectQueuePath = path.join(trackerDir, "project.queue.jsonl");
      const statusZcode = async () => {
        // Let node:test flush the previous test's result before capturing CLI output.
        await new Promise((resolve) => setImmediate(resolve));
        let output = "";
        const write = process.stdout.write;
        process.stdout.write = (chunk) => { output += chunk; return true; };
        try { await cmdStatus(); } finally { process.stdout.write = write; }
        return output.split("\n").find((line) => line.startsWith("- ZCode:"));
      };
      try {
        // The diagnostic must use empty-shell fallback even before the first sync.
        assert.ok((await statusZcode()).includes(populated.dbPath));
        await cmdSync(["--auto", "--source=zcode"], { cursorStoreOptions: { forceV2 } });
        const first = fs.readFileSync(queuePath, "utf8");
        const firstProject = fs.readFileSync(projectQueuePath, "utf8");
        const { cursors, mode: storeMode } = await readCursorStateSummary({ trackerDir });
        assert.equal(storeMode, forceV2 ? "v2" : "legacy");
        assert.equal(cursors.zcodeInstallSelection.dbPath, populated.dbPath);

        const db = new DatabaseSync(empty.dbPath);
        insertSession(db, { id: "new-preferred", directory: "/repo/preferred" });
        insertModelUsage(db, { id: "new-request", sessionId: "new-preferred", input: 2000, output: 1000 });
        db.close();

        // Each command reopens persisted cursors; no in-memory selection cache.
        for (let pass = 0; pass < 2; pass += 1) {
          await cmdSync(["--auto", "--source=zcode"], { cursorStoreOptions: { forceV2 } });
          assert.equal(fs.readFileSync(queuePath, "utf8"), first, "preferred database must not enter the fallback ledger");
          assert.equal(fs.readFileSync(projectQueuePath, "utf8"), firstProject);
          const discovered = await discoverSessionFiles(native.home, process.env, { probeWsl: true });
          assert.deepEqual(discovered.zcode, [populated.dbPath]);
          const sessions = await scanZcodeSessions(discovered.zcode);
          assert.deepEqual(sessions.map((row) => row.session_id), ["fallback"]);
          assert.equal(sessions[0].total_tokens, 900);
          const status = await statusZcode();
          assert.ok(status.includes(populated.dbPath));
          assert.ok(!status.includes(empty.dbPath));
        }
        const fallbackDb = new DatabaseSync(populated.dbPath);
        insertModelUsage(fallbackDb, { id: "fallback-new-request", sessionId: "fallback", input: 100, output: 100 });
        fallbackDb.close();
        await cmdSync(["--auto", "--source=zcode"], { cursorStoreOptions: { forceV2 } });
        const updated = fs.readFileSync(queuePath, "utf8");
        const latest = new Map(updated.trim().split("\n").map((line) => {
          const row = JSON.parse(line);
          return [`${row.source}:${row.model}:${row.hour_start}`, row];
        }));
        assert.equal([...latest.values()].reduce((sum, row) => sum + row.total_tokens, 0), 1100, "the selected database still imports new requests");
        await cmdSync(["--auto", "--source=zcode"], { cursorStoreOptions: { forceV2 } });
        assert.equal(fs.readFileSync(queuePath, "utf8"), updated, "a repeat sync does not count the new request twice");
        const selection = (await readCursorStateSummary({ trackerDir })).cursors.zcodeInstallSelection;
        for (const [explicitMode, expected] of [
          ["native-only", [native.dbPath]], ["wsl-only", [other.dbPath]], ["both", [native.dbPath, other.dbPath]],
        ]) {
          const paths = resolveZcodeInstallPaths({ nativeValue: native.dbPath, wslValue: other.dbPath },
            { TOKENTRACKER_WSL_MODE: explicitMode }, { platform: "win32", selection });
          assert.deepEqual(Object.values(paths).filter(Boolean), expected, "explicit modes override the saved priority selection");
        }
      } finally {
        restoreHome();
        for (const [key, value] of Object.entries(previousEnv)) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      }
    });
  }
}

sqliteTest("pre-marker ZCode history retains priority ownership while fresh metadata permits empty-shell fallback", (t) => {
  const preferred = buildDb(t, () => {});
  const alternate = buildDb(t, (db) => insertSession(db, { id: "alternate" }));
  for (const [name, cursors, hasHistory] of [
    ["messages", { zcode: { messages: { "old-request": { total_tokens: 900 } } } }, true],
    ["hourly buckets", { hourly: { buckets: { "zcode|GLM-5.3|2026-10-08T10:00:00.000Z": {} } } }, true],
    ["project buckets", { projectHourly: { buckets: { "project|zcode|2026-10-08T10:00:00.000Z": {} } } }, true],
    ["empty messages", { zcode: { messages: {} } }, false],
    ["updatedAt only", { zcode: { updatedAt: iso(T0) } }, false],
    ["migrations only", { migrations: { zcodeNativeUsageRepair_2026_08: { appliedAt: iso(T0) }, zcodeInclusiveTokenRepair_2026_09: { appliedAt: iso(T0) } } }, false],
  ]) {
    assert.equal(hasZcodeCursorState(cursors), hasHistory, name);
    for (const mode of ["native-first", "wsl-first"]) {
      const paths = mode === "native-first"
        ? { nativeValue: preferred.dbPath, wslValue: alternate.dbPath }
        : { nativeValue: alternate.dbPath, wslValue: preferred.dbPath };
      const env = { TOKENTRACKER_WSL_MODE: mode };
      assert.deepEqual(resolveZcodeInstallPaths(paths, env, { platform: "win32", cursors }),
        { native: hasHistory ? preferred.dbPath : alternate.dbPath, wsl: null }, `${mode}: ${name}`);
      if (hasHistory) {
        const missing = { ...paths, [mode === "native-first" ? "nativeValue" : "wslValue"]: null };
        assert.deepEqual(resolveZcodeInstallPaths(missing, env, { platform: "win32", cursors }),
          { native: alternate.dbPath, wsl: null }, `${mode}: retain the existing fallback when the preferred install is unavailable`);
      }
    }
  }
});

for (const mode of ["wsl-first", "native-first"]) {
  for (const forceV2 of [false, true]) {
    sqliteTest(`${mode} upgrades pre-marker history without importing the alternate database (${forceV2 ? "v2" : "legacy"} cursor store)`, async (t) => {
      const preferred = buildDb(t, (db) => {
        insertSession(db, { id: "old-preferred", directory: "/repo/preferred" });
        insertModelUsage(db, { id: "old-request", sessionId: "old-preferred", input: 500, output: 400 });
      });
      const alternate = buildDb(t, (db) => {
        insertSession(db, { id: "alternate", directory: "/repo/alternate" });
        insertModelUsage(db, { id: "alternate-request", sessionId: "alternate", input: 2000, output: 1000 });
      });
      const native = mode === "native-first" ? preferred : alternate;
      const other = mode === "native-first" ? alternate : preferred;
      const restoreHome = withHome(native.home);
      const previousEnv = { ZCODE_HOME: process.env.ZCODE_HOME, TOKENTRACKER_WSL_MODE: process.env.TOKENTRACKER_WSL_MODE };
      mockPlatform(t, "win32");
      mockMethod(t, wsl, "discoverWslHome", (provider) => provider === ".zcode" ? path.join(other.home, ".zcode") : null);
      mockMethod(t, global, "fetch", async () => { throw new Error("unexpected network access"); });
      process.env.ZCODE_HOME = path.join(native.home, ".zcode");
      process.env.TOKENTRACKER_WSL_MODE = mode;
      const trackerDir = path.join(native.home, ".tokentracker", "tracker");
      const cursorsPath = path.join(trackerDir, "cursors.json");
      const queuePath = path.join(trackerDir, "queue.jsonl");
      const projectQueuePath = path.join(trackerDir, "project.queue.jsonl");
      const statusZcode = async () => {
        await new Promise((resolve) => setImmediate(resolve));
        let output = "";
        const write = process.stdout.write;
        process.stdout.write = (chunk) => { output += chunk; return true; };
        try { await cmdStatus(); } finally { process.stdout.write = write; }
        return output.split("\n").find((line) => line.startsWith("- ZCode:"));
      };
      const queuedTotal = (content) => {
        const latest = new Map(content.trim().split("\n").filter(Boolean).map((line) => {
          const row = JSON.parse(line);
          return [`${row.source}:${row.model}:${row.hour_start}`, row];
        }));
        return [...latest.values()].reduce((sum, row) => sum + row.total_tokens, 0);
      };
      try {
        // Generate the older ledger through the real command, then remove only
        // the new ownership marker. Completed repairs must not hide a switch
        // by rebuilding the ledger from the alternate database.
        await cmdSync(["--auto", "--source=zcode"], { cursorStoreOptions: { forceV2: false }, scanSources: ["zcode"] });
        const first = fs.readFileSync(queuePath, "utf8");
        const firstProject = fs.readFileSync(projectQueuePath, "utf8");
        assert.equal(queuedTotal(first), 900);
        const legacy = JSON.parse(fs.readFileSync(cursorsPath, "utf8"));
        assert.equal(legacy.zcodeInstallSelection.dbPath, preferred.dbPath);
        assert.ok(legacy.migrations.zcodeNativeUsageRepair_2026_08);
        assert.ok(legacy.migrations.zcodeInclusiveTokenRepair_2026_09);
        delete legacy.zcodeInstallSelection;
        fs.writeFileSync(cursorsPath, JSON.stringify(legacy));
        if (forceV2) {
          const store = await openCursorStore({ trackerDir, forceV2: true });
          assert.equal(store.mode, "v2");
          await store.commit();
        }
        const before = await readCursorStateSummary({ trackerDir });
        assert.equal(before.mode, forceV2 ? "v2" : "legacy");
        assert.equal(before.cursors.zcodeInstallSelection, undefined);
        const emptied = new DatabaseSync(preferred.dbPath);
        emptied.exec("DELETE FROM model_usage; DELETE FROM message; DELETE FROM session;");
        emptied.close();

        // Read-only commands also need the entire pre-marker cursor history,
        // before sync has had an opportunity to persist the marker.
        assert.deepEqual((await discoverSessionFiles(native.home, process.env, { probeWsl: true })).zcode, [preferred.dbPath]);
        assert.ok((await statusZcode()).includes(preferred.dbPath));
        const diagnostics = {};
        await cmdSync(["--auto", "--from-retry", "--source=zcode"], {
          cursorStoreOptions: { forceV2 }, scanSources: ["zcode"], diagnostics,
        });
        assert.equal(diagnostics.cursor_commits, 1, "an empty incremental sync must commit the new ownership marker");
        assert.equal(fs.readFileSync(queuePath, "utf8"), first, "the alternate 3000 tokens must not join the old 900-token ledger");
        assert.equal(fs.readFileSync(projectQueuePath, "utf8"), firstProject);
        const upgraded = await readCursorStateSummary({ trackerDir });
        assert.equal(upgraded.mode, forceV2 ? "v2" : "legacy");
        assert.deepEqual(upgraded.cursors.zcodeInstallSelection, {
          mode, zcodeHome: process.env.ZCODE_HOME, dbPath: preferred.dbPath,
        }, "ownership is persisted even when the old database has no rows");
        const discovered = await discoverSessionFiles(native.home, process.env, { probeWsl: true });
        assert.deepEqual(discovered.zcode, [preferred.dbPath]);
        assert.deepEqual(await scanZcodeSessions(discovered.zcode), []);
        const status = await statusZcode();
        assert.ok(status.includes(preferred.dbPath));
        assert.ok(!status.includes(alternate.dbPath));

        const restored = new DatabaseSync(preferred.dbPath);
        insertSession(restored, { id: "old-preferred", directory: "/repo/preferred" });
        insertModelUsage(restored, { id: "new-request", sessionId: "old-preferred", startedAt: T0 + 60000, input: 100, output: 100 });
        restored.close();
        await cmdSync(["--auto", "--source=zcode"], { cursorStoreOptions: { forceV2 }, scanSources: ["zcode"] });
        const updated = fs.readFileSync(queuePath, "utf8");
        const updatedProject = fs.readFileSync(projectQueuePath, "utf8");
        assert.equal(queuedTotal(updated), 1100, "the original owner can still append new requests");
        await cmdSync(["--auto", "--source=zcode"], { cursorStoreOptions: { forceV2 }, scanSources: ["zcode"] });
        assert.equal(fs.readFileSync(queuePath, "utf8"), updated, "a repeated sync does not count the new request twice");
        assert.equal(fs.readFileSync(projectQueuePath, "utf8"), updatedProject);
      } finally {
        restoreHome();
        for (const [key, value] of Object.entries(previousEnv)) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      }
    });
  }
}

sqliteTest("saved ZCode ownership survives an unavailable install without changing explicit modes or homes", (t) => {
  const native = buildDb(t, (db) => insertSession(db, { id: "native" }));
  const other = buildDb(t, (db) => insertSession(db, { id: "wsl" }));
  const selection = { mode: "wsl-first", zcodeHome: null, dbPath: other.dbPath };
  const env = { TOKENTRACKER_WSL_MODE: "wsl-first" };
  fs.unlinkSync(other.dbPath);
  assert.deepEqual(resolveZcodeInstallPaths({ nativeValue: native.dbPath, wslValue: null }, env,
    { platform: "win32", selection }), { native: other.dbPath, wsl: null });
  assert.deepEqual(resolveZcodeInstallPaths({ nativeValue: native.dbPath, wslValue: null },
    { TOKENTRACKER_WSL_MODE: "native-only" }, { platform: "win32", selection }), { native: native.dbPath, wsl: null });
  const replacement = buildDb(t, (db) => insertSession(db, { id: "replacement" }));
  assert.deepEqual(resolveZcodeInstallPaths({ nativeValue: replacement.dbPath, wslValue: null },
    { ...env, ZCODE_HOME: path.join(replacement.home, ".zcode") },
    { platform: "win32", selection }), { native: replacement.dbPath, wsl: null });
  const nativeSelection = { mode: "wsl-first", zcodeHome: null, dbPath: native.dbPath };
  assert.deepEqual(resolveZcodeInstallPaths({ nativeValue: native.dbPath, wslValue: replacement.dbPath }, env,
    { platform: "win32", selection: nativeSelection }), { native: native.dbPath, wsl: null },
  "discovering a new preferred install must not replace the already-counted fallback");
});

sqliteTest("Codex and ZCode lineage remains independent when their session IDs collide", async (t) => {
  const { dbPath } = buildDb(t, (db) => {
    insertSession(db, { id: "root" });
    insertSession(db, { id: "child", parentId: "root" });
    insertModelUsage(db, { id: "root-request", sessionId: "root", input: 100, output: 200 });
    insertModelUsage(db, { id: "child-request", sessionId: "child", input: 200, output: 300 });
  });
  const zcode = await scanZcodeSessions(dbPath);
  const codex = zcode.map((row) => ({ ...row, source: "codex", session_hash: `codex-${row.session_id}` }));
  const browser = listSessionsForBrowser([...zcode, ...codex]).sessions;
  for (const source of ["codex", "zcode"]) {
    const root = browser.find((row) => row.source === source && row.session_id === "root");
    const child = browser.find((row) => row.source === source && row.session_id === "child");
    assert.equal(root.direct_subagent_count, 1);
    assert.equal(root.combined_total_tokens, 800);
    assert.equal(child.parent_session_hash, root.session_hash);
    assert.equal(child.root_session_hash, root.session_hash);
    assert.equal(root.parent_link_conflict, false);
    assert.equal(child.parent_link_conflict, false);
  }
  assert.equal(summarizeSessions([...zcode, ...codex]).subagents[0].calls, 2);
});

sqliteTest("forked ZCode history matches the usage ledger without copied token or speed samples", async (t) => {
  const { home, dbPath } = buildDb(t, (db) => {
    insertSession(db, { id: "original" });
    insertSession(db, { id: "fork", created: T0 + 3600000 });
    insertModelUsage(db, { id: "1-original", sessionId: "original", input: 100, output: 1000, durationMs: 3000 });
    insertModelUsage(db, { id: "2-copy", sessionId: "fork", input: 100, output: 1000, durationMs: 3000 });
    insertModelUsage(db, { id: "3-tail", sessionId: "fork", startedAt: T0 + 3600000, input: 200, output: 1000, durationMs: 4000 });
  });
  const queuePath = path.join(home, "queue.jsonl");
  await parseOpencodeDbIncremental({
    dbMessages: readZcodeDbMessages(dbPath), dbPath, cursors: {},
    queuePath, source: "zcode", cursorKey: "zcode",
  });
  const latest = new Map(fs.readFileSync(queuePath, "utf8").trim().split("\n").map((line) => {
    const row = JSON.parse(line);
    return [`${row.source}:${row.model}:${row.hour_start}`, row];
  }));
  const ledgerTotal = [...latest.values()].reduce((sum, row) => sum + row.total_tokens, 0);
  const rows = await scanZcodeSessions(dbPath);
  assert.equal(rows.reduce((sum, row) => sum + row.total_tokens, 0), ledgerTotal);
  assert.equal(ledgerTotal, 2300);
  const fork = rows.find((row) => row.session_id === "fork");
  assert.equal(fork.total_tokens, 1200);
  assert.equal(fork.api_duration_ms, 4000);
  assert.equal(fork.performance.estimated_request_count, 1);
  assert.equal(fork.performance.estimated_output_tokens, 1000);
});

wslTest("both-install cache preserves the complete union across cache hits, appends and read failures", async (t) => {
  const { native, other } = buildDualDbs(t);
  const restoreHome = withHome(native.home);
  const previousZcodeHome = process.env.ZCODE_HOME;
  const previousMode = process.env.TOKENTRACKER_WSL_MODE;
  const discoverWslHome = wsl.discoverWslHome;
  process.env.ZCODE_HOME = path.join(native.home, ".zcode");
  process.env.TOKENTRACKER_WSL_MODE = "both";
  wsl.discoverWslHome = (provider) => provider === ".zcode" ? path.join(other.home, ".zcode") : null;
  try {
    const first = await buildSessionAnalytics({ home: native.home, force: true });
    assert.equal(first.length, 3);
    assert.equal(first.reduce((sum, row) => sum + row.total_tokens, 0), 4400);
    assert.equal(new Set(first.map((row) => row._cache_key)).size, 3);
    const cached = await buildSessionAnalytics({ home: native.home, cacheTtlMs: 0 });
    assert.equal(cached.length, 3);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const db = new DatabaseSync(other.dbPath);
    insertSession(db, { id: "new-wsl" });
    insertModelUsage(db, { id: "new-wsl-request", sessionId: "new-wsl", input: 100, output: 100 });
    db.close();
    const appended = await buildSessionAnalytics({ home: native.home, cacheTtlMs: 0 });
    assert.equal(appended.length, 4);
    assert.equal(appended.reduce((sum, row) => sum + row.total_tokens, 0), 4600);
    const sidecar = resolveSessionSidecarPath(native.home);
    const beforeSidecar = fs.readFileSync(sidecar, "utf8");
    const beforeMeta = fs.readFileSync(`${sidecar}.meta.json`, "utf8");
    const healthy = fs.readFileSync(other.dbPath);
    fs.writeFileSync(other.dbPath, "unreadable sqlite snapshot");
    for (const force of [false, true]) {
      const failed = await buildSessionAnalytics({ home: native.home, cacheTtlMs: 0, force });
      assert.equal(failed.skippedFiles, 1);
      assert.equal(failed.length, 4);
      assert.equal(fs.readFileSync(sidecar, "utf8"), beforeSidecar);
      assert.equal(fs.readFileSync(`${sidecar}.meta.json`, "utf8"), beforeMeta);
    }
    fs.writeFileSync(other.dbPath, healthy);
    assert.equal((await buildSessionAnalytics({ home: native.home, cacheTtlMs: 0 })).skippedFiles, 0);
  } finally {
    wsl.discoverWslHome = discoverWslHome;
    if (previousZcodeHome === undefined) delete process.env.ZCODE_HOME;
    else process.env.ZCODE_HOME = previousZcodeHome;
    if (previousMode === undefined) delete process.env.TOKENTRACKER_WSL_MODE;
    else process.env.TOKENTRACKER_WSL_MODE = previousMode;
    restoreHome();
  }
});
wslTest("zcode discovery follows the WSL install when no native db exists", async (t) => {
  const nativeHome = fs.mkdtempSync(path.join(os.tmpdir(), "tt-zcode-native-empty-"));
  const wslHome = fs.mkdtempSync(path.join(os.tmpdir(), "tt-zcode-wsl-"));
  t.after(() => {
    fs.rmSync(nativeHome, { recursive: true, force: true });
    fs.rmSync(wslHome, { recursive: true, force: true });
  });
  const wslDb = path.join(wslHome, "cli", "db", "db.sqlite");
  fs.mkdirSync(path.dirname(wslDb), { recursive: true });
  const db = createFixtureDb(wslDb);
  insertSession(db, { id: "sess-wsl", directory: "/home/dev/repo", created: T0 });
  db.close();

  const discovered = await discoverSessionFiles(nativeHome, {
    ZCODE_HOME: path.join(nativeHome, ".zcode"),
    TOKENTRACKER_WSL_MODE: "wsl-first",
  }, { discoverWslHome: () => wslHome, probeWsl: true });
  assert.deepEqual(discovered.zcode, [wslDb]);
});

wslTest("an empty WSL db must not shadow the populated native one", async (t) => {
  const nativeHome = fs.mkdtempSync(path.join(os.tmpdir(), "tt-zcode-native-full-"));
  const wslHome = fs.mkdtempSync(path.join(os.tmpdir(), "tt-zcode-wsl-shell-"));
  t.after(() => {
    fs.rmSync(nativeHome, { recursive: true, force: true });
    fs.rmSync(wslHome, { recursive: true, force: true });
  });
  // Native install with a real session, WSL install that only ran once and
  // keeps an empty database (observed on a real machine): under the default
  // wsl-first single pick the shell db evicted the populated native one and
  // the browser showed zero ZCode sessions. The mode pick must yield to the
  // install that actually holds content.
  const nativeDb = path.join(nativeHome, ".zcode", "cli", "db", "db.sqlite");
  fs.mkdirSync(path.dirname(nativeDb), { recursive: true });
  const native = createFixtureDb(nativeDb);
  insertSession(native, { id: "sess-native-real", directory: "C:\\repo\\native", created: T0 });
  insertModelUsage(native, { id: "n1", sessionId: "sess-native-real", startedAt: T0, input: 500, output: 400, durationMs: 3000 });
  native.close();
  const wslDb = path.join(wslHome, "cli", "db", "db.sqlite");
  fs.mkdirSync(path.dirname(wslDb), { recursive: true });
  createFixtureDb(wslDb).close();

  const discovered = await discoverSessionFiles(nativeHome, {
    ZCODE_HOME: path.join(nativeHome, ".zcode"),
    TOKENTRACKER_WSL_MODE: "wsl-first",
  }, { discoverWslHome: () => wslHome, probeWsl: true });
  assert.deepEqual(discovered.zcode, [nativeDb]);

  // "both" still reads every path; the empty db simply contributes nothing.
  const both = await discoverSessionFiles(nativeHome, {
    ZCODE_HOME: path.join(nativeHome, ".zcode"),
    TOKENTRACKER_WSL_MODE: "both",
  }, { discoverWslHome: () => wslHome, probeWsl: true });
  assert.deepEqual([...both.zcode].sort(), [nativeDb, wslDb].sort());

  // End to end: the populated native sessions reach the analytics build even
  // though the shell WSL db sits beside them.
  const built = await buildSessionAnalytics({ home: nativeHome, force: true });
  const zcodeBuilt = built.filter((row) => row.source === "zcode");
  assert.equal(zcodeBuilt.length, 1);
  assert.equal(zcodeBuilt[0].session_id, "sess-native-real");
  assert.equal(zcodeBuilt[0].total_tokens, 500 + 400);
});

wslTest("zcode discovery skips WSL for an injected home unless probeWsl opts in", async (t) => {
  const nativeHome = fs.mkdtempSync(path.join(os.tmpdir(), "tt-zcode-isolated-"));
  const wslHome = fs.mkdtempSync(path.join(os.tmpdir(), "tt-zcode-wsl-decoy-"));
  t.after(() => {
    fs.rmSync(nativeHome, { recursive: true, force: true });
    fs.rmSync(wslHome, { recursive: true, force: true });
  });
  let probed = false;
  // A custom home must stay isolated: discoverWslHome resolves \\wsl$ against
  // the machine, not `home`, so probing would splice the live WSL install's
  // sessions into a tree the caller expects to control.
  const discovered = await discoverSessionFiles(nativeHome, {
    ZCODE_HOME: path.join(nativeHome, ".zcode"),
    TOKENTRACKER_WSL_MODE: "wsl-first",
  }, { discoverWslHome: () => { probed = true; return wslHome; } });
  assert.equal(probed, false);
  assert.deepEqual(discovered.zcode, []);
});

sqliteTest("warm ZCode v53 session cache and CSV cannot retain an unproved legacy gateway supplement", async t => {
  const {home,dbPath}=buildDb(t,db=>{
    insertSession(db,{id:"gateway-warm",directory:"fixture/project",created:T0,updated:T0+60000});
    insertModelUsage(db,{id:"native",sessionId:"gateway-warm",startedAt:T0,output:10,durationMs:1000,model:"glm-5.3"});
  });
  const restoreHome=withHome(home);t.after(restoreHome);
  const previous={ZCODE_HOME:process.env.ZCODE_HOME,TOKENTRACKER_WSL_MODE:process.env.TOKENTRACKER_WSL_MODE,TOKENTRACKER_AGENT2API_DB:process.env.TOKENTRACKER_AGENT2API_DB,TOKENTRACKER_TRASH_DIR:process.env.TOKENTRACKER_TRASH_DIR};
  const gatewayDb=path.join(home,"fixture-agent2api.db");
  Object.assign(process.env,{ZCODE_HOME:path.join(home,".zcode"),TOKENTRACKER_WSL_MODE:"native-only",TOKENTRACKER_AGENT2API_DB:gatewayDb,TOKENTRACKER_TRASH_DIR:path.join(home,"trash")});
  t.after(()=>{for(const [key,value] of Object.entries(previous)){if(value===undefined)delete process.env[key];else process.env[key]=value;}});
  const {sqliteSidecarFingerprint}=require("../src/lib/rollout/core/sqlite");
  const db=new DatabaseSync(gatewayDb);
  db.exec("CREATE TABLE requests(row_id INTEGER PRIMARY KEY, ts INTEGER, client TEXT, client_model TEXT, model TEXT, prompt_tokens INTEGER, completion_tokens INTEGER, cache_read_tokens INTEGER, status INTEGER)");
  // Legacy sidecar read past the genuine old watermark (the second row).
  const put=db.prepare("INSERT INTO requests VALUES (?,?,?,?,?,?,?,?,?)");
  put.run(1,T0-300000,"ZCode","glm-5.3","glm-5.3",50,5,0,200);
  put.run(2,T0,"ZCode","glm-5.3","glm-5.3",100,10,40,200);
  db.close();
  const trackerDir=path.dirname(resolveSessionSidecarPath(home));
  const store=await openCursorStore({trackerDir});
  const fingerprint=sqliteSidecarFingerprint(gatewayDb);
  store.cursors.agent2api={lastRowId:2,fingerprint};
  await store.commit();
  const first=await buildSessionAnalytics({home,force:true});
  const oldRow=first.find(row=>row.source==="zcode");
  assert.equal(oldRow.total_tokens,110);
  const sidecar=resolveSessionSidecarPath(home),metaPath=sidecar+".meta.json";
  const meta=JSON.parse(fs.readFileSync(metaPath,"utf8"));
  // Strip the new source-specific marker to emulate an old v53 warm cache.
  delete meta.zcode_gateway_policy;
  const oldSidecar=fs.readFileSync(sidecar,"utf8").trim().split(/\n/).map(line=>{
    const row=JSON.parse(line);
    if(row.source==="zcode"){delete row.gateway_usage_policy;delete row.gateway_usage_status;}
    return JSON.stringify(row);
  }).join("\n")+"\n";
  fs.writeFileSync(sidecar,oldSidecar);
  meta.hashes.sidecar=require("node:crypto").createHash("sha256").update(oldSidecar).digest("hex");
  fs.writeFileSync(metaPath,JSON.stringify(meta));
  // Upgrade sees only a legacy cursor at row one, without verified fingerprint.
  store.cursors.agent2api={lastRowId:1};
  store.cursors.gatewayObservations={version:1,gateways:{agent2api:{legacyBoundary:1,legacyFingerprint:null,segments:[{overlapUnknown:true}]}}};
  await store.commit();
  const {readZcodeGatewayPolicy,projectZcodeGatewayRow,sessionsToCsv}=require("../src/lib/session-analytics");
  const projected=projectZcodeGatewayRow(JSON.parse(oldSidecar.split(/\n/)[0]),await readZcodeGatewayPolicy({home}));
  assert.equal(projected.total_tokens,10,"warm direct-sidecar fallback cannot expose the old mixed input");
  assert.equal(projected.usage_precision,"reported_incomplete");
  assert.equal(projected.usage_precision_by_component.input,"unavailable");
  const second=await buildSessionAnalytics({home,force:false,cacheTtlMs:300000});
  const current=second.filter(row=>row.source==="zcode");
  assert.equal(current.length,1);
  assert.equal(current[0].total_tokens,10);
  assert.equal(current[0].gateway_usage_status,"unverified");
  const rows=summarizeSessions(current,{includeSessions:true}).sessions;
  const legacyHeader="session_hash,source,project_key,model,model_usage_json,started_at,ended_at,duration_ms,turns,edit_turns,retry_turns,subagent_calls,total_tokens,cost_usd,productive,first_pass,one_shot";
  const legacyCsv=sessionsToCsv(rows);
  assert.equal(legacyCsv.split("\n")[0],legacyHeader,"default schema remains compatible with old consumers");
  assert.equal(sessionsToCsv([]),legacyHeader+"\n");
  assert.equal(sessionsToCsv(rows,null),legacyCsv);
  assert.equal(sessionsToCsv(rows,{includePrecision:"true"}),legacyCsv);
  assert.equal(legacyCsv.includes('"110"'),false,"legacy format must not add the unknown gateway amount");
  assert.match(legacyCsv,/"10"/);
  const csv=sessionsToCsv(rows,{includePrecision:true});
  assert.equal(csv.split("\n")[0],legacyHeader+",usage_precision,gateway_usage_status");
  assert.match(csv,/"reported_incomplete","unverified"/);
  assert.equal(csv.includes('"110"'),false);
  assert.equal(csv.split("\n")[1].replace(/,"reported_incomplete","unverified"$/,""),legacyCsv.split("\n")[1],"extension changes attribution columns, never usage or cost");
  // Exercise the actual local HTTP consumer: old/default and explicit false
  // keep the original bytes, while an explicit request adds the precision.
  const {handleSessionInsights}=require("../src/lib/local-api/sessions");
  const exportHttp=async (query)=>{
    const headers={};let content="";const res={setHeader(key,value){headers[key]=value;},end(body){content=body;}};
    await handleSessionInsights({url:new URL(`http://localhost/functions/tokentracker-session-insights?format=csv${query}`),res,
      json(){throw new Error("expected a CSV response");},qp:path.join(trackerDir,"queue.jsonl"),sessionsWarmupInFlight:()=>true,
      readSessionSidecarRows:async()=>structuredClone(current),loadSessionQueueRows:async()=>[],getTimeZoneContext:()=>({})});
    assert.equal(res.statusCode,200);assert.equal(headers["Content-Type"],"text/csv; charset=utf-8");
    return content;
  };
  assert.equal(await exportHttp(""),legacyCsv);
  assert.equal(await exportHttp("&include_precision=0"),legacyCsv);
  assert.equal(await exportHttp("&include_precision=1"),csv);
});

sqliteTest("gateway proof loss preserves native-only ZCode B and only removes A's applied legacy credit during an unreadable native DB warm fallback", async t => {
  const {home,dbPath}=buildDb(t,db=>{
    insertSession(db,{id:"fixture-A",directory:"fixture/a",created:T0,updated:T0+120000});
    insertSession(db,{id:"fixture-B",directory:"fixture/b",created:T0+60000,updated:T0+120000});
    insertModelUsage(db,{id:"a-inputless",sessionId:"fixture-A",startedAt:T0,output:10,durationMs:1000,model:"glm-5.3"});
    insertModelUsage(db,{id:"a-native",sessionId:"fixture-A",startedAt:T0+60000,input:80,output:20,durationMs:1000,model:"glm-5.3"});
    insertModelUsage(db,{id:"b-native",sessionId:"fixture-B",startedAt:T0+60000,input:70,output:20,durationMs:2000,model:"glm-5.3"});
  });
  // The real CLI resolves provider roots from its process environment. Use
  // the same narrow runtime allowlist as the title-upgrade fixture, rather
  // than assuming withHome alone hides explicit provider path overrides.
  const external=path.join(home,"external-fixture"), externalCodex=path.join(external,"codex");
  const codexSessions=path.join(externalCodex,"sessions","2026","10","08");
  fs.mkdirSync(codexSessions,{recursive:true});
  fs.writeFileSync(path.join(codexSessions,"rollout-2026-10-08T10-00-00-external-id.jsonl"),[
    {timestamp:iso(T0),type:"session_meta",payload:{id:"external-codex",cwd:external}},
    {timestamp:iso(T0+1000),type:"turn_context",payload:{model:"gpt-6"}},
    {timestamp:iso(T0+2000),type:"event_msg",payload:{type:"token_count",info:{total_token_usage:{input_tokens:9000,output_tokens:1000}}}},
  ].map(row=>JSON.stringify(row)).join("\n")+"\n");
  const externalTm=path.join(external,"tm.sqlite");
  const tm=new DatabaseSync(externalTm);
  try {
    tm.exec("CREATE TABLE sessions(session_key TEXT PRIMARY KEY, entry_json TEXT)");
    tm.prepare("INSERT INTO sessions VALUES (?,?)").run("zcode:fixture-A",JSON.stringify({sessionId:"fixture-A",
      periods:{allTime:{inputTokens:9000,outputTokens:1000}}}));
  } finally {tm.close();}
  const originalEnv={...process.env};
  t.after(()=>{
    for(const name of Object.keys(process.env)) delete process.env[name];
    Object.assign(process.env,originalEnv);
    // Assert restoration without ever including ambient values in a failure.
    assert.ok(Object.keys(process.env).length===Object.keys(originalEnv).length &&
      Object.keys(originalEnv).every(name=>process.env[name]===originalEnv[name]),"restore environment exactly");
  });
  Object.assign(process.env,{CODEX_HOME:externalCodex,TOKENTRACKER_TOKEN_MONITOR_DB:externalTm,
    TOKENTRACKER_DISABLE_TOKEN_MONITOR:"0",OPENCODE_HOME:external,XDG_DATA_HOME:external});
  const inheritedRuntimeKeys=new Set(["PATH","PATHEXT","SYSTEMROOT","WINDIR","COMSPEC","NODE_PATH","NODE_TEST_CONTEXT","LANG","LANGUAGE","LC_ALL","LC_CTYPE","TZ"]);
  for(const name of Object.keys(process.env)){
    if(!inheritedRuntimeKeys.has(name.toUpperCase())) delete process.env[name];
  }
  const gatewayDb=path.join(home,"fixture-agent2api.db");
  Object.assign(process.env,{HOME:home,USERPROFILE:home,APPDATA:path.join(home,"AppData","Roaming"),
    LOCALAPPDATA:path.join(home,"AppData","Local"),TMPDIR:home,TMP:home,TEMP:home,
    CODEX_HOME:path.join(home,".codex"),XDG_DATA_HOME:path.join(home,".local","share"),
    XDG_CONFIG_HOME:path.join(home,".config"),XDG_STATE_HOME:path.join(home,".local","state"),
    XDG_CACHE_HOME:path.join(home,".cache"),TOKENTRACKER_DISABLE_TOKEN_MONITOR:"1",
    ZCODE_HOME:path.join(home,".zcode"),TOKENTRACKER_WSL_MODE:"native-only",
    TOKENTRACKER_AGENT2API_DB:gatewayDb,TOKENTRACKER_TRASH_DIR:path.join(home,"trash")});
  assert.equal(os.homedir(),home);
  assert.equal(process.env.CODEX_HOME,path.join(home,".codex"));
  assert.equal(process.env.TOKENTRACKER_TOKEN_MONITOR_DB,undefined);
  assert.equal(process.env.OPENCODE_HOME,undefined);
  const {sqliteSidecarFingerprint}=require("../src/lib/rollout/core/sqlite");
  let db=new DatabaseSync(gatewayDb);
  db.exec("CREATE TABLE requests(row_id INTEGER PRIMARY KEY, ts INTEGER, client TEXT, client_model TEXT, model TEXT, prompt_tokens INTEGER, completion_tokens INTEGER, cache_read_tokens INTEGER, status INTEGER)");
  db.prepare("INSERT INTO requests VALUES (?,?,?,?,?,?,?,?,?)").run(1,T0,"ZCode","glm-5.3","glm-5.3",100,10,40,200);db.close();
  const trackerDir=path.dirname(resolveSessionSidecarPath(home));
  const store=await openCursorStore({trackerDir});store.cursors.agent2api={lastRowId:1,fingerprint:sqliteSidecarFingerprint(gatewayDb)};await store.commit();
  const first=await buildSessionAnalytics({home,force:true});
  assert.equal(first.length,2,"the synthetic external Codex root must not enter session inventory");
  const byID=rows=>Object.fromEntries(rows.filter(row=>row.source==="zcode").map(row=>[row.session_id,row]));
  const before=byID(first);
  assert.equal(before["fixture-A"].total_tokens,210);assert.equal(before["fixture-A"].gateway_usage_policy.native_only,false);
  assert.equal(before["fixture-A"].gateway_usage_policy.native.tokens.total_tokens,110);
  assert.equal(before["fixture-B"].total_tokens,90);assert.equal(before["fixture-B"].gateway_usage_policy.native_only,true);
  // New bytes invalidate the complete historical gateway fingerprint. The native
  // database temporarily becomes unreadable, forcing the actual warm fallback.
  db=new DatabaseSync(gatewayDb);db.prepare("INSERT INTO requests VALUES (?,?,?,?,?,?,?,?,?)").run(2,T0+999999,"ZCode","glm-5.3","glm-5.3",50,2,0,200);db.close();
  const nativeBytes=fs.readFileSync(dbPath);
  fs.writeFileSync(dbPath,"not a sqlite database");
  const {sessionsToCsv}=require("../src/lib/session-analytics");
  const after=await buildSessionAnalytics({home,force:false,cacheTtlMs:300000});
  assert.equal(after.length,2,"the warm fallback must retain only the two intended native sessions");
  assert.equal(after.skippedFiles,1);
  const current=byID(after);
  assert.equal(current["fixture-A"].total_tokens,110,"keep A's independently measured native input and output, not just output");
  assert.equal(current["fixture-A"].tokens.input_tokens,80);
  assert.equal(current["fixture-A"].model_usage[0].total_tokens,110);
  assert.equal(current["fixture-A"].usage_buckets.reduce((sum,row)=>sum+row.total_tokens,0),110);
  assert.equal(current["fixture-A"].gateway_usage_status,"unverified_cached_input");
  assert.equal(current["fixture-B"].total_tokens,90,"B never used a gateway credit, so losing A's proof must not reduce B");
  assert.deepEqual(current["fixture-B"].tokens,before["fixture-B"].tokens);
  const rows=summarizeSessions(after,{includeSessions:true}).sessions;
  const csv=sessionsToCsv(rows);
  const extendedCsv=sessionsToCsv(rows,{includePrecision:true});
  assert.match(csv,/"110"/);assert.match(csv,/"90"/);assert.equal(csv.includes('"210"'),false);
  assert.match(extendedCsv,/"reported_incomplete","unverified_cached_input"/);
  assert.equal(extendedCsv.includes('"210"'),false);
  // The real CLI entry point also preserves the legacy default and opts in to
  // precise metadata. The output files stay inside this synthetic test home.
  const {cmdSessions}=require("../src/commands/sessions");
  const cliLegacy=path.join(home,"legacy.csv"),cliExtended=path.join(home,"precision.csv");
  await cmdSessions(["--format","csv","--no-git","--out",cliLegacy]);
  await cmdSessions(["--format","csv","--include-precision","--no-git","--out",cliExtended]);
  assert.equal(fs.readFileSync(cliLegacy,"utf8"),csv);
  assert.equal(fs.readFileSync(cliExtended,"utf8"),extendedCsv);
  assert.equal(fs.readFileSync(cliExtended,"utf8").includes('"10000"'),false,"external synthetic TM totals must not appear in the CLI export");
  // A healthy subsequent re-read still has a missing input for A's first
  // request even though its second request has measured input of its own.
  fs.writeFileSync(dbPath,nativeBytes);
  const recovered=byID(await buildSessionAnalytics({home,force:true}));
  assert.equal(recovered["fixture-A"].total_tokens,110);
  assert.equal(recovered["fixture-A"].gateway_usage_policy.native_only,true);
  assert.equal(recovered["fixture-A"].usage_precision,"reported_incomplete");
  assert.equal(recovered["fixture-A"].cost_is_partial,true);
  assert.equal(recovered["fixture-B"].total_tokens,90);
  assert.equal(recovered["fixture-B"].usage_precision,"reported");
});

sqliteTest("warm Token Monitor replacement cannot leave stale flat components or edit ratios in a projected session summary", async t => {
  const {home,dbPath}=buildDb(t,db=>{
    for(const id of ["tm-mixed","tm-native","tm-no-edit"]) insertSession(db,{id,directory:`fixture/${id}`,created:T0,updated:T0+120000});
    insertModelUsage(db,{id:"a-inputless",sessionId:"tm-mixed",startedAt:T0,output:10,durationMs:1000,model:"glm-5.3"});
    insertModelUsage(db,{id:"a-native",sessionId:"tm-mixed",startedAt:T0+60000,input:80,output:20,durationMs:1000,model:"glm-5.3"});
    insertTurn(db,"tm-mixed","edit-turn");insertTool(db,"tm-mixed","edit-turn","Edit");
    insertModelUsage(db,{id:"b-native",sessionId:"tm-native",startedAt:T0+60000,input:70,output:20,durationMs:2000,model:"glm-5.3"});
    insertModelUsage(db,{id:"c-inputless",sessionId:"tm-no-edit",startedAt:T0+120000,output:7,durationMs:1000,model:"glm-5.3"});
  });
  const restoreHome=withHome(home);t.after(restoreHome);
  const vars=["ZCODE_HOME","TOKENTRACKER_WSL_MODE","TOKENTRACKER_AGENT2API_DB","TOKENTRACKER_TRASH_DIR","TOKENTRACKER_TOKEN_MONITOR_DB","TOKENTRACKER_DISABLE_TOKEN_MONITOR"];
  const previous=Object.fromEntries(vars.map(key=>[key,process.env[key]]));
  const gatewayDb=path.join(home,"fixture-agent2api.db"), tmDb=path.join(home,"fixture-tm.sqlite");
  Object.assign(process.env,{ZCODE_HOME:path.join(home,".zcode"),TOKENTRACKER_WSL_MODE:"native-only",TOKENTRACKER_AGENT2API_DB:gatewayDb,TOKENTRACKER_TRASH_DIR:path.join(home,"trash"),TOKENTRACKER_TOKEN_MONITOR_DB:tmDb,TOKENTRACKER_DISABLE_TOKEN_MONITOR:"0"});
  const {resetTokenMonitorSpeedCacheForTests}=require("../src/lib/token-monitor-speed");resetTokenMonitorSpeedCacheForTests();
  t.after(()=>{resetTokenMonitorSpeedCacheForTests();for(const [key,value] of Object.entries(previous)){if(value===undefined)delete process.env[key];else process.env[key]=value;}});
  let db=new DatabaseSync(tmDb);db.exec("CREATE TABLE sessions(session_key TEXT PRIMARY KEY, entry_json TEXT)");
  const tm=db.prepare("INSERT INTO sessions VALUES (?,?)");
  const tmRow=(id,input,output)=>JSON.stringify({sessionId:id,periods:{allTime:{inputTokens:input,outputTokens:output}}});
  tm.run("zcode:tm-mixed",tmRow("tm-mixed",900,100));tm.run("zcode:tm-native",tmRow("tm-native",100,20));tm.run("zcode:tm-no-edit",JSON.stringify({sessionId:"tm-no-edit",periods:{allTime:{inputTokens:60,cacheReadTokens:5,cacheWriteTokens:7,outputTokens:20,reasoningTokens:8}}}));db.close();
  db=new DatabaseSync(gatewayDb);db.exec("CREATE TABLE requests(row_id INTEGER PRIMARY KEY, ts INTEGER, client TEXT, client_model TEXT, model TEXT, prompt_tokens INTEGER, completion_tokens INTEGER, cache_read_tokens INTEGER, status INTEGER)");
  const put=db.prepare("INSERT INTO requests VALUES (?,?,?,?,?,?,?,?,?)");
  put.run(1,T0,"ZCode","glm-5.3","glm-5.3",100,10,40,200);put.run(2,T0+120000,"ZCode","glm-5.3","glm-5.3",20,7,0,200);db.close();
  const {sqliteSidecarFingerprint}=require("../src/lib/rollout/core/sqlite");const trackerDir=path.dirname(resolveSessionSidecarPath(home));
  const store=await openCursorStore({trackerDir});store.cursors.agent2api={lastRowId:2,fingerprint:sqliteSidecarFingerprint(gatewayDb)};await store.commit();
  const before=await buildSessionAnalytics({home,force:true});const byID=Object.fromEntries(before.filter(row=>row.source==="zcode").map(row=>[row.session_id,row]));
  assert.equal(byID["tm-mixed"].usage_source,"token-monitor-archive");assert.equal(byID["tm-mixed"].total_tokens,1000);assert.equal(byID["tm-mixed"].input_tokens,900);assert.equal(byID["tm-mixed"].output_tokens,100);assert.equal(byID["tm-mixed"].tokens_per_edit,1000);
  assert.equal(byID["tm-mixed"].gateway_usage_policy.native.tokens.total_tokens,110);assert.equal(byID["tm-native"].gateway_usage_policy.native_only,true);
  assert.equal(byID["tm-no-edit"].cached_input_tokens,5);assert.equal(byID["tm-no-edit"].cache_creation_input_tokens,7);assert.equal(byID["tm-no-edit"].reasoning_output_tokens,8);
  // Real warm scan with missing legacy proof and unreadable native SQLite.
  db=new DatabaseSync(gatewayDb);db.prepare("INSERT INTO requests VALUES (?,?,?,?,?,?,?,?,?)").run(3,T0+999999,"ZCode","glm-5.3","glm-5.3",3,2,0,200);db.close();fs.writeFileSync(dbPath,"not a sqlite database");
  const after=await buildSessionAnalytics({home,force:false,cacheTtlMs:300000});assert.equal(after.skippedFiles,1);
  const summary=summarizeSessions(after,{includeSessions:true});const rows=Object.fromEntries(summary.sessions.map(row=>[row.session_hash,row]));
  const mixed=rows[byID["tm-mixed"].session_hash], native=rows[byID["tm-native"].session_hash], noEdit=rows[byID["tm-no-edit"].session_hash];
  assert.equal(mixed.total_tokens,110);assert.equal(mixed.tokens.input_tokens,80);assert.equal(mixed.tokens.output_tokens,30);
  assert.equal(mixed.input_tokens,80);assert.equal(mixed.output_tokens,30);assert.equal(mixed.cached_input_tokens,0);assert.equal(mixed.cache_creation_input_tokens,0);assert.equal(mixed.reasoning_output_tokens,0);
  assert.equal(mixed.tokens_per_edit,110);assert.equal(mixed.edit_turns,1);
  assert.equal(noEdit.total_tokens,7);assert.equal(noEdit.input_tokens,0);assert.equal(noEdit.output_tokens,7);assert.equal(noEdit.tokens_per_edit,null);
  assert.equal(noEdit.cached_input_tokens,0);assert.equal(noEdit.cache_creation_input_tokens,0);assert.equal(noEdit.reasoning_output_tokens,0);
  assert.equal(mixed.cost_per_edit,mixed.cost_usd);assert.equal(noEdit.cost_per_edit,null);
  // Native-only B was never mixed with gateway credits, so its already verified
  // Token Monitor supplement remains unchanged rather than being stripped globally.
  assert.equal(native.total_tokens,120);assert.deepEqual(native.tokens,byID["tm-native"].tokens);assert.equal(native.input_tokens,100);assert.equal(native.output_tokens,20);
  assert.equal(summary.summary.total_tokens,237);assert.equal(summary.summary.tokens_per_edit,110);
});

sqliteTest("ZCODE_HOME discovery feeds buildSessionAnalytics with stable per-session cache keys", async (t) => {
  const { home, dbPath } = buildDb(t, (db) => {
    insertSession(db, { id: "sess-a", directory: "C:\\repo\\a", title: "Root", created: T0, updated: T0 + 60000 });
    insertModelUsage(db, { id: "a1", sessionId: "sess-a", startedAt: T0, input: 1200, cacheRead: 1000, output: 800, durationMs: 4000, ttfb: 600 });
  });
  const previousZcodeHome = process.env.ZCODE_HOME;
  process.env.ZCODE_HOME = path.join(home, ".zcode");
  // Pin the WSL mode so a real WSL install on the test machine cannot pull
  // discovery away from the fixture's native db (default mode is wsl-first).
  const previousWslMode = process.env.TOKENTRACKER_WSL_MODE;
  process.env.TOKENTRACKER_WSL_MODE = "native-only";
  t.after(() => {
    if (previousZcodeHome === undefined) delete process.env.ZCODE_HOME;
    else process.env.ZCODE_HOME = previousZcodeHome;
    if (previousWslMode === undefined) delete process.env.TOKENTRACKER_WSL_MODE;
    else process.env.TOKENTRACKER_WSL_MODE = previousWslMode;
  });

  const discovered = await discoverSessionFiles(home);
  assert.deepEqual(discovered.zcode, [dbPath]);

  const first = await buildSessionAnalytics({ home, force: true });
  const zcodeFirst = first.filter((row) => row.source === "zcode");
  assert.equal(zcodeFirst.length, 1);
  assert.equal(zcodeFirst[0].session_id, "sess-a");
  assert.equal(zcodeFirst[0].total_tokens, 200 + 1000 + 800);

  // A claude transcript appearing later changes the overall signature, which
  // forces a rebuild pass. The untouched zcode db must come back from cache —
  // one row, unchanged content — never duplicated, and its cache key stays
  // unique per session (the db path plus the session id).
  await new Promise((resolve) => setTimeout(resolve, 20));
  const claudeDir = path.join(home, ".claude", "projects", "repo");
  fs.mkdirSync(claudeDir, { recursive: true });
  fs.writeFileSync(path.join(claudeDir, "cs1.jsonl"), [
    JSON.stringify({ type: "user", uuid: "u1", timestamp: iso(T0), sessionId: "cs1", message: { content: "hi" } }),
    JSON.stringify({ type: "assistant", uuid: "a1", parentUuid: "u1", timestamp: iso(T0 + 1000), sessionId: "cs1", message: { id: "a1", model: "claude-sonnet-4-5", usage: { input_tokens: 10, output_tokens: 20 }, stop_reason: "end_turn", content: [] } }),
    "",
  ].join("\n"));

  const second = await buildSessionAnalytics({ home, force: false, cacheTtlMs: 0 });
  const zcodeSecond = second.filter((row) => row.source === "zcode");
  assert.equal(zcodeSecond.length, 1);
  assert.equal(zcodeSecond[0].session_id, "sess-a");
  assert.equal(zcodeSecond[0].total_tokens, zcodeFirst[0].total_tokens);
  assert.equal(second.filter((row) => row.source === "claude").length, 1);
  const keys = second.map((row) => row._cache_key);
  assert.equal(keys.length, 2);
  assert.equal(new Set(keys).size, keys.length);
});

sqliteTest("ZCode sub-agent tool calls are counted per call, not per turn", async (t) => {
  const { dbPath } = buildDb(t, (db) => {
    insertSession(db, { id: "sess-sub", directory: "C:\\repo\\sub", title: "Sub-agents", created: T0, updated: T0 + 60000 });
    insertModelUsage(db, { id: "s1", sessionId: "sess-sub", startedAt: T0, input: 100, output: 40, durationMs: 2000 });
    insertTurn(db, "sess-sub", "turn-1", 0);
    insertTurn(db, "sess-sub", "turn-2", 0);
    // Two Agent calls inside ONE turn: a per-turn or per-message tally would
    // report 1 and understate what the session actually spawned.
    db.prepare("INSERT INTO tool_usage (id, session_id, turn_id, tool_name) VALUES (?, ?, ?, ?)")
      .run("call-1", "sess-sub", "turn-1", "Agent");
    db.prepare("INSERT INTO tool_usage (id, session_id, turn_id, tool_name) VALUES (?, ?, ?, ?)")
      .run("call-2", "sess-sub", "turn-1", "Agent");
    db.prepare("INSERT INTO tool_usage (id, session_id, turn_id, tool_name) VALUES (?, ?, ?, ?)")
      .run("call-3", "sess-sub", "turn-2", "task");
    // Ordinary tools must never reach the sub-agent tally.
    insertTool(db, "sess-sub", "turn-2", "Edit");
    insertTool(db, "sess-sub", "turn-2", "Read");
  });

  const rows = await scanZcodeSessions(dbPath);
  assert.equal(rows.length, 1);
  const row = rows[0];
  assert.equal(row.subagent_calls, 3, "three tool_usage rows, three calls");
  assert.deepEqual(row.subagent_types, { agent: 2, task: 1 }, "names are folded to lowercase and sorted");
  assert.equal(row.edit_turns, 1, "the Edit call still counts as one edit turn");
});

// KI-033 regression guards.
//
// The 2026-10-27 incident: ZCode's database is locked whenever its app is open,
// its `zcode-incomplete` marker then disabled every cache fast path, and the
// persistence gate refused to write anything while any source was incomplete.
// Together those turned a single unreadable database into a full 28.9s re-parse
// of every source on every request (1.3s with a cache, measured on real data).
sqliteTest("a first build that cannot read ZCode still persists a cache for the healthy sources", async (t) => {
  const { home, dbPath } = buildDb(t, (db) => {
    insertSession(db, { id: "kept", directory: "/repo/kept", created: T0 });
    insertModelUsage(db, { id: "kept", sessionId: "kept", input: 300, output: 200 });
  });
  // A Codex rollout next to it: an unrelated, healthy source.
  const codexDir = path.join(home, ".codex", "sessions", "2026", "10", "08");
  fs.mkdirSync(codexDir, { recursive: true });
  fs.writeFileSync(path.join(codexDir, "rollout-2026-10-08T10-00-00-codex-kept.jsonl"), [
    JSON.stringify({ timestamp: iso(T0), type: "session_meta", payload: { id: "codex-kept", cwd: "/repo/kept" } }),
    JSON.stringify({ timestamp: iso(T0 + 1000), type: "turn_context", payload: { model: "gpt-6" } }),
    JSON.stringify({
      timestamp: iso(T0 + 2000), type: "event_msg",
      payload: { type: "token_count", info: { total_token_usage: { input_tokens: 1000, output_tokens: 100 } } },
    }),
  ].join("\n") + "\n");

  const previousZcodeHome = process.env.ZCODE_HOME;
  const previousWslMode = process.env.TOKENTRACKER_WSL_MODE;
  process.env.ZCODE_HOME = path.join(home, ".zcode");
  process.env.TOKENTRACKER_WSL_MODE = "native-only";
  t.after(() => {
    if (previousZcodeHome === undefined) delete process.env.ZCODE_HOME;
    else process.env.ZCODE_HOME = previousZcodeHome;
    if (previousWslMode === undefined) delete process.env.TOKENTRACKER_WSL_MODE;
    else process.env.TOKENTRACKER_WSL_MODE = previousWslMode;
  });

  // Break the database BEFORE the first build: no cache exists yet.
  fs.writeFileSync(dbPath, "not a sqlite database");
  const sidecarPath = resolveSessionSidecarPath(home);
  const first = await buildSessionAnalytics({ home, force: true });
  assert.equal(first.skippedFiles, 1, "the unreadable database is reported");
  assert.equal(fs.existsSync(`${sidecarPath}.meta.json`), true, "a partial cache must be written, not withheld");
  assert.equal(
    fs.existsSync(`${sidecarPath}.meta.json.zcode-incomplete`), true,
    "and the failed source stays marked for retry",
  );

  // Second build: the healthy Codex source must come from cache, not a re-parse,
  // and the failed source must still be reported as skipped.
  const second = await buildSessionAnalytics({ home, cacheTtlMs: 900_000 });
  assert.equal(second.skippedFiles, 1);
  assert.equal(second.some((row) => row.source === "codex"), true);
});

sqliteTest("an incomplete source does not invalidate other sources' per-file cache", async (t) => {
  const { home, dbPath } = buildDb(t, (db) => {
    insertSession(db, { id: "z1" });
    insertModelUsage(db, { id: "z1", sessionId: "z1", input: 100, output: 100 });
  });
  const previousZcodeHome = process.env.ZCODE_HOME;
  const previousWslMode = process.env.TOKENTRACKER_WSL_MODE;
  process.env.ZCODE_HOME = path.join(home, ".zcode");
  process.env.TOKENTRACKER_WSL_MODE = "native-only";
  t.after(() => {
    if (previousZcodeHome === undefined) delete process.env.ZCODE_HOME;
    else process.env.ZCODE_HOME = previousZcodeHome;
    if (previousWslMode === undefined) delete process.env.TOKENTRACKER_WSL_MODE;
    else process.env.TOKENTRACKER_WSL_MODE = previousWslMode;
  });

  await buildSessionAnalytics({ home, force: true });
  const sidecarPath = resolveSessionSidecarPath(home);
  const before = fs.readFileSync(`${sidecarPath}.meta.json`, "utf8");
  const healthyDb = fs.readFileSync(dbPath);

  // Break ZCode with a marker already on disk (the incident's shape).
  fs.writeFileSync(dbPath, "not a sqlite database");
  fs.writeFileSync(`${sidecarPath}.meta.json.zcode-incomplete`, "1\n");

  const failed = await buildSessionAnalytics({ home, cacheTtlMs: 0 });
  assert.equal(failed.skippedFiles, 1);
  // The complete snapshot must survive: a failed source never overwrites it.
  assert.equal(fs.readFileSync(`${sidecarPath}.meta.json`, "utf8"), before);

  // The marker carries an attempt count so the retry can be bounded; a legacy
  // bare "1" is read as one attempt spent, never as unlimited retries.
  const marker = JSON.parse(fs.readFileSync(`${sidecarPath}.meta.json.zcode-incomplete`, "utf8"));
  assert.equal(marker.attempts, 2, "legacy marker counts as one attempt, this build adds one");
  assert.equal(Number.isFinite(Date.parse(marker.last_attempt_at)), true);

  fs.writeFileSync(dbPath, healthyDb);
  const recovered = await buildSessionAnalytics({ home, cacheTtlMs: 0 });
  assert.equal(recovered.skippedFiles, 0);
});

test("a sticky zcode selection on a stopped WSL distro yields nothing for the round (review P1-B)", () => {
  // TM #1438: the sticky install-selection keeps cursor ownership stable, but
  // its persisted UNC dbPath must not be read when the distro has stopped —
  // snapshotting the db over the UNC bridge would wake the whole distro for
  // zero new sessions. When the running list is enumerable and the distro is
  // down, the round yields no paths (cursors untouched; the next tick after
  // the distro starts resumes). An unknown running state keeps the sticky
  // path.
  const wslDbPath = "\\\\wsl$\\Asleep\\home\\u\\.zcode\\cli\\db\\db.sqlite";
  const cursors = { zcodeInstallSelection: { mode: "wsl-first", zcodeHome: null, dbPath: wslDbPath } };
  const env = { TOKENTRACKER_WSL_MODE: "wsl-first" };
  const wslProbe = require("../src/lib/wsl-probe");

  // Distro is down (enumerable running list without it) -> nothing this round.
  const originalProbe = wslProbe.probeRunningWslNames;
  wslProbe.probeRunningWslNames = () => ["OtherDistro"];
  try {
    const down = resolveZcodeInstallPaths({ nativeValue: null, wslValue: null }, env, { platform: "win32", cursors });
    assert.deepEqual(down, { native: null, wsl: null }, "a stopped sticky distro yields no paths");
  } finally {
    wslProbe.probeRunningWslNames = originalProbe;
  }

  // Distro is running again -> the sticky path flows as before.
  wslProbe.probeRunningWslNames = () => ["Asleep"];
  try {
    const up = resolveZcodeInstallPaths({ nativeValue: null, wslValue: null }, env, { platform: "win32", cursors });
    assert.deepEqual(Object.values(up).filter(Boolean), [wslDbPath]);
  } finally {
    wslProbe.probeRunningWslNames = originalProbe;
  }

  // Unknown running state -> keep the sticky path (no silent data-flow death).
  wslProbe.probeRunningWslNames = () => null;
  try {
    const unknown = resolveZcodeInstallPaths({ nativeValue: null, wslValue: null }, env, { platform: "win32", cursors });
    assert.deepEqual(Object.values(unknown).filter(Boolean), [wslDbPath]);
  } finally {
    wslProbe.probeRunningWslNames = originalProbe;
  }
});
