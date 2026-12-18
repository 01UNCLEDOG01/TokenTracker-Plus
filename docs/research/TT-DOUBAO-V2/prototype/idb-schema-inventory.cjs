#!/usr/bin/env node
"use strict";
/*
 * TT-DOUBAO-V2 research-only IndexedDB schema inventory (read-only, metadata-only).
 *
 * Decodes Chromium IndexedDB LevelDB values in memory and reports ONLY the
 * object key paths, value types and counts found inside them. Message text,
 * prompts, IDs and credentials are never printed.
 *
 * Usage:
 *   node idb-schema-inventory.cjs --module=<doubao-idb.js> --dir=<store dir> [--dir=...]
 */
const fs = require("node:fs");
const path = require("node:path");

function arg(name) {
  const prefix = `--${name}=`;
  const hit = process.argv.slice(2).find((v) => v.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : "";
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
if (!modulePath || dirs.length === 0) {
  console.error("Research-only scanner. Supply --module=<doubao-idb.js> and --dir=<store dir>. No action taken.");
  process.exit(2);
}

const idb = require(path.resolve(modulePath));
const KEYWORD = /(token|usage|cost|quota|billing|precision)/i;

function decodeValue(buf) {
  if (!buf || buf.length < 20) return null;
  let candidate = buf;
  if (buf[0] === 0x0a) {
    const inner = idb.imSdkJournalValue(buf);
    if (inner) candidate = inner;
  }
  try {
    return idb.decodeIdbValue(candidate);
  } catch {
    return null;
  }
}

const paths = new Map();
let decoded = 0;
let decodeFailures = 0;

function record(p, value) {
  const entry = paths.get(p) || { count: 0, types: new Set() };
  entry.count += 1;
  entry.types.add(value === null ? "null" : Array.isArray(value) ? "array" : typeof value);
  paths.set(p, entry);
}

function walk(value, prefix, depth) {
  if (depth > 5) return;
  if (Array.isArray(value)) {
    for (const item of value.slice(0, 2)) {
      if (item && typeof item === "object") walk(item, `${prefix}[]`, depth + 1);
    }
    return;
  }
  if (value && typeof value === "object") {
    for (const k of Object.keys(value)) {
      const p = prefix ? `${prefix}.${k}` : k;
      record(p, value[k]);
      walk(value[k], p, depth + 1);
    }
  }
}

function eachValue(storeDir, cb) {
  for (const name of fs.readdirSync(storeDir)) {
    const full = path.join(storeDir, name);
    if (!/\.(ldb|log)$/i.test(name)) continue;
    const buf = fs.readFileSync(full);
    if (/\.ldb$/i.test(name)) {
      try {
        for (const v of idb.sstableValues(buf)) cb(v);
      } catch {
        decodeFailures += 1;
      }
    } else {
      try {
        idb.parseLevelDbLogChunk(buf, (record) => {
          for (const v of idb.writeBatchValues(record)) cb(v);
        });
      } catch {
        decodeFailures += 1;
      }
    }
  }
}

const perStore = [];
for (const rawDir of dirs) {
  const dir = path.resolve(rawDir);
  const beforePaths = paths.size;
  const beforeDecoded = decoded;
  eachValue(dir, (valueBuf) => {
    const value = decodeValue(valueBuf);
    if (!value) {
      decodeFailures += 1;
      return;
    }
    decoded += 1;
    walk(value, "", 0);
  });
  perStore.push({
    store: path.basename(dir),
    decodedValues: decoded - beforeDecoded,
    distinctKeyPaths: paths.size - beforePaths,
  });
}

const sorted = [...paths.entries()].sort((a, b) => b[1].count - a[1].count);
const keywordPaths = sorted.filter(([k]) => KEYWORD.test(k));

console.log(
  JSON.stringify(
    {
      scannedAt: new Date().toISOString(),
      stores: perStore,
      decodedValues: decoded,
      decodeFailures,
      distinctKeyPaths: sorted.length,
      keywordKeyPaths: Object.fromEntries(keywordPaths.slice(0, 80)),
      topKeyPaths: Object.fromEntries(
        sorted.slice(0, 50).map(([k, v]) => [k, `${[...v.types].join("|")} x${v.count}`]),
      ),
      note: "key paths and type names only; no values, message text, IDs, or credentials",
    },
    null,
    2,
  ),
);