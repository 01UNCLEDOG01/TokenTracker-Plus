"use strict";

// TT-PRECISION-V1 P01 — the single, backwards-compatible usage-precision
// contract. Everything that reads or writes `usage_precision` must go through
// this module so the enum, the null/legacy reading rule and the aggregation
// rules stay in one place.
//
// Contract (frozen, see docs/precision/TT-PRECISION-V1-CONTRACT.md):
//   1. `null` / missing / unrecognised values read as `unknown`. They are
//      never promoted to `exact` and never assumed to be `reported`.
//   2. Missing data is not zero data. Aggregations must return the per-class
//      token split (`exact_tokens` / `reported_tokens` / `estimated_tokens` /
//      `unknown_tokens`) instead of collapsing everything into one label.
//   3. A total that contains estimated or unknown parts is a partial coverage
//      figure, not a strict lower bound and not a complete total.
//   4. `unavailable` rows carry no usable measurement; they contribute nothing
//      to a merge and must never display as `0` usage.
//   5. Cost precision is independent from token precision.

const PRECISION = Object.freeze({
  EXACT: "exact",
  REPORTED: "reported",
  ESTIMATED: "estimated",
  REPORTED_INCOMPLETE: "reported_incomplete",
  MIXED: "mixed",
  UNAVAILABLE: "unavailable",
  UNKNOWN: "unknown",
});

const PRECISION_VALUES = Object.freeze(Object.values(PRECISION));
const KNOWN_PRECISION_VALUES = Object.freeze(
  PRECISION_VALUES.filter((value) => value !== PRECISION.UNKNOWN),
);
const _known = new Set(KNOWN_PRECISION_VALUES);

// Component-level precision keys. A row may carry a finer split through the
// optional `usage_precision_by_component` field; anything absent falls back to
// the row-level precision.
const PRECISION_COMPONENTS = Object.freeze([
  "input",
  "output",
  "cache_read",
  "cache_write",
  "reasoning",
  "cost",
]);

// Token buckets used by every aggregation below. Keys are additive: the sum of
// the four classes equals the aggregated token total that the UI shows.
const PRECISION_BUCKET_KEYS = Object.freeze([
  "exact_tokens",
  "reported_tokens",
  "estimated_tokens",
  "unknown_tokens",
]);

function isKnownPrecision(value) {
  return typeof value === "string" && _known.has(value);
}

/**
 * Read-side normalisation. Legacy rows store `null`; 36 of 40 adapters never
 * tagged anything. Both read as `unknown` — never as `exact` / `reported`.
 */
function normalizeUsagePrecision(value) {
  if (typeof value !== "string") return PRECISION.UNKNOWN;
  const trimmed = value.trim().toLowerCase();
  if (_known.has(trimmed)) return trimmed;
  return PRECISION.UNKNOWN;
}

/**
 * Merge two precisions for the same logical bucket/row.
 *
 * - both empty            -> null   (legacy row left untouched)
 * - one empty             -> the other one (an explicit tag survives legacy
 *                            untagged siblings; nothing is inferred from null)
 * - `unavailable`         -> the other side (a row without measurement does not
 *                            dilute a measured sibling)
 * - identical             -> itself
 * - unknown + estimated   -> mixed  (part is estimated, part is unknown)
 * - unknown + exact/reported -> unknown (cannot claim precision for the whole)
 * - anything else different -> mixed
 */
function mergeUsagePrecision(current, next) {
  const hasCurrent = current !== null && current !== undefined && current !== "";
  const hasNext = next !== null && next !== undefined && next !== "";
  if (!hasCurrent && !hasNext) return null;
  if (!hasCurrent) return normalizeUsagePrecision(next);
  if (!hasNext) return normalizeUsagePrecision(current);

  const a = normalizeUsagePrecision(current);
  const b = normalizeUsagePrecision(next);
  if (a === b) return a;
  if (a === PRECISION.UNAVAILABLE) return b;
  if (b === PRECISION.UNAVAILABLE) return a;
  if (a === PRECISION.UNKNOWN && b === PRECISION.ESTIMATED) return PRECISION.MIXED;
  if (b === PRECISION.UNKNOWN && a === PRECISION.ESTIMATED) return PRECISION.MIXED;
  if (a === PRECISION.UNKNOWN || b === PRECISION.UNKNOWN) return PRECISION.UNKNOWN;
  return PRECISION.MIXED;
}

function emptyPrecisionBuckets() {
  return {
    exact_tokens: 0,
    reported_tokens: 0,
    estimated_tokens: 0,
    unknown_tokens: 0,
  };
}

function precisionBucketKey(precision) {
  switch (normalizeUsagePrecision(precision)) {
    case PRECISION.EXACT:
      return "exact_tokens";
    case PRECISION.REPORTED:
    case PRECISION.REPORTED_INCOMPLETE: // client-reported, with known missing parts
      return "reported_tokens";
    case PRECISION.ESTIMATED:
    case PRECISION.MIXED:
      // `mixed` rows carry both reported and estimated tokens but the row no
      // longer tells us how much of each. Booking them as estimated keeps the
      // aggregate honest: they can never be presented as a strict lower bound.
      return "estimated_tokens";
    default:
      return "unknown_tokens";
  }
}

function addPrecisionTokens(buckets, precision, tokens) {
  const target = buckets && typeof buckets === "object" ? buckets : null;
  if (!target) return null;
  const amount = Number(tokens);
  if (!Number.isFinite(amount) || amount === 0) return target;
  const key = precisionBucketKey(precision);
  target[key] = (target[key] || 0) + amount;
  return target;
}

/**
 * Label for an aggregated bucket set. Derived from the per-class split, never
 * guessed from a single sample.
 */
function deriveAggregatePrecision(buckets) {
  const source = buckets && typeof buckets === "object" ? buckets : {};
  const exact = Number(source.exact_tokens) || 0;
  const reported = Number(source.reported_tokens) || 0;
  const estimated = Number(source.estimated_tokens) || 0;
  const unknown = Number(source.unknown_tokens) || 0;
  const measured = exact + reported + estimated + unknown;

  if (measured === 0) return PRECISION.UNAVAILABLE;
  if (estimated > 0 && (exact > 0 || reported > 0)) return PRECISION.MIXED;
  if (estimated > 0) return PRECISION.ESTIMATED;
  if (unknown > 0 && (exact > 0 || reported > 0)) return PRECISION.MIXED;
  if (unknown > 0) return PRECISION.UNKNOWN;
  if (exact > 0 && reported > 0) return PRECISION.MIXED;
  if (exact > 0) return PRECISION.EXACT;
  return PRECISION.REPORTED;
}

/**
 * Coverage view of an aggregation: the label plus the flags the UI needs to
 * avoid claiming false precision.
 */
function describeAggregatePrecision(buckets) {
  const source = buckets && typeof buckets === "object" ? buckets : {};
  const exact = Number(source.exact_tokens) || 0;
  const reported = Number(source.reported_tokens) || 0;
  const estimated = Number(source.estimated_tokens) || 0;
  const unknown = Number(source.unknown_tokens) || 0;
  const measured = exact + reported + estimated + unknown;
  return {
    precision: deriveAggregatePrecision(source),
    exact_tokens: exact,
    reported_tokens: reported,
    estimated_tokens: estimated,
    unknown_tokens: unknown,
    measured_tokens: measured,
    contains_estimated: estimated > 0,
    contains_unknown: unknown > 0,
    // A total is only complete when every measured token has a trustworthy
    // source. `unknown` (missing data) and `estimated` (no ground truth) both
    // disqualify the strict reading.
    is_complete: measured > 0 && unknown === 0 && estimated === 0,
    is_partial: measured > 0 && (unknown > 0 || estimated > 0),
  };
}

function normalizeComponentPrecision(map, fallback) {
  const base = normalizeUsagePrecision(fallback);
  const source = map && typeof map === "object" ? map : null;
  const out = {};
  for (const component of PRECISION_COMPONENTS) {
    const raw = source ? source[component] : null;
    out[component] =
      raw === null || raw === undefined || raw === "" ? base : normalizeUsagePrecision(raw);
  }
  return out;
}

function mergeComponentPrecision(current, next) {
  const a = current && typeof current === "object" ? current : null;
  const b = next && typeof next === "object" ? next : null;
  if (!a && !b) return null;
  if (!a) return { ...b };
  if (!b) return { ...a };
  const out = {};
  for (const component of PRECISION_COMPONENTS) {
    const merged = mergeUsagePrecision(a[component], b[component]);
    if (merged) out[component] = merged;
  }
  return Object.keys(out).length > 0 ? out : null;
}

/**
 * Cost precision is its own axis. Rules:
 * - provider cumulative cost    -> reported
 * - catalogue/list price        -> estimated (never "exact": the invoice may differ)
 * - unpriced tokens, no cost    -> unavailable (never a $0 "free" reading)
 * - some priced + some unpriced -> reported_incomplete
 */
function deriveCostPrecision({
  costSource = null,
  costIsPartial = false,
  unpricedTokens = 0,
  pricedTokens = 0,
  totalUsd = 0,
} = {}) {
  const unpriced = Number(unpricedTokens) || 0;
  const priced = Number(pricedTokens) || 0;
  const usd = Number(totalUsd) || 0;
  if (costSource === "provider_reported") {
    return costIsPartial ? PRECISION.REPORTED_INCOMPLETE : PRECISION.REPORTED;
  }
  if (unpriced > 0 && priced === 0 && usd === 0) return PRECISION.UNAVAILABLE;
  if (costIsPartial || (unpriced > 0 && priced > 0)) return PRECISION.REPORTED_INCOMPLETE;
  if (unpriced > 0 && usd === 0) return PRECISION.UNAVAILABLE;
  if (priced === 0 && usd === 0 && unpriced === 0) return PRECISION.UNAVAILABLE;
  return PRECISION.ESTIMATED;
}

module.exports = {
  PRECISION,
  PRECISION_VALUES,
  KNOWN_PRECISION_VALUES,
  PRECISION_COMPONENTS,
  PRECISION_BUCKET_KEYS,
  isKnownPrecision,
  normalizeUsagePrecision,
  mergeUsagePrecision,
  emptyPrecisionBuckets,
  precisionBucketKey,
  addPrecisionTokens,
  deriveAggregatePrecision,
  describeAggregatePrecision,
  normalizeComponentPrecision,
  mergeComponentPrecision,
  deriveCostPrecision,
};