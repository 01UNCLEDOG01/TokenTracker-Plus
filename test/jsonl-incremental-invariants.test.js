"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const {
  parseKimiIncremental,
  parseKimiCodeIncremental,
  parseCopilotIncremental,
  parseMagpieIncremental,
  parseGrokBuildIncremental,
} = require("../src/lib/rollout");

const tmpDirs = [];
test.afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop(), { recursive: true, force: true });
  }
});

function mkTmp(prefix = "tt-jsonl-inv-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function readLatestTotals(queuePath) {
  const out = { input: 0, cached: 0, cacheWrite: 0, output: 0, total: 0, count: 0 };
  if (!fs.existsSync(queuePath)) return out;
  const latest = new Map();
  for (const line of fs.readFileSync(queuePath, "utf8").trim().split("\n").filter(Boolean)) {
    const r = JSON.parse(line);
    latest.set(`${r.source}|${r.model}|${r.hour_start}`, r);
  }
  for (const r of latest.values()) {
    out.input += Number(r.input_tokens || 0);
    out.cached += Number(r.cached_input_tokens || 0);
    out.cacheWrite += Number(r.cache_creation_input_tokens || 0);
    out.output += Number(r.output_tokens || 0);
    out.total += Number(r.total_tokens || 0);
    out.count += Number(r.conversation_count || 0);
  }
  return out;
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomSplitPoints(buf, seed) {
  const rand = mulberry32(seed);
  const points = new Set();
  for (let pos = 1; pos < buf.length; ) {
    const step = 1 + Math.floor(rand() * 29);
    pos = Math.min(buf.length, pos + step);
    if (pos < buf.length) points.add(pos);
  }
  // Explicitly include mid-UTF-8 byte positions if any exist
  for (let i = 0; i < buf.length - 1; i++) {
    if ((buf[i + 1] & 0xc0) === 0x80) points.add(i + 1);
  }
  return [...points].sort((a, b) => a - b);
}

test("property: parseKimiIncremental matches full-file parse under arbitrary UTF-8 byte splits and idempotent re-syncs", async () => {
  const root = mkTmp();
  const baseTs = 1775833108;
  const lines = [
    { timestamp: baseTs, cwd: "/tmp/你好世界", message: { type: "StatusUpdate", payload: { message_id: "k1", token_usage: { input_other: 100, output: 20, input_cache_read: 50 } } } },
    { timestamp: baseTs + 10, message: { type: "StatusUpdate", payload: { message_id: "k2", note: "中文🚀emoji", token_usage: { input_other: 250, output: 45, input_cache_creation: 15 } } } },
    { timestamp: baseTs + 20, message: { type: "StatusUpdate", payload: { message_id: "k3", note: "结尾无换行", token_usage: { input_other: 300, output: 60 } } } },
  ];
  const payload = Buffer.from(lines.map((l) => JSON.stringify(l)).join("\n") + "\n", "utf8");

  const fullFile = path.join(root, "full.jsonl");
  const fullQueue = path.join(root, "full-queue.jsonl");
  fs.writeFileSync(fullFile, payload);
  await parseKimiIncremental({ wireFiles: [fullFile], cursors: {}, queuePath: fullQueue });
  const expected = readLatestTotals(fullQueue);
  assert.ok(expected.total > 0, "Kimi fixture must produce non-zero expected tokens");

  const incFile = path.join(root, "inc.jsonl");
  const incQueue = path.join(root, "inc-queue.jsonl");
  const cursors = {};
  for (const end of [...randomSplitPoints(payload, 42), payload.length]) {
    fs.writeFileSync(incFile, payload.subarray(0, end));
    await parseKimiIncremental({ wireFiles: [incFile], cursors, queuePath: incQueue });
  }
  // Idempotent repeat sync
  const again = await parseKimiIncremental({ wireFiles: [incFile], cursors, queuePath: incQueue });
  assert.equal(again.eventsAggregated, 0);
  assert.deepEqual(readLatestTotals(incQueue), expected);
});

test("property: parseKimiCodeIncremental matches full-file parse under arbitrary UTF-8 byte splits", async () => {
  const root = mkTmp();
  const baseMs = Date.parse("2026-12-20T02:00:00.000Z");
  const lines = [
    { type: "config.update", model: "kimi-k2-turbo", time: baseMs },
    { type: "step.end", uuid: "kc1", note: "中文测试🎯", time: baseMs + 1000, usage: { inputOther: 120, inputCacheRead: 30, inputCacheCreation: 5, output: 25 } },
    { type: "step.end", uuid: "kc2", note: "再测多字节字符", time: baseMs + 2000, usage: { inputOther: 200, inputCacheRead: 80, inputCacheCreation: 0, output: 40 } },
  ];
  const payload = Buffer.from(lines.map((l) => JSON.stringify(l)).join("\n"), "utf8");

  const fullFile = path.join(root, "full-kc.jsonl");
  const fullQueue = path.join(root, "full-kc-queue.jsonl");
  fs.writeFileSync(fullFile, payload);
  await parseKimiCodeIncremental({ wireFiles: [fullFile], cursors: {}, queuePath: fullQueue });
  const expected = readLatestTotals(fullQueue);
  assert.ok(expected.total > 0, "KimiCode fixture must produce non-zero expected tokens");

  const incFile = path.join(root, "inc-kc.jsonl");
  const incQueue = path.join(root, "inc-kc-queue.jsonl");
  const cursors = {};
  for (const end of [...randomSplitPoints(payload, 99), payload.length]) {
    fs.writeFileSync(incFile, payload.subarray(0, end));
    await parseKimiCodeIncremental({ wireFiles: [incFile], cursors, queuePath: incQueue });
  }
  const again = await parseKimiCodeIncremental({ wireFiles: [incFile], cursors, queuePath: incQueue });
  assert.equal(again.eventsAggregated, 0);
  assert.deepEqual(readLatestTotals(incQueue), expected);
});

test("property: parseCopilotIncremental matches full-file parse under arbitrary UTF-8 byte splits", async () => {
  const root = mkTmp();
  const lines = [
    {
      name: "chat gpt-5.2",
      traceId: "t1",
      spanId: "s1",
      startTime: [1766196000, 0],
      attributes: {
        "gen_ai.operation.name": "chat",
        "gen_ai.request.model": "gpt-5.2",
        "gen_ai.usage.input_tokens": 110,
        "gen_ai.usage.output_tokens": 30,
        "note": "你好🔥世界",
      },
    },
    {
      name: "chat gpt-5.2",
      traceId: "t2",
      spanId: "s2",
      startTime: [1766196060, 0],
      attributes: {
        "gen_ai.operation.name": "chat",
        "gen_ai.request.model": "gpt-5.2",
        "gen_ai.usage.input_tokens": 220,
        "gen_ai.usage.output_tokens": 45,
        "note": "尾行中文🚀",
      },
    },
  ];
  const payload = Buffer.from(lines.map((l) => JSON.stringify(l)).join("\n") + "\n", "utf8");

  const fullFile = path.join(root, "full-cp.jsonl");
  const fullQueue = path.join(root, "full-cp-queue.jsonl");
  fs.writeFileSync(fullFile, payload);
  await parseCopilotIncremental({ otelPaths: [fullFile], env: {}, cursors: {}, queuePath: fullQueue });
  const expected = readLatestTotals(fullQueue);
  assert.ok(expected.total > 0, "Copilot fixture must produce non-zero expected tokens");

  const incFile = path.join(root, "inc-cp.jsonl");
  const incQueue = path.join(root, "inc-cp-queue.jsonl");
  const cursors = {};
  for (const end of [...randomSplitPoints(payload, 7), payload.length]) {
    fs.writeFileSync(incFile, payload.subarray(0, end));
    await parseCopilotIncremental({ otelPaths: [incFile], env: {}, cursors, queuePath: incQueue });
  }
  const again = await parseCopilotIncremental({ otelPaths: [incFile], env: {}, cursors, queuePath: incQueue });
  assert.equal(again.eventsAggregated, 0);
  assert.deepEqual(readLatestTotals(incQueue), expected);
});

test("regression: grok-build and gateway-local never shift committed offset backward on truncated UTF-8 tails", async () => {
  const root = mkTmp("tt-utf8-tail-");
  const grokSessionDir = path.join(root, "grok-sess-1");
  fs.mkdirSync(grokSessionDir, { recursive: true });
  const grokFile = path.join(grokSessionDir, "updates.jsonl");
  const grokQueue = path.join(root, "grok-queue.jsonl");
  const line1 = JSON.stringify({
    timestamp: "2026-12-20T01:00:00Z",
    params: {
      update: {
        sessionUpdate: "turn_completed",
        model: "grok-4",
        usage: { input_tokens: 100, output_tokens: 10 },
      },
    },
  }) + "\n";
  const line2 = JSON.stringify({
    timestamp: "2026-12-20T01:01:00Z",
    note: "好",
    params: {
      update: {
        sessionUpdate: "turn_completed",
        model: "grok-4",
        usage: { input_tokens: 200, output_tokens: 20 },
      },
    },
  }) + "\n";
  const line2Buf = Buffer.from(line2, "utf8");
  const line1Len = Buffer.byteLength(line1, "utf8");
  const cjkIdx = line2Buf.indexOf(Buffer.from("好", "utf8"));
  fs.writeFileSync(grokFile, Buffer.concat([Buffer.from(line1, "utf8"), line2Buf.subarray(0, cjkIdx + 1)]));
  const gCursors = {};
  await parseGrokBuildIncremental({
    sessions: [{ sessionId: "grok-sess-1", dir: grokSessionDir, summaryPath: null, updatesPath: grokFile }],
    cursors: gCursors,
    queuePath: grokQueue,
  });
  assert.equal(gCursors.grok.updateOffsets[grokFile].size, line1Len, "grok offset must stop cleanly at end of line1, never step backward");
  assert.equal(readLatestTotals(grokQueue).total, 110);

  // Complete line2 without trailing newline first, then append newline: counted once.
  const line2NoNl = line2Buf.subarray(0, line2Buf.length - 1);
  fs.writeFileSync(grokFile, Buffer.concat([Buffer.from(line1, "utf8"), line2NoNl]));
  await parseGrokBuildIncremental({
    sessions: [{ sessionId: "grok-sess-1", dir: grokSessionDir, summaryPath: null, updatesPath: grokFile }],
    cursors: gCursors,
    queuePath: grokQueue,
  });
  assert.equal(readLatestTotals(grokQueue).total, 330);
  fs.writeFileSync(grokFile, Buffer.concat([Buffer.from(line1, "utf8"), line2Buf]));
  const gAgain = await parseGrokBuildIncremental({
    sessions: [{ sessionId: "grok-sess-1", dir: grokSessionDir, summaryPath: null, updatesPath: grokFile }],
    cursors: gCursors,
    queuePath: grokQueue,
  });
  assert.equal(gAgain.eventsAggregated, 0);
  assert.equal(readLatestTotals(grokQueue).total, 330);

  const magpieFile = path.join(root, "usage.jsonl");
  const magpieQueue = path.join(root, "magpie-queue.jsonl");
  const m1 = JSON.stringify({ t: "2026-12-20T01:00:00Z", status: 200, model: "glm-4", in: 100, out: 10 }) + "\n";
  const m2 = JSON.stringify({ t: "2026-12-20T01:01:00Z", status: 200, model: "glm-4", note: "好", in: 200, out: 20 }) + "\n";
  const m2Buf = Buffer.from(m2, "utf8");
  const mCjkIdx = m2Buf.indexOf(Buffer.from("好", "utf8"));
  const m1Len = Buffer.byteLength(m1, "utf8");
  const mCursors = {};
  fs.writeFileSync(magpieFile, Buffer.concat([Buffer.from(m1, "utf8"), m2Buf.subarray(0, mCjkIdx + 1)]));
  await parseMagpieIncremental({ logPath: magpieFile, cursors: mCursors, queuePath: magpieQueue });
  assert.equal(mCursors.magpie.size, m1Len, "magpie offset must stop cleanly at end of m1, never step backward");
  assert.equal(require("../src/lib/gateway-observations").gatewayObservationView(mCursors).gateways[1].segments[0].reasons[0].observed_tokens, 110);
  assert.equal(fs.existsSync(magpieQueue), false);

  // Complete m2 without trailing newline, then append newline: counted once.
  const m2NoNl = m2Buf.subarray(0, m2Buf.length - 1);
  fs.writeFileSync(magpieFile, Buffer.concat([Buffer.from(m1, "utf8"), m2NoNl]));
  await parseMagpieIncremental({ logPath: magpieFile, cursors: mCursors, queuePath: magpieQueue });
  assert.equal(require("../src/lib/gateway-observations").gatewayObservationView(mCursors).gateways[1].segments[0].reasons[0].observed_tokens, 330);

  fs.writeFileSync(magpieFile, Buffer.concat([Buffer.from(m1, "utf8"), m2Buf]));
  const mAgain = await parseMagpieIncremental({ logPath: magpieFile, cursors: mCursors, queuePath: magpieQueue });
  assert.equal(mAgain.eventsAggregated, 0);
  assert.equal(require("../src/lib/gateway-observations").gatewayObservationView(mCursors).gateways[1].segments[0].reasons[0].observed_tokens, 330);
});
