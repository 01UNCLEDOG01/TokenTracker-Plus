"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const {
  parseQoderNewIncremental,
  listQoderNewSessionFiles,
} = require("../src/lib/rollout");

function tempDir(prefix = "tt-w01b-qoder-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeJsonl(filePath, records) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${records.map((record) => JSON.stringify(record)).join("\n")}\n`, "utf8");
}

function record(ts, messageId, inputTokens, outputTokens = 0) {
  return {
    type: "assistant",
    timestamp: ts,
    uuid: messageId,
    sessionId: "sess-w01b",
    cwd: "/tmp/proj",
    message: {
      id: messageId,
      role: "assistant",
      model: "qmodel_38max",
      content: [{ type: "tool_use", name: "Read" }],
      usage: { input_tokens: inputTokens, output_tokens: outputTokens, credits: 1.0, billable: true },
    },
  };
}

function queueRows(queuePath) {
  if (!fs.existsSync(queuePath)) return [];
  return fs.readFileSync(queuePath, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

// Queue rows are absolute bucket snapshots. All records below share one
// half-hour bucket/model, so the newest queued row is the bucket total.
function queuedTotal(queuePath, source = "qoder") {
  const rows = queueRows(queuePath).filter((row) => row.source === source);
  return rows.length ? Number(rows[rows.length - 1].total_tokens || 0) : 0;
}

function cleanup(...dirs) {
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
}

test("W01-B: unreadable file keeps recorded usage, recovery reconciles once, real deletion subtracts", async (t) => {
  const tmp = tempDir();
  const queueDir = tempDir("tt-w01b-queue-");
  const queuePath = path.join(queueDir, "queue.jsonl");
  t.after(() => cleanup(tmp, queueDir));

  const ts = "2026-08-30T11:00:00.000Z";
  const fileA = path.join(tmp, "proj", "a.jsonl");
  const fileB = path.join(tmp, "proj", "b.jsonl");
  writeJsonl(fileA, [record(ts, "a1", 100, 50)]);
  writeJsonl(fileB, [record(ts, "b1", 200, 50)]);

  const cursors = {};
  await parseQoderNewIncremental({ sessionFiles: [fileA, fileB], cursors, queuePath });
  assert.equal(queuedTotal(queuePath), 400);

  // Transient permission error on B: scan is partial.
  const originalReadFile = fsp.readFile;
  fsp.readFile = async (target, ...rest) => {
    if (path.resolve(String(target)) === path.resolve(fileB)) {
      const error = new Error("permission denied");
      error.code = "EPERM";
      throw error;
    }
    return originalReadFile.call(fsp, target, ...rest);
  };
  let partial;
  try {
    partial = await parseQoderNewIncremental({ sessionFiles: [fileA, fileB], cursors, queuePath });
  } finally {
    fsp.readFile = originalReadFile;
  }
  assert.equal(partial.unreadableFiles, 1);
  assert.equal(partial.eventsAggregated, 0);
  assert.equal(queuedTotal(queuePath), 400, "partial scan must not subtract or re-add usage");
  assert.ok(cursors.qoderNew.messages["jsonl:sess-w01b|b1"], "last trusted snapshot keeps unreadable file rows");

  // Recovery: B readable again and gains a new record.
  writeJsonl(fileB, [record(ts, "b1", 200, 50), record(ts, "b2", 100, 0)]);
  const recovered = await parseQoderNewIncremental({ sessionFiles: [fileA, fileB], cursors, queuePath });
  // Complete scans keep the historic return shape (no diagnostics keys).
  assert.equal(recovered.unreadableFiles ?? 0, 0);
  assert.equal(recovered.unreadableCode, undefined);
  assert.ok(recovered.eventsAggregated >= 1);
  assert.equal(queuedTotal(queuePath), 500, "recovery books B's new row exactly once");
  const afterRecovery = JSON.stringify(cursors.qoderNew.messages);

  const idempotent = await parseQoderNewIncremental({ sessionFiles: [fileA, fileB], cursors, queuePath });
  assert.equal(idempotent.eventsAggregated, 0);
  assert.equal(queuedTotal(queuePath), 500);
  assert.equal(JSON.stringify(cursors.qoderNew.messages), afterRecovery);

  // Real deletion is still conclusive on a complete scan.
  fs.rmSync(fileB);
  const deleted = await parseQoderNewIncremental({ sessionFiles: [fileA], cursors, queuePath });
  assert.ok(deleted.eventsAggregated >= 1);
  assert.equal(queuedTotal(queuePath), 150, "true deletion removes exactly file B's usage");
  assert.equal(cursors.qoderNew.messages["jsonl:sess-w01b|b1"], undefined);
});

test("W01-B: malformed JSON line marks the snapshot incomplete and recovery is idempotent", async (t) => {
  const tmp = tempDir();
  const queueDir = tempDir("tt-w01b-queue-");
  const queuePath = path.join(queueDir, "queue.jsonl");
  t.after(() => cleanup(tmp, queueDir));

  const ts = "2026-08-30T11:00:00.000Z";
  const fileA = path.join(tmp, "proj", "a.jsonl");
  const fileB = path.join(tmp, "proj", "b.jsonl");
  writeJsonl(fileA, [record(ts, "a1", 100, 50)]);
  writeJsonl(fileB, [record(ts, "b1", 200, 50)]);

  const cursors = {};
  await parseQoderNewIncremental({ sessionFiles: [fileA, fileB], cursors, queuePath });
  assert.equal(queuedTotal(queuePath), 400);

  // A torn/corrupt line makes B's parse incomplete: keep the trusted snapshot.
  fs.writeFileSync(
    fileB,
    `${JSON.stringify(record(ts, "b1", 200, 50))}\n{"type":"assistant","message":`,
    "utf8",
  );
  const parsedFailure = await parseQoderNewIncremental({ sessionFiles: [fileA, fileB], cursors, queuePath });
  assert.equal(parsedFailure.unreadableFiles, 1);
  assert.equal(parsedFailure.eventsAggregated, 0);
  assert.equal(queuedTotal(queuePath), 400);
  assert.ok(cursors.qoderNew.messages["jsonl:sess-w01b|b1"]);

  // Recovery with a complete file plus one new record reconciles once.
  writeJsonl(fileB, [record(ts, "b1", 200, 50), record(ts, "b2", 100, 0)]);
  await parseQoderNewIncremental({ sessionFiles: [fileA, fileB], cursors, queuePath });
  assert.equal(queuedTotal(queuePath), 500);
  const stateAfterRecovery = JSON.stringify(cursors.qoderNew.messages);
  await parseQoderNewIncremental({ sessionFiles: [fileA, fileB], cursors, queuePath });
  assert.equal(queuedTotal(queuePath), 500, "second recovery pass is a no-op");
  assert.equal(JSON.stringify(cursors.qoderNew.messages), stateAfterRecovery);
});

test("W01-B: unreadable directory during listing produces a partial scan, not an empty snapshot", async (t) => {
  const tmp = tempDir();
  const queueDir = tempDir("tt-w01b-queue-");
  const queuePath = path.join(queueDir, "queue.jsonl");
  t.after(() => cleanup(tmp, queueDir));

  const ts = "2026-08-30T11:00:00.000Z";
  const goodDir = path.join(tmp, "projA");
  const badDir = path.join(tmp, "projBad");
  const fileA = path.join(goodDir, "a.jsonl");
  const fileB = path.join(badDir, "b.jsonl");
  writeJsonl(fileA, [record(ts, "a1", 100, 50)]);
  writeJsonl(fileB, [record(ts, "b1", 200, 50)]);

  const cursors = {};
  const listed = await listQoderNewSessionFiles(tmp);
  assert.deepEqual(listed, [fileA, fileB].sort((a, b) => a.localeCompare(b)));
  await parseQoderNewIncremental({ sessionFiles: listed, cursors, queuePath });
  assert.equal(queuedTotal(queuePath), 400);

  const originalReaddir = fsp.readdir;
  fsp.readdir = async (target, ...rest) => {
    if (path.resolve(String(target)) === path.resolve(badDir)) {
      const error = new Error("permission denied");
      error.code = "EACCES";
      throw error;
    }
    return originalReaddir.call(fsp, target, ...rest);
  };
  let files;
  const unreadable = [];
  try {
    files = await listQoderNewSessionFiles(tmp, unreadable);
  } finally {
    fsp.readdir = originalReaddir;
  }
  assert.deepEqual(files, [fileA]);
  assert.equal(unreadable.length, 1);
  assert.equal(unreadable[0].path, badDir);
  assert.equal(unreadable[0].code, "EACCES");

  const partial = await parseQoderNewIncremental({
    sessionFiles: files,
    listingUnreadable: unreadable,
    cursors,
    queuePath,
  });
  assert.equal(partial.unreadableFiles, 1);
  assert.equal(partial.eventsAggregated, 0);
  assert.equal(queuedTotal(queuePath), 400, "incomplete listing must not look like B was deleted");
  assert.ok(cursors.qoderNew.messages["jsonl:sess-w01b|b1"]);
});