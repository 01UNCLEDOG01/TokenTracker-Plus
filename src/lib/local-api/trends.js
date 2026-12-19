"use strict";

const { buildLocalStatisticsDataContract } = require("../official-account/data-contract");
const { applyDailySupplement, applyMonthlySupplement } = require("../official-account/supplement-scope");
const { supplementCostByDay, summarizeSupplementCost } = require("../official-account/supplement-cost");

// TT-OAI-V4 W07: the daily series is the source of the daily table, the trend
// chart and the week/month roll-ups, so the official supplement has to be
// folded in here rather than patched into one view. A day that only the
// official ledger knows about is appended as `official_only` — never spread
// across neighbouring days, never given an invented session count.
function supplementMeta(rows, scope, costPlan, from = "", to = "") {
  const total = rows.reduce((sum, row) => sum + (row.official_supplement_tokens || 0), 0);
  if (!(total > 0)) return null;
  const cost = rows.reduce((sum, row) => sum + (row.official_supplement_cost_usd || 0), 0);
  const summary = costPlan ? summarizeSupplementCost(costPlan, from, to) : null;
  return {
    tokens: total,
    day_basis: scope?.day_basis || "official_utc_day",
    precision: scope?.precision || null,
    source: "official_ledger",
    // TT-OAI-V4 W11: the estimated model value rides along so the daily table
    // and the trend can show what the supplement is worth, not just its size.
    ...(costPlan && costPlan.available
      ? {
          cost_usd: Math.round(cost * 1e6) / 1e6,
          cost_state: "estimated",
          cost_method: summary ? summary.method : costPlan.method,
          rate_per_million_usd: summary ? summary.rate_per_million_usd : costPlan.effective_rate_per_million_usd,
        }
      : { cost_state: "unavailable", cost_reason: costPlan?.reason || "no_cost_plan" }),
  };
}

function withOptionalStatisticsContract(url, payload) {
  if (url.searchParams.get("include_data_contract") === "1") {
    payload.data_contract = buildLocalStatisticsDataContract();
  }
  return payload;
}

async function handleDaily({ url, res, json, getTimeZoneContext, scopedRowsForUrl, aggregateByDay, officialSupplementScopeFor, supplementCostPlanFor }) {
  const from = url.searchParams.get("from") || "";
  const to = url.searchParams.get("to") || "";
  const timeZoneContext = getTimeZoneContext(url);
  const { rows, scope, excludedSources } = await scopedRowsForUrl(url);
  const localDaily = (await aggregateByDay(rows, timeZoneContext)).filter((d) => d.day >= from && d.day <= to);
  const supplementScope = typeof officialSupplementScopeFor === "function" ? officialSupplementScopeFor(scope) : null;
  const costPlan = typeof supplementCostPlanFor === "function" ? supplementCostPlanFor({ supplementScope, rows, timeZoneContext }) : null;
  const daily = applyDailySupplement(localDaily, supplementScope, { from, to, costByDay: supplementCostByDay(costPlan) });
  const officialSupplement = supplementMeta(daily, supplementScope, costPlan, from, to);
  json(res, withOptionalStatisticsContract(url, {
    from, to, scope, excluded_sources: excludedSources, trae_estimate_applied: true, data: daily,
    // Only present when the supplement actually contributed (see the
    // byte-identical-when-unavailable contract in official-account-w06).
    ...(officialSupplement ? { official_supplement: officialSupplement } : {}),
  }));
  return true;
}

async function handleHourly({ url, res, json, getTimeZoneContext, scopedRowsForUrl, aggregateHourlyByDay }) {
  const day = url.searchParams.get("day") || new Date().toISOString().slice(0, 10);
  const timeZoneContext = getTimeZoneContext(url);
  const { rows, scope, excludedSources } = await scopedRowsForUrl(url);
  const data = await aggregateHourlyByDay(rows, day, timeZoneContext);
  json(res, withOptionalStatisticsContract(url, { day, scope, excluded_sources: excludedSources, data }));
  return true;
}

async function handleMonthly({
    url,
    res,
    json,
    getTimeZoneContext,
    scopedRowsForUrl,
    AGGREGATION_BATCH_ROWS,
    yieldToRequests,
    rowDayKey,
    foldTraeRowCost,
    computeRowCost,
    officialSupplementScopeFor,
    supplementCostPlanFor,
  }) {
  const from = url.searchParams.get("from") || "";
  const to = url.searchParams.get("to") || "";
  const timeZoneContext = getTimeZoneContext(url);
  const { rows, scope, excludedSources } = await scopedRowsForUrl(url);
  const byMonth = new Map();
  let processed = 0;
  for (const row of rows) {
    if (++processed % AGGREGATION_BATCH_ROWS === 0) await yieldToRequests();
    if (!row.hour_start) continue;
    const day = rowDayKey(row, timeZoneContext);
    if (!day || day < from || day > to) continue;
    const month = day.slice(0, 7);
    if (!byMonth.has(month))
      byMonth.set(month, { month, total_tokens: 0, billable_total_tokens: 0, input_tokens: 0, output_tokens: 0, cached_input_tokens: 0, cache_creation_input_tokens: 0, reasoning_output_tokens: 0, conversation_count: 0, total_cost_usd: 0 });
    const monthAcc = byMonth.get(month);
    monthAcc.total_cost_usd = (monthAcc.total_cost_usd || 0) + foldTraeRowCost(row, computeRowCost(row));
    const a = byMonth.get(month);
    a.total_tokens += row.total_tokens || 0;
    a.billable_total_tokens += row.billable_total_tokens ?? row.total_tokens ?? 0;
    a.input_tokens += row.input_tokens || 0;
    a.output_tokens += row.output_tokens || 0;
    a.cached_input_tokens += row.cached_input_tokens || 0;
    a.cache_creation_input_tokens += row.cache_creation_input_tokens || 0;
    a.reasoning_output_tokens += row.reasoning_output_tokens || 0;
    a.conversation_count += row.conversation_count || 0;

    if (!a.models) {
      a.models = {};
    }
    const model = row.model || "unknown";
    a.models[model] = (a.models[model] || 0) + (row.total_tokens || 0);
  }
  const localMonthly = Array.from(byMonth.values()).sort((a, b) => a.month.localeCompare(b.month));
  const supplementScope = typeof officialSupplementScopeFor === "function" ? officialSupplementScopeFor(scope) : null;
  const costPlan = typeof supplementCostPlanFor === "function" ? supplementCostPlanFor({ supplementScope, rows, timeZoneContext }) : null;
  const data = applyMonthlySupplement(localMonthly, supplementScope, { from, to, costByDay: supplementCostByDay(costPlan) });
  const officialSupplement = supplementMeta(data, supplementScope, costPlan, from, to);
  json(res, withOptionalStatisticsContract(url, {
    from, to, scope, excluded_sources: excludedSources, data,
    ...(officialSupplement ? { official_supplement: officialSupplement } : {}),
  }));
  return true;
}

module.exports = { handleDaily, handleHourly, handleMonthly };
