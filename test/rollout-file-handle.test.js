"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { parseKiroCliIncremental } = require("../src/lib/rollout");
const { resolveGitConfigPath } = require("../src/lib/rollout/core/project");

// A path can name a newer file by the time a second lookup runs. Observe the
// real handle and ensure its own metadata, bytes and close stay paired.
function observe(t, target) {
  const open = fs.open;
  const calls = [];
  t.mock.method(fs, "open", async (file, ...args) => {
    const handle = await open(file, ...args);
    if (file !== target) return handle;
    calls.push("open");
    for (const key of ["stat", "readFile", "close"]) {
      const original = handle[key].bind(handle);
      t.mock.method(handle, key, (...params) => {
        calls.push(key);
        return original(...params);
      });
    }
    return handle;
  });
  return calls;
}

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "tt-rollout-read-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}

test("Kiro explicit sessions pair cursor metadata with the read and close on skip and invalid JSON", async (t) => {
  const root = await fixture(t);
  const file = path.join(root, "session.json");
  const original = await fs.readFile(path.join(__dirname, "fixtures/kiro-cli/active-source.json"));
  await fs.writeFile(file, original, { flag: "wx" });
  const calls = observe(t, file);
  const cursors = {};
  const parse = () => parseKiroCliIncremental({
    sessionFiles: [file], cursors, queuePath: path.join(root, "queue.jsonl"),
  });
  assert.equal((await parse()).recordsProcessed, 2);
  assert.deepEqual(calls.splice(0), ["open", "stat", "readFile", "close"]);
  const before = { ...cursors.kiroCli.fileOffsets[file] };
  assert.equal(before.size, original.byteLength);
  assert.equal((await parse()).recordsProcessed, 0);
  assert.deepEqual(calls.splice(0), ["open", "stat", "close"]);
  await fs.writeFile(file, "{");
  const newer = new Date(before.mtimeMs + 10000);
  await fs.utimes(file, newer, newer);
  assert.equal((await parse()).recordsProcessed, 0);
  assert.deepEqual(cursors.kiroCli.fileOffsets[file], before);
  assert.deepEqual(calls, ["open", "stat", "readFile", "close"]);
});

test("worktree marker type and relative gitdir come from one handle, including malformed markers", async (t) => {
  const root = await fixture(t);
  const marker = path.join(root, ".git");
  const gitDir = path.join(root, "meta");
  await fs.mkdir(gitDir);
  await fs.writeFile(path.join(gitDir, "config"), "");
  await fs.writeFile(marker, "gitdir: meta\n");
  const calls = observe(t, marker);
  assert.equal(await resolveGitConfigPath(root), path.join(gitDir, "config"));
  assert.deepEqual(calls.splice(0), ["open", "stat", "readFile", "close"]);
  await fs.writeFile(marker, "invalid\n");
  assert.equal(await resolveGitConfigPath(root), null);
  assert.deepEqual(calls, ["open", "stat", "readFile", "close"]);
});

test("read or close failures stay local to the affected session and worktree", async (t) => {
  const root = await fixture(t);
  const marker = path.join(root, ".git");
  const file = path.join(root, "bad.json");
  await fs.mkdir(path.join(root, "meta"));
  await fs.writeFile(path.join(root, "meta", "config"), "");
  const good = path.join(__dirname, "fixtures/kiro-cli/active-source.json");
  const open = fs.open;
  let failed = "readFile";
  let closes = 0;
  t.mock.method(fs, "open", async (target, ...args) => {
    if (target !== file && target !== marker) return open(target, ...args);
    return {
      async stat() { return { isFile: () => true, mtimeMs: 1, size: 2 }; },
      async readFile() {
        if (failed === "readFile") throw new Error("fixture read error");
        return target === file ? "{}" : "gitdir: meta";
      },
      async close() {
        closes++;
        if (failed === "close") throw new Error("fixture close error");
      },
    };
  });
  for (failed of ["readFile", "close"]) {
    const cursors = {};
    const result = await parseKiroCliIncremental({
      sessionFiles: [file, good], cursors, queuePath: path.join(root, "queue.jsonl"),
    });
    assert.equal(result.recordsProcessed, 2);
    assert.equal(cursors.kiroCli.fileOffsets[file], undefined);
    assert.equal(await resolveGitConfigPath(root), null);
  }
  assert.equal(closes, 4);
});
