/**
 * Behavioral equivalence tests for TT-ENG-V1 E3-A extracted rollout adapters.
 *
 * Strictly distinguishes two verification levels (never conflated):
 *   1. Domain contract verification (always runs, 0 skipped): tokens, costs,
 *      cursors, dedup, incremental growth, queue/project queue writeback,
 *      failure recovery across all extracted adapters:
 *        Batch 1: goose, reasonix, muse, commandcode
 *        Batch 2: dsh, grok-build, droid
 *        Batch 3: omp/omo, pi/deepai-code/minimax-code, craft
 *   2. Isolated frozen baseline dual-run verification:
 *      Materializes the full frozen tree of pre-E3 main
 *      (04769e61740ac8f5b32ecc816784c65fa852b4e8: src/** + package.json)
 *      into an isolated tempdir via git archive so baseline require("./...")
 *      calls NEVER touch live workspace files.
 *      Set TOKENTRACKER_E3A_REQUIRE_BASELINE=1 to fail closed if the frozen
 *      baseline snapshot cannot be loaded (used for stage acceptance gates).
 */
"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const Module = require("node:module");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const test = require("node:test");
const zlib = require("node:zlib");

const refactoredRollout = require("../src/lib/rollout");

const REPO_ROOT = path.resolve(__dirname, "..");
const PRE_E3_MAIN_SHA = "04769e61740ac8f5b32ecc816784c65fa852b4e8";
const REQUIRE_BASELINE = process.env.TOKENTRACKER_E3A_REQUIRE_BASELINE === "1";

const parityStats = {
  contractScenariosPassed: 0,
  dualRunBaselineScenariosPassed: 0,
  mode: "uninitialized",
  snapshotDir: null,
};

let cachedBaselineState;
function getIsolatedPreE3Baseline() {
  if (cachedBaselineState !== undefined) return cachedBaselineState;

  let baselineAvailable = false;
  try {
    execFileSync(
      "git",
      ["cat-file", "-e", `${PRE_E3_MAIN_SHA}:src/lib/rollout.js`],
      { cwd: REPO_ROOT, stdio: "ignore" },
    );
    baselineAvailable = true;
  } catch (err) {
    if (REQUIRE_BASELINE) {
      throw new Error(
        `TOKENTRACKER_E3A_REQUIRE_BASELINE=1: pre-E3 baseline commit ${PRE_E3_MAIN_SHA} is unavailable in git history (${err?.message || "missing"})`,
      );
    }
    cachedBaselineState = { module: null, mode: "contract-only (shallow git clone)" };
    parityStats.mode = cachedBaselineState.mode;
    return cachedBaselineState;
  }

  if (baselineAvailable) {
    const snapDir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-e3a-snap-"));
    process.once("exit", () => {
      try { fs.rmSync(snapDir, { recursive: true, force: true }); } catch {}
    });
    const archive = execFileSync(
      "git",
      ["archive", "--format=tar", PRE_E3_MAIN_SHA, "src", "package.json"],
      { cwd: REPO_ROOT, maxBuffer: 32 * 1024 * 1024 },
    );
    execFileSync("tar", ["-xf", "-", "-C", snapDir], { input: archive });

    const rootNodeModules = path.join(REPO_ROOT, "node_modules");
    const snapNodeModules = path.join(snapDir, "node_modules");
    if (fs.existsSync(rootNodeModules) && !fs.existsSync(snapNodeModules)) {
      fs.symlinkSync(
        rootNodeModules,
        snapNodeModules,
        process.platform === "win32" ? "junction" : "dir",
      );
    }

    const snapRolloutPath = path.join(snapDir, "src", "lib", "rollout.js");
    const baselineMod = require(snapRolloutPath);

    // Guarantee zero accidental fallback to live workspace src/ files.
    const liveSrcPrefix = path.join(REPO_ROOT, "src") + path.sep;
    const snapSrcPrefix = path.join(snapDir, "src") + path.sep;
    const snapCacheEntries = Object.keys(require.cache).filter((k) => k.startsWith(snapSrcPrefix));
    assert.ok(snapCacheEntries.length >= 1, "expected isolated snapshot modules in require.cache");
    for (const snapKey of snapCacheEntries) {
      const m = require.cache[snapKey];
      for (const child of m?.children || []) {
        assert.equal(
          child.filename.startsWith(liveSrcPrefix),
          false,
          `isolated baseline ${snapKey} polluted by live workspace dependency ${child.filename}`,
        );
      }
    }

    cachedBaselineState = {
      module: baselineMod,
      mode: "dual-run-isolated-frozen-snapshot",
      snapshotDir: snapDir,
    };
    parityStats.mode = cachedBaselineState.mode;
    parityStats.snapshotDir = snapDir;
  }
  return cachedBaselineState;
}

function readJsonl(filePath) {
  if (!fs.existsSync(filePath)) return [];
  return fs
    .readFileSync(filePath, "utf8")
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line));
}

function normalizeForDiff(value, tmpDir) {
  const escaped = tmpDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const normalizedSlash = tmpDir.replace(/\\\\/g, "/").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const raw = JSON.stringify(value);
  const scrubbed = raw
    .replace(new RegExp(escaped, "g"), "<TMP>")
    .replace(new RegExp(normalizedSlash, "g"), "<TMP>")
    .replace(new RegExp(JSON.stringify(tmpDir).slice(1, -1).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g"), "<TMP>");
  return JSON.parse(scrubbed);
}

function scrubNonDeterministicFields(value) {
  const clone = JSON.parse(JSON.stringify(value));
  function walk(node) {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      node.forEach(walk);
      return;
    }
    for (const [k, v] of Object.entries(node)) {
      if (k === "checkedAt" || k === "mtimeMs" || k === "lastDbMtimeMs" || k === "configMtimeMs" || k === "lastSeenAt" || k === "ino" || k === "inode") {
        if (typeof v === "number") node[k] = "<NUM>";
      } else if (k === "updatedAt" || k === "updated_at" || k === "appliedAt") {
        if (typeof v === "string") node[k] = "<ISO>";
      } else if (k === "repo_root_hash") {
        if (typeof v === "string") node[k] = "<HASH>";
      } else {
        walk(v);
      }
    }
  }
  walk(clone);
  return clone;
}

function makePublicRepoResolver(projectKey) {
  return async ({ projectRef }) => ({
    status: "public_verified",
    projectKey,
    projectRef,
  });
}

function createGitRepo(dir, repoSlug) {
  fs.mkdirSync(path.join(dir, ".git"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, ".git", "config"),
    `[remote "origin"]\n\turl = https://github.com/${repoSlug}.git\n`,
    "utf8",
  );
}

async function runBeforeAfter(t, scenarioFn) {
  const refDir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-e3a-r-"));
  t.after(() => fs.rmSync(refDir, { recursive: true, force: true }));
  const refOut = await scenarioFn(refactoredRollout, refDir);

  const baselineState = getIsolatedPreE3Baseline();
  if (baselineState.module) {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-e3a-b-"));
    t.after(() => fs.rmSync(baseDir, { recursive: true, force: true }));
    const baseOut = await scenarioFn(baselineState.module, baseDir);
    assert.deepStrictEqual(
      scrubNonDeterministicFields(normalizeForDiff(refOut, refDir)),
      scrubNonDeterministicFields(normalizeForDiff(baseOut, baseDir)),
      "refactored adapter behavior diverged from isolated frozen pre-E3 baseline",
    );
    parityStats.dualRunBaselineScenariosPassed += 1;
  }
  parityStats.contractScenariosPassed += 1;
  return refOut;
}

test("E3-A behavioral parity: goose cumulative deltas, reasoning split, idempotency", async (t) => {
  const out = await runBeforeAfter(t, async (api, dir) => {
    const dbPath = path.join(dir, "sessions.db");
    const queuePath = path.join(dir, "queue.jsonl");
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        model_config_json TEXT,
        provider_name TEXT,
        created_at TEXT NOT NULL,
        total_tokens INTEGER,
        input_tokens INTEGER,
        output_tokens INTEGER,
        accumulated_total_tokens INTEGER,
        accumulated_input_tokens INTEGER,
        accumulated_output_tokens INTEGER
      );
    `);
    db.prepare(
      "INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run("g1", '{"model_name":"claude-sonnet-4-5"}', "anthropic", "2026-05-21T14:30:00Z", 200, 100, 80, 1500, 1000, 400);
    db.close();

    const cursors = {};
    const step1 = await api.parseGooseIncremental({ dbPath, cursors, queuePath });
    const step2 = await api.parseGooseIncremental({ dbPath, cursors, queuePath });

    const db2 = new DatabaseSync(dbPath);
    db2.prepare("UPDATE sessions SET accumulated_total_tokens = ?, accumulated_input_tokens = ?, accumulated_output_tokens = ? WHERE id = ?")
      .run(2100, 1400, 550, "g1");
    db2.close();

    const step3 = await api.parseGooseIncremental({ dbPath, cursors, queuePath });
    return {
      steps: [step1, step2, step3],
      cursors,
      queueRows: readJsonl(queuePath),
    };
  });

  assert.equal(out.steps[0].bucketsQueued, 1);
  assert.equal(out.steps[1].bucketsQueued, 0);
  assert.equal(out.steps[2].bucketsQueued, 1);
  const last = out.queueRows.at(-1);
  assert.equal(last.source, "goose");
  assert.equal(last.model, "claude-sonnet-4-5");
  assert.equal(last.input_tokens, 1400);
  assert.equal(last.output_tokens, 550);
  assert.equal(last.reasoning_output_tokens, 150);
  assert.equal(last.total_tokens, 2100);
});

test("E3-A behavioral parity: reasonix cache/reasoning accounting and incremental growth", async (t) => {
  const out = await runBeforeAfter(t, async (api, dir) => {
    const sessionsDir = path.join(dir, ".reasonix", "projects", "p1", "sessions");
    fs.mkdirSync(sessionsDir, { recursive: true });
    const base = path.join(sessionsDir, "r1.jsonl");
    const telemetryPath = `${base}.telemetry.json`;
    const metaPath = `${base}.meta`;
    fs.writeFileSync(metaPath, JSON.stringify({ id: "r1", model: "vendor/deepseek-reasoner", updated_at: "2026-08-12T03:12:00Z" }));
    fs.writeFileSync(telemetryPath, JSON.stringify({
      version: 2,
      usage: { promptTokens: 1000, cacheHitTokens: 800, cacheMissTokens: 200, cacheWriteTokens: 60, completionTokens: 300, reasoningTokens: 120, requestCount: 2 },
    }));

    const queuePath = path.join(dir, "queue.jsonl");
    const cursors = {};
    const step1 = await api.parseReasonixIncremental({ telemetryFiles: [telemetryPath], cursors, queuePath });
    const step2 = await api.parseReasonixIncremental({ telemetryFiles: [telemetryPath], cursors, queuePath });

    fs.writeFileSync(telemetryPath, JSON.stringify({
      version: 2,
      usage: { promptTokens: 1500, cacheHitTokens: 1100, cacheMissTokens: 400, cacheWriteTokens: 100, completionTokens: 450, reasoningTokens: 180, requestCount: 3 },
    }));
    const step3 = await api.parseReasonixIncremental({ telemetryFiles: [telemetryPath], cursors, queuePath });
    return { steps: [step1, step2, step3], cursors, queueRows: readJsonl(queuePath) };
  });

  assert.equal(out.steps[0].bucketsQueued, 1);
  assert.equal(out.steps[1].bucketsQueued, 0);
  assert.equal(out.steps[2].bucketsQueued, 1);
  const last = out.queueRows.at(-1);
  assert.equal(last.source, "reasonix");
  assert.equal(last.model, "deepseek-reasoner");
  assert.equal(last.input_tokens, 300);
  assert.equal(last.cached_input_tokens, 1100);
  assert.equal(last.cache_creation_input_tokens, 100);
  assert.equal(last.output_tokens, 270);
  assert.equal(last.reasoning_output_tokens, 180);
  assert.equal(last.total_tokens, 1950);
  assert.equal(last.conversation_count, 3);
});

test("E3-A behavioral parity: muse cache/reasoning split, non-LLM skip, trailing line tolerance", async (t) => {
  const T0_US = Date.parse("2026-10-13T14:35:00Z") * 1000;
  const modelRec = {
    schema_version: 1,
    id: "m1",
    stream: { kind: "session", id: "s1" },
    sequence: 1,
    recorded_at: T0_US,
    record_type: "event",
    payload_type: "run.model.configured",
    payload: { kind: "run_model", record: { run_stream: { kind: "run", id: "run-1" }, model_id: "muse-wonder-full-1.0" } },
  };
  const usageRec = (id, qty, family = "provider") => ({
    schema_version: 1,
    id,
    stream: { kind: "session", id: "s1" },
    sequence: 2,
    recorded_at: T0_US,
    record_type: "event",
    payload_type: "runtime.session",
    payload: {
      kind: "run",
      run_id: "run-1",
      event: {
        kind: "goal_usage_attribution",
        record: { usage_id: id, usage_family: family, quantity: { unit: "tokens", reported: true, main_llm_steps: 1, ...qty } },
      },
    },
  });

  const out = await runBeforeAfter(t, async (api, dir) => {
    const sessDir = path.join(dir, ".local", "share", "muse", "sessions", "2026", "10", "13", "s1");
    fs.mkdirSync(sessDir, { recursive: true });
    const filePath = path.join(sessDir, "session.jsonl");
    fs.writeFileSync(
      filePath,
      [
        JSON.stringify(modelRec),
        JSON.stringify(usageRec("u1", { input_tokens: 1000, cached_tokens: 900, output_tokens: 50, reasoning_tokens: 20 })),
        JSON.stringify(usageRec("u2", { input_tokens: 99, output_tokens: 99 }, "tool")),
        '{"partial_corrupt_tail": ',
      ].join("\n"),
    );
    const queuePath = path.join(dir, "queue.jsonl");
    const env = { HOME: dir, XDG_CONFIG_HOME: path.join(dir, ".config") };
    const cursors = {};
    const step1 = await api.parseMuseIncremental({ cursors, queuePath, env });

    // Replace broken tail with valid second usage record.
    fs.writeFileSync(
      filePath,
      [
        JSON.stringify(modelRec),
        JSON.stringify(usageRec("u1", { input_tokens: 1000, cached_tokens: 900, output_tokens: 50, reasoning_tokens: 20 })),
        JSON.stringify(usageRec("u2", { input_tokens: 99, output_tokens: 99 }, "tool")),
        JSON.stringify(usageRec("u3", { input_tokens: 300, cached_tokens: 100, output_tokens: 40, reasoning_tokens: 10 })),
      ].join("\n") + "\n",
    );
    const step2 = await api.parseMuseIncremental({ cursors, queuePath, env });
    return { steps: [step1, step2], cursors, queueRows: readJsonl(queuePath) };
  });

  assert.equal(out.steps[0].eventsAggregated, 1);
  assert.equal(out.steps[1].eventsAggregated, 1);
  const last = out.queueRows.at(-1);
  assert.equal(last.source, "muse");
  assert.equal(last.model, "muse-wonder-full-1.0");
  assert.equal(last.input_tokens, 300);
  assert.equal(last.cached_input_tokens, 1000);
  assert.equal(last.output_tokens, 90);
  assert.equal(last.reasoning_output_tokens, 30);
  assert.equal(last.total_tokens, 1390);
});

test("E3-A behavioral parity: commandcode cache subtraction, zero cost sentinel, clone dedup, project queue", async (t) => {
  const T0 = "2026-05-01T12:00:00.000Z";
  const out = await runBeforeAfter(t, async (api, dir) => {
    const repoDir = path.join(dir, "repo");
    createGitRepo(repoDir, "example/cmd-project");
    const home = path.join(dir, ".commandcode");
    const pA = path.join(home, "projects", "slug-a");
    const pB = path.join(home, "projects", "slug-b");
    fs.mkdirSync(pA, { recursive: true });
    fs.mkdirSync(pB, { recursive: true });

    const hdr = JSON.stringify({ type: "session", version: 3, id: "s1", timestamp: T0, cwd: repoDir });
    const m1 = JSON.stringify({
      type: "message",
      id: "msg-1",
      parentId: "p0",
      timestamp: T0,
      usage: { inputTokens: 1000, outputTokens: 100, cacheReadTokens: 600, cacheWriteTokens: 150, costUsd: 0.42 },
      model: "deepseek/deepseek-v4.1-flash",
      effort: "max",
      message: { role: "assistant" },
    });
    const fileA = path.join(pA, "s1.jsonl");
    const fileB = path.join(pB, "s1-clone.jsonl");
    fs.writeFileSync(fileA, hdr + "\n" + m1 + "\n");
    fs.writeFileSync(fileB, hdr + "\n" + m1 + "\n"); // cloned duplicate record

    const queuePath = path.join(dir, "queue.jsonl");
    const projectQueuePath = path.join(dir, "project.queue.jsonl");
    const cursors = {};
    const resolver = makePublicRepoResolver("example/cmd-project");
    const step1 = await api.parseCommandCodeIncremental({
      sessionFiles: [fileA, fileB],
      cursors,
      queuePath,
      projectQueuePath,
      publicRepoResolver: resolver,
    });
    const step2 = await api.parseCommandCodeIncremental({
      sessionFiles: [fileA, fileB],
      cursors,
      queuePath,
      projectQueuePath,
      publicRepoResolver: resolver,
    });
    return {
      steps: [step1, step2],
      cursors,
      queueRows: readJsonl(queuePath),
      projectQueueRows: readJsonl(projectQueuePath),
    };
  });

  assert.equal(out.steps[0].bucketsQueued, 1);
  assert.equal(out.steps[0].projectBucketsQueued, 1);
  assert.equal(out.steps[1].bucketsQueued, 0);
  const row = out.queueRows[0];
  assert.equal(row.source, "command-code");
  assert.equal(row.model, "deepseek-v4.1-flash");
  assert.equal(row.input_tokens, 250);
  assert.equal(row.cached_input_tokens, 600);
  assert.equal(row.cache_creation_input_tokens, 150);
  assert.equal(row.output_tokens, 100);
  assert.equal(row.total_tokens, 1100);
  assert.ok(!row.reported_cost_usd || row.reported_cost_usd === 0);
  assert.equal(out.projectQueueRows.length, 1);
  assert.equal(out.projectQueueRows[0].project_key, "example/cmd-project");
});

test("E3-A behavioral parity: dsh zstd + partial line guard + append + queue failure recovery", async (t) => {
  const T0 = Date.parse("2026-05-01T12:00:00Z");
  const out = await runBeforeAfter(t, async (api, dir) => {
    const repoDir = path.join(dir, "proj");
    createGitRepo(repoDir, "example/dsh-proj");
    const sessDir = path.join(dir, ".dsh", "sessions", "--proj--", "sess-1");
    fs.mkdirSync(sessDir, { recursive: true });
    const logPath = path.join(sessDir, "session.v3.jsonl");

    const hLine = JSON.stringify({ type: "session", version: 3, id: "sess-1", createdAt: T0, cwd: repoDir });
    const rLine = JSON.stringify({ type: "request/header", seq: 1, time: T0, data: { header: { config: { model: "deepseek/deepseek-v4-pro" } } } });
    const a1 = JSON.stringify({
      type: "assistant/message",
      seq: 2,
      time: T0,
      data: {
        message: { role: "assistant", id: "a1", source: { model: "deepseek-v4-pro" } },
        usage: { inputTokens: 500, outputTokens: 120, cacheReadTokens: 200, cacheWriteTokens: 50, reasoningTokens: 40 },
      },
    });
    fs.writeFileSync(logPath, [hLine, rLine, a1, '{"incomplete": '].join("\n"));

    const cursors = {};
    const queuePath = path.join(dir, "queue.jsonl");
    const projectQueuePath = path.join(dir, "project.queue.jsonl");
    const resolver = makePublicRepoResolver("example/dsh-proj");

    const step1 = await api.parseDshIncremental({
      sessionFiles: [logPath],
      cursors,
      queuePath,
      projectQueuePath,
      publicRepoResolver: resolver,
    });

    // Queue write failure (queuePath is an existing directory) must leave cursor unchanged and recover cleanly.
    const badQueueDir = path.join(dir, "blocked-dir-queue");
    fs.mkdirSync(badQueueDir, { recursive: true });
    const dshCursorBeforeFail = JSON.stringify(cursors.dsh);
    const cursorsSnapshotBeforeFail = JSON.stringify(cursors);
    const a2 = JSON.stringify({
      type: "assistant/message",
      seq: 3,
      time: T0,
      data: {
        message: { role: "assistant", id: "a2", source: { model: "deepseek-v4-pro" } },
        usage: { inputTokens: 100, outputTokens: 30, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 10 },
      },
    });
    fs.writeFileSync(logPath, [hLine, rLine, a1, a2].join("\n") + "\n");

    let failedWriteThrew = false;
    try {
      await api.parseDshIncremental({
        sessionFiles: [logPath],
        cursors,
        queuePath: badQueueDir,
        projectQueuePath,
        publicRepoResolver: resolver,
      });
    } catch {
      failedWriteThrew = true;
    }
    assert.equal(failedWriteThrew, true);
    assert.equal(JSON.stringify(cursors.dsh), dshCursorBeforeFail, "dsh cursor ledger must stay unchanged on queue write failure");
    // Simulate production sync reload from persisted cursor snapshot after aborted sync.
    const recoveredCursors = JSON.parse(cursorsSnapshotBeforeFail);

    const step3 = await api.parseDshIncremental({
      sessionFiles: [logPath],
      cursors: recoveredCursors,
      queuePath,
      projectQueuePath,
      publicRepoResolver: resolver,
    });

    // Also test zstd concatenated-frame decode helper parity.
    const zstBuf = Buffer.concat([zlib.zstdCompressSync(Buffer.from("alpha\n")), zlib.zstdCompressSync(Buffer.from("beta\n"))]);
    const zstPath = path.join(dir, "sample.jsonl.zstd");
    fs.writeFileSync(zstPath, zstBuf);
    const decoded = await api.readDshSessionText(zstPath);

    return {
      steps: [step1, step3],
      decodedText: decoded,
      failedCursors: cursors,
      cursors: recoveredCursors,
      queueRows: readJsonl(queuePath),
      projectQueueRows: readJsonl(projectQueuePath),
    };
  });

  assert.equal(out.steps[0].bucketsQueued, 1);
  assert.equal(out.steps[1].bucketsQueued, 1);
  assert.equal(out.decodedText, "alpha\nbeta\n");
  const last = out.queueRows.at(-1);
  assert.equal(last.source, "dsh");
  assert.equal(last.model, "deepseek-v4-pro");
  assert.equal(last.input_tokens, 600);
  assert.equal(last.cached_input_tokens, 200);
  assert.equal(last.cache_creation_input_tokens, 50);
  assert.equal(last.output_tokens, 150);
  assert.equal(last.reasoning_output_tokens, 50);
  assert.equal(last.total_tokens, 1050);
  assert.equal(out.projectQueueRows.at(-1).project_key, "example/dsh-proj");
});

test("E3-A behavioral parity: grok-build turn usage, append growth, idempotency, project queue", async (t) => {
  const out = await runBeforeAfter(t, async (api, dir) => {
    const repoDir = path.join(dir, "grok-repo");
    createGitRepo(repoDir, "example/grok-proj");
    const sessDir = path.join(dir, "sessions", "encoded-cwd", "gs1");
    fs.mkdirSync(sessDir, { recursive: true });
    const tsMs = Date.UTC(2026, 6, 18, 10, 5, 0);
    const makeTurn = (id, input, cached, output, reasoning) => JSON.stringify({
      timestamp: Math.floor(tsMs / 1000),
      method: "session/update",
      params: {
        sessionId: "gs1",
        update: {
          sessionUpdate: "turn_completed",
          prompt_id: id,
          stop_reason: "end_turn",
          usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: output, reasoning_output_tokens: reasoning, cost_usd_ticks: 250000000 },
        },
        _meta: { totalTokens: 10_000, eventId: `gs1-${id}`, agentTimestampMs: tsMs },
      },
    });
    fs.writeFileSync(path.join(sessDir, "updates.jsonl"), makeTurn("p1", 500, 100, 80, 20) + "\n");
    fs.writeFileSync(path.join(sessDir, "signals.json"), JSON.stringify({
      primaryModelId: "grok-4.20",
      modelsUsed: ["grok-4.20"],
      assistantMessageCount: 1,
      contextTokensUsed: 10_000,
      lastActiveAt: "2026-07-18T10:05:00.000Z",
    }));
    fs.writeFileSync(path.join(sessDir, "summary.json"), JSON.stringify({ updated_at: "2026-07-18T10:05:00.000Z", info: { cwd: repoDir } }));

    const queuePath = path.join(dir, "queue.jsonl");
    const projectQueuePath = path.join(dir, "project.queue.jsonl");
    const cursors = {};
    const resolver = makePublicRepoResolver("example/grok-proj");
    const sessions = api.resolveGrokBuildSessions({ TOKENTRACKER_GROK_HOME: dir, GROK_HOME: dir });

    const step1 = await api.parseGrokBuildIncremental({
      sessions,
      cursors,
      queuePath,
      projectQueuePath,
      publicRepoResolver: resolver,
    });
    const step2 = await api.parseGrokBuildIncremental({
      sessions,
      cursors,
      queuePath,
      projectQueuePath,
      publicRepoResolver: resolver,
    });

    fs.appendFileSync(path.join(sessDir, "updates.jsonl"), makeTurn("p2", 200, 50, 40, 10) + "\n");
    const step3 = await api.parseGrokBuildIncremental({
      sessions,
      cursors,
      queuePath,
      projectQueuePath,
      publicRepoResolver: resolver,
    });

    return { steps: [step1, step2, step3], cursors, queueRows: readJsonl(queuePath), projectQueueRows: readJsonl(projectQueuePath) };
  });

  assert.equal(out.steps[0].bucketsQueued, 1);
  assert.equal(out.steps[1].bucketsQueued, 0);
  assert.equal(out.steps[2].bucketsQueued, 1);
  const last = out.queueRows.at(-1);
  assert.equal(last.source, "grok");
  assert.equal(last.model, "grok-4.20");
  assert.equal(last.input_tokens, 700);
  assert.equal(last.cached_input_tokens, 150);
  assert.equal(last.output_tokens, 90);
  assert.equal(last.reasoning_output_tokens, 30);
  assert.ok(Math.abs(last.total_cost_usd - 0.05) < 1e-9);
  assert.equal(out.projectQueueRows.at(-1).project_key, "example/grok-proj");
});

test("E3-A behavioral parity: droid wrapper normalization, cumulative growth, transient zero-sum guard, project queue", async (t) => {
  const T0 = Date.UTC(2026, 4, 21, 14, 10, 0);
  const out = await runBeforeAfter(t, async (api, dir) => {
    const repoDir = path.join(dir, "droid-repo");
    createGitRepo(repoDir, "example/droid-proj");
    const sessionsDir = path.join(dir, ".factory", "sessions", "proj-slug");
    fs.mkdirSync(sessionsDir, { recursive: true });
    const settingsPath = path.join(sessionsDir, "d1.settings.json");
    const sidecarPath = path.join(sessionsDir, "d1.jsonl");
    fs.writeFileSync(sidecarPath, JSON.stringify({ type: "session_start", cwd: repoDir }) + "\n");

    const writeSettings = (usage, mtimeOffset = 0) => {
      fs.writeFileSync(settingsPath, JSON.stringify({
        model: "custom:GLM-5.1-[Proxy]-0",
        providerLock: "anthropic",
        tokenUsage: usage,
      }));
      const ts = (T0 + mtimeOffset) / 1000;
      fs.utimesSync(settingsPath, ts, ts);
    };

    writeSettings({ inputTokens: 1000, outputTokens: 200, cacheCreationTokens: 50, cacheReadTokens: 300, thinkingTokens: 80 }, 0);
    const queuePath = path.join(dir, "queue.jsonl");
    const projectQueuePath = path.join(dir, "project.queue.jsonl");
    const cursors = {};
    const resolver = makePublicRepoResolver("example/droid-proj");

    const step1 = await api.parseDroidIncremental({
      settingsFiles: api.listDroidSettingsFiles({ DROID_SESSIONS_DIR: path.join(dir, ".factory", "sessions") }),
      cursors,
      queuePath,
      projectQueuePath,
      publicRepoResolver: resolver,
    });

    // Transient zero snapshot must preserve prior cursor without re-emitting history.
    writeSettings({ inputTokens: 0, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0, thinkingTokens: 0 }, 1000);
    const step2 = await api.parseDroidIncremental({
      settingsFiles: api.listDroidSettingsFiles({ DROID_SESSIONS_DIR: path.join(dir, ".factory", "sessions") }),
      cursors,
      queuePath,
      projectQueuePath,
      publicRepoResolver: resolver,
    });

    // Growth resumes cleanly on top of previous high-water mark.
    writeSettings({ inputTokens: 1300, outputTokens: 260, cacheCreationTokens: 50, cacheReadTokens: 350, thinkingTokens: 100 }, 2000);
    const step3 = await api.parseDroidIncremental({
      settingsFiles: api.listDroidSettingsFiles({ DROID_SESSIONS_DIR: path.join(dir, ".factory", "sessions") }),
      cursors,
      queuePath,
      projectQueuePath,
      publicRepoResolver: resolver,
    });

    return { steps: [step1, step2, step3], cursors, queueRows: readJsonl(queuePath), projectQueueRows: readJsonl(projectQueuePath) };
  });

  assert.equal(out.steps[0].bucketsQueued, 1);
  assert.equal(out.steps[1].bucketsQueued, 0);
  assert.equal(out.steps[2].bucketsQueued, 1);
  const last = out.queueRows.at(-1);
  assert.equal(last.source, "droid");
  assert.equal(last.model, "glm-5-1-0");
  assert.equal(last.input_tokens, 1300);
  assert.equal(last.output_tokens, 260);
  assert.equal(last.cache_creation_input_tokens, 50);
  assert.equal(last.cached_input_tokens, 350);
  assert.equal(last.reasoning_output_tokens, 100);
  assert.equal(last.total_tokens, 2060);
  assert.equal(out.projectQueueRows.at(-1).project_key, "example/droid-proj");
});

test("E3-A behavioral parity: omp vs omo reasoning field & subagent/timestamp/append parity", async (t) => {
  const T0 = Date.UTC(2026, 7, 27, 23, 28, 16);
  const makeMsg = ({ id, reasoningKey, reasoningVal, ts = T0 }) => JSON.stringify({
    type: "message",
    id,
    parentId: "p0",
    timestamp: new Date(ts).toISOString(),
    message: {
      role: "assistant",
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      usage: { input: 1000, output: 200, cacheRead: 300, cacheWrite: 50, [reasoningKey]: reasoningVal, totalTokens: 1550 },
      timestamp: ts,
    },
  });

  const out = await runBeforeAfter(t, async (api, dir) => {
    const repoDir = path.join(dir, "omp-repo");
    createGitRepo(repoDir, "example/omp-proj");
    const hdr = JSON.stringify({ type: "session", version: 3, id: "s1", timestamp: new Date(T0).toISOString(), cwd: repoDir });

    const ompMain = path.join(dir, ".omp", "agent", "sessions", "--repo--", "main.jsonl");
    const ompSub = path.join(dir, ".omp", "agent", "sessions", "--repo--", "main", "agent.jsonl");
    fs.mkdirSync(path.dirname(ompSub), { recursive: true });
    // Include invalid small placeholder msg.timestamp (fallbacks to ISO entry timestamp)
    fs.writeFileSync(ompMain, [hdr, makeMsg({ id: "m1", reasoningKey: "reasoningTokens", reasoningVal: 40 })].join("\n") + "\n");
    fs.writeFileSync(ompSub, [hdr, makeMsg({ id: "sub1", reasoningKey: "reasoning", reasoningVal: 99 })].join("\n") + "\n");

    const omoMain = path.join(dir, ".omo", "agent", "sessions", "--repo--", "main.jsonl");
    fs.mkdirSync(path.dirname(omoMain), { recursive: true });
    fs.writeFileSync(omoMain, [hdr, makeMsg({ id: "o1", reasoningKey: "reasoning", reasoningVal: 60 })].join("\n") + "\n");

    const queuePath = path.join(dir, "queue.jsonl");
    const projectQueuePath = path.join(dir, "project.queue.jsonl");
    const cursors = {};
    const resolver = makePublicRepoResolver("example/omp-proj");

    const omp1 = await api.parseOmpIncremental({
      sessionFiles: [ompMain],
      subagentFiles: [ompSub],
      cursors,
      queuePath,
      projectQueuePath,
      publicRepoResolver: resolver,
    });
    const omo1 = await api.parseOmoIncremental({
      sessionFiles: [omoMain],
      subagentFiles: [],
      cursors,
      queuePath,
      projectQueuePath,
      publicRepoResolver: resolver,
    });
    const omp2 = await api.parseOmpIncremental({
      sessionFiles: [ompMain],
      subagentFiles: [ompSub],
      cursors,
      queuePath,
      projectQueuePath,
      publicRepoResolver: resolver,
    });

    fs.appendFileSync(ompMain, makeMsg({ id: "m2", reasoningKey: "reasoningTokens", reasoningVal: 25 }) + "\n");
    const omp3 = await api.parseOmpIncremental({
      sessionFiles: [ompMain],
      subagentFiles: [ompSub],
      cursors,
      queuePath,
      projectQueuePath,
      publicRepoResolver: resolver,
    });

    return {
      steps: [omp1, omo1, omp2, omp3],
      cursors,
      queueRows: readJsonl(queuePath),
      projectQueueRows: readJsonl(projectQueuePath),
    };
  });

  assert.equal(out.steps[0].bucketsQueued, 1);
  assert.equal(out.steps[1].bucketsQueued, 1);
  assert.equal(out.steps[2].bucketsQueued, 0);
  assert.equal(out.steps[3].bucketsQueued, 1);
  const ompLast = out.queueRows.filter((r) => r.source === "omp").at(-1);
  const omoLast = out.queueRows.filter((r) => r.source === "omo").at(-1);
  // omp ignores subagent's `reasoning` spelling, counts m1 (40) + m2 (25) = 65 reasoningTokens
  assert.equal(ompLast.reasoning_output_tokens, 65);
  assert.equal(ompLast.output_tokens, 600);
  // omo counts `reasoning` = 60 as subset of output (200) with totalTokens preserved (1550)
  assert.equal(omoLast.reasoning_output_tokens, 60);
  assert.equal(omoLast.output_tokens, 200);
  assert.equal(omoLast.total_tokens, 1550);
  assert.ok(out.projectQueueRows.some((r) => r.source === "omp" && r.project_key === "example/omp-proj"));
});

test("E3-A behavioral parity: pi partial line tolerance, multi-provider split, deepai isolation", async (t) => {
  const T0 = Date.UTC(2026, 8, 12, 10);
  const piLine = (id, provider, input) => JSON.stringify({
    type: "message",
    id,
    message: {
      role: "assistant",
      provider,
      model: "claude-sonnet-4-6",
      timestamp: T0,
      usage: { input, output: 20, cacheRead: 30, cacheWrite: 10, totalTokens: input + 60 },
    },
  });

  const out = await runBeforeAfter(t, async (api, dir) => {
    const repoDir = path.join(dir, "pi-repo");
    createGitRepo(repoDir, "example/pi-proj");
    const piFile = path.join(dir, ".pi", "agent", "sessions", "--p--", "s1.jsonl");
    fs.mkdirSync(path.dirname(piFile), { recursive: true });
    const hdr = JSON.stringify({ type: "session", id: "s1", cwd: repoDir });
    const tornTail = piLine("p2", "github-copilot", 300);
    fs.writeFileSync(piFile, [hdr, piLine("p1", "anthropic", 100), tornTail.slice(0, -5)].join("\n"));

    const deepaiFile = path.join(dir, ".deepai-code", "userdata", "deepai", "pi", "default", "sessions", "--p--", "s1.jsonl");
    fs.mkdirSync(path.dirname(deepaiFile), { recursive: true });
    fs.writeFileSync(deepaiFile, [hdr, piLine("p1", "deepai", 250)].join("\n") + "\n");

    const queuePath = path.join(dir, "queue.jsonl");
    const projectQueuePath = path.join(dir, "project.queue.jsonl");
    const cursors = {};
    const resolver = makePublicRepoResolver("example/pi-proj");

    const s1 = await api.parsePiIncremental({ sessionFiles: [piFile], cursors, queuePath, projectQueuePath, publicRepoResolver: resolver });
    // Complete the torn final line cleanly.
    fs.writeFileSync(piFile, [hdr, piLine("p1", "anthropic", 100), tornTail].join("\n") + "\n");
    const s2 = await api.parsePiIncremental({ sessionFiles: [piFile], cursors, queuePath, projectQueuePath, publicRepoResolver: resolver });
    // deepai-code must retain independent seenIds cursor even when message id "p1" matches pi.
    const d1 = await api.parseDeepaiCodeIncremental({ sessionFiles: [deepaiFile], cursors, queuePath, projectQueuePath, publicRepoResolver: resolver });

    return { steps: [s1, s2, d1], cursors, queueRows: readJsonl(queuePath), projectQueueRows: readJsonl(projectQueuePath) };
  });

  assert.equal(out.steps[0].eventsAggregated, 1);
  assert.equal(out.steps[1].eventsAggregated, 1);
  assert.equal(out.steps[2].eventsAggregated, 1);
  assert.equal(out.queueRows.find((r) => r.source === "pi-anthropic").total_tokens, 160);
  assert.equal(out.queueRows.find((r) => r.source === "pi-github-copilot").total_tokens, 360);
  assert.equal(out.queueRows.find((r) => r.source === "deepai").total_tokens, 310);
});

test("E3-A behavioral parity: minimax-code discovery, dedup, and append growth", async (t) => {
  const T0 = Date.UTC(2026, 9, 1, 8, 15, 0);
  const mmLine = (id, input) => JSON.stringify({
    message_id: id,
    turn_id: `turn-${id}`,
    message: {
      role: "assistant",
      model: "MiniMax-M2.7",
      provider: "minimax",
      timestamp: T0,
      usage: { input, output: 50, cacheRead: 20, cacheWrite: 0, totalTokens: input + 70 },
    },
  });

  const out = await runBeforeAfter(t, async (api, dir) => {
    const home = path.join(dir, ".minimax");
    const sessDir = path.join(home, "v2", "sessions", "2026", "10", "01", "conv-1");
    fs.mkdirSync(sessDir, { recursive: true });
    const msgFile = path.join(sessDir, "messages.jsonl");
    fs.writeFileSync(msgFile, mmLine("mm1", 200) + "\n");
    const env = { HOME: dir, TOKENTRACKER_MINIMAX_HOME: home };
    const files = api.resolveMinimaxCodeSessionFiles(env);
    const queuePath = path.join(dir, "queue.jsonl");
    const cursors = {};
    const s1 = await api.parseMinimaxCodeIncremental({ sessionFiles: files, cursors, queuePath });
    const s2 = await api.parseMinimaxCodeIncremental({ sessionFiles: files, cursors, queuePath });
    fs.appendFileSync(msgFile, mmLine("mm2", 100) + "\n");
    const s3 = await api.parseMinimaxCodeIncremental({ sessionFiles: files, cursors, queuePath });
    return { steps: [s1, s2, s3], cursors, queueRows: readJsonl(queuePath) };
  });

  assert.equal(out.steps[0].eventsAggregated, 1);
  assert.equal(out.steps[1].eventsAggregated, 0);
  assert.equal(out.steps[2].eventsAggregated, 1);
  const last = out.queueRows.at(-1);
  assert.equal(last.source, "minimax-code");
  assert.equal(last.input_tokens, 300);
  assert.equal(last.total_tokens, 440);
});

test("E3-A behavioral parity: craft multi-workspace discovery & snapshot rewrite delta", async (t) => {
  const T0 = 1745003600000;
  const out = await runBeforeAfter(t, async (api, dir) => {
    const cfgDir = path.join(dir, ".craft-agent");
    const customWs = path.join(dir, "custom-workspace");
    const sessDir = path.join(customWs, "sessions", "260430-swift");
    fs.mkdirSync(cfgDir, { recursive: true });
    fs.mkdirSync(sessDir, { recursive: true });
    fs.writeFileSync(path.join(cfgDir, "config.json"), JSON.stringify({ workspaces: [{ rootPath: customWs }] }));

    const sessFile = path.join(sessDir, "session.jsonl");
    const writeSnap = (inputTokens, outputTokens) => {
      const hdr = JSON.stringify({
        id: "260430-swift",
        model: "claude-sonnet-4-6",
        llmConnection: "anthropic-default",
        lastMessageAt: T0,
        tokenUsage: {
          inputTokens,
          outputTokens,
          cacheReadTokens: 100,
          cacheCreationTokens: 25,
          totalTokens: inputTokens + outputTokens + 125,
        },
      });
      fs.writeFileSync(sessFile, hdr + "\n" + JSON.stringify({ role: "user", content: "hi" }) + "\n");
    };

    writeSnap(500, 120);
    const files = api.resolveCraftSessionFiles({ CRAFT_CONFIG_DIR: cfgDir, HOME: dir });
    const queuePath = path.join(dir, "queue.jsonl");
    const cursors = {};
    const s1 = await api.parseCraftIncremental({ sessionFiles: files, cursors, queuePath });
    const s2 = await api.parseCraftIncremental({ sessionFiles: files, cursors, queuePath });
    writeSnap(900, 220);
    const s3 = await api.parseCraftIncremental({ sessionFiles: files, cursors, queuePath });
    return { steps: [s1, s2, s3], cursors, queueRows: readJsonl(queuePath) };
  });

  assert.equal(out.steps[0].bucketsQueued, 1);
  assert.equal(out.steps[1].bucketsQueued, 0);
  assert.equal(out.steps[2].bucketsQueued, 1);
  const last = out.queueRows.at(-1);
  assert.equal(last.source, "craft");
  assert.equal(last.model, "claude-sonnet-4-6");
  assert.equal(last.input_tokens, 900);
  assert.equal(last.output_tokens, 220);
  assert.equal(last.cached_input_tokens, 100);
  assert.equal(last.cache_creation_input_tokens, 25);
});

test("E3-A behavioral parity accounting: report contract-only vs isolated frozen baseline dual-run", (t) => {
  const EXPECTED_SCENARIOS = 11;
  t.diagnostic(`mode=${parityStats.mode} contract=${parityStats.contractScenariosPassed}/${EXPECTED_SCENARIOS} dualRunBaseline=${parityStats.dualRunBaselineScenariosPassed}/${EXPECTED_SCENARIOS}`);
  assert.equal(parityStats.contractScenariosPassed, EXPECTED_SCENARIOS);
  if (REQUIRE_BASELINE || parityStats.mode === "dual-run-isolated-frozen-snapshot") {
    assert.equal(
      parityStats.dualRunBaselineScenariosPassed,
      EXPECTED_SCENARIOS,
      "Every scenario must pass isolated frozen baseline dual-run verification",
    );
  }
});
