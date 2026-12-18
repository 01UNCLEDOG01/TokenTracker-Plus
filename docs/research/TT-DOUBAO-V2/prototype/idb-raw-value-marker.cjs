#!/usr/bin/env node
"use strict";
/*
 * TT-DOUBAO-V2 research-only raw-value marker counter (read-only, metadata-only).
 *
 * Iterates decompressed IndexedDB LevelDB values (SSTable blocks and WAL write
 * batches) and counts raw ASCII marker occurrences inside each value buffer.
 * This catches markers that are invisible to a naive byte scan because the
 * blocks are Snappy-compressed. Only counts are printed; no value is decoded,
 * rendered, or persisted.
 *
 * Usage:
 *   node idb-raw-value-marker.cjs --module=<doubao-idb.js> --dir=<store dir> [--marker=context_window_usage]
 */
const fs = require("node:fs");
const path = require("node:path");

function arg(name, fallback = "") {
  const prefix = `--${name}=`;
  const hit = process.argv.slice(2).find((v) => v.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : fallback;
}
function args(name) {
  const prefix = `--${name}=`;
  return process.argv
    .slice(2)
    .filter((v) => v.startsWith(prefix))
    .map((v) => v.slice(prefix.length))
    .filter(Boolean);
}

const modulePath = arg("module");
const dirs = args("dir");
const marker = arg("marker", "context_window_usage");
if (!modulePath || dirs.length === 0) {
  console.error("Research-only counter. Supply --module=<doubao-idb.js> and --dir=<store dir>. No action taken.");
  process.exit(2);
}

const idb = require(path.resolve(modulePath));
const needle = Buffer.from(marker, "ascii");

const report = [];
for (const rawDir of dirs) {
  const dir = path.resolve(rawDir);
  let values = 0;
  let valuesWithMarker = 0;
  let occurrences = 0;
  let readErrors = 0;

  const visit = (buf) => {
    values += 1;
    let idx = buf.indexOf(needle);
    let local = 0;
    while (idx !== -1) {
      local += 1;
      idx = buf.indexOf(needle, idx + needle.length);
    }
    if (local > 0) {
      valuesWithMarker += 1;
      occurrences += local;
    }
  };

  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name);
    if (!/\.ldb$/i.test(name) && !/\.log$/i.test(name)) continue;
    const buf = fs.readFileSync(full);
    try {
      if (/\.ldb$/i.test(name)) {
        for (const v of idb.sstableValues(buf)) visit(v);
      } else {
        idb.parseLevelDbLogChunk(buf, (record) => {
          for (const v of idb.writeBatchValues(record)) visit(v);
        });
      }
    } catch {
      readErrors += 1;
    }
  }

  report.push({
    store: path.basename(dir),
    marker,
    decompressedValuesScanned: values,
    valuesContainingMarker: valuesWithMarker,
    markerOccurrences: occurrences,
    fileReadErrors: readErrors,
  });
}

console.log(JSON.stringify({ scannedAt: new Date().toISOString(), results: report }, null, 2));