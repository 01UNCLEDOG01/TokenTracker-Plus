"use strict";
// E3-C Batch 3: auto-retry scheduling helpers extracted from src/commands/sync.js.
// Function bodies are byte-identical to the baseline.
const fs = require("node:fs/promises");
const path = require("node:path");
const cp = require("node:child_process");
const { readJson, writeJson } = require("../fs");
const { coerceRetryMs, normalizeSyncSource } = require("./helpers");

async function scheduleAutoRetry({
  trackerDir,
  retryAtMs,
  reason,
  pendingBytes,
  source,
  syncSource,
  autoRetryNoSpawn,
}) {
  const retryMs = coerceRetryMs(retryAtMs);
  if (!retryMs) return { scheduled: false, retryAtMs: 0 };

  const retryPath = path.join(trackerDir, AUTO_RETRY_FILENAME);
  const nowMs = Date.now();
  const existing = await readJson(retryPath);
  const existingMs = coerceRetryMs(existing?.retryAtMs);
  const normalizedSyncSource = normalizeSyncSource(syncSource);
  if (existingMs && existingMs >= retryMs - 1000) {
    const existingSyncSource = normalizeSyncSource(existing?.syncSource);
    if (existingSyncSource !== normalizedSyncSource) {
      await writeJson(
        retryPath,
        buildAutoRetryPayload({
          retryMs: existingMs,
          nowMs,
          reason,
          pendingBytes,
          source,
          syncSource: normalizedSyncSource,
        }),
      );
    }
    return { scheduled: false, retryAtMs: existingMs };
  }

  const payload = buildAutoRetryPayload({
    retryMs,
    nowMs,
    reason,
    pendingBytes,
    source,
    syncSource: normalizedSyncSource,
  });

  await writeJson(retryPath, payload);

  const delayMs = Math.min(AUTO_RETRY_MAX_DELAY_MS, Math.max(0, retryMs - nowMs));
  if (delayMs <= 0) return { scheduled: false, retryAtMs: retryMs };
  if (autoRetryNoSpawn) {
    return { scheduled: false, retryAtMs: retryMs };
  }

  spawnAutoRetryProcess({
    retryPath,
    trackerBinPath: path.join(trackerDir, "app", "bin", "tracker.js"),
    fallbackPkg: "tokentracker-cli",
    delayMs,
  });
  return { scheduled: true, retryAtMs: retryMs };
}

function buildAutoRetryPayload({ retryMs, nowMs, reason, pendingBytes, source, syncSource }) {
  const payload = {
    version: 1,
    retryAtMs: retryMs,
    retryAt: new Date(retryMs).toISOString(),
    reason: typeof reason === "string" && reason.length > 0 ? reason : "throttled",
    pendingBytes: Math.max(0, Number(pendingBytes || 0)),
    scheduledAt: new Date(nowMs).toISOString(),
    source: typeof source === "string" ? source : "auto",
  };
  if (syncSource) payload.syncSource = syncSource;
  return payload;
}

async function clearAutoRetry(trackerDir) {
  const retryPath = path.join(trackerDir, AUTO_RETRY_FILENAME);
  await fs.unlink(retryPath).catch(() => {});
}

function spawnAutoRetryProcess({ retryPath, trackerBinPath, fallbackPkg, delayMs }) {
  const script = buildAutoRetryScript({ retryPath, trackerBinPath, fallbackPkg, delayMs });
  try {
    const child = cp.spawn(process.execPath, ["-e", script], {
      detached: true,
      stdio: "ignore",
      env: process.env,
    });
    child.unref();
  } catch (_e) {}
}

function buildAutoRetryScript({ retryPath, trackerBinPath, fallbackPkg, delayMs }) {
  return (
    `'use strict';\n` +
    `const fs = require('node:fs');\n` +
    `const cp = require('node:child_process');\n` +
    `const retryPath = ${JSON.stringify(retryPath)};\n` +
    `const trackerBinPath = ${JSON.stringify(trackerBinPath)};\n` +
    `const fallbackPkg = ${JSON.stringify(fallbackPkg)};\n` +
    `const delayMs = ${Math.max(0, Math.floor(delayMs || 0))};\n` +
    `setTimeout(() => {\n` +
    `  let payload = null;\n` +
    `  let retryAtMs = 0;\n` +
    `  try {\n` +
    `    const raw = fs.readFileSync(retryPath, 'utf8');\n` +
    `    payload = JSON.parse(raw);\n` +
    `    retryAtMs = Number(payload.retryAtMs || 0);\n` +
    `  } catch (_) {}\n` +
    `  if (!retryAtMs || Date.now() + 1000 < retryAtMs) process.exit(0);\n` +
    `  const argv = ['sync', '--auto', '--from-retry'];\n` +
    `  if (payload && typeof payload.syncSource === 'string' && payload.syncSource.trim()) {\n` +
    `    argv.push('--source', payload.syncSource.trim());\n` +
    `  }\n` +
    `  const cmd = fs.existsSync(trackerBinPath)\n` +
    `    ? [process.execPath, trackerBinPath, ...argv]\n` +
    `    : ['npx', '--yes', fallbackPkg, ...argv];\n` +
    `  try {\n` +
    `    const child = cp.spawn(cmd[0], cmd.slice(1), { detached: true, stdio: 'ignore', env: process.env });\n` +
    `    child.unref();\n` +
    `  } catch (_) {}\n` +
    `}, delayMs);\n`
  );
}

const AUTO_RETRY_FILENAME = "auto.retry.json";

const AUTO_RETRY_MAX_DELAY_MS = 2 * 60 * 60 * 1000;

module.exports = {
  scheduleAutoRetry,
  buildAutoRetryPayload,
  clearAutoRetry,
  spawnAutoRetryProcess,
  buildAutoRetryScript,
  AUTO_RETRY_FILENAME,
  AUTO_RETRY_MAX_DELAY_MS,
};
