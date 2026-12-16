"use strict";

// E3-C W07 deterministic error-semantics tests for readQueueBatch.
// Uses targeted fs.open fakes instead of platform permission bits so the error
// propagation and descriptor-release boundaries are reproducible everywhere.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const fsConstants = fs.constants;
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const { readQueueBatch, drainQueueToCloud } = require("../src/lib/sync/queue-upload");
const { UPLOAD_INFLIGHT_FILE } = require("../src/lib/upload-queue");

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

test("readQueueBatch opens with the platform non-blocking read flags", async () => {
  let flags;
  await withMockOpen(async (_p, f) => { flags = f; throw err("ENOENT"); }, async () => {
    await readQueueBatch("fake-queue", 0, 10);
  });
  assert.equal(flags, fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK || 0));
});

test("readQueueBatch maps a failed non-regular open to empty but keeps regular-file errors", async () => {
  const originalStat = fsp.stat;
  try {
    fsp.stat = async () => ({ isFile: () => false });
    await withMockOpen(async () => { throw err("EACCES"); }, async () => {
      assert.deepEqual(await readQueueBatch("fake-fifo", 3, 10), {
        buckets: [], sessionStates: [], nextOffset: 3,
      });
    });
    fsp.stat = async () => ({ isFile: () => true });
    await withMockOpen(async () => { throw err("EACCES"); }, async () => {
      await assert.rejects(readQueueBatch("fake-file", 0, 10), (e) => e.code === "EACCES");
    });
  } finally {
    fsp.stat = originalStat;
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

test("readQueueBatch preserves a read error when close also fails", async () => {
  let closed = 0;
  const handle = {
    stat: async () => ({ isFile: () => true, size: 20 }),
    read: async () => { throw err("EIO", "read failed"); },
    close: async () => { closed += 1; throw err("EIO", "close failed"); },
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

test("drainQueueToCloud propagates a queue read failure without acking offset or confirming baseline", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-e3c-drain-err-"));
  const queuePath = path.join(dir, "queue.jsonl");
  const statePath = path.join(dir, "queue.state.json");
  const inflightPath = path.dirname(statePath) + path.sep + UPLOAD_INFLIGHT_FILE;
  try {
    const row = JSON.stringify({ source: "p", model: "m", hour_start: "2026-01-01T00:00:00Z", total_tokens: 5 }) + "\n";
    fs.writeFileSync(queuePath, row);
    fs.writeFileSync(statePath, JSON.stringify({ offset: 0, cloudBaselineOffset: 0 }));
    fs.writeFileSync(inflightPath, JSON.stringify({ since: "2026-01-01T00:00:00Z" }));
    await withMockOpen(async () => { throw err("EACCES"); }, async () => {
      await assert.rejects(drainQueueToCloud({
        baseUrl: "https://fixture.invalid", anonKey: "anon", deviceToken: "tok",
        queuePath, queueStatePath: statePath, maxBatches: 1, batchSize: 1, maxDurationMs: 5000,
      }), (e) => e.code === "EACCES");
    });
    const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
    assert.equal(state.offset, 0);
    assert.equal(state.cloudBaselineOffset, undefined);
    assert.equal(fs.existsSync(inflightPath), false);
    assert.equal(fs.readFileSync(queuePath, "utf8"), row);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
