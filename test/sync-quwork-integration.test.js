"use strict";

/**
 * TT-QUWORK-V1 integration closeout:
 * minimal sufficient coverage for source-scoped / auto / manual / background
 * sync ownership, DSH isolation, independent QuWork cursors and ledgers,
 * E3-C facade parity, restart and deferral recovery.
 */

const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const { cmdSync } = require("../src/commands/sync");
const {
  AUTO_SYNC_SOURCES,
  normalizeSyncSource,
  resolveAutoSourceScope,
} = require("../src/lib/sync/helpers");
const {
  resolveQuWorkSessionFiles,
  parseQuWorkIncremental,
} = require("../src/lib/rollout");
const { withHome } = require("./helpers/with-home");

const REPO_ROOT = path.resolve(__dirname, "..");
const T0 = new Date("2026-12-16T16:46:24.333Z").getTime();
const ENV_KEYS = [
  "QUWORK_DSH_HOME",
  "TOKENTRACKER_QUWORK_HOME",
  "DSH_HOME",
  "TOKENTRACKER_DSH_HOME",
  "CODEX_HOME",
  "CODE_HOME",
  "GEMINI_HOME",
  "OPENCODE_HOME",
  "XDG_DATA_HOME",
  "WORKBUDDY_HOME",
];

function qwHeader(id, cwd) {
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

function qwContext(seq, model = "deepseek-flash") {
  return JSON.stringify({
    type: "request/context",
    seq,
    time: T0,
    data: { provider: "qurwork", model, contextWindow: 1000000 },
  });
}

function qwUsageMessageLine({
  seq,
  time,
  input = 100,
  output = 20,
  cacheRead = 0,
  model = "deepseek-flash",
  responseModel = "deepseek-v4-1-flash-261214",
}) {
  const usage = {
    inputTokens: input,
    outputTokens: output,
    totalTokens: input + output + cacheRead,
    cacheReadTokens: cacheRead,
  };
  return JSON.stringify({
    type: "assistant/message",
    seq,
    time: time ?? T0 + seq * 1000,
    data: {
      turn: 1,
      step: seq,
      message: {
        role: "assistant",
        content: [],
        id: `msg-${seq}`,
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

function dshHeader(id, cwd) {
  return JSON.stringify({ type: "session", version: 0, id, createdAt: T0, cwd });
}

function dshRequestHeader(seq, model = "deepseek-v4-pro") {
  return JSON.stringify({
    type: "request/header",
    seq,
    time: T0,
    data: { header: { config: { provider: "deepseek-official", model } } },
  });
}

function dshAssistant(seq, { input = 200, output = 50, time = T0 + 1000 } = {}) {
  return JSON.stringify({
    type: "assistant/message",
    seq,
    time,
    data: {
      turn: 1,
      step: seq,
      message: {
        role: "assistant",
        content: [],
        source: { model: "deepseek-v4-pro" },
        id: `dsh-${seq}`,
      },
      usage: { inputTokens: input, outputTokens: output, cacheReadTokens: 0 },
    },
  });
}

function makeFixture(tmp, { quwork = true, dsh = false, sessionId = "sess-qw-shared" } = {}) {
  const projectDir = path.join(tmp, "project");
  fs.mkdirSync(path.join(projectDir, ".git"), { recursive: true });
  fs.writeFileSync(
    path.join(projectDir, ".git", "config"),
    '[remote "origin"]\n\turl = https://github.com/example/quwork-project.git\n',
  );
  const quworkRoot = path.join(tmp, "quwork-root");
  const dshRoot = path.join(tmp, ".dsh");
  let quworkFile = null;
  let dshFile = null;
  if (quwork) {
    const dir = path.join(quworkRoot, "sessions", "proj", sessionId);
    fs.mkdirSync(dir, { recursive: true });
    quworkFile = path.join(dir, "session.v4.jsonl");
    fs.writeFileSync(
      quworkFile,
      [
        qwHeader(sessionId, projectDir),
        qwContext(1),
        qwUsageMessageLine({ seq: 2, input: 100, output: 10, time: T0 + 1000 }),
        qwUsageMessageLine({ seq: 3, input: 200, output: 20, time: T0 + 30 * 60 * 1000 }),
      ].join("\n") + "\n",
    );
  }
  if (dsh) {
    const dir = path.join(dshRoot, "sessions", "proj", sessionId);
    fs.mkdirSync(dir, { recursive: true });
    dshFile = path.join(dir, "session.jsonl");
    fs.writeFileSync(
      dshFile,
      [
        dshHeader(sessionId, projectDir),
        dshRequestHeader(0),
        dshAssistant(1, { input: 200, output: 50, time: T0 + 5000 }),
      ].join("\n") + "\n",
    );
  }
  return { projectDir, quworkRoot, quworkFile, dshRoot, dshFile, trackerDir: path.join(tmp, ".tokentracker", "tracker") };
}

async function withSyncEnv(tmp, fixture, fn) {
  const prev = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  const restoreHome = withHome(tmp);
  try {
    process.env.QUWORK_DSH_HOME = fixture.quworkRoot;
    process.env.DSH_HOME = fixture.dshRoot;
    process.env.CODEX_HOME = path.join(tmp, ".codex");
    process.env.CODE_HOME = path.join(tmp, ".code");
    process.env.GEMINI_HOME = path.join(tmp, ".gemini");
    process.env.OPENCODE_HOME = path.join(tmp, ".opencode");
    process.env.XDG_DATA_HOME = path.join(tmp, ".local", "share");
    process.env.WORKBUDDY_HOME = path.join(tmp, ".workbuddy");
    return await fn();
  } finally {
    restoreHome();
    for (const key of ENV_KEYS) {
      if (prev[key] === undefined) delete process.env[key];
      else process.env[key] = prev[key];
    }
  }
}

function readJsonLines(filePath) {
  if (!fs.existsSync(filePath)) return [];
  return fs.readFileSync(filePath, "utf8").split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
}

function latestRows(rows, keyFn) {
  const latest = new Map();
  for (const row of rows) latest.set(keyFn(row), row);
  return [...latest.values()];
}

function hourlyRowsFor(trackerDir, source) {
  return latestRows(
    readJsonLines(path.join(trackerDir, "queue.jsonl")),
    (row) => `${row.source}|${row.model}|${row.hour_start}`,
  ).filter((row) => row.source === source);
}

function projectRowsFor(trackerDir, source) {
  return latestRows(
    readJsonLines(path.join(trackerDir, "project.queue.jsonl")),
    (row) => `${row.source}|${row.project_key}|${row.hour_start}`,
  ).filter((row) => row.source === source);
}

function sum(rows, field) {
  return rows.reduce((total, row) => total + (Number(row[field]) || 0), 0);
}

function stripVolatileRow(row) {
  const copy = { ...row };
  delete copy.updated_at;
  delete copy.updatedAt;
  return copy;
}

function readCursors(trackerDir) {
  const cursorPath = path.join(trackerDir, "cursors.json");
  if (fs.existsSync(cursorPath)) return JSON.parse(fs.readFileSync(cursorPath, "utf8"));
  return null;
}

function canonicalPathKey(filePath) {
  let resolved = filePath;
  try {
    resolved = path.join(fs.realpathSync.native(path.dirname(filePath)), path.basename(filePath));
  } catch {
    resolved = path.resolve(filePath);
  }
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function cursorEntryFor(state, filePath) {
  const entries = state && typeof state === "object" ? state.files : null;
  if (!entries || typeof entries !== "object") return null;
  const wanted = canonicalPathKey(filePath);
  for (const [key, value] of Object.entries(entries)) {
    if (canonicalPathKey(key) === wanted) return value;
  }
  return null;
}

function runSyncInFreshProcess(args) {
  const script = [
    `const { cmdSync } = require(${JSON.stringify(path.join(REPO_ROOT, "src/commands/sync"))});`,
    `cmdSync(${JSON.stringify(args)}).then(() => process.exit(0), (error) => { console.error(error && error.stack || error); process.exit(1); });`,
  ].join("\n");
  execFileSync(process.execPath, ["-e", script], {
    cwd: REPO_ROOT,
    env: process.env,
    stdio: "pipe",
    timeout: 90000,
  });
}

test("specified source=quwork sync persists independent cursors, hourly buckets and project buckets across restart", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tt-qw-sync-source-"));
  const fixture = makeFixture(tmp);
  try {
    await withSyncEnv(tmp, fixture, async () => {
      await cmdSync(["--auto", "--from-notify", "--source=quwork"]);
      const hourly = hourlyRowsFor(fixture.trackerDir, "quwork");
      const projects = projectRowsFor(fixture.trackerDir, "quwork");
      assert.equal(hourly.length, 2, "two half-hour buckets");
      assert.equal(sum(hourly, "input_tokens"), 300);
      assert.equal(sum(hourly, "output_tokens"), 30);
      assert.equal(sum(hourly, "total_tokens"), 330);
      assert.equal(sum(hourly, "conversation_count"), 2);
      assert.equal(projects.length, 2, "two project buckets");
      assert.equal(projects[0].project_key, "example/quwork-project");
      assert.equal(sum(projects, "input_tokens"), 300);
      assert.equal(sum(projects, "total_tokens"), 330);
      assert.equal(hourlyRowsFor(fixture.trackerDir, "dsh").length, 0, "source filter excludes DSH");

      const cursors = readCursors(fixture.trackerDir);
      assert.ok(cursors?.quwork, "QuWork cursor persisted under its own key");
      assert.equal(
        cursorEntryFor(cursors.quwork, fixture.quworkFile)?.sessionId,
        "sess-qw-shared",
      );
      assert.equal(cursors?.dsh, undefined, "DSH cursor not created by source=quwork");
      assert.ok(
        Object.keys(cursors.hourly?.buckets || {}).filter((key) => key.startsWith("quwork|")).length >= 2,
        "hourly state carries QuWork buckets",
      );

      const queueBeforeRestart = fs.readFileSync(path.join(fixture.trackerDir, "queue.jsonl"));
      const projectBeforeRestart = fs.readFileSync(path.join(fixture.trackerDir, "project.queue.jsonl"));
      const hourlyBeforeRepeat = hourly.map(stripVolatileRow);
      runSyncInFreshProcess(["--auto", "--from-notify", "--source=quwork"]);
      assert.deepEqual(
        fs.readFileSync(path.join(fixture.trackerDir, "queue.jsonl")),
        queueBeforeRestart,
        "fresh process restart must not replay QuWork usage",
      );
      assert.deepEqual(
        fs.readFileSync(path.join(fixture.trackerDir, "project.queue.jsonl")),
        projectBeforeRestart,
        "fresh process restart must not replay project usage",
      );

      await cmdSync(["--auto", "--from-notify", "--source=quwork"]);
      assert.deepEqual(hourlyRowsFor(fixture.trackerDir, "quwork").map(stripVolatileRow), hourlyBeforeRepeat);
      assert.equal(hourlyRowsFor(fixture.trackerDir, "quwork").length, 2);
      assert.equal(sum(hourlyRowsFor(fixture.trackerDir, "quwork"), "input_tokens"), 300);
    });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("auto sync recognizes QuWork and produces the same ledgers as manual source sync", async () => {
  assert.equal(AUTO_SYNC_SOURCES.has("quwork"), true, "AUTO_SYNC_SOURCES includes quwork");
  assert.equal(normalizeSyncSource(" QuWork "), "quwork");
  assert.equal(resolveAutoSourceScope({ auto: true, fromNotify: true, source: "quwork" }), "quwork");
  assert.equal(resolveAutoSourceScope({ auto: true, fromRetry: true, source: "QUWORK" }), "quwork");

  const manualTmp = fs.mkdtempSync(path.join(os.tmpdir(), "tt-qw-sync-manual-"));
  const autoTmp = fs.mkdtempSync(path.join(os.tmpdir(), "tt-qw-sync-auto-"));
  try {
    const manualFixture = makeFixture(manualTmp);
    const autoFixture = makeFixture(autoTmp);
    const results = {};
    await withSyncEnv(manualTmp, manualFixture, async () => {
      await cmdSync([]);
      results.manualHourly = hourlyRowsFor(manualFixture.trackerDir, "quwork").map(stripVolatileRow).sort((a, b) => a.hour_start.localeCompare(b.hour_start));
      results.manualProject = projectRowsFor(manualFixture.trackerDir, "quwork").map(stripVolatileRow).sort((a, b) => a.hour_start.localeCompare(b.hour_start));
    });
    await withSyncEnv(autoTmp, autoFixture, async () => {
      await cmdSync(["--auto", "--from-notify", "--source=quwork"]);
      results.autoHourly = hourlyRowsFor(autoFixture.trackerDir, "quwork").map(stripVolatileRow).sort((a, b) => a.hour_start.localeCompare(b.hour_start));
      results.autoProject = projectRowsFor(autoFixture.trackerDir, "quwork").map(stripVolatileRow).sort((a, b) => a.hour_start.localeCompare(b.hour_start));
    });
    assert.equal(results.autoHourly.length, 2);
    assert.deepEqual(results.autoHourly, results.manualHourly, "auto and manual hourly rows match");
    assert.deepEqual(results.autoProject, results.manualProject, "auto and manual project rows match");

    // Plain auto scan (no explicit source) must also discover the isolated QuWork root.
    const autoAllTmp = fs.mkdtempSync(path.join(os.tmpdir(), "tt-qw-sync-auto-all-"));
    try {
      const autoAllFixture = makeFixture(autoAllTmp);
      await withSyncEnv(autoAllTmp, autoAllFixture, async () => {
        await cmdSync(["--auto", "--from-notify"]);
        const rows = hourlyRowsFor(autoAllFixture.trackerDir, "quwork");
        assert.equal(rows.length, 2);
        assert.equal(sum(rows, "total_tokens"), 330);
      });
    } finally {
      fs.rmSync(autoAllTmp, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(manualTmp, { recursive: true, force: true });
    fs.rmSync(autoTmp, { recursive: true, force: true });
  }
});

test("DSH and QuWork keep same session ids separate without duplicate collection", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tt-qw-sync-isolation-"));
  const fixture = makeFixture(tmp, { quwork: true, dsh: true, sessionId: "shared-session-id" });
  try {
    await withSyncEnv(tmp, fixture, async () => {
      await cmdSync(["--auto", "--from-notify", "--source=quwork"]);
      let qw = hourlyRowsFor(fixture.trackerDir, "quwork");
      let dsh = hourlyRowsFor(fixture.trackerDir, "dsh");
      assert.equal(qw.length, 2);
      assert.equal(sum(qw, "input_tokens"), 300);
      assert.equal(dsh.length, 0, "source=quwork does not scan DSH");

      await cmdSync(["--auto", "--from-notify", "--source=dsh"]);
      qw = hourlyRowsFor(fixture.trackerDir, "quwork");
      dsh = hourlyRowsFor(fixture.trackerDir, "dsh");
      assert.equal(sum(qw, "input_tokens"), 300, "QuWork unchanged by DSH sync");
      assert.equal(sum(dsh, "input_tokens"), 200);
      assert.equal(sum(dsh, "output_tokens"), 50);
      assert.equal(sum(dsh, "total_tokens"), 250);
      assert.equal(sum(projectRowsFor(fixture.trackerDir, "quwork"), "total_tokens"), 330);
      assert.equal(sum(projectRowsFor(fixture.trackerDir, "dsh"), "total_tokens"), 250);

      const cursors = readCursors(fixture.trackerDir);
      assert.ok(cursorEntryFor(cursors?.quwork, fixture.quworkFile));
      assert.ok(cursorEntryFor(cursors?.dsh, fixture.dshFile));
      assert.equal(cursorEntryFor(cursors.quwork, fixture.quworkFile).sessionId, "shared-session-id");
      assert.equal(cursorEntryFor(cursors.dsh, fixture.dshFile).sessionId, "shared-session-id");

      const queueBefore = fs.readFileSync(path.join(fixture.trackerDir, "queue.jsonl"));
      const projectBefore = fs.readFileSync(path.join(fixture.trackerDir, "project.queue.jsonl"));
      await cmdSync(["--auto", "--from-notify"]);
      assert.equal(sum(hourlyRowsFor(fixture.trackerDir, "quwork"), "input_tokens"), 300);
      assert.equal(sum(hourlyRowsFor(fixture.trackerDir, "dsh"), "input_tokens"), 200);
      assert.equal(hourlyRowsFor(fixture.trackerDir, "quwork").length, 2);
      assert.equal(hourlyRowsFor(fixture.trackerDir, "dsh").length, 1);
      assert.deepEqual(fs.readFileSync(path.join(fixture.trackerDir, "queue.jsonl")), queueBefore);
      assert.deepEqual(fs.readFileSync(path.join(fixture.trackerDir, "project.queue.jsonl")), projectBefore);
    });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("background lightweight sync preserves the existing source contract and all-local escalation includes QuWork", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tt-qw-sync-background-"));
  const fixture = makeFixture(tmp, { quwork: true, dsh: true, sessionId: "background-session-id" });
  try {
    await withSyncEnv(tmp, fixture, async () => {
      // Lightweight background refresh only walks BACKGROUND_AUTO_SYNC_SOURCES.
      // QuWork follows DSH: excluded from lightweight, included in all-local.
      await cmdSync(["--auto", "--background"]);
      assert.equal(hourlyRowsFor(fixture.trackerDir, "quwork").length, 0);
      assert.equal(hourlyRowsFor(fixture.trackerDir, "dsh").length, 0);
      assert.equal(cursorEntryFor(readCursors(fixture.trackerDir)?.quwork, fixture.quworkFile), null);

      await cmdSync(["--auto", "--background", "--all-local-sources"]);
      const qw = hourlyRowsFor(fixture.trackerDir, "quwork");
      const dsh = hourlyRowsFor(fixture.trackerDir, "dsh");
      assert.equal(sum(qw, "input_tokens"), 300);
      assert.equal(sum(qw, "output_tokens"), 30);
      assert.equal(sum(qw, "total_tokens"), 330);
      assert.equal(sum(dsh, "input_tokens"), 200);
      assert.equal(sum(dsh, "total_tokens"), 250);
      assert.equal(sum(projectRowsFor(fixture.trackerDir, "quwork"), "total_tokens"), 330);
      assert.equal(sum(projectRowsFor(fixture.trackerDir, "dsh"), "total_tokens"), 250);
      const cursors = readCursors(fixture.trackerDir);
      assert.ok(cursorEntryFor(cursors?.quwork, fixture.quworkFile));
      assert.ok(cursorEntryFor(cursors?.dsh, fixture.dshFile));

      // A repeat must not duplicate or rewrite committed rows.
      const queueBefore = fs.readFileSync(path.join(fixture.trackerDir, "queue.jsonl"));
      const projectBefore = fs.readFileSync(path.join(fixture.trackerDir, "project.queue.jsonl"));
      await cmdSync(["--auto", "--background", "--all-local-sources"]);
      assert.deepEqual(fs.readFileSync(path.join(fixture.trackerDir, "queue.jsonl")), queueBefore);
      assert.deepEqual(fs.readFileSync(path.join(fixture.trackerDir, "project.queue.jsonl")), projectBefore);
      assert.equal(sum(hourlyRowsFor(fixture.trackerDir, "quwork"), "total_tokens"), 330);
      assert.equal(sum(hourlyRowsFor(fixture.trackerDir, "dsh"), "total_tokens"), 250);
    });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("E3-C facade preserves QuWork rows versus the direct parser and recovers deferred rewrites idempotently", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tt-qw-sync-e3c-"));
  const fixture = makeFixture(tmp);
  try {
    await withSyncEnv(tmp, fixture, async () => {
      await cmdSync(["--auto", "--from-notify", "--source=quwork"]);
      const syncHourly = hourlyRowsFor(fixture.trackerDir, "quwork").map(stripVolatileRow).sort((a, b) => a.hour_start.localeCompare(b.hour_start));
      const syncProject = projectRowsFor(fixture.trackerDir, "quwork").map(stripVolatileRow).sort((a, b) => a.hour_start.localeCompare(b.hour_start));

      const directRoot = path.join(tmp, "direct");
      const directCursors = {};
      const files = await resolveQuWorkSessionFiles(process.env);
      const directResult = await parseQuWorkIncremental({
        sessionFiles: files,
        cursors: directCursors,
        queuePath: path.join(directRoot, "queue.jsonl"),
        projectQueuePath: path.join(directRoot, "project-queue.jsonl"),
      });
      assert.equal(directResult.eventsAggregated, 2);
      const directHourly = latestRows(
        readJsonLines(path.join(directRoot, "queue.jsonl")),
        (row) => `${row.source}|${row.model}|${row.hour_start}`,
      ).filter((row) => row.source === "quwork").map(stripVolatileRow).sort((a, b) => a.hour_start.localeCompare(b.hour_start));
      const directProject = latestRows(
        readJsonLines(path.join(directRoot, "project-queue.jsonl")),
        (row) => `${row.source}|${row.project_key}|${row.hour_start}`,
      ).filter((row) => row.source === "quwork").map(stripVolatileRow).sort((a, b) => a.hour_start.localeCompare(b.hour_start));
      assert.deepEqual(syncHourly, directHourly, "E3-C sync facade hourly rows match direct parser");
      assert.deepEqual(syncProject, directProject, "E3-C sync facade project rows match direct parser");

      // Exception recovery through cmdSync: untrusted header-only replacement
      // must defer while preserving old buckets; a later trusted complete rewrite
      // replaces (not adds) the old contribution; repeats stay idempotent.
      fs.writeFileSync(fixture.quworkFile, `${qwHeader("sess-qw-shared", fixture.projectDir)}\n`);
      await cmdSync(["--auto", "--from-notify", "--source=quwork"]);
      let hourly = hourlyRowsFor(fixture.trackerDir, "quwork");
      assert.equal(sum(hourly, "input_tokens"), 300, "deferred rewrite keeps prior usage");
      assert.equal(sum(hourly, "total_tokens"), 330);
      const cursorsAfterDefer = readCursors(fixture.trackerDir);
      assert.equal(cursorsAfterDefer.quwork.deferredMigrations?.count, 1);
      assert.deepEqual(cursorsAfterDefer.quwork.deferredMigrations?.reasons, ["replacement-has-no-usage"]);

      fs.writeFileSync(
        fixture.quworkFile,
        [
          qwHeader("sess-qw-shared", fixture.projectDir),
          qwContext(1),
          qwUsageMessageLine({ seq: 2, input: 500, output: 40, time: T0 + 40 * 60 * 1000 }),
          qwUsageMessageLine({ seq: 3, input: 200, output: 20, time: T0 + 70 * 60 * 1000 }),
        ].join("\n") + "\n",
      );
      await cmdSync(["--auto", "--from-notify", "--source=quwork"]);
      hourly = hourlyRowsFor(fixture.trackerDir, "quwork");
      assert.equal(sum(hourly, "input_tokens"), 700);
      assert.equal(sum(hourly, "output_tokens"), 60);
      assert.equal(sum(hourly, "total_tokens"), 760);
      assert.equal(hourly.length, 3, "old bucket retained only as zeroed correction");
      const byHour = Object.fromEntries(hourly.map((row) => [row.hour_start, row]));
      assert.equal(byHour["2026-12-16T16:30:00.000Z"]?.total_tokens || 0, 0, "old contribution deducted");
      assert.equal(byHour["2026-12-16T17:00:00.000Z"]?.total_tokens, 540, "new 17:00 contribution replaces old 17:00 usage");
      assert.equal(byHour["2026-12-16T17:30:00.000Z"]?.total_tokens, 220, "new cross-bucket contribution written");
      assert.equal(hourly.filter((row) => row.total_tokens > 0).length, 2);
      const projectAfter = projectRowsFor(fixture.trackerDir, "quwork");
      assert.equal(sum(projectAfter, "total_tokens"), 760);
      assert.equal(projectAfter.filter((row) => row.total_tokens > 0).length, 2);
      assert.equal(projectAfter.find((row) => row.hour_start === "2026-12-16T16:30:00.000Z")?.total_tokens || 0, 0);
      assert.equal(readCursors(fixture.trackerDir).quwork.deferredMigrations, undefined);

      const queueAfterRecovery = fs.readFileSync(path.join(fixture.trackerDir, "queue.jsonl"));
      const projectAfterRecovery = fs.readFileSync(path.join(fixture.trackerDir, "project.queue.jsonl"));
      await cmdSync(["--auto", "--from-notify", "--source=quwork"]);
      assert.deepEqual(fs.readFileSync(path.join(fixture.trackerDir, "queue.jsonl")), queueAfterRecovery);
      assert.deepEqual(fs.readFileSync(path.join(fixture.trackerDir, "project.queue.jsonl")), projectAfterRecovery);
      assert.equal(sum(hourlyRowsFor(fixture.trackerDir, "quwork"), "total_tokens"), 760);
    });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
