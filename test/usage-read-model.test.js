"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");

const {
  buildReadModel,
  loadReadModel,
  verifyReadModel,
  foldRows,
  rowKey,
} = require("../src/lib/usage-read-model");

async function withTempDir(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-read-model-"));
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

const QUEUE = [
  '{"source":"a","model":"m1","hour_start":"h1","total_tokens":1}',
  '{"source":"a","model":"m1","hour_start":"h1","total_tokens":2}',
  '{"kind":"account_session_state","source":"acct","model":"mx","hour_start":"hx","total_tokens":99}',
  "not-json",
  '{"source":"b","model":"m2","hour_start":"h2","total_tokens":3}',
].join("\n");

test("foldRows applies last-row-wins and skips account bookkeeping kinds", () => {
  const rows = QUEUE.split("\n").filter((line) => line !== "not-json").map((line) => JSON.parse(line));
  const folded = foldRows(rows);
  assert.equal(folded.size, 2);
  assert.equal(folded.get(rowKey({ source: "a", model: "m1", hour_start: "h1" })).total_tokens, 2);
  assert.equal(folded.has(rowKey({ source: "a", model: "m1", hour_start: "h1" })), true);
  assert.equal(folded.has(rowKey({ kind: "account_session_state", source: "acct", model: "mx", hour_start: "hx" })), false);
});

test("build + load a compact shadow model with counts and checksum", async () => {
  await withTempDir(async (dir) => {
    const queue = path.join(dir, "queue.jsonl");
    const model = path.join(dir, "read-model", "shadow-v1.json");
    await fs.writeFile(queue, QUEUE, "utf8");

    const built = await buildReadModel({ queuePath: queue, modelPath: model });
    assert.equal(built.rows, 2);
    assert.equal(built.counts.lines, 5);
    assert.equal(built.counts.parsed, 4);
    assert.equal(built.counts.malformed, 1);
    assert.equal(built.counts.skippedKinds, 1);
    assert.ok(built.bytes > 0);
    assert.equal(built.checksum.length, 64);

    const loaded = await loadReadModel(model);
    assert.equal(loaded.rows.size, 2);
    assert.equal(loaded.rows.get("a|m1|h1").total_tokens, 2);
    assert.equal(loaded.rows.get("b|m2|h2").total_tokens, 3);
  });
});

test("verify reports zero diffs for an unchanged queue and detects changed keys", async () => {
  await withTempDir(async (dir) => {
    const queue = path.join(dir, "queue.jsonl");
    const model = path.join(dir, "shadow-v1.json");
    await fs.writeFile(queue, QUEUE, "utf8");
    await buildReadModel({ queuePath: queue, modelPath: model });

    const clean = await verifyReadModel({ queuePath: queue, modelPath: model });
    assert.equal(clean.ok, true);
    assert.deepEqual(clean.missing, []);
    assert.deepEqual(clean.extra, []);
    assert.deepEqual(clean.changed, []);

    await fs.appendFile(queue, '\n{"source":"a","model":"m1","hour_start":"h1","total_tokens":7}\n', "utf8");
    const changed = await verifyReadModel({ queuePath: queue, modelPath: model });
    assert.equal(changed.ok, false);
    assert.deepEqual(changed.changed, ["a|m1|h1"]);
  });
});

test("load rejects a corrupted checksum", async () => {
  await withTempDir(async (dir) => {
    const queue = path.join(dir, "queue.jsonl");
    const model = path.join(dir, "shadow-v1.json");
    await fs.writeFile(queue, QUEUE, "utf8");
    await buildReadModel({ queuePath: queue, modelPath: model });

    const payload = JSON.parse(await fs.readFile(model, "utf8"));
    payload.rows[0].row.total_tokens = 999;
    await fs.writeFile(model, `${JSON.stringify(payload)}\n`, "utf8");

    await assert.rejects(
      loadReadModel(model),
      (error) => error?.code === "READ_MODEL_CHECKSUM",
    );
  });
});
