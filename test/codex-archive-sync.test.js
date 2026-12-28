"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const { listRolloutFilesDeep, parseRolloutIncremental } = require("../src/lib/rollout");
const { cmdSync } = require("../src/commands/sync");

const tmpDirs = [];
test.afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop(), { recursive: true, force: true });
  }
});

function mkTmp(prefix = "tt-codex-arch-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function makeRolloutLines(sessionId, entries) {
  const header = {
    type: "session_meta",
    timestamp: entries[0].timestamp,
    payload: { id: sessionId, cwd: "/tmp/proj", originator: "codex-cli", cli_version: "0.20.0" },
  };
  const body = entries.map((e) => ({
    type: "event_msg",
    timestamp: e.timestamp,
    payload: {
      type: "token_count",
      info: {
        last_token_usage: { input_tokens: e.input, cached_input_tokens: 0, output_tokens: e.output, reasoning_output_tokens: 0, total_tokens: e.input + e.output },
        total_token_usage: { input_tokens: e.cumIn, cached_input_tokens: 0, output_tokens: e.cumOut, reasoning_output_tokens: 0, total_tokens: e.cumIn + e.cumOut },
      },
    },
  }));
  return [header, ...body].map((r) => JSON.stringify(r)).join("\n") + "\n";
}

function readQueueTotal(queuePath) {
  if (!fs.existsSync(queuePath)) return 0;
  const latest = new Map();
  for (const line of fs.readFileSync(queuePath, "utf8").trim().split("\n").filter(Boolean)) {
    const r = JSON.parse(line);
    latest.set(`${r.source}|${r.model}|${r.hour_start}`, r);
  }
  let total = 0;
  for (const r of latest.values()) total += Number(r.total_tokens || 0);
  return total;
}

test("listRolloutFilesDeep caches per directory, always recurses into subdirs, and prunes deleted dirs", async () => {
  const root = mkTmp();
  const archiveDir = path.join(root, "archived_sessions");
  const nestedDir = path.join(archiveDir, "2026", "12", "27");
  fs.mkdirSync(nestedDir, { recursive: true });
  const flatFile = path.join(archiveDir, "rollout-flat.jsonl");
  const nestedFile = path.join(nestedDir, "rollout-nested.jsonl");
  fs.writeFileSync(flatFile, "");
  fs.writeFileSync(nestedFile, "");

  // Backward-compatible 1-arg call
  assert.deepEqual(await listRolloutFilesDeep(archiveDir), [nestedFile, flatFile].sort());

  const cache = {};
  const stats1 = {};
  const r1 = await listRolloutFilesDeep(archiveDir, { dirInventoryCache: cache, stats: stats1 });
  assert.deepEqual(r1, [nestedFile, flatFile].sort());
  assert.ok(stats1.dirInventoryCacheMisses >= 4);
  assert.equal(stats1.dirInventoryCacheHits || 0, 0);

  // Steady-state second pass hits every directory without readdir
  const stats2 = {};
  const r2 = await listRolloutFilesDeep(archiveDir, { dirInventoryCache: cache, stats: stats2 });
  assert.deepEqual(r2, r1);
  assert.ok(stats2.dirInventoryCacheHits >= 4);
  assert.equal(stats2.dirInventoryCacheMisses || 0, 0);

  // Add a file inside nested subdir while preserving root archiveDir mtime!
  const rootStatBefore = fs.statSync(archiveDir);
  const nestedFile2 = path.join(nestedDir, "rollout-nested-2.jsonl");
  fs.writeFileSync(nestedFile2, "");
  fs.utimesSync(archiveDir, rootStatBefore.atime, rootStatBefore.mtime);

  const stats3 = {};
  const r3 = await listRolloutFilesDeep(archiveDir, { dirInventoryCache: cache, stats: stats3 });
  assert.equal(r3.length, 3);
  assert.ok(r3.includes(nestedFile2));
  assert.ok(stats3.dirInventoryCacheHits >= 1);
  assert.ok(stats3.dirInventoryCacheMisses >= 1);

  // Deleting nested directory prunes stale entry
  fs.rmSync(nestedDir, { recursive: true, force: true });
  const r4 = await listRolloutFilesDeep(archiveDir, { dirInventoryCache: cache });
  assert.deepEqual(r4, [flatFile]);
  assert.equal(Object.hasOwn(cache.dirs, nestedDir), false);
});

test("session moved from sessions/ to archived_sessions/ after append bills only the unseen delta", async () => {
  const root = mkTmp();
  const sessionId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  const dayDir = path.join(root, "sessions", "2026", "12", "27");
  const archiveDir = path.join(root, "archived_sessions");
  fs.mkdirSync(dayDir, { recursive: true });
  fs.mkdirSync(archiveDir, { recursive: true });

  const fileName = `rollout-2026-12-27T01-00-00-${sessionId}.jsonl`;
  const livePath = path.join(dayDir, fileName);
  const archivedPath = path.join(archiveDir, fileName);
  const queuePath = path.join(root, "queue.jsonl");

  const t1 = "2026-12-27T01:05:00.000Z";
  const t2 = "2026-12-27T01:10:00.000Z";
  fs.writeFileSync(livePath, makeRolloutLines(sessionId, [{ timestamp: t1, input: 100, output: 20, cumIn: 100, cumOut: 20 }]));

  const cursors = { version: 1, files: {} };
  await parseRolloutIncremental({ rolloutFiles: [livePath], cursors, queuePath });
  assert.equal(readQueueTotal(queuePath), 120);

  // Append a second turn, then move the session to archived_sessions/
  fs.writeFileSync(
    livePath,
    makeRolloutLines(sessionId, [
      { timestamp: t1, input: 100, output: 20, cumIn: 100, cumOut: 20 },
      { timestamp: t2, input: 200, output: 50, cumIn: 300, cumOut: 70 },
    ]),
  );
  fs.renameSync(livePath, archivedPath);

  // Simulate background sync where the old day shard cursor was NOT loaded into cursors.files
  // (only the persisted event dedup set knows t1 was already counted).
  delete cursors.files[livePath];
  const dirCache = {};
  const archivedFiles = await listRolloutFilesDeep(archiveDir, { dirInventoryCache: dirCache });
  assert.deepEqual(archivedFiles, [archivedPath]);
  await parseRolloutIncremental({ rolloutFiles: archivedFiles, cursors, queuePath });
  assert.equal(readQueueTotal(queuePath), 370);

  // Append in-place to the already-archived file while preserving archiveDir root mtime
  const rootStatBefore = fs.statSync(archiveDir);
  const t3 = "2026-12-27T01:15:00.000Z";
  fs.writeFileSync(
    archivedPath,
    makeRolloutLines(sessionId, [
      { timestamp: t1, input: 100, output: 20, cumIn: 100, cumOut: 20 },
      { timestamp: t2, input: 200, output: 50, cumIn: 300, cumOut: 70 },
      { timestamp: t3, input: 50, output: 10, cumIn: 350, cumOut: 80 },
    ]),
  );
  fs.utimesSync(archiveDir, rootStatBefore.atime, rootStatBefore.mtime);

  const archivedFiles2 = await listRolloutFilesDeep(archiveDir, { dirInventoryCache: dirCache });
  await parseRolloutIncremental({ rolloutFiles: archivedFiles2, cursors, queuePath });
  assert.equal(readQueueTotal(queuePath), 430);
});

test("listRolloutFilesDeep preserves cached descendants on transient readdir error", async () => {
  const root = mkTmp();
  const archiveDir = path.join(root, "archived_sessions");
  const nestedDir = path.join(archiveDir, "2026", "12");
  const leafDir = path.join(nestedDir, "27");
  fs.mkdirSync(leafDir, { recursive: true });
  const leafFile = path.join(leafDir, "rollout-leaf.jsonl");
  fs.writeFileSync(leafFile, "");

  const cache = {};
  const initial = await listRolloutFilesDeep(archiveDir, { dirInventoryCache: cache });
  assert.deepEqual(initial, [leafFile]);
  assert.ok(Object.hasOwn(cache.dirs, leafDir));

  // Force a cache miss on nestedDir and make readdir fail while stat still succeeds.
  cache.dirs[nestedDir].statKey = "stale-stat-key";
  const fsp = require("node:fs/promises");
  const origReaddir = fsp.readdir;
  fsp.readdir = async (target, ...args) => {
    if (String(target) === nestedDir) {
      const err = new Error("EACCES: transient unreadable dir");
      err.code = "EACCES";
      throw err;
    }
    return origReaddir.call(fsp, target, ...args);
  };
  try {
    await listRolloutFilesDeep(archiveDir, { dirInventoryCache: cache });
  } finally {
    fsp.readdir = origReaddir;
  }
  assert.ok(Object.hasOwn(cache.dirs, nestedDir), "unreadable dir cache entry must remain");
  assert.ok(Object.hasOwn(cache.dirs, leafDir), "descendants of unreadable dir must not be pruned");
});

test("v2 background no-op sync commits dirty codexArchiveInventoryCache then skips unchanged sync", async () => {
  const home = mkTmp("tt-codex-v2-arch-cache-");
  const prevHome = process.env.HOME;
  const prevUserProfile = process.env.USERPROFILE;
  const prevCodexHome = process.env.CODEX_HOME;
  const codexHome = path.join(home, ".codex");
  const nestedArchive = path.join(codexHome, "archived_sessions", "2026", "12", "27");
  fs.mkdirSync(path.join(codexHome, "sessions"), { recursive: true });
  fs.mkdirSync(nestedArchive, { recursive: true });
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.CODEX_HOME = codexHome;

  try {
    // Source selection is only honored for notify/retry syncs. Keep other
    // installed providers from contributing records to this no-op assertion.
    const firstDiag = {};
    await cmdSync(
      ["--auto", "--background", "--from-notify", "--source=codex"],
      { diagnostics: firstDiag, cursorStoreOptions: { forceV2: true } },
    );
    assert.equal(firstDiag.cursor_commits, 1, "dirty archive inventory cache must commit even when no files were parsed");
    const coreAfterFirst = JSON.parse(fs.readFileSync(firstDiag.cursor_path, "utf8"));
    assert.ok(
      Object.hasOwn(coreAfterFirst.codexArchiveInventoryCache?.dirs || {}, nestedArchive),
      "persisted v2 cursor must contain newly indexed archive subdir",
    );

    const secondDiag = {};
    await cmdSync(
      ["--auto", "--background", "--from-notify", "--source=codex"],
      { diagnostics: secondDiag, cursorStoreOptions: { forceV2: true } },
    );
    assert.equal(secondDiag.cursor_commits, 0, "unchanged archive inventory cache must skip commit on next v2 no-op sync");
  } finally {
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
    if (prevUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevUserProfile;
    if (prevCodexHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = prevCodexHome;
  }
});
