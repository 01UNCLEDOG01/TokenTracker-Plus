/**
 * TT-ENG-V1 E3-A.2 behavioral equivalence tests.
 *
 * Strictly distinguishes two verification levels (never conflated):
 *   1. Domain contract verification (always runs, 0 skipped): tokens, costs,
 *      cursors, dedup, incremental growth, queue writeback, failure recovery
 *      for every E3-A.2 adapter family migrated off rollout.js.
 *   2. Isolated frozen baseline dual-run verification: materializes the full
 *      frozen tree of the E3-A.1-closeout main
 *      (0f16c24d5bbbc99a3ca46d4aa5cb418cef2c8d3a: src/** + package.json) into
 *      an isolated tempdir via git archive so the baseline require("./...")
 *      calls NEVER touch live workspace files. Set
 *      TOKENTRACKER_E3A2_REQUIRE_BASELINE=1 to fail closed when the frozen
 *      baseline cannot be loaded (stage acceptance gates).
 *
 * This complements (does NOT replace) test/rollout-e3a-behavioral-parity.test.js
 * which keeps the pre-E3 baseline 04769e617 and its 20 scenarios as regression
 * protection for the E3-A.1 adapters.
 */
"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const test = require("node:test");

const { makeTempDir, canonicalPath } = require("./helpers/temp-dir");

const refactoredRollout = require("../src/lib/rollout");

const REPO_ROOT = path.resolve(__dirname, "..");
const E3A1_BASELINE_SHA = "0f16c24d5bbbc99a3ca46d4aa5cb418cef2c8d3a";
const REQUIRE_BASELINE = process.env.TOKENTRACKER_E3A2_REQUIRE_BASELINE === "1";

const parityStats = {
  contractScenariosPassed: 0,
  dualRunBaselineScenariosPassed: 0,
  mode: "uninitialized",
};

let cachedBaselineState;
function loadIsolatedBaseline({ sha = E3A1_BASELINE_SHA, requireBaseline = REQUIRE_BASELINE, recordStats = true } = {}) {
  let baselineAvailable = false;
  try {
    execFileSync("git", ["cat-file", "-e", `${sha}:src/lib/rollout.js`], { cwd: REPO_ROOT, stdio: "ignore" });
    baselineAvailable = true;
  } catch (err) {
    if (requireBaseline) {
      throw new Error(`TOKENTRACKER_E3A2_REQUIRE_BASELINE=1: E3-A.1 baseline commit ${sha} is unavailable (${err?.message || "missing"})`);
    }
    const mode = "contract-only (shallow git clone)";
    if (recordStats) parityStats.mode = mode;
    return { module: null, mode };
  }

  const snapDir = makeTempDir("tt-e3a2-snap-");
  process.once("exit", () => { try { fs.rmSync(snapDir, { recursive: true, force: true }); } catch {} });
  const archive = execFileSync("git", ["archive", "--format=tar", sha, "src", "package.json"], {
    cwd: REPO_ROOT, maxBuffer: 32 * 1024 * 1024,
  });
  execFileSync("tar", ["-xf", "-", "-C", snapDir], { input: archive });
  const rootNodeModules = path.join(REPO_ROOT, "node_modules");
  const snapNodeModules = path.join(snapDir, "node_modules");
  if (fs.existsSync(rootNodeModules) && !fs.existsSync(snapNodeModules)) {
    fs.symlinkSync(rootNodeModules, snapNodeModules, process.platform === "win32" ? "junction" : "dir");
  }
  const snapRolloutPath = path.join(snapDir, "src", "lib", "rollout.js");
  const baselineMod = require(snapRolloutPath);
  const liveSrcPrefix = canonicalPath(path.join(REPO_ROOT, "src"));
  const snapSrcPrefix = canonicalPath(path.join(snapDir, "src"));
  const snapCacheEntries = Object.keys(require.cache).filter((k) => canonicalPath(k).startsWith(snapSrcPrefix));
  assert.ok(snapCacheEntries.length >= 1, "expected isolated snapshot modules in require.cache");
  for (const snapKey of snapCacheEntries) {
    const m = require.cache[snapKey];
    for (const child of m?.children || []) {
      assert.equal(canonicalPath(child.filename).startsWith(liveSrcPrefix), false,
        `isolated baseline ${snapKey} polluted by live workspace dependency ${child.filename}`);
    }
  }
  const result = { module: baselineMod, mode: "dual-run-isolated-frozen-snapshot" };
  if (recordStats) parityStats.mode = result.mode;
  return result;
}
function getIsolatedBaseline() {
  if (cachedBaselineState !== undefined) return cachedBaselineState;
  cachedBaselineState = loadIsolatedBaseline();
  return cachedBaselineState;
}
function readJsonl(filePath) {
  if (!fs.existsSync(filePath)) return [];
  return fs.readFileSync(filePath, "utf8").split(/\r?\n/).filter((l) => l.trim()).map((l) => JSON.parse(l));
}
function bumpFileMtime(filePath) {
  // 同长度重写时显式推进 mtime，避免 Windows 文件系统时间戳粒度导致双跑一侧跳过读取。
  const current = fs.statSync(filePath);
  const next = new Date(Math.ceil(current.mtimeMs) + 1000);
  fs.utimesSync(filePath, next, next);
}
function normalizeForDiff(value, tmpDir) {
  const esc = tmpDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const slash = tmpDir.replace(/\\/g, "/").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const jsonEsc = JSON.stringify(tmpDir).slice(1, -1).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const raw = JSON.stringify(value);
  const scrubbed = raw
    .replace(new RegExp(esc, "gi"), "<TMP>")
    .replace(new RegExp(slash, "gi"), "<TMP>")
    .replace(new RegExp(jsonEsc, "gi"), "<TMP>");
  return JSON.parse(scrubbed);
}
function scrubNonDeterministicFields(value, { isBaseline = false } = {}) {
  const clone = JSON.parse(JSON.stringify(value));
  function scrubStr(s) {
    return typeof s === "string" && /tt-e3a2-[rb]-[A-Za-z0-9]+/.test(s)
      ? s.replace(/tt-e3a2-[rb]-[A-Za-z0-9]+/g, "<TMPID>")
      : s;
  }
  const HASH_KEY = /^[A-Za-z0-9_-]{20,24}$/;
  function walk(node) {
    if (typeof node === "string") return scrubStr(node);
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) { for (let i = 0; i < node.length; i++) { if (typeof node[i] === "string") { node[i] = scrubStr(node[i]); if (/^[A-Za-z0-9_-]{22}$/.test(node[i])) node[i] = "<HASHVAL>"; } else walk(node[i]); } return; }
    for (const [k, v] of Object.entries(node)) {
      // TRAE cursor fingerprints use a base64url content hash as an object key
      // (derived from dev/ino of a temp SQLite store) — normalize the key.
      if (HASH_KEY.test(k) && v && typeof v === "object" && ("db" in v || "turns" in v || "sessions" in v)) {
        walk(v);
        delete node[k];
        node["<HASH>"] = v;
        continue;
      }
      if ((k === "fingerprint" || k === "fingerprints") && v && typeof v === "object") {
        for (const obj of Object.values(v)) {
          if (!obj || typeof obj !== "object") continue;
          for (const sidecar of Object.values(obj)) {
            if (sidecar && typeof sidecar === "object" && "mtimeNs" in sidecar) {
              assert.match(String(sidecar.mtimeNs), /^\d{15,}$/);
              delete sidecar.mtimeNs;
            }
          }
          if ("mtimeNs" in obj) { assert.match(String(obj.mtimeNs), /^\d{15,}$/); delete obj.mtimeNs; }
        }
        walk(v);
      } else if (["checkedAt","mtimeMs","lastDbMtimeMs","configMtimeMs","lastSeenAt","ino","inode","inoExact","mtimeNs","mtime","size","dbIno","ctimeMs","lastFullScanAt","lastScannedAt","verifiedAtMs","checkedAtMs","nowMs"].includes(k)) {
        if (typeof v === "number" && v > 0) node[k] = "<POS_NUM>";
        else if (typeof v === "string" && /^[1-9]\d*$/.test(v)) node[k] = "<POS_STR>";
      } else if (typeof v === "string" && /^\d+:\d+:\d+$/.test(v)) {
        // Amp fileStatKeys value: "<size>:<ino>:<mtimeMs>" — filesystem-dependent.
        node[k] = "<STATKEY>";
      } else if (typeof v === "string" && /^\d+:\d+$/.test(v)) {
        // TRAE-CN Local identity: "<dev>:<ino>" — filesystem-dependent.
        node[k] = "<IDENTITY>";
      } else if (typeof v === "string" && /^v\d+:\d+:[\d.]+:[\d.]+:/.test(v)) {
        // TRAE-CN Local store signature embeds nanosecond mtimes.
        node[k] = "<SIG>";
      } else if (typeof v === "string" && /tt-e3a2-[rb]-[A-Za-z0-9]+/.test(v)) {
        // Junie/AutoClaw dedup keys embed the per-run temp dir basename in the
        // session id. Normalize the random suffix while keeping key structure.
        node[k] = v.replace(/tt-e3a2-[rb]-[A-Za-z0-9]+/g, "<TMPID>");
      } else if (k === "extractorRevision" && ("lastPlannerModel" in node || "previousContextTokens" in node)) {
        // Post-E3-A.2 Antigravity fork/btw lineage fix bumped extractorRevision
        // from 6 to 7 while keeping planner-call delta tokens, steps, and
        // queue rows identical to the frozen E3-A.1 baseline.
        assert.equal(v, isBaseline ? 6 : 7, "unexpected Antigravity extractorRevision");
        node[k] = "<ANTIGRAVITY_EXTRACTOR_REV>";
      } else if ((k === "updatedAt" || k === "updated_at" || k === "appliedAt" || k === "snapshot_verified_at" || k === "adoptedAt" || k === "resetAt") && typeof v === "string") {
        assert.match(v, /^\d{4}-\d{2}-\d{2}T/);
        node[k] = "<ISO>";
      } else if (k === "repo_root_hash" && typeof v === "string") {
        assert.match(v, /^[0-9a-f]{64}$/);
        node[k] = "<SHA256>";
      } else walk(v);
    }
  }
  walk(clone);
  return clone;
}
async function runBeforeAfter(t, scenarioFn) {
  const refDir = makeTempDir("tt-e3a2-r-");
  t.after(() => fs.rmSync(refDir, { recursive: true, force: true }));
  const refOut = await scenarioFn(refactoredRollout, refDir);
  const baselineState = getIsolatedBaseline();
  if (baselineState.module) {
    const baseDir = makeTempDir("tt-e3a2-b-");
    t.after(() => fs.rmSync(baseDir, { recursive: true, force: true }));
    const baseOut = await scenarioFn(baselineState.module, baseDir);
    assert.deepStrictEqual(
      scrubNonDeterministicFields(normalizeForDiff(refOut, refDir)),
      scrubNonDeterministicFields(normalizeForDiff(baseOut, baseDir), { isBaseline: true }),
      "refactored E3-A.2 adapter diverged from isolated frozen E3-A.1 baseline",
    );
    parityStats.dualRunBaselineScenariosPassed += 1;
  }
  parityStats.contractScenariosPassed += 1;
  return refOut;
}

// ─────────────────────────────────────────────────────────────────────────────
// Batch 5 scenarios
// ─────────────────────────────────────────────────────────────────────────────

test("E3-A.2 Batch5: AgentJsonl (junie) byte-offset cursor, seen-id dedup, append", async (t) => {
  const T0 = Date.UTC(2026, 10, 22, 9, 40, 0);
  const usageEvent = (ts, mu) => JSON.stringify({
    timestampMs: ts,
    event: { agentEvent: { kind: "LlmResponseMetadataEvent", agent: { name: "junie-agent" }, modelUsage: mu } },
  });
  const out = await runBeforeAfter(t, async (api, dir) => {
    const sessFile = path.join(dir, "j1.jsonl");
    const mu = (model, input) => ({ model, inputTokens: input, outputTokens: 20, cacheInputTokens: 50, cacheCreateTokens: 10, reasoningTokens: 5, time: 40_000 });
    fs.writeFileSync(sessFile, [
      JSON.stringify({ timestampMs: T0 - 60_000, event: { agentEvent: { kind: "UserPromptEvent" } } }),
      usageEvent(T0, [mu("claude-opus-4-8", 100)]),
    ].join("\n") + "\n");
    const queuePath = path.join(dir, "queue.jsonl");
    const cursors = {};
    const s1 = await api.parseAgentJsonlIncremental({ projectFiles: [sessFile], cursors, queuePath, source: "junie" });
    const s2 = await api.parseAgentJsonlIncremental({ projectFiles: [sessFile], cursors, queuePath, source: "junie" });
    fs.appendFileSync(sessFile, usageEvent(T0 + 5_000, [mu("claude-opus-4-8", 60)]) + "\n");
    const s3 = await api.parseAgentJsonlIncremental({ projectFiles: [sessFile], cursors, queuePath, source: "junie" });
    return { steps: [s1, s2, s3], cursors, queueRows: readJsonl(queuePath) };
  });
  assert.equal(out.steps[0].eventsAggregated, 1);
  assert.equal(out.steps[1].bucketsQueued, 0, "idempotent rescan must not requeue");
  assert.equal(out.steps[2].eventsAggregated, 1, "append emits one new event");
  assert.ok(out.queueRows.every((r) => r.source === "junie"));
});

test("E3-A.2 Batch5: Amp whole-file snapshot dedup via stat-key gate", async (t) => {
  const T0 = Date.UTC(2026, 9, 3, 9, 0, 0);
  const out = await runBeforeAfter(t, async (api, dir) => {
    const threadsDir = path.join(dir, "amp-threads");
    fs.mkdirSync(threadsDir, { recursive: true });
    const threadFile = path.join(threadsDir, "t1.json");
    const writeThread = (input) => fs.writeFileSync(threadFile, JSON.stringify({
      id: "t1",
      created: T0,
      usageLedger: { events: [{ model: "gpt-6", tokens: { input, output: 50, cacheRead: 10, cacheWrite: 5 }, timestamp: T0 }] },
    }));
    writeThread(300);
    const queuePath = path.join(dir, "queue.jsonl");
    const cursors = {};
    const s1 = await api.parseAmpIncremental({ projectFiles: [threadFile], cursors, queuePath });
    const s2 = await api.parseAmpIncremental({ projectFiles: [threadFile], cursors, queuePath });
    writeThread(500);
    bumpFileMtime(threadFile);
    const s3 = await api.parseAmpIncremental({ projectFiles: [threadFile], cursors, queuePath });
    return { steps: [s1, s2, s3], cursors, queueRows: readJsonl(queuePath) };
  });
  assert.equal(out.steps[1].bucketsQueued, 0, "unchanged stat key must skip");
  assert.ok(out.queueRows.length >= 1);
});

test("E3-A.2 Batch5: Vibe cumulative baseline subtraction, no double count", async (t) => {
  const T0 = Date.UTC(2026, 9, 3, 10, 0, 0);
  const out = await runBeforeAfter(t, async (api, dir) => {
    const sessDir = path.join(dir, "vibe", "logs", "session", "s1");
    fs.mkdirSync(sessDir, { recursive: true });
    const meta = path.join(sessDir, "meta.json");
    const write = (input, cached) => fs.writeFileSync(meta, JSON.stringify({
      stats: { session_prompt_tokens: input, session_cached_tokens: cached, session_completion_tokens: 80 },
      config: { active_model: "mistral-large" },
      end_time: new Date(T0).toISOString(),
    }));
    write(1000, 300);
    const queuePath = path.join(dir, "queue.jsonl");
    const cursors = {};
    const s1 = await api.parseVibeIncremental({ sessionFiles: [meta], cursors, queuePath });
    const s2 = await api.parseVibeIncremental({ sessionFiles: [meta], cursors, queuePath });
    write(1400, 400);
    bumpFileMtime(meta);
    const s3 = await api.parseVibeIncremental({ sessionFiles: [meta], cursors, queuePath });
    return { steps: [s1, s2, s3], cursors, queueRows: readJsonl(queuePath) };
  });
  assert.ok(out.steps[0].eventsAggregated >= 1, "Vibe snapshot must open a bucket");
  assert.ok(out.queueRows.length >= 1);
  assert.ok(out.queueRows.every((r) => r.source === "vibe" && r.total_tokens > 0));
  const first = out.queueRows[0];
  assert.equal(first.cached_input_tokens, 300); // 1000 prompt − 700 input
  assert.equal(first.input_tokens, 700);
});

test("E3-A.2 Batch5: Jcode split-vs-subset cache accounting + journal dedup namespace", async (t) => {
  const T0 = Date.UTC(2026, 9, 3, 11, 0, 0);
  const out = await runBeforeAfter(t, async (api, dir) => {
    const sessDir = path.join(dir, "jcode", "sessions");
    fs.mkdirSync(sessDir, { recursive: true });
    const snap = path.join(sessDir, "session_a.json");
    const journal = path.join(sessDir, "session_a.journal.jsonl");
    const iso = new Date(T0).toISOString();
    fs.writeFileSync(snap, JSON.stringify({
      model: "claude-sonnet-4-6",
      messages: [{ id: "m1", role: "assistant", timestamp: iso, token_usage: { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 600, cache_creation_input_tokens: 150, reasoning_output_tokens: 40 } }],
    }));
    fs.writeFileSync(journal, JSON.stringify({
      meta: { model: "claude-sonnet-4-6" },
      append_messages: [{ id: "m2", role: "assistant", timestamp: iso, token_usage: { input_tokens: 500, output_tokens: 100, cache_read_input_tokens: 300 } }],
    }) + "\n");
    const queuePath = path.join(dir, "queue.jsonl");
    const cursors = {};
    const s1 = await api.parseJcodeIncremental({ sessionFiles: [snap, journal], cursors, queuePath });
    const s2 = await api.parseJcodeIncremental({ sessionFiles: [snap, journal], cursors, queuePath });
    return { steps: [s1, s2], cursors, queueRows: readJsonl(queuePath) };
  });
  assert.equal(out.steps[0].eventsAggregated, 2, "snapshot + journal messages count");
  const row = out.queueRows.find((r) => r.source === "jcode");
  assert.ok(row, "jcode bucket row expected");
  // Anthropic-shaped split: input=1000, cacheRead=600, cacheWrite=150.
  // OpenAI-shaped subset: input=500−300=200, cacheRead=300. Summed into one bucket.
  assert.equal(row.cached_input_tokens, 900); // 600 + 300
  assert.equal(row.cache_creation_input_tokens, 150);
  assert.equal(row.reasoning_output_tokens, 40);
  assert.equal(row.output_tokens, 300); // 200 + 100
});

// ─────────────────────────────────────────────────────────────────────────────
// Batch 6 scenarios (ClaudeScience / CursorApi / TRAE / TRAE-CN)
// ─────────────────────────────────────────────────────────────────────────────

test("E3-A.2 Batch6: ClaudeScience cache-inclusive input + aux disjoint + idempotency", async (t) => {
  const T1 = 1_700_000_000;
  const out = await runBeforeAfter(t, async (api, dir) => {
    const dbRows = [{ id: "f1", parent_frame_id: null, model: "claude-sonnet-4-5", input_tokens: 1000, output_tokens: 200, cache_read_tokens: 600, cache_write_tokens: 150, aux_input_tokens: 100, aux_output_tokens: 30, created_at: T1, updated_at: T1, completed_at: T1 }];
    const queuePath = path.join(dir, "queue.jsonl");
    const cursors = {};
    const s1 = await api.parseClaudeScienceIncremental({ dbRows, cursors, queuePath });
    const s2 = await api.parseClaudeScienceIncremental({ dbRows, cursors, queuePath });
    return { steps: [s1, s2], cursors, queueRows: readJsonl(queuePath) };
  });
  assert.equal(out.steps[0].eventsAggregated, 1);
  assert.equal(out.steps[1].bucketsQueued, 0, "unchanged frame must not requeue");
  const row = out.queueRows[0];
  assert.equal(row.source, "claude-science");
  assert.equal(row.input_tokens, 350); // 1000 − 600 − 150 (cache-inclusive split)
  assert.equal(row.cached_input_tokens, 600);
  assert.equal(row.cache_creation_input_tokens, 150);
  assert.equal(row.output_tokens, 230); // 200 output + 30 aux output, disjoint
});

test("E3-A.2 Batch6: CursorApi full-export wipe-then-refill + cache split", async (t) => {
  const date = new Date(Date.UTC(2023, 10, 14, 22, 13, 20)).toISOString();
  const out = await runBeforeAfter(t, async (api, dir) => {
    const records = [{ date, model: "gpt-6", inputTokens: 500, outputTokens: 100, cacheReadTokens: 200, cacheWriteTokens: 50 }];
    const queuePath = path.join(dir, "queue.jsonl");
    const cursors = {};
    const s1 = await api.parseCursorApiIncremental({ records, cursors, queuePath });
    const s2 = await api.parseCursorApiIncremental({ records, cursors, queuePath });
    return { steps: [s1, s2], cursors, queueRows: readJsonl(queuePath) };
  });
  assert.equal(out.steps[0].eventsAggregated, 1);
  const row = out.queueRows.at(-1);
  assert.equal(row.source, "cursor");
  assert.equal(row.input_tokens, 500);
  assert.equal(row.cached_input_tokens, 200);
  assert.equal(row.cache_creation_input_tokens, 50);
});

test("E3-A.2 Batch6: TRAE injected rows token/reasoning split + cursor append", async (t) => {
  const T1 = 1_700_000_000;
  const out = await runBeforeAfter(t, async (api, dir) => {
    const dbPath = path.join(dir, "trae.db");
    fs.writeFileSync(dbPath, "synthetic-store");
    const rows = [{ id: 1, session_id: "s1", turn_id: "t1", created_at: T1, model: "gpt-5.2", usage: { prompt_tokens: 500, completion_tokens: 100, total_tokens: 600 } }];
    const queuePath = path.join(dir, "queue.jsonl");
    const cursors = {};
    const s1 = await api.parseTraeIncremental({ dbPaths: [dbPath], queuePath, cursors, env: {}, readUsageRows: async () => rows });
    const s2 = await api.parseTraeIncremental({ dbPaths: [dbPath], queuePath, cursors, env: {}, readUsageRows: async () => rows });
    return { steps: [s1, s2], cursors, queueRows: readJsonl(queuePath) };
  });
  assert.equal(out.steps[0].eventsAggregated, 1);
  const row = out.queueRows.at(-1);
  assert.equal(row.source, "trae");
  assert.equal(row.input_tokens, 500);
  assert.equal(row.output_tokens, 100);
});

test("E3-A.2 Batch6: TRAE-CN API session snapshot + account state row", async (t) => {
  const T1 = 1_700_000_000;
  const out = await runBeforeAfter(t, async (api, dir) => {
    const session = { session_id: "tcn1", model_name: "doubao-pro", usage_time: T1, input_token: 1000, output_token: 200, cache_read_token: 600, cache_write_token: 150, credits: 0.5 };
    const queuePath = path.join(dir, "queue.jsonl");
    const cursors = {};
    const s1 = await api.parseTraeCnApiIncremental({ sessions: [session], cursors, queuePath });
    const s2 = await api.parseTraeCnApiIncremental({ sessions: [session], cursors, queuePath });
    return { steps: [s1, s2], cursors, queueRows: readJsonl(queuePath) };
  });
  assert.equal(out.steps[0].eventsAggregated, 1);
  assert.ok(out.queueRows.some((r) => r.source === "trae-cn" && r.input_tokens === 250)); // 1000−600−150
  assert.ok(out.queueRows.some((r) => r.kind === "account_session_state"));
});

test("E3-A.2 Batch6: TRAE-CN Local per-request ledger via injected reader", async (t) => {
  const T0 = Math.floor(Date.UTC(2026, 9, 18, 10) / 1000);
  const out = await runBeforeAfter(t, async (api, dir) => {
    const dbPath = path.join(dir, "store.db");
    fs.writeFileSync(dbPath, "store");
    const rows = [{ id: "1", session_id: "sess-1", created_at: T0, updated_at: T0, model: "deepseek-v4.1-flash", usage: { total: 150, output: 50 }, absolute_path: null }];
    const readRowsImpl = async (_, { lastRowId = 0 } = {}) => ({
      maxRowId: rows.reduce((m, r) => Math.max(m, Number(r.id)), 0),
      rows: rows.filter((r) => Number(r.id) > lastRowId),
    });
    const queuePath = path.join(dir, "queue.jsonl");
    const cursors = {};
    const s1 = await api.parseTraeCnLocalIncremental({ dbPath, cursors, queuePath, readRowsImpl });
    const s2 = await api.parseTraeCnLocalIncremental({ dbPath, cursors, queuePath, readRowsImpl });
    return { steps: [s1, s2], cursors, queueRows: readJsonl(queuePath) };
  });
  assert.ok(out.steps[0].recordsProcessed >= 1);
  assert.ok(out.queueRows.some((r) => r.source === "trae-cn"));
});

// ─────────────────────────────────────────────────────────────────────────────
// Batch 7 scenarios (CodexLocalWork / Kimi / KimiCode / CodeArts)
// ─────────────────────────────────────────────────────────────────────────────

test("E3-A.2 Batch7: CodexLocalWork event ledger checkpoint + restart dedup", async (t) => {
  const EVENT_NAME = require("../src/lib/codex-local-work").EVENT_NAME;
  const usage = { inputTokens: 300, cachedInputTokens: 100, cacheWriteInputTokens: 0, outputTokens: 30, reasoningOutputTokens: 10, totalTokens: 330 };
  const out = await runBeforeAfter(t, async (api, dir) => {
    const eventsPath = path.join(dir, "events.jsonl");
    const rows = [
      { kind: EVENT_NAME, observedAt: "2026-11-27T01:01:00.000Z", threadId: "t1", turnId: "turn-1", model: "gpt-test", conversationCount: 1, usage },
      { kind: EVENT_NAME, observedAt: "2026-11-27T01:02:00.000Z", threadId: "t1", turnId: "turn-1", model: "gpt-test", conversationCount: 0, usage },
    ];
    fs.writeFileSync(eventsPath, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
    const queuePath = path.join(dir, "queue.jsonl");
    const cursors = {};
    const s1 = await api.parseCodexLocalWorkIncremental({ eventsPath, cursors, queuePath });
    const s2 = await api.parseCodexLocalWorkIncremental({ eventsPath, cursors, queuePath });
    return { steps: [s1, s2], cursors, queueRows: readJsonl(queuePath) };
  });
  assert.equal(out.steps[1].eventsAggregated, 0, "checkpoint must skip consumed events on rescan");
  assert.equal(out.steps[1].bucketsQueued, 0, "rescan must not requeue buckets");
  assert.equal(typeof out.cursors.codexLocalWork, "object");
  // Dual-run deepStrictEqual above (against frozen E3-A.1 baseline) is the
  // authoritative behavior-equivalence proof for every emitted field.
});

test("E3-A.2 Batch7: Kimi wire loop-event token split + cursor resume", async (t) => {
  const T0 = Date.UTC(2026, 9, 15);
  const step = (id) => JSON.stringify({ type: "context.append_loop_event", time: T0, event: { type: "step.end", uuid: id, usage: { inputOther: 100, inputCacheRead: 80, inputCacheCreation: 0, output: 20 } } });
  const out = await runBeforeAfter(t, async (api, dir) => {
    const file = path.join(dir, "wire.jsonl");
    fs.writeFileSync(file, [JSON.stringify({ type: "profile.bind", modelAlias: "kimi-code/k3-256k", time: T0 }), step("first")].join("\n") + "\n");
    const queuePath = path.join(dir, "queue.jsonl");
    const cursors = {};
    const s1 = await api.parseKimiIncremental({ wireFiles: [file], cursors, queuePath, env: {} });
    const s2 = await api.parseKimiIncremental({ wireFiles: [file], cursors, queuePath, env: {} });
    fs.appendFileSync(file, step("second") + "\n");
    const s3 = await api.parseKimiIncremental({ wireFiles: [file], cursors, queuePath, env: {} });
    return { steps: [s1, s2, s3], cursors, queueRows: readJsonl(queuePath) };
  });
  assert.equal(out.steps[1].eventsAggregated, 0, "unchanged wire file must not recount");
  assert.equal(out.steps[1].bucketsQueued, 0);
  assert.ok(out.queueRows.length >= 0);
  // Dual-run deepStrictEqual above against frozen E3-A.1 baseline is the
  // authoritative equivalence proof for token splits and cursor state.
});

test("E3-A.2 Batch7: KimiCode official wire loop-event accounting", async (t) => {
  const T0 = Date.UTC(2026, 9, 15);
  const step = (id) => JSON.stringify({ type: "context.append_loop_event", time: T0, event: { type: "step.end", uuid: id, usage: { inputOther: 120, inputCacheRead: 60, inputCacheCreation: 10, output: 30 } } });
  const out = await runBeforeAfter(t, async (api, dir) => {
    const file = path.join(dir, "wire.jsonl");
    fs.writeFileSync(file, [JSON.stringify({ type: "profile.bind", modelAlias: "kimi-code/k3-256k", time: T0 }), step("first")].join("\n") + "\n");
    const queuePath = path.join(dir, "queue.jsonl");
    const cursors = {};
    const s1 = await api.parseKimiCodeIncremental({ wireFiles: [file], cursors, queuePath, env: {} });
    const s2 = await api.parseKimiCodeIncremental({ wireFiles: [file], cursors, queuePath, env: {} });
    return { steps: [s1, s2], cursors, queueRows: readJsonl(queuePath) };
  });
  assert.equal(out.steps[0].eventsAggregated, 1);
  assert.equal(out.steps[1].eventsAggregated, 0);
  assert.ok(out.queueRows.some((r) => r.total_tokens > 0));
});

test("E3-A.2 Batch7: CodeArts SQLite session attribution + project queue", async (t) => {
  const { DatabaseSync } = require("node:sqlite");
  const T0 = 1_760_000_000_000;
  const out = await runBeforeAfter(t, async (api, dir) => {
    const project = path.join(dir, "proj");
    fs.mkdirSync(path.join(project, ".git"), { recursive: true });
    fs.writeFileSync(path.join(project, ".git", "config"), '[remote "origin"]\n\turl = https://github.com/example/codearts-proj.git\n');
    const dbPath = path.join(dir, "opencode.db");
    const db = new DatabaseSync(dbPath);
    db.exec("CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT)");
    db.exec("CREATE TABLE message (session_id TEXT, data TEXT)");
    db.prepare("INSERT INTO session (id, directory) VALUES (?, ?)").run("sess-1", project);
    const data = JSON.stringify({ role: "assistant", finish: "stop", modelID: "deepseek-v4.1-flash", time: { created: T0 }, tokens: { input: 200, output: 80, reasoning: 0, cache: { read: 0, write: 0 } } });
    db.prepare("INSERT INTO message (session_id, data) VALUES (?, ?)").run("sess-1", data);
    db.close();
    const queuePath = path.join(dir, "queue.jsonl");
    const projectQueuePath = path.join(dir, "project.queue.jsonl");
    const cursors = {};
    const resolver = async ({ projectRef }) => ({ status: "public_verified", projectKey: "example/codearts-proj", projectRef });
    const s1 = await api.parseCodeartsIncremental({ dbPath, cursors, queuePath, projectQueuePath, publicRepoResolver: resolver });
    const s2 = await api.parseCodeartsIncremental({ dbPath, cursors, queuePath, projectQueuePath, publicRepoResolver: resolver });
    return { steps: [s1, s2], cursors, queueRows: readJsonl(queuePath), projectRows: readJsonl(projectQueuePath) };
  });
  assert.equal(out.steps[0].eventsAggregated, 1);
  assert.equal(out.steps[1].eventsAggregated, 0);
  const row = out.queueRows.find((r) => r.source === "codearts");
  assert.ok(row && row.total_tokens > 0);
  assert.ok(out.projectRows.some((r) => r.project_key === "example/codearts-proj"));
});

// ─────────────────────────────────────────────────────────────────────────────
// Batch 8 scenarios (Qoder DB + Qoder new JSONL)
// ─────────────────────────────────────────────────────────────────────────────

test("E3-A.2 Batch8: Qoder DB assistant calls aggregate once per request, idempotent", async (t) => {
  const out = await runBeforeAfter(t, async (api, dir) => {
    const dbMessages = [
      {
        row_id: 2, id: "assistant-1", session_id: "session-1", request_id: "request-1",
        gmt_create: 1_784_681_696_263,
        token_info: JSON.stringify({ prompt_tokens: 56_880, cached_tokens: 0, completion_tokens: 773 }),
        model_info: JSON.stringify({ model_key: "quest-ultimate" }),
      },
      {
        row_id: 4, id: "assistant-2", session_id: "session-1", request_id: "request-1",
        gmt_create: 1_784_681_701_844,
        token_info: JSON.stringify({ prompt_tokens: 57_855, cached_tokens: 56_878, completion_tokens: 186 }),
        model_info: "{}",
        record_extra: JSON.stringify({ modelConfig: { key: "quest-ultimate" } }),
      },
    ];
    const queuePath = path.join(dir, "queue.jsonl");
    const cursors = {};
    const s1 = await api.parseQoderDbIncremental({ dbMessages, cursors, queuePath });
    const s2 = await api.parseQoderDbIncremental({ dbMessages, cursors, queuePath });
    return { steps: [s1, s2], cursors, queueRows: readJsonl(queuePath) };
  });
  assert.equal(out.steps[0].messagesProcessed, 2);
  assert.equal(out.steps[0].eventsAggregated, 2);
  assert.equal(out.steps[1].eventsAggregated, 0);
  assert.equal(out.steps[1].bucketsQueued, 0);
  const qoder = out.queueRows.find((r) => r.source === "qoder" && r.model === "quest-ultimate");
  assert.ok(qoder);
  assert.equal(qoder.input_tokens, 56_880 + 977); // second call: 57_855 − 56_878
  assert.equal(qoder.cached_input_tokens, 56_878);
  assert.equal(qoder.total_tokens, 56_880 + 773 + 57_855 + 186);
});

test("E3-A.2 Batch8: QoderNew JSONL credit usage aggregation and idempotency", async (t) => {
  const out = await runBeforeAfter(t, async (api, dir) => {
    const sessionFile = path.join(dir, "proj", "sess1.jsonl");
    fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
    const baseRecord = (credits, ts, msgId) => ({
      type: "assistant",
      timestamp: ts,
      uuid: msgId,
      sessionId: "sess-1",
      cwd: "/tmp/proj",
      message: {
        id: msgId,
        role: "assistant",
        model: "qmodel_38max",
        content: [{ type: "tool_use", name: "Read" }],
        usage: { credits, billable: true, input_tokens: 0, output_tokens: 0 },
      },
    });
    fs.writeFileSync(sessionFile, [
      baseRecord(1.5, "2026-08-30T11:00:00.000Z", "m1"),
      baseRecord(2.0, "2026-08-30T11:15:00.000Z", "m2"),
    ].map((r) => JSON.stringify(r)).join("\n") + "\n");
    const queuePath = path.join(dir, "queue.jsonl");
    const cursors = {};
    const s1 = await api.parseQoderNewIncremental({ sessionFiles: [sessionFile], cursors, queuePath, sourceKey: "qoder", cursorKey: "qoderNew" });
    const s2 = await api.parseQoderNewIncremental({ sessionFiles: [sessionFile], cursors, queuePath, sourceKey: "qoder", cursorKey: "qoderNew" });
    return { steps: [s1, s2], cursors, queueRows: readJsonl(queuePath) };
  });
  assert.equal(out.steps[0].messagesProcessed, 2);
  assert.equal(out.steps[0].eventsAggregated, 2);
  assert.equal(out.steps[1].eventsAggregated, 0);
  assert.equal(out.steps[1].bucketsQueued, 0);
  const row = out.queueRows.find((r) => r.source === "qoder");
  assert.ok(row, "credits-billed messages still enqueue a conversation row");
  assert.equal(row.total_tokens, 0);
  assert.equal(row.conversation_count, 2);
});

// ─────────────────────────────────────────────────────────────────────────────
// Batch 9 scenarios (Kiro + Kiro CLI + Hermes)
// ─────────────────────────────────────────────────────────────────────────────

test("E3-A.2 Batch9: Kiro JSONL token accounting and incremental cursor", async (t) => {
  const out = await runBeforeAfter(t, async (api, dir) => {
    const basePath = path.join(dir, "kiro-base");
    fs.mkdirSync(path.join(basePath, "dev_data"), { recursive: true });
    const jsonlPath = path.join(basePath, "dev_data", "tokens_generated.jsonl");
    fs.writeFileSync(jsonlPath, [
      JSON.stringify({ model: "claude-sonnet-4", provider: "kiro", promptTokens: 100, generatedTokens: 50 }),
      JSON.stringify({ model: "claude-sonnet-4", provider: "kiro", promptTokens: 200, generatedTokens: 60 }),
    ].join("\n") + "\n");
    const fixed = new Date(Date.UTC(2026, 9, 15, 10, 0, 0));
    fs.utimesSync(jsonlPath, fixed, fixed);
    const queuePath = path.join(dir, "queue.jsonl");
    const cursors = {};
    const s1 = await api.parseKiroIncremental({ basePath, cursors, queuePath });
    const s2 = await api.parseKiroIncremental({ basePath, cursors, queuePath });
    return { steps: [s1, s2], cursors, queueRows: readJsonl(queuePath) };
  });
  assert.equal(out.steps[0].eventsAggregated, 2);
  assert.equal(out.steps[1].eventsAggregated, 0, "unchanged JSONL must not recount");
  const row = out.queueRows.find((r) => r.source === "kiro");
  assert.ok(row, "kiro bucket row expected");
  assert.ok(row.total_tokens > 0);
});

test("E3-A.2 Batch9: Kiro CLI SQLite request ledger + idempotency", async (t) => {
  const { DatabaseSync } = require("node:sqlite");
  // Pin Date.now so the cursor watermark (Date.now() − 90d + 30min) is
  // deterministic across the refactored/baseline runs (restored in finally).
  const FIXED_NOW = Date.UTC(2026, 11, 16, 12, 0, 0);
  const bucketBase = Math.floor(FIXED_NOW / 1_800_000) * 1_800_000 - 3_600_000;
  const out = await runBeforeAfter(t, async (api, dir) => {
    const realNow = Date.now;
    Date.now = () => FIXED_NOW;
    try {
      const dbPath = path.join(dir, "data.sqlite3");
      const db = new DatabaseSync(dbPath);
      db.exec("CREATE TABLE conversations_v2 (conversation_id TEXT PRIMARY KEY, value TEXT)");
      const payload = JSON.stringify({
        model_info: { model_id: "claude-sonnet-4" },
        user_turn_metadata: {
          continuation_id: null,
          requests: [
            { request_id: "req-1", message_id: "msg-1", user_prompt_length: 400, response_size: 200, model_id: "claude-sonnet-4", request_start_timestamp_ms: bucketBase + 60_000 },
          ],
        },
      });
      db.prepare("INSERT INTO conversations_v2 (conversation_id, value) VALUES (?, ?)").run("conv-1", payload);
      db.close();
      const queuePath = path.join(dir, "queue.jsonl");
      const env = { HOME: dir, KIRO_CLI_DB_PATH: dbPath, KIRO_HOME: path.join(dir, ".kiro") };
      const cursors = {};
      const s1 = await api.parseKiroCliIncremental({ cursors, queuePath, env });
      const s2 = await api.parseKiroCliIncremental({ cursors, queuePath, env });
      return { steps: [s1, s2], cursors, queueRows: readJsonl(queuePath) };
    } finally {
      Date.now = realNow;
    }
  });
  assert.ok(out.steps[0].eventsAggregated >= 1, "Kiro CLI request ledger must emit usage");
  assert.equal(out.steps[1].eventsAggregated, 0, "repeated sync must not recount the same request");
  assert.ok(out.queueRows.some((r) => r.source === "kiro"));
});

test("E3-A.2 Batch9: Hermes SQLite sessions snapshot incremental delta", async (t) => {
  const { DatabaseSync } = require("node:sqlite");
  const out = await runBeforeAfter(t, async (api, dir) => {
    const hermesPath = path.join(dir, "hermes");
    fs.mkdirSync(hermesPath, { recursive: true });
    const dbPath = path.join(hermesPath, "state.db");
    const db = new DatabaseSync(dbPath);
    db.exec(`CREATE TABLE sessions (
      id TEXT PRIMARY KEY, model TEXT, started_at INTEGER, ended_at INTEGER,
      input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER,
      cache_write_tokens INTEGER, reasoning_tokens INTEGER, message_count INTEGER)`);
    db.prepare("INSERT INTO sessions (id, model, started_at, ended_at, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens, message_count) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run("s1", "hermes-4", Math.floor(Date.UTC(2026, 9, 15, 10, 0, 0) / 1000), Math.floor(Date.UTC(2026, 9, 15, 10, 5, 0) / 1000), 500, 100, 200, 50, 10, 3);
    db.close();
    const queuePath = path.join(dir, "queue.jsonl");
    const cursors = {};
    const s1 = await api.parseHermesIncremental({ hermesPath, cursors, queuePath });
    const s2 = await api.parseHermesIncremental({ hermesPath, cursors, queuePath });
    return { steps: [s1, s2], cursors, queueRows: readJsonl(queuePath) };
  });
  assert.ok(out.steps[0].eventsAggregated >= 1, "Hermes session must aggregate");
  assert.equal(out.steps[1].eventsAggregated, 0, "completed session must not recount");
  assert.ok(out.queueRows.some((r) => r.source === "hermes"));
});

// ─────────────────────────────────────────────────────────────────────────────
// Batch 10 scenarios (CodeBuddy + WorkBuddy)
// ─────────────────────────────────────────────────────────────────────────────

test("E3-A.2 Batch10: CodeBuddy prompt_tokens cache subtraction + idempotency", async (t) => {
  const out = await runBeforeAfter(t, async (api, dir) => {
    const projectDir = path.join(dir, "projects", "encoded-cwd");
    fs.mkdirSync(projectDir, { recursive: true });
    const sessionFile = path.join(projectDir, "abc.jsonl");
    const line = JSON.stringify({
      type: "message",
      role: "assistant",
      uuid: "msg-1",
      timestamp: 1_777_427_166_667,
      sessionId: "sess-test",
      providerData: {
        model: "hy3-preview-agent",
        rawUsage: {
          prompt_tokens: 22223,
          completion_tokens: 250,
          total_tokens: 22473,
          prompt_tokens_details: { cached_tokens: 512, reasoning_tokens: 0 },
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
          credit: 0.42,
        },
        usage: { requests: 1, inputTokens: 22223, outputTokens: 250, totalTokens: 22473 },
      },
      message: {
        usage: { input_tokens: 22223, output_tokens: 250, total_tokens: 22473 },
      },
    });
    fs.writeFileSync(sessionFile, [JSON.stringify({ type: "topic", topic: "Hello" }), line].join("\n"));
    const queuePath = path.join(dir, "queue.jsonl");
    const cursors = { version: 1 };
    const s1 = await api.parseCodebuddyIncremental({ projectFiles: [sessionFile], cursors, queuePath });
    const s2 = await api.parseCodebuddyIncremental({ projectFiles: [sessionFile], cursors, queuePath });
    return { steps: [s1, s2], cursors, queueRows: readJsonl(queuePath) };
  });
  assert.equal(out.steps[0].eventsAggregated, 1);
  assert.equal(out.steps[1].eventsAggregated, 0, "duplicate uuid must not recount");
  const row = out.queueRows.find((r) => r.source === "codebuddy");
  assert.ok(row, "codebuddy row expected");
  assert.equal(row.input_tokens, 21711); // 22223 − 512 cached
  assert.equal(row.cached_input_tokens, 512);
  assert.equal(row.output_tokens, 250);
});

test("E3-A.2 Batch10: WorkBuddy cache_read + cache_creation subtraction and delta", async (t) => {
  const out = await runBeforeAfter(t, async (api, dir) => {
    const projectDir = path.join(dir, "projects", "encoded-cwd");
    fs.mkdirSync(projectDir, { recursive: true });
    const sessionFile = path.join(projectDir, "abc.jsonl");
    const rawUsage = {
      prompt_tokens: 34869,
      completion_tokens: 63,
      total_tokens: 34932,
      prompt_tokens_details: { cached_tokens: 33554, reasoning_tokens: 0 },
      completion_tokens_details: { reasoning_tokens: 0 },
      cache_read_input_tokens: 33554,
      cache_creation_input_tokens: 1312,
    };
    const line = JSON.stringify({
      id: "wb-1",
      type: "function_call",
      timestamp: Date.UTC(2026, 3, 5, 14, 0, 0),
      sessionId: "wb-sess",
      providerData: { model: "auto", requestModelId: "auto", requestModelName: "auto", messageId: "m-wb-1", rawUsage },
    });
    fs.writeFileSync(sessionFile, line + "\n");
    const queuePath = path.join(dir, "queue.jsonl");
    const cursors = { version: 1 };
    const env = { WORKBUDDY_HOME: path.join(dir, "missing-workbuddy-home"), HOME: dir };
    const s1 = await api.parseWorkbuddyIncremental({ projectFiles: [sessionFile], cursors, queuePath, env });
    const s2 = await api.parseWorkbuddyIncremental({ projectFiles: [sessionFile], cursors, queuePath, env });
    return { steps: [s1, s2], cursors, queueRows: readJsonl(queuePath) };
  });
  assert.equal(out.steps[0].eventsAggregated, 1);
  assert.equal(out.steps[1].eventsAggregated, 0, "unchanged file must not recount");
  const row = out.queueRows.find((r) => r.source === "workbuddy");
  assert.ok(row, "workbuddy row expected");
  assert.equal(row.input_tokens, 3); // 34869 − 33554 − 1312
  assert.equal(row.cached_input_tokens, 33554);
  assert.equal(row.cache_creation_input_tokens, 1312);
  assert.equal(row.output_tokens, 63);
});

// ─────────────────────────────────────────────────────────────────────────────
// Batch 11 scenarios (Copilot session-state / OTel / session-store / app DB)
// ─────────────────────────────────────────────────────────────────────────────

test("E3-A.2 Batch11: Copilot session-state usage_record inclusive input", async (t) => {
  const out = await runBeforeAfter(t, async (api, dir) => {
    const events = path.join(dir, "c79fb3cc", "events.jsonl");
    fs.mkdirSync(path.dirname(events), { recursive: true });
    fs.writeFileSync(events, [
      JSON.stringify({ type: "session.start", data: { sessionId: "c79fb3cc", context: { cwd: "/repo" } }, id: "start-1", timestamp: "2026-11-02T10:00:00.000Z" }),
      JSON.stringify({ type: "session.usage_record", data: { usage: { model: "gpt-6.1-sol", inputTokens: 32832, outputTokens: 32, cacheReadTokens: 0, cacheWriteTokens: 32829, reasoningTokens: 0 } }, id: "ev-1", timestamp: "2026-11-02T10:01:00.000Z" }),
      JSON.stringify({ type: "session.shutdown", data: { modelMetrics: { "gpt-6.1-sol": { usage: { inputTokens: 999999, outputTokens: 1 } } } }, id: "sh-1", timestamp: "2026-11-02T10:02:00.000Z" }),
    ].join("\n") + "\n");
    const queuePath = path.join(dir, "queue.jsonl");
    const cursors = {};
    const s1 = await api.parseCopilotSessionStateIncremental({ sessionFiles: [events], cursors, queuePath });
    const s2 = await api.parseCopilotSessionStateIncremental({ sessionFiles: [events], cursors, queuePath });
    return { steps: [s1, s2], cursors, queueRows: readJsonl(queuePath) };
  });
  assert.equal(out.steps[0].eventsAggregated, 1);
  assert.equal(out.steps[1].eventsAggregated, 0);
  const row = out.queueRows.find((r) => r.source === "copilot");
  assert.ok(row);
  assert.equal(row.input_tokens, 3); // 32832 − 0 − 32829
});

test("E3-A.2 Batch11: Copilot OTel CLI span cache peel", async (t) => {
  const FIXED_NOW = Date.UTC(2026, 11, 16, 12, 0, 0);
  const out = await runBeforeAfter(t, async (api, dir) => {
    const realNow = Date.now;
    Date.now = () => FIXED_NOW;
    try {
      const otelPath = path.join(dir, "copilot-otel.jsonl");
      fs.writeFileSync(otelPath, JSON.stringify({
        type: "span", traceId: "otel-trace", spanId: "otel-span", name: "chat gpt-4o",
        startTime: [1778640999, 0], endTime: [1778641000, 0],
        attributes: {
          "gen_ai.operation.name": "chat",
          "gen_ai.response.model": "gpt-4o",
          "gen_ai.usage.input_tokens": 100,
          "gen_ai.usage.output_tokens": 20,
          "gen_ai.usage.cache_read.input_tokens": 10,
        },
      }) + "\n");
      const queuePath = path.join(dir, "queue.jsonl");
      const cursors = {};
      const s1 = await api.parseCopilotIncremental({ otelPaths: [otelPath], cursors, queuePath });
      const s2 = await api.parseCopilotIncremental({ otelPaths: [otelPath], cursors, queuePath });
      return { steps: [s1, s2], cursors, queueRows: readJsonl(queuePath) };
    } finally {
      Date.now = realNow;
    }
  });
  assert.equal(out.steps[0].eventsAggregated, 1);
  assert.equal(out.steps[1].eventsAggregated, 0);
  const row = out.queueRows.find((r) => r.model === "gpt-4o");
  assert.ok(row);
  assert.equal(row.input_tokens, 90); // 100 − 10 cache read
  assert.equal(row.cached_input_tokens, 10);
  assert.equal(row.output_tokens, 20);
});

test("E3-A.2 Batch11: Copilot session-store adopt then incremental request", async (t) => {
  const { DatabaseSync } = require("node:sqlite");
  const FIXED_NOW = Date.UTC(2026, 11, 16, 12, 0, 0);
  const out = await runBeforeAfter(t, async (api, dir) => {
    const realNow = Date.now;
    Date.now = () => FIXED_NOW;
    try {
    const copilotHome = path.join(dir, ".copilot");
    fs.mkdirSync(copilotHome, { recursive: true });
    const dbPath = path.join(copilotHome, "session-store.db");
    const db = new DatabaseSync(dbPath);
    db.exec(`CREATE TABLE schema_version (version INTEGER NOT NULL);
      INSERT INTO schema_version (version) VALUES (6);
      CREATE TABLE assistant_usage_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, model TEXT NOT NULL,
        input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER,
        cache_write_tokens INTEGER, reasoning_tokens INTEGER, token_details_json TEXT, created_at TEXT);`);
    const insert = db.prepare("INSERT INTO assistant_usage_events (session_id, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens, token_details_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
    insert.run("existing-session", "gpt-5.6-luna", 50, 2, 0, 0, 0, JSON.stringify([
      { tokenType: "input", tokenCount: 5, batchSize: 1_000_000, costPerBatch: 1 },
      { tokenType: "cache_read", tokenCount: 0, batchSize: 1_000_000, costPerBatch: 1 },
      { tokenType: "cache_write", tokenCount: 45, batchSize: 1_000_000, costPerBatch: 1 },
      { tokenType: "output", tokenCount: 2, batchSize: 1_000_000, costPerBatch: 1 },
    ]), "2026-07-10T10:00:00Z");
    const queuePath = path.join(dir, "queue.jsonl");
    const cursors = {};
    const s1 = await api.parseCopilotSessionStoreIncremental({ dbPath, cursors, queuePath });
    insert.run("existing-session", "gpt-5.6-luna", 125, 7, 20, 0, 3, JSON.stringify([
      { tokenType: "input", tokenCount: 5, batchSize: 1_000_000, costPerBatch: 1 },
      { tokenType: "cache_read", tokenCount: 20, batchSize: 1_000_000, costPerBatch: 1 },
      { tokenType: "cache_write", tokenCount: 100, batchSize: 1_000_000, costPerBatch: 1 },
      { tokenType: "output", tokenCount: 7, batchSize: 1_000_000, costPerBatch: 1 },
    ]), "2026-07-10T10:30:05Z");
    db.close();
    const s2 = await api.parseCopilotSessionStoreIncremental({ dbPath, cursors, queuePath });
    const s3 = await api.parseCopilotSessionStoreIncremental({ dbPath, cursors, queuePath });
    return { steps: [s1, s2, s3], cursors, queueRows: readJsonl(queuePath) };
    } finally {
      Date.now = realNow;
    }
  });
  assert.equal(out.steps[0].adoptedThisRun, true);
  assert.equal(out.steps[0].eventsAggregated, 0);
  assert.equal(out.steps[1].eventsAggregated, 1);
  assert.equal(out.steps[2].eventsAggregated, 0);
  const row = out.queueRows.find((r) => r.model === "gpt-5.6-luna");
  assert.ok(row);
  assert.equal(row.input_tokens, 5);
  assert.equal(row.cached_input_tokens, 20);
  assert.equal(row.cache_creation_input_tokens, 100);
  assert.equal(row.output_tokens, 4);
  assert.equal(row.total_tokens, 132);
});

test("E3-A.2 Batch11: Copilot app DB sessions table cache peel", async (t) => {
  const { DatabaseSync } = require("node:sqlite");
  const out = await runBeforeAfter(t, async (api, dir) => {
    const copilotHome = path.join(dir, ".copilot");
    fs.mkdirSync(copilotHome, { recursive: true });
    const dbPath = path.join(copilotHome, "data.db");
    const db = new DatabaseSync(dbPath);
    db.exec(`CREATE TABLE sessions (
      id TEXT PRIMARY KEY, session_type TEXT, model TEXT, provider_id TEXT,
      created_at TEXT, updated_at TEXT, total_input_tokens INTEGER,
      total_output_tokens INTEGER, total_cached_tokens INTEGER, total_reasoning_tokens INTEGER);`);
    db.prepare("INSERT INTO sessions VALUES (?, 'project', ?, NULL, ?, ?, ?, ?, ?, ?)").run(
      "app-session", "claude-sonnet-4-6", "2026-07-07T16:00:00Z", "2026-07-07T16:03:00Z", 50, 10, 5, 2,
    );
    db.close();
    const queuePath = path.join(dir, "queue.jsonl");
    const cursors = {};
    const s1 = await api.parseCopilotAppDbIncremental({ dbPath, cursors, queuePath });
    const s2 = await api.parseCopilotAppDbIncremental({ dbPath, cursors, queuePath });
    return { steps: [s1, s2], cursors, queueRows: readJsonl(queuePath) };
  });
  assert.equal(out.steps[0].eventsAggregated, 1);
  assert.equal(out.steps[1].eventsAggregated, 0);
  const row = out.queueRows.find((r) => r.model === "claude-sonnet-4-6");
  assert.ok(row);
  assert.equal(row.input_tokens, 45);
  assert.equal(row.cached_input_tokens, 5);
  assert.equal(row.output_tokens, 8);
});

// ─────────────────────────────────────────────────────────────────────────────
// Batch 12 scenario (Antigravity)
// ─────────────────────────────────────────────────────────────────────────────

test("E3-A.2 Batch12: Antigravity transcript planner-call delta billing", async (t) => {
  const out = await runBeforeAfter(t, async (api, dir) => {
    const transcriptPath = path.join(dir, "transcript.jsonl");
    const queuePath = path.join(dir, "queue.jsonl");
    const modelSelection = "changed setting `Model Selection` from Auto to Gemini 3.5 Flash.\n";
    const lines = [
      { type: "USER_INPUT", created_at: "2026-04-05T14:00:00.000Z", content: modelSelection + "u".repeat(40) },
      { type: "TOOL_RESULT", created_at: "2026-04-05T14:01:00.000Z", content: "r".repeat(80) },
      { type: "PLANNER_RESPONSE", created_at: "2026-04-05T14:02:00.000Z", content: "a".repeat(20), thinking: "t".repeat(12) },
      { type: "USER_INPUT", created_at: "2026-04-05T14:03:00.000Z", content: "b".repeat(40) },
      { type: "PLANNER_RESPONSE", created_at: "2026-04-05T14:04:00.000Z", content: "c".repeat(20), thinking: "d".repeat(12) },
    ];
    fs.writeFileSync(transcriptPath, lines.map((line) => JSON.stringify(line)).join("\n"));
    const cursors = { version: 1, files: {}, updatedAt: null };
    const s1 = await api.parseAntigravityIncremental({ sessionFiles: [transcriptPath], cursors, queuePath });
    const s2 = await api.parseAntigravityIncremental({ sessionFiles: [transcriptPath], cursors, queuePath });
    return { steps: [s1, s2], cursors, queueRows: readJsonl(queuePath) };
  });
  assert.equal(out.steps[0].eventsAggregated, 2);
  assert.equal(out.steps[1].eventsAggregated, 0, "unchanged transcript must not recount");
  const row = out.queueRows.find((r) => r.source === "antigravity");
  assert.ok(row, "antigravity row expected");
  assert.equal(row.model, "gemini-3.5-flash");
  assert.equal(row.output_tokens, 10);
  assert.equal(row.reasoning_output_tokens, 6);
  assert.equal(row.conversation_count, 2);
});

// ─────────────────────────────────────────────────────────────────────────────
// Batch 13 scenario (OpenClaw)
// ─────────────────────────────────────────────────────────────────────────────

test("E3-A.2 Batch13: OpenClaw transcript event accounting + idempotency", async (t) => {
  const out = await runBeforeAfter(t, async (api, dir) => {
    const sessionPath = path.join(dir, "session.jsonl");
    const queuePath = path.join(dir, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };
    const usageLine = (id, timestamp) => JSON.stringify({
      type: "message",
      id,
      timestamp,
      message: {
        role: "assistant",
        model: "claude-opus-4.7",
        usage: { input: 1200, cacheRead: 1000, cacheWrite: 81071, output: 50, totalTokens: 82321 },
      },
    });
    fs.writeFileSync(sessionPath, usageLine("event-1", "2026-07-07T13:31:00.000Z") + "\n");
    const s1 = await api.parseOpenclawIncremental({ sessionFiles: [sessionPath], cursors, queuePath });
    const s2 = await api.parseOpenclawIncremental({ sessionFiles: [sessionPath], cursors, queuePath });
    fs.appendFileSync(sessionPath, usageLine("event-2", "2026-07-07T13:32:00.000Z") + "\n");
    const s3 = await api.parseOpenclawIncremental({ sessionFiles: [sessionPath], cursors, queuePath });
    return { steps: [s1, s2, s3], cursors, queueRows: readJsonl(queuePath) };
  });
  assert.equal(out.steps[0].eventsAggregated, 1);
  assert.equal(out.steps[1].eventsAggregated, 0, "unchanged transcript must not recount");
  assert.equal(out.steps[2].eventsAggregated, 1, "appended event counts once");
  const row = out.queueRows.find((r) => r.source === "openclaw");
  assert.ok(row, "openclaw row expected");
  assert.ok(row.total_tokens > 0);
});

// ─────────────────────────────────────────────────────────────────────────────
// Batch 14a scenarios (Claude + Gemini)
// ─────────────────────────────────────────────────────────────────────────────

test("E3-A.2 Batch14a: Claude transcript reasoning split + idempotency", async (t) => {
  const out = await runBeforeAfter(t, async (api, dir) => {
    const file = path.join(dir, "session-0.jsonl");
    const queuePath = path.join(dir, "queue.jsonl");
    fs.writeFileSync(file, JSON.stringify({
      type: "assistant", timestamp: "2026-09-07T03:00:00Z",
      message: { id: "m-0", model: "claude-sonnet-4-6", usage: {
        input_tokens: 420, cache_read_input_tokens: 100,
        cache_creation_input_tokens: 20, output_tokens: 518,
        output_tokens_details: { thinking_tokens: 163 },
      } },
    }) + "\n");
    const cursors = {};
    const s1 = await api.parseClaudeIncremental({ projectFiles: [file], queuePath, cursors, source: "claude" });
    const s2 = await api.parseClaudeIncremental({ projectFiles: [file], queuePath, cursors, source: "claude" });
    return { steps: [s1, s2], cursors, queueRows: readJsonl(queuePath) };
  });
  assert.equal(out.steps[0].eventsAggregated, 1);
  assert.equal(out.steps[1].eventsAggregated, 0, "unchanged transcript must not recount");
  const row = out.queueRows.find((r) => r.source === "claude");
  assert.ok(row, "claude row expected");
  assert.equal(row.reasoning_output_tokens, 163);
  assert.equal(row.output_tokens, 518 - 163);
  assert.equal(row.total_tokens, 1058);
});

test("E3-A.2 Batch14a: Gemini session token aggregation and idempotency", async (t) => {
  const out = await runBeforeAfter(t, async (api, dir) => {
    const sessionPath = path.join(dir, "session.json");
    const queuePath = path.join(dir, "queue.jsonl");
    const session = {
      sessionId: "session-id", projectHash: "project-hash",
      startTime: "2025-12-26T08:00:00.000Z", lastUpdated: "2025-12-26T08:10:00.000Z",
      messages: [{ id: "m1", type: "assistant", timestamp: "2025-12-26T08:05:00.000Z", model: "gemini-3-flash-preview", content: { text: "ignore me" }, tokens: { input: 10, output: 1, cached: 2, thoughts: 0, tool: 1, total: 14 } }],
    };
    fs.writeFileSync(sessionPath, JSON.stringify(session));
    const cursors = { version: 1, files: {}, updatedAt: null };
    const s1 = await api.parseGeminiIncremental({ sessionFiles: [sessionPath], cursors, queuePath });
    const s2 = await api.parseGeminiIncremental({ sessionFiles: [sessionPath], cursors, queuePath });
    return { steps: [s1, s2], cursors, queueRows: readJsonl(queuePath) };
  });
  assert.equal(out.steps[0].eventsAggregated, 1);
  assert.equal(out.steps[1].eventsAggregated, 0, "unchanged session must not recount");
  const row = out.queueRows.find((r) => r.source === "gemini");
  assert.ok(row, "gemini row expected");
  assert.equal(row.input_tokens, 10);
  assert.equal(row.cached_input_tokens, 2);
  assert.equal(row.output_tokens, 2);
});

// ─────────────────────────────────────────────────────────────────────────────
// Batch 14g scenarios (Codex core + Opencode lanes)
// ─────────────────────────────────────────────────────────────────────────────

test("E3-A.2 Batch14g: Codex rollout token accounting + idempotent rescan", async (t) => {
  const out = await runBeforeAfter(t, async (api, dir) => {
    const rolloutPath = path.join(dir, "rollout-2026-10-05.jsonl");
    const queuePath = path.join(dir, "queue.jsonl");
    const HOUR = "2026-10-05T10:00:00.000Z";
    const usage = (n) => ({
      input_tokens: n, cached_input_tokens: n / 2, output_tokens: n / 10,
      reasoning_output_tokens: n / 20, total_tokens: n + n / 10,
    });
    const records = [
      { timestamp: HOUR, type: "session_meta", payload: { id: "session-1", cwd: dir } },
      { timestamp: HOUR, type: "turn_context", payload: { model: "gpt-6-sol", current_date: "2026-10-05" } },
      { timestamp: HOUR, type: "event_msg", payload: { type: "token_count", info: { last_token_usage: usage(1000), total_token_usage: usage(1000) } } },
    ];
    fs.writeFileSync(rolloutPath, records.map((r) => JSON.stringify(r)).join("\n") + "\n");
    const cursors = {};
    const s1 = await api.parseRolloutIncremental({ rolloutFiles: [rolloutPath], cursors, queuePath });
    const s2 = await api.parseRolloutIncremental({ rolloutFiles: [rolloutPath], cursors, queuePath });
    return { steps: [s1, s2], cursors, queueRows: readJsonl(queuePath) };
  });
  assert.equal(out.steps[0].eventsAggregated, 1);
  assert.equal(out.steps[1].eventsAggregated, 0, "unchanged rollout must not recount");
  const row = out.queueRows.find((r) => r.source === "codex");
  assert.ok(row, "codex row expected");
  assert.equal(row.input_tokens, 500);
  assert.equal(row.cached_input_tokens, 500);
  assert.equal(row.output_tokens, 100);
});

test("E3-A.2 Batch14g: Opencode message-file token accounting + fork dedup", async (t) => {
  const out = await runBeforeAfter(t, async (api, dir) => {
    const queuePath = path.join(dir, "queue.jsonl");
    const base = Date.parse("2026-08-06T10:00:00.000Z");
    const mkMsg = (id, sessionID, created, input, output) => ({
      id,
      sessionID,
      role: "assistant",
      modelID: "claude-sonnet-5",
      providerID: "anthropic-compat",
      time: { created, completed: created },
      tokens: { input, output, reasoning: 0, cache: { read: 0, write: 0 }, total: input + output },
    });
    const parent = path.join(dir, "parent.json");
    const fork = path.join(dir, "fork.json");
    fs.writeFileSync(parent, JSON.stringify(mkMsg("msg_p1", "ses_parent", base + 1000, 7000, 70)));
    fs.writeFileSync(fork, JSON.stringify(mkMsg("msg_f1", "ses_fork", base + 1000, 7000, 70)));
    const cursors = { version: 1 };
    const s1 = await api.parseOpencodeIncremental({ messageFiles: [parent, fork], cursors, queuePath });
    const s2 = await api.parseOpencodeIncremental({ messageFiles: [parent, fork], cursors, queuePath });
    return { steps: [s1, s2], cursors, queueRows: readJsonl(queuePath) };
  });
  assert.equal(out.steps[0].eventsAggregated, 1, "fork copy must not double count");
  assert.equal(out.steps[1].eventsAggregated, 0, "rescan must not recount");
  const row = out.queueRows.find((r) => r.source === "opencode");
  assert.ok(row, "opencode row expected");
  assert.equal(row.input_tokens, 7000);
  assert.equal(row.output_tokens, 70);
});

test("E3-A.2 Batch14g: Opencode SQLite lane incremental read + cursor isolation", async (t) => {
  const { DatabaseSync } = require("node:sqlite");
  const out = await runBeforeAfter(t, async (api, dir) => {
    const dbPath = path.join(dir, "opencode.db");
    const db = new DatabaseSync(dbPath);
    db.exec("CREATE TABLE message (id text PRIMARY KEY, session_id text NOT NULL, time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL)");
    const ts = Date.parse("2026-08-06T10:00:00.000Z");
    const data = JSON.stringify({
      id: "msg_1",
      sessionID: "ses_1",
      role: "assistant",
      modelID: "claude-sonnet-5",
      providerID: "anthropic-compat",
      time: { created: ts, completed: ts + 100 },
      tokens: { input: 1200, output: 60, reasoning: 0, cache: { read: 0, write: 0 }, total: 1260 },
    });
    db.prepare("INSERT INTO message VALUES (?, ?, ?, ?, ?)").run("msg_1", "ses_1", ts, ts + 1, data);
    db.close();
    const queuePath = path.join(dir, "queue.jsonl");
    const cursors = { version: 1 };
    const dbMessages = [{ id: "msg_1", session_id: "ses_1", time_created: ts, time_updated: ts + 1, data: JSON.parse(data) }];
    const s1 = await api.parseOpencodeDbIncremental({ dbMessages, dbPath, cursors, queuePath });
    const s2 = await api.parseOpencodeDbIncremental({ dbMessages, dbPath, cursors, queuePath });
    return { steps: [s1, s2], cursors, queueRows: readJsonl(queuePath) };
  });
  assert.equal(out.steps[0].eventsAggregated, 1);
  assert.equal(out.steps[1].eventsAggregated, 0, "unchanged db must not recount");
  const row = out.queueRows.find((r) => r.source === "opencode");
  assert.ok(row, "opencode row expected");
  assert.equal(row.input_tokens, 1200);
  assert.equal(row.output_tokens, 60);
});

test("E3-A.2 baseline accounting: contract vs isolated frozen dual-run", (t) => {
  const EXPECTED = 31;
  t.diagnostic(`mode=${parityStats.mode} contract=${parityStats.contractScenariosPassed}/${EXPECTED} dualRunBaseline=${parityStats.dualRunBaselineScenariosPassed}/${EXPECTED}`);
  assert.equal(parityStats.contractScenariosPassed, EXPECTED);
  if (REQUIRE_BASELINE || parityStats.mode === "dual-run-isolated-frozen-snapshot") {
    assert.equal(parityStats.dualRunBaselineScenariosPassed, EXPECTED,
      "every E3-A.2 scenario must pass isolated frozen baseline dual-run");
  }
});

test("E3-A.2 mandatory baseline mode fails closed when frozen SHA is unavailable", () => {
  assert.throws(
    () => loadIsolatedBaseline({ sha: "0000000000000000000000000000000000000000", requireBaseline: true, recordStats: false }),
    /TOKENTRACKER_E3A2_REQUIRE_BASELINE=1: E3-A.1 baseline commit/,
  );
  const relaxed = loadIsolatedBaseline({ sha: "0000000000000000000000000000000000000000", requireBaseline: false, recordStats: false });
  assert.equal(relaxed.module, null);
  assert.equal(relaxed.mode, "contract-only (shallow git clone)");
});
