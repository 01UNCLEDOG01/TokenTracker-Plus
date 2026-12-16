/**
 * Behavioral equivalence tests for TT-ENG-V1 E3-A extracted rollout adapters.
 *
 * Verifies BOTH:
 *   1. Deterministic domain invariants (tokens, costs, cursors, dedup,
 *      incremental growth, queue/project queue writeback, failure recovery)
 *      across all 7 adapters extracted in Batch 1 + Batch 2:
 *        goose, reasonix, muse, commandcode, dsh, grok-build, droid
 *   2. Direct before/after side-by-side execution against pre-E3 main baseline
 *      commit (04769e61740ac8f5b32ecc816784c65fa852b4e8) whenever git
 *      history is available locally, comparing outputs, cursors, and JSONL queues.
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

let cachedBaseline;
function getPreE3BaselineRollout() {
  if (cachedBaseline !== undefined) return cachedBaseline;
  try {
    execFileSync(
      "git",
      ["cat-file", "-e", `${PRE_E3_MAIN_SHA}:src/lib/rollout.js`],
      { cwd: REPO_ROOT, stdio: "ignore" },
    );
    const source = execFileSync(
      "git",
      ["show", `${PRE_E3_MAIN_SHA}:src/lib/rollout.js`],
      { cwd: REPO_ROOT, encoding: "utf8", maxBuffer: 8 * 1024 * 1024 },
    );
    const filename = path.join(REPO_ROOT, "src", "lib", "__e3a_baseline_rollout__.js");
    const mod = new Module(filename);
    mod.filename = filename;
    mod.paths = Module._nodeModulePaths(path.dirname(filename));
    mod._compile(source, filename);
    cachedBaseline = mod.exports;
  } catch {
    cachedBaseline = null;
  }
  return cachedBaseline;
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
      if (k === "checkedAt" || k === "mtimeMs" || k === "lastDbMtimeMs" || k === "configMtimeMs" || k === "ino" || k === "inode") {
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

  const baseline = getPreE3BaselineRollout();
  if (baseline) {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-e3a-b-"));
    t.after(() => fs.rmSync(baseDir, { recursive: true, force: true }));
    const baseOut = await scenarioFn(baseline, baseDir);
    assert.deepStrictEqual(
      scrubNonDeterministicFields(normalizeForDiff(refOut, refDir)),
      scrubNonDeterministicFields(normalizeForDiff(baseOut, baseDir)),
      "refactored adapter behavior diverged from pre-E3 baseline",
    );
  }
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
