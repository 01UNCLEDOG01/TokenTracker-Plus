#!/usr/bin/env node
"use strict";
/*
 * TT-DOUBAO-V2 research-only schema scanner (read-only, metadata-only).
 *
 * Reads a JSONL trajectory file (or all trajectory.jsonl under a workspace) and
 * reports ONLY structural metadata: key paths, value types, role counts, line
 * counts, byte size, and whether any key name matches token/usage keywords.
 * It never prints message text, prompt content, IDs, or credentials.
 *
 * Usage:
 *   node trajectory-schema-scan.cjs --workspace=<.../agent_mode/workspace> [--limit-files=N]
 */
const fs = require("node:fs");
const path = require("node:path");

function arg(name) {
  const prefix = `--${name}=`;
  const hit = process.argv.slice(2).find((v) => v.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : "";
}

const workspace = arg("workspace");
const limitFiles = Number(arg("limit-files") || "0");
if (!workspace) {
  console.error("Research-only scanner. Supply --workspace=<agent_mode/workspace>. No action taken.");
  process.exit(2);
}

function findTrajectories(root) {
  const out = [];
  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile() && e.name === "trajectory.jsonl") out.push(p);
    }
  };
  walk(root);
  return out;
}

const KEYWORD_KEY = /(token|usage|cost|cache|billing|quota)/i;
const paths = new Map(); // keyPath -> {count, sampleTypes:Set}
const roleCounts = new Map();
const keywordPaths = new Map();
let linesParsed = 0;
let linesUnparsed = 0;
let linesWithUsageKeyword = 0;

function recordKeyPath(p, value, depth) {
  const entry = paths.get(p) || { count: 0, types: new Set() };
  entry.count += 1;
  entry.types.add(value === null ? "null" : Array.isArray(value) ? "array" : typeof value);
  paths.set(p, entry);
  if (KEYWORD_KEY.test(p)) keywordPaths.set(p, (keywordPaths.get(p) || 0) + 1);
}

function walkValue(value, prefix, depth) {
  if (depth > 6) return;
  if (Array.isArray(value)) {
    for (const item of value.slice(0, 2)) {
      if (item && typeof item === "object") walkValue(item, `${prefix}[]`, depth + 1);
    }
    return;
  }
  if (value && typeof value === "object") {
    for (const k of Object.keys(value)) {
      const p = prefix ? `${prefix}.${k}` : k;
      recordKeyPath(p, value[k], depth + 1);
      walkValue(value[k], p, depth + 1);
    }
  }
}

let files = findTrajectories(workspace).map((f) => ({
  f,
  m: fs.statSync(f).mtimeMs,
  size: fs.statSync(f).size,
}));
files.sort((a, b) => b.m - a.m);
if (limitFiles > 0) files = files.slice(0, limitFiles);

const perFile = [];
for (const info of files) {
  const before = { linesParsed, linesUnparsed };
  const text = fs.readFileSync(info.f, "utf8");
  let localKeywordLines = 0;
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      linesUnparsed += 1;
      continue;
    }
    linesParsed += 1;
    const role = typeof obj.role === "string" ? obj.role : typeof obj.type === "string" ? obj.type : "(none)";
    roleCounts.set(role, (roleCounts.get(role) || 0) + 1);
    let hitKeyword = false;
    for (const k of Object.keys(obj)) {
      if (KEYWORD_KEY.test(k)) hitKeyword = true;
    }
    if (hitKeyword) {
      linesWithUsageKeyword += 1;
      localKeywordLines += 1;
    }
    walkValue(obj, "", 0);
  }
  perFile.push({
    relativePathFromWorkspace: path.relative(workspace, info.f),
    bytes: info.size,
    lines: linesParsed - before.linesParsed,
    unparsed: linesUnparsed - before.linesUnparsed,
    linesWithUsageKeyword: localKeywordLines,
  });
}

const topPaths = [...paths.entries()]
  .sort((a, b) => b[1].count - a[1].count)
  .slice(0, 60)
  .map(([p, v]) => `${p} :: ${[...v.types].join("|")} x${v.count}`);

console.log(
  JSON.stringify(
    {
      workspace,
      filesScanned: files.length,
      files: perFile,
      totals: {
        linesParsed,
        linesUnparsed,
        linesWithUsageKeyword,
      },
      roles: Object.fromEntries([...roleCounts.entries()].sort((a, b) => b[1] - a[1])),
      keywordKeyPaths: Object.fromEntries([...keywordPaths.entries()].sort((a, b) => b[1] - a[1])),
      topKeyPaths: topPaths,
      note: "key paths and type names only; no message text, IDs, or credentials are emitted",
    },
    null,
    2,
  ),
);