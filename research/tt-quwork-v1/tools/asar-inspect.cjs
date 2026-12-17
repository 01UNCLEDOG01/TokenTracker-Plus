"use strict";
// Minimal read-only Electron ASAR inspector (list/extract by path pattern, no writes outside stdout).
const fs = require("node:fs");
const file = process.argv[2];
const mode = process.argv[3] || "list";
const arg = process.argv[4] || "";
const fd = fs.openSync(file, "r");
const head = Buffer.alloc(16);
fs.readSync(fd, head, 0, 16, 0);
const headerPickleSize = head.readUInt32LE(4);
const headerBuf = Buffer.alloc(headerPickleSize);
fs.readSync(fd, headerBuf, 0, headerPickleSize, 8);
const jsonSize = headerBuf.readUInt32LE(4);
const header = JSON.parse(headerBuf.subarray(8, 8 + jsonSize).toString("utf8"));
const baseOffset = 8 + headerPickleSize;
function walk(node, prefix, out) {
  if (node.files) {
    for (const [name, child] of Object.entries(node.files)) walk(child, prefix ? prefix + "/" + name : name, out);
  } else {
    out.push({ path: prefix, size: node.size, offset: node.offset });
  }
}
const entries = [];
walk(header, "", entries);
if (mode === "list") {
  // Literal case-insensitive substring filter; command-line text is never
  // compiled into a regular expression.
  const filter = arg.toLowerCase();
  for (const e of entries.filter((e) => !filter || e.path.toLowerCase().includes(filter)).slice(0, 300)) console.log(`${e.size}\t${e.path}`);
  console.log(`TOTAL_FILES=${entries.length}`);
} else if (mode === "read") {
  const e = entries.find((x) => x.path === arg);
  if (!e) { console.error("NOT_FOUND " + arg); process.exit(2); }
  const size = Number(e.size);
  const buf = Buffer.alloc(size);
  fs.readSync(fd, buf, 0, size, baseOffset + Number(e.offset));
  process.stdout.write(buf);
}
fs.closeSync(fd);