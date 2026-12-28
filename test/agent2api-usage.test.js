"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");

const { parseAgent2ApiIncremental, gatewayClientSource } = require("../src/lib/rollout.js");
const { gatewayObservationView } = require("../src/lib/gateway-observations");
const observed = (c) => gatewayObservationView(c).gateways[0].segments[0].reasons;

// The gateway's requests table is append-only with inclusive prompt tokens:
// total_tokens === prompt_tokens + completion_tokens and cache_read_tokens is
// a subset of prompt_tokens. The parser must split fresh input out of the
// prompt (the usage queue sums disjoint components) and count only HTTP 200
// rows, acknowledging failures so the cursor keeps moving.

function writeFixtureDb(dbPath, rows) {
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(dbPath);
  db.exec(
    "CREATE TABLE requests (row_id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER, "
      + "client TEXT, client_model TEXT, model TEXT, prompt_tokens INTEGER, completion_tokens INTEGER, "
      + "total_tokens INTEGER, cache_read_tokens INTEGER, status INTEGER)",
  );
  for (const row of rows) db.prepare("INSERT INTO requests (ts, client_model, model, prompt_tokens, completion_tokens, total_tokens, cache_read_tokens, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(...row);
  db.close();
}

function readQueueRows(queuePath) {
  const raw = fs.existsSync(queuePath) ? fs.readFileSync(queuePath, "utf8").trim() : "";
  return raw ? raw.split(/\n/).map((line) => JSON.parse(line)) : [];
}

test("agent2api parser splits inclusive prompt tokens into non-additive observations", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-agent2api-"));
  const dbPath = path.join(dir, "agent2api.db");
  const queuePath = path.join(dir, "queue.jsonl");
  const base = Date.UTC(2026, 9, 13, 9, 5, 0);
  writeFixtureDb(dbPath, [
    // prompt 150000 with cache_read 140000 → fresh input 10000; total 150300.
    [base, "glm-5.3-flash", "glm-5.3-flash", 150000, 300, 150300, 140000, 200],
    // failed attempts carry no billed usage and must not aggregate.
    [base + 60_000, "glm-5.3-flash", "glm-5.3-flash", 0, 0, 0, 0, 500],
    [base + 120_000, "glm-5.3-flash", "glm-5.3-flash", 0, 0, 0, 0, 408],
    // a second success inside the same half-hour bucket.
    [base + 180_000, "glm-5.3-flash", "glm-5.3-flash", 20_000, 1_000, 21_000, 15_000, 200],
  ]);

  const cursors = {};
  const first = await parseAgent2ApiIncremental({ cursors, queuePath, dbPath, env: {} });
  assert.equal(first.recordsProcessed, 4);
  assert.equal(first.eventsAggregated, 0);
  assert.equal(first.observationsRecorded, 2);
  assert.equal(first.bucketsQueued, 0);
  assert.deepEqual(readQueueRows(queuePath), []);
  const [row] = observed(cursors);
  assert.equal(row.reason, "unknown_client");
  assert.equal(row.input_tokens, 10000 + 5000);
  assert.equal(row.cached_input_tokens, 140000 + 15000);
  assert.equal(row.output_tokens, 300 + 1000);
  assert.equal(row.observed_tokens, 150300 + 21000);
  assert.equal(row.requests, 2);
  assert.equal(Object.keys(cursors.gatewayObservations.gateways.agent2api.segments[0].buckets)[0],
    "2026-10-13T09:00:00.000Z|unknown_client");

  assert.equal(cursors.agent2api.version, 1);
  assert.equal(cursors.agent2api.lastRowId, 4);

  // A rescan without a db change must not re-aggregate (fingerprint gate).
  const second = await parseAgent2ApiIncremental({ cursors, queuePath, dbPath, env: {} });
  assert.equal(second.recordsProcessed, 0);
  assert.deepEqual(readQueueRows(queuePath), []);
  assert.equal(observed(cursors)[0].observed_tokens, 171300);

  // New rows beyond the cursor are picked up incrementally, and a failure row
  // past the cursor is acknowledged without aggregating.
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(dbPath);
  db.prepare("INSERT INTO requests (ts, client_model, model, prompt_tokens, completion_tokens, total_tokens, cache_read_tokens, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(
    base + 240_000, "glm-5.3-flash", "glm-5.3-flash", 1_000, 100, 1_100, 900, 200);
  db.close();
  const third = await parseAgent2ApiIncremental({ cursors, queuePath, dbPath, env: {} });
  assert.equal(third.eventsAggregated, 0);
  assert.equal(third.observationsRecorded, 1);
  assert.deepEqual(readQueueRows(queuePath), []);
  assert.equal(observed(cursors)[0].observed_tokens, 172400);
  assert.equal(cursors.agent2api.lastRowId, 5);

  fs.rmSync(dir, { recursive: true, force: true });
});

test("agent2api parser tolerates a missing database", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-agent2api-missing-"));
  const cursors = {};
  const out = await parseAgent2ApiIncremental({
    cursors,
    queuePath: path.join(dir, "queue.jsonl"),
    dbPath: path.join(dir, "absent.db"),
    env: {},
  });
  assert.equal(out.recordsProcessed, 0);
  assert.equal(cursors.agent2api, undefined);
  assert.equal(gatewayObservationView(cursors).gateways[0].status, "not_observed");
  fs.rmSync(dir, { recursive: true, force: true });
});


test("agent2api observations keep measured usage without asserting client ownership", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-agent2api-cc-"));
  const dbPath = path.join(dir, "agent2api.db");
  const queuePath = path.join(dir, "queue.jsonl");
  const base = Date.UTC(2026, 9, 16, 9, 5, 0);
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(dbPath);
  db.exec(
    "CREATE TABLE requests (row_id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER, "
      + "client TEXT, client_model TEXT, model TEXT, prompt_tokens INTEGER, completion_tokens INTEGER, "
      + "total_tokens INTEGER, cache_read_tokens INTEGER, status INTEGER)",
  );
  const insert = db.prepare(
    "INSERT INTO requests (ts, client, client_model, model, prompt_tokens, completion_tokens, total_tokens, cache_read_tokens, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  );
  // Claude Code client → claude source, upstream SKU as the model id.
  insert.run(base, "Claude Code", "deepseek-flash", "deepseek-v4-1-flash", 600_000, 20_000, 620_000, 500_000, 200);
  // ZCode may have incomplete counters. Native and gateway evidence cannot be linked here.
  insert.run(base + 60_000, "ZCode", "glm-5.3-flash", "glm-5.3-flash", 300_000, 10_000, 310_000, 250_000, 200);
  // DeepSeek Harness records full input+cache in bot/usage.sqlite → dropped
  // from the gateway card instead of credited.
  insert.run(base + 90_000, "deepseek-harness", "glm-5.3-flash", "glm-5.3-flash", 50_000, 5_000, 55_000, 0, 200);
  // Antigravity has its own exact usage ledger → dropped from the gateway card.
  insert.run(base + 100_000, "Antigravity", "gemini-4-hydrogen", "gemini-4-hydrogen", 80_000, 2_000, 82_000, 75_000, 200);
  // QuWork has its own self-metered ledger → dropped from the gateway card.
  insert.run(base + 110_000, "QuWork", "deepseek-flash", "deepseek-v4-1-flash", 40_000, 4_000, 44_000, 0, 200);
  // A client the parser does not know → gateway card.
  insert.run(base + 120_000, "other", "deepseek-flash", "deepseek-v4-1-flash", 1_000, 100, 1_100, 0, 200);
  db.close();

  const cursors = {};
  const first = await parseAgent2ApiIncremental({ cursors, queuePath, dbPath, env: {} });
  assert.equal(first.eventsAggregated, 0);
  assert.equal(first.observationsRecorded, 6);
  assert.deepEqual(readQueueRows(queuePath), []);
  const byReason = Object.fromEntries(observed(cursors).map(row => [row.reason, row]));
  assert.equal(byReason.tracked_client_unverified.requests, 5);
  assert.equal(byReason.tracked_client_unverified.observed_tokens, 620000 + 310000 + 55000 + 82000 + 44000);
  assert.equal(byReason.unknown_client.observed_tokens, 1100);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("gateway client aliases cover every independently metered sync source", () => {
  const expected = {
    amp: "amp",
    "DeepAI Code": "deepai",
    devin: "devin",
    "Devin CLI": "devin",
    grok: "grok",
    "Grok Build": "grok",
    hermes: "hermes",
    "Hermes Agent": "hermes",
    jcode: "jcode",
    opensquilla: "opensquilla",
    vibe: "vibe",
    quwork: "quwork",
    QuWork: "quwork",
    qurwork: "quwork",
    "QuWork Desktop": "quwork",
    "WorkBuddy AI": "workbuddy-ai",
  };
  for (const [client, source] of Object.entries(expected)) {
    assert.equal(gatewayClientSource(client), source, client);
  }
});

test("every sync source with its own ledger has a gateway attribution alias", () => {
  const sync = fs.readFileSync(path.join(__dirname, "../src/commands/sync.js"), "utf8");
  const sources = [...new Set([...sync.matchAll(/sourceAllowed\("([^"]+)"\)/g)].map((match) => match[1]))];
  for (const source of sources) {
    if (source === "agent2api" || source === "magpie") continue;
    assert.ok(gatewayClientSource(source), `${source} is missing from GATEWAY_CLIENT_SOURCES`);
  }
});
