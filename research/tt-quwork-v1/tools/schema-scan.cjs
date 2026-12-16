"use strict";
// Read-only key-path inventory for QuWork session logs. Redacts content-bearing fields.
const fs = require("node:fs");
const { inspectDshZstdFrames, decodeDshZstd } = require("D:/TokenTrackerPlus/repo/src/lib/rollout/core/zstd.js");
const SAFE_STRING_KEYS = new Set([
  "type", "role", "kind", "provider", "model", "status", "reason", "surfaceOp", "version", "name", "source",
  "agentPreset", "titleProvider", "reasoningEffort", "delegationDepth", "isSeeded",
]);
const SAFE_NUM_KEYS = new Set(["seq", "time", "createdAt", "turn", "step", "contextWindow", "maxTokens", "usage"]);
const DROP_KEYS = new Set(["content", "messages", "system", "prompt", "text", "arguments", "label", "title", "detail", "added", "removed", "delta"]);
function pathKey(path) { return path.join("."); }
(async () => {
  const file = process.argv[2];
  const data = fs.readFileSync(file);
  const text = file.endsWith(".zstd")
    ? (await decodeDshZstd(data, { inspected: inspectDshZstdFrames(data) })).toString("utf8")
    : data.toString("utf8");
  const rows = text.split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const stats = new Map();
  function record(path, value, type) {
    const k = pathKey(path);
    if (!stats.has(k)) stats.set(k, { count: 0, types: new Set(), samples: new Set() });
    const s = stats.get(k);
    s.count += 1; s.types.add(type);
    const leaf = path[path.length - 1];
    if (s.samples.size < 6) {
      if (typeof value === "number" && (SAFE_NUM_KEYS.has(leaf) || /Tokens$/.test(leaf))) s.samples.add(String(value));
      else if (typeof value === "string" && SAFE_STRING_KEYS.has(leaf)) s.samples.add(value.slice(0, 48));
      else if (typeof value === "boolean") s.samples.add(String(value));
    }
  }
  function walk(value, path, depth) {
    if (depth > 6) return;
    if (Array.isArray(value)) {
      record(path.concat("[]"), value.length, "array");
      if (value.length && typeof value[0] === "object" && value[0] !== null) {
        for (const item of value.slice(0, 3)) walk(item, path.concat("[]"), depth + 1);
      }
      return;
    }
    if (value && typeof value === "object") {
      record(path, null, "object");
      for (const [k, v] of Object.entries(value)) {
        if (DROP_KEYS.has(k)) continue;
        walk(v, path.concat(k), depth + 1);
      }
      return;
    }
    record(path, value, value === null ? "null" : typeof value);
  }
  rows.forEach((row) => walk(row, [row.type || "(root)"], 0));
  const out = [];
  for (const [k, s] of [...stats.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    out.push({ path: k, count: s.count, types: [...s.types].join("|"), samples: [...s.samples].slice(0, 4).join(", ") });
  }
  console.log(JSON.stringify(out, null, 2));
})();