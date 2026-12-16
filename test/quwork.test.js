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
  await parseFiles(files, cursors, tmp);
  const state = Object.values(cursors.quwork.files)[0];
  assert.deepEqual(state.modelRoutes["deepseek-flash"].sourceModels, ["qurwork/deepseek-flash"]);
  assert.deepEqual(state.modelRoutes["deepseek-flash"].responseModels, ["deepseek-v4-1-flash-261214"]);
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

test("rewritten/truncated session file replaces old contribution instead of double counting", async () => {
  const tmp = makeTmp();
  const home = path.join(tmp, "home");
  const file = writeSessionFile(home, "proj", "sess-reset", "session.v4.jsonl", [
    headerLine("sess-reset"),
    contextLine(1),
    usageMessageLine({ seq: 2, input: 100, output: 10, cacheRead: 0, time: T0 + 1000 }),
    usageMessageLine({ seq: 3, input: 200, output: 20, cacheRead: 0, time: T0 + 2000 }),
  ].join("\n") + "\n");
  const files = await resolveQuWorkSessionFiles(envFor(home));
  const cursors = {};
  const first = await parseFiles(files, cursors, tmp);
  assert.equal(first.result.eventsAggregated, 2);
  assert.equal(first.rows[0].input_tokens, 300);

  // Rewrite with a shorter, complete transcript whose usage supersets the prior
  // bucket (including conversation_count) carrying a new aggregate total.
  fs.writeFileSync(file, [
    headerLine("sess-reset"),
    usageMessageLine({ seq: 5, input: 500, output: 40, cacheRead: 0, time: T0 + 5000 }),
    usageMessageLine({ seq: 6, input: 277, output: 30, cacheRead: 0, time: T0 + 6000 }),
  ].join("\n") + "\n");
  const second = await parseFiles(files, cursors, tmp);
  assert.equal(second.rows[0].input_tokens, 777);
  assert.equal(second.rows[0].output_tokens, 70);

  const repeat = await parseFiles(files, cursors, tmp);
  assert.equal(repeat.result.eventsAggregated, 0);
  assert.equal(repeat.result.bucketsQueued, 0);
});

test("a replacement that drops prior usage is deferred and keeps the old contribution", async () => {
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
  const dropped = await parseFiles(files, cursors, tmp);
  assert.equal(dropped.result.eventsAggregated, 0);
  assert.equal(dropped.result.deferredMigrations, 1);
  assert.equal(dropped.rows[0].input_tokens, 300);
  assert.equal(dropped.rows[0].output_tokens, 30);
});