"use strict";

// The cross-device account view answers with the cloud aggregate, which only
// knows what this device has already uploaded. account-pending-overlay.js folds
// the not-yet-uploaded delta of this device's own rows into that payload.
//
// The tests below pin the property that makes the fold safe: a row the cloud
// already holds contributes only its *growth*, never its whole value. Counting
// the whole value would double-bill every uploaded row, which is exactly the
// class of bug the cloudBaselineOffset watermark in local-api.js exists to
// prevent at the call site.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");

const {
  TOKEN_FIELDS,
  buildPendingDeltaRows,
  applyAccountViewPendingOverlay,
  isOverlaySource,
} = require("../src/lib/account-pending-overlay");

const HOUR = "2026-10-09T04:00:00.000Z"; // midday in Beijing (+480)
const PARAMS = new Map([["from", "2026-10-01"], ["to", "2026-10-31"]]);

function queueRow(source, model, total, cost = 0, extra = {}) {
  const row = { source, model, hour_start: HOUR, total_cost_usd: cost };
  for (const field of TOKEN_FIELDS) row[field] = 0;
  row.total_tokens = total;
  return { ...row, ...extra };
}

const foldKey = (row) => `${row.source}|${row.model}|${row.hour_start}`;
const fold = (rows) => new Map(rows.map((row) => [foldKey(row), row]));

test("account-level and dedicated-fold sources are excluded from the overlay", () => {
  // cursor / trae-cn are per-account truths deduped across devices, so this
  // device's rows are already in the cloud aggregate.
  assert.equal(isOverlaySource("cursor"), false);
  assert.equal(isOverlaySource("trae-cn"), false);
  // qoder / qoder-cn carry their own dedicated folds into the same payload.
  assert.equal(isOverlaySource("qoder"), false);
  assert.equal(isOverlaySource("qoder-cn"), false);
  assert.equal(isOverlaySource("claude"), true);
  assert.equal(isOverlaySource(" Claude "), true);
  assert.equal(isOverlaySource(""), false);
  assert.equal(isOverlaySource(undefined), false);
});

test("a row already uploaded contributes only its growth, not its whole value", () => {
  const key = "claude|model-a|" + HOUR;
  const atUpload = new Map([[key, queueRow("claude", "model-a", 100)]]);
  const now = new Map([[key, queueRow("claude", "model-a", 250)]]);
  const rows = buildPendingDeltaRows(now, atUpload);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].total_tokens, 150);
  assert.equal(rows[0].model, "model-a");
});

test("a row the cloud never saw contributes its whole value", () => {
  const atUpload = new Map();
  const now = new Map([["claude|model-b|" + HOUR, queueRow("claude", "model-b", 80)]]);
  const rows = buildPendingDeltaRows(now, atUpload);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].total_tokens, 80);
});

test("an untouched queue yields no rows, and a downward correction nets negative", () => {
  const key = "claude|model-a|" + HOUR;
  assert.deepEqual(buildPendingDeltaRows(fold([queueRow("claude", "model-a", 100)]), fold([queueRow("claude", "model-a", 100)])), []);
  const shrunk = buildPendingDeltaRows(fold([queueRow("claude", "model-a", 80)]), fold([queueRow("claude", "model-a", 100)]));
  assert.equal(shrunk.length, 1);
  assert.equal(shrunk[0].total_tokens, -20);
});

test("the delta carries the cost difference and every token field", () => {
  const key = "claude|model-a|" + HOUR;
  const rows = buildPendingDeltaRows(
    new Map([[key, queueRow("claude", "model-a", 250, 0.5, { input_tokens: 200, output_tokens: 50 })]]),
    new Map([[key, queueRow("claude", "model-a", 100, 0.2, { input_tokens: 80, output_tokens: 20 })]]),
  );
  assert.equal(rows[0].input_tokens, 120);
  assert.equal(rows[0].output_tokens, 30);
  assert.ok(Math.abs(rows[0].total_cost_usd - 0.3) < 1e-9);
});

test("non-overlay sources are dropped from the delta", () => {
  const rows = buildPendingDeltaRows(
    fold([queueRow("claude", "model-a", 40), queueRow("trae-cn", "model-x", 40), queueRow("qoder-cn", "model-y", 40)]),
    new Map(),
  );
  assert.deepEqual(rows.map((row) => row.source), ["claude"]);
});

test("the summary payload gains the delta and nothing else", () => {
  const payload = { totals: { total_tokens: 1_000, total_cost_usd: "0.000000" } };
  const before = JSON.parse(JSON.stringify(payload));
  applyAccountViewPendingOverlay("tokentracker-account-summary", payload, {
    now: fold([queueRow("claude", "model-a", 60)]),
    atUpload: fold([queueRow("claude", "model-a", 10)]),
    searchParams: PARAMS,
  });
  assert.equal(payload.totals.total_tokens, before.totals.total_tokens + 50);
});

test("model-breakdown deltas stay under each row's own source", () => {
  const payload = {
    from: "2026-10-01",
    to: "2026-10-31",
    sources: [
      {
        source: "codely",
        totals: { total_tokens: 1_000, total_cost_usd: "0" },
        models: [{ model: "codely-basic", totals: { total_tokens: 1_000, total_cost_usd: "0" } }],
      },
      {
        source: "antigravity",
        totals: { total_tokens: 2_000, total_cost_usd: "0" },
        models: [{ model: "gemini-4-hydrogen", totals: { total_tokens: 2_000, total_cost_usd: "0" } }],
      },
    ],
  };

  applyAccountViewPendingOverlay("tokentracker-account-model-breakdown", payload, {
    now: fold([
      queueRow("codely", "codely-basic", 180_000_000),
      queueRow("antigravity", "gemini-4-hydrogen", 54_890_000),
    ]),
    atUpload: new Map(),
    searchParams: PARAMS,
  });

  const bySource = new Map(payload.sources.map((entry) => [entry.source, entry]));
  assert.equal(bySource.has("qoder-cn"), false, "non-Qoder deltas must not create a Qoder CN card");
  assert.equal(bySource.get("codely").totals.total_tokens, 180_001_000);
  assert.equal(bySource.get("antigravity").totals.total_tokens, 54_892_000);
  assert.equal(bySource.get("codely").models[0].totals.total_tokens, 180_001_000);
  assert.equal(bySource.get("antigravity").models[0].totals.total_tokens, 54_892_000);
});

test("an empty delta, a non-payload, and Map-less arguments leave the payload untouched", () => {
  const untouched = { totals: { total_tokens: 1_000 } };
  const snapshot = JSON.stringify(untouched);
  applyAccountViewPendingOverlay("tokentracker-account-summary", untouched, {
    now: fold([queueRow("claude", "model-a", 10)]),
    atUpload: fold([queueRow("claude", "model-a", 10)]),
    searchParams: PARAMS,
  });
  assert.equal(JSON.stringify(untouched), snapshot);
  assert.equal(applyAccountViewPendingOverlay("tokentracker-account-summary", null, {}), null);
  assert.equal(applyAccountViewPendingOverlay("tokentracker-account-summary", untouched, { now: [], atUpload: [] }), untouched);
  assert.equal(JSON.stringify(untouched), snapshot);
});

test("readQueueOverlayRows splits the two folds at the upload watermark", async (t) => {
  const { readQueueOverlayRows } = require("../src/lib/local-api");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tt-overlay-rows-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const queuePath = path.join(dir, "queue.jsonl");
  const encode = (record) => `${JSON.stringify(record)}\n`;
  // The same key appended twice: the first line is what the cloud holds, the
  // second is the local growth that the overlay may add.
  const uploaded = encode(queueRow("claude", "model-a", 100));
  await fs.writeFile(queuePath, uploaded + encode(queueRow("claude", "model-a", 250)));

  const rows = await readQueueOverlayRows(queuePath, Buffer.byteLength(uploaded));
  const key = "claude|model-a|" + HOUR;
  assert.equal(rows.now.get(key).total_tokens, 250);
  assert.equal(rows.atUpload.get(key).total_tokens, 100);
  // An invalid watermark opts the overlay out rather than guessing.
  assert.equal(await readQueueOverlayRows(queuePath, -1), null);
  assert.equal(await readQueueOverlayRows(queuePath, "nope"), null);
});

test("the in-flight marker is raised for the duration of the request and cleared after", async (t) => {
  const { drainQueueToCloud } = require("../src/commands/sync");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tt-inflight-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const queuePath = path.join(dir, "queue.jsonl");
  const queueStatePath = path.join(dir, "queue.state.json");
  await fs.writeFile(queuePath, `${JSON.stringify(queueRow("claude", "model-a", 100))}\n`);
  const inflightPath = path.join(dir, "upload.inflight.json");

  const realFetch = global.fetch;
  t.after(() => { global.fetch = realFetch; });
  let seenDuringRequest = null;
  global.fetch = async () => {
    seenDuringRequest = await fs.readFile(inflightPath, "utf8").then(() => true, () => false);
    return { ok: true, text: async () => JSON.stringify({ inserted: 1 }) };
  };
  const result = await drainQueueToCloud({ queuePath, queueStatePath, baseUrl: "https://fixture.test", deviceToken: "fixture", batchSize: 1 });
  assert.equal(result.batches, 1);
  assert.equal(seenDuringRequest, true);
  assert.equal(await fs.stat(inflightPath).then(() => true, () => false), false);
});

test("an ambiguous failure voids the watermark and clears the in-flight marker", async (t) => {
  const { drainQueueToCloud } = require("../src/commands/sync");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tt-inflight-fail-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const queuePath = path.join(dir, "queue.jsonl");
  const queueStatePath = path.join(dir, "queue.state.json");
  await fs.writeFile(queuePath, `${JSON.stringify(queueRow("claude", "model-a", 100))}\n`);
  const inflightPath = path.join(dir, "upload.inflight.json");

  const realFetch = global.fetch;
  t.after(() => { global.fetch = realFetch; });
  global.fetch = async () => ({ ok: false, status: 503, headers: { get: () => null }, text: async () => "boom" });
  await assert.rejects(drainQueueToCloud({ queuePath, queueStatePath, baseUrl: "https://fixture.test", deviceToken: "fixture", batchSize: 1 }));
  const state = JSON.parse(await fs.readFile(queueStatePath, "utf8"));
  assert.equal(state.cloudBaselineOffset, undefined);
  assert.equal(await fs.stat(inflightPath).then(() => true, () => false), false);
});

test("a drain that confirms no batch does not reassert a voided watermark", async (t) => {
  const { drainQueueToCloud } = require("../src/commands/sync");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tt-noop-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const queuePath = path.join(dir, "queue.jsonl");
  const queueStatePath = path.join(dir, "queue.state.json");
  const line = `${JSON.stringify(queueRow("claude", "model-a", 100))}\n`;
  await fs.writeFile(queuePath, line);
  // A lost response left the offset at the last confirmed prefix but dropped the
  // baseline. A later no-op drain must not rederive it from that offset: the
  // cloud may already hold rows past it.
  await fs.writeFile(queueStatePath, JSON.stringify({ offset: Buffer.byteLength(line) }));
  const inflightPath = path.join(dir, "upload.inflight.json");
  await fs.writeFile(inflightPath, JSON.stringify({ since: "t" }));
  const result = await drainQueueToCloud({ queuePath, queueStatePath, baseUrl: "https://fixture.test", deviceToken: "fixture", batchSize: 1 });
  assert.equal(result.batches, 0);
  const state = JSON.parse(await fs.readFile(queueStatePath, "utf8"));
  assert.equal(state.cloudBaselineOffset, undefined);
  // The stale in-flight marker is still cleaned up.
  assert.equal(await fs.stat(inflightPath).then(() => true, () => false), false);
});
