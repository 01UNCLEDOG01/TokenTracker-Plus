'use strict';

/**
 * TT-OAI-V4 W07: one derived scope for the official supplement.
 *
 * The supplement view (see `supplement.js`) already decides, per UTC day, how
 * much official usage this machine cannot see. What it did NOT do until W07 is
 * feed every statistic: only the home lifetime total was raised, so the day /
 * week / month tabs, the daily table, the heatmap, the tool shares and the
 * leaderboard all kept reporting local-only numbers. This module turns the
 * per-day supplement into the single shape every aggregate consumes, so one
 * page can never disagree with another.
 *
 * Rules encoded here (总控 2026-12-19 P0 整改令):
 *   - a day that only the official ledger knows still counts, but it is marked
 *     `official_only` — never dressed up as a local session;
 *   - no invented input/output/cache/reasoning split, no conversation count,
 *     no cost, no model, no project or device attribution;
 *   - the supplement joins the CODEX tool bucket, because the official ledger
 *     measures the same OpenAI account the local Codex collector records;
 *   - every number is derived from the same per-day map, so range totals and
 *     their daily rows always add up.
 */

const DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function toBigInt(value) {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number') {
    return Number.isFinite(value) ? BigInt(Math.trunc(value)) : null;
  }
  if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) return BigInt(value.trim());
  return null;
}

function toNumber(value) {
  return Number(value || 0);
}

function isDayKey(value) {
  return typeof value === 'string' && DAY_RE.test(value);
}

function inRange(day, from, to) {
  if (from && day < from) return false;
  if (to && day > to) return false;
  return true;
}

/**
 * Turn a computed supplement view into a queryable scope.
 *
 * Returns `null` when there is nothing trustworthy to apply: an unavailable
 * supplement must leave every statistic byte-identical to the pre-V4 response
 * rather than silently asserting "zero extra usage".
 */
function buildSupplementScope(supplement) {
  if (!supplement || supplement.status !== 'computed' || !Array.isArray(supplement.days)) return null;
  const days = new Map();
  const months = new Map();
  // P0 OpenAI double-count (2026-12-21): the cloud upload row carries the space
  // fingerprint plus the two official-ledger operands (official day bucket and
  // this device's local overlap) so the cloud can recompute the supplement per
  // SPACE (official − Σ overlaps) instead of trusting the per-device residual.
  const officialDays = new Map();
  const overlapDays = new Map();
  let total = 0n;
  for (const row of supplement.days) {
    if (!row || !isDayKey(row.date)) continue;
    const amount = toBigInt(row.supplement_tokens);
    if (amount === null) continue;
    // P0 review finding (2026-12-21): a day where this device's local overlap
    // already covers the full official bucket has supplement 0, but its overlap
    // is still part of the SPACE denominator (`official − Σ overlaps`). Keep
    // the operands for every official day — including an explicit 0 withdrawal —
    // so the uploader emits the authoritative explicit-0 active row instead of
    // turning it into a device tombstone; only positive-supplement days enter
    // `days`/`months`/`total`.
    const official = toBigInt(row.official_tokens);
    const overlap = toBigInt(row.local_overlap_tokens) || 0n;
    if (official !== null && official >= 0n) {
      officialDays.set(row.date, (officialDays.get(row.date) || 0n) + official);
      overlapDays.set(row.date, (overlapDays.get(row.date) || 0n) + overlap);
    } else if (overlap > 0n) {
      overlapDays.set(row.date, (overlapDays.get(row.date) || 0n) + overlap);
    }
    if (amount <= 0n) continue;
    days.set(row.date, (days.get(row.date) || 0n) + amount);
    const month = row.date.slice(0, 7);
    months.set(month, (months.get(month) || 0n) + amount);
    total += amount;
  }
  // Operand-only scopes (every official day fully overlapped locally, so the
  // supplement is 0 everywhere) still return a scope with empty `days` so the
  // uploader can send the overlap operands; only a scope with neither
  // supplement nor operands is "nothing to apply".
  if (days.size === 0 && officialDays.size === 0) return null;
  return {
    days,
    months,
    officialDays,
    overlapDays,
    total,
    from: supplement.official_window?.from || null,
    to: supplement.official_window?.to || null,
    precision: supplement.precision || null,
    workspace_scope_key: supplement.workspace_scope_key || null,
    observed_scope_hash: supplement.observed_scope_hash || null,
    observed_at: typeof supplement.observed_at === 'string' && supplement.observed_at.trim()
      ? supplement.observed_at.trim()
      : null,
    // The official ledger buckets by UTC day (its own caveat says the boundary
    // is unverified), while local rows are keyed by the viewer's time zone.
    // Saying so here keeps the mismatch visible instead of hiding it.
    day_basis: 'official_utc_day'
  };
}

function supplementTotalInRange(scope, from, to) {
  if (!scope) return 0n;
  let total = 0n;
  for (const [day, amount] of scope.days) {
    if (inRange(day, from, to)) total += amount;
  }
  return total;
}

function supplementDaysInRange(scope, from, to) {
  const out = new Map();
  if (!scope) return out;
  for (const [day, amount] of scope.days) {
    if (inRange(day, from, to)) out.set(day, amount);
  }
  return out;
}

function supplementMonthsInRange(scope, from, to) {
  const out = new Map();
  if (!scope) return out;
  const fromMonth = from ? from.slice(0, 7) : null;
  const toMonth = to ? to.slice(0, 7) : null;
  for (const [month, amount] of scope.months) {
    // A month is in range when it overlaps the requested span. Callers that
    // need exactness (a month view) always pass month-aligned bounds.
    if (fromMonth && month < fromMonth) continue;
    if (toMonth && month > toMonth) continue;
    out.set(month, amount);
  }
  return out;
}

function hasSupplement(scope, from, to) {
  return supplementTotalInRange(scope, from, to) > 0n;
}

/**
 * Fold the per-day supplement into daily rows.
 *
 * Existing rows keep every local field and gain
 *   official_supplement_tokens — the part of this day's total that the official
 *                                ledger supplied (0 when fully local);
 *   derived                     — 'official_only' on days with no local row.
 * Days the official ledger knows but the scanner does not get a row of their
 * own: dropping them would understate the day, and spreading them into other
 * days would invent a date. Token fields that cannot be attributed stay 0.
 */
function applyDailySupplement(rows, scope, { from = '', to = '', costByDay = null } = {}) {
  const byDay = supplementDaysInRange(scope, from, to);
  if (byDay.size === 0) return Array.isArray(rows) ? rows : [];
  const source = Array.isArray(rows) ? rows : [];
  const costFor = (day) => {
    if (!(costByDay instanceof Map)) return null;
    const value = costByDay.get(day);
    return Number.isFinite(Number(value)) ? Number(value) : null;
  };
  const seen = new Set();
  const out = source.map((row) => {
    const day = row && typeof row.day === 'string' ? row.day : null;
    if (!day || !byDay.has(day)) return row;
    seen.add(day);
    const extra = Number(byDay.get(day));
    const extraCost = costFor(day);
    return {
      ...row,
      total_tokens: toNumber(row.total_tokens) + extra,
      billable_total_tokens: toNumber(row.billable_total_tokens ?? row.total_tokens) + extra,
      // TT-OAI-V4 W11: the supplement is ordinary CODEX consumption, so its
      // estimated model value joins the day's spend instead of sitting outside
      // the money column. `official_supplement_cost_usd` keeps the estimated
      // part separable for the detail panel and for audit.
      ...(extraCost !== null
        ? {
            total_cost_usd: toNumber(row.total_cost_usd) + extraCost,
            official_supplement_cost_usd: extraCost,
            cost_is_estimated: true
          }
        : {}),
      official_supplement_tokens: extra
    };
  });
  const appended = [];
  for (const [day, amount] of byDay) {
    if (seen.has(day)) continue;
    const extraCost = costFor(day);
    appended.push({
      day,
      total_tokens: Number(amount),
      billable_total_tokens: Number(amount),
      total_cost_usd: extraCost === null ? 0 : extraCost,
      ...(extraCost === null ? {} : { official_supplement_cost_usd: extraCost, cost_is_estimated: true }),
      input_tokens: 0,
      output_tokens: 0,
      cached_input_tokens: 0,
      cache_creation_input_tokens: 0,
      reasoning_output_tokens: 0,
      conversation_count: 0,
      official_supplement_tokens: Number(amount),
      derived: 'official_only'
    });
  }
  appended.sort((a, b) => a.day.localeCompare(b.day));
  return out.concat(appended).sort((a, b) => String(a.day).localeCompare(String(b.day)));
}

/**
 * Fold the per-month supplement into monthly rows (same contract as the daily
 * version: existing months are raised, official-only months are appended).
 */
function applyMonthlySupplement(rows, scope, { from = '', to = '', costByDay = null } = {}) {
  const byMonth = supplementMonthsInRange(scope, from, to);
  if (byMonth.size === 0) return Array.isArray(rows) ? rows : [];
  const monthCost = new Map();
  if (costByDay instanceof Map) {
    for (const [day, value] of costByDay) {
      if (from && day < from) continue;
      if (to && day > to) continue;
      const month = day.slice(0, 7);
      monthCost.set(month, (monthCost.get(month) || 0) + toNumber(value));
    }
  }
  const source = Array.isArray(rows) ? rows : [];
  const seen = new Set();
  const out = source.map((row) => {
    const month = row && typeof row.month === 'string' ? row.month : null;
    if (!month || !byMonth.has(month)) return row;
    seen.add(month);
    const extra = Number(byMonth.get(month));
    const extraCost = monthCost.has(month) ? monthCost.get(month) : null;
    return {
      ...row,
      total_tokens: toNumber(row.total_tokens) + extra,
      billable_total_tokens: toNumber(row.billable_total_tokens ?? row.total_tokens) + extra,
      ...(extraCost !== null
        ? {
            total_cost_usd: toNumber(row.total_cost_usd) + extraCost,
            official_supplement_cost_usd: extraCost,
            cost_is_estimated: true
          }
        : {}),
      official_supplement_tokens: extra
    };
  });
  const appended = [];
  for (const [month, amount] of byMonth) {
    if (seen.has(month)) continue;
    const extraCost = monthCost.has(month) ? monthCost.get(month) : null;
    appended.push({
      month,
      total_tokens: Number(amount),
      billable_total_tokens: Number(amount),
      input_tokens: 0,
      output_tokens: 0,
      cached_input_tokens: 0,
      cache_creation_input_tokens: 0,
      reasoning_output_tokens: 0,
      conversation_count: 0,
      total_cost_usd: extraCost === null ? 0 : extraCost,
      ...(extraCost === null ? {} : { official_supplement_cost_usd: extraCost, cost_is_estimated: true }),
      official_supplement_tokens: Number(amount),
      derived: 'official_only'
    });
  }
  appended.sort((a, b) => a.month.localeCompare(b.month));
  return out.concat(appended).sort((a, b) => String(a.month).localeCompare(String(b.month)));
}

/**
 * Add the supplement to the CODEX tool bucket of a model-breakdown payload.
 *
 * Models are deliberately untouched: the official ledger reports a daily total
 * for the account, not which model produced it, so inventing a model row would
 * be a fabrication. The source total is what the tool share is computed from,
 * which is exactly the number the product must show.
 */
function applySupplementToSources(sources, scope, { from = '', to = '' } = {}, { source = 'codex', costUsd = null } = {}) {
  const list = Array.isArray(sources) ? sources : [];
  const amount = supplementTotalInRange(scope, from, to);
  if (amount <= 0n) return list;
  const extra = Number(amount);
  const extraCost = Number.isFinite(costUsd) && costUsd > 0 ? costUsd : null;
  // The official ledger reports one daily total for the account, not a model
  // breakdown, so the estimate is exposed as its own attribution line instead
  // of being pushed into a real model row. The row carries no invented
  // input/output/cache split: only tokens, the estimated value and a marker.
  const supplementModelRow = extraCost === null ? null : {
    model: 'official_supplement',
    model_id: 'official_supplement',
    derived: 'official_supplement_estimate',
    pricing: { status: 'estimated', source: 'official_supplement_blend', input: null, output: null, cache_read: null, cache_write: null },
    totals: {
      total_tokens: extra,
      billable_total_tokens: extra,
      input_tokens: 0,
      output_tokens: 0,
      cached_input_tokens: 0,
      cache_creation_input_tokens: 0,
      reasoning_output_tokens: 0,
      conversation_count: 0,
      total_cost_usd: extraCost,
      cost_is_estimated: true
    },
    cost_source: 'estimated',
    cache_observed_hit_rate: null
  };
  let found = false;
  const patched = list.map((entry) => {
    if (!entry || entry.source !== source) return entry;
    found = true;
    const totals = entry.totals || {};
    // `local_total_tokens` keeps the pre-supplement number visible: the CODEX
    // card prints "local ledger" and "official supplement" as two separate
    // numbers, and without this it would read the merged total as local and
    // then add the supplement a second time.
    const localTokens = toNumber(totals.total_tokens);
    return {
      ...entry,
      totals: {
        ...totals,
        total_tokens: localTokens + extra,
        billable_total_tokens: toNumber(totals.billable_total_tokens ?? totals.total_tokens) + extra,
        local_total_tokens: toNumber(totals.local_total_tokens ?? totals.total_tokens),
        official_supplement_tokens: extra,
        ...(extraCost === null
          ? {}
          : {
              total_cost_usd: String((toNumber(totals.total_cost_usd) + extraCost).toFixed(6)),
              official_supplement_cost_usd: extraCost,
              cost_is_estimated: true
            })
      },
      local_total_tokens: toNumber(totals.local_total_tokens ?? totals.total_tokens),
      official_supplement_tokens: extra,
      official_supplement_only: false,
      ...(supplementModelRow ? { models: (entry.models || []).concat([supplementModelRow]) } : {})
    };
  });
  if (found) return patched;
  // The account has official usage in this range but this machine recorded no
  // Codex usage at all. The tool still used tokens, so it must appear.
  patched.push({
    source,
    source_scope: 'supported',
    totals: {
      total_tokens: extra,
      billable_total_tokens: extra,
      input_tokens: 0,
      output_tokens: 0,
      cached_input_tokens: 0,
      cache_creation_input_tokens: 0,
      reasoning_output_tokens: 0,
      conversation_count: 0,
      total_cost_usd: (extraCost === null ? 0 : extraCost).toFixed(6),
      official_supplement_tokens: extra,
      ...(extraCost === null ? {} : { official_supplement_cost_usd: extraCost, cost_is_estimated: true })
    },
    models: supplementModelRow ? [supplementModelRow] : [],
    official_supplement_tokens: extra,
    official_supplement_only: true
  });
  return patched;
}

/**
 * W03-D: rows for Wrapped/统计入口. The official supplement is normal CODEX
 * consumption (owner ruling), so each supplement day joins the `codex` source
 * under the `OpenAI` model exactly once — local queue projection rows
 * (`source='openai'`) are filtered out and never used as input.
 */
function officialSupplementRowsForWrapped(scope) {
  if (!scope || !(scope.days instanceof Map)) return [];
  const costPlan = scope.costPlan;
  const byDay = costPlan && costPlan.available && costPlan.by_day instanceof Map ? costPlan.by_day : new Map();
  const out = [];
  for (const [day, amount] of scope.days) {
    const tokens = toNumber(amount);
    if (!(tokens > 0)) continue;
    const entry = byDay.get(day);
    const cost = entry && entry.usd != null ? toNumber(entry.usd) : 0;
    out.push({
      source: 'codex',
      model: 'OpenAI',
      hour_start: `${day}T00:00:00.000Z`,
      // Same contract as the upload row: the official ledger states a daily
      // total only, so no split is invented (not even "all input").
      input_tokens: 0,
      cached_input_tokens: 0,
      cache_creation_input_tokens: 0,
      output_tokens: 0,
      reasoning_output_tokens: 0,
      total_tokens: tokens,
      billable_total_tokens: tokens,
      total_cost_usd: cost,
      conversation_count: 0,
      token_split_unknown: true,
      official_supplement: true,
    });
  }
  return out;
}

module.exports = {
  buildSupplementScope,
  officialSupplementRowsForWrapped,
  supplementTotalInRange,
  supplementDaysInRange,
  supplementMonthsInRange,
  hasSupplement,
  applyDailySupplement,
  applyMonthlySupplement,
  applySupplementToSources
};
