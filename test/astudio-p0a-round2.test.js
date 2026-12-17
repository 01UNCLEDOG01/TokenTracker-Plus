"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { execFileSync } = require("node:child_process");
const { DatabaseSync } = require("node:sqlite");

const { readAstudioSessions } = require("../src/lib/astudio-sessions");
const { acquireAstudioFactsLock } = require("../src/lib/astudio-usage-facts");
const { astudioSidecarUsageRows } = require("../src/lib/local-api");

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

function tempHome(t, prefix = "astudio-p0a-r2-") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dbPath = path.join(root, "userdata", "state.sqlite");
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  return { root, dbPath };
}

function makeDb(root, dbPath, { threads, tokenEvents = [], gatewayEvents = [], providerThreadIds = {} }) {
  const db = new DatabaseSync(dbPath);
  db.exec(SCHEMA);
  db.prepare("INSERT INTO projection_projects (project_id, workspace_root) VALUES (?, ?)")
    .run("proj-p0a", "D:\\redacted\\workspace");
  for (const thread of threads) {
    db.prepare("INSERT INTO projection_threads (thread_id, project_id, title, model_selection_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(thread.id, "proj-p0a", null, JSON.stringify({ model: thread.model || "Selection-Only" }), thread.created_at, thread.updated_at);
  }
  for (const event of tokenEvents) {
    const payload = { usage: event.usage };
    const envelope = { createdAt: event.at, payload };
    if (providerThreadIds[event.thread_id]) envelope.providerRefs = { providerThreadId: providerThreadIds[event.thread_id] };
    if (event.lifecycleGeneration != null) envelope.lifecycleGeneration = event.lifecycleGeneration;
    db.prepare("INSERT INTO provider_runtime_events (sequence, thread_id, event_type, event_json) VALUES (?, ?, ?, ?)")
      .run(event.sequence, event.thread_id, "thread.token-usage.updated", JSON.stringify(envelope));
  }
  for (const event of gatewayEvents) {
    const payload = { requests: event.requests };
    const envelope = { createdAt: event.at, payload };
    if (providerThreadIds[event.thread_id]) envelope.providerRefs = { providerThreadId: providerThreadIds[event.thread_id] };
    db.prepare("INSERT INTO provider_runtime_events (sequence, thread_id, event_type, event_json) VALUES (?, ?, ?, ?)")
      .run(event.sequence, event.thread_id, "turn.gateway-usage.updated", JSON.stringify(envelope));
  }
  db.close();
}

function appendEvent(dbPath, { sequence, threadId, eventType, createdAt, payload, providerThreadId, lifecycleGeneration }) {
  const db = new DatabaseSync(dbPath);
  const envelope = { createdAt, payload };
  if (providerThreadId) envelope.providerRefs = { providerThreadId };
  if (lifecycleGeneration != null) envelope.lifecycleGeneration = lifecycleGeneration;
  db.prepare("INSERT INTO provider_runtime_events (sequence, thread_id, event_type, event_json) VALUES (?, ?, ?, ?)")
    .run(sequence, threadId, eventType, JSON.stringify(envelope));
  db.close();
}

function token(threadId, sequence, at, totals, delta = null, lifecycleGeneration = null) {
  return {
    thread_id: threadId, sequence, at, lifecycleGeneration,
    usage: {
      ...(totals ? {
        totalInputTokens: totals.input, totalCachedInputTokens: totals.cached,
        totalOutputTokens: totals.output, totalReasoningOutputTokens: totals.reasoning,
      } : {}),
      ...(delta ? {
        inputTokens: delta.input, cachedInputTokens: delta.cached,
        outputTokens: delta.output, reasoningOutputTokens: delta.reasoning,
      } : {}),
    },
  };
}

function gateway(threadId, sequence, at, requests) {
  return {
    thread_id: threadId, sequence, at,
    requests: requests.map((request) => ({
      status: "completed",
      ...request,
      usage: {
        inputTokens: request.usage.input,
        cachedInputTokens: request.usage.cached,
        outputTokens: request.usage.output,
        reasoningOutputTokens: request.usage.reasoning,
      },
    })),
  };
}

async function readHome(root) {
  return readAstudioSessions({ home: root, env: { ...process.env, ASTUDIO_HOME: root } });
}

function factsHome(root) {
  return path.join(root, ".tokentracker", "tracker");
}

function seedMachineId(root, machineId) {
  const dir = factsHome(root);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ machineId }));
}

function localDay(iso) {
  return new Date(Date.parse(iso) + 8 * 3600_000).toISOString().slice(0, 10);
}

test("P0-A round2 real rollout fixture: restored historical models, exact dates, gateway-ahead conflict", async (t) => {
  const { root, dbPath } = tempHome(t);
  makeDb(root, dbPath, {
    threads: FIXTURE.threads,
    tokenEvents: FIXTURE.token_events,
    gatewayEvents: FIXTURE.gateway_requests.map((request, index) => ({
      sequence: 1_000_000 + index,
      thread_id: request.thread_id,
      at: request.created_at,
      requests: [{
        requestId: request.request_id,
        requestedModel: request.requestedModel,
        effectiveModel: request.effectiveModel,
        usage: request.usage,
      }],
    })),
    providerThreadIds: { "thread-p0a-2": "provider-p0a-2" },
  });
  const dir = path.join(root, "acode-home-overlay", "sessions", "2026", "12", "17");
  fs.mkdirSync(dir, { recursive: true });
  fs.copyFileSync(
    path.join(__dirname, "fixtures", "astudio", "rollout", "provider-p0a-2.jsonl"),
    path.join(dir, "rollout-provider-p0a-2.jsonl"),
  );

  const rows = await readHome(root);
  const active = rows.find(({ row }) => row.session_id === "thread-p0a-2").row;
  assert.equal(active.model, "mixed");
  assert.equal(active.total_tokens, 493_387_842, "gateway call after the cumulative snapshot is real evidence");
  assert.equal(active.reconciliation.snapshot_total_tokens, 493_034_786);
  assert.equal(active.reconciliation.status, "snapshot_conflict_events_authoritative");
  assert.equal(active.reconciliation.events_authoritative, true);
  assert.equal(active.reconciliation.counted_call_count, 915);
  assert.equal(active.reconciliation.counted_request_ids, 17);
  assert.equal(active.reconciliation.residual_undated_tokens, 0);
  assert.equal(active.reconciliation.invalid_call_count, 0);
  assert.equal(active.undated_usage.length, 0);
  assert.equal(active.date_unknown_tokens, 0);
  assert.equal(active.history_complete, false, "an unresolved snapshot discrepancy is not complete");
  assert.equal(
    active.total_tokens - active.reconciliation.snapshot_total_tokens,
    353_056,
    "the extra tokens are the real post-snapshot gateway call, not a fabricated remainder",
  );
  const byModel = new Map(active.model_usage.map((row) => [row.model, row.total_tokens]));
  assert.equal(byModel.get("xdeepseek-flash-in"), 484_882_822);
  assert.equal(byModel.get("spark-x2.6"), 8_505_020);
  assert.ok(active.usage_buckets.every((bucket) => bucket.date_quality === "exact_event"));
  assert.ok(active.usage_buckets.every((bucket) => typeof bucket.timestamp === "string"));
  assert.equal(
    active.usage_buckets.reduce((sum, bucket) => sum + bucket.total_tokens, 0),
    active.total_tokens,
  );

  // Durable facts contain only accounting metadata, never conversation data.
  const ledgerText = fs.readFileSync(
    path.join(factsHome(root), "astudio-usage-facts.json"),
    "utf8",
  );
  assert.ok(!/"title"|"content"|"messages"|"prompt"|"response"/.test(ledgerText));
  const ledger = JSON.parse(ledgerText);
  const bucket = Object.values(ledger.devices)[0];
  const linked = Object.entries(bucket.links);
  assert.equal(linked.length, 17, "confirmed requestIds survive alongside rollout calls");
  assert.ok(linked.every(([requestId, callKey]) => requestId && bucket.calls[callKey]?.request_id === requestId));

  // The daily view now has the real dated spark/xdeepseek history, not a fake
  // date for the remainder and not an untrusted current-model label.
  const sidecar = path.join(root, "sidecar.jsonl");
  fs.writeFileSync(sidecar, rows.map(({ row }) => JSON.stringify({ ...row, session_hash: `h-${row.session_id}` })).join("\n") + "\n");
  const usageRows = await astudioSidecarUsageRows(sidecar);
  const spark = usageRows.find((row) => row.model === "spark-x2.6");
  const xdeepseek = usageRows.find((row) => row.model === "xdeepseek-flash-in");
  assert.ok(spark && xdeepseek);
  assert.equal(localDay(xdeepseek.hour_start), "2026-12-17");
  assert.equal(localDay(spark.hour_start), "2026-12-17");
  assert.ok(!usageRows.some((row) => row.model === "unknown" && row.cost_usd > 0));
});

test("P0-A round2 facts ledger survives event pruning, restart, sidecar rebuild and install upgrade", async (t) => {
  const { root, dbPath } = tempHome(t);
  makeDb(root, dbPath, {
    threads: [{
      id: "thread-persist", model: "Model-X",
      created_at: "2026-12-01T00:00:00.000Z", updated_at: "2026-12-02T00:00:00.000Z",
    }],
    tokenEvents: [token("thread-persist", 1, "2026-12-01T10:00:00.000Z", { input: 100, cached: 80, output: 10, reasoning: 2 })],
    gatewayEvents: [gateway("thread-persist", 2, "2026-12-01T10:00:00.000Z", [{
      requestId: "request-persist-1", requestedModel: "Model-X", effectiveModel: "Model-X",
      usage: { input: 100, cached: 80, output: 10, reasoning: 2 },
    }])],
    providerThreadIds: { "thread-persist": "provider-persist" },
  });
  const first = (await readHome(root))[0].row;
  assert.equal(first.total_tokens, 110);
  assert.equal(first.model, "Model-X");
  assert.equal(first.model_calls, 1);
  assert.equal(first.usage_buckets[0].request_id_known_count, 1);

  // Prune every raw event and any rollout log. Only the facts ledger remains.
  const db = new DatabaseSync(dbPath);
  db.exec("DELETE FROM provider_runtime_events");
  db.close();

  const afterPrune = (await readHome(root))[0].row;
  assert.equal(afterPrune.total_tokens, 110);
  assert.equal(afterPrune.model, "Model-X");
  assert.equal(afterPrune.model_calls, 1);
  assert.equal(afterPrune.reconciliation.snapshot_source, "persisted");
  assert.equal(afterPrune.reconciliation.counted_request_ids, 1);
  assert.equal(afterPrune.usage_buckets[0].timestamp, "2026-12-01T10:00:00.000Z");

  // A fresh home with the same machine identity + facts ledger simulates
  // restart, sidecar rebuild and install upgrade at once.
  const upgraded = tempHome(t, "astudio-p0a-r2-upgrade-");
  fs.copyFileSync(dbPath, upgraded.dbPath);
  fs.cpSync(path.join(root, ".tokentracker"), path.join(upgraded.root, ".tokentracker"), { recursive: true });
  const upgradedRow = (await readHome(upgraded.root))[0].row;
  assert.equal(upgradedRow.total_tokens, 110);
  assert.equal(upgradedRow.model, "Model-X");
  assert.equal(upgradedRow.model_calls, 1);
  assert.equal(upgradedRow.usage_buckets[0].timestamp, "2026-12-01T10:00:00.000Z");
});

test("P0-A round2 request revisions, invalid revisions and multi-device identity", async (t) => {
  const { root, dbPath } = tempHome(t);
  makeDb(root, dbPath, {
    threads: [{
      id: "thread-rev", model: "Requested-Model",
      created_at: "2026-12-01T00:00:00.000Z", updated_at: "2026-12-01T01:00:00.000Z",
    }],
    tokenEvents: [token("thread-rev", 1, "2026-12-01T00:10:00.000Z", { input: 100, cached: 80, output: 10, reasoning: 2 })],
    gatewayEvents: [gateway("thread-rev", 2, "2026-12-01T00:10:00.000Z", [{
      requestId: "request-rev-1", requestedModel: "Requested-Model", effectiveModel: "Effective-Model",
      usage: { input: 100, cached: 80, output: 10, reasoning: 2 },
    }])],
  });
  const row1 = (await readHome(root))[0].row;
  assert.equal(row1.model, "Effective-Model", "billing attribution uses effectiveModel");
  assert.equal(row1.usage_buckets[0].model, "Effective-Model");
  const ledger1 = JSON.parse(fs.readFileSync(path.join(factsHome(root), "astudio-usage-facts.json"), "utf8"));
  const request1 = Object.values(ledger1.devices)[0].requests["request-rev-1"];
  assert.equal(request1.requested_model, "Requested-Model");
  assert.equal(request1.effective_model, "Effective-Model");
  assert.equal(request1.model_source, "gateway_effective");

  // A valid revised settlement updates the same request and the thread
  // snapshot; no second request is created.
  appendEvent(dbPath, {
    sequence: 3, threadId: "thread-rev",
    eventType: "thread.token-usage.updated", createdAt: "2026-12-01T00:20:00.000Z",
    payload: { usage: { totalInputTokens: 120, totalCachedInputTokens: 100, totalOutputTokens: 20, totalReasoningOutputTokens: 5 } },
  });
  appendEvent(dbPath, {
    sequence: 4, threadId: "thread-rev",
    eventType: "turn.gateway-usage.updated", createdAt: "2026-12-01T00:20:00.000Z",
    payload: { requests: [{
      requestId: "request-rev-1", status: "completed",
      requestedModel: "Requested-Model", effectiveModel: "Effective-Model",
      usage: { inputTokens: 120, cachedInputTokens: 100, outputTokens: 20, reasoningOutputTokens: 5 },
    }] },
  });
  const row2 = (await readHome(root))[0].row;
  assert.equal(row2.total_tokens, 140);
  assert.equal(row2.model_calls, 1, "a revision of one requestId is not a new request");
  assert.equal(row2.reconciliation.request_revision_count, 1);
  assert.equal(row2.usage_buckets[0].request_id_known_count, 1);
  const ledger2 = JSON.parse(fs.readFileSync(path.join(factsHome(root), "astudio-usage-facts.json"), "utf8"));
  const request2 = Object.values(ledger2.devices)[0].requests["request-rev-1"];
  assert.equal(request2.revision, 1);
  assert.deepEqual(request2.previous_usage_raw, { inputInclusive: 100, cached: 80, output: 10, reasoning: 2 });

  // A malformed later revision must not erase the confirmed request.
  appendEvent(dbPath, {
    sequence: 5, threadId: "thread-rev",
    eventType: "turn.gateway-usage.updated", createdAt: "2026-12-01T00:25:00.000Z",
    payload: { requests: [{
      requestId: "request-rev-1", status: "completed",
      requestedModel: "Requested-Model", effectiveModel: "Effective-Model",
      usage: { inputTokens: 120, cachedInputTokens: 999, outputTokens: 20, reasoningOutputTokens: 5 },
    }] },
  });
  const row3 = (await readHome(root))[0].row;
  assert.equal(row3.total_tokens, 140, "invalid revision does not delete confirmed usage");
  assert.equal(row3.model_calls, 1);
  const ledger3 = JSON.parse(fs.readFileSync(path.join(factsHome(root), "astudio-usage-facts.json"), "utf8"));
  const request3 = Object.values(ledger3.devices)[0].requests["request-rev-1"];
  assert.equal(request3.pending_invalid_revision.errors.includes("cached_exceeds_input"), true);

  // Two devices keep separate identities and never merge request facts.
  const other = tempHome(t, "astudio-p0a-r2-device-");
  seedMachineId(other.root, "device-b-12345678");
  fs.copyFileSync(dbPath, other.dbPath);
  await readHome(other.root);
  const ledgerA = JSON.parse(fs.readFileSync(path.join(factsHome(root), "astudio-usage-facts.json"), "utf8"));
  const ledgerB = JSON.parse(fs.readFileSync(path.join(factsHome(other.root), "astudio-usage-facts.json"), "utf8"));
  const devicesA = Object.keys(ledgerA.devices);
  const devicesB = Object.keys(ledgerB.devices);
  assert.equal(devicesA.length, 1);
  assert.equal(devicesB.length, 1);
  assert.notEqual(devicesA[0], devicesB[0]);
  assert.equal(Object.values(ledgerA.devices)[0].requests["request-rev-1"].device_id, devicesA[0]);
  assert.equal(Object.values(ledgerB.devices)[0].requests["request-rev-1"].device_id, devicesB[0]);
});

test("P0-A round2 conflicts: event ahead, field overrun, counter reset, invalid fields", async (t) => {
  const cases = [];

  {
    const { root, dbPath } = tempHome(t);
    makeDb(root, dbPath, {
      threads: [{ id: "thread-ahead", created_at: "2026-12-01T00:00:00.000Z", updated_at: "2026-12-01T00:10:00.000Z" }],
      tokenEvents: [token("thread-ahead", 1, "2026-12-01T00:00:00.000Z", { input: 80, cached: 0, output: 0, reasoning: 0 })],
      gatewayEvents: [gateway("thread-ahead", 2, "2026-12-01T00:05:00.000Z", [{
        requestId: "ahead-1", requestedModel: "M", effectiveModel: "M",
        usage: { input: 90, cached: 0, output: 10, reasoning: 1 },
      }])],
    });
    const row = (await readHome(root))[0].row;
    assert.equal(row.total_tokens, 100);
    assert.equal(row.reconciliation.snapshot_total_tokens, 80);
    assert.equal(row.reconciliation.status, "snapshot_conflict_events_authoritative");
    assert.equal(row.reconciliation.events_authoritative, true);
    assert.equal(row.reconciliation.residual_undated_tokens, 0);
    assert.equal(row.reconciliation.counted_call_tokens, 100);
    assert.equal(row.undated_usage.length, 0);
    cases.push("ahead");
  }

  {
    const { root, dbPath } = tempHome(t);
    makeDb(root, dbPath, {
      threads: [{ id: "thread-field", created_at: "2026-12-01T00:00:00.000Z", updated_at: "2026-12-01T00:10:00.000Z" }],
      tokenEvents: [token("thread-field", 1, "2026-12-01T00:00:00.000Z", { input: 100, cached: 40, output: 20, reasoning: 5 })],
      gatewayEvents: [gateway("thread-field", 2, "2026-12-01T00:05:00.000Z", [{
        requestId: "field-1", requestedModel: "M", effectiveModel: "M",
        usage: { input: 100, cached: 50, output: 10, reasoning: 2 },
      }])],
    });
    const row = (await readHome(root))[0].row;
    assert.equal(row.reconciliation.snapshot_total_tokens, 120);
    assert.equal(row.reconciliation.counted_call_tokens, 110);
    assert.equal(row.total_tokens, 110, "events preserve real usage instead of clamping to the snapshot");
    assert.equal(row.reconciliation.status, "snapshot_conflict_events_authoritative");
    assert.equal(row.reconciliation.events_authoritative, true);
    assert.equal(row.undated_usage.length, 0);
    cases.push("field");
  }

  {
    const { root, dbPath } = tempHome(t);
    makeDb(root, dbPath, {
      threads: [
        { id: "thread-cache-invalid", created_at: "2026-12-01T00:00:00.000Z", updated_at: "2026-12-01T00:10:00.000Z" },
        { id: "thread-reason-invalid", created_at: "2026-12-01T00:00:00.000Z", updated_at: "2026-12-01T00:10:00.000Z" },
        { id: "thread-missing-field", created_at: "2026-12-01T00:00:00.000Z", updated_at: "2026-12-01T00:10:00.000Z" },
      ],
      tokenEvents: [
        token("thread-cache-invalid", 1, "2026-12-01T00:00:00.000Z", { input: 100, cached: 80, output: 15, reasoning: 2 }),
        token("thread-reason-invalid", 1, "2026-12-01T00:00:00.000Z", { input: 100, cached: 80, output: 15, reasoning: 2 }),
        token("thread-missing-field", 1, "2026-12-01T00:00:00.000Z", { input: 100, cached: 80, output: 15, reasoning: 2 }),
      ],
      gatewayEvents: [
        gateway("thread-cache-invalid", 2, "2026-12-01T00:05:00.000Z", [{
          requestId: "bad-cache", requestedModel: "M", effectiveModel: "M",
          usage: { input: 100, cached: 120, output: 10, reasoning: 1 },
        }]),
        gateway("thread-reason-invalid", 3, "2026-12-01T00:05:00.000Z", [{
          requestId: "bad-reason", requestedModel: "M", effectiveModel: "M",
          usage: { input: 100, cached: 80, output: 5, reasoning: 9 },
        }]),
        gateway("thread-missing-field", 4, "2026-12-01T00:05:00.000Z", [{
          requestId: "missing-output",
          usage: { inputTokens: 100, cachedInputTokens: 80, reasoningOutputTokens: 1 },
        }]),
      ],
    });
    const rows = await readHome(root);
    const byId = new Map(rows.map(({ row }) => [row.session_id, row]));
    const cacheInvalid = byId.get("thread-cache-invalid");
    assert.equal(cacheInvalid.reconciliation.invalid_call_count, 1);
    assert.equal(cacheInvalid.total_tokens, 115);
    assert.equal(cacheInvalid.undated_usage[0].date_quality, "unknown");
    assert.equal(cacheInvalid.history_complete, false);
    const reasonInvalid = byId.get("thread-reason-invalid");
    assert.equal(reasonInvalid.reconciliation.invalid_call_count, 1);
    assert.equal(reasonInvalid.total_tokens, 115);
    const missingField = byId.get("thread-missing-field");
    assert.equal(missingField.reconciliation.invalid_call_count, 1);
    assert.equal(missingField.total_tokens, 115);
    cases.push("invalid", "missing");
  }

  {
    const { root, dbPath } = tempHome(t);
    makeDb(root, dbPath, {
      threads: [{ id: "thread-reset", created_at: "2026-12-01T00:00:00.000Z", updated_at: "2026-12-01T02:00:00.000Z" }],
      tokenEvents: [
        token("thread-reset", 1, "2026-12-01T00:30:00.000Z", { input: 100, cached: 80, output: 10, reasoning: 2 }, null, "gen-1"),
        token("thread-reset", 2, "2026-12-01T01:00:00.000Z", { input: 30, cached: 20, output: 5, reasoning: 1 }, null, "gen-2"),
      ],
      gatewayEvents: [
        gateway("thread-reset", 3, "2026-12-01T00:30:00.000Z", [{
          requestId: "reset-r1", requestedModel: "M", effectiveModel: "M",
          usage: { input: 60, cached: 40, output: 10, reasoning: 1 },
        }]),
        gateway("thread-reset", 4, "2026-12-01T01:00:00.000Z", [{
          requestId: "reset-r2", requestedModel: "M", effectiveModel: "M",
          usage: { input: 20, cached: 10, output: 2, reasoning: 1 },
        }]),
      ],
    });
    const row = (await readHome(root))[0].row;
    assert.equal(row.reconciliation.counter_reset, true);
    assert.equal(row.reconciliation.snapshot_total_tokens, 35);
    assert.equal(row.total_tokens, 92, "both real requests remain accounted; no negative remainder is invented");
    assert.equal(row.reconciliation.status, "counter_reset_events_authoritative");
    assert.equal(row.reconciliation.events_authoritative, true);
    assert.equal(row.undated_usage.length, 0);
    assert.equal(row.model_calls, 2);
    cases.push("reset");
  }
  assert.deepEqual(cases, ["ahead", "field", "invalid", "missing", "reset"]);
});

test("P0-A round2 unknown and cumulative-delta dates stay distinct", async (t) => {
  const { root, dbPath } = tempHome(t);
  makeDb(root, dbPath, {
    threads: [
      { id: "thread-undated", created_at: "2026-11-01T00:00:00.000Z", updated_at: "2027-01-01T00:00:00.000Z" },
      { id: "thread-delta-date", created_at: "2026-12-01T00:00:00.000Z", updated_at: "2027-01-02T00:00:00.000Z" },
    ],
    tokenEvents: [
      token("thread-undated", 1, "2026-12-01T10:00:00.000Z", { input: 100, cached: 80, output: 10, reasoning: 2 }),
      token(
        "thread-delta-date", 2, "2026-12-05T10:15:00.000Z",
        { input: 120, cached: 80, output: 30, reasoning: 5 },
        { input: 100, cached: 70, output: 20, reasoning: 2 },
      ),
    ],
  });
  const rows = await readHome(root);
  const byId = new Map(rows.map(({ row }) => [row.session_id, row]));
  const undated = byId.get("thread-undated");
  assert.equal(undated.usage_buckets.length, 0);
  assert.equal(undated.undated_usage.length, 1);
  assert.equal(undated.undated_usage[0].date_quality, "unknown");
  assert.equal(undated.undated_usage[0].timestamp, undefined);
  assert.equal(undated.undated_usage[0].tokens.total_tokens, 110);
  assert.equal(undated.date_unknown_tokens, 110);
  assert.equal(undated.total_tokens, 110);
  const undatedSidecar = path.join(root, "undated-sidecar.jsonl");
  fs.writeFileSync(undatedSidecar, JSON.stringify({ ...undated, session_hash: "undated" }) + "\n");
  const undatedSidecarRows = await astudioSidecarUsageRows(undatedSidecar);
  assert.equal(undatedSidecarRows.length, 1);
  assert.equal(undatedSidecarRows[0].hour_start, null);
  assert.equal(undatedSidecarRows[0].date_unknown, true);
  assert.equal(undatedSidecarRows[0].model, "unknown");

  const delta = byId.get("thread-delta-date");
  assert.equal(delta.reconciliation.status, "remainder_unknown_cumulative_deltas");
  assert.equal(delta.usage_buckets.length, 1);
  const deltaBucket = delta.usage_buckets[0];
  assert.equal(deltaBucket.timestamp, "2026-12-05T10:00:00.000Z", "event timestamp, not updated_at or today");
  assert.equal(deltaBucket.date_quality, "cumulative_delta_event");
  assert.equal(deltaBucket.model, "unknown");
  assert.equal(deltaBucket.request_count_known, false);
  assert.equal(deltaBucket.total_tokens, 120);
  assert.equal(delta.undated_usage[0].tokens.total_tokens, 30);
  assert.equal(delta.undated_usage[0].date_quality, "unknown");
  assert.equal(delta.total_tokens, 150);
});

test("P0-A round2 requested vs effective model and unpriced semantics", async (t) => {
  const { root, dbPath } = tempHome(t);
  makeDb(root, dbPath, {
    threads: [{ id: "thread-effective", created_at: "2026-12-01T00:00:00.000Z", updated_at: "2026-12-01T00:00:00.000Z" }],
    tokenEvents: [token("thread-effective", 1, "2026-12-01T00:00:00.000Z", { input: 100, cached: 80, output: 10, reasoning: 2 })],
    gatewayEvents: [gateway("thread-effective", 2, "2026-12-01T00:00:00.000Z", [{
      requestId: "effective-1", requestedModel: "requested-model", effectiveModel: "effective-model",
      usage: { input: 100, cached: 80, output: 10, reasoning: 2 },
    }])],
  });
  const row = (await readHome(root))[0].row;
  assert.equal(row.model, "effective-model", "pricing/attribution uses the settlement's effective model");
  assert.equal(row.model_usage[0].model, "effective-model");
  assert.equal(row.usage_buckets[0].model, "effective-model");
  const ledger = JSON.parse(fs.readFileSync(path.join(factsHome(root), "astudio-usage-facts.json"), "utf8"));
  const fact = Object.values(ledger.devices)[0].requests["effective-1"];
  assert.equal(fact.requested_model, "requested-model");
  assert.equal(fact.effective_model, "effective-model");
});

test("P0-A round2 a proved cumulative increment is kept as a bounded time range", async (t) => {
  const { root, dbPath } = tempHome(t);
  makeDb(root, dbPath, {
    threads: [{
      id: "thread-bounded", created_at: "2026-12-01T00:00:00.000Z",
      updated_at: "2026-12-01T00:00:00.000Z",
    }],
    tokenEvents: [token("thread-bounded", 1, "2026-12-01T00:00:00.000Z", { input: 100, cached: 80, output: 0, reasoning: 0 })],
  });
  const first = (await readHome(root))[0].row;
  assert.equal(first.total_tokens, 100);
  assert.equal(first.undated_usage[0].date_quality, "unknown");
  assert.equal(first.undated_usage[0].time_range, null);

  appendEvent(dbPath, {
    sequence: 2, threadId: "thread-bounded",
    eventType: "thread.token-usage.updated", createdAt: "2026-12-01T02:00:00.000Z",
    payload: { usage: { totalInputTokens: 150, totalCachedInputTokens: 130, totalOutputTokens: 0, totalReasoningOutputTokens: 0 } },
  });
  const second = (await readHome(root))[0].row;
  assert.equal(second.total_tokens, 150);
  assert.equal(second.usage_buckets.length, 0, "observation windows are ranges, not exact dates");
  assert.equal(second.undated_usage.length, 2);
  const prior = second.undated_usage.find((entry) => entry.date_quality === "unknown");
  const increment = second.undated_usage.find((entry) => entry.date_quality === "bounded_range");
  assert.equal(prior.tokens.total_tokens, 100);
  assert.equal(increment.tokens.total_tokens, 50);
  assert.ok(increment.time_range && increment.time_range.from && increment.time_range.to);
  assert.ok(Date.parse(increment.time_range.from) <= Date.parse(increment.time_range.to));
  assert.equal(increment.time_basis, "snapshot_observation_window");

  const third = (await readHome(root))[0].row;
  assert.equal(third.undated_usage.length, 2, "bounded categories stay stable across scans");
  assert.deepEqual(
    third.undated_usage.map((entry) => entry.date_quality).sort(),
    ["bounded_range", "unknown"],
  );
});

test("P0-A round2 facts ledger is idempotent across restarts and serializes concurrent writers", async (t) => {
  const { root, dbPath } = tempHome(t);
  makeDb(root, dbPath, {
    threads: [{
      id: "thread-idempotent", model: "Model-X",
      created_at: "2026-12-01T00:00:00.000Z", updated_at: "2026-12-01T00:00:00.000Z",
    }],
    tokenEvents: [token("thread-idempotent", 1, "2026-12-01T00:00:00.000Z", { input: 100, cached: 80, output: 10, reasoning: 2 })],
    gatewayEvents: [gateway("thread-idempotent", 2, "2026-12-01T00:00:00.000Z", [{
      requestId: "idempotent-r1", requestedModel: "Model-X", effectiveModel: "Model-X",
      usage: { input: 100, cached: 80, output: 10, reasoning: 2 },
    }])],
  });
  await readHome(root);
  const ledgerPath = path.join(factsHome(root), "astudio-usage-facts.json");
  const before = fs.readFileSync(ledgerPath, "utf8");
  const beforeMtime = fs.statSync(ledgerPath).mtimeMs;
  // A separate Node process simulates a restart: an unchanged rescan must not
  // rewrite the ledger or change its content.
  const modulePath = path.resolve(__dirname, "../src/lib/astudio-sessions");
  execFileSync(process.execPath, ["-e", `
    const { readAstudioSessions } = require(${JSON.stringify(modulePath)});
    readAstudioSessions({ home: ${JSON.stringify(root)}, env: { ...process.env, ASTUDIO_HOME: ${JSON.stringify(root)} } });
  `], { cwd: path.resolve(__dirname, ".."), stdio: "ignore" });
  assert.equal(fs.readFileSync(ledgerPath, "utf8"), before);
  assert.equal(fs.statSync(ledgerPath).mtimeMs, beforeMtime);

  const lockPath = path.join(root, "lock-test.json");
  const first = await acquireAstudioFactsLock(lockPath);
  assert.ok(first, "first writer gets the lock");
  const second = await acquireAstudioFactsLock(lockPath, { timeoutMs: 120, pollMs: 20 });
  assert.equal(second, null, "a concurrent writer must not enter the merge/save critical section");
  await first.release();
  const third = await acquireAstudioFactsLock(lockPath, { timeoutMs: 500 });
  assert.ok(third, "the lock is reusable after release");
  await third.release();
});
