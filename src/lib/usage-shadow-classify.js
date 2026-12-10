"use strict";

// P1b 影子报告的差值分类器。只有「有证据的派生来源/折算/模型别名」才算预期差；
// 其余一律判真差异。这里不做任何主路径读写入口，只有纯函数。

const DERIVED_SOURCES = new Set(["astudio", "trae", "trae-cn", "joycode"]);
const TOLERANCE = 1; // token 整数；金额也按 1 元阈值，避免浮点噪声

// 模型别名证据源自 src/lib/pricing/curated-overrides.json 的 DeepSeek 系列别名：
// 队列里的 dfmodel / dfmodel（估算）在线上会归并到 DeepSeek-* 模型行。
const MODEL_REMAP_EVIDENCE = [
  { from: /^dfmodel/i, to: /deepseek/i },
];

function isDerivedSource(source) {
  return DERIVED_SOURCES.has(String(source || "").trim().toLowerCase());
}

function deltaFor(report, field, sources = null) {
  const list = Array.isArray(report.sourceDeltas) ? report.sourceDeltas : [];
  return list.reduce((sum, entry) => {
    if (sources && !sources(entry.source)) return sum;
    return sum + (Number(entry?.fieldDeltas?.[field]) || 0);
  }, 0);
}

function close(a, b) {
  return Math.abs(Number(a) - Number(b)) <= TOLERANCE;
}

function markExpected(diff, reason) {
  diff.expected = true;
  diff.reason = reason;
}

/**
 * 就地给 report.diffs 打 expected/reason，返回 { realDiffs, summary }。
 * report.perDaySourceDeltas: { [day]: [{source, fieldDeltas}] } —— 逐日来源级差额，
 * 用来硬性检查非派生来源不得有差（防止「总额抵消」掩盖真回归）。
 */
function classifyShadowDiffs(report) {
  const diffs = Array.isArray(report.diffs) ? report.diffs : [];
  for (const diff of diffs) {
    diff.expected = false;
    delete diff.reason;

    // 金额：先扣掉派生来源的 cost 差额，剩余必须为零；不再无条件豁免。
    if (diff.field === "total_cost_usd") {
      const explained = deltaFor(report, "total_cost_usd", isDerivedSource);
      if (close(diff.delta, explained)) markExpected(diff, "derived source cost difference");
      continue;
    }

    if (diff.label === "summary.totals") {
      const explained = deltaFor(report, diff.field, isDerivedSource);
      if (close(diff.delta, explained)) markExpected(diff, `derived source field difference: ${diff.field}`);
      continue;
    }

    if (diff.label.startsWith("daily:")) {
      const day = diff.label.slice(6);
      const dayDeltas = Array.isArray(report.perDaySourceDeltas?.[day]) ? report.perDaySourceDeltas[day] : [];
      // 硬门槛：队列自身来源（codex/claude/gemini…）不允许靠其它来源抵消。
      const bad = dayDeltas.find((entry) => !isDerivedSource(entry.source) && Math.abs(Number(entry?.fieldDeltas?.[diff.field]) || 0) > TOLERANCE);
      if (bad) continue; // 保持 real
      const explained = dayDeltas.reduce(
        (sum, entry) => sum + (isDerivedSource(entry.source) ? (Number(entry?.fieldDeltas?.[diff.field]) || 0) : 0),
        0,
      );
      if (close(diff.delta, explained)) markExpected(diff, `derived sources per day: ${day}`);
      continue;
    }

    if (diff.label.startsWith("model:")) {
      const model = diff.label.slice(6);
      const matching = Array.isArray(report.sourceDeltas)
        ? report.sourceDeltas.find((entry) =>
            isDerivedSource(entry.source)
            && close(entry?.fieldDeltas?.[diff.field], diff.delta))
        : null;
      if (matching) {
        markExpected(diff, `derived source correction: ${matching.source}`);
        continue;
      }
      // shadowOnly 默认判红；只有该模型自身能落到已登记别名证据才豁免。
      const shadowOnly = Array.isArray(report.modelCoverage?.shadowOnly) ? report.modelCoverage.shadowOnly : [];
      const liveOnly = Array.isArray(report.modelCoverage?.liveOnly) ? report.modelCoverage.liveOnly : [];
      const remapped = (shadowOnly.includes(model)
        && MODEL_REMAP_EVIDENCE.some((rule) => rule.from.test(model) && liveOnly.some((to) => rule.to.test(String(to)))))
        || (liveOnly.includes(model)
        && MODEL_REMAP_EVIDENCE.some((rule) => rule.to.test(model) && shadowOnly.some((from) => rule.from.test(String(from)))));
      if (remapped) markExpected(diff, "known model alias remap (curated-overrides.json)");
    }
  }

  const realDiffs = diffs.filter((d) => !d.expected);
  return {
    realDiffs,
    expectedDiffs: diffs.filter((d) => d.expected),
    summary: { total: diffs.length, expected: diffs.length - realDiffs.length, real: realDiffs.length },
  };
}

module.exports = { classifyShadowDiffs, DERIVED_SOURCES, MODEL_REMAP_EVIDENCE, isDerivedSource };
