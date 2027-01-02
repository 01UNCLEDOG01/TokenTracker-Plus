"use strict";

/**
 * P0 2027-01-02 — DSH frame-aligned incremental continuation.
 *
 * Harness appends independent zstd frames that end on JSONL newline
 * boundaries. With a cursor carrying the compressed frame offset, the digest
 * of compressed bytes through that offset, and the session/header context, a
 * re-sync must read/decode/parse only the newly appended frames while yielding
 * byte-identical ledger contributions to a full parse. Any prefix rewrite or
 * non-line-aligned frame must fall back to the conservative full path.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const zlib = require("node:zlib");

const { parseDshIncremental } = require("../src/lib/rollout");
const { readDshSessionIncremental } = require("../src/lib/rollout/core/dsh-core");

const T0 = Date.parse("2026-12-30T12:00:00Z");
const compress = (text) => zlib.zstdCompressSync(Buffer.from(text));

function headerLine(id = "sess-frame") {
  return JSON.stringify({ type: "session", version: 0, id, createdAt: T0, cwd: "/proj" });
}
function requestHeaderLine(seq, model = "deepseek-v4-flash") {
  return JSON.stringify({
    type: "request/header", seq, time: T0,
    data: { header: { config: { provider: "deepseek-official", model } } },
  });
}
function assistantLine(seq, usage, { model, time = T0 } = {}) {
  const source = model
    ? { kind: "model", provider: "deepseek-official", model }
    : undefined;
  return JSON.stringify({
    type: "assistant/message", seq, time,
    data: {
      turn: 1, step: 1,
      message: { role: "assistant", content: [], source, id: `m-${seq}` },
      usage,
    },
  });
}
function writeFrames(filePath, frames) {
  fs.writeFileSync(filePath, Buffer.concat(frames.map((lines) => compress(`${lines.join("\n")}\n`))));
}
function queueTotals(queuePath) {
  // Queue rows are bucket snapshots: a later row for the same (source, model,
  // hour_start) supersedes the earlier one (readQueueData semantics).
  const latest = new Map();
  for (const line of fs.readFileSync(queuePath, "utf8").trim().split("\n").filter(Boolean)) {
    const row = JSON.parse(line);
    latest.set(`${row.source}|${row.model}|${row.hour_start}`, Number(row.total_tokens) || 0);
  }
  return [...latest.values()].reduce((sum, value) => sum + value, 0);
}

test("frame-aligned cursor carries session context and decodes only appended frames", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-frame-"));
  const logPath = path.join(dir, "session.v4.jsonl.zstd");
  const queuePath = path.join(dir, "queue.jsonl");
  const cursors = {};
  try {
    const initialFrames = [
      [headerLine(), requestHeaderLine(0, "deepseek-v4-flash")],
      [assistantLine(1, { inputTokens: 10, outputTokens: 5 })],
    ];
    writeFrames(logPath, initialFrames);
    const first = await parseDshIncremental({ sessionFiles: [logPath], cursors, queuePath });
    const state = cursors.dsh.files[logPath];
    assert.equal(first.eventsAggregated, 1);
    assert.equal(state.dshFrameOffset, fs.statSync(logPath).size, "cursor lands on a frame boundary");
    assert.equal(state.headerModel, "deepseek-v4-flash", "header context is carried");
    assert.equal(state.lastSeq, 1);
    assert.equal(queueTotals(queuePath), 15);

    // Append one frame with an assistant message that relies on the carried
    // header model (no request/header in the new tail).
    const appended = [assistantLine(2, { inputTokens: 20, outputTokens: 7 })];
    const before = fs.statSync(logPath).size;
    fs.appendFileSync(logPath, compress(`${appended.join("\n")}\n`));
    const after = fs.statSync(logPath).size;

    const incremental = await readDshSessionIncremental(logPath, state);
    assert.equal(incremental.incremental, true);
    assert.ok(incremental.text.includes('"seq":2'), "only the tail text is returned");
    assert.equal(incremental.text.includes('"seq":1'), false, "historical frames are not re-decoded");
    assert.ok(incremental.frameOffset > before && incremental.frameOffset === after);

    const second = await parseDshIncremental({ sessionFiles: [logPath], cursors, queuePath });
    assert.equal(second.eventsAggregated, 1, "only the new assistant message is added");
    assert.equal(cursors.dsh.files[logPath].lastSeq, 2);
    assert.equal(cursors.dsh.files[logPath].dshFrameOffset, after);
    assert.equal(queueTotals(queuePath), 42, "15 + 27, no replay of credited history");

    // A third identical sync must see zero new events and zero new queue rows.
    const third = await parseDshIncremental({ sessionFiles: [logPath], cursors, queuePath });
    assert.equal(third.eventsAggregated, 0);
    assert.equal(queueTotals(queuePath), 42);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("prefix rewrite invalidates the frame cursor and does not double count", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-frame-rewrite-"));
  const logPath = path.join(dir, "session.v4.jsonl.zstd");
  const queuePath = path.join(dir, "queue.jsonl");
  const cursors = {};
  try {
    writeFrames(logPath, [
      [headerLine(), requestHeaderLine(0, "deepseek-v4-flash")],
      [assistantLine(1, { inputTokens: 10, outputTokens: 5 })],
    ]);
    await parseDshIncremental({ sessionFiles: [logPath], cursors, queuePath });
    assert.equal(queueTotals(queuePath), 15);

    // Rewrite the first frame's compressed bytes (same logical session/seq,
    // different bytes) and append a new frame: cursor digest must reject it.
    const prefixLines = [headerLine().replace("{", "{ "), requestHeaderLine(0, "deepseek-v4-flash")];
    const rewrittenFirst = zlib.zstdCompressSync(Buffer.from(`${prefixLines.join("\n")}\n`));
    const secondFrame = zlib.zstdCompressSync(Buffer.from(`${assistantLine(1, { inputTokens: 10, outputTokens: 5 })}\n`));
    const appended = zlib.zstdCompressSync(Buffer.from(`${assistantLine(2, { inputTokens: 20, outputTokens: 7 })}\n`));
    fs.writeFileSync(logPath, Buffer.concat([rewrittenFirst, secondFrame, appended]));

    const incremental = await readDshSessionIncremental(logPath, cursors.dsh.files[logPath]);
    assert.equal(incremental, null, "prefix digest mismatch refuses incremental mode");

    await parseDshIncremental({ sessionFiles: [logPath], cursors, queuePath });
    assert.equal(queueTotals(queuePath), 42, "full-path reconciliation replaces, never adds twice");
    assert.equal(cursors.dsh.files[logPath].dshFrameOffset, fs.statSync(logPath).size);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("non-newline-aligned frame falls back to the full reader", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-frame-align-"));
  const logPath = path.join(dir, "session.v4.jsonl.zstd");
  const cursors = {};
  try {
    const text = [headerLine(), requestHeaderLine(0)].join("\n");
    fs.writeFileSync(logPath, Buffer.concat([
      compress(Buffer.from(text.slice(0, 40))),
      compress(Buffer.from(text.slice(40))),
    ]));
    const first = await parseDshIncremental({ sessionFiles: [logPath], cursors, queuePath: path.join(dir, "q.jsonl") });
    assert.equal(first.eventsAggregated, 0);
    // A split mid-line frame boundary would still produce a valid frame digest
    // in the full path, so we must verify readDshSessionIncremental rejects it
    // once the cursor is seeded with a (synthetic) boundary offset.
    cursors.dsh.files[logPath].dshFrameOffset = compress(Buffer.from(text.slice(0, 40))).length;
    // No dshFrameDigest -> refuses; with a real digest of that prefix, the
    // newline-alignment guard still refuses.
    cursors.dsh.files[logPath].dshFrameDigest = require("node:crypto")
      .createHash("sha256").update(fs.readFileSync(logPath).subarray(0, cursors.dsh.files[logPath].dshFrameOffset)).digest("hex");
    assert.equal(await readDshSessionIncremental(logPath, cursors.dsh.files[logPath]), null,
      "mid-line frame boundary is not used for incremental decoding");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
