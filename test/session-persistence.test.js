"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");

const { writeAtomic, publish, digest, fileDigest } = require("../src/lib/session-persistence");

test("session-persistence: writeAtomic publishes verified content and cleans temp files on failure", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tt-sp-unit-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "state.json");
  const h1 = await writeAtomic(file, "alpha");
  assert.equal(h1, digest("alpha"));
  assert.equal(await fs.readFile(file, "utf8"), "alpha");

  // CAS mismatch must reject without touching target and without leaving .tmp files
  await assert.rejects(writeAtomic(file, "beta", "wrong-observed-hash"), /Concurrent snapshot change/);
  assert.equal(await fs.readFile(file, "utf8"), "alpha");
  const entries = await fs.readdir(dir);
  assert.deepEqual(entries, ["state.json"], "no orphan .tmp files after failed CAS");
});

test("session-persistence: concurrent CAS writers allow exactly one winner and clean losers", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tt-sp-race-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "cache.json");
  const baseHash = await writeAtomic(file, "v0");
  const results = await Promise.allSettled(
    Array.from({ length: 8 }, (_, i) => writeAtomic(file, `v${i + 1}`, baseHash))
  );
  const wins = results.filter((r) => r.status === "fulfilled");
  const losses = results.filter((r) => r.status === "rejected");
  assert.equal(wins.length, 1);
  assert.equal(losses.length, 7);
  assert.equal(await fileDigest(file), wins[0].value);
  const leftovers = (await fs.readdir(dir)).filter((n) => n.endsWith(".tmp"));
  assert.deepEqual(leftovers, []);
});

test("session-persistence: publish rotates only verified prior bytes into .previous", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tt-sp-pub-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "archive.json");
  const h1 = await publish(file, "gen1", null);
  assert.equal(h1, digest("gen1"));
  assert.equal(await fs.readFile(file + ".previous", "utf8"), "gen1");

  const h2 = await publish(file, "gen2", h1);
  assert.equal(h2, digest("gen2"));
  assert.equal(await fs.readFile(file, "utf8"), "gen2");
  assert.equal(await fs.readFile(file + ".previous", "utf8"), "gen1");

  // If primary on disk was corrupted (does not match priorHash), never rotate damaged bytes over good backup
  await fs.writeFile(file, "corrupted");
  const h3 = await publish(file, "gen3", h1);
  assert.equal(h3, digest("gen3"));
  assert.equal(await fs.readFile(file, "utf8"), "gen3");
  assert.equal(await fs.readFile(file + ".previous", "utf8"), "gen1");
});

test("session-persistence: rename failure leaves original intact and cleans temp files", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tt-sp-rename-fail-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "state.json");
  await writeAtomic(file, "stable-v1");
  const originalRename = fs.rename;
  t.after(() => { fs.rename = originalRename; });
  fs.rename = async () => {
    const err = new Error("simulated power loss during rename");
    err.code = "EIO";
    throw err;
  };
  await assert.rejects(writeAtomic(file, "candidate-v2"), /simulated power loss during rename/);
  fs.rename = originalRename;
  assert.equal(await fs.readFile(file, "utf8"), "stable-v1");
  assert.deepEqual(await fs.readdir(dir), ["state.json"]);
});

test("session-persistence: verification readback mismatch aborts commit and cleans temp files", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tt-sp-verify-fail-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "state.json");
  await writeAtomic(file, "stable-v1");
  const originalReadFile = fs.readFile;
  t.after(() => { fs.readFile = originalReadFile; });
  fs.readFile = async function (target, ...rest) {
    if (String(target).endsWith(".tmp")) return Buffer.from("corrupted-temp-bytes");
    return originalReadFile.call(this, target, ...rest);
  };
  await assert.rejects(writeAtomic(file, "candidate-v2"), /Session write verification failed/);
  fs.readFile = originalReadFile;
  assert.equal(await fs.readFile(file, "utf8"), "stable-v1");
  assert.deepEqual(await fs.readdir(dir), ["state.json"]);
});

test("session-persistence: a transient rename lock (EPERM/EBUSY) is retried instead of failing the commit", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tt-sp-rename-busy-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "state.json");
  const baseHash = await writeAtomic(file, "stable-v1");

  const originalRename = fs.rename;
  let attempts = 0;
  t.after(() => { fs.rename = originalRename; });
  fs.rename = async function busyRename(...args) {
    attempts += 1;
    if (attempts <= 2) {
      const err = new Error("EPERM: operation not permitted, rename");
      err.code = "EPERM";
      throw err;
    }
    return originalRename.apply(this, args);
  };

  const hash = await writeAtomic(file, "candidate-v2", baseHash);
  assert.equal(hash, digest("candidate-v2"));
  assert.equal(attempts, 3, "two lock failures then the real rename");
  assert.equal(await fs.readFile(file, "utf8"), "candidate-v2");
  assert.deepEqual(await fs.readdir(dir), ["state.json"], "no orphan .tmp after a retried commit");
});

test("session-persistence: a persistent rename lock still fails cleanly and keeps the original", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tt-sp-rename-busy-always-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "state.json");
  await writeAtomic(file, "stable-v1");

  const originalRename = fs.rename;
  let attempts = 0;
  t.after(() => { fs.rename = originalRename; });
  fs.rename = async () => {
    attempts += 1;
    const err = new Error("EBUSY: resource busy or locked");
    err.code = "EBUSY";
    throw err;
  };

  await assert.rejects(writeAtomic(file, "candidate-v2"), /resource busy or locked/);
  assert.equal(attempts, 4, "one attempt plus three bounded retries");
  assert.equal(await fs.readFile(file, "utf8"), "stable-v1");
  assert.deepEqual(await fs.readdir(dir), ["state.json"]);
});

test("session-persistence: seeded property sequence preserves invariants across corruption and CAS races", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tt-sp-prop-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "snapshot.bin");
  const prevFile = file + ".previous";

  let seed = 0x51a7c3d1;
  const nextRand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed;
  };

  const validHistory = new Set();
  const initial = "gen-0";
  let lastCommitted = initial;
  let lastHash = await publish(file, initial, null);
  validHistory.add(initial);

  for (let step = 1; step <= 40; step += 1) {
    const op = nextRand() % 4;
    if (op === 0) {
      const payload = `gen-${step}-${nextRand().toString(16)}`;
      const hash = await publish(file, payload, lastHash, lastHash);
      assert.equal(hash, digest(payload));
      validHistory.add(payload);
      lastCommitted = payload;
      lastHash = hash;
    } else if (op === 1) {
      // Concurrent CAS race: exactly one winner, losers cleaned up
      const contestants = 4;
      const payloads = Array.from({ length: contestants }, (_, i) => `race-${step}-${i}-${nextRand().toString(16)}`);
      const results = await Promise.allSettled(
        payloads.map((p) => publish(file, p, lastHash, lastHash))
      );
      const wins = results.map((r, i) => ({ r, p: payloads[i] })).filter((x) => x.r.status === "fulfilled");
      const losses = results.filter((r) => r.status === "rejected");
      assert.equal(wins.length, 1, `step ${step}: expected exactly 1 CAS winner`);
      assert.equal(losses.length, contestants - 1, `step ${step}: expected ${contestants - 1} CAS losers`);
      validHistory.add(wins[0].p);
      lastCommitted = wins[0].p;
      lastHash = wins[0].r.value;
      assert.equal(await fileDigest(file), lastHash);
    } else if (op === 2) {
      // Inject primary corruption, then publish without corrupting .previous
      const mode = nextRand() % 3;
      const raw = mode === 0
        ? Buffer.alloc(0)
        : mode === 1
          ? Buffer.alloc(64, 0)
          : Buffer.from(`CORRUPT-${step}`);
      await fs.writeFile(file, raw);
      const payload = `healed-${step}-${nextRand().toString(16)}`;
      // PriorHash does not match corrupted primary, so .previous must keep a valid historical generation
      const hash = await publish(file, payload, lastHash);
      validHistory.add(payload);
      lastCommitted = payload;
      lastHash = hash;
    } else {
      // Stale CAS rejection must not alter the last committed primary
      const badObserved = digest(`stale-${step}`);
      await assert.rejects(publish(file, `stale-write-${step}`, lastHash, badObserved), /Concurrent snapshot change/);
      assert.equal(await fs.readFile(file, "utf8"), lastCommitted);
    }

    // Invariant 1: zero orphan .tmp files
    const entries = await fs.readdir(dir);
    assert.deepEqual(entries.filter((n) => n.endsWith(".tmp")), [], `step ${step}: orphan .tmp found`);

    // Invariant 2: .previous always holds a valid committed payload (never injected corruption)
    const prev = await fs.readFile(prevFile, "utf8");
    assert.ok(validHistory.has(prev), `step ${step}: .previous contained uncommitted/corrupt bytes`);
  }
});
