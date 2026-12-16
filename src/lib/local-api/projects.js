"use strict";

async function handleProjectSummary({
    url,
    res,
    json,
    qp,
    PROJECT_USAGE_MAX_ENTRIES,
    readProjectUsageContext,
    projectSummaryReadMemo,
    timeZoneContextKey,
    computeProjectUsageEntries,
  }) {
  // Use the per-project bucket log that rollout.js emits — it already
  // carries the actual tokens attributed to each (project_key, source,
  // hour_start). Falling back to "session-file count × total tokens"
  // (the old behavior) produced pure fiction: every short-and-hot
  // project got the same weight as every long-and-cold one.
  const limitParam = Number(url.searchParams.get("limit"));
  const limit = Number.isFinite(limitParam) && limitParam > 0
    ? Math.min(Math.floor(limitParam), PROJECT_USAGE_MAX_ENTRIES)
    : PROJECT_USAGE_MAX_ENTRIES;
  const { timeZoneContext, from, to, projectRows } =
    await readProjectUsageContext(qp, url);
  // The 707MB project queue makes this the heaviest single request in the
  // dashboard's fan-out (measured 3.6s all-time). Memoized per (queue
  // generation, params) — see the read-memo note near AGGREGATION_BATCH_ROWS.
  const entries = await projectSummaryReadMemo(
    projectRows,
    `${timeZoneContextKey(timeZoneContext)}|${from}|${to}|${limit}`,
    () => computeProjectUsageEntries({ projectRows, timeZoneContext, from, to, limit, qp }),
  );

  json(res, { generated_at: new Date().toISOString(), entries });
  return true;
}

async function handleProjectDetail({
    url,
    res,
    json,
    qp,
    readProjectUsageContext,
    AGGREGATION_BATCH_ROWS,
    yieldToRequests,
    rowDayKey,
  }) {
  const projectKey = url.searchParams.get("project_key") || "";
  if (!projectKey) {
    json(res, { error: "missing_project_key" }, 400);
    return true;
  }
  const { from, to, timeZoneContext, dayInRange, projectRows } =
    await readProjectUsageContext(qp, url);

  const emptyMeasures = () => ({
    total_tokens: 0,
    billable_total_tokens: 0,
    input_tokens: 0,
    output_tokens: 0,
    cached_input_tokens: 0,
    cache_creation_input_tokens: 0,
    reasoning_output_tokens: 0,
    conversation_count: 0,
  });
  const addMeasures = (acc, row) => {
    acc.total_tokens += Number(row.total_tokens || 0);
    acc.billable_total_tokens += Number(
      row.billable_total_tokens ?? row.total_tokens ?? 0,
    );
    acc.input_tokens += Number(row.input_tokens || 0);
    acc.output_tokens += Number(row.output_tokens || 0);
    acc.cached_input_tokens += Number(row.cached_input_tokens || 0);
    acc.cache_creation_input_tokens += Number(row.cache_creation_input_tokens || 0);
    acc.reasoning_output_tokens += Number(row.reasoning_output_tokens || 0);
    acc.conversation_count += Number(row.conversation_count || 0);
  };

  let projectRef = "";
  const totals = emptyMeasures();
  const byDay = new Map();
  const bySource = new Map();
  let rangeTotalTokens = 0;
  let processed = 0;
  for (const row of projectRows) {
    if (++processed % AGGREGATION_BATCH_ROWS === 0) await yieldToRequests();
    const day = rowDayKey(row, timeZoneContext);
    if (!dayInRange(day)) continue;
    rangeTotalTokens += Number(row.total_tokens || 0);
    if (row.project_key !== projectKey) continue;
    if (!projectRef && row.project_ref) projectRef = row.project_ref;
    addMeasures(totals, row);

    const src = row.source || "unknown";
    if (day) {
      // `models` keyed by source (project rows carry no model column) —
      // it feeds TrendMonitor's stacked-segment slot so the modal chart
      // colors by provider exactly like the dashboard's Usage Trend.
      if (!byDay.has(day)) byDay.set(day, { day, ...emptyMeasures(), models: {} });
      const dayAgg = byDay.get(day);
      addMeasures(dayAgg, row);
      dayAgg.models[src] = (dayAgg.models[src] || 0) + Number(row.total_tokens || 0);
    }

    if (!bySource.has(src)) {
      bySource.set(src, {
        source: src,
        total_tokens: 0,
        conversation_count: 0,
        dayKeys: new Set(),
      });
    }
    const srcAgg = bySource.get(src);
    srcAgg.total_tokens += Number(row.total_tokens || 0);
    srcAgg.conversation_count += Number(row.conversation_count || 0);
    if (day) srcAgg.dayKeys.add(day);
  }

  json(res, {
    generated_at: new Date().toISOString(),
    from,
    to,
    project_key: projectKey,
    project_ref: projectRef,
    totals,
    days_active: byDay.size,
    // All-project total over the same range so the client can render
    // "share of everything you tracked" without a second request.
    range_total_tokens: rangeTotalTokens,
    daily: Array.from(byDay.values()).sort((a, b) => a.day.localeCompare(b.day)),
    sources: Array.from(bySource.values())
      .sort((a, b) => b.total_tokens - a.total_tokens)
      .map(({ dayKeys, ...src }) => ({ ...src, days_active: dayKeys.size })),
  });
  return true;
}

module.exports = { handleProjectSummary, handleProjectDetail };
