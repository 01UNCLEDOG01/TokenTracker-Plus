"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const zlib = require("node:zlib");

const {
  resolveQuWorkHome,
  resolveQuWorkHomes,
  resolveQuWorkSessionFiles,
  readDshSessionText,
  extractQuWorkSessionUsage,
  quworkUsageToTotals,
  parseQuWorkIncremental,
  resolveDshSessionFiles,
  resolveDshHome,
  resolveWorkbuddyProjectFilesAll,
} = require("../src/lib/rollout");
const { withHome } = require("./helpers/with-home");

const SAMPLE_ROOT = path.join(
  __dirname,
  "..",
  "research",
  "tt-quwork-v1",
  "samples",
  "quwork-main-session",
);
const GOLDEN_ZSTD = path.join(SAMPLE_ROOT, "session.v4.jsonl.zstd");

const T0 = new Date("2026-12-16T16:46:24.333Z").getTime();
let seqCounter = 0;
const tmpDirs = [];

function makeTmp(prefix = "qw-test-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

test.after(() => {
  for (const dir of tmpDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

async function zstdCompress(data) {
  if (typeof zlib.zstdCompressSync === "function") return zlib.zstdCompressSync(data);
  return Buffer.from(await require("@mongodb-js/zstd").compress(data));
}

function headerLine(id = "sess-qw-1", cwd = "D:\\TokenTrackerPlus") {
  return JSON.stringify({
    type: "session",
    version: 4,
    id,
    createdAt: T0,
    cwd,
    isSeeded: false,
    delegationDepth: 0,
    agentPreset: "standard",
  });
}

function usageMessageLine({
  seq,
  time,
  input = 100,
  output = 20,
  cacheRead = 30,
  cacheWrite = 0,
  reasoning = 0,
  model = "deepseek-flash",
  responseModel = "deepseek-v4-1-flash-261214",
} = {}) {
  seqCounter += 1;
  const usage = { inputTokens: input, outputTokens: output, totalTokens: input + output + cacheRead + (cacheWrite || 0) + (reasoning || 0), cacheReadTokens: cacheRead };
  if (cacheWrite) usage.cacheWriteTokens = cacheWrite;
  if (reasoning) usage.reasoningTokens = reasoning;
  return JSON.stringify({
    type: "assistant/message",
    seq: seq ?? seqCounter,
    time: time ?? (T0 + seqCounter * 1000),
    data: {
      turn: 1,
      step: seqCounter,
      message: {
        role: "assistant",
        content: [],
        id: `msg-${seqCounter}`,
        source: {
          kind: "model",
          provider: "qurwork",
          model,
          replayState: { response: { responseModel } },
        },
      },
      usage,
    },
  });
}

function contextLine(seq, model = "deepseek-flash") {
  return JSON.stringify({
    type: "request/context",
    seq,
    time: T0,
    data: { provider: "qurwork", model, contextWindow: 1000000 },
  });
}

function writeSessionFile(home, project, session, fileName, content) {
  const dir = path.join(home, "sessions", project, session);
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, fileName);
  fs.writeFileSync(filePath, content);
  return filePath;
}

function envFor(home, extra = {}) {
  const env = { ...process.env, QUWORK_DSH_HOME: home, ...extra };
  delete env.TOKENTRACKER_QUWORK_HOME;
  if (extra.TOKENTRACKER_QUWORK_HOME) env.TOKENTRACKER_QUWORK_HOME = extra.TOKENTRACKER_QUWORK_HOME;
  delete env.DSH_HOME;
  delete env.TOKENTRACKER_DSH_HOME;
  return env;
}

async function parseFiles(files, cursors, root, extra = {}) {
  const queuePath = path.join(root, "queue.jsonl");
  const projectQueuePath = path.join(root, "project-queue.jsonl");
  const result = await parseQuWorkIncremental({
    sessionFiles: files,
    cursors,
    queuePath,
    projectQueuePath,
    resolveProjectContextForPath: async () => null,
    ...extra,
  });
  const rows = fs.existsSync(queuePath)
    ? fs.readFileSync(queuePath, "utf8").split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line))
    : [];
  // The queue is an append-only supersede log; downstream readers keep the
  // latest row per source/model/hour bucket, so tests compare that view.
  const latestByKey = new Map();
  for (const row of rows) {
    latestByKey.set(`${row.source}|${row.model}|${row.hour_start}`, row);
  }
  const latestRows = [...latestByKey.values()];
  return { result, rows: latestRows, rawRows: rows, queuePath, projectQueuePath };
}

function makeProjectDir(tmp) {
  const projectDir = path.join(tmp, "proj");
  fs.mkdirSync(path.join(projectDir, ".git"), { recursive: true });
  fs.writeFileSync(
    path.join(projectDir, ".git", "config"),
    '[remote "origin"]\n\turl = https://github.com/example/quwork-project.git\n',
  );
  return projectDir;
}

const PROJECT_OPTIONS = {
  publicRepoResolver: async ({ projectRef }) => ({
    status: "public_verified",
    projectKey: "example/quwork-project",
    projectRef,
  }),
};

function readLatestProjectRows(tmp) {
  const p = path.join(tmp, "project-queue.jsonl");
  if (!fs.existsSync(p)) return [];
  const rows = fs.readFileSync(p, "utf8").split(/\r?\n/).filter(Boolean).map(JSON.parse);
  const latest = new Map();
  for (const row of rows) latest.set(`${row.source}|${row.project_key}|${row.hour_start}`, row);
  return [...latest.values()];
}

function sumRows(rows, field) {
  return rows.reduce((sum, row) => sum + (row[field] || 0), 0);
}

test("resolves the verified QuWork default path and environment overrides", () => {
  const tmp = makeTmp();
  const restore = withHome(tmp);
  try {
    delete process.env.QUWORK_DSH_HOME;
    delete process.env.TOKENTRACKER_QUWORK_HOME;
    const expected = path.join(tmp, ".qurwork-desktop-dsh", ".dsh");
    assert.equal(resolveQuWorkHome(process.env), expected);
    assert.deepEqual(resolveQuWorkHomes(process.env), [expected]);

    process.env.QUWORK_DSH_HOME = path.join(tmp, "root-a");
    assert.equal(resolveQuWorkHome(process.env), path.join(tmp, "root-a"));
    process.env.TOKENTRACKER_QUWORK_HOME = path.join(tmp, "root-b");
    assert.equal(resolveQuWorkHome(process.env), path.join(tmp, "root-b"));
    assert.equal(resolveQuWorkHomes(process.env).length, 2);
  } finally {
    restore();
  }
});

test("discovery deduplicates junctions, case variants, duplicate env entries, and nested roots", async () => {
  const tmp = makeTmp();
  const root = path.join(tmp, "root");
  const alias = path.join(tmp, "alias-root");
  writeSessionFile(root, "proj", "sess-1", "session.v4.jsonl.zstd", await zstdCompress(Buffer.from(`${headerLine("sess-1")}\n${contextLine(1)}\n${usageMessageLine({ seq: 2 })}\n`)));
  fs.symlinkSync(root, alias, process.platform === "win32" ? "junction" : "dir");

  const env = envFor(root, {
    QUWORK_DSH_HOME: root,
    TOKENTRACKER_QUWORK_HOME: alias,
  });
  const files = await resolveQuWorkSessionFiles(env);
  assert.equal(files.length, 1);
  assert.equal(resolveQuWorkHomes(env).length, 1);

  if (process.platform === "win32") {
    const upperEnv = {
      ...process.env,
      QUWORK_DSH_HOME: root,
      TOKENTRACKER_QUWORK_HOME: root.toUpperCase(),
    };
    assert.equal(resolveQuWorkHomes(upperEnv).length, 1);
  }

  const nested = path.join(root, ".nested");
  const nestedFile = writeSessionFile(nested, "proj", "sess-nested", "session.v4.jsonl", `${headerLine("sess-nested")}\n${usageMessageLine({ seq: 1 })}\n`);
  assert.ok(fs.existsSync(nestedFile));
  // Nested root is collapsed into its parent root rather than scanned twice.
  const nestedEnv = { ...process.env, QUWORK_DSH_HOME: root, TOKENTRACKER_QUWORK_HOME: path.join(root, "sessions") };
  const nestedRoots = resolveQuWorkHomes(nestedEnv);
  assert.equal(nestedRoots.length, 1);
});

test("golden frozen QuWork sample parses to exact totals, two buckets, and stable cursor replay", async () => {
  assert.ok(fs.existsSync(GOLDEN_ZSTD), "frozen desensitized QuWork sample is committed");
  const tmp = makeTmp();
  const home = path.join(tmp, "qwhome");
  const sampleDir = path.join(home, "sessions", "-D-TokenTrackerPlus--", "session-72f8ee41-6a42-42cd-87d1-7651e7277f50");
  fs.mkdirSync(sampleDir, { recursive: true });
  await fsp.copyFile(GOLDEN_ZSTD, path.join(sampleDir, "session.v4.jsonl.zstd"));

  const env = envFor(home);
  const files = await resolveQuWorkSessionFiles(env);
  assert.equal(files.length, 1);

  const parsed = extractQuWorkSessionUsage(await readDshSessionText(files[0]) || "");
  assert.equal(parsed.complete, true);
  assert.equal(parsed.sessionId, "session-00000000-0000-4000-8000-000000000001");
  assert.equal(parsed.deltas.length, 119);
  assert.equal(parsed.maxSeq, 841);
  assert.equal(parsed.deltas[0].seq, 26);
  assert.equal(parsed.deltas[118].seq, 838);
  const totals = parsed.deltas.reduce((acc, delta) => {
    for (const key of ["input_tokens", "output_tokens", "cached_input_tokens", "cache_creation_input_tokens", "total_tokens", "reasoning_output_tokens"]) {
      acc[key] += delta.totals[key];
    }
    return acc;
  }, { input_tokens: 0, output_tokens: 0, cached_input_tokens: 0, cache_creation_input_tokens: 0, total_tokens: 0, reasoning_output_tokens: 0 });
  assert.deepEqual(totals, {
    input_tokens: 143267,
    output_tokens: 54038,
    cached_input_tokens: 17408768,
    cache_creation_input_tokens: 0,
    total_tokens: 17606073,
    reasoning_output_tokens: 0,
  });
  assert.deepEqual([...new Set(parsed.deltas.map((d) => d.model))], ["deepseek-flash"]);
  assert.deepEqual([...new Set(parsed.deltas.map((d) => d.responseModel))], ["deepseek-v4-1-flash-261214"]);

  // Add the two zero-usage seed sessions observed in the real root.
  writeSessionFile(home, "-C-Users-Administrator-.qurwork-desktop-dsh-QuWork--", "session-seed-1", "session.v4.jsonl.zstd", await zstdCompress(Buffer.from(`${headerLine("session-seed-1", "C:\\Users\\Administrator\\.qurwork-desktop-dsh\\QuWork")}\n`)));
  writeSessionFile(home, "-C-Users-Administrator-.qurwork-desktop-dsh-QuWork--", "session-seed-2", "session.v4.jsonl.zstd", await zstdCompress(Buffer.from(`${headerLine("session-seed-2", "C:\\Users\\Administrator\\.qurwork-desktop-dsh\\QuWork")}\n`)));
  const allFiles = await resolveQuWorkSessionFiles(env);
  assert.equal(allFiles.length, 3);

  const cursors = {};
  const first = await parseFiles(allFiles, cursors, tmp);
  assert.equal(first.result.recordsProcessed, 3);
  assert.equal(first.result.eventsAggregated, 119);
  assert.equal(first.result.bucketsQueued, 2);
  assert.equal(first.result.deferredMigrations, 0);
  assert.equal(first.rows.length, 2);
  assert.deepEqual(first.rows.map((row) => ({
    source: row.source,
    model: row.model,
    hour_start: row.hour_start,
    input_tokens: row.input_tokens,
    output_tokens: row.output_tokens,
    cached_input_tokens: row.cached_input_tokens,
    cache_creation_input_tokens: row.cache_creation_input_tokens,
    total_tokens: row.total_tokens,
    billable_total_tokens: row.billable_total_tokens,
    conversation_count: row.conversation_count,
  })), [
    { source: "quwork", model: "deepseek-flash", hour_start: "2026-12-16T16:30:00.000Z", input_tokens: 127670, output_tokens: 35354, cached_input_tokens: 11231488, cache_creation_input_tokens: 0, total_tokens: 11394512, billable_total_tokens: 11394512, conversation_count: 87 },
    { source: "quwork", model: "deepseek-flash", hour_start: "2026-12-16T17:00:00.000Z", input_tokens: 15597, output_tokens: 18684, cached_input_tokens: 6177280, cache_creation_input_tokens: 0, total_tokens: 6211561, billable_total_tokens: 6211561, conversation_count: 32 },
  ]);
  const mainFile = allFiles.find((file) => file.includes("session-72f8ee41"));
  const mainState = cursors.quwork.files[mainFile];
  assert.deepEqual(mainState.modelRoutes, {
    "deepseek-flash": {
      sourceModels: ["deepseek-flash"],
      responseModels: ["deepseek-v4-1-flash-261214"],
    },
  });

  const queueBefore = fs.readFileSync(first.queuePath, "utf8");
  const second = await parseFiles(allFiles, cursors, tmp);
  assert.equal(second.result.eventsAggregated, 0);
  assert.equal(second.result.bucketsQueued, 0);
  assert.equal(fs.readFileSync(first.queuePath, "utf8"), queueBefore);

  // Simulated process restart: a JSON round trip of the cursor store must not replay.
  const restartedCursors = JSON.parse(JSON.stringify(cursors));
  const restarted = await parseFiles(allFiles, restartedCursors, tmp);
  assert.equal(restarted.result.eventsAggregated, 0);
  assert.equal(restarted.result.bucketsQueued, 0);

  // Full rebuild from an empty cursor reproduces the exact same rows.
  const rebuild = await parseFiles(allFiles, {}, makeTmp());
  assert.deepEqual(rebuild.rows, first.rows);
});

test("QuWork usage mapping keeps reasoning as a subset of output and totals only measured columns", () => {
  const totals = quworkUsageToTotals({
    inputTokens: 10,
    outputTokens: 20,
    cacheReadTokens: 5,
    cacheWriteTokens: 7,
    reasoningTokens: 8,
  });
  assert.deepEqual(totals, {
    input_tokens: 10,
    cached_input_tokens: 5,
    cache_creation_input_tokens: 7,
    output_tokens: 20,
    reasoning_output_tokens: 8,
    total_tokens: 42,
    conversation_count: 1,
  });
  assert.equal(quworkUsageToTotals({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }), null);
});

test("preserves raw source model and routed responseModel while normalizing display model", async () => {
  const tmp = makeTmp();
  const home = path.join(tmp, "home");
  const file = writeSessionFile(home, "proj", "sess-route", "session.v4.jsonl", [
    headerLine("sess-route"),
    JSON.stringify({ type: "request/header", seq: 1, time: T0, data: { header: { config: { provider: "qurwork", model: "deepseek-flash" } } } }),
    usageMessageLine({ seq: 2, model: "qurwork/deepseek-flash", responseModel: "deepseek-v4-1-flash-261214" }),
  ].join("\n") + "\n");
  const parsed = extractQuWorkSessionUsage(fs.readFileSync(file, "utf8"), -1);
  assert.equal(parsed.deltas.length, 1);
  assert.equal(parsed.deltas[0].model, "deepseek-flash");
  assert.equal(parsed.deltas[0].rawModel, "qurwork/deepseek-flash");
  assert.equal(parsed.deltas[0].responseModel, "deepseek-v4-1-flash-261214");

  const files = await resolveQuWorkSessionFiles(envFor(home));
  const cursors = {};
  const { rows } = await parseFiles(files, cursors, tmp);
  const state = Object.values(cursors.quwork.files)[0];
  const sessionState = Object.values(cursors.quwork.sessions)[0];
  assert.deepEqual(state.modelRoutes["deepseek-flash"].sourceModels, ["qurwork/deepseek-flash"]);
  assert.deepEqual(state.modelRoutes["deepseek-flash"].responseModels, ["deepseek-v4-1-flash-261214"]);
  assert.deepEqual(sessionState.modelRoutes["deepseek-flash"].sourceModels, ["qurwork/deepseek-flash"]);
  assert.deepEqual(sessionState.modelRoutes["deepseek-flash"].responseModels, ["deepseek-v4-1-flash-261214"]);
  // Current ledger/API contract keys the hourly queue on the normalized display
  // model only; the routed responseModel stays in cursor metadata and is not a
  // separate queue or Dashboard dimension (tracked by P2-01 trace evidence).
  assert.equal(rows[0].model, "deepseek-flash");
  assert.equal(rows.some((row) => JSON.stringify(row).includes("deepseek-v4-1-flash-261214")), false);
});

test("identical session ids across two data roots are namespaced, not collapsed or globally deduped", async () => {
  const tmp = makeTmp();
  const rootA = path.join(tmp, "root-a");
  const rootB = path.join(tmp, "root-b");
  writeSessionFile(rootA, "proj", "sess-dup", "session.v4.jsonl", `${headerLine("sess-dup")}\n${contextLine(1)}\n${usageMessageLine({ seq: 2, input: 100, output: 10, cacheRead: 0, time: T0 + 1000 })}\n`);
  writeSessionFile(rootB, "proj", "sess-dup", "session.v4.jsonl", `${headerLine("sess-dup")}\n${contextLine(1)}\n${usageMessageLine({ seq: 2, input: 200, output: 20, cacheRead: 0, time: T0 + 1000 })}\n`);
  const env = { ...process.env, QUWORK_DSH_HOME: rootA, TOKENTRACKER_QUWORK_HOME: rootB };
  const files = await resolveQuWorkSessionFiles(env);
  assert.equal(files.length, 2);
  const cursors = {};
  const { result, rows } = await parseFiles(files, cursors, tmp);
  assert.equal(result.eventsAggregated, 2);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].input_tokens, 300);
  assert.equal(rows[0].output_tokens, 30);
  assert.equal(Object.keys(cursors.quwork.sessions).length, 2);
  assert.equal(Object.keys(cursors.quwork.files).length, 2);
  assert.ok(Object.keys(cursors.quwork.sessions).every((key) => key.includes("\u0000")));
});

test("DSH discovery excludes QuWork roots (even DSH_HOME pointed at QuWork) and WorkBuddy discovers nothing", async () => {
  const tmp = makeTmp();
  const root = path.join(tmp, "qwhome");
  writeSessionFile(root, "proj", "sess-1", "session.v4.jsonl", `${headerLine("sess-1")}\n${contextLine(1)}\n${usageMessageLine({ seq: 2 })}\n`);
  const env = {
    ...process.env,
    QUWORK_DSH_HOME: root,
    DSH_HOME: root,
    WORKBUDDY_HOME: root,
    WORKBUDDY_AI_HOME: root,
  };
  delete env.TOKENTRACKER_QUWORK_HOME;
  delete env.TOKENTRACKER_DSH_HOME;
  assert.equal(await resolveDshSessionFiles(env).then((files) => files.length), 0);
  assert.equal((await resolveQuWorkSessionFiles(env)).length, 1);
  assert.equal(resolveWorkbuddyProjectFilesAll(env).length, 0);

  // When DSH_HOME is its own root, normal DSH discovery still works.
  const dshHome = path.join(tmp, "dshhome");
  writeSessionFile(dshHome, "proj", "dsh-sess", "session.v4.jsonl", `${headerLine("dsh-sess")}\n`);
  const dshFiles = await resolveDshSessionFiles({ ...env, DSH_HOME: dshHome });
  assert.equal(dshFiles.length, 1);
  assert.equal(resolveDshHome({ ...env, DSH_HOME: dshHome }), dshHome);
});

test("appended multi-frame zstd events are read once; a torn trailing frame waits for completion", async () => {
  const tmp = makeTmp();
  const home = path.join(tmp, "home");
  const dir = path.join(home, "sessions", "proj", "sess-append");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "session.v4.jsonl.zstd");
  const frame1 = await zstdCompress(Buffer.from(`${headerLine("sess-append")}\n${contextLine(1)}\n${usageMessageLine({ seq: 2, input: 100, output: 10, cacheRead: 0, time: T0 + 1000 })}\n`));
  fs.writeFileSync(file, frame1);
  const files = await resolveQuWorkSessionFiles(envFor(home));
  const cursors = {};
  const first = await parseFiles(files, cursors, tmp);
  assert.equal(first.result.eventsAggregated, 1);
  assert.equal(first.rows[0].input_tokens, 100);

  const frame2 = await zstdCompress(Buffer.from(`${usageMessageLine({ seq: 3, input: 200, output: 20, cacheRead: 0, time: T0 + 2000 })}\n`));
  fs.appendFileSync(file, frame2);
  const second = await parseFiles(files, cursors, tmp);
  assert.equal(second.result.eventsAggregated, 1);
  assert.equal(second.rows[0].input_tokens, 300);

  const frame3 = await zstdCompress(Buffer.from(`${usageMessageLine({ seq: 4, input: 300, output: 30, cacheRead: 0, time: T0 + 3000 })}\n`));
  fs.appendFileSync(file, frame3.subarray(0, frame3.length - 4));
  const torn = await parseFiles(files, cursors, tmp);
  assert.equal(torn.rows[0].input_tokens, 300);
  assert.ok(torn.result.eventsAggregated <= 1);

  fs.appendFileSync(file, frame3.subarray(frame3.length - 4));
  const completed = await parseFiles(files, cursors, tmp);
  assert.equal(completed.result.eventsAggregated, 1);
  assert.equal(completed.rows[0].input_tokens, 600);

  const repeat = await parseFiles(files, cursors, tmp);
  assert.equal(repeat.result.eventsAggregated, 0);
  assert.equal(repeat.result.bucketsQueued, 0);
});

test("a three-event rewrite aggregates to 777/70, corrects across buckets, and is idempotent", async () => {
  const tmp = makeTmp();
  const home = path.join(tmp, "home");
  const file = writeSessionFile(home, "proj", "sess-reset", "session.v4.jsonl", [
    headerLine("sess-reset"),
    contextLine(1),
    usageMessageLine({ seq: 2, input: 100, output: 10, cacheRead: 0, time: T0 + 1000 }),
    usageMessageLine({ seq: 3, input: 200, output: 20, cacheRead: 0, time: T0 + 2000 }),
    usageMessageLine({ seq: 4, input: 50, output: 5, cacheRead: 0, time: T0 + 3000 }),
  ].join("\n") + "\n");
  const files = await resolveQuWorkSessionFiles(envFor(home));
  const cursors = {};
  const first = await parseFiles(files, cursors, tmp);
  assert.equal(first.result.eventsAggregated, 3);
  assert.equal(first.rows.length, 1);
  assert.equal(first.rows[0].hour_start, "2026-12-16T16:30:00.000Z");
  assert.equal(first.rows[0].input_tokens, 350);
  assert.equal(first.rows[0].output_tokens, 35);
  assert.equal(first.rows[0].conversation_count, 3);

  // Rewrite with three complete events whose aggregate moves to the next hour
  // bucket and carries a new total (777 input / 70 output).
  fs.writeFileSync(file, [
    headerLine("sess-reset"),
    usageMessageLine({ seq: 5, input: 500, output: 40, cacheRead: 0, time: T0 + 20 * 60 * 1000 }),
    usageMessageLine({ seq: 6, input: 200, output: 20, cacheRead: 0, time: T0 + 21 * 60 * 1000 }),
    usageMessageLine({ seq: 7, input: 77, output: 10, cacheRead: 0, time: T0 + 22 * 60 * 1000 }),
  ].join("\n") + "\n");
  const second = await parseFiles(files, cursors, tmp);
  assert.equal(second.result.eventsAggregated, 3);
  assert.equal(second.result.deferredMigrations, 0);
  const oldBucket = second.rows.find((row) => row.hour_start === "2026-12-16T16:30:00.000Z");
  if (oldBucket) {
    assert.equal(oldBucket.input_tokens || 0, 0);
    assert.equal(oldBucket.output_tokens || 0, 0);
    assert.equal(oldBucket.conversation_count || 0, 0);
  }
  const newBucket = second.rows.find((row) => row.hour_start === "2026-12-16T17:00:00.000Z");
  assert.ok(newBucket, "new hour bucket must be written");
  assert.equal(newBucket.input_tokens, 777);
  assert.equal(newBucket.output_tokens, 70);
  assert.equal(newBucket.conversation_count, 3);
  assert.equal(second.rows.reduce((sum, row) => sum + (row.input_tokens || 0), 0), 777);
  assert.equal(second.rows.reduce((sum, row) => sum + (row.output_tokens || 0), 0), 70);
  assert.equal(second.rows.reduce((sum, row) => sum + (row.conversation_count || 0), 0), 3);

  const sessionKey = Object.keys(cursors.quwork.sessions)[0];
  const contributions = Object.values(cursors.quwork.sessions[sessionKey].contributions);
  assert.equal(contributions.length, 1);
  assert.equal(contributions[0].totals.input_tokens, 777);
  assert.equal(contributions[0].totals.output_tokens, 70);
  assert.equal(contributions[0].totals.conversation_count, 3);

  const queueBefore = fs.readFileSync(second.queuePath);
  const repeat = await parseFiles(files, cursors, tmp);
  assert.equal(repeat.result.eventsAggregated, 0);
  assert.equal(repeat.result.bucketsQueued, 0);
  assert.deepEqual(fs.readFileSync(repeat.queuePath), queueBefore, "repeat scan is byte-identical");
});

test("a complete trusted rewrite may correct usage downward without double counting", async () => {
  const tmp = makeTmp();
  const home = path.join(tmp, "home");
  const file = writeSessionFile(home, "proj", "sess-drop", "session.v4.jsonl", [
    headerLine("sess-drop"),
    contextLine(1),
    usageMessageLine({ seq: 2, input: 100, output: 10, cacheRead: 0, time: T0 + 1000 }),
    usageMessageLine({ seq: 3, input: 200, output: 20, cacheRead: 0, time: T0 + 2000 }),
  ].join("\n") + "\n");
  const files = await resolveQuWorkSessionFiles(envFor(home));
  const cursors = {};
  const first = await parseFiles(files, cursors, tmp);
  assert.equal(first.rows[0].input_tokens, 300);

  fs.writeFileSync(file, [
    headerLine("sess-drop"),
    contextLine(1),
    usageMessageLine({ seq: 4, input: 5, output: 1, cacheRead: 0, time: T0 + 3000 }),
  ].join("\n") + "\n");
  const corrected = await parseFiles(files, cursors, tmp);
  assert.equal(corrected.result.eventsAggregated, 1);
  assert.equal(corrected.result.deferredMigrations, 0);
  const totalInput = corrected.rows.reduce((sum, row) => sum + (row.input_tokens || 0), 0);
  const totalOutput = corrected.rows.reduce((sum, row) => sum + (row.output_tokens || 0), 0);
  assert.equal(totalInput, 5);
  assert.equal(totalOutput, 1);
  assert.equal(corrected.rows.reduce((sum, row) => sum + (row.conversation_count || 0), 0), 1);

  const repeat = await parseFiles(files, cursors, tmp);
  assert.equal(repeat.result.eventsAggregated, 0);
  assert.equal(repeat.result.bucketsQueued, 0);
});

test("untrusted incomplete or unverifiable replacements stay deferred and keep prior usage", async () => {
  const tmp = makeTmp();
  const home = path.join(tmp, "home");
  const file = writeSessionFile(home, "proj", "sess-defer", "session.v4.jsonl", [
    headerLine("sess-defer"),
    contextLine(1),
    usageMessageLine({ seq: 2, input: 100, output: 10, cacheRead: 0, time: T0 + 1000 }),
    usageMessageLine({ seq: 3, input: 200, output: 20, cacheRead: 0, time: T0 + 2000 }),
  ].join("\n") + "\n");
  const files = await resolveQuWorkSessionFiles(envFor(home));
  const cursors = {};
  await parseFiles(files, cursors, tmp);
  const baseline = fs.readFileSync(path.join(tmp, "queue.jsonl"));

  const cases = [
    {
      name: "torn tail",
      content: `${headerLine("sess-defer")}\n${usageMessageLine({ seq: 4, input: 5, output: 1, cacheRead: 0, time: T0 + 3000 })}\n{"type":"assistant/mes`,
    },
    {
      name: "header only",
      content: `${headerLine("sess-defer")}\n`,
    },
    {
      name: "duplicate seq",
      content: [
        headerLine("sess-defer"),
        usageMessageLine({ seq: 4, input: 5, output: 1, cacheRead: 0, time: T0 + 3000 }),
        usageMessageLine({ seq: 4, input: 6, output: 2, cacheRead: 0, time: T0 + 4000 }),
      ].join("\n") + "\n",
    },
  ];
  for (const c of cases) {
    fs.writeFileSync(file, c.content);
    const res = await parseFiles(files, cursors, tmp);
    assert.equal(res.result.eventsAggregated, 0, `${c.name}: no usage posted`);
    assert.equal(res.result.deferredMigrations, 1, `${c.name}: deferred`);
    assert.equal(
      res.rows.reduce((sum, row) => sum + (row.input_tokens || 0), 0),
      300,
      `${c.name}: prior input kept`,
    );
    assert.equal(
      res.rows.reduce((sum, row) => sum + (row.output_tokens || 0), 0),
      30,
      `${c.name}: prior output kept`,
    );
    assert.ok(fs.readFileSync(path.join(tmp, "queue.jsonl")).length >= baseline.length);
  }
});

test("trusted project rewrite subtracts old project bucket and is idempotent", async () => {
  const tmp = makeTmp();
  const home = path.join(tmp, "home");
  const projectDir = path.join(tmp, "proj");
  fs.mkdirSync(path.join(projectDir, ".git"), { recursive: true });
  fs.writeFileSync(
    path.join(projectDir, ".git", "config"),
    '[remote "origin"]\n\turl = https://github.com/example/quwork-project.git\n',
  );
  const file = writeSessionFile(home, "proj", "sess-project", "session.v4.jsonl", [
    headerLine("sess-project", projectDir),
    usageMessageLine({ seq: 2, input: 100, output: 10, cacheRead: 0, time: T0 + 1000 }),
    usageMessageLine({ seq: 3, input: 200, output: 20, cacheRead: 0, time: T0 + 2000 }),
  ].join("\n") + "\n");
  const files = await resolveQuWorkSessionFiles(envFor(home));
  const cursors = {};
  const projectOptions = {
    publicRepoResolver: async ({ projectRef }) => ({
      status: "public_verified",
      projectKey: "example/quwork-project",
      projectRef,
    }),
  };
  const readProjectRows = () => {
    const p = path.join(tmp, "project-queue.jsonl");
    if (!fs.existsSync(p)) return [];
    const rows = fs.readFileSync(p, "utf8").split(/\r?\n/).filter(Boolean).map(JSON.parse);
    const latest = new Map();
    for (const row of rows) latest.set(`${row.source}|${row.project_key}|${row.hour_start}`, row);
    return [...latest.values()];
  };

  const first = await parseFiles(files, cursors, tmp, projectOptions);
  assert.equal(first.result.eventsAggregated, 2);
  let projectRows = readProjectRows();
  assert.equal(projectRows.length, 1);
  assert.equal(projectRows[0].source, "quwork");
  assert.equal(projectRows[0].project_key, "example/quwork-project");
  assert.equal(projectRows[0].hour_start, "2026-12-16T16:30:00.000Z");
  assert.equal(projectRows[0].input_tokens, 300);
  assert.equal(projectRows[0].output_tokens, 30);
  assert.equal(projectRows[0].conversation_count, 2);

  fs.writeFileSync(file, [
    headerLine("sess-project", projectDir),
    usageMessageLine({ seq: 4, input: 500, output: 40, cacheRead: 0, time: T0 + 20 * 60 * 1000 }),
    usageMessageLine({ seq: 5, input: 200, output: 20, cacheRead: 0, time: T0 + 21 * 60 * 1000 }),
    usageMessageLine({ seq: 6, input: 77, output: 10, cacheRead: 0, time: T0 + 22 * 60 * 1000 }),
  ].join("\n") + "\n");
  const second = await parseFiles(files, cursors, tmp, projectOptions);
  assert.equal(second.result.eventsAggregated, 3);
  assert.equal(second.result.deferredMigrations, 0);
  projectRows = readProjectRows();
  const oldProjectBucket = projectRows.find((row) => row.hour_start === "2026-12-16T16:30:00.000Z");
  if (oldProjectBucket) {
    assert.equal(oldProjectBucket.input_tokens || 0, 0);
    assert.equal(oldProjectBucket.output_tokens || 0, 0);
  }
  const newProjectBucket = projectRows.find((row) => row.hour_start === "2026-12-16T17:00:00.000Z");
  assert.ok(newProjectBucket);
  assert.equal(newProjectBucket.input_tokens, 777);
  assert.equal(newProjectBucket.output_tokens, 70);
  assert.equal(newProjectBucket.conversation_count, 3);
  assert.equal(projectRows.reduce((sum, row) => sum + (row.input_tokens || 0), 0), 777);
  assert.equal(projectRows.reduce((sum, row) => sum + (row.output_tokens || 0), 0), 70);

  const pBefore = fs.readFileSync(path.join(tmp, "project-queue.jsonl"));
  const repeat = await parseFiles(files, cursors, tmp, projectOptions);
  assert.equal(repeat.result.eventsAggregated, 0);
  assert.equal(repeat.result.bucketsQueued, 0);
  assert.deepEqual(fs.readFileSync(path.join(tmp, "project-queue.jsonl")), pBefore);
});

test("concurrent same-size rewrite during read defers both ledgers and retries cleanly", async () => {
  const tmp = makeTmp();
  const home = path.join(tmp, "home");
  const projectDir = makeProjectDir(tmp);
  const file = writeSessionFile(home, "proj", "sess-stable-rewrite", "session.v4.jsonl", [
    headerLine("sess-stable-rewrite", projectDir),
    contextLine(1),
    usageMessageLine({ seq: 2, input: 100, output: 10, cacheRead: 0, time: T0 + 1000 }),
    usageMessageLine({ seq: 3, input: 200, output: 20, cacheRead: 0, time: T0 + 2000 }),
    usageMessageLine({ seq: 4, input: 50, output: 10, cacheRead: 0, time: T0 + 3000 }),
  ].join("\n") + "\n");
  const replacementText = [
    headerLine("sess-stable-rewrite", projectDir),
    contextLine(1),
    usageMessageLine({ seq: 2, input: 500, output: 40, cacheRead: 0, time: T0 + 20 * 60 * 1000 }),
    usageMessageLine({ seq: 3, input: 200, output: 20, cacheRead: 0, time: T0 + 21 * 60 * 1000 }),
    usageMessageLine({ seq: 4, input: 77, output: 10, cacheRead: 0, time: T0 + 22 * 60 * 1000 }),
  ].join("\n") + "\n";
  assert.equal(
    Buffer.byteLength(replacementText, "utf8"),
    Buffer.byteLength(fs.readFileSync(file, "utf8"), "utf8"),
    "fixture must keep an identical byte length",
  );
  const files = await resolveQuWorkSessionFiles(envFor(home));
  const cursors = {};
  const opts = { ...PROJECT_OPTIONS };

  // Stable read: baseline is accepted once in both ledgers.
  const first = await parseFiles(files, cursors, tmp, opts);
  assert.equal(first.result.eventsAggregated, 3);
  assert.equal(first.result.deferredMigrations, 0);
  assert.equal(sumRows(first.rows, "input_tokens"), 350);
  assert.equal(sumRows(first.rows, "output_tokens"), 40);
  assert.equal(sumRows(readLatestProjectRows(tmp), "input_tokens"), 350);
  assert.equal(sumRows(readLatestProjectRows(tmp), "output_tokens"), 40);

  // Make the file look changed, then rewrite to an equal-length different
  // transcript immediately after the first read. The post-decode verification
  // read must detect the digest/size/time mismatch and defer.
  const touched = new Date(Date.now() + 5000);
  fs.utimesSync(file, touched, touched);
  let fired = false;
  const hooks = {
    afterFirstRead: async () => {
      if (fired) return;
      fired = true;
      fs.writeFileSync(file, replacementText);
    },
  };
  const concurrent = await parseFiles(files, cursors, tmp, { ...opts, snapshotTestHooks: hooks });
  assert.equal(fired, true, "hook must fire during the read");
  assert.equal(concurrent.result.eventsAggregated, 0);
  assert.equal(concurrent.result.deferredMigrations, 1);
  assert.equal(sumRows(concurrent.rows, "input_tokens"), 350, "hourly ledger unchanged");
  assert.equal(sumRows(concurrent.rows, "output_tokens"), 40);
  assert.equal(sumRows(readLatestProjectRows(tmp), "input_tokens"), 350, "project ledger unchanged");
  assert.equal(sumRows(readLatestProjectRows(tmp), "output_tokens"), 40);

  // Retry on the settled file: trusted replacement subtracts the old hourly
  // and project contributions and applies the new cross-bucket transcript once.
  const retry = await parseFiles(files, cursors, tmp, opts);
  assert.equal(retry.result.eventsAggregated, 3);
  assert.equal(retry.result.deferredMigrations, 0);
  assert.equal(sumRows(retry.rows, "input_tokens"), 777);
  assert.equal(sumRows(retry.rows, "output_tokens"), 70);
  assert.equal(sumRows(retry.rows, "conversation_count"), 3);
  assert.equal(sumRows(readLatestProjectRows(tmp), "input_tokens"), 777);
  assert.equal(sumRows(readLatestProjectRows(tmp), "output_tokens"), 70);
  assert.equal(sumRows(readLatestProjectRows(tmp), "conversation_count"), 3);

  const repeat = await parseFiles(files, cursors, tmp, opts);
  assert.equal(repeat.result.eventsAggregated, 0);
  assert.equal(repeat.result.bucketsQueued, 0);
  assert.equal(sumRows(repeat.rows, "input_tokens"), 777);
  assert.equal(sumRows(readLatestProjectRows(tmp), "input_tokens"), 777);
});

test("concurrent append during read defers and retries without double counting", async () => {
  const tmp = makeTmp();
  const home = path.join(tmp, "home");
  const projectDir = makeProjectDir(tmp);
  const file = writeSessionFile(home, "proj", "sess-stable-append", "session.v4.jsonl", [
    headerLine("sess-stable-append", projectDir),
    contextLine(1),
    usageMessageLine({ seq: 2, input: 100, output: 10, cacheRead: 0, time: T0 + 1000 }),
  ].join("\n") + "\n");
  const appendedLine = usageMessageLine({ seq: 3, input: 200, output: 20, cacheRead: 0, time: T0 + 2000 });
  const files = await resolveQuWorkSessionFiles(envFor(home));
  const cursors = {};
  const opts = { ...PROJECT_OPTIONS };

  await parseFiles(files, cursors, tmp, opts);
  const touched = new Date(Date.now() + 5000);
  fs.utimesSync(file, touched, touched);
  let fired = false;
  const hooks = {
    afterFirstRead: async () => {
      if (fired) return;
      fired = true;
      fs.appendFileSync(file, `${appendedLine}\n`);
    },
  };
  const concurrent = await parseFiles(files, cursors, tmp, { ...opts, snapshotTestHooks: hooks });
  assert.equal(fired, true);
  assert.equal(concurrent.result.eventsAggregated, 0);
  assert.equal(concurrent.result.deferredMigrations, 1);
  assert.equal(sumRows(concurrent.rows, "input_tokens"), 100);
  assert.equal(sumRows(readLatestProjectRows(tmp), "input_tokens"), 100);

  const retry = await parseFiles(files, cursors, tmp, opts);
  assert.equal(retry.result.eventsAggregated, 1);
  assert.equal(retry.result.deferredMigrations, 0);
  assert.equal(sumRows(retry.rows, "input_tokens"), 300);
  assert.equal(sumRows(retry.rows, "output_tokens"), 30);
  assert.equal(sumRows(readLatestProjectRows(tmp), "input_tokens"), 300);
  assert.equal(sumRows(readLatestProjectRows(tmp), "output_tokens"), 30);

  const repeat = await parseFiles(files, cursors, tmp, opts);
  assert.equal(repeat.result.eventsAggregated, 0);
  assert.equal(sumRows(repeat.rows, "input_tokens"), 300);
  assert.equal(sumRows(readLatestProjectRows(tmp), "input_tokens"), 300);
});

test("concurrent atomic file replacement during read defers and retries as a full replacement", async () => {
  const tmp = makeTmp();
  const home = path.join(tmp, "home");
  const projectDir = makeProjectDir(tmp);
  const file = writeSessionFile(home, "proj", "sess-stable-replace", "session.v4.jsonl", [
    headerLine("sess-stable-replace", projectDir),
    contextLine(1),
    usageMessageLine({ seq: 2, input: 100, output: 10, cacheRead: 0, time: T0 + 1000 }),
  ].join("\n") + "\n");
  const replacementPath = path.join(path.dirname(file), "session.v4.jsonl.next");
  const replacementText = [
    headerLine("sess-stable-replace", projectDir),
    contextLine(1),
    usageMessageLine({ seq: 5, input: 500, output: 40, cacheRead: 0, time: T0 + 5000 }),
  ].join("\n") + "\n";
  const files = await resolveQuWorkSessionFiles(envFor(home));
  const cursors = {};
  const opts = { ...PROJECT_OPTIONS };

  await parseFiles(files, cursors, tmp, opts);
  const touched = new Date(Date.now() + 5000);
  fs.utimesSync(file, touched, touched);
  let fired = false;
  const hooks = {
    afterFirstRead: async () => {
      if (fired) return;
      fired = true;
      fs.writeFileSync(replacementPath, replacementText);
      fs.renameSync(replacementPath, file);
    },
  };
  const concurrent = await parseFiles(files, cursors, tmp, { ...opts, snapshotTestHooks: hooks });
  assert.equal(fired, true);
  assert.equal(concurrent.result.eventsAggregated, 0);
  assert.equal(concurrent.result.deferredMigrations, 1);
  assert.equal(sumRows(concurrent.rows, "input_tokens"), 100);
  assert.equal(sumRows(readLatestProjectRows(tmp), "input_tokens"), 100);

  const retry = await parseFiles(files, cursors, tmp, opts);
  assert.equal(retry.result.eventsAggregated, 1);
  assert.equal(retry.result.deferredMigrations, 0);
  assert.equal(sumRows(retry.rows, "input_tokens"), 500, "old contribution must be replaced, not added");
  assert.equal(sumRows(retry.rows, "output_tokens"), 40);
  assert.equal(sumRows(readLatestProjectRows(tmp), "input_tokens"), 500);
  assert.equal(sumRows(readLatestProjectRows(tmp), "output_tokens"), 40);

  const repeat = await parseFiles(files, cursors, tmp, opts);
  assert.equal(repeat.result.eventsAggregated, 0);
  assert.equal(sumRows(repeat.rows, "input_tokens"), 500);
  assert.equal(sumRows(readLatestProjectRows(tmp), "input_tokens"), 500);
});

test("session analytics and the QuWork ledger converge after equal-length rewrite and append", async () => {
  const sessionAnalytics = require("../src/lib/session-analytics");
  const { readDshSessions, resetDshIncrementalCacheForTests } = sessionAnalytics;
  resetDshIncrementalCacheForTests();
  const tmp = makeTmp();
  const home = path.join(tmp, "profile");
  const quworkHome = path.join(home, ".qurwork-desktop-dsh", ".dsh");
  const file = path.join(quworkHome, "sessions", "proj", "sess-sync", "session.v4.jsonl");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const firstText = [
    headerLine("sess-sync"),
    contextLine(1),
    usageMessageLine({ seq: 2, input: 1000, output: 200, cacheRead: 200, time: T0 + 1000 }),
  ].join("\n") + "\n";
  const rewrittenText = [
    headerLine("sess-sync"),
    contextLine(1),
    usageMessageLine({ seq: 2, input: 3000, output: 500, cacheRead: 900, time: T0 + 1000 }),
  ].join("\n") + "\n";
  // usageMessageLine embeds seqCounter-based ids, so compare lengths after
  // replacing digits only; both events stay one line and same length.
  assert.equal(Buffer.byteLength(rewrittenText), Buffer.byteLength(firstText));
  fs.writeFileSync(file, firstText);
  const files = await resolveQuWorkSessionFiles(envFor(quworkHome));
  const cursors = {};
  const ledgerTotals = (parsed) => parsed.rows.reduce((sum, row) => sum + (row.total_tokens || 0), 0);
  const first = await parseFiles(files, cursors, tmp);
  const firstRow = (await readDshSessions({ home, source: "quwork", verifyRead: true }))[0].row;
  assert.equal(firstRow.total_tokens, 1400);
  assert.equal(ledgerTotals(first), 1400, "first scan session stat matches ledger");
  fs.unlinkSync(path.join(tmp, "queue.jsonl"));

  fs.writeFileSync(file, rewrittenText);
  const second = await parseFiles(files, cursors, tmp);
  const rewrittenRow = (await readDshSessions({ home, source: "quwork", verifyRead: true }))[0].row;
  assert.equal(ledgerTotals(second), 4400, "same-length rewrite is corrected in the ledger");
  assert.equal(rewrittenRow.total_tokens, 4400, "session analytics converges on the rewritten file");

  fs.appendFileSync(file, `${usageMessageLine({ seq: 3, input: 23, output: 7, cacheRead: 0, time: T0 + 2000 })}\n`);
  const third = await parseFiles(files, cursors, tmp);
  const appendedRow = (await readDshSessions({ home, source: "quwork", verifyRead: true }))[0].row;
  assert.equal(ledgerTotals(third), 4430);
  assert.equal(appendedRow.total_tokens, 4430, "append is reflected in both views");
  const repeat = await parseFiles(files, cursors, tmp);
  const repeatRow = (await readDshSessions({ home, source: "quwork", verifyRead: true }))[0].row;
  assert.equal(repeat.result.eventsAggregated, 0);
  assert.equal(ledgerTotals(repeat), 4430);
  assert.equal(repeatRow.total_tokens, 4430);
});