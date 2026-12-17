"use strict";
// Search text inside an ASAR without extracting to disk.
const fs = require("node:fs");
const file = process.argv[2];
const needle = process.argv[3];
// Match the optional path argument as a literal case-insensitive substring
// instead of compiling it into a RegExp (prevents regex injection from argv).
const pathFilter = String(process.argv[4] || "").toLowerCase();
const maxHits = Number(process.argv[5] || 40);
const fd = fs.openSync(file, "r");
const head = Buffer.alloc(16);
fs.readSync(fd, head, 0, 16, 0);
const headerPickleSize = head.readUInt32LE(4);
const headerBuf = Buffer.alloc(headerPickleSize);
fs.readSync(fd, headerBuf, 0, headerPickleSize, 8);
const header = JSON.parse(headerBuf.subarray(8, 8 + headerBuf.readUInt32LE(4)).toString("utf8"));
const baseOffset = 8 + headerPickleSize;
const entries = [];
(function walk(node, prefix) {
  if (node.files) for (const [n, c] of Object.entries(node.files)) walk(c, prefix ? prefix + "/" + n : n);
  else entries.push({ path: prefix, size: Number(node.size), offset: Number(node.offset) });
})(header, "");
let hits = 0;
for (const e of entries) {
  if ((pathFilter && !e.path.toLowerCase().includes(pathFilter)) || e.size > 12 * 1024 * 1024 || !Number.isFinite(e.offset)) continue;
  const buf = Buffer.alloc(e.size);
  fs.readSync(fd, buf, 0, e.size, baseOffset + e.offset);
  const text = buf.toString("utf8");
  let idx = text.indexOf(needle);
  if (idx === -1) continue;
  hits += 1;
  console.log("FILE " + e.path);
  let shown = 0;
  while (idx !== -1 && shown < 3) {
    const lineStart = text.lastIndexOf("\n", idx) + 1;
    const lineEnd = text.indexOf("\n", idx);
    const line = text.slice(lineStart, lineEnd === -1 ? undefined : lineEnd).trim();
    console.log("  " + line.slice(Math.max(0, line.indexOf(needle) - 180), line.indexOf(needle) + 260));
    idx = text.indexOf(needle, idx + needle.length);
    shown += 1;
  }
  if (hits >= maxHits) break;
}
console.log("HITS=" + hits);
fs.closeSync(fd);