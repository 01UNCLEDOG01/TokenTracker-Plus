"use strict";

// W27 safeStatSize error semantics: missing/non-regular paths mean an empty
// backlog, while permission/IO failures must not become a successful empty drain.

const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const { safeStatSize, drainQueueToCloud } = require("../src/lib/sync/queue-upload");
const { UPLOAD_INFLIGHT_FILE } = require("../src/lib/upload-queue");
const { publicAnonFor, bindPublicInstance } = require("./helpers/public-instance-fixture");

function err(code, message = code) {
  return Object.assign(new Error(message), { code });
}

async function withMockStat(impl, run) {
  const original = fsp.stat;
  fsp.stat = impl;
  try {
    return await run();
  } finally {
    fsp.stat = original;
  }
}

test("safeStatSize treats missing paths and non-files as an empty backlog", async () => {
  await withMockStat(async (p) => {
    if (p === "missing") throw err("ENOENT");
    if (p === "non-dir") throw err("ENOTDIR");
    return { isFile: () => false, size: 42 };
  }, async () => {
    assert.equal(await safeStatSize("missing"), 0);
    assert.equal(await safeStatSize("non-dir"), 0);
    assert.equal(await safeStatSize("directory"), 0);
  });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-w27-stat-"));
  try {
    const emptyFile = path.join(dir, "empty.jsonl");
    fs.writeFileSync(emptyFile, "");
    assert.equal(await safeStatSize(emptyFile), 0);
    assert.equal(await safeStatSize(path.join(dir, "missing.jsonl")), 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("safeStatSize propagates permission, IO and descriptor-exhaustion faults", async () => {
  for (const code of ["EACCES", "EPERM", "EIO", "EMFILE"]) {
    await withMockStat(async () => { throw err(code); }, async () => {
      await assert.rejects(safeStatSize("queue.jsonl"), (e) => e.code === code);
    });
  }
});

test("drainQueueToCloud propagates a queue stat failure without acking offset or confirming baseline", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-w27-drain-"));
  const queuePath = path.join(dir, "queue.jsonl");
  const statePath = path.join(dir, "queue.state.json");
  const inflightPath = path.join(dir, UPLOAD_INFLIGHT_FILE);
  const row = JSON.stringify({ source: "p", model: "m", hour_start: "2026-01-01T00:00:00Z", total_tokens: 5 }) + "\n";
  try {
    fs.writeFileSync(queuePath, row);
    fs.writeFileSync(statePath, JSON.stringify({ offset: 0, cloudBaselineOffset: 0 }));
    fs.writeFileSync(inflightPath, JSON.stringify({ since: "2026-01-01T00:00:00Z" }));
    const originalStat = fsp.stat;
    await withMockStat(async (p, ...args) => {
      if (p === queuePath) throw err("EACCES");
      return originalStat(p, ...args);
    }, async () => {
      await assert.rejects(drainQueueToCloud({
        baseUrl: "https://fixture.invalid", anonKey: "anon", deviceToken: "tok",
        queuePath, queueStatePath: statePath, maxBatches: 1, batchSize: 1, maxDurationMs: 5000,
      }), (e) => e.code === "EACCES");
    });
    const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
    assert.equal(state.offset, 0);
    assert.equal(state.cloudBaselineOffset, undefined);
    assert.equal(fs.existsSync(inflightPath), false);
    assert.equal(fs.readFileSync(queuePath, "utf8"), row);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function setupCmdSyncStatCase(t, initialFailMode) {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), "tt-w27-cmd-sync-"));
  const tracker = path.join(home, ".tokentracker", "tracker");
  await fsp.mkdir(tracker, { recursive: true });
  await fsp.writeFile(path.join(tracker, "cloud-sync-pref.json"), JSON.stringify({ enabled: true }));
  const queuePath = path.join(tracker, "queue.jsonl");
  const queueStatePath = path.join(tracker, "queue.state.json");
  const markerPath = path.join(home, "stat-fail-marker");
  const row = JSON.stringify({
    source: "fixture", model: "fixture-model", hour_start: "2026-10-01T00:00:00.000Z",
    input_tokens: 100, output_tokens: 0, cached_input_tokens: 0, cache_creation_input_tokens: 0,
    reasoning_output_tokens: 0, total_tokens: 100, billable_total_tokens: 100,
    total_cost_usd: 0, conversation_count: 1,
  }) + "\n";
  await fsp.writeFile(queuePath, row);
  await fsp.writeFile(queueStatePath, JSON.stringify({ offset: 0, cloudBaselineOffset: 0 }));
  if (initialFailMode === "always") await fsp.writeFile(markerPath, "1");

  let failMode = initialFailMode;
  const ingestBodies = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", async () => {
      if (req.url === "/functions/tokentracker-ingest") {
        ingestBodies.push(JSON.parse(raw));
        if (failMode === "after-upload") await fsp.writeFile(markerPath, "1");
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, inserted: 1, skipped: 0 }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end("{}");
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await fsp.rm(home, { recursive: true, force: true });
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  await bindPublicInstance(tracker, baseUrl, publicAnonFor("w27-cmd-sync"), {
    deviceToken: "fixture-token", deviceTokenBaseUrl: baseUrl,
  });

  const run = (mode) => new Promise((resolve, reject) => {
    const script = `
      const fsSync = require("node:fs");
      const fsp = require("node:fs/promises");
      const realStat = fsp.stat;
      const queuePath = ${JSON.stringify(queuePath)};
      const markerPath = ${JSON.stringify(markerPath)};
      const mode = process.env.W27_STAT_FAIL_MODE || "never";
      fsp.stat = async function (p, ...args) {
        if (p === queuePath && (mode === "always" || (mode === "after-upload" && fsSync.existsSync(markerPath)))) {
          const e = new Error("injected queue stat EACCES");
          e.code = "EACCES";
          throw e;
        }
        return realStat.call(this, p, ...args);
      };
      require(${JSON.stringify(path.resolve(__dirname, "../src/commands/sync.js"))})
        .cmdSync(process.argv.slice(1), ${JSON.stringify({ trackerDataDir: tracker, home, scanSources: [] })})
        .then(() => { process.exitCode = 0; })
        .catch((e) => { console.error("SYNC_ERR " + (e.code || "") + " " + (e.message || e)); process.exitCode = 1; });
    `;
    const child = spawn(process.execPath, ["-e", script, "--", "--auto"], {
      env: {
        PATH: path.dirname(process.execPath), SystemRoot: process.env.SystemRoot || "",
        HOME: home, USERPROFILE: home, CODEX_HOME: path.join(home, ".codex"),
        APPDATA: path.join(home, "AppData", "Roaming"), LOCALAPPDATA: path.join(home, "AppData", "Local"),
        XDG_DATA_HOME: path.join(home, ".local", "share"),
        TOKENTRACKER_AUTO_RETRY_NO_SPAWN: "1", TOKENTRACKER_WSL_MODE: "native-only",
        W27_STAT_FAIL_MODE: mode,
      },
    });
    let stderr = "";
    child.stdout.resume();
    child.stderr.on("data", (c) => { stderr += c; });
    child.on("error", reject);
    child.on("exit", (code) => resolve({ code, stderr }));
  });

  return {
    tracker, queuePath, queueStatePath, markerPath, ingestBodies, run,
    setMode: (mode) => { failMode = mode; },
    originalQueue: row,
  };
}

test("cmdSync pre-upload stat failure fails closed, records bounded retry, and recovers without duplicate upload", async (t) => {
  const x = await setupCmdSyncStatCase(t, "always");
  try {
    const before = Date.now();
    const failed = await x.run("always");
    assert.notEqual(failed.code, 0, "stat failure must not report success");
    assert.match(failed.stderr, /SYNC_ERR EACCES/);
    assert.equal(x.ingestBodies.length, 0);
    assert.equal(await fsp.readFile(x.queuePath, "utf8"), x.originalQueue);
    const stateAfterFail = JSON.parse(await fsp.readFile(x.queueStatePath, "utf8"));
    assert.equal(stateAfterFail.offset, 0);
    assert.equal(stateAfterFail.cloudBaselineOffset, 0);
    assert.equal(fs.existsSync(path.join(x.tracker, UPLOAD_INFLIGHT_FILE)), false);
    const throttle = JSON.parse(await fsp.readFile(path.join(x.tracker, "upload.throttle.json"), "utf8"));
    assert.equal(throttle.lastErrorCode, "EACCES");
    assert.ok(throttle.nextAllowedAtMs > before);
    const retry = JSON.parse(await fsp.readFile(path.join(x.tracker, "auto.retry.json"), "utf8"));
    assert.equal(retry.reason, "queue-stat");
    assert.equal(retry.retryAtMs, throttle.nextAllowedAtMs);

    // A repeated stat fault must keep/advance the retry marker, never clear it
    // or report a completed run merely because the pending size is unknown.
    const secondFailed = await x.run("always");
    assert.notEqual(secondFailed.code, 0);
    assert.equal(x.ingestBodies.length, 0);
    const throttle2 = JSON.parse(await fsp.readFile(path.join(x.tracker, "upload.throttle.json"), "utf8"));
    assert.ok(throttle2.backoffStep > throttle.backoffStep);
    assert.ok(throttle2.nextAllowedAtMs >= throttle.nextAllowedAtMs);
    const retry2 = JSON.parse(await fsp.readFile(path.join(x.tracker, "auto.retry.json"), "utf8"));
    assert.equal(retry2.reason, "queue-stat");
    assert.equal(retry2.retryAtMs, throttle2.nextAllowedAtMs);
    assert.equal(JSON.parse(await fsp.readFile(x.queueStatePath, "utf8")).offset, 0);

    // Advance only the recorded backoff (existing retry mechanism), then verify recovery.
    throttle2.nextAllowedAtMs = Date.now() - 1;
    throttle2.backoffUntilMs = Date.now() - 1;
    await fsp.writeFile(path.join(x.tracker, "upload.throttle.json"), JSON.stringify(throttle2));
    x.setMode("never");
    const recovered = await x.run("never");
    assert.equal(recovered.code, 0, recovered.stderr);
    assert.equal(x.ingestBodies.length, 1);
    assert.equal(await fsp.readFile(x.queuePath, "utf8"), x.originalQueue);
    const stateAfterRecovery = JSON.parse(await fsp.readFile(x.queueStatePath, "utf8"));
    assert.equal(stateAfterRecovery.offset, Buffer.byteLength(x.originalQueue));
    assert.equal(stateAfterRecovery.cloudBaselineOffset, Buffer.byteLength(x.originalQueue));
    assert.equal(fs.existsSync(path.join(x.tracker, "auto.retry.json")), false);

    // A subsequent run must not re-upload the already acknowledged row.
    const again = await x.run("never");
    assert.equal(again.code, 0, again.stderr);
    assert.equal(x.ingestBodies.length, 1);
  } finally {
    await fsp.rm(x.tracker, { recursive: true, force: true }).catch(() => {});
  }
});

test("cmdSync stat failure with cloud sync disabled does not recreate or schedule a retry", async (t) => {
  const x = await setupCmdSyncStatCase(t, "always");
  try {
    await fsp.writeFile(path.join(x.tracker, "cloud-sync-pref.json"), JSON.stringify({ enabled: false }));
    await fsp.writeFile(path.join(x.tracker, "auto.retry.json"), JSON.stringify({
      version: 1, retryAtMs: Date.now() + 60_000, reason: "backlog", pendingBytes: 10,
    }));
    const failed = await x.run("always");
    assert.notEqual(failed.code, 0, "a stat failure must still fail closed without an upload path");
    assert.match(failed.stderr, /SYNC_ERR EACCES/);
    assert.equal(x.ingestBodies.length, 0);
    assert.equal(await fsp.readFile(x.queuePath, "utf8"), x.originalQueue);
    assert.equal(JSON.parse(await fsp.readFile(x.queueStatePath, "utf8")).offset, 0);
    assert.equal(fs.existsSync(path.join(x.tracker, "auto.retry.json")), false,
      "opt-out clears legacy retries and a local stat fault must not recreate one");
    const throttlePath = path.join(x.tracker, "upload.throttle.json");
    assert.equal(fs.existsSync(throttlePath), false, "no upload failure/backoff is recorded while upload is disabled");
  } finally {
    await fsp.rm(x.tracker, { recursive: true, force: true }).catch(() => {});
  }
});

test("auto-retry worker fires a queue-stat retry whose pendingBytes is only the 0 placeholder", async (t) => {
  const { buildAutoRetryScript } = require("../src/lib/sync/auto-retry");
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "tt-w27-retry-worker-"));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  const retryPath = path.join(dir, "auto.retry.json");
  const markerPath = path.join(dir, "spawned.txt");
  const trackerScript = path.join(dir, "tracker.js");
  await fsp.writeFile(trackerScript, `require("node:fs").writeFileSync(${JSON.stringify(markerPath)}, process.argv.slice(2).join(" "));\n`);
  const scriptPath = path.join(dir, "retry-worker.cjs");
  await fsp.writeFile(scriptPath, buildAutoRetryScript({
    retryPath, trackerBinPath: trackerScript, fallbackPkg: "unused", delayMs: 10,
  }));
  const runWorker = () => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [scriptPath], { env: { ...process.env } });
    let stderr = "";
    child.stderr.on("data", (c) => { stderr += c; });
    child.on("error", reject);
    child.on("exit", (code) => resolve({ code, stderr }));
  });
  try {
    await fsp.writeFile(retryPath, JSON.stringify({
      version: 1, retryAtMs: Date.now() + 300, reason: "queue-stat", pendingBytes: 0,
      source: "auto-queue-stat", syncSource: "gemini",
    }));
    const first = await runWorker();
    assert.equal(first.code, 0, first.stderr);
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && !fs.existsSync(markerPath)) await new Promise((r) => setTimeout(r, 25));
    assert.equal(fs.existsSync(markerPath), true,
      "the retry worker must fire even when pendingBytes is the unknown-size placeholder 0");
    const argv = await fsp.readFile(markerPath, "utf8");
    assert.match(argv, /--auto/);
    assert.match(argv, /--from-retry/);
    assert.match(argv, /--source gemini/);

    // Negative: the worker's cancellation check is the retry deadline, not the
    // pendingBytes field. A far-future deadline must not spawn a sync early.
    await fsp.rm(markerPath, { force: true });
    await fsp.writeFile(retryPath, JSON.stringify({
      version: 1, retryAtMs: Date.now() + 5000, reason: "queue-stat", pendingBytes: 0,
      source: "auto-queue-stat", syncSource: "gemini",
    }));
    const second = await runWorker();
    assert.equal(second.code, 0, second.stderr);
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(fs.existsSync(markerPath), false);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

test("cmdSync post-upload stat failure fails closed after acknowledging the batch, then recovers safely", async (t) => {
  const x = await setupCmdSyncStatCase(t, "after-upload");
  try {
    const failed = await x.run("after-upload");
    assert.notEqual(failed.code, 0, "stat failure must not report success");
    assert.match(failed.stderr, /SYNC_ERR EACCES/);
    assert.equal(x.ingestBodies.length, 1, "upload itself completed once");
    const acked = Buffer.byteLength(x.originalQueue);
    const stateAfterFail = JSON.parse(await fsp.readFile(x.queueStatePath, "utf8"));
    assert.equal(stateAfterFail.offset, acked);
    assert.equal(stateAfterFail.cloudBaselineOffset, acked);
    assert.equal(fs.existsSync(path.join(x.tracker, UPLOAD_INFLIGHT_FILE)), false);
    assert.equal(await fsp.readFile(x.queuePath, "utf8"), x.originalQueue);
    const throttle = JSON.parse(await fsp.readFile(path.join(x.tracker, "upload.throttle.json"), "utf8"));
    assert.equal(throttle.lastErrorCode, "EACCES");
    const retry = JSON.parse(await fsp.readFile(path.join(x.tracker, "auto.retry.json"), "utf8"));
    assert.equal(retry.reason, "queue-stat");

    throttle.nextAllowedAtMs = Date.now() - 1;
    throttle.backoffUntilMs = Date.now() - 1;
    await fsp.writeFile(path.join(x.tracker, "upload.throttle.json"), JSON.stringify(throttle));
    x.setMode("never");
    const recovered = await x.run("never");
    assert.equal(recovered.code, 0, recovered.stderr);
    assert.equal(x.ingestBodies.length, 1, "recovery must not duplicate the acknowledged batch");
    assert.equal(fs.existsSync(path.join(x.tracker, "auto.retry.json")), false);
  } finally {
    await fsp.rm(x.tracker, { recursive: true, force: true }).catch(() => {});
  }
});
