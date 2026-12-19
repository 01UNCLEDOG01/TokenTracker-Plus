'use strict';

/**
 * TT-OAI-V4 W11 (P0 口径纠偏): price the official supplement.
 *
 * The official ledger reports how many tokens the account spent, but not which
 * model produced them. The supplement tokens are therefore real consumption
 * whose model detail is unknown. Two wrong answers are easy and both are
 * forbidden:
 *   - costing them at zero ("the scanner never saw them, so they are free"),
 *     which understates the CODEX card, the site total and the cost badges;
 *   - attributing them to the most expensive model ("be safe"), which invents
 *     a bill nobody received.
 *
 * What this module does instead: derive one blended $/token from the local
 * Codex evidence that *is* observable — the same workspace, same account, same
 * pricing engine — and apply it to the supplement. Three rates, in order:
 *
 *   1. same_day_local_blend — that day's own local Codex cost / tokens. Best
 *      evidence: same day, same account, real input/output/cache mix.
 *   2. window_local_blend   — the official window's local Codex cost / tokens.
 *      Used when the day has too little local usage to be representative, and
 *      as a guard when a small day sample would distort the rate.
 *   3. history_local_blend  — every local Codex row on this machine. Last
 *      resort that still rests on observed pricing, never on a guess.
 *
 * When none of the three has evidence, the result is `unavailable` — an
 * explicit "cannot price this yet", never a fabricated zero.
 *
 * Everything here is an *estimate of model consumption value*. It is not a
 * subscription bill and is labelled as such all the way to the UI.
 */

const MIN_DAY_SAMPLE_TOKENS = 1_000_000; // below this a day's own rate is noise
// A day's own rate is only trusted when the local sample covers a meaningful
// slice of that day's supplement; otherwise one small session would set the
// price of a billion tokens.
const MIN_DAY_SAMPLE_RATIO = 0.01;

const METHOD = {
  SAME_DAY: 'same_day_local_blend',
  WINDOW: 'window_local_blend',
  HISTORY: 'history_local_blend',
  UNAVAILABLE: 'unavailable',
  MIXED: 'mixed'
};

function toNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function round6(value) {
  return Math.round(value * 1e6) / 1e6;
}

function rateFrom(entry) {
  const tokens = toNumber(entry?.tokens);
  const cost = toNumber(entry?.cost);
  if (tokens <= 0 || cost <= 0) return null;
  return cost / tokens; // USD per token
}

/**
 * Fold priced local Codex rows into a per-day { tokens, cost } index.
 *
 * `rows` are the raw queue rows; `rowDayKey` and `priceRow` are injected by the
 * caller so this module stays free of pricing/time-zone dependencies.
 */
function buildCodexDailyCostIndex(rows, { rowDayKey, priceRow, source = 'codex' } = {}) {
  const out = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || String(row.source || '').toLowerCase() !== source) continue;
    const tokens = toNumber(row.total_tokens);
    if (tokens <= 0) continue;
    const day = typeof rowDayKey === 'function' ? rowDayKey(row) : null;
    if (!day) continue;
    const entry = out.get(day) || { tokens: 0, cost: 0 };
    entry.tokens += tokens;
    entry.cost += toNumber(typeof priceRow === 'function' ? priceRow(row) : row.total_cost_usd);
    out.set(day, entry);
  }
  return out;
}

function sumIndex(index, from, to) {
  let tokens = 0;
  let cost = 0;
  for (const [day, entry] of index) {
    if (from && day < from) continue;
    if (to && day > to) continue;
    tokens += toNumber(entry?.tokens);
    cost += toNumber(entry?.cost);
  }
  return { tokens, cost };
}

/**
 * Estimate the USD value of the per-day supplement.
 *
 * @param {Map<string, bigint|number>} days  day -> supplement tokens
 * @param {Map<string, {tokens:number, cost:number}>} codexDaily  local Codex index
 * @param {{from?:string, to?:string}} [window]  official ledger window
 */
function estimateSupplementCost({ days, codexDaily, window: officialWindow, settlement } = {}) {
  const scopeDays = days instanceof Map ? days : new Map();
  // Optional explicit settlement model: `settlement` = { rules, priceFor,
  // sampleIndex }. Days with a rule are priced from that model's own component
  // prices; days without one stay on the automatic blended rate below.
  const resolveSettlement = settlement && typeof settlement === 'object'
    ? require('./settlement-cost').resolveSettlementDay
    : null;
  if (scopeDays.size === 0) {
    return {
      available: false,
      status: 'empty',
      total_usd: 0,
      by_day: new Map(),
      method: METHOD.UNAVAILABLE,
      rate_per_million_usd: null,
      sample_tokens: 0,
      confidence: 'none',
      reason: 'no_supplement_days'
    };
  }
  const index = codexDaily instanceof Map ? codexDaily : new Map();
  const windowAgg = sumIndex(index, officialWindow?.from || null, officialWindow?.to || null);
  const windowRate = rateFrom(windowAgg);
  const historyAgg = sumIndex(index, null, null);
  const historyRate = rateFrom(historyAgg);

  const baseRate = windowRate || historyRate;
  const baseMethod = windowRate ? METHOD.WINDOW : (historyRate ? METHOD.HISTORY : METHOD.UNAVAILABLE);
  const settlementRules = settlement && Array.isArray(settlement.rules) ? settlement.rules : [];
  const priceFor = settlement && typeof settlement.priceFor === 'function' ? settlement.priceFor : null;
  const sampleIndex = settlement && settlement.sampleIndex instanceof Map ? settlement.sampleIndex : null;
  const workspaceRatios = settlement && settlement.workspaceRatios ? settlement.workspaceRatios : null;
  const workspaceTierIndex = settlement && settlement.workspaceTierIndex instanceof Map
    ? settlement.workspaceTierIndex
    : null;
  if (!baseRate && !(resolveSettlement && settlementRules.length)) {
    return {
      available: false,
      status: 'unavailable',
      total_usd: null,
      by_day: new Map(),
      method: METHOD.UNAVAILABLE,
      rate_per_million_usd: null,
      sample_tokens: 0,
      confidence: 'none',
      reason: 'no_local_codex_cost_evidence'
    };
  }

  const byDay = new Map();
  let total = 0;
  let totalTokens = 0;
  let sameDayDays = 0;
  let windowDays = 0;
  let historyDays = 0;
  let ruleDays = 0;
  const unpricedDays = [];
  const ruleMeta = [];
  for (const [day, amount] of scopeDays) {
    const tokens = toNumber(amount);
    if (!(tokens > 0)) continue;
    let settled = null;
    if (resolveSettlement) {
      settled = resolveSettlement({ day, tokens, rules: settlementRules, priceFor, sampleIndex, workspaceRatios, workspaceTierIndex });
    }
    if (settled && settled.mode === 'rule' && settled.unavailable) {
      // An explicit rule exists but cannot be priced honestly today. Report the
      // gap instead of silently falling back to a blended rate the user did not
      // choose.
      unpricedDays.push({ day, reason: settled.unavailable, model: settled.meta?.model || null });
      byDay.set(day, {
        usd: null,
        rate_per_million_usd: null,
        method: METHOD.UNAVAILABLE,
        confidence: 'none',
        reason: settled.unavailable,
        settlement: settled.meta || null,
      });
      totalTokens += tokens;
      continue;
    }
    if (settled && settled.mode === 'rule') {
      total += settled.usd;
      totalTokens += tokens;
      ruleDays += 1;
      ruleMeta.push({ day, ...settled.meta });
      byDay.set(day, {
        usd: round6(settled.usd),
        rate_per_million_usd: settled.meta.rate_per_million_usd,
        method: 'settlement_model',
        confidence: 'settlement_rule',
        settlement: settled.meta,
      });
      continue;
    }
    if (!baseRate) {
      unpricedDays.push({ day, reason: 'no_local_codex_cost_evidence', model: null });
      byDay.set(day, {
        usd: null,
        rate_per_million_usd: null,
        method: METHOD.UNAVAILABLE,
        confidence: 'none',
        reason: 'no_local_codex_cost_evidence',
        settlement: null,
      });
      totalTokens += tokens;
      continue;
    }
    const dayEntry = index.get(day);
    const dayRate = rateFrom(dayEntry);
    let rate = baseRate;
    let method = baseMethod;
    const minSample = Math.max(MIN_DAY_SAMPLE_TOKENS, tokens * MIN_DAY_SAMPLE_RATIO);
    if (dayRate && toNumber(dayEntry.tokens) >= minSample) {
      rate = dayRate;
      method = METHOD.SAME_DAY;
    }
    const usd = tokens * rate;
    total += usd;
    totalTokens += tokens;
    if (method === METHOD.SAME_DAY) sameDayDays += 1;
    else if (method === METHOD.WINDOW) windowDays += 1;
    else historyDays += 1;
    byDay.set(day, {
      usd,
      rate_per_million_usd: round6(rate * 1e6),
      method,
      confidence: method === METHOD.SAME_DAY ? 'day_sample' : (method === METHOD.WINDOW ? 'window_sample' : 'history_sample')
    });
  }

  const methodsUsed = new Set();
  for (const entry of byDay.values()) {
    if (entry && entry.usd !== null && entry.usd !== undefined) methodsUsed.add(entry.method);
  }
  const methodList = Array.from(methodsUsed);
  const planMethod = methodList.length === 1 ? methodList[0] : (methodList.length > 1 ? METHOD.MIXED : METHOD.UNAVAILABLE);
  // Settlement detail the panel needs: per-day model/ratio/price evidence plus
  // the resolved rule list, without ever inventing model usage rows.
  const settlementSummary = ruleMeta.length || unpricedDays.length
    ? {
        active: true,
        rule_days: ruleMeta.length,
        unpriced_days: unpricedDays,
        days: ruleMeta.map((entry) => ({
          day: entry.day,
          model: entry.model,
          from: entry.from,
          cache_rate: entry.cache_rate,
          output_share: entry.output_share,
          ratios_source: entry.ratios_source,
          sample_day: entry.sample_day,
          service_tier: entry.service_tier,
          multiplier: entry.multiplier,
          tier_source: entry.tier_source || null,
          tier_ratio: entry.sample_tier_ratio ?? entry.workspace_tier_ratio ?? null,
          price: entry.price,
          price_source: entry.price_source,
          rate_per_million_usd: entry.rate_per_million_usd,
        })),
      }
    : null;

  return {
    available: true,
    status: 'estimated',
    total_usd: round6(total),
    by_day: byDay,
    method: planMethod,
    // What the money column actually used across the requested range: total
    // value / total tokens, which is the only rate that reconciles with the
    // displayed USD figure when the days disagree.
    effective_rate_per_million_usd: totalTokens > 0 ? round6((total / totalTokens) * 1e6) : null,
    base_method: baseMethod,
    rate_per_million_usd: baseRate ? round6(baseRate * 1e6) : null,
    settlement: settlementSummary,
    partial: unpricedDays.length > 0,
    sample_tokens: Math.round(baseMethod === METHOD.WINDOW ? windowAgg.tokens : historyAgg.tokens),
    same_day_days: sameDayDays,
    window: officialWindow || null,
    confidence: unpricedDays.length > 0
      ? 'partial'
      : (planMethod === 'settlement_model'
        ? 'settlement_rule'
        : (sameDayDays > 0 ? 'day_sample' : (baseMethod === METHOD.WINDOW ? 'window_sample' : 'history_sample'))),
    // The other observable rates, kept for the detail panel so the user can see
    // how wide the honest uncertainty band is.
    window_rate_per_million_usd: windowRate ? round6(windowRate * 1e6) : null,
    history_rate_per_million_usd: historyRate ? round6(historyRate * 1e6) : null,
    notes: [
      'estimated_model_consumption_value',
      'not_a_subscription_bill',
      'model_mix_inferred_from_local_codex'
    ]
  };
}

/** Sum the estimate over a subset of days (range already applied upstream). */
function supplementCostInRange(plan, from, to) {
  if (!plan || !plan.available || !(plan.by_day instanceof Map)) return 0;
  let total = 0;
  for (const [day, entry] of plan.by_day) {
    if (from && day < from) continue;
    if (to && day > to) continue;
    total += toNumber(entry?.usd);
  }
  return round6(total);
}

/**
 * Range-scoped summary of a plan.
 *
 * The plan itself covers every supplement day; a page asks about one range, and
 * reporting the plan-wide method or rate for a one-day query would misdescribe
 * the number the page shows (and would let a "mixed" label leak onto a day that
 * used a single, well-sampled rate).
 */
function summarizeSupplementCost(plan, from, to) {
  if (!plan || !plan.available || !(plan.by_day instanceof Map)) return null;
  let usd = 0;
  let tokens = 0;
  const methods = new Set();
  let days = 0;
  const unpriced = [];
  const settlements = [];
  for (const [day, entry] of plan.by_day) {
    if (from && day < from) continue;
    if (to && day > to) continue;
    if (entry && (entry.usd === null || entry.usd === undefined)) {
      unpriced.push({ day, reason: entry.reason || 'unpriced' });
      continue;
    }
    const amount = Number(entry?.usd) || 0;
    if (amount <= 0) continue;
    if (entry && entry.settlement) settlements.push(entry.settlement);
    days += 1;
    usd += amount;
    const dayRate = Number(entry?.rate_per_million_usd) / 1e6;
    if (dayRate > 0) tokens += amount / dayRate;
    methods.add(entry?.method || plan.method);
  }
  if (days === 0) return null;
  const unique = Array.from(methods);
  const method = unique.length === 1 ? unique[0] : 'mixed';
  let settlement = null;
  if (settlements.length) {
    const models = Array.from(new Set(settlements.map((s) => s.model).filter(Boolean)));
    const first = settlements[0];
    settlement = models.length === 1
      ? {
          model: first.model,
          cache_rate: first.cache_rate,
          output_share: first.output_share,
          ratios_source: first.ratios_source,
          sample_day: first.sample_day || null,
          service_tier: first.service_tier,
          multiplier: first.multiplier,
          tier_source: first.tier_source || null,
          tier_ratio: first.sample_tier_ratio ?? first.workspace_tier_ratio ?? null,
          price: first.price,
          price_source: first.price_source,
          rate_per_million_usd: first.rate_per_million_usd,
          days: settlements.length,
        }
      : { model: null, models, mixed: true, days: settlements.length };
  }
  return {
    cost_usd: round6(usd),
    days,
    method,
    settlement,
    unpriced_days: unpriced,
    // Effective range rate: value per token actually implied by the days shown.
    rate_per_million_usd: tokens > 0 ? round6((usd / tokens) * 1e6) : (plan.rate_per_million_usd ?? null),
    window_rate_per_million_usd: plan.window_rate_per_million_usd ?? null,
    history_rate_per_million_usd: plan.history_rate_per_million_usd ?? null
  };
}

function supplementCostByDay(plan) {
  const out = new Map();
  if (!plan || !plan.available || !(plan.by_day instanceof Map)) return out;
  for (const [day, entry] of plan.by_day) out.set(day, toNumber(entry?.usd));
  return out;
}

module.exports = {
  METHOD,
  MIN_DAY_SAMPLE_TOKENS,
  buildCodexDailyCostIndex,
  estimateSupplementCost,
  supplementCostInRange,
  supplementCostByDay,
  summarizeSupplementCost,
  round6
};
