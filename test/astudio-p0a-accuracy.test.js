"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { DatabaseSync } = require("node:sqlite");

const {
  readAstudioSessions,
  canonicalAstudioUsage,
  USAGE_SOURCE,
} = require("../src/lib/astudio-sessions");
const { astudioSidecarUsageRows, createLocalApiHandler } = require("../src/lib/local-api");
const { computeRowCost, getModelPricingInfo, getRowPricing } = require("../src/lib/pricing");
const { repriceSessionRecord } = require("../src/lib/session-analytics");

const FIXTURE = require("./fixtures/astudio/p0a-20261217T0322Z-usage.json");

const SCHEMA = `
  CREATE TABLE projection_threads (
    thread_id TEXT, project_id TEXT, title TEXT,
    model_selection_json TEXT, created_at TEXT, updated_at TEXT
  );
  CREATE TABLE projection_turns (thread_id TEXT, turn_id TEXT, state TEXT);
  CREATE TABLE projection_projects (project_id TEXT, workspace_root TEXT);
  CREATE TABLE provider_runtime_events (
    sequence INTEGER, thread_id TEXT, event_type TEXT, event_json TEXT
  );
`;

function makeStudioDb(t, { threads, tokenEvents, gatewayEvents = [], extraEvents = [] }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "astudio-p0a-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dbPath = path.join(root, "userdata", "state.sqlite");
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(SCHEMA);
  db.prepare("INSERT INTO projection_projects (project_id, workspace_root) VALUES (?, ?)").run("proj-p0a", "D:\\redacted\\workspace");
  for (const thread of threads) {
    db.prepare("INSERT INTO projection_threads (thread_id, project_id, title, model_selection_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(thread.id, "proj-p0a", null, thread.model_selection_json, thread.created_at, thread.updated_at);
    for (let i = 0; i < (thread.turns || 0); i++) {
      db.prepare("INSERT INTO projection_turns (thread_id, turn_id, state) VALUES (?, ?, ?)").run(thread.id, `turn-${i}`, "completed");
    }
  }
  for (const event of tokenEvents) {
    db.prepare("INSERT INTO provider_runtime_events (sequence, thread_id, event_type, event_json) VALUES (?, ?, ?, ?)")
      .run(event.sequence, event.thread_id, "thread.token-usage.updated", JSON.stringify({
        createdAt: event.created_at || null,
        payload: { usage: event.usage },
      }));
  }
  for (const event of gatewayEvents) {
    db.prepare("INSERT INTO provider_runtime_events (sequence, thread_id, event_type, event_json) VALUES (?, ?, ?, ?)")
      .run(event.sequence, event.thread_id, "turn.gateway-usage.updated", JSON.stringify({
        createdAt: event.created_at || null,
        payload: { requests: event.requests },
      }));
  }
  for (const event of extraEvents) {
    db.prepare("INSERT INTO provider_runtime_events (sequence, thread_id, event_type, event_json) VALUES (?, ?, ?, ?)")
      .run(event.sequence, event.thread_id, event.event_type, JSON.stringify(event.event_json));
  }
  db.close();
  return { root, dbPath };
}

function readSessions(dir) {
  return readAstudioSessions({ home: dir, env: { ...process.env, ASTUDIO_HOME: dir } });
}

function addRow(dbPath, { sequence, threadId, eventType, eventJson }) {
  const db = new DatabaseSync(dbPath);
  db.prepare("INSERT INTO provider_runtime_events (sequence, thread_id, event_type, event_json) VALUES (?, ?, ?, ?)")
    .run(sequence, threadId, eventType, JSON.stringify(eventJson));
  db.close();
}

function fixtureDb(t) {
  return makeStudioDb(t, {
    threads: FIXTURE.threads,
    tokenEvents: FIXTURE.token_events,
    gatewayEvents: FIXTURE.gateway_requests.map((request, index) => ({
      sequence: 1_000_000 + index,
      thread_id: request.thread_id,
      created_at: request.created_at,
      requests: [{
        requestId: request.request_id,
        status: "completed",
        requestedModel: request.requestedModel,
        effectiveModel: request.effectiveModel,
        requestKind: request.requestKind,
        usage: request.usage,
      }],
    })),
  });
}

function localDay(iso, offsetMinutes = 480) {
  return new Date(Date.parse(iso) + offsetMinutes * 60_000).toISOString().slice(0, 10);
}

async function callEndpoint(queuePath, endpoint) {
  const handler = createLocalApiHandler({ queuePath });
  const url = new URL(`http://localhost${endpoint}`);
  const req = { method: "GET", url: url.pathname + url.search, headers: { host: "localhost" } };
  const chunks = [];
  const res = {
    statusCode: 200,
    setHeader() {},
    writeHead() {},
    write(chunk) { chunks.push(chunk); },
    end(body) { if (body) chunks.push(body); },
  };
  const handled = await handler(req, res, url);
  assert.ok(handled, `endpoint must be handled: ${endpoint}`);
  return JSON.parse(chunks.join(""));
}

test("P0-A real sanitized AStudio fixture: before/after cache, model, request and cost evidence", async (t) => {
  const { root, dbPath } = fixtureDb(t);
  // Real duplicate completed settlements: insert a second completed event for
  // the first gateway request and a started event without usage.
  const first = FIXTURE.gateway_requests[0];
  addRow(dbPath, {
    sequence: 2_000_000, threadId: first.thread_id, eventType: "turn.gateway-usage.updated",
    eventJson: { createdAt: first.created_at, payload: { requests: [{
      requestId: first.request_id, status: "completed", requestedModel: first.requestedModel,
      effectiveModel: first.effectiveModel, usage: first.usage,
    }] } },
  });
  addRow(dbPath, {
    sequence: 2_000_001, threadId: first.thread_id, eventType: "turn.gateway-usage.updated",
    eventJson: { createdAt: first.created_at, payload: { requests: [{
      requestId: "started-without-usage", status: "started", requestedModel: first.requestedModel,
      effectiveModel: first.effectiveModel,
    }] } },
  });

  const rows = await readSessions(root);
  assert.equal(rows.length, 5);
  const active = rows.find(({ row }) => row.session_id === "thread-p0a-2").row;
  const activeThread = FIXTURE.threads.find((thread) => thread.id === "thread-p0a-2");
  assert.equal(active.usage_source, USAGE_SOURCE);
  assert.equal(active.selected_model, "spark-x2.6");
  assert.equal(active.model, "mixed", "current selection must not name the whole historical total");
  assert.deepEqual(active.tokens, {
    input_tokens: 3_777_719,
    cached_input_tokens: 488_521_088,
    cache_creation_input_tokens: 0,
    output_tokens: 735_979,
    reasoning_output_tokens: 310_960,
    total_tokens: 493_034_786,
  });
  assert.equal(active.total_tokens, 493_034_786);
  assert.equal(active.model_calls, 17, "request count comes from gateway requestId settlements");
  assert.equal(active.model_calls_is_partial, true);
  assert.equal(active.usage_is_incomplete, true);

  const sparkBucket = active.usage_buckets.find((bucket) => bucket.model === "spark-x2.6");
  assert.deepEqual(sparkBucket, {
    timestamp: "2026-12-17T03:00:00.000Z",
    model: "spark-x2.6",
    input_tokens: 19_149,
    cached_input_tokens: 5_836_480,
    cache_creation_input_tokens: 0,
    output_tokens: 7_810,
    reasoning_output_tokens: 2_037,
    total_tokens: 5_863_439,
    request_count: 17,
    request_count_known: true,
    request_id_known_count: 17,
    token_scope: "astudio_call",
    time_basis: "call_event",
    date_quality: "exact_event",
    history_complete: false,
  });
  assert.equal(active.usage_buckets.length, 1, "unknown-date history is not emitted as a dated bucket");
  assert.equal(active.usage_buckets.reduce((sum, bucket) => sum + bucket.total_tokens, 0), 5_863_439);
  const activeUndated = active.undated_usage[0];
  assert.equal(activeUndated.total_tokens, undefined);
  assert.equal(activeUndated.tokens.total_tokens, 487_171_347);
  assert.equal(activeUndated.tokens.input_tokens, 3_758_570);
  assert.equal(activeUndated.tokens.cached_input_tokens, 482_684_608);
  assert.equal(activeUndated.tokens.output_tokens, 728_169);
  assert.equal(activeUndated.tokens.reasoning_output_tokens, 308_923);
  assert.equal(activeUndated.model, "unknown");
  assert.equal(activeUndated.date_quality, "unknown");
  assert.equal(activeUndated.timestamp, undefined, "unknown history must not carry a fake date");
  assert.equal(activeUndated.request_count_known, false);
  assert.equal(activeUndated.request_count, 0);
  assert.equal(active.date_unknown_tokens, 487_171_347);
  assert.equal(active.usage_buckets.some((bucket) => bucket.model === "unknown"), false);

  // Threads with no retained model-bearing gateway events must not use their
  // current selection as historical proof. Their usage moves to the retained
  // token event's date instead of following thread.updated_at.
  const oldXopdsv = rows.find(({ row }) => row.session_id === "thread-p0a-1").row;
  assert.equal(oldXopdsv.selected_model, "xopdsv4flash0731in");
  assert.equal(oldXopdsv.model, "unknown");
  assert.equal(oldXopdsv.total_tokens, 59_833_525);
  assert.equal(oldXopdsv.tokens.input_tokens, 1_152_383);
  assert.equal(oldXopdsv.usage_buckets[0].timestamp, "2026-11-18T16:30:00.000Z");
  assert.equal(oldXopdsv.usage_buckets[0].date_quality, "cumulative_delta_event");
  assert.equal(oldXopdsv.usage_buckets[0].total_tokens, 385_616);
  assert.equal(oldXopdsv.date_unknown_tokens, 59_447_909);
  assert.equal(oldXopdsv.model_calls, 0);
  assert.equal(oldXopdsv.model_calls_is_partial, true);
  assert.equal(oldXopdsv.usage_buckets[0].request_count_known, false);

  const oldXdeepseek = rows.find(({ row }) => row.session_id === "thread-p0a-5").row;
  assert.equal(oldXdeepseek.model, "unknown");
  assert.equal(oldXdeepseek.usage_buckets[0].timestamp, "2026-12-09T17:30:00.000Z");
  assert.equal(oldXdeepseek.date_unknown_tokens, 1_945_448);

  // Local usage rows split per bucket and retain per-model request coverage.
  const sidecar = path.join(root, "sidecar.jsonl");
  fs.writeFileSync(sidecar, rows.map(({ row }) => JSON.stringify({ ...row, session_hash: `h-${row.session_id}` })).join("\n") + "\n");
  const usageRows = await astudioSidecarUsageRows(sidecar);
  const today = usageRows
    .filter((row) => row.hour_start)
    .filter((row) => localDay(row.hour_start) === "2026-12-17");
  assert.deepEqual(today.map((row) => row.model).sort(), ["spark-x2.6"]);
  const todaySpark = today.find((row) => row.model === "spark-x2.6");
  assert.equal(todaySpark.input_tokens, 19_149);
  assert.equal(todaySpark.cached_input_tokens, 5_836_480);
  assert.equal(todaySpark.conversation_count, 17);
  assert.equal(todaySpark.conversation_count_unknown, undefined);
  assert.equal(todaySpark.total_tokens, 5_863_439);
  // The session's lifetime ledger still reconciles to the real cumulative
  // total, and its full historical hit rate is 99.2326%. The daily view only
  // shows dated call evidence (spark) and excludes the undated remainder.
  const fixedHitRate =
    active.tokens.cached_input_tokens /
    (active.tokens.input_tokens + active.tokens.cached_input_tokens);
  assert.ok(Math.abs(fixedHitRate - 0.992326) < 0.00001, `cache hit rate ${fixedHitRate}`);
  const todayCost = today.reduce((sum, row) => sum + computeRowCost(row), 0);
  assert.ok(Math.abs(todayCost - 0.06475917) < 0.0000001, `fixed today cost ${todayCost}`);
  const unknownPricing = getModelPricingInfo("unknown", { source: "astudio" });
  assert.equal(unknownPricing.status, "unpriced");

  // Red (pre-fix) arithmetic from the same real fixture: session cumulative
  // was attributed to the current model, input included cache reads, total
  // added reasoning, and conversation_count was 1 per session.
  const legacySpark = {
    model: "spark-x2.6", input: 492_298_807, cached: 488_521_088, output: 735_979, reasoning: 310_960,
    total: 492_298_807 + 735_979 + 310_960,
  };
  const legacyToday = [
    legacySpark,
    { model: "xopdsv4flash0731in", input: 59_654_783, cached: 58_502_400, output: 178_742, reasoning: 13_554,
      total: 59_654_783 + 178_742 + 13_554 },
    { model: "xdeepseek-flash-in", input: 2_019_880, cached: 1_977_472, output: 22_288, reasoning: 13_776,
      total: 2_019_880 + 22_288 + 13_776 },
  ];
  const legacyInput = legacyToday.reduce((sum, row) => sum + row.input, 0);
  const legacyCached = legacyToday.reduce((sum, row) => sum + row.cached, 0);
  assert.equal(legacyInput + legacyCached, 1_102_974_430, "legacy cache denominator double-counted cached input");
  assert.ok(Math.abs(legacyCached / (legacyInput + legacyCached) - 0.497746) < 0.00001);
  assert.equal(legacySpark.total, 493_345_746);
  assert.equal(legacyToday.reduce((sum, row) => sum + row.total, 0), 555_248_769);
  // Pre-fix pricing added reasoning at the output rate and cached input again.
  const legacySparkCost = (
    legacySpark.input * 0.13 + legacySpark.output * 0.5 +
    legacySpark.cached * 0.01 + legacySpark.reasoning * 0.5
  ) / 1_000_000;
  assert.ok(Math.abs(legacySparkCost - 69.40752529) < 1e-8);
  // Fixed model attribution leaves only 17 settled spark requests known; the
  // historical remainder is explicitly unknown rather than re-labelled.
  assert.equal(
    active.usage_buckets.reduce((sum, bucket) => sum + bucket.total_tokens, 0) +
      active.undated_usage.reduce((sum, entry) => sum + entry.tokens.total_tokens, 0),
    active.total_tokens,
  );
  assert.equal(active.model_usage.reduce((sum, row) => sum + row.total_tokens, 0), active.total_tokens);
  assert.ok(active.usage_buckets.every((bucket) => bucket.history_complete === false));

  // Sidecar repricing keeps the bucket/request metadata and prices only the
  // model-attributed, canonical bucket. Unknown history remains unpriced,
  // marked partial, never charged at the current spark rate.
  const repriced = repriceSessionRecord(JSON.parse(JSON.stringify(active)));
  assert.equal(repriced.model, "mixed");
  assert.equal(repriced.cost_is_partial, true);
  const repricedSpark = repriced.usage_buckets.find((bucket) => bucket.model === "spark-x2.6");
  assert.ok(Math.abs(repriced.cost_usd - 0.06475917) < 0.0000001, `repriced cost ${repriced.cost_usd}`);
  assert.ok(Math.abs(repricedSpark.cost_usd - 0.06475917) < 0.0000001);
  assert.equal(repricedSpark.request_count, 17);
  assert.equal(repricedSpark.request_count_known, true);
  assert.equal(repriced.model_usage.find((row) => row.model === "unknown").pricing.status, "unpriced");
});

test("P0-A model switching, A→B→A, cross-day, no-request switch, append and duplicates", async (t) => {
  const thread = {
    id: "thread-switch", project_id: "proj-p0a", model_selection_json: JSON.stringify({ model: "Model-A" }),
    created_at: "2026-12-16T15:00:00.000Z", updated_at: "2026-12-16T16:30:00.000Z", turns: 3,
  };
  const token = (sequence, totalInput, totalCached, totalOutput, totalReasoning, createdAt) => ({
    thread_id: thread.id, sequence, created_at: createdAt,
    usage: {
      totalInputTokens: totalInput, totalCachedInputTokens: totalCached,
      totalOutputTokens: totalOutput, totalReasoningOutputTokens: totalReasoning,
    },
  });
  const gateway = (sequence, requestId, model, at, input, cached, output, reasoning) => ({
    thread_id: thread.id, sequence, created_at: at,
    requests: [{
      requestId, status: "completed", requestedModel: model, effectiveModel: model,
      usage: { inputTokens: input, cachedInputTokens: cached, outputTokens: output, reasoningOutputTokens: reasoning },
    }],
  });
  const { root, dbPath } = makeStudioDb(t, {
    threads: [thread],
    tokenEvents: [token(1, 300, 250, 30, 5, "2026-12-16T15:50:00.000Z")],
    gatewayEvents: [
      gateway(10, "r1", "Model-A", "2026-12-16T15:50:00.000Z", 100, 80, 10, 2),
      gateway(20, "r2", "Model-B", "2026-12-16T16:10:00.000Z", 100, 90, 10, 1),
      // Real duplicate completed settlement with a later sequence.
      gateway(21, "r2", "Model-B", "2026-12-16T16:10:00.000Z", 100, 90, 10, 1),
      gateway(22, "r3", "Model-A", "2026-12-16T16:20:00.000Z", 50, 40, 5, 1),
      // Started event without usage must not create a request/bucket.
      { thread_id: thread.id, sequence: 11, created_at: "2026-12-16T15:50:00.000Z", requests: [{ requestId: "r0", status: "started", effectiveModel: "Model-A" }] },
    ],
  });
  let rows = await readSessions(root);
  let row = rows[0].row;
  assert.equal(row.tokens.total_tokens, 330);
  assert.equal(row.tokens.input_tokens, 50);
  assert.equal(row.model_usage.find((m) => m.model === "Model-A").total_tokens, 165);
  assert.equal(row.model_usage.find((m) => m.model === "Model-B").total_tokens, 110);
  assert.equal(row.model_usage.find((m) => m.model === "unknown").total_tokens, 55);
  assert.equal(row.usage_buckets.reduce((sum, bucket) => sum + bucket.total_tokens, 0), 275);
  assert.equal(row.undated_usage.length, 1);
  assert.equal(row.undated_usage[0].tokens.total_tokens, 55);
  assert.equal(row.undated_usage[0].date_quality, "unknown");
  assert.equal(row.undated_usage[0].timestamp, undefined);
  const day1 = row.usage_buckets.filter((bucket) => localDay(bucket.timestamp) === "2026-12-16");
  const day2 = row.usage_buckets.filter((bucket) => localDay(bucket.timestamp) === "2026-12-17");
  assert.equal(day1.find((bucket) => bucket.model === "Model-A").total_tokens, 110);
  assert.equal(day2.find((bucket) => bucket.model === "Model-B").total_tokens, 110);
  assert.equal(day2.find((bucket) => bucket.model === "Model-A").total_tokens, 55);
  assert.equal(row.usage_buckets.filter((bucket) => bucket.model === "Model-A").reduce((sum, b) => sum + b.request_count, 0), 2);
  assert.equal(row.usage_buckets.filter((bucket) => bucket.model === "Model-B").reduce((sum, b) => sum + b.request_count, 0), 1);
  assert.equal(row.model_calls, 3, "started event and duplicate completed settlement are not extra requests");
  assert.equal(row.model_calls_is_partial, true);

  // Switch selection to Model-C and touch metadata without sending a request:
  // historical model buckets must not change or be re-labelled Model-C.
  const before = JSON.parse(JSON.stringify(row.usage_buckets));
  const db = new DatabaseSync(dbPath);
  db.prepare("UPDATE projection_threads SET model_selection_json = ?, updated_at = ? WHERE thread_id = ?")
    .run(JSON.stringify({ model: "Model-C" }), "2026-12-16T17:00:00.000Z", thread.id);
  db.close();
  addRow(dbPath, {
    sequence: 100, threadId: thread.id, eventType: "thread.state.changed",
    eventJson: { createdAt: "2026-12-16T17:00:00.000Z", payload: { state: "idle" } },
  });
  rows = await readSessions(root);
  row = rows[0].row;
  assert.equal(row.selected_model, "Model-C");
  assert.deepEqual(row.usage_buckets, before, "selection/metadata change must not move historical usage");
  assert.ok(row.usage_buckets.every((bucket) => bucket.model !== "Model-C"));

  // Append new usage to the same session: prior Model-A history stays intact,
  // new Model-B request adds only its delta, and the unknown remainder stays
  // unknown (no proportional reallocation).
  addRow(dbPath, {
    sequence: 201, threadId: thread.id, eventType: "thread.token-usage.updated",
    eventJson: {
      createdAt: "2026-12-16T16:30:00.000Z",
      payload: { usage: {
        totalInputTokens: 320, totalCachedInputTokens: 260,
        totalOutputTokens: 32, totalReasoningOutputTokens: 6,
      } },
    },
  });
  addRow(dbPath, {
    sequence: 202, threadId: thread.id, eventType: "turn.gateway-usage.updated",
    eventJson: {
      createdAt: "2026-12-16T16:30:00.000Z",
      payload: { requests: [{
        requestId: "r4", status: "completed", effectiveModel: "Model-B",
        usage: { inputTokens: 20, cachedInputTokens: 10, outputTokens: 2, reasoningOutputTokens: 1 },
      }] },
    },
  });
  rows = await readSessions(root);
  row = rows[0].row;
  assert.equal(row.tokens.total_tokens, 352);
  assert.equal(row.usage_buckets.find((bucket) => bucket.model === "Model-A" && localDay(bucket.timestamp) === "2026-12-16").total_tokens, 110);
  assert.equal(row.usage_buckets.find((bucket) => bucket.model === "Model-A" && localDay(bucket.timestamp) === "2026-12-17").total_tokens, 55);
  assert.equal(row.usage_buckets.filter((bucket) => bucket.model === "Model-B").reduce((sum, bucket) => sum + bucket.total_tokens, 0), 132);
  assert.equal(row.usage_buckets.some((bucket) => bucket.model === "unknown"), false);
  assert.equal(row.undated_usage.reduce((sum, entry) => sum + entry.tokens.total_tokens, 0), 55);
  assert.ok(row.undated_usage.every((entry) => entry.date_quality === "unknown"));
  assert.equal(row.model_calls, 4);
  assert.ok(row.usage_buckets.every((bucket) => bucket.model !== "Model-C"));

  // An old cumulative event inserted later with a lower sequence must not
  // overwrite the newer cumulative total.
  addRow(dbPath, {
    sequence: 0, threadId: thread.id, eventType: "thread.token-usage.updated",
    eventJson: {
      createdAt: "2026-12-16T15:00:00.000Z",
      payload: { usage: { totalInputTokens: 999, totalCachedInputTokens: 999, totalOutputTokens: 999, totalReasoningOutputTokens: 999 } },
    },
  });
  rows = await readSessions(root);
  assert.equal(rows[0].row.tokens.total_tokens, 352, "sequence order chooses the latest cumulative event");
});

test("P0-A missing model, zero cache, all cache, exclusive canonical input and legacy sidecar", async (t) => {
  assert.deepEqual(canonicalAstudioUsage(200, 200, 10, 5), {
    input_tokens: 0, cached_input_tokens: 200, cache_creation_input_tokens: 0,
    output_tokens: 10, reasoning_output_tokens: 5, total_tokens: 210,
  }, "all-cache raw input is all cache read, not extra input");
  assert.deepEqual(canonicalAstudioUsage(100, 0, 10, 2), {
    input_tokens: 100, cached_input_tokens: 0, cache_creation_input_tokens: 0,
    output_tokens: 10, reasoning_output_tokens: 2, total_tokens: 110,
  });
  assert.equal(canonicalAstudioUsage(100, 80, 10, 0).input_tokens + 80, 100);

  const thread = (id, model) => ({ id, project_id: "proj-p0a", model_selection_json: JSON.stringify({ model }), created_at: "2026-12-01T00:00:00.000Z", updated_at: "2026-12-01T00:00:00.000Z", turns: 1 });
  const token = (threadId, input, cached, output, reasoning) => ({ thread_id: threadId, sequence: 1, created_at: "2026-12-01T00:00:00.000Z", usage: { totalInputTokens: input, totalCachedInputTokens: cached, totalOutputTokens: output, totalReasoningOutputTokens: reasoning } });
  const request = (threadId, id, model, at, input, cached, output, reasoning) => ({ thread_id: threadId, sequence: id.length + 10, created_at: at, requests: [{ requestId: id, status: "completed", ...(model ? { effectiveModel: model } : {}), usage: { inputTokens: input, cachedInputTokens: cached, outputTokens: output, reasoningOutputTokens: reasoning } }] });
  const { root } = makeStudioDb(t, {
    threads: [thread("thread-allcache", "All-Cache"), thread("thread-zerocache", "No-Cache"), thread("thread-missing-model", "Selection-Not-History")],
    tokenEvents: [
      token("thread-allcache", 200, 200, 10, 5),
      token("thread-zerocache", 100, 0, 10, 2),
      token("thread-missing-model", 100, 80, 5, 1),
    ],
    gatewayEvents: [
      request("thread-allcache", "allcache-r1", "All-Cache", "2026-12-01T00:10:00.000Z", 200, 200, 10, 5),
      request("thread-zerocache", "zerocache-r1", "No-Cache", "2026-12-01T00:10:00.000Z", 100, 0, 10, 2),
      request("thread-missing-model", "missing-r1", null, "2026-12-01T00:10:00.000Z", 100, 80, 5, 1),
    ],
  });
  const rows = await readSessions(root);
  const byId = new Map(rows.map(({ row }) => [row.session_id, row]));
  const allCache = byId.get("thread-allcache");
  assert.equal(allCache.tokens.input_tokens, 0);
  assert.equal(allCache.tokens.cached_input_tokens, 200);
  assert.equal(allCache.tokens.total_tokens, 210);
  assert.equal(allCache.usage_buckets[0].model, "All-Cache");
  assert.equal(allCache.usage_buckets[0].request_count, 1);
  const noCache = byId.get("thread-zerocache");
  assert.equal(noCache.tokens.input_tokens, 100);
  assert.equal(noCache.tokens.cached_input_tokens, 0);
  assert.equal(noCache.tokens.total_tokens, 110);
  const missing = byId.get("thread-missing-model");
  assert.equal(missing.selected_model, "Selection-Not-History");
  assert.equal(missing.model, "unknown", "missing gateway model must not fall back to the selection");
  assert.equal(missing.usage_buckets[0].model, "unknown");
  assert.equal(missing.usage_buckets[0].request_count, 1);
  assert.equal(missing.usage_is_incomplete, true);

  // Canonical/exclusive buckets must pass through without subtracting cache
  // again; legacy inclusive session rows must be converted once and not
  // inherit the old current-model attribution.
  const sidecar = path.join(root, "mixed-sidecar.jsonl");
  fs.writeFileSync(sidecar, [
    JSON.stringify({
      source: "astudio", session_hash: "exclusive", model: "Exclusive-Model",
      started_at: "2026-12-01T00:00:00.000Z", ended_at: "2026-12-01T00:00:00.000Z",
      usage_buckets: [{
        timestamp: "2026-12-01T00:10:00.000Z", model: "Exclusive-Model",
        input_tokens: 100, cached_input_tokens: 50, output_tokens: 10,
        request_count: 2, request_count_known: true,
      }],
    }),
    JSON.stringify({
      source: "astudio", session_hash: "legacy", model: "Old-Selected-Model", version: 51,
      started_at: "2026-12-01T00:00:00.000Z", ended_at: "2026-12-02T00:00:00.000Z",
      total_tokens: 235, tokens: { input_tokens: 200, cached_input_tokens: 180, output_tokens: 30, reasoning_output_tokens: 5 },
    }),
  ].join("\n") + "\n");
  const usage = await astudioSidecarUsageRows(sidecar);
  const exclusive = usage.find((row) => row.model === "Exclusive-Model");
  assert.equal(exclusive.input_tokens, 100, "canonical input is not a second inclusive field");
  assert.equal(exclusive.cached_input_tokens, 50);
  assert.equal(exclusive.total_tokens, 160);
  assert.equal(exclusive.conversation_count, 2);
  assert.equal(
    usage.find((row) => row.model === "unknown"),
    undefined,
    "legacy rows have no evidence-backed usage date/model and must not be emitted as dated rows",
  );
  assert.equal(usage.length, 1);
});

test("P0-A pricing: AStudio uses fixed pricing and reasoning is a subset of output", () => {
  const offPeak = "2026-12-17T00:00:00.000Z";
  const astudio = getRowPricing({ source: "astudio", model: "xdeepseek-flash-in", hour_start: offPeak });
  const acode = getRowPricing({ source: "acode", model: "xdeepseek-flash-in", hour_start: offPeak });
  assert.equal(astudio.input, acode.input, "AStudio fixed MaaS rate is not DeepSeek public off-peak");
  assert.equal(astudio.cache_read, acode.cache_read);
  const row = {
    source: "astudio", model: "spark-x2.6", hour_start: offPeak,
    input_tokens: 0, cached_input_tokens: 0, cache_creation_input_tokens: 0,
    output_tokens: 10, reasoning_output_tokens: 5,
  };
  const cost = computeRowCost(row);
  assert.ok(Math.abs(cost - 10 * 0.5 / 1_000_000) < 1e-12, "reasoning subset is not billed twice");
  for (const source of ["autoclaw", "cola"]) {
    const agentCost = computeRowCost({ ...row, source });
    assert.ok(Math.abs(agentCost - 10 * 0.5 / 1_000_000) < 1e-12, `${source} folded reasoning is a subset`);
  }
  const inclusive = computeRowCost({
    ...row, input_tokens: 100, cached_input_tokens: 50, output_tokens: 10, reasoning_output_tokens: 5,
  });
  const expected = (100 * 0.13 + 50 * 0.01 + 10 * 0.5) / 1_000_000;
  assert.ok(Math.abs(inclusive - expected) < 1e-12);
  assert.equal(getModelPricingInfo("unknown", { source: "astudio" }).status, "unpriced");
});

test("P0-A local API preserves per-model request coverage and never invents a session request", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "astudio-p0a-localapi-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const queuePath = path.join(root, "queue.jsonl");
  fs.writeFileSync(queuePath, "");
  fs.writeFileSync(path.join(root, "session.queue.jsonl"), JSON.stringify({
    source: "astudio",
    session_hash: "localapi-1",
    model: "mixed",
    started_at: "2026-12-17T03:00:00.000Z",
    ended_at: "2026-12-17T03:30:00.000Z",
    usage_buckets: [
      {
        timestamp: "2026-12-17T03:00:00.000Z", model: "spark-x2.6",
        input_tokens: 19, cached_input_tokens: 5_836, output_tokens: 7,
        request_count: 17, request_count_known: true,
      },
      {
        timestamp: "2026-12-17T03:00:00.000Z", model: "unknown",
        input_tokens: 3, cached_input_tokens: 482, output_tokens: 1,
        request_count: 0, request_count_known: false,
      },
    ],
  }) + "\n");
  const payload = await callEndpoint(
    queuePath,
    "/functions/tokentracker-usage-model-breakdown?from=2026-12-17&to=2026-12-17&tz=Asia/Hong_Kong",
  );
  const astudio = payload.sources.find((entry) => entry.source === "astudio");
  assert.ok(astudio, "astudio source present");
  const spark = astudio.models.find((entry) => entry.model === "spark-x2.6");
  const unknown = astudio.models.find((entry) => entry.model === "unknown");
  assert.equal(spark.totals.conversation_count, 17);
  assert.equal(unknown.totals.conversation_count, 0);
  assert.equal(unknown.totals.conversation_count_unknown, true);
  assert.equal(astudio.totals.conversation_count_unknown, true);
  assert.equal(astudio.totals.conversation_count, 17);
  assert.equal(astudio.totals.cost_is_partial, true, "unpriced/unknown models make total cost a lower bound");
  assert.equal(unknown.totals.cost_is_partial, true);
});

test("P0-A local API keeps undated history out of date ranges and shows it only in all-time totals", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "astudio-p0a-undated-api-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const queuePath = path.join(root, "queue.jsonl");
  fs.writeFileSync(queuePath, "");
  fs.writeFileSync(path.join(root, "session.queue.jsonl"), JSON.stringify({
    source: "astudio", session_hash: "undated-api-1", model: "mixed",
    started_at: "2026-12-17T03:00:00.000Z", ended_at: "2026-12-17T03:30:00.000Z",
    usage_buckets: [{
      timestamp: "2026-12-17T03:00:00.000Z", model: "spark-x2.6",
      input_tokens: 19, cached_input_tokens: 5, output_tokens: 7,
      request_count: 1, request_count_known: true,
    }],
    undated_usage: [{
      model: "unknown", date_quality: "unknown",
      tokens: { input_tokens: 3, cached_input_tokens: 482, output_tokens: 1, total_tokens: 486 },
      request_count_known: false,
    }],
  }) + "\n");

  const daySummary = await callEndpoint(
    queuePath,
    "/functions/tokentracker-usage-summary?from=2026-12-17&to=2026-12-17&tz=Asia/Hong_Kong",
  );
  assert.equal(daySummary.totals.total_tokens, 31);
  assert.equal(daySummary.totals.date_unknown_tokens, undefined);
  assert.equal(daySummary.undated, undefined);

  const allSummary = await callEndpoint(
    queuePath,
    "/functions/tokentracker-usage-summary?from=2026-12-17&to=2026-12-17&tz=Asia/Hong_Kong&all_time=1",
  );
  assert.equal(allSummary.totals.total_tokens, 517);
  assert.equal(allSummary.totals.date_unknown_tokens, 486);
  assert.equal(allSummary.totals.cost_is_partial, true);
  assert.equal(allSummary.totals.conversation_count, 1, "unknown undated requests stay unknown");
  assert.equal(allSummary.undated.total_tokens, 486);
  assert.equal(allSummary.undated.conversation_count_unknown, true);

  const dayModels = await callEndpoint(
    queuePath,
    "/functions/tokentracker-usage-model-breakdown?from=2026-12-17&to=2026-12-17&tz=Asia/Hong_Kong",
  );
  assert.equal(dayModels.sources.find((s) => s.source === "astudio").models.some((m) => m.date_unknown), false);

  const allModels = await callEndpoint(
    queuePath,
    "/functions/tokentracker-usage-model-breakdown?from=2026-12-17&to=2026-12-17&tz=Asia/Hong_Kong&all_time=1",
  );
  const astudio = allModels.sources.find((s) => s.source === "astudio");
  const undated = astudio.models.find((m) => m.model === "unknown");
  assert.equal(undated.date_unknown, true);
  assert.equal(undated.totals.date_unknown_tokens, 486);
  assert.equal(undated.totals.conversation_count_unknown, true);
  assert.equal(undated.totals.cost_is_partial, true);
  const datedTotal = astudio.models
    .filter((m) => !m.date_unknown)
    .reduce((sum, m) => sum + m.totals.total_tokens, 0);
  assert.equal(datedTotal, 31);
  assert.equal(astudio.totals.total_tokens, 517);
});

test("P0-A local API keeps dated unknown-model usage separate from date-unconfirmed history", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "astudio-p0a-undated-split-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const queuePath = path.join(root, "queue.jsonl");
  fs.writeFileSync(queuePath, "");
  fs.writeFileSync(path.join(root, "session.queue.jsonl"), JSON.stringify({
    source: "astudio", session_hash: "undated-split-1", model: "mixed",
    started_at: "2026-12-17T03:00:00.000Z", ended_at: "2026-12-17T03:30:00.000Z",
    usage_buckets: [{
      timestamp: "2026-12-17T03:00:00.000Z", model: "unknown",
      input_tokens: 20, cached_input_tokens: 80, output_tokens: 10,
      request_count: 0, request_count_known: false,
    }],
    undated_usage: [{
      model: "unknown", date_quality: "unknown",
      tokens: { input_tokens: 3, cached_input_tokens: 482, output_tokens: 1, total_tokens: 486 },
      request_count_known: false,
    }],
  }) + "\n");
  const payload = await callEndpoint(
    queuePath,
    "/functions/tokentracker-usage-model-breakdown?from=2026-12-17&to=2026-12-17&tz=Asia/Hong_Kong&all_time=1",
  );
  const astudio = payload.sources.find((s) => s.source === "astudio");
  const unknownRows = astudio.models.filter((m) => m.model === "unknown");
  assert.equal(unknownRows.length, 2);
  const datedUnknown = unknownRows.find((m) => !m.date_unknown);
  const undatedUnknown = unknownRows.find((m) => m.date_unknown === true);
  assert.equal(datedUnknown.model_id, "unknown");
  assert.equal(datedUnknown.totals.total_tokens, 110);
  assert.equal(datedUnknown.totals.date_unknown_tokens, undefined);
  assert.notEqual(undatedUnknown.model_id, "unknown");
  assert.equal(undatedUnknown.totals.total_tokens, 486);
  assert.equal(undatedUnknown.totals.date_unknown_tokens, 486);
  assert.equal(astudio.totals.total_tokens, 596);
  assert.equal(astudio.totals.date_unknown_tokens, 486);
});
