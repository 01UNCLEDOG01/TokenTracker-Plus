#!/usr/bin/env node
"use strict";
/*
 * TT-DOUBAO-V2 W01 snapshot tool (read-only, metadata-only).
 *
 * Produces a comparable JSON snapshot of a Doubao desktop profile:
 *   - IndexedDB store file counts/bytes/latest mtime
 *   - raw ASCII marker counts for context_window_usage / mainTaskDataMap
 *   - decoded structured usage event counts (via upstream doubao-idb.js)
 *   - agent workspace .sessions stats
 *
 * No message text, IDs, prompts, or credentials are read into the output.
 *
 * Usage:
 *   node w01-snapshot.cjs --profile=<...\User Data\Default> [--module=<doubao-idb.js>]
 */
const fs = require("node:fs");
const path = require("node:path");

function arg(name) {
  const prefix = `--${name}=`;
  const hit = process.argv.slice(2).find((v) => v.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : "";
}

const profile = arg("profile");
const modulePath = arg("module");
if (!profile) {
  console.error("Research-only snapshot. Supply --profile=<User Data/Default>. No action taken.");
  process.exit(2);
}

const MARKERS = ["context_window_usage", "mainTaskDataMap", "chatTaskDataMap", "input_tokens", "output_tokens"];
const CHUNK = 4 * 1024 * 1024;

function countInFile(file, marker) {
  const needle = Buffer.from(marker, "ascii");
  const fd = fs.openSync(file, "r");
  const size = fs.fstatSync(fd).size;
  let pos = 0;
  let carry = Buffer.alloc(0);
  let total = 0;
  try {
    while (pos < size) {
      const len = Math.min(CHUNK, size - pos);
      const buf = Buffer.allocUnsafe(len);
      fs.readSync(fd, buf, 0, len, pos);
      const hay = carry.length ? Buffer.concat([carry, buf]) : buf;
      let idx = hay.indexOf(needle);
      while (idx !== -1) {
        total += 1;
        idx = hay.indexOf(needle, idx + needle.length);
      }
      carry = hay.subarray(Math.max(0, hay.length - needle.length + 1));
      pos += len;
    }
  } finally {
    fs.closeSync(fd);
  }
  return total;
}

const idb = modulePath ? require(path.resolve(modulePath)) : null;
const indexedDbRoot = path.join(profile, "IndexedDB");
const stores = [];
let storesTotalBytes = 0;

if (fs.existsSync(indexedDbRoot)) {
  for (const entry of fs.readdirSync(indexedDbRoot, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/\.leveldb$/i.test(entry.name)) continue;
    const dir = path.join(indexedDbRoot, entry.name);
    const files = fs.readdirSync(dir).filter((n) => /\.(ldb|log)$/i.test(n));
    let bytes = 0;
    let latest = 0;
    const markers = Object.fromEntries(MARKERS.map((m) => [m, 0]));
    for (const name of fs.readdirSync(dir)) {
      const st = fs.statSync(path.join(dir, name));
      bytes += st.size;
      latest = Math.max(latest, st.mtimeMs);
    }
    for (const name of files) {
      const full = path.join(dir, name);
      for (const m of MARKERS) markers[m] += countInFile(full, m);
    }
    storesTotalBytes += bytes;
    let usageEvents = null;
    let deduped = null;
    if (idb) {
      try {
        const events = idb.harvestDoubaoIdbStore(dir, {}, Date.now(), {});
        const seen = new Set();
        for (const e of events) {
          seen.add(`${e.sessionId}|${e.messageId}|${idb.usageSignature(e.usage)}`);
        }
        usageEvents = events.length;
        deduped = seen.size;
      } catch {
        usageEvents = -1;
      }
    }
    stores.push({
      store: entry.name,
      dataFiles: files.length,
      bytes,
      latestWriteIso: latest ? new Date(latest).toISOString() : null,
      markers,
      usageEvents,
      dedupedUsageEvents: deduped,
    });
  }
}

// workspace stats: support both classic (.doubao) and work (.doubaowork) layouts
const workspaceCandidates = [
  path.join(profile, ".doubaowork", "agent_mode", "workspace"),
  path.join(profile, ".doubao", "agent_mode", "workspace"),
];
const workspaces = [];
for (const ws of workspaceCandidates) {
  const sessionsDir = path.join(ws, ".sessions");
  if (!fs.existsSync(sessionsDir)) continue;
  let dirs = 0;
  let trajectoryFiles = 0;
  let bytes = 0;
  let newest = 0;
  for (const d of fs.readdirSync(sessionsDir, { withFileTypes: true })) {
    if (!d.isDirectory()) continue;
    dirs += 1;
    const walk = (dir) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (e.name === "trajectory.jsonl") {
          const st = fs.statSync(p);
          trajectoryFiles += 1;
          bytes += st.size;
          newest = Math.max(newest, st.mtimeMs);
        }
      }
    };
    walk(path.join(sessionsDir, d.name));
  }
  workspaces.push({
    workspace: path.basename(path.dirname(path.dirname(ws))) + "/" + path.basename(ws),
    sessionDirs: dirs,
    trajectoryFiles,
    trajectoryBytes: bytes,
    newestTrajectoryIso: newest ? new Date(newest).toISOString() : null,
  });
}

console.log(
  JSON.stringify(
    {
      snapshotAt: new Date().toISOString(),
      profile,
      storesTotalBytes,
      stores,
      workspaces,
      note: "metadata only: file sizes, mtimes, marker counts, decoded event counts",
    },
    null,
    2,
  ),
);