"use strict";
// Read-only structural probe for QuWork/DSH session logs. Never prints message text.
const fs = require("node:fs");
const path = require("node:path");
const { inspectDshZstdFrames, decodeDshZstd } = require("D:/TokenTrackerPlus/repo/src/lib/rollout/core/zstd.js");

async function readText(file) {
  const data = fs.readFileSync(file);
  if (file.endsWith(".zstd")) {
    const inspected = inspectDshZstdFrames(data);
    const out = await decodeDshZstd(data, { inspected });
    return out.toString("utf8");
  }
  return data.toString("utf8");
}

function shortType(v) {
  if (v === null) return "null";
  if (Array.isArray(v)) return `array(${v.length})`;
  return typeof v;
}

function keyShape(obj, depth = 0) {
  if (!obj || typeof obj !== "object" || depth > 2) return shortType(obj);
  if (Array.isArray(obj)) return `array(${obj.length})`;
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    out[k] = depth >= 2 ? shortType(v) : (v && typeof v === "object" ? keyShape(v, depth + 1) : shortType(v));
  }
  return out;
}

(async () => {
  const file = process.argv[2];
  const mode = process.argv[3] || "summary";
  const text = await readText(file);
  const lines = text.split("\n").filter(Boolean);
  console.log(`file=${path.basename(file)} bytes=${fs.statSync(file).size} plaintextBytes=${Buffer.byteLength(text)} lines=${lines.length}`);
  const typeCounts = {};
  const usageShapes = new Map();
  const sampleByType = new Map();
  let parseErrors = 0;
  let sessionHeader = null;
  for (const line of lines) {
    let obj;
    try { obj = JSON.parse(line); } catch { parseErrors += 1; continue; }
    const type = obj.type || "(no-type)";
    typeCounts[type] = (typeCounts[type] || 0) + 1;
    if (!sessionHeader && (type === "session" || type === "session/start")) {
      sessionHeader = { type, topKeys: Object.keys(obj), dataKeys: obj.data && typeof obj.data === "object" ? Object.keys(obj.data) : null, cwd: obj.cwd || obj.data?.cwd || null, version: obj.version ?? obj.v ?? null };
    }
    const data = obj.data && typeof obj.data === "object" ? obj.data : null;
    const usage = data?.usage || obj.usage;
    if (usage && typeof usage === "object") {
      const shape = JSON.stringify(keyShape(usage, 0));
      usageShapes.set(shape, (usageShapes.get(shape) || 0) + 1);
      if (!sampleByType.has("usage:" + type)) {
        sampleByType.set("usage:" + type, { topKeys: Object.keys(obj), dataKeys: data ? Object.keys(data) : null, usage });
      }
    }
    if (!sampleByType.has(type)) {
      sampleByType.set(type, { topKeys: Object.keys(obj), dataKeys: data ? Object.keys(data) : null });
    }
  }
  console.log("typeCounts=" + JSON.stringify(typeCounts, null, 2));
  console.log("parseErrors=" + parseErrors);
  console.log("sessionHeader=" + JSON.stringify(sessionHeader));
  console.log("usageShapes:");
  for (const [shape, count] of usageShapes) console.log(`  ${count} x ${shape}`);
  console.log("samplesByType:");
  for (const [type, sample] of sampleByType) {
    if (mode === "full") console.log(type + ": " + JSON.stringify(sample, null, 2));
    else console.log(type + ": " + JSON.stringify(sample));
  }
})();