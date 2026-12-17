"use strict";
// Offline reconciliation in an isolated directory. Never writes to production tracker state.
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const R = require("D:/TokenTrackerPlus/repo/src/lib/rollout.js");
const ROOT = "D:/TokenTrackerPlus/research/tt-quwork-v1";
const SAMPLE_DIR = path.join(ROOT, "samples/quwork-main-session");
const ISO = path.join(ROOT, "isolated-reconcile");
const PROD = "<USERPROFILE>/.tokentracker/tracker";
const QUWORK_DSH_HOME = "<USERPROFILE>/.qurwork-desktop-dsh/.dsh";
const sha256 = (buf) => crypto.createHash("sha256").update(buf).digest("hex");
const sumRows = (rows, keys) => rows.reduce((a, r) => { for (const k of keys) a[k] += Number(r[k] || 0); return a; }, Object.fromEntries(keys.map((k) => [k, 0])));

(async () => {
  fs.rmSync(ISO, { recursive: true, force: true });
  for (const d of ["dsh-home/sessions/SampleProject/session-00000000-0000-4000-8000-000000000001", "wb-home/projects/SampleProject", "queue", "cursors"]) fs.mkdirSync(path.join(ISO, d), { recursive: true });
  const agg = JSON.parse(fs.readFileSync(path.join(SAMPLE_DIR, "usage-aggregate.json"), "utf8"));
  const plaintext = fs.readFileSync(path.join(SAMPLE_DIR, "session.v4.jsonl"), "utf8");
  const out = { sample: agg, checks: {} };

  // 1. Production discovery with stock resolvers (read-only).
  const prodDsh = await R.resolveDshSessionFiles(process.env);
  const prodWb = R.resolveWorkbuddyProjectFilesAll(process.env);
  const wbPathOf = (x) => (typeof x === "string" ? x : x && x.path) || "";
  out.checks.productionDiscovery = {
    dshHomes: R.resolveDshHomes(process.env),
    dshFiles: prodDsh.length,
    dshQuWorkHits: prodDsh.filter((f) => /qurwork/i.test(f)).length,
    wbHomes: R.resolveWorkbuddyHomes(process.env),
    wbFiles: prodWb.length,
    wbQuWorkHits: prodWb.filter((f) => /qurwork/i.test(wbPathOf(f))).length,
    filenameMatchesDshParser: R.isDshSessionLogName("session.v4.jsonl.zstd"),
  };

  // 2. Discovery when DSH_HOME is explicitly pointed at QuWork's embedded DSH home.
  const qwDsh = await R.resolveDshSessionFiles({ ...process.env, DSH_HOME: QUWORK_DSH_HOME });
  out.checks.dshHomeOverrideDiscovery = { files: qwDsh.length, names: qwDsh.map((f) => path.basename(f)) };

  // 3. Existing DSH parser on desensitized sample (direct extract + incremental to isolated queue).
  const extracted = R.extractDshSessionUsage(plaintext, -1);
  out.checks.dshExtract = {
    deltas: extracted.deltas.length, maxSeq: extracted.maxSeq, complete: extracted.complete,
    sessionId: extracted.sessionId, cwd: extracted.cwd,
    models: [...new Set(extracted.deltas.map((d) => d.model))],
    totals: sumRows(extracted.deltas.map((d) => d.totals), ["input_tokens", "cached_input_tokens", "cache_creation_input_tokens", "output_tokens", "reasoning_output_tokens", "total_tokens"]),
    first: extracted.deltas[0] ? { seq: extracted.deltas[0].seq, model: extracted.deltas[0].model, timeMs: extracted.deltas[0].timeMs, totals: extracted.deltas[0].totals } : null,
    last: extracted.deltas.length ? { seq: extracted.deltas[extracted.deltas.length - 1].seq, model: extracted.deltas[extracted.deltas.length - 1].model, timeMs: extracted.deltas[extracted.deltas.length - 1].timeMs, totals: extracted.deltas[extracted.deltas.length - 1].totals } : null,
  };
  const isoDshFile = path.join(ISO, "dsh-home/sessions/SampleProject/session-00000000-0000-4000-8000-000000000001/session.v4.jsonl.zstd");
  fs.copyFileSync(path.join(SAMPLE_DIR, "session.v4.jsonl.zstd"), isoDshFile);
  const dshQueue = path.join(ISO, "queue/dsh-queue.jsonl");
  const dshCursors = {};
  let dshIncremental;
  try {
    dshIncremental = await R.parseDshIncremental({ sessionFiles: [isoDshFile], cursors: dshCursors, queuePath: dshQueue, projectQueuePath: path.join(ISO, "queue/dsh-project-queue.jsonl") });
  } catch (e) { dshIncremental = { error: String(e && e.stack || e) }; }
  const dshQueueRows = fs.existsSync(dshQueue) ? fs.readFileSync(dshQueue, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
  out.checks.dshIncrementalOnSample = {
    result: dshIncremental,
    queueRows: dshQueueRows.length,
    queueSample: dshQueueRows[0] || null,
    queueTotals: sumRows(dshQueueRows, ["input_tokens", "cached_input_tokens", "cache_creation_input_tokens", "output_tokens", "reasoning_output_tokens", "total_tokens", "conversation_count"]),
    queueHours: [...new Set(dshQueueRows.map((r) => r.hour_start || r.hour || r.bucket))],
    cursorKeys: Object.keys(dshCursors),
    cursorFileEntry: dshCursors.dsh && dshCursors.dsh.files ? Object.values(dshCursors.dsh.files)[0] || null : null,
  };

  // 4. Existing DSH parser on the real QuWork main log, read-only input, isolated output queue.
  const qwMain = qwDsh.reduce((best, f) => (!best || fs.statSync(f).size > fs.statSync(best).size ? f : best), null);
  const realSessionId = qwMain ? path.basename(path.dirname(qwMain)) : "";
  const qwQueue = path.join(ISO, "queue/dsh-real-quwork-queue.jsonl");
  const qwCursors = {};
  let qwIncremental;
  try {
    qwIncremental = await R.parseDshIncremental({ sessionFiles: qwDsh, cursors: qwCursors, queuePath: qwQueue, projectQueuePath: path.join(ISO, "queue/dsh-real-quwork-project-queue.jsonl") });
  } catch (e) { qwIncremental = { error: String(e && e.stack || e) }; }
  const qwQueueRows = fs.existsSync(qwQueue) ? fs.readFileSync(qwQueue, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
  out.checks.dshIncrementalRealQuWorkIsolated = {
    files: qwDsh.length, result: qwIncremental, queueRows: qwQueueRows.length,
    queueTotals: sumRows(qwQueueRows, ["input_tokens", "cached_input_tokens", "cache_creation_input_tokens", "output_tokens", "reasoning_output_tokens", "total_tokens", "conversation_count"]),
    queueHours: [...new Set(qwQueueRows.map((r) => r.hour_start || r.hour || r.bucket))],
    realFileSha256: sha256(fs.readFileSync(qwMain)),
  };

  // 5. Existing WorkBuddy parser on desensitized sample (isolated queue).
  fs.copyFileSync(path.join(SAMPLE_DIR, "session.v4.jsonl"), path.join(ISO, "wb-home/projects/SampleProject/session.jsonl"));
  let wbIncremental;
  try {
    wbIncremental = await R.parseWorkbuddyIncremental({
      projectFiles: [path.join(ISO, "wb-home/projects/SampleProject/session.jsonl")],
      cursors: { hourly: { buckets: {}, groupQueued: {} }, projectHourly: { buckets: {} }, workbuddy: {} },
      queuePath: path.join(ISO, "queue/wb-queue.jsonl"),
      projectQueuePath: path.join(ISO, "queue/wb-project-queue.jsonl"),
      env: { ...process.env, WORKBUDDY_HOME: path.join(ISO, "wb-home") },
    });
  } catch (e) { wbIncremental = { error: String(e && e.stack || e) }; }
  const wbQueueRows = fs.existsSync(path.join(ISO, "queue/wb-queue.jsonl")) ? fs.readFileSync(path.join(ISO, "queue/wb-queue.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
  out.checks.workbuddyIncrementalOnSample = { result: wbIncremental, queueRows: wbQueueRows.length };
  // WorkBuddy resolver pointed at isolated fake home does discover the .jsonl by path (proves rejection is schema-level too)
  const fakeWbFiles = R.resolveWorkbuddyProjectFiles({ ...process.env, WORKBUDDY_HOME: path.join(ISO, "wb-home") });
  out.checks.workbuddyResolverOnFakeHome = { files: fakeWbFiles.length, names: fakeWbFiles.map((f) => path.basename(wbPathOf(f))) };

  // 6. TT-Plus production ledger search (read-only). Look for QuWork session / model / qurwork strings.
  const queueText = fs.readFileSync(path.join(PROD, "queue.jsonl"), "utf8");
  const qLines = queueText.split("\n").filter(Boolean);
  const qRows = qLines.map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  const win = qRows.filter((r) => typeof r.hour_start === "string" && r.hour_start >= "2026-12-16T16:00" && r.hour_start <= "2026-12-16T18:00");
  const winBySource = {};
  for (const r of win) { const s = r.source || "(none)"; winBySource[s] = (winBySource[s] || 0) + 1; }
  const dshRows = qRows.filter((r) => r.source === "dsh");
  const wbRows = qRows.filter((r) => r.source === "workbuddy" || r.source === "workbuddy-ai");
  out.checks.productionQueue = {
    totalRows: qRows.length,
    containsQurworkString: /qurwork/i.test(queueText),
    containsQuWorkSessionId: Boolean(realSessionId) && queueText.includes(realSessionId),
    containsQuWorkResponseModel: queueText.includes("deepseek-v4-1-flash-261214"),
    containsGenericModelDeepseekFlash: queueText.includes("deepseek-flash"),
    window20261216T16to18: { rows: win.length, bySource: winBySource },
    dshRowsTotal: dshRows.length,
    lastDshRows: dshRows.slice(-3),
    workbuddyRowsTotal: wbRows.length,
    lastWorkbuddyRowDates: wbRows.slice(-2).map((r) => ({ source: r.source, hour_start: r.hour_start, model: r.model })),
  };

  // 7. Active cursor generation inspection (read-only; production may rotate generations during observation).
  const cursorRoot = path.join(PROD, "cursor-store-v2");
  const manifest = JSON.parse(fs.readFileSync(path.join(cursorRoot, "manifest.json"), "utf8"));
  const genDir = path.join(cursorRoot, "generations", manifest.current);
  const core = JSON.parse(fs.readFileSync(path.join(genDir, "core-v3.json"), "utf8"));
  const dshCursor = (core.cursors || core).dsh || null;
  const cursorFiles = dshCursor && dshCursor.files ? Object.keys(dshCursor.files) : [];
  out.checks.productionCursor = {
    generation: manifest.current,
    manifestUpdatedAt: manifest.updatedAt,
    dshFilesTracked: cursorFiles.length,
    dshQuWorkPaths: cursorFiles.filter((f) => /qurwork/i.test(f)).length,
    dshQuWorkSessionTracked: Boolean(realSessionId) && cursorFiles.some((f) => f.includes(realSessionId)),
    dshUpdatedAt: dshCursor ? dshCursor.updatedAt : null,
  };

  // Read bounded file contents through the checked descriptor (fstat + read on
  // the same fd), so the path cannot be swapped between a stat check and read.
  const readBoundedText = (filePath, maxBytes) => {
    let fd;
    try {
      fd = fs.openSync(filePath, "r");
      const st = fs.fstatSync(fd);
      if (!st.isFile() || st.size > maxBytes) return null;
      return fs.readFileSync(fd).toString("utf8");
    } catch {
      return null;
    } finally {
      if (fd !== undefined) {
        try { fs.closeSync(fd); } catch {}
      }
    }
  };

  // 8. Any file under tracker state mentioning qurwork or the QuWork session id (read-only, bounded).
  const hits = [];
  const walk = (dir, depth) => {
    if (depth > 2) return;
    let ents = [];
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { walk(p, depth + 1); continue; }
      const s = readBoundedText(p, 30 * 1024 * 1024);
      if (s === null) continue;
      if (/qurwork/i.test(s) || (realSessionId && s.includes(realSessionId))) hits.push(p.replace(/\\/g, "/"));
    }
  };
  walk(PROD, 0);
  out.checks.trackerFilesMentioningQuWork = hits;

  fs.writeFileSync(path.join(ISO, "reconciliation.json"), JSON.stringify(out, null, 2));
  console.log(JSON.stringify(out, null, 2));
})();