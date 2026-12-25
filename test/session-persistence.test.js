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