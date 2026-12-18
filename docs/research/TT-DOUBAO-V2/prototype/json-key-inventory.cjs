#!/usr/bin/env node
"use strict";
/*
 * TT-DOUBAO-V2 research-only JSON key inventory (read-only, metadata-only).
 *
 * Scans binary LevelDB files of a store directory for JSON object key tokens
 * ("name":) and reports ONLY the key names and their counts. Values, message
 * text, IDs, and credentials are never decoded or printed.
 *
 * Usage:
 *   node json-key-inventory.cjs --dir=<leveldb dir> [--match=usage]
 */
const fs = require("node:fs");
const path = require("node:path");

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

const KEY_RE = /"([A-Za-z_][A-Za-z0-9_]{1,48})"\s*:/g;

function inventory(file) {
  const counts = new Map();
  const fd = fs.openSync(file, "r");
  const size = fs.fstatSync(fd).size;
  const CHUNK = 8 * 1024 * 1024;
  let pos = 0;
  let carry = Buffer.alloc(0);
  try {
    while (pos < size) {
      const len = Math.min(CHUNK, size - pos);
      const buf = Buffer.allocUnsafe(len);
      fs.readSync(fd, buf, 0, len, pos);
      const text = (carry.length ? Buffer.concat([carry, buf]) : buf).toString("latin1");
      for (const m of text.matchAll(KEY_RE)) counts.set(m[1], (counts.get(m[1]) || 0) + 1);
      carry = Buffer.from(text.slice(-256), "latin1");
      pos += len;
    }
  } finally {
    fs.closeSync(fd);
  }
  return counts;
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
  const aggregate = new Map();
  let files = 0;
  for (const e of entries) {
    if (!e.isFile() || !/\.(ldb|log)$/i.test(e.name)) continue;
    files += 1;
    for (const [k, v] of inventory(path.join(dir, e.name))) {
      aggregate.set(k, (aggregate.get(k) || 0) + v);
    }
  }
  const sorted = [...aggregate.entries()].sort((a, b) => b[1] - a[1]);
  const interesting = sorted.filter(([k]) => /(token|usage|cost|quota|billing|model|cache|precision)/i.test(k));
  report.push({
    dir: path.basename(dir),
    filesScanned: files,
    distinctJsonKeys: sorted.length,
    interestingKeys: Object.fromEntries(interesting.slice(0, 60)),
    topKeys: Object.fromEntries(sorted.slice(0, 30)),
  });
}

console.log(JSON.stringify({ scannedAt: new Date().toISOString(), stores: report }, null, 2));