#!/usr/bin/env node
"use strict";
/*
 * TT-DOUBAO-V2 research-only profile marker scan (read-only, metadata-only).
 *
 * Walks a desktop-app profile directory and counts raw ASCII marker occurrences
 * per file, skipping regenerable caches. Output is file paths + counts only; no
 * record content, message text, IDs, or credentials are decoded or printed.
 *
 * Usage:
 *   node profile-marker-scan.cjs --profile=<...\User Data\Default> [--marker=context_window_usage] [--max-file-mb=64]
 */
const fs = require("node:fs");
const path = require("node:path");

function arg(name, fallback = "") {
  const prefix = `--${name}=`;
  const hit = process.argv.slice(2).find((v) => v.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : fallback;
}

const profile = arg("profile");
const marker = arg("marker", "context_window_usage");
const maxFileBytes = Number(arg("max-file-mb", "64")) * 1024 * 1024;
if (!profile) {
  console.error("Research-only scanner. Supply --profile=<User Data/Default>. No action taken.");
  process.exit(2);
}

const SKIP_DIRS = new Set([
  "Cache",
  "Code Cache",
  "GPUCache",
  "DawnCache",
  "DawnGraphiteCache",
  "DawnWebGPUCache",
  "blob_storage",
  "Crashpad",
  "component_crx_cache",
  "extensions_crx_cache",
  "ShaderCache",
  "GrShaderCache",
  "GraphiteDawnCache",
  "Service Worker",
  "shared_proto_db",
  "VideoDecodeStats",
  "AutofillStripeDatabase",
]);

const needle = Buffer.from(marker, "ascii");
const CHUNK = 4 * 1024 * 1024;

function countFile(file) {
  const st = fs.statSync(file);
  if (st.size > maxFileBytes) return { count: -1, bytes: st.size, skipped: "too-large" };
  const fd = fs.openSync(file, "r");
  let pos = 0;
  let carry = Buffer.alloc(0);
  let total = 0;
  try {
    while (pos < st.size) {
      const len = Math.min(CHUNK, st.size - pos);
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
  return { count: total, bytes: st.size };
}

const hits = [];
let filesScanned = 0;
let bytesScanned = 0;
let tooLarge = 0;

const walk = (dir) => {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (SKIP_DIRS.has(e.name)) continue;
      walk(p);
      continue;
    }
    if (!e.isFile()) continue;
    let res;
    try {
      res = countFile(p);
    } catch {
      continue;
    }
    if (res.skipped) {
      tooLarge += 1;
      continue;
    }
    filesScanned += 1;
    bytesScanned += res.bytes;
    if (res.count > 0) {
      hits.push({ relativePath: path.relative(profile, p), count: res.count, bytes: res.bytes });
    }
  }
};

walk(profile);
hits.sort((a, b) => b.count - a.count);

console.log(
  JSON.stringify(
    {
      scannedAt: new Date().toISOString(),
      profile,
      marker,
      filesScanned,
      bytesScanned,
      filesSkippedTooLarge: tooLarge,
      filesWithMarker: hits.length,
      totalMarkerOccurrences: hits.reduce((s, h) => s + h.count, 0),
      hits: hits.slice(0, 40),
      note: "counts only; no record content is decoded or emitted",
    },
    null,
    2,
  ),
);