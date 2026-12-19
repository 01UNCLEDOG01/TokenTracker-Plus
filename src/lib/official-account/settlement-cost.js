'use strict';

/**
 * TT-OAI-V4 W12: explicit settlement-model pricing for the official supplement.
 *
 * When the user names a model, we know the unit prices but not the mix, so the
 * mix has to come from somewhere honest:
 *
 *   cache_rate   = cached input tokens / all input tokens
 *   output_share = output tokens / all tokens
 *
 * Order of evidence per day:
 *   1. the rule's own explicit ratios (user override);
 *   2. this workspace + this exact model, nearest local day within
 *      SAMPLE_WINDOW_DAYS that clears MIN_SAMPLE_TOKENS;
 *   3. nothing — the day is reported as "cannot price yet". A fixed default
 *      cache rate would invent usage composition the account never had.
 *
 * The service tier multiplies the component price the same way the local price
 * engine does. 'auto' copies whatever the local sample actually paid when the
 * observed local rate is clearly above the standard component rate.
 */

const METHOD = 'settlement_model';
const SAMPLE_WINDOW_DAYS = 30;
const MIN_SAMPLE_TOKENS = 1_000_000;
const PRIORITY_RATIO = 1.5;

function toNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function round6(value) {
  return Math.round(value * 1e6) / 1e6;
}

function dayDiff(a, b) {
  const ms = Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`);
  return Math.abs(Math.round(ms / 86400000));
}

/**
 * Per-day, per-model local Codex facts: enough to derive ratios and to tell
 * which tier the local rows were billed at.
 */
function buildLocalModelIndex(rows, { rowDayKey, rowModel, source = 'codex' } = {}) {
  const out = new Map(); // day -> Map(model -> facts)
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || String(row.source || '').toLowerCase() !== source) continue;
    const model = typeof rowModel === 'function' ? rowModel(row) : row?.model;
    if (!model) continue;
    const day = typeof rowDayKey === 'function' ? rowDayKey(row) : null;
    if (!day) continue;
    const perDay = out.get(day) || new Map();
    const facts = perDay.get(model) || { tokens: 0, input: 0, cached: 0, output: 0, cost: 0 };
    const input = toNumber(row.input_tokens);
    const cached = toNumber(row.cached_input_tokens);
    const output = toNumber(row.output_tokens);
    facts.input += input;
    facts.cached += cached;
    facts.output += output;
    facts.tokens += toNumber(row.total_tokens) || input + cached + output;
    facts.cost += toNumber(row.total_cost_usd);
    perDay.set(model, facts);
    out.set(day, perDay);
  }
  return out;
}

/** Nearest day (within the window) that has a usable sample for `model`. */
function findSample(index, model, day) {
  if (!(index instanceof Map) || !model) return null;
  let best = null;
  for (const [sampleDay, perDay] of index) {
    const facts = perDay instanceof Map ? perDay.get(model) : null;
    if (!facts) continue;
    if (day && dayDiff(day, sampleDay) > SAMPLE_WINDOW_DAYS) continue;
    if (toNumber(facts.tokens) < MIN_SAMPLE_TOKENS) continue;
    const distance = day ? dayDiff(day, sampleDay) : 0;
    if (!best || distance < best.distance) best = { day: sampleDay, facts, distance };
  }
  return best;
}

/** Nearest day entry (within SAMPLE_WINDOW_DAYS) from a day -> value map. */
function nearestDayEntry(index, day) {
  let best = null;
  for (const [entryDay, value] of index) {
    if (!value) continue;
    const distance = day ? dayDiff(day, entryDay) : 0;
    if (day && distance > SAMPLE_WINDOW_DAYS) continue;
    if (!best || distance < best.distance) best = { day: entryDay, ...value, distance };
  }
  return best;
}

function ratiosFromFacts(facts) {
  const inputTotal = toNumber(facts.input) + toNumber(facts.cached);
  const tokens = toNumber(facts.tokens);
  if (inputTotal <= 0 || tokens <= 0) return null;
  const cacheRate = toNumber(facts.cached) / inputTotal;
  const outputShare = toNumber(facts.output) / tokens;
  if (!(cacheRate >= 0 && cacheRate <= 1) || !(outputShare >= 0 && outputShare <= 1)) return null;
  return { cache_rate: cacheRate, output_share: outputShare };
}

/** Standard component price for one token count, in USD. */
function componentCost({ tokens, cacheRate, outputShare, price }) {
  const input = toNumber(tokens) * (1 - toNumber(outputShare));
  const output = toNumber(tokens) * toNumber(outputShare);
  const cached = input * toNumber(cacheRate);
  const fresh = input - cached;
  const perM = (unit) => toNumber(price?.[unit]) / 1e6;
  const usd = fresh * perM('input') + cached * perM('cache_read') + output * perM('output');
  return Number.isFinite(usd) ? usd : null;
}

function priceUsable(price) {
  if (!price) return false;
  const values = [price.input, price.output, price.cache_read].map(toNumber);
  return values.some((v) => v > 0);
}

/**
 * Resolve how one official day is priced under explicit rules.
 *
 * @returns {{mode:'auto'}|{mode:'rule', usd, meta}|{mode:'rule', unavailable:string, meta}}
 */
function resolveSettlementDay({ day, tokens, rules = [], priceFor, sampleIndex, workspaceRatios, workspaceTierIndex } = {}) {
  const { resolveRule } = require('./settlement-rules');
  const rule = resolveRule(rules, day);
  if (!rule) return { mode: 'auto' };
  const price = typeof priceFor === 'function' ? priceFor(rule.model) : null;
  const meta = {
    model: rule.model,
    from: rule.from,
    service_tier: rule.service_tier || 'auto',
    price_source: price?.source || null,
    cache_rate: null,
    output_share: null,
    ratios_source: null,
    sample_day: null,
  };
  if (!priceUsable(price)) {
    return { mode: 'rule', unavailable: 'no_price_evidence', meta };
  }
  let cacheRate = rule.cache_rate;
  let outputShare = rule.output_share;
  if (cacheRate !== null && outputShare !== null) meta.ratios_source = 'manual';
  if (cacheRate === null || outputShare === null) {
    const sample = findSample(sampleIndex, rule.model, day);
    if (sample) {
      const derived = ratiosFromFacts(sample.facts);
      if (derived) {
        if (cacheRate === null) {
          cacheRate = derived.cache_rate;
          meta.ratios_source = meta.ratios_source === 'manual' ? 'manual+sample' : 'local_same_model_sample';
          meta.sample_day = sample.day;
        }
        if (outputShare === null) {
          outputShare = derived.output_share;
          if (!meta.ratios_source) {
            meta.ratios_source = 'local_same_model_sample';
            meta.sample_day = sample.day;
          }
        }
      }
    }
  }
  if ((cacheRate === null || outputShare === null)
    && workspaceRatios
    && Number.isFinite(Number(workspaceRatios.cache_rate))
    && Number.isFinite(Number(workspaceRatios.output_share))) {
    // No same-model sample exists (for example the account reports a model
    // name the local client never logged). Fall back to this workspace's own
    // observed Codex mix and label it as such: it is real evidence from this
    // account, but it is not the named model's own composition.
    if (cacheRate === null) cacheRate = Number(workspaceRatios.cache_rate);
    if (outputShare === null) outputShare = Number(workspaceRatios.output_share);
    meta.ratios_source = meta.ratios_source ? `${meta.ratios_source}+workspace_blend` : 'workspace_blend';
  }
  if (cacheRate === null || outputShare === null) {
    return { mode: 'rule', unavailable: 'ratios_unavailable', meta };
  }
  let multiplier = 1;
  meta.tier_source = 'standard_default';
  if (meta.service_tier === 'priority') {
    multiplier = Math.max(1, toNumber(price.priority_multiplier) || 2);
    meta.tier_source = 'service_tier_rule';
  } else if (meta.service_tier === 'standard') {
    meta.tier_source = 'service_tier_rule';
  } else if (meta.service_tier === 'auto') {
    const sample = findSample(sampleIndex, rule.model, day);
    const dayTier = !sample && workspaceTierIndex instanceof Map
      ? nearestDayEntry(workspaceTierIndex, day)
      : null;
    if (dayTier && toNumber(dayTier.ratio) >= PRIORITY_RATIO) {
      // No same-model sample to learn the tier from, but this workspace's own
      // Codex rows on that day are billed above standard. Copy that, and record it.
      multiplier = Math.max(1, toNumber(price.priority_multiplier) || 2);
      meta.tier_source = 'workspace_observed';
      meta.workspace_tier_ratio = round6(dayTier.ratio);
      meta.workspace_tier_day = dayTier.day;
    }
    if (sample && toNumber(sample.facts.tokens) > 0) {
      const observed = toNumber(sample.facts.cost) / toNumber(sample.facts.tokens);
      // componentCost with tokens = 1 is already USD per single token.
      const standard = componentCost({ tokens: 1, cacheRate, outputShare, price });
      if (standard > 0 && observed / standard >= PRIORITY_RATIO) {
        multiplier = Math.max(1, toNumber(price.priority_multiplier) || 2);
      }
      meta.observed_rate_per_million_usd = round6(observed * 1e6);
      meta.standard_rate_per_million_usd = round6(standard * 1e6);
      meta.tier_source = 'same_model_observed';
      meta.sample_tier_ratio = round6(observed / standard);
    }
  }
  const usd = componentCost({ tokens, cacheRate, outputShare, price });
  if (usd === null) {
    return { mode: 'rule', unavailable: 'no_price_evidence', meta };
  }
  const value = usd * multiplier;
  return {
    mode: 'rule',
    usd: value,
    meta: {
      ...meta,
      cache_rate: round6(cacheRate),
      output_share: round6(outputShare),
      multiplier,
      price: {
        input: toNumber(price.input),
        output: toNumber(price.output),
        cache_read: toNumber(price.cache_read),
      },
      rate_per_million_usd: toNumber(tokens) > 0 ? round6((value / toNumber(tokens)) * 1e6) : null,
    },
  };
}

module.exports = {
  METHOD,
  SAMPLE_WINDOW_DAYS,
  MIN_SAMPLE_TOKENS,
  buildLocalModelIndex,
  findSample,
  ratiosFromFacts,
  nearestDayEntry,
  componentCost,
  resolveSettlementDay,
  round6,
};
