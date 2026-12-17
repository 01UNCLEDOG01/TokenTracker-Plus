"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const { astudioUsageRowsFromSessions } = require("../src/lib/astudio-derived-rows");
const { buildAstudioCloudSnapshot, persistAstudioCloudRows } = require("../src/lib/astudio-cloud-sync");
const { readQueueBatch, drainQueueToCloud } = require("../src/lib/sync/queue-upload");
const { buildAstudioReconcilePlan } = require("../src/lib/astudio-history-reconcile");

function session(overrides = {}) {
  return {
    source: "astudio",
    session_hash: "sess-1",
    model_usage: [],
    usage_buckets: [
      {
        timestamp: "2026-12-16T08:42:11.000Z",
        model: "claude-sonnet-4",
        input_tokens: 1000,
        cached_input_tokens: 200,
        cache_creation_input_tokens: 50,
        output_tokens: 300,
        reasoning_output_tokens: 100,
        request_count: 3,
        request_count_known: true,
        cost_usd: 0.12,
      },
      {
        timestamp: "2026-12-16T08:59:59.000Z",
        model: "claude-sonnet-4",
        input_tokens: 500,
        cached_input_tokens: 0,
        output_tokens: 40,
        request_count: 1,
        request_count_known: true,
      },
    ],
    undated_usage: [
      {
        model: "legacy-model",
        date_quality: "estimated_month",
        tokens: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
      },
      {
        model: "total-only-model",
        date_quality: "unknown",
        token_split_unknown: true,
        tokens: { total_tokens: 777 },
      },
    ],
    ...overrides,
  };
}

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "astudio-cloud-sync-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function queueLines(queuePath) {
  try {
    return (await fsp.readFile(queuePath, "utf8")).split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
  } catch (err) {
    if (err.code === "ENOENT") return [];
    throw err;
  }
}

test("derived AStudio rows: canonical split, no reasoning double count, unknown total preserved, no fake dates", () => {
  const rows = astudioUsageRowsFromSessions([session()]);
  const dated = rows.find((row) => row.hour_start);
  assert.equal(dated.total_tokens, 1000 + 200 + 50 + 300);
  assert.equal(dated.input_tokens, 1000, "cache read stays separate from input");
  assert.equal(dated.reasoning_output_tokens, 100, "reasoning is metadata, not added to total");
  assert.equal(dated.conversation_count, 3);
  const undated = rows.filter((row) => row.date_unknown === true);
  assert.equal(undated.length, 2);
  assert.ok(undated.every((row) => row.hour_start === null));
  const totalOnly = undated.find((row) => row.model === "total-only-model");
  assert.equal(totalOnly.total_tokens, 777);
  assert.equal(totalOnly.token_split_unknown, true);
  assert.equal(totalOnly.conversation_count_unknown, true);
  assert.equal(totalOnly.cost_is_partial, true);
});

test("cloud snapshot aggregates same hour/model and keeps undated separate", () => {
  const snapshot = buildAstudioCloudSnapshot([session(), session({ session_hash: "sess-2" })]);
  assert.equal(snapshot.datedRows.length, 1);
  const row = snapshot.datedRows[0];
  assert.equal(row.hour_start, "2026-12-16T08:00:00.000Z");
  assert.equal(row.total_tokens, 2 * 2090);
  assert.equal(row.conversation_count, 8);
  assert.equal(row.conversation_count_unknown, false);
  assert.equal(row.cost_is_partial, false);
  const undated = snapshot.undatedRows.find((entry) => entry.model === "total-only-model");
  assert.equal(undated.total_tokens, 1554);
  assert.equal(undated.token_split_unknown, true);
  assert.equal(undated.conversation_count_unknown, true);
  assert.equal(undated.cost_is_partial, true);
  assert.ok(snapshot.undatedRows.every((entry) => !("hour_start" in entry)));
});

test("producer: cold backfill, idempotent repeat, revision update, removal tombstone, undated snapshot clear", async (t) => {
  const dir = tempDir(t);
  const queuePath = path.join(dir, "queue.jsonl");
  const statePath = path.join(dir, "astudio-cloud-sync-state.json");

  const first = await persistAstudioCloudRows({ queuePath, statePath, sessions: [session()] });
  assert.equal(first.appended, 2, "one dated row + one undated control record");
  const lines1 = await queueLines(queuePath);
  assert.equal(lines1.filter((line) => line.source === "astudio" && line.hour_start).length, 1);
  const control = lines1.find((line) => line.kind === "astudio_undated");
  assert.equal(control.source, "astudio");
  assert.equal(control.snapshot.length, 2);
  assert.ok(!JSON.stringify(lines1).includes("session title"), "no unrelated session metadata is queued");

  const second = await persistAstudioCloudRows({ queuePath, statePath, sessions: [session()] });
  assert.equal(second.appended, 0);
  assert.equal((await queueLines(queuePath)).length, lines1.length);

  const revised = session({ usage_buckets: [{ ...session().usage_buckets[0], input_tokens: 1200 }] });
  const third = await persistAstudioCloudRows({ queuePath, statePath, sessions: [revised] });
  assert.equal(third.appended, 1);
  const lines3 = await queueLines(queuePath);
  assert.equal(lines3.at(-1).input_tokens, 1200);

  // History disappears locally -> dated tombstone + explicit empty undated snapshot.
  const cleared = await persistAstudioCloudRows({ queuePath, statePath, sessions: [] });
  assert.equal(cleared.removedDated, 1);
  assert.equal(cleared.appendedUndated, 1);
  const lines4 = await queueLines(queuePath);
  const last = lines4.slice(-2);
  const tombstone = last.find((line) => line.astudio_tombstone === true);
  assert.equal(tombstone.source, "astudio");
  assert.equal(tombstone.total_tokens, 0);
  const emptyUndated = last.find((line) => line.kind === "astudio_undated");
  assert.deepEqual(emptyUndated.snapshot, []);

  // Clear-state cold start with no data remains a no-op (no empty control spam).
  const before = (await queueLines(queuePath)).length;
  await persistAstudioCloudRows({ queuePath, statePath, sessions: [] });
  assert.equal((await queueLines(queuePath)).length, before);
});

test("queue batching: undated control record counts toward cap and last record wins; undated-only uploads", async (t) => {
  const dir = tempDir(t);
  const queuePath = path.join(dir, "queue.jsonl");
  const statePath = path.join(dir, "queue-state.json");
  const snapshot = buildAstudioCloudSnapshot([session()]);
  const records = [
    { source: "astudio", model: "m1", hour_start: "2026-12-16T08:00:00.000Z", total_tokens: 10 },
    { kind: "astudio_undated", source: "astudio", snapshot: snapshot.undatedRows },
    { kind: "astudio_undated", source: "astudio", snapshot: [] },
  ];
  fs.writeFileSync(queuePath, `${records.map((r) => JSON.stringify(r)).join("\n")}\n`);
  const batch = await readQueueBatch(queuePath, 0, 200);
  assert.equal(batch.buckets.length, 1);
  assert.deepEqual(batch.astudioUndated, [], "last control record wins and empty snapshot is meaningful");
  assert.equal(batch.nextOffset, fs.statSync(queuePath).size);

  const capped = await readQueueBatch(queuePath, 0, 1);
  assert.equal(capped.buckets.length, 1);
  assert.equal(capped.astudioUndated ?? null, null);
  assert.ok(capped.nextOffset < fs.statSync(queuePath).size);

  // Undated-only queue tail must still produce an upload request.
  const undatedOnlyQueue = path.join(dir, "undated-only.jsonl");
  const undatedOnlyState = path.join(dir, "undated-state.json");
  fs.writeFileSync(undatedOnlyQueue, `${JSON.stringify(records[1])}\n`);
  const calls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (_url, init) => {
    calls.push(JSON.parse(init.body));
    return {
      ok: true,
      status: 200,
      headers: { get: () => null },
      text: async () => JSON.stringify({ ok: true, inserted: 0, skipped: 0 }),
    };
  };
  t.after(() => { globalThis.fetch = realFetch; });
  const result = await drainQueueToCloud({
    baseUrl: "https://cloud.invalid",
    anonKey: "anon",
    deviceToken: "token",
    queuePath: undatedOnlyQueue,
    queueStatePath: undatedOnlyState,
    maxBatches: 1,
  });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].hourly, []);
  assert.equal(calls[0].astudio_undated.length, 2);
  assert.equal(result.batches, 1);
});

test("reconcile: isolated dry-run plan repairs missing/changed/extra AStudio only and carries rollback", () => {
  const snapshot = buildAstudioCloudSnapshot([session()]);
  const desired = snapshot.datedRows[0];
  const cloudHourly = [
    { source: "codex", model: "gpt-6", hour_start: desired.hour_start, total_tokens: 999, user_id: "u1", device_id: "d1" },
    { source: "astudio", model: "legacy-wrong-model", hour_start: desired.hour_start, total_tokens: 50, user_id: "u1", device_id: "d1" },
    { source: "astudio", model: desired.model, hour_start: "2026-12-16T09:00:00.000Z", total_tokens: 10, user_id: "u2", device_id: "d2" },
  ];
  const cloudUndated = [];
  const plan = buildAstudioReconcilePlan({
    sessions: [session()],
    cloudHourly,
    cloudUndated,
    scope: { userId: "u1", deviceId: "d1" },
  });
  assert.equal(plan.summary.missing, 1);
  assert.equal(plan.summary.extra, 1, "legacy wrong-model AStudio bucket in scope is corrected");
  assert.equal(plan.summary.ignoredOtherSourceRows, 1);
  assert.equal(plan.summary.outOfScopeRows, 1, "other device AStudio row untouched");
  assert.equal(plan.summary.undatedChanged, true);
  assert.equal(plan.summary.otherSourcesTouched, 0);
  assert.ok(plan.queueRecords.every((record) => record.source === "astudio"));
  assert.equal(plan.queueRecords.filter((record) => record.kind === "astudio_undated").length, 1);
  assert.equal(plan.queueRecords.filter((record) => record.astudio_tombstone === true).length, 1);
  assert.ok(plan.rollback.queueRecords.every((record) => record.source === "astudio"));
  assert.ok(plan.rollback.queueRecords.some((record) => record.total_tokens === 50), "rollback restores pre-change legacy row");
  assert.equal(plan.conservation.before.total_tokens, 50, "only in-scope AStudio rows count");

  // Already reconciled cloud rows and same undated snapshot -> no mutation planned.
  const clean = buildAstudioReconcilePlan({
    sessions: [session()],
    cloudHourly: [desired],
    cloudUndated: snapshot.undatedRows,
    scope: { userId: "u1", deviceId: "d1" },
  });
  assert.equal(clean.queueRecords.length, 0);
  assert.equal(clean.summary.missing + clean.summary.changed + clean.summary.extra, 0);
  assert.equal(clean.summary.undatedChanged, false);
});
test("reconcile CLI: dry-run is read-only; apply writes audit, queue records and state", (t) => {
  const dir = tempDir(t);
  const snapshot = buildAstudioCloudSnapshot([session()]);
  const sidecarPath = path.join(dir, "session.queue.jsonl");
  fs.writeFileSync(sidecarPath, `${JSON.stringify(session())}\n`);
  const cloudPath = path.join(dir, "cloud.json");
  fs.writeFileSync(cloudPath, JSON.stringify({ hourly: [], undated: [] }));
  const cli = path.resolve(__dirname, "../scripts/astudio-history-reconcile.cjs");
  const { spawnSync } = require("node:child_process");
  const dry = spawnSync(process.execPath, [cli, "--cloud-snapshot", cloudPath, "--sidecar", sidecarPath], { encoding: "utf8" });
  assert.equal(dry.status, 0, dry.stderr);
  const dryPlan = JSON.parse(dry.stdout);
  assert.equal(dryPlan.mode, "dry-run");
  assert.equal(dryPlan.summary.missing, 1);
  assert.equal(dryPlan.summary.undatedChanged, true);
  assert.equal(fs.existsSync(path.join(dir, "queue.jsonl")), false, "dry-run must not create queue/state files");

  const queuePath = path.join(dir, "queue.jsonl");
  const statePath = path.join(dir, "astudio-cloud-sync-state.json");
  const auditPath = path.join(dir, "audit.json");
  const apply = spawnSync(process.execPath, [
    cli, "--cloud-snapshot", cloudPath, "--sidecar", sidecarPath,
    "--apply", "--queue", queuePath, "--state", statePath, "--audit-out", auditPath,
  ], { encoding: "utf8" });
  assert.equal(apply.status, 0, apply.stderr);
  const applied = JSON.parse(apply.stdout);
  assert.equal(applied.mode, "apply");
  assert.equal(applied.appended, 2);
  const audit = JSON.parse(fs.readFileSync(auditPath, "utf8"));
  assert.equal(audit.summary.missing, 1);
  assert.equal(audit.queueRecords.every((record) => record.source === "astudio"), true);
  const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
  assert.deepEqual(state.dated, snapshot.datedDigests);
  assert.equal(state.undatedDigest, snapshot.undatedDigest);
  assert.equal(fs.readFileSync(queuePath, "utf8").trim().split(/\r?\n/).length, 2);
});
