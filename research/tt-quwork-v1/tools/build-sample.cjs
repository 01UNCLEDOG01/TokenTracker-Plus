"use strict";
// Builds a desensitized QuWork usage sample from the real session:
// keeps structure, event types/seq/time, model metadata and token counters;
// replaces all message/tool/title content and identifiers with placeholders.
const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");
const crypto = require("node:crypto");
const { inspectDshZstdFrames, decodeDshZstd } = require("D:/TokenTrackerPlus/repo/src/lib/rollout/core/zstd.js");

const OUT = process.argv[3];
const SRC = process.argv[2];
const FAKE_SESSION_ID = "session-00000000-0000-4000-8000-000000000001";

(async () => {
  const raw = fs.readFileSync(SRC);
  const text = (await decodeDshZstd(raw, { inspected: inspectDshZstdFrames(raw) })).toString("utf8");
  const rows = text.split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const out = [];
  let nAssistant = 0, nCall = 0, nJob = 0;
  const callMap = new Map(), jobMap = new Map();
  const fakeId = (map, prefix, id) => {
    if (!map.has(id)) map.set(id, prefix + (map.size + 1));
    return map.get(id);
  };
  for (const r of rows) {
    const base = { type: r.type };
    if (r.type === "session") {
      out.push({ type: "session", version: r.version, id: FAKE_SESSION_ID, createdAt: r.createdAt, cwd: "D:\\SampleProject", isSeeded: false, delegationDepth: 0, agentPreset: "standard" });
      continue;
    }
    base.seq = r.seq; base.time = r.time;
    const d = r.data || {};
    let data = {};
    switch (r.type) {
      case "permission/preset": data = { preset: "standard" }; break;
      case "sandbox/mode": data = { mode: "workspace-write" }; break;
      case "approval/policy": data = { policy: "default" }; break;
      case "command/run": data = { commandId: "cmd-1", name: "pwsh", args: "[redacted]", source: "model" }; break;
      case "agent/inbox/spliced": data = { target: "main", start: 0, inserted: [] }; break;
      case "command/done": data = { commandId: "cmd-1", kind: "done", text: "" }; break;
      case "session/end-seed": data = {}; break;
      case "turn/start": data = { turn: d.turn }; break;
      case "step/start": case "step/end": data = { turn: d.turn, step: d.step }; break;
      case "system/message": data = { turn: d.turn, step: d.step, message: { role: "system", content: [], source: { kind: "system-prompt" } } }; break;
      case "user/message": data = { content: [], source: { kind: "user" }, role: "user", id: "user-msg-" + r.seq }; break;
      case "request/header": {
        const c = d.header?.config || {};
        data = { header: { config: { provider: c.provider, model: c.model, reasoningEffort: c.reasoningEffort, maxTokens: c.maxTokens } }, reason: "initial" };
        break;
      }
      case "request/context": data = { provider: d.provider, model: d.model, contextWindow: d.contextWindow }; break;
      case "session/title": data = { title: "[redacted]", messageSeqs: d.messageSeqs || [], source: { kind: "user" } }; break;
      case "session/title-llm-request": data = { titleProvider: d.titleProvider, messageSeqs: d.messageSeqs || [], route: d.route, system: [], messages: [], maxTokens: d.maxTokens, reasoningEffort: d.reasoningEffort }; break;
      case "assistant/message": {
        nAssistant += 1;
        const src = d.message?.source || {};
        const resp = src.replayState?.response || {};
        data = {
          turn: d.turn, step: d.step,
          message: {
            role: "assistant", content: [],
            source: {
              kind: "model", provider: src.provider, model: src.model,
              replayState: { response: { kind: "model", version: resp.version, api: resp.api, provider: resp.provider, model: resp.model, responseModel: resp.responseModel, responseId: "resp-" + String(nAssistant).padStart(4, "0"), stopReason: resp.stopReason } },
            },
          },
          usage: d.usage,
          stream: [],
        };
        break;
      }
      case "tool/call": {
        nCall += 1;
        const cid = fakeId(callMap, "call-", d.callId);
        data = { turn: d.turn, step: d.step, callId: cid, name: "tool", arguments: "[redacted]" };
        break;
      }
      case "job/registered": case "job/settled": {
        const jid = fakeId(jobMap, "job-", d.jobId);
        data = { jobId: jid, owner: FAKE_SESSION_ID, kind: d.kind, label: "[redacted]", startedAt: d.startedAt, toolCall: d.toolCall ? fakeId(callMap, "call-", d.toolCall) : null };
        if (r.type === "job/settled") data = { ...data, finishedAt: d.finishedAt, status: d.status, cause: null, producerReported: true, detail: "[redacted]" };
        break;
      }
      case "tool/result": data = { turn: d.turn, step: d.step, message: { role: "tool", content: [], source: { kind: "tool" } }, meta: {} }; break;
      case "workspace/changes": data = { turn: d.turn }; break;
      case "turn/end": data = { turn: d.turn, reason: d.reason || "completed" }; break;
      default: data = {};
    }
    base.data = data;
    if (typeof r.surfaceOp === "string") base.surfaceOp = r.surfaceOp;
    if (Array.isArray(r.sourceEventSeqs)) base.sourceEventSeqs = r.sourceEventSeqs;
    out.push(base);
  }
  const jsonl = out.map((o) => JSON.stringify(o)).join("\n") + "\n";
  if (/[\u4e00-\u9fff]/.test(jsonl)) {
    const m = jsonl.match(/[\u4e00-\u9fff]+/);
    console.error("SANITIZE_FAIL: CJK remains: " + JSON.stringify(m && m[0]));
    process.exit(3);
  }
  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(path.join(OUT, "session.v4.jsonl"), jsonl);
  const compressed = zlib.zstdCompressSync(Buffer.from(jsonl, "utf8"));
  fs.writeFileSync(path.join(OUT, "session.v4.jsonl.zstd"), compressed);
  // per-event usage table
  const usageRows = rows.filter((r) => r.type === "assistant/message").map((r, i) => ({
    index: i + 1, seq: r.seq, time: r.time, timeIso: new Date(r.time).toISOString(),
    turn: r.data.turn, step: r.data.step,
    provider: r.data.message.source.provider, model: r.data.message.source.model,
    responseModel: r.data.message.source.replayState.response.responseModel,
    responseId: "resp-" + String(i + 1).padStart(4, "0"),
    inputTokens: r.data.usage.inputTokens, outputTokens: r.data.usage.outputTokens,
    cacheReadTokens: r.data.usage.cacheReadTokens, totalTokens: r.data.usage.totalTokens,
  }));
  fs.writeFileSync(path.join(OUT, "usage-events.json"), JSON.stringify(usageRows, null, 2));
  const sums = usageRows.reduce((a, r) => {
    for (const k of ["inputTokens", "outputTokens", "cacheReadTokens", "totalTokens"]) a[k] += r[k];
    return a;
  }, { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, totalTokens: 0 });
  const halfHour = new Map();
  for (const r of usageRows) {
    const t = new Date(r.time);
    const h = t.getUTCHours();
    const bucket = `${t.toISOString().slice(0, 10)}T${String(h).padStart(2, "0")}:${h < 30 ? "00" : "30"}:00.000Z`.replace(/T(\d\d):00/, (m, hh) => { const mm = Number(hh) < 30 ? "00" : "30"; return `T${hh}:${mm}`; });
    const key = t.toISOString().slice(0, 10) + "T" + String(h).padStart(2, "0") + ":" + (t.getUTCMinutes() < 30 ? "00" : "30") + "Z";
    if (!halfHour.has(key)) halfHour.set(key, { bucket: key, events: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, totalTokens: 0 });
    const b = halfHour.get(key); b.events += 1;
    for (const k of ["inputTokens", "outputTokens", "cacheReadTokens", "totalTokens"]) b[k] += r[k];
  }
  const aggregate = {
    source: "quwork", sessionAlias: "QW-MAIN-01", events: usageRows.length,
    firstEventAt: usageRows[0].timeIso, lastEventAt: usageRows[usageRows.length - 1].timeIso,
    provider: usageRows[0].provider, model: usageRows[0].model, responseModel: usageRows[0].responseModel,
    totals: sums, halfHourUtc: [...halfHour.values()],
  };
  fs.writeFileSync(path.join(OUT, "usage-aggregate.json"), JSON.stringify(aggregate, null, 2));
  const sha = (p) => crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex");
  const manifest = {
    generatedFrom: "real QuWork session, fully desensitized",
    sanitization: ["all message/tool/title/label/argument content replaced", "session id and cwd replaced", "response/job/call ids replaced with deterministic aliases", "token counters, timestamps, seq, event types, model metadata preserved"],
    files: Object.fromEntries(["session.v4.jsonl", "session.v4.jsonl.zstd", "usage-events.json", "usage-aggregate.json"].map((f) => [f, { bytes: fs.statSync(path.join(OUT, f)).size, sha256: sha(path.join(OUT, f)) }])),
  };
  fs.writeFileSync(path.join(OUT, "manifest.json"), JSON.stringify(manifest, null, 2));
  console.log(JSON.stringify({ rows: out.length, assistantEvents: nAssistant, calls: nCall, jobs: nJob, jsonlBytes: Buffer.byteLength(jsonl), zstdBytes: compressed.length, totals: sums }, null, 2));
})();