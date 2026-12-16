"use strict";

// E3-C W07 deterministic error-semantics tests for readQueueBatch.
// Uses targeted fs.open fakes instead of platform permission bits so the error
// propagation and descriptor-release boundaries are reproducible everywhere.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const { readQueueBatch } = require("../src/lib/sync/queue-upload");

function err(code, message = code) {
  return Object.assign(new Error(message), { code });
}

async function withMockOpen(impl, run) {
  const original = fsp.open;
  fsp.open = impl;
  try {
    return await run();
  } finally {
    fsp.open = original;
  }
}

test("readQueueBatch treats missing and non-regular paths as an empty batch", async () => {
  for (const code of ["ENOENT", "ENOTDIR", "EISDIR"]) {
    await withMockOpen(async () => { throw err(code); }, async () => {
      assert.deepEqual(await readQueueBatch("fake-queue", 7, 10), {
        buckets: [], sessionStates: [], nextOffset: 7,
      });
    });
  }
});

test("readQueueBatch propagates open permission and I/O errors", async () => {
  for (const code of ["EACCES", "EPERM", "EIO", "EMFILE"]) {
    await withMockOpen(async () => { throw err(code); }, async () => {
      await assert.rejects(readQueueBatch("fake-queue", 0, 10), (e) => e.code === code);
    });
  }
});

test("readQueueBatch propagates fstat errors and closes the handle once", async () => {
  let closed = 0;
  const handle = {
    stat: async () => { throw err("EIO", "fstat failed"); },
    close: async () => { closed += 1; },
  };
  await withMockOpen(async () => handle, async () => {
    await assert.rejects(readQueueBatch("fake-queue", 0, 10), (e) => e.code === "EIO" && e.message === "fstat failed");
  });
  assert.equal(closed, 1);
});

test("readQueueBatch preserves the primary error when close also fails", async () => {
  let closed = 0;
  const handle = {
    stat: async () => { throw err("EIO", "fstat failed"); },
    close: async () => { closed += 1; throw err("EIO", "close failed"); },
  };
  await withMockOpen(async () => handle, async () => {
    await assert.rejects(readQueueBatch("fake-queue", 0, 10), (e) => e.message === "fstat failed");
  });
  assert.equal(closed, 1);
});

test("readQueueBatch releases the descriptor when the handle is non-regular or at EOF", async () => {
  for (const st of [
    { isFile: () => false, size: 100 },
    { isFile: () => true, size: 0 },
  ]) {
    let closed = 0;
    await withMockOpen(async () => ({ stat: async () => st, close: async () => { closed += 1; } }), async () => {
      assert.deepEqual(await readQueueBatch("fake-queue", 0, 10), {
        buckets: [], sessionStates: [], nextOffset: 0,
      });
    });
    assert.equal(closed, 1);
  }
});

test("readQueueBatch surfaces a close-only error on the early-return path", async () => {
  const handle = {
    stat: async () => ({ isFile: () => true, size: 100 }),
    close: async () => { throw err("EIO", "close failed"); },
  };
  await withMockOpen(async () => handle, async () => {
    await assert.rejects(readQueueBatch("fake-queue", 100, 10), (e) => e.message === "close failed");
  });
});

test("readQueueBatch propagates read I/O errors and releases the descriptor", async () => {
  let closed = 0;
  const handle = {
    stat: async () => ({ isFile: () => true, size: 20 }),
    read: async () => { throw err("EIO", "read failed"); },
    close: async () => { closed += 1; },
  };
  await withMockOpen(async () => handle, async () => {
    await assert.rejects(readQueueBatch("fake-queue", 0, 10), (e) => e.message === "read failed");
  });
  assert.equal(closed, 1);
});

test("readQueueBatch reports concurrent truncation instead of an empty success", async () => {
  let closed = 0;
  const handle = {
    stat: async () => ({ isFile: () => true, size: 20 }),
    read: async () => ({ bytesRead: 0 }),
    close: async () => { closed += 1; },
  };
  await withMockOpen(async () => handle, async () => {
    await assert.rejects(readQueueBatch("fake-queue", 0, 10), /Queue changed while reading/);
  });
  assert.equal(closed, 1);
});

test("readQueueBatch handles a real empty queue file without advancing the offset", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-e3c-qerr-"));
  const queuePath = path.join(dir, "queue.jsonl");
  try {
    fs.writeFileSync(queuePath, "");
    assert.deepEqual(await readQueueBatch(queuePath, 0, 10), {
      buckets: [], sessionStates: [], nextOffset: 0,
    });
    assert.deepEqual(await readQueueBatch(path.join(dir, "missing.jsonl"), 0, 10), {
      buckets: [], sessionStates: [], nextOffset: 0,
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
