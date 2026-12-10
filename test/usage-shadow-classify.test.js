"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { classifyShadowDiffs } = require("../src/lib/usage-shadow-classify");

function baseline() {
  return {
    diffs: [
      { label: "summary.totals", field: "total_cost_usd", shadow: 1, live: 3, delta: -2 },
      { label: "daily:2026-12-01", field: "total_tokens", shadow: 90, live: 100, delta: -10 },
      { label: "model:deepseek-v4.1-flash", field: "total_tokens", shadow: 60, live: 50, delta: 10 },
      { label: "model:DeepSeek-Flash", field: "total_tokens", shadow: 0, live: 5, delta: -5 },
    ],
    sourceDeltas: [
      { source: "astudio", delta: -10, fieldDeltas: { total_tokens: -10, total_cost_usd: -2 } },
      { source: "trae", delta: 10, fieldDeltas: { total_tokens: 10 } },
    ],
    perDaySourceDeltas: {
      "2026-12-01": [{ source: "astudio", fieldDeltas: { total_tokens: -10 } }],
    },
    modelCoverage: { shadowOnly: ["dfmodel"], liveOnly: ["DeepSeek-Flash"] },
  };
}

function classify(report) {
  const result = classifyShadowDiffs(report);
  return { ...result, labels: report.diffs.filter((d) => !d.expected).map((d) => `${d.label}/${d.field}`) };
}

test("基线：有证据的派生来源差、金额差与模型别名差都算预期", () => {
  const r = classify(baseline());
  assert.equal(r.summary.real, 0, r.labels.join(","));
  assert.equal(r.summary.expected, 4);
});

test("变异1：非派生来源 codex 的逐日差额必须判红，不能靠总额抵消", () => {
  const report = baseline();
  report.perDaySourceDeltas["2026-12-01"].push({ source: "codex", fieldDeltas: { total_tokens: 100 } });
  assert.ok(classify(report).labels.includes("daily:2026-12-01/total_tokens"));
});

test("变异6：两个非派生来源全窗口互相抵消，summary/model 仍判红", () => {
  const report = baseline();
  report.diffs.push({ label: "summary.totals", field: "total_tokens", shadow: 100, live: 100, delta: 0 });
  report.sourceDeltas.push(
    { source: "codex", fieldDeltas: { total_tokens: 100 } },
    { source: "claude", fieldDeltas: { total_tokens: -100 } },
  );
  assert.ok(classify(report).labels.includes("summary.totals/total_tokens"));
});

test("变异2：shadowOnly 未知模型（无别名证据）判红", () => {
  const report = baseline();
  report.modelCoverage.shadowOnly.push("mystery-model");
  report.diffs.push({ label: "model:mystery-model", field: "total_tokens", shadow: 5, live: 0, delta: 5 });
  assert.ok(classify(report).labels.includes("model:mystery-model/total_tokens"));
});

test("变异3：金额多 $1 且无派生来源成本差可解释，判红", () => {
  const report = baseline();
  report.diffs[0].delta = 1;
  assert.ok(classify(report).labels.includes("summary.totals/total_cost_usd"));
});

test("变异4：逐日归属被改动但全窗口总额不变，仍判红", () => {
  const report = baseline();
  report.perDaySourceDeltas["2026-12-01"] = [{ source: "astudio", fieldDeltas: { total_tokens: 20 } }];
  assert.ok(classify(report).labels.includes("daily:2026-12-01/total_tokens"));
});

test("daily/model 金额差使用各自层级的来源差额，不能被全局解释提前吞掉", () => {
  const report = baseline();
  report.diffs.push({ label: "daily:2026-12-01", field: "total_cost_usd", shadow: 8, live: 10, delta: -2 });
  report.diffs.push({ label: "model:deepseek-v4.1-flash", field: "total_cost_usd", shadow: 8, live: 10, delta: -2 });
  report.perDaySourceDeltas["2026-12-01"].push({ source: "trae", fieldDeltas: { total_cost_usd: -2 } });
  report.sourceDeltas.find((entry) => entry.source === "astudio").fieldDeltas.total_cost_usd = 0;
  report.sourceDeltas.find((entry) => entry.source === "trae").fieldDeltas.total_cost_usd = -2;
  const result = classify(report);
  assert.equal(result.summary.real, 0, result.labels.join(","));
});

test("daily 金额只剩 $0.01 未解释也判红，不能用 1 美元容差吞掉", () => {
  const report = baseline();
  report.diffs.push({ label: "daily:2026-12-01", field: "total_cost_usd", shadow: 8.01, live: 10, delta: -1.99 });
  report.perDaySourceDeltas["2026-12-01"].push({ source: "trae", fieldDeltas: { total_cost_usd: -2 } });
  assert.ok(classify(report).labels.includes("daily:2026-12-01/total_cost_usd"));
});

test("变异5：liveOnly 未知模型判红", () => {
  const report = baseline();
  report.modelCoverage.liveOnly.push("UnknownInjectedModel");
  report.diffs.push({ label: "model:UnknownInjectedModel", field: "total_tokens", shadow: 0, live: 3, delta: -3 });
  assert.ok(classify(report).labels.includes("model:UnknownInjectedModel/total_tokens"));
});
