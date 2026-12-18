#!/usr/bin/env node
"use strict";
/*
 * TT-DOUBAO-V2 research-only marker scanner (read-only, metadata-only).
 *
 * Scans LevelDB/SSTable files of a local store directory in fixed-size chunks
 * and counts ASCII marker occurrences. It never decodes or prints record
 * content, message text, IDs, or credentials; output is counts only.
 *
 * Usage:
 *   node leveldb-marker-scan.cjs --dir=<leveldb dir> [--dir=<another>]
 */
const fs = require("node:fs");
const path = require("node:path");

const MARKERS = [
  "context_window_usage",
  "contextWindowUsage",
  "prompt_tokens",
  "completion_tokens",
  "input_tokens",
  "output_tokens",
  "total_tokens",
  "token_usage",
  "usage",
  "inputTokens",
  "outputTokens",
  "totalTokens",
  "cached_tokens",
  "cache_read_input_tokens",
  "reasoning_tokens",
  "mainTaskDataMap",
  "chatTaskDataMap",
  "receivedMessages",
];

function args(name) {
  const prefix = `--${name}=`;
  return process.argv
    .slice(2)
    .filter((v) => v.startsWith(prefix))
    .map((v) => v.slice(prefix.length))
    .filter(Boolean);
}

const dirs = args("dir");
if (dirs.length === 0) {
  console.error("Research-only scanner. Supply at least one --dir=<leveldb dir>. No action taken.");
  process.exit(2);
}

const CHUNK = 4 * 1024 * 1024;

function scanFile(file) {
  const counts = Object.fromEntries(MARKERS.map((m) => [m, 0]));
  const fd = fs.openSync(file, "r");
  const size = fs.fstatSync(fd).size;
  let pos = 0;
  let carry = Buffer.alloc(0);
  const maxMarker = Math.max(...MARKERS.map((m) => m.length)) - 1;
  try {
    while (pos < size) {
      const len = Math.min(CHUNK, size - pos);
      const buf = Buffer.allocUnsafe(len);
      fs.readSync(fd, buf, 0, len, pos);
      const hay = carry.length ? Buffer.concat([carry, buf]) : buf;
      for (const m of MARKERS) {
        counts[m] += countOccurrences(hay, m);
      }
      carry = hay.subarray(hay.length - Math.min(maxMarker, hay.length));
      pos += len;
    }
  } finally {
    fs.closeSync(fd);
  }
  return { size, counts };
}

function countOccurrences(hay, needle) {
  const n = Buffer.from(needle, "ascii");
  let idx = hay.indexOf(n);
  let total = 0;
  while (idx !== -1) {
    total += 1;
    idx = hay.indexOf(n, idx + n.length);
  }
  return total;
}

const report = [];
for (const rawDir of dirs) {
  const dir = path.resolve(rawDir);
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    report.push({ dir: path.basename(dir), error: error.code || "read-error" });
    continue;
  }
  const files = [];
  let dirTotal = 0;
  for (const e of entries) {
    if (!e.isFile()) continue;
    if (!/\.(ldb|log|sst)$/i.test(e.name)) continue;
    const full = path.join(dir, e.name);
    const { size, counts } = scanFile(full);
    dirTotal += size;
    const hit = Object.fromEntries(Object.entries(counts).filter(([, v]) => v > 0));
    files.push({ name: e.name, bytes: size, markers: hit });
  }
  const aggregated = {};
  for (const f of files) {
    for (const [k, v] of Object.entries(f.markers)) aggregated[k] = (aggregated[k] || 0) + v;
  }
  report.push({
    dir: path.basename(dir),
    totalBytes: dirTotal,
    filesScanned: files.length,
    aggregatedMarkers: aggregated,
    eBuckets: files.length > 20 ? files.slice(0, 20) : files,
  });
}

console.log(JSON.stringify({ scannedAt: new Date().toISOString(), stores: report }, null, 2));