"use strict";
// Read-only numeric/field extractor for a QuWork session log. Prints no message content.
const fs = require("node:fs");
const { inspectDshZstdFrames, decodeDshZstd } = require("D:/TokenTrackerPlus/repo/src/lib/rollout/core/zstd.js");

(async () => {
  const file = process.argv[2];
  const data = fs.readFileSync(file);
  const text = file.endsWith(".zstd")
    ? (await decodeDshZstd(data, { inspected: inspectDshZstdFrames(data) })).toString("utf8")
    : data.toString("utf8");
  const rows = text.split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const header = rows[0];
  console.log(JSON.stringify({
    file: file.split(/[\\/]/).pop(),
    sessionId: header.id,
    version: header.version,
    createdAt: header.createdAt,
    cwd: header.cwd,
    delegationDepth: header.delegationDepth,
  }));

  const interestingTypes = new Set([
    "request/header", "request/context", "model/selection", "assistant/message", "step/end", "step/start",
    "job/registered", "job/settled", "turn/start", "turn/end", "session/title-llm-request", "command/run", "command/done",
  ]);
  const seen = new Set();
  let seqMonotonic = true;
  let lastSeq = -1;
  let badUsage = 0;
  let usageEvents = 0;
  const sums = { inputTokens: 0, outputTokens: 0, totalTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 };
  const modelCounts = new Map();
  const msgs = [];
  for (const obj of rows) {
    if (Number.isInteger(obj.seq)) {
      if (obj.seq <= lastSeq) seqMonotonic = false;
      lastSeq = obj.seq;
    }
    if (!interestingTypes.has(obj.type)) continue;
    const d = obj.data || {};
    if (obj.type === "assistant/message") {
      const u = d.usage || {};
      usageEvents += 1;
      const msg = d.message || {};
      const source = msg.source || {};
      const model = source.model || d.model || null;
      const provider = source.provider || d.provider || null;
      modelCounts.set(`${provider || "?"} / ${model || "?"}`, (modelCounts.get(`${provider || "?"} / ${model || "?"}`) || 0) + 1);
      for (const k of Object.keys(sums)) sums[k] += Number(u[k] || 0);
      const extraKeys = Object.keys(u).filter((k) => !["inputTokens", "outputTokens", "totalTokens", "cacheReadTokens"].includes(k));
      if (extraKeys.length) console.log("EXTRA_USAGE_KEYS", extraKeys);
      if (!(Number(u.inputTokens) + Number(u.outputTokens) + Number(u.cacheReadTokens) === Number(u.totalTokens))) badUsage += 1;
      msgs.push({
        seq: obj.seq, time: obj.time, turn: d.turn, step: d.step,
        inputTokens: u.inputTokens, outputTokens: u.outputTokens, totalTokens: u.totalTokens, cacheReadTokens: u.cacheReadTokens,
        provider, model,
        messageKeys: Object.keys(msg),
        sourceKeys: Object.keys(source),
        role: msg.role,
        streamKeys: d.stream && typeof d.stream === "object" ? Object.keys(d.stream) : null,
        surfaceOp: obj.surfaceOp ?? null,
      });
      continue;
    }
    if (obj.type === "session/title-llm-request") {
      if (!seen.has(obj.type)) {
        seen.add(obj.type);
        console.log("SAMPLE " + obj.type + " " + JSON.stringify({ seq: obj.seq, dataKeys: Object.keys(d), route: d.route, titleProvider: d.titleProvider, maxTokens: d.maxTokens }));
      }
      continue;
    }
    if (obj.type === "request/header") {
      if (!seen.has(obj.type)) {
        seen.add(obj.type);
        const h = d.header || {};
        console.log("SAMPLE request/header " + JSON.stringify({ seq: obj.seq, headerKeys: Object.keys(h), configKeys: h.config && typeof h.config === "object" ? Object.keys(h.config) : null, configModel: h.config?.model, reason: d.reason }));
      }
      continue;
    }
    if (obj.type === "request/context" || obj.type === "model/selection" || obj.type === "turn/start" || obj.type === "turn/end") {
      console.log("EVENT " + obj.type + " " + JSON.stringify({ seq: obj.seq, time: obj.time, data: Object.fromEntries(Object.entries(d).filter(([k]) => ["provider", "model", "contextWindow", "turn", "reason"].includes(k))) }));
      continue;
    }
    if (obj.type === "job/registered" || obj.type === "job/settled") {
      if (!seen.has(obj.type)) {
        seen.add(obj.type);
        console.log("SAMPLE " + obj.type + " " + JSON.stringify({ seq: obj.seq, jobId: d.jobId, owner: d.owner, kind: d.kind, label: d.label, status: d.status }));
      }
      continue;
    }
    if (["step/start", "step/end", "command/run", "command/done"].includes(obj.type)) {
      if (!seen.has(obj.type)) {
        seen.add(obj.type);
        console.log("SAMPLE " + obj.type + " " + JSON.stringify({ seq: obj.seq, dataKeys: Object.keys(d), turn: d.turn, step: d.step }));
      }
    }
  }
  console.log(JSON.stringify({
    usageEvents,
    seqMonotonic,
    lastSeq,
    badUsageWhereTotalMismatch: badUsage,
    sums,
    modelCounts: Object.fromEntries(modelCounts),
  }, null, 2));
  console.log("firstAssistantMessageSummary:", JSON.stringify(msgs[0]));
  console.log("lastAssistantMessageSummary:", JSON.stringify(msgs[msgs.length - 1]));
  const roles = new Set(msgs.map((m) => m.role));
  const streamShapes = new Set(msgs.map((m) => JSON.stringify(m.streamKeys)));
  console.log("roles=" + JSON.stringify([...roles]));
  console.log("streamKeyShapes=" + JSON.stringify([...streamShapes]));
  const uniqueSeqs = new Set(msgs.map((m) => m.seq));
  console.log(`assistantMsgs=${msgs.length} uniqueSeqs=${uniqueSeqs.size}`);
  // timestamps range
  const times = msgs.map((m) => m.time).filter((n) => typeof n === "number");
  console.log(`timeRange=${new Date(Math.min(...times)).toISOString()} .. ${new Date(Math.max(...times)).toISOString()}`);
})();