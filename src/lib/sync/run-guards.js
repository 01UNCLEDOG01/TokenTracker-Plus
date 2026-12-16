"use strict";
// E3-C Batch 4: parse-failure diagnostics, sync lock acquisition, skip markers and
// cursor-checkpoint throttle extracted from src/commands/sync.js. Function bodies
// are byte-identical to the baseline.
const fs = require("node:fs/promises");
const path = require("node:path");
const { openLock, inspectLock, writeJson } = require("../fs");
const { sleep } = require("./helpers");

const NOTIFY_LOCK_WAIT_MS = 130_000;

const NOTIFY_LOCK_POLL_MS = 5_000;

const PRIORITY_LOCK_WAIT_MS = 90_000;

const PRIORITY_LOCK_POLL_MS = 250;

let autoParseFailureLogDir = null;

function recordAutoParseFailure(label, err) {
  if (!autoParseFailureLogDir) return;
  try {
    const fssync = require("node:fs");
    const markerPath = path.join(autoParseFailureLogDir, "sync.parse-failures.json");
    let state = {};
    try {
      state = JSON.parse(fssync.readFileSync(markerPath, "utf8"));
    } catch {
      state = {};
    }
    if (!state || typeof state !== "object") state = {};
    const at = new Date().toISOString();
    const failures = state.failures && typeof state.failures === "object" ? state.failures : {};
    const entry = failures[label] && typeof failures[label] === "object" ? failures[label] : {};
    entry.count = Number(entry.count || 0) + 1;
    entry.last_message = String((err && err.message) || err).slice(0, 500);
    entry.last_at = at;
    failures[label] = entry;
    state.updatedAt = at;
    state.failures = failures;
    fssync.writeFileSync(markerPath, JSON.stringify(state, null, 2));
  } catch {
    // 诊断标记写不进去也不能干扰主流程。
  }
}

function warnProviderParseFailure(label, err, opts) {
  if (opts?.auto) {
    recordAutoParseFailure(label, err);
    return;
  }
  process.stderr.write(`${label} sync: ${err && err.message ? err.message : err}\n`);
}

function setAutoParseFailureLogDir(dir) {
  autoParseFailureLogDir = dir;
}

async function acquireSyncLock(
  lockPath,
  opts,
  {
    notifyWaitMs = NOTIFY_LOCK_WAIT_MS,
    notifyPollMs = NOTIFY_LOCK_POLL_MS,
    priorityWaitMs = PRIORITY_LOCK_WAIT_MS,
    priorityPollMs = PRIORITY_LOCK_POLL_MS,
  } = {},
) {
  const waitsForPriority = Boolean(opts.waitForLock || opts.drain || opts.publishAccount);
  let lock = await openLock(lockPath, {
    quietIfLocked: opts.auto || waitsForPriority,
  });
  if (lock) return lock;

  if (waitsForPriority) {
    const deadline = Date.now() + Math.max(0, priorityWaitMs);
    while (!lock && Date.now() < deadline) {
      const remaining = deadline - Date.now();
      await sleep(Math.min(Math.max(1, priorityPollMs), remaining));
      lock = await openLock(lockPath, { quietIfLocked: true });
    }
    if (!lock) {
      const error = new Error(
        "SYNC_BUSY: another sync is still running; no refresh was performed",
      );
      error.code = "SYNC_BUSY";
      throw error;
    }
    return lock;
  }

  if (!opts.fromNotify || notifyWaitMs <= 0) return null;

  // One low-frequency waiter coalesces every notify that lands behind an
  // active native/background sync. This avoids both losing the final Codex
  // turn and spawning a fleet of idle retry processes during a long scan.
  const waiter = await openLock(`${lockPath}.notify-wait`, {
    quietIfLocked: true,
  });
  if (!waiter) return null;

  try {
    const deadline = Date.now() + notifyWaitMs;
    while (!lock && Date.now() < deadline) {
      const remaining = deadline - Date.now();
      await sleep(Math.min(Math.max(1, notifyPollMs), remaining));
      lock = await openLock(lockPath, { quietIfLocked: true });
    }
    return lock;
  } finally {
    await waiter.release();
  }
}

const SYNC_SKIP_MARKER = "sync.skip.json";

const CURSOR_CHECKPOINT_INTERVAL_MS = 30_000;

async function recordSyncSkip(trackerDir, lockPath) {
  const holder = await inspectLock(lockPath);
  const reason = holder.exists && holder.pid && !holder.alive ? "lock_debris" : "lock_busy";
  const detail = !holder.exists
    ? "sync lock could not be acquired"
    : holder.pid
      ? `sync lock held by pid ${holder.pid} (${holder.alive ? "running" : "not running"})`
      : "sync lock has no owner record";
  await writeJson(path.join(trackerDir, SYNC_SKIP_MARKER), {
    reason,
    detail,
    at: new Date().toISOString(),
    lockPath,
  });
  return `Sync skipped: ${reason} — ${detail}\n`;
}

async function clearSyncSkip(trackerDir) {
  try {
    await fs.unlink(path.join(trackerDir, SYNC_SKIP_MARKER));
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
}

function createCursorCommitThrottle({ commit, intervalMs = 30_000, clock = Date.now } = {}) {
  let inFlight = null;
  let lastAt = 0;
  const run = async () => {
    try {
      await commit();
    } catch { /* best-effort — the tail commit surfaces real failures */ }
  };
  return {
    async checkpoint(force = false) {
      if (inFlight) await inFlight;
      const now = clock();
      if (!force && now - lastAt < intervalMs) return;
      lastAt = now;
      const pending = run();
      inFlight = pending;
      try {
        await pending;
      } finally {
        if (inFlight === pending) inFlight = null;
      }
    },
    get lastAt() {
      return lastAt;
    },
  };
}

module.exports = {
  recordAutoParseFailure,
  warnProviderParseFailure,
  setAutoParseFailureLogDir,
  acquireSyncLock,
  recordSyncSkip,
  clearSyncSkip,
  createCursorCommitThrottle,
  NOTIFY_LOCK_WAIT_MS,
  NOTIFY_LOCK_POLL_MS,
  PRIORITY_LOCK_WAIT_MS,
  PRIORITY_LOCK_POLL_MS,
  SYNC_SKIP_MARKER,
  CURSOR_CHECKPOINT_INTERVAL_MS,
  autoParseFailureLogDir,
};
