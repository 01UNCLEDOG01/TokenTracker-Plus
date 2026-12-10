#!/usr/bin/env node
/* eslint-disable no-console */

// P1b 影子对账：只读。用 P1a 影子读模型里的折叠队列，另算
// daily/model/session 三份小计，与本地服务现有用量接口逐项对照。
// 不写 production 状态、不切主路径；应用开着也能跑。

const path = require("node:path");
const os = require("node:os");
const { performance } = require("node:perf_hooks");
const { loadReadModel, defaultReadModelPath } = require("../src/lib/usage-read-model");
const { buildUsageShadowRollups, NUMBER_FIELDS } = require("../src/lib/usage-shadow-rollups");
const { classifyShadowDiffs } = require("../src/lib/usage-shadow-classify");
const { computeRowCost, foldTraeRowCost, primeTraeFoldState } = require("../src/lib/local-api");

// 与线上按日聚合完全同款计价，避免影子报告里 cost 全是假红。
function priceRow(row) {
  try { return foldTraeRowCost(row, computeRowCost(row)); } catch { return 0; }
}

function parseArgs(argv) {
  const out = {
    model: defaultReadModelPath(),
    base: "http://127.0.0.1:7680",
    from: "",
    to: "",
    tz: "Asia/Hong_Kong",
    offset: null,
    report: "",
    json: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--model") out.model = argv[++i];
    else if (a === "--base") out.base = argv[++i];
    else if (a === "--from") out.from = argv[++i];
    else if (a === "--to") out.to = argv[++i];
    else if (a === "--tz") out.tz = argv[++i];
    else if (a === "--offset") out.offset = Number(argv[++i]);
    else if (a === "--report") out.report = argv[++i];
    else if (a === "--json") out.json = true;
    else if (a === "--help" || a === "-h") out.help = true;
    else throw new Error(`unknown argument: ${a}`);
  }
  return out;
}

function help() {
  console.log(`Usage: node scripts/usage-shadow.cjs [options]

  --model <path>   P1a shadow read model (default: ~/.tokentracker/tracker/read-model/shadow-v1.json)
  --base <url>     local dashboard server (default: http://127.0.0.1:7680)
  --from YYYY-MM-DD / --to YYYY-MM-DD   comparison window
  --tz <IANA>      timezone for day keys (default: Asia/Hong_Kong)
  --offset <min>   fallback UTC offset when --tz is not used
  --report <path>  write JSON report to this file
  --json           print the full JSON report to stdout
`);
}

function diffNumbers(label, left, right) {
  const diffs = [];
  for (const field of NUMBER_FIELDS) {
    const a = Number(left?.[field]) || 0;
    const b = Number(right?.[field]) || 0;
    if (Math.abs(a - b) > 0.000001) diffs.push({ label, field, shadow: a, live: b, delta: a - b });
  }
  return diffs;
}

async function fetchJson(base, endpoint, params) {
  const url = new URL(`/functions/${endpoint}`, base);
  for (const [key, value] of Object.entries(params)) {
    if (value !== "" && value !== null && value !== undefined) url.searchParams.set(key, String(value));
  }
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${endpoint}: HTTP ${res.status}`);
  return res.json();
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) { help(); return; }

  const report = { generatedAt: new Date().toISOString(), options: { ...options }, diffs: [] };
  const loaded = await loadReadModel(options.model);
  report.shadowSource = {
    generatedAt: loaded.payload.generatedAt,
    rows: loaded.rows.size,
    checksum: loaded.payload.checksum ? loaded.payload.checksum.slice(0, 12) : null,
  };

  // 先看全量日期范围（未给 from/to 时用数据的首尾），再让影子按同窗口聚合。
  const allDays = Array.from(loaded.rows.values())
    .map((row) => row.hour_start?.slice(0, 10))
    .filter(Boolean)
    .sort();
  const lo = options.from || allDays[0] || "";
  const hi = options.to || allDays[allDays.length - 1] || "";
  // foldTraeRowCost reads an async evidence pool through a sync accessor.
  // Prime it before the first priceRow call, otherwise this short-lived CLI
  // reports the unprimed ceiling cost even though it calls the same fold fn.
  const traePrimeStart = performance.now();
  await primeTraeFoldState({ force: true });
  report.traeFold = { primedMs: Math.round(performance.now() - traePrimeStart) };
  const rollStart = performance.now();
  const rollups = buildUsageShadowRollups(
    loaded.rows,
    { timeZone: options.tz, offsetMinutes: options.offset, from: lo, to: hi },
    { priceRow },
  );
  report.rollup = { ms: Math.round(performance.now() - rollStart), counts: rollups.counts };
  const query = { from: lo, to: hi, tz: options.tz, tz_offset_minutes: options.offset };
  const [summary, daily, breakdown] = await Promise.all([
    fetchJson(options.base, "tokentracker-usage-summary", query),
    fetchJson(options.base, "tokentracker-usage-daily", query),
    fetchJson(options.base, "tokentracker-usage-model-breakdown", query),
  ]);

  const shadowDays = rollups.daily.filter((d) => d.day >= lo && d.day <= hi);
  report.comparison = { from: lo, to: hi, shadowDays: shadowDays.length, liveDays: daily.data?.length || 0 };

  const shadowTotals = {};
  for (const field of NUMBER_FIELDS) shadowTotals[field] = shadowDays.reduce((s, d) => s + (Number(d[field]) || 0), 0);
  report.diffs.push(...diffNumbers("summary.totals", shadowTotals, summary.totals));

  const liveByDay = new Map((daily.data || []).map((d) => [d.day, d]));
  for (const d of shadowDays) {
    if (!liveByDay.has(d.day)) report.diffs.push({ label: "daily.missingDay", day: d.day, shadow: d.total_tokens, live: 0, delta: d.total_tokens });
    else report.diffs.push(...diffNumbers(`daily:${d.day}`, d, liveByDay.get(d.day)));
  }
  for (const [day] of liveByDay) {
    if (!shadowDays.some((d) => d.day === day)) report.diffs.push({ label: "daily.extraDay", day, shadow: 0, live: liveByDay.get(day).total_tokens, delta: -(liveByDay.get(day).total_tokens || 0) });
  }

  const liveModels = new Map();
  for (const source of breakdown.sources || []) {
    for (const model of source.models || []) {
      const key = model.model || model.model_id || "unknown";
      const prev = liveModels.get(key) || {};
      for (const field of NUMBER_FIELDS) prev[field] = (Number(prev[field]) || 0) + (Number(model.totals?.[field]) || 0);
      liveModels.set(key, prev);
    }
  }
  const shadowModels = new Map(rollups.models.map((m) => [m.model, m]));
  for (const [model, live] of liveModels) {
    if (shadowModels.has(model)) report.diffs.push(...diffNumbers(`model:${model}`, shadowModels.get(model), live));
  }
  report.modelCoverage = {
    shadowOnly: Array.from(shadowModels.keys()).filter((m) => !liveModels.has(m)),
    liveOnly: Array.from(liveModels.keys()).filter((m) => !shadowModels.has(m)),
  };

  // 按 source 对账：线上接口会注入 sidecar/派生来源，队列影子天然没有；
  // 这一栏把「总量差」归因到具体来源，便于判断是真差异还是预期缺口。
  const liveSources = new Map((breakdown.sources || []).map((s) => [s.source, s.totals || {}]));
  const shadowSources = new Map(rollups.sources.map((s) => [s.source, s]));
  report.sourceDeltas = [];
  for (const source of new Set([...liveSources.keys(), ...shadowSources.keys()])) {
    const fieldDeltas = {};
    for (const field of NUMBER_FIELDS) {
      const a = Number(shadowSources.get(source)?.[field]) || 0;
      const b = Number(liveSources.get(source)?.[field]) || 0;
      if (a !== b) fieldDeltas[field] = a - b;
    }
    const a = Number(shadowSources.get(source)?.total_tokens) || 0;
    const b = Number(liveSources.get(source)?.total_tokens) || 0;
    // Cost-only revisions (same tokens, different pricing/TRAE fold) must be
    // present for summary cost attribution too.
    if (Object.keys(fieldDeltas).length) {
      report.sourceDeltas.push({ source, shadow: a, live: b, delta: a - b, fieldDeltas });
    }
  }
  report.sourceDeltas.sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta));
  report.sessionIndex = { rows: rollups.sessions.length, noSession: rollups.counts.noSession };

  // 逐日拉一次按来源明细（只读），把「影子没有的派生来源」算成预期差；
  // 只有剩下的差额才算真口径差，报告才能当门禁用。
  const liveByDaySource = new Map();
  await Promise.all(shadowDays.map(async (day) => {
    const b = await fetchJson(options.base, "tokentracker-usage-model-breakdown", {
      from: day.day, to: day.day, tz: options.tz, tz_offset_minutes: options.offset,
    });
    liveByDaySource.set(day.day, new Map((b.sources || []).map((s) => [s.source, s.totals || {}])));
  }));

  // 逐日来源级差额：非派生来源必须自身为零，不能靠全窗口总额抵消。
  report.perDaySourceDeltas = {};
  for (const [day, liveSources] of liveByDaySource) {
    const entries = [];
    const sources = new Set([...liveSources.keys()]);
    for (const key of rollups.byDaySource.keys()) {
      if (key.startsWith(`${day}|`)) sources.add(key.slice(day.length + 1));
    }
    for (const source of sources) {
      const fieldDeltas = {};
      for (const field of NUMBER_FIELDS) {
        const a = Number(rollups.byDaySource.get(`${day}|${source}`)?.[field]) || 0;
        const b = Number(liveSources.get(source)?.[field]) || 0;
        if (a !== b) fieldDeltas[field] = a - b;
      }
      if (Object.keys(fieldDeltas).length) entries.push({ source, fieldDeltas });
    }
    report.perDaySourceDeltas[day] = entries;
  }
  const classified = classifyShadowDiffs(report);
  report.realDiffs = classified.realDiffs;
  report.expectedDiffs = classified.expectedDiffs;
  report.summary = classified.summary;

  if (options.report) {
    const fs = require("node:fs");
    fs.mkdirSync(path.dirname(path.resolve(options.report)), { recursive: true });
    fs.writeFileSync(options.report, JSON.stringify(report, null, 2) + "\n", "utf8");
  }
  if (options.json) console.log(JSON.stringify(report, null, 2));
  else {
    console.log(`window ${lo}..${hi}  shadowDays=${report.comparison.shadowDays} liveDays=${report.comparison.liveDays}`);
    console.log(`rollup ${report.rollup.ms}ms  sessions=${report.sessionIndex.rows}  diffs=${report.summary.total} (expected=${report.summary.expected}, real=${report.summary.real})`);
    for (const d of report.realDiffs.slice(0, 12)) console.log(`  REAL ${d.label} ${d.field || ""}: shadow=${d.shadow} live=${d.live} delta=${d.delta}`);
    if (report.realDiffs.length > 12) console.log(`  ... ${report.realDiffs.length - 12} more real diffs`);
  }
  if (report.realDiffs.length > 0) process.exitCode = 2;
}

main().catch((error) => {
  console.error(`usage-shadow failed: ${error.message}`);
  process.exitCode = 1;
});
