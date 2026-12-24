"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const { buildSessionAnalytics } = require("../src/lib/session-analytics");

function rolloutContent({ id, cwd, input, output, ts }) {
  return `${[
    {
      timestamp: ts,
      type: "session_meta",
      payload: { id, cwd },
    },
    {
      timestamp: ts,
      type: "turn_context",
      payload: { model: "gpt-5.6-sol" },
    },
    {
      timestamp: ts,
      type: "event_msg",
      payload: {
        type: "token_count",
        info: {
          last_token_usage: {
            input_tokens: input,
            output_tokens: output,
            total_tokens: input + output,
          },
        },
      },
    },
  ].map(JSON.stringify).join("\n")}\n`;
}

async function writeTitleIndex(codexDir, entries) {
  const indexPath = path.join(codexDir, "session_index.jsonl");
  const body = entries.map((e) => JSON.stringify(e)).join("\n") + (entries.length ? "\n" : "");
  await fsp.writeFile(indexPath, body, "utf8");
  return indexPath;
}

function spyRolloutReads(t, rolloutPaths) {
  const targetSet = new Set(rolloutPaths.map((p) => path.resolve(p)));
  const counts = new Map(rolloutPaths.map((p) => [path.resolve(p), 0]));
  const bump = (p) => {
    const resolved = path.resolve(String(p));
    if (targetSet.has(resolved)) counts.set(resolved, (counts.get(resolved) || 0) + 1);
  };

  const origCreateReadStream = fs.createReadStream;
  const origReadFileSync = fs.readFileSync;
  const origFspReadFile = fsp.readFile;

  t.mock.method(fs, "createReadStream", function (target, ...args) {
    bump(target);
    return origCreateReadStream.call(this, target, ...args);
  });
  t.mock.method(fs, "readFileSync", function (target, ...args) {
    bump(target);
    return origReadFileSync.call(this, target, ...args);
  });
  t.mock.method(fsp, "readFile", function (target, ...args) {
    bump(target);
    return origFspReadFile.call(this, target, ...args);
  });

  return {
    reset() {
      for (const key of counts.keys()) counts.set(key, 0);
    },
    get(filePath) {
      return counts.get(path.resolve(filePath)) || 0;
    },
  };
}

function byId(rows) {
  return new Map(rows.map((r) => [r.session_id, r]));
}

async function bumpMtime(filePath) {
  const stat = await fsp.stat(filePath);
  const next = new Date(stat.mtimeMs + 2000);
  await fsp.utimes(filePath, next, next);
}

test("Codex session_index.jsonl title updates overlay cached rows without re-reading rollouts", async (t) => {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), "tt-codex-title-decouple-"));
  t.after(() => fsp.rm(home, { recursive: true, force: true }));

  const codexDir = path.join(home, ".codex");
  const rolloutDir = path.join(codexDir, "sessions", "2026", "12", "20");
  await fsp.mkdir(rolloutDir, { recursive: true });

  const id1 = "aaaa1111-1111-4111-8111-111111111111";
  const id2 = "bbbb2222-2222-4222-8222-222222222222";
  const r1 = path.join(rolloutDir, `rollout-${id1}.jsonl`);
  const r2 = path.join(rolloutDir, `rollout-${id2}.jsonl`);

  await fsp.writeFile(r1, rolloutContent({ id: id1, cwd: home, input: 100, output: 20, ts: "2026-12-20T01:00:00.000Z" }));
  await fsp.writeFile(r2, rolloutContent({ id: id2, cwd: home, input: 300, output: 50, ts: "2026-12-20T02:00:00.000Z" }));
  const indexPath = await writeTitleIndex(codexDir, [
    { id: id1, thread_name: "Initial title 1", updated_at: "2026-12-20T01:00:00.000Z" },
  ]);

  const initial = byId(await buildSessionAnalytics({ home, force: false, cacheTtlMs: 0 }));
  assert.equal(initial.get(id1).title, "Initial title 1");
  assert.equal(initial.get(id2).title, null);
  const hash1 = initial.get(id1).session_hash;
  const hash2 = initial.get(id2).session_hash;
  const tokens1 = initial.get(id1).total_tokens;
  const tokens2 = initial.get(id2).total_tokens;

  const spy = spyRolloutReads(t, [r1, r2]);

  // 1. Update session_index.jsonl (rename id1, name id2) -> ZERO rollout reads.
  await writeTitleIndex(codexDir, [
    { id: id1, thread_name: "Renamed title 1", updated_at: "2026-12-20T03:00:00.000Z" },
    { id: id2, thread_name: "New title 2", updated_at: "2026-12-20T03:00:00.000Z" },
  ]);
  await bumpMtime(indexPath);

  const renamed = byId(await buildSessionAnalytics({ home, force: false, cacheTtlMs: 0 }));
  assert.equal(renamed.get(id1).title, "Renamed title 1");
  assert.equal(renamed.get(id2).title, "New title 2");
  assert.equal(renamed.get(id1).session_hash, hash1);
  assert.equal(renamed.get(id2).session_hash, hash2);
  assert.equal(renamed.get(id1).total_tokens, tokens1);
  assert.equal(renamed.get(id2).total_tokens, tokens2);
  assert.equal(spy.get(r1), 0, "rollout 1 must not be re-read on title-index-only edit");
  assert.equal(spy.get(r2), 0, "rollout 2 must not be re-read on title-index-only edit");

  // 2. Remove id1 from session_index.jsonl -> title clears to null with 0 rollout reads.
  spy.reset();
  await writeTitleIndex(codexDir, [
    { id: id2, thread_name: "New title 2", updated_at: "2026-12-20T04:00:00.000Z" },
  ]);
  await bumpMtime(indexPath);

  const cleared = byId(await buildSessionAnalytics({ home, force: false, cacheTtlMs: 0 }));
  assert.equal(cleared.get(id1).title, null);
  assert.equal(cleared.get(id2).title, "New title 2");
  assert.equal(spy.get(r1), 0);
  assert.equal(spy.get(r2), 0);

  // 3. Delete session_index.jsonl entirely -> both titles clear to null with 0 rollout reads.
  spy.reset();
  await fsp.rm(indexPath);

  const deleted = byId(await buildSessionAnalytics({ home, force: false, cacheTtlMs: 0 }));
  assert.equal(deleted.get(id1).title, null);
  assert.equal(deleted.get(id2).title, null);
  assert.equal(spy.get(r1), 0);
  assert.equal(spy.get(r2), 0);

  // 4. Modify ONLY rollout 1 -> only rollout 1 is re-read, titles restored cleanly.
  spy.reset();
  await writeTitleIndex(codexDir, [
    { id: id1, thread_name: "Final 1", updated_at: "2026-12-20T05:00:00.000Z" },
    { id: id2, thread_name: "Final 2", updated_at: "2026-12-20T05:00:00.000Z" },
  ]);
  await fsp.writeFile(r1, rolloutContent({ id: id1, cwd: home, input: 400, output: 80, ts: "2026-12-20T05:00:00.000Z" }));
  await bumpMtime(r1);

  const updated = byId(await buildSessionAnalytics({ home, force: false, cacheTtlMs: 0 }));
  assert.equal(updated.get(id1).title, "Final 1");
  assert.equal(updated.get(id2).title, "Final 2");
  assert.equal(updated.get(id1).total_tokens, 480);
  assert.equal(updated.get(id2).total_tokens, tokens2);
  assert.ok(spy.get(r1) >= 1, "modified rollout 1 must be re-read");
  assert.equal(spy.get(r2), 0, "unchanged rollout 2 must stay cached");
});
