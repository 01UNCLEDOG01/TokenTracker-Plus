"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");

const {
  streamQueueRewrite,
  streamQueueScan,
  streamQueueSome,
  streamQueueReadLines,
} = require("../src/lib/queue-stream-rewrite");

async function withTempDir(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-stream-rewrite-"));
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

async function tempFiles(dir) {
  return (await fs.readdir(dir)).filter((name) => name.includes(".tmp."));
}

test("identity rewrite preserves lines and leaves no temp file", async () => {
  await withTempDir(async (dir) => {
    const queue = path.join(dir, "queue.jsonl");
    const input = '{"a":1}\n{"b":2}\n';
    await fs.writeFile(queue, input, "utf8");

    const result = await streamQueueRewrite(queue, (line) => line);

    assert.equal(result.committed, true);
    assert.equal(result.missing, false);
    assert.equal(result.kept, 2);
    assert.equal(result.skipped, 0);
    assert.equal(await fs.readFile(queue, "utf8"), input);
    assert.deepEqual(await tempFiles(dir), []);
  });
});

test("a missing queue is a no-op when missingOk is set", async () => {
  await withTempDir(async (dir) => {
    const queue = path.join(dir, "queue.jsonl");
    const result = await streamQueueRewrite(queue, (line) => line, { missingOk: true });
    assert.equal(result.missing, true);
    assert.equal(result.committed, false);
    assert.deepEqual(await fs.readdir(dir), []);
  });
});

test("a missing queue still throws ENOENT by default", async () => {
  await withTempDir(async (dir) => {
    await assert.rejects(
      streamQueueRewrite(path.join(dir, "queue.jsonl"), (line) => line),
      (error) => error?.code === "ENOENT",
    );
  });
});

test("a transform failure leaves the original queue untouched and cleans the temp file", async () => {
  await withTempDir(async (dir) => {
    const queue = path.join(dir, "queue.jsonl");
    const input = '{"a":1}\n{"b":2}\n';
    await fs.writeFile(queue, input, "utf8");

    await assert.rejects(
      streamQueueRewrite(queue, (line) => {
        if (line.includes('"b"')) throw new Error("boom");
        return line;
      }),
      /boom/,
    );

    assert.equal(await fs.readFile(queue, "utf8"), input);
    assert.deepEqual(await tempFiles(dir), []);
  });
});

test("refuses to publish when the queue changes during the rewrite", async () => {
  await withTempDir(async (dir) => {
    const queue = path.join(dir, "queue.jsonl");
    await fs.writeFile(queue, '{"a":1}\n', "utf8");

    await assert.rejects(
      streamQueueRewrite(queue, async (line) => {
        await fs.appendFile(queue, '{"b":2}\n', "utf8");
        return line;
      }),
      (error) => error?.code === "QUEUE_CHANGED",
    );

    assert.match(await fs.readFile(queue, "utf8"), /"b":2/);
    assert.deepEqual(await tempFiles(dir), []);
  });
});

test("commitWhen false leaves the original queue untouched", async () => {
  await withTempDir(async (dir) => {
    const queue = path.join(dir, "queue.jsonl");
    const input = '{"a":1}\n';
    await fs.writeFile(queue, input, "utf8");

    const result = await streamQueueRewrite(queue, (line) => line, {
      commitWhen: () => false,
    });

    assert.equal(result.committed, false);
    assert.equal(await fs.readFile(queue, "utf8"), input);
    assert.deepEqual(await tempFiles(dir), []);
  });
});

test("appendLines are written before the atomic rename", async () => {
  await withTempDir(async (dir) => {
    const queue = path.join(dir, "queue.jsonl");
    await fs.writeFile(queue, '{"a":1}\n', "utf8");

    const result = await streamQueueRewrite(queue, (line) => line, {
      appendLines: ['{"extra":true}'],
    });

    assert.equal(result.committed, true);
    assert.equal(await fs.readFile(queue, "utf8"), '{"a":1}\n{"extra":true}\n');
    assert.deepEqual(await tempFiles(dir), []);
  });
});

test("scan skips malformed lines and can stop early", async () => {
  await withTempDir(async (dir) => {
    const queue = path.join(dir, "queue.jsonl");
    await fs.writeFile(queue, 'not-json\n{"a":1}\n{"a":2}\n', "utf8");

    const seen = [];
    const result = await streamQueueScan(queue, (row) => {
      seen.push(row.a);
      return false;
    });

    assert.deepEqual(seen, [1]);
    assert.equal(result.lines, 2);
    assert.equal(result.rows, 1);
    assert.equal(result.malformed, 1);
    assert.equal(await streamQueueSome(queue, (row) => row.a === 1), true);
    assert.equal(await streamQueueSome(queue, (row) => row.a === 9), false);
    assert.deepEqual(await streamQueueReadLines(queue), ['not-json', '{"a":1}', '{"a":2}']);
  });
});
