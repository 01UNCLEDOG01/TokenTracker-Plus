"use strict";

// One-time Priority backfill regression.
//
// The Priority token columns arrived after the cloud had already ingested this
// device's history, so an upgraded device must re-send the append-only queue once
// to fill them. The backfill is a separate pass from the live drain, and it is
// only safe if:
//   - it reads the queue from byte 0 even when the drain cursor already sits at
//     the tail (the pre-upgrade state),
//   - it never moves the drain cursor or the cloud baseline, so the pending
//     overlay keeps its meaning and no hour is counted twice,
//   - an interrupted pass resumes from its own committed cursor instead of
//     starting over,
//   - the pass is recorded once and never repeats afterwards.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const { replayQueueForPriorityCloudCost } = require("../src/lib/sync/queue-upload");

function tempQueue(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return { dir, queuePath: path.join(dir, "queue.jsonl"), queueStatePath: path.join(dir, "queue-state.json") };
}

function codexRow(hourStart) {
  return {
    source: "codex",
    model: "gpt-6.3-astra",
    hour_start: hourStart,
    input_tokens: 1000,
    output_tokens: 4000,
    cached_input_tokens: 200000,
    cache_creation_input_tokens: 0,
    reasoning_output_tokens: 1000,
    total_tokens: 205000,
    priority_input_tokens: 1000,
    priority_cached_input_tokens: 160000,
    priority_output_tokens: 4000,
    priority_reasoning_output_tokens: 1000,
  };
}

function installIngestMock() {
  const calls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    const buckets = Array.isArray(body.hourly) ? body.hourly : [];
    calls.push({ buckets });
    return {
      ok: true,
      status: 200,
      headers: { get: () => null },
      text: () => Promise.resolve(JSON.stringify({ inserted: buckets.length, skipped: 0 })),
    };
  };
  return { calls, restore() { globalThis.fetch = realFetch; } };
}

function readState(queueStatePath) {
  return JSON.parse(fs.readFileSync(queueStatePath, "utf8"));
}

const HOURS = [
  "2026-12-28T00:00:00.000Z",
  "2026-12-28T01:00:00.000Z",
  "2026-12-28T02:00:00.000Z",
  "2026-12-28T03:00:00.000Z",
  "2026-12-28T04:00:00.000Z",
];

test("the backfill replays already-uploaded history from byte 0 without moving the drain cursor", async (t) => {
  const { dir, queuePath, queueStatePath } = tempQueue("tt-priority-replay-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const queueContent = HOURS.map((h) => JSON.stringify(codexRow(h))).join("\n") + "\n";
  fs.writeFileSync(queuePath, queueContent);
  const size = Buffer.byteLength(queueContent, "utf8");
  // Pre-upgrade state: the whole queue was already uploaded and watermarked.
  fs.writeFileSync(queueStatePath, JSON.stringify({ offset: size, cloudBaselineOffset: size }));

  const ingest = installIngestMock();
  t.after(() => ingest.restore());

  const result = await replayQueueForPriorityCloudCost({
    baseUrl: "https://t.example", deviceToken: "tok",
    queuePath, queueStatePath, maxBatches: 50, batchSize: 2,
  });
  assert.equal(result.replayed, true, "reaching the tail completes the backfill");
  assert.ok(result.batches > 1, "a small batch size still uploads every hour");

  const sent = ingest.calls.flatMap((call) => call.buckets);
  assert.equal(sent.length, HOURS.length, "every hour is re-sent, not just the ones past the cursor");
  for (const bucket of sent) {
    assert.equal(bucket.source, "codex");
    assert.equal(bucket.priority_cached_input_tokens, 160000, "the Priority subset rides along");
  }

  const state = readState(queueStatePath);
  assert.equal(state.cloudPriorityReplayVersion, 1, "the backfill is recorded as complete");
  assert.equal(state.cloudPriorityReplayOffset, undefined, "the backfill cursor is cleared");
  assert.equal(state.offset, size, "the drain cursor is untouched");
  assert.equal(state.cloudBaselineOffset, size, "the cloud baseline is untouched");
});

test("an interrupted backfill resumes from its own cursor, then never repeats", async (t) => {
  const { dir, queuePath, queueStatePath } = tempQueue("tt-priority-resume-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const queueContent = HOURS.map((h) => JSON.stringify(codexRow(h))).join("\n") + "\n";
  fs.writeFileSync(queuePath, queueContent);
  const size = Buffer.byteLength(queueContent, "utf8");
  fs.writeFileSync(queueStatePath, JSON.stringify({ offset: size, cloudBaselineOffset: size }));

  const first = installIngestMock();
  t.after(() => first.restore());
  const partial = await replayQueueForPriorityCloudCost({
    baseUrl: "https://t.example", deviceToken: "tok",
    queuePath, queueStatePath, maxBatches: 1, batchSize: 2,
  });
  assert.equal(partial.replayed, false, "a one-batch budget stops before the tail");
  assert.equal(partial.batches, 1);
  const mid = readState(queueStatePath);
  assert.ok(mid.cloudPriorityReplayOffset > 0 && mid.cloudPriorityReplayOffset < size, "progress is committed at a batch boundary");
  assert.notEqual(mid.cloudPriorityReplayVersion, 1, "an unfinished backfill stays pending");
  assert.equal(mid.offset, size, "the drain cursor is still untouched");

  first.restore();
  const second = installIngestMock();
  t.after(() => second.restore());
  const resumed = await replayQueueForPriorityCloudCost({
    baseUrl: "https://t.example", deviceToken: "tok",
    queuePath, queueStatePath, maxBatches: 50, batchSize: 200,
  });
  assert.equal(resumed.replayed, true);
  const firstBucket = second.calls[0]?.buckets?.[0];
  assert.ok(firstBucket, "a follow-up request was made");
  const rows = queueContent.split("\n").filter(Boolean);
  assert.equal(firstBucket.hour_start, JSON.parse(rows[2]).hour_start, "resume picks up at the record after the committed cursor");

  const done = readState(queueStatePath);
  assert.equal(done.cloudPriorityReplayVersion, 1);
  assert.equal(done.cloudPriorityReplayOffset, undefined);

  second.calls.length = 0;
  const idle = await replayQueueForPriorityCloudCost({
    baseUrl: "https://t.example", deviceToken: "tok",
    queuePath, queueStatePath, maxBatches: 50, batchSize: 200,
  });
  assert.equal(idle.batches, 0, "a completed backfill never re-uploads history");
  assert.equal(second.calls.length, 0);
});

test("an empty queue completes the backfill without a request", async (t) => {
  const { dir, queuePath, queueStatePath } = tempQueue("tt-priority-empty-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(queuePath, "");
  fs.writeFileSync(queueStatePath, JSON.stringify({ offset: 0 }));

  const ingest = installIngestMock();
  t.after(() => ingest.restore());
  const result = await replayQueueForPriorityCloudCost({
    baseUrl: "https://t.example", deviceToken: "tok",
    queuePath, queueStatePath, maxBatches: 5, batchSize: 200,
  });
  assert.equal(result.batches, 0);
  assert.equal(ingest.calls.length, 0, "an empty queue makes no request");
  const state = readState(queueStatePath);
  assert.equal(state.cloudPriorityReplayVersion, 1);
  assert.equal(state.cloudBaselineOffset, undefined, "an empty backfill writes no baseline");
});

test("a fresh install has no uploaded prefix to backfill and sends nothing", async (t) => {
  const { dir, queuePath, queueStatePath } = tempQueue("tt-priority-fresh-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(queuePath, JSON.stringify(codexRow(HOURS[0])) + "\n");

  const ingest = installIngestMock();
  t.after(() => ingest.restore());
  const result = await replayQueueForPriorityCloudCost({
    baseUrl: "https://t.example", deviceToken: "tok",
    queuePath, queueStatePath, maxBatches: 5, batchSize: 200,
  });
  assert.equal(result.replayed, true);
  assert.equal(result.batches, 0, "the untracked tail is uploaded by the ordinary drain, not here");
  assert.equal(ingest.calls.length, 0);
  assert.equal(readState(queueStatePath).cloudPriorityReplayVersion, 1);
});

test("the backfill never reads past the drain watermark, so a compaction cannot shift its cursor", async (t) => {
  // compactPendingQueue copies [0, offset) verbatim and rewrites only the tail,
  // so the uploaded prefix is the only stable region. Two of the five hours are
  // still pending here: they must stay untouched and be left to the drain.
  const { dir, queuePath, queueStatePath } = tempQueue("tt-priority-prefix-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const rows = HOURS.map((h) => JSON.stringify(codexRow(h)));
  fs.writeFileSync(queuePath, rows.join("\n") + "\n");
  const uploadedPrefix = rows.slice(0, 3).join("\n").length + 1;
  fs.writeFileSync(queueStatePath, JSON.stringify({ offset: uploadedPrefix, cloudBaselineOffset: uploadedPrefix }));

  const ingest = installIngestMock();
  t.after(() => ingest.restore());
  const result = await replayQueueForPriorityCloudCost({
    baseUrl: "https://t.example", deviceToken: "tok",
    queuePath, queueStatePath, maxBatches: 50, batchSize: 1,
  });
  assert.equal(result.replayed, true);
  const sent = ingest.calls.flatMap((call) => call.buckets).map((bucket) => bucket.hour_start);
  assert.deepEqual(sent, HOURS.slice(0, 3), "only the uploaded prefix is re-sent");
  const state = readState(queueStatePath);
  assert.equal(state.offset, uploadedPrefix, "the drain watermark stays put");
  assert.equal(state.cloudPriorityReplayVersion, 1);
});
