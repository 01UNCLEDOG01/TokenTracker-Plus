"use strict";

// W27 safeStatSize error semantics: missing/non-regular paths mean an empty
// backlog, while permission/IO failures must not become a successful empty drain.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const { safeStatSize, drainQueueToCloud } = require("../src/lib/sync/queue-upload");
const { UPLOAD_INFLIGHT_FILE } = require("../src/lib/upload-queue");

function err(code, message = code) {
  return Object.assign(new Error(message), { code });
}

async function withMockStat(impl, run) {
  const original = fsp.stat;
  fsp.stat = impl;
  try {
    return await run();
  } finally {
    fsp.stat = original;
  }
}

test("safeStatSize treats missing paths and non-files as an empty backlog", async () => {
  await withMockStat(async (p) => {
    if (p === "missing") throw err("ENOENT");
    if (p === "non-dir") throw err("ENOTDIR");
    return { isFile: () => false, size: 42 };
  }, async () => {
    assert.equal(await safeStatSize("missing"), 0);
    assert.equal(await safeStatSize("non-dir"), 0);
    assert.equal(await safeStatSize("directory"), 0);
  });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-w27-stat-"));
  try {
    const emptyFile = path.join(dir, "empty.jsonl");
    fs.writeFileSync(emptyFile, "");
    assert.equal(await safeStatSize(emptyFile), 0);
    assert.equal(await safeStatSize(path.join(dir, "missing.jsonl")), 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("safeStatSize propagates permission, IO and descriptor-exhaustion faults", async () => {
  for (const code of ["EACCES", "EPERM", "EIO", "EMFILE"]) {
    await withMockStat(async () => { throw err(code); }, async () => {
      await assert.rejects(safeStatSize("queue.jsonl"), (e) => e.code === code);
    });
  }
});

test("drainQueueToCloud propagates a queue stat failure without acking offset or confirming baseline", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-w27-drain-"));
  const queuePath = path.join(dir, "queue.jsonl");
  const statePath = path.join(dir, "queue.state.json");
  const inflightPath = path.join(dir, UPLOAD_INFLIGHT_FILE);
  const row = JSON.stringify({ source: "p", model: "m", hour_start: "2026-01-01T00:00:00Z", total_tokens: 5 }) + "\n";
  try {
    fs.writeFileSync(queuePath, row);
    fs.writeFileSync(statePath, JSON.stringify({ offset: 0, cloudBaselineOffset: 0 }));
    fs.writeFileSync(inflightPath, JSON.stringify({ since: "2026-01-01T00:00:00Z" }));
    const originalStat = fsp.stat;
    await withMockStat(async (p, ...args) => {
      if (p === queuePath) throw err("EACCES");
      return originalStat(p, ...args);
    }, async () => {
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
