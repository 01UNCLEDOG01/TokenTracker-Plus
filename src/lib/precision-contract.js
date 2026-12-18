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
//   3. A total that contains estimated, unknown or flagged-incomplete parts is a
//      partial coverage figure — not a strict lower bound and not a complete
//      total.
//   4. `unavailable` rows carry no usable measurement; they contribute nothing
//      to a merge and must never display as `0` usage.
//   5. Cost precision is independent from token precision.
//
// P06 additions (review-mandated, still inside this single contract):
//   A. `mergeUsagePrecisionWithTokens` separates an *empty aggregation
//      initialiser* (no tokens, legitimately absent) from *already-counted
//      usage whose precision is unknown*. The second kind cannot be overwritten
//      by a precise sibling: unknown(500 tokens) + exact(500) = unknown.
//   B. `incomplete_tokens` is tracked as a subset of `reported_tokens`, so a
//      client-reported-but-incomplete amount never reads as complete coverage.
//      `resolveRowUsagePrecision` lets `usage_is_incomplete` outrank an
//      optimistic row tag.
//   C. `deriveCostView` classifies pricing status (free / priced / unpriced /
//      partially unpriced) instead of inferring "priced" from `cost > 0`.
//   D. Component precision never inherits the row-level cost provenance from a
//      token tag.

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
// the row-level precision — except `cost`, which never inherits a token tag.
const PRECISION_COMPONENTS = Object.freeze([
  "input",
  "output",
  "cache_read",
  "cache_write",
  "reasoning",
  "cost",
]);

// Token components that can inherit the row-level token provenance.
const TOKEN_PRECISION_COMPONENTS = Object.freeze([
  "input",
  "output",
  "cache_read",
  "cache_write",
  "reasoning",
]);

// Token buckets used by every aggregation below. Keys are additive: the sum of
// the four classes equals the aggregated token total that the UI shows.
// `incomplete_tokens` is deliberately NOT part of that sum — it is a subset of
// `reported_tokens` that carries the "client reported, known gaps" flag.
const PRECISION_BUCKET_KEYS = Object.freeze([
  "exact_tokens",
  "reported_tokens",
  "estimated_tokens",
  "unknown_tokens",
]);

function isKnownPrecision(value) {
  return typeof value === "string" && _known.has(value);
}

function hasPrecisionValue(value) {
  return value !== null && value !== undefined && value !== "";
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
 * Priority between a row's own precision tag and the collector's
 * `usage_is_incomplete` flag (antigravity writes it today).
 *
 * The flag is the collector saying "I know part of this usage is missing". An
 * optimistic tag on the same row must not outrank that admission, so
 * exact/reported become `reported_incomplete`. A row whose provenance is
 * already `unknown` stays unknown — the flag adds coverage information below,
 * not a precision claim.
 */
function resolveRowUsagePrecision(row) {
  const normalized = normalizeUsagePrecision(row?.usage_precision);
  if (row?.usage_is_incomplete === true) {
    if (normalized === PRECISION.EXACT || normalized === PRECISION.REPORTED) {
      return PRECISION.REPORTED_INCOMPLETE;
    }
  }
  return normalized;
}

// Pairwise rule set once both sides describe real usage.
function mergeResolvedUsagePrecision(a, b) {
  if (a === b) return a;
  if (a === PRECISION.UNAVAILABLE) return b;
  if (b === PRECISION.UNAVAILABLE) return a;
  if (a === PRECISION.UNKNOWN && b === PRECISION.ESTIMATED) return PRECISION.MIXED;
  if (b === PRECISION.UNKNOWN && a === PRECISION.ESTIMATED) return PRECISION.MIXED;
  if (a === PRECISION.UNKNOWN || b === PRECISION.UNKNOWN) return PRECISION.UNKNOWN;
  return PRECISION.MIXED;
}

/**
 * Merge two precisions for the same logical bucket/row, when the caller only
 * knows the labels (not how much usage each side represents).
 *
 * - both empty            -> null   (legacy row left untouched)
 * - one empty             -> the other one
 * - `unavailable`         -> the other side
 * - identical             -> itself
 * - unknown + estimated   -> mixed
 * - unknown + exact/reported -> unknown (cannot claim precision for the whole)
 * - anything else different -> mixed
 *
 * Callers that *do* know the token weight of each side must use
 * `mergeUsagePrecisionWithTokens`: an empty label over non-zero usage is not an
 * initialiser, it is counted-but-unverified usage.
 */
function mergeUsagePrecision(current, next) {
  const a = hasPrecisionValue(current) ? normalizeUsagePrecision(current) : null;
  const b = hasPrecisionValue(next) ? normalizeUsagePrecision(next) : null;
  if (!a && !b) return null;
  if (!a) return b;
  if (!b) return a;
  return mergeResolvedUsagePrecision(a, b);
}

function resolveMergeSide(precision, tokens) {
  if (hasPrecisionValue(precision)) return normalizeUsagePrecision(precision);
  const amount = Number(tokens);
  // A side with tokens but no tag was already counted and simply has no
  // provenance: unknown, not absent. This is the P06-A fix.
  return Number.isFinite(amount) && amount > 0 ? PRECISION.UNKNOWN : null;
}

/**
 * Token-aware merge (P06-A).
 *
 * `currentTokens` / `nextTokens` are the token magnitudes each side already
 * contributes. A side with `tokens > 0` and no precision tag is counted usage
 * with unknown provenance and can never be overwritten by a precise sibling:
 *
 *   mergeUsagePrecisionWithTokens(null, "exact", { currentTokens: 500, nextTokens: 500 })
 *     -> "unknown"
 *   mergeUsagePrecisionWithTokens(null, "exact", { currentTokens: 0, nextTokens: 500 })
 *     -> "exact"     (empty initialiser, nothing to hide)
 */
function mergeUsagePrecisionWithTokens(current, next, options = {}) {
  const opts = options && typeof options === "object" ? options : {};
  const a = resolveMergeSide(current, opts.currentTokens);
  const b = resolveMergeSide(next, opts.nextTokens);
  if (!a && !b) return null;
  if (!a) return b;
  if (!b) return a;
  return mergeResolvedUsagePrecision(a, b);
}

function emptyPrecisionBuckets() {
  return {
    exact_tokens: 0,
    reported_tokens: 0,
    estimated_tokens: 0,
    unknown_tokens: 0,
    // Subset of reported_tokens — never summed into measured_tokens.
    incomplete_tokens: 0,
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
  const normalized = normalizeUsagePrecision(precision);
  const key = precisionBucketKey(normalized);
  target[key] = (target[key] || 0) + amount;
  if (normalized === PRECISION.REPORTED_INCOMPLETE) {
    target.incomplete_tokens = (Number(target.incomplete_tokens) || 0) + amount;
  }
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
 *
 * Three axes are reported separately and never collapsed into one flag:
 *   1. precision  — is every counted token backed by verified provenance?
 *   2. collection — was the requested window actually collected without gaps?
 *   3. dimensions — are input/output/cache/reasoning each verified present?
 *
 * Only (1) is knowable today. (2) cannot be derived from the ledger's date
 * span: a record on a date proves a record exists on that date, not that the
 * window was collected without gaps. (3) cannot be derived at all, because
 * queue rows zero-fill every token column, so "absent" and "zero" look alike.
 * Both therefore default to `null` / `false` and only become affirmative when
 * a caller explicitly attests them.
 *
 * `options`:
 *   - `incompleteRows`: rows the collector already flagged (`usage_is_incomplete`).
 *   - `range`: { requestedFrom, requestedTo, observedFrom, observedTo }.
 *   - `collectionComplete`: true | false | null — collector attestation that the
 *     window has no collection gaps. Absent or null means unverifiable.
 *   - `dimensionsVerified`: boolean attestation that every token dimension was
 *     verified present for the counted rows. Defaults to false.
 */
function describeAggregatePrecision(buckets, options = {}) {
  const source = buckets && typeof buckets === "object" ? buckets : {};
  const opts = options && typeof options === "object" ? options : {};
  const exact = Number(source.exact_tokens) || 0;
  const reported = Number(source.reported_tokens) || 0;
  const estimated = Number(source.estimated_tokens) || 0;
  const unknown = Number(source.unknown_tokens) || 0;
  const incomplete = Number(source.incomplete_tokens) || 0;
  const measured = exact + reported + estimated + unknown;

  const incompleteRows = Number(opts.incompleteRows) || 0;
  const range = describeRangeCoverage(opts.range);
  // Every measured token must carry verified provenance, no client-reported
  // gap, and no collector-reported gap for the *precision* axis to read clean.
  const precisionComplete = measured > 0 && unknown === 0 && estimated === 0 && incomplete === 0;
  const dimensionsVerified = opts.dimensionsVerified === true;
  const collectionComplete =
    opts.collectionComplete === true ? true : opts.collectionComplete === false ? false : null;
  // A complete coverage claim needs all three axes attested. Two of them are
  // unverifiable from this code path, so the claim stays partial until a caller
  // supplies real evidence.
  const isComplete =
    precisionComplete && incompleteRows === 0 && collectionComplete === true && dimensionsVerified;

  const coverage = {
    // Axis 1 — provenance of the counted tokens.
    precision_complete: precisionComplete,
    precision_claim: measured === 0 ? "unavailable" : precisionComplete ? "verified" : "partial",
    // Client-reported rows that admitted a known gap.
    incomplete_tokens: incomplete,
    incomplete_rows: incompleteRows,
    // Axis 2 — collection over the requested window. `null` = unverifiable;
    // `false` = provably not covered (window starts before the ledger does).
    time_range_complete: range.complete,
    time_range_boundary_covered: range.boundary_covered,
    observed_from: range.observed_from,
    observed_to: range.observed_to,
    collection_complete: collectionComplete,
    collection_claim:
      collectionComplete === true ? "complete" : collectionComplete === false ? "partial" : "unverified",
    // Axis 3 — per-dimension presence. Never claimed without evidence: queue
    // rows zero-fill every token column, so "absent output" is indistinguishable
    // from "zero output" and only `usage_is_incomplete` is a hard signal.
    dimensions_verified: dimensionsVerified,
    dimensions_claim: dimensionsVerified ? "verified" : "unverified",
  };

  return {
    precision: deriveAggregatePrecision(source),
    exact_tokens: exact,
    reported_tokens: reported,
    estimated_tokens: estimated,
    unknown_tokens: unknown,
    incomplete_tokens: incomplete,
    measured_tokens: measured,
    contains_estimated: estimated > 0,
    contains_unknown: unknown > 0,
    contains_incomplete: incomplete > 0,
    is_complete: isComplete,
    is_partial: measured > 0 && !isComplete,
    // Partial coverage is neither a strict lower bound nor a complete total;
    // "complete" is only reachable with explicit attestation of all three axes.
    coverage_claim: measured === 0 ? "unavailable" : isComplete ? "complete" : "partial",
    is_strict_lower_bound: false,
    coverage,
  };
}

function normalizeDayKey(value) {
  const text = typeof value === "string" ? value.trim() : "";
  return /^\d{4}-\d{2}-\d{2}$/.test(text) ? text : null;
}

/**
 * Range coverage over the requested window.
 *
 * `complete` is deliberately three-valued and can never be `true`:
 *   - `false` — provably not covered: the window is bounded but starts before
 *     anything was ever observed, so the early days are undecidable.
 *   - `null`  — unverifiable: either the request is unbounded (nothing states
 *     where history starts) or the window's start does fall inside the observed
 *     span. Ledger rows on the window's first and last day only prove that a
 *     record exists on those days; they do not prove the window was collected
 *     without gaps, so "gap-free" is not a claim this function may make.
 *
 * `boundary_covered` reports the one narrow fact that *is* knowable: whether the
 * requested start lies inside the observed span.
 */
function describeRangeCoverage(range) {
  const source = range && typeof range === "object" ? range : {};
  const requestedFrom = normalizeDayKey(source.requestedFrom);
  const requestedTo = normalizeDayKey(source.requestedTo);
  const observedFrom = normalizeDayKey(source.observedFrom);
  const observedTo = normalizeDayKey(source.observedTo);
  const bounded = Boolean(requestedFrom && requestedTo);
  let boundaryCovered = null;
  let complete = null;
  if (bounded) {
    if (!observedFrom) {
      // Nothing observed at all: there is no ledger span to verify the window
      // against.
      boundaryCovered = false;
      complete = false;
    } else if (requestedFrom < observedFrom) {
      // Asking for a window that begins before the ledger does means the earlier
      // days are unverifiable (missing history or genuinely zero usage —
      // undecidable), so coverage is provably incomplete.
      boundaryCovered = false;
      complete = false;
    } else {
      // The start is inside the observed span, but presence of records is not
      // evidence of gap-free collection.
      boundaryCovered = true;
      complete = null;
    }
  }
  return {
    requested_from: requestedFrom,
    requested_to: requestedTo,
    observed_from: observedFrom,
    observed_to: observedTo,
    bounded,
    boundary_covered: boundaryCovered,
    complete,
  };
}

/**
 * Component precision. A missing component entry falls back to the row-level
 * token provenance for token components only: a cost tag is never borrowed from
 * a token tag (P06-D), because "we know how many input tokens arrived" says
 * nothing about whether the price is known.
 */
function normalizeComponentPrecision(map, fallback) {
  const source = map && typeof map === "object" ? map : null;
  const tokenFallback = hasPrecisionValue(fallback)
    ? normalizeUsagePrecision(fallback)
    : PRECISION.UNKNOWN;
  const out = {};
  for (const component of PRECISION_COMPONENTS) {
    const raw = source ? source[component] : null;
    if (hasPrecisionValue(raw)) {
      out[component] = normalizeUsagePrecision(raw);
    } else if (component === "cost") {
      out.cost = PRECISION.UNAVAILABLE;
    } else {
      out[component] = tokenFallback;
    }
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

// ---------------------------------------------------------------------------
// Cost precision (P06-C)
// ---------------------------------------------------------------------------

const COST_PRECISION = Object.freeze({
  REPORTED: "reported",
  REPORTED_INCOMPLETE: "reported_incomplete",
  ESTIMATED: "estimated",
  FREE: "free",
  UNAVAILABLE: "unavailable",
});

const PRICING_STATUS = Object.freeze({
  PRICED: "priced",
  FREE: "free",
  UNPRICED: "unpriced",
  PARTIALLY_UNPRICED: "partially_unpriced",
  PRICED_AND_FREE: "priced_and_free",
  // Priced by the catalogue but this window cost exactly zero (no billable
  // tokens, or only zero-rate components). Distinct from "free".
  PRICED_ZERO: "priced_zero",
  UNKNOWN: "unknown",
});

/**
 * Cost view for one aggregate. `cost > 0` is NOT evidence that a model is
 * priced (P06-C): the price table already answers that per model, so the caller
 * passes how many tokens fell into each pricing class.
 *
 * Inputs:
 *   - providerReportedCost: amounts the provider itself reported
 *   - estimatedCost:       amounts derived from the local price catalogue
 *   - costIsPartial:       the provider reported only part of its own cost
 *   - freeTokens/pricedTokens/unpricedTokens: token classes from the price table
 */
function deriveCostView({
  providerReportedCost = 0,
  estimatedCost = 0,
  costIsPartial = false,
  freeTokens = 0,
  pricedTokens = 0,
  unpricedTokens = 0,
} = {}) {
  const provider = Number(providerReportedCost) || 0;
  const estimated = Number(estimatedCost) || 0;
  const free = Number(freeTokens) || 0;
  const priced = Number(pricedTokens) || 0;
  const unpriced = Number(unpricedTokens) || 0;
  const totalTokens = free + priced + unpriced;

  let pricingStatus = PRICING_STATUS.UNKNOWN;
  if (totalTokens > 0) {
    if (unpriced > 0 && free + priced > 0) pricingStatus = PRICING_STATUS.PARTIALLY_UNPRICED;
    else if (unpriced > 0) pricingStatus = PRICING_STATUS.UNPRICED;
    else if (priced > 0 && free > 0) pricingStatus = PRICING_STATUS.PRICED_AND_FREE;
    else if (priced > 0) {
      pricingStatus = provider + estimated > 0
        ? PRICING_STATUS.PRICED
        : PRICING_STATUS.PRICED_ZERO;
    } else pricingStatus = PRICING_STATUS.FREE;
  }

  let costSource = null;
  if (provider > 0 && estimated > 0) costSource = "mixed";
  else if (provider > 0) costSource = "provider_reported";
  else if (estimated > 0) costSource = "local_estimate";

  let costPrecision;
  if (provider > 0 && costIsPartial) costPrecision = COST_PRECISION.REPORTED_INCOMPLETE;
  else if (provider > 0) costPrecision = COST_PRECISION.REPORTED;
  else if (estimated > 0) costPrecision = COST_PRECISION.ESTIMATED;
  else if (totalTokens > 0 && unpriced === 0 && priced === 0 && free > 0) {
    // Every token belongs to a provider the price table proves free (local
    // inference / subscription / zero-rate). $0 is a fact here, not a gap.
    costPrecision = COST_PRECISION.FREE;
  } else {
    costPrecision = COST_PRECISION.UNAVAILABLE;
  }

  return {
    cost_precision: costPrecision,
    pricing_status: pricingStatus,
    cost_source: costSource,
    cost_is_partial: Boolean(costIsPartial) || unpriced > 0,
    priced_tokens: priced,
    unpriced_tokens: unpriced,
    free_tokens: free,
  };
}

/**
 * Backwards-compatible façade over `deriveCostView` for callers that only have
 * the old inputs. `costSource: "provider_reported"` keeps its meaning; the
 * `totalUsd` argument is accepted but must not drive the pricing decision.
 */
function deriveCostPrecision({
  costSource = null,
  costIsPartial = false,
  unpricedTokens = 0,
  pricedTokens = 0,
  totalUsd = 0,
  freeTokens = 0,
} = {}) {
  const view = deriveCostView({
    providerReportedCost: costSource === "provider_reported" ? Number(totalUsd) || 1 : 0,
    estimatedCost: costSource === "provider_reported" ? 0 : Number(totalUsd) || 0,
    costIsPartial,
    freeTokens,
    pricedTokens,
    unpricedTokens,
  });
  return view.cost_precision;
}

module.exports = {
  PRECISION,
  PRECISION_VALUES,
  KNOWN_PRECISION_VALUES,
  PRECISION_COMPONENTS,
  TOKEN_PRECISION_COMPONENTS,
  PRECISION_BUCKET_KEYS,
  COST_PRECISION,
  PRICING_STATUS,
  isKnownPrecision,
  hasPrecisionValue,
  normalizeUsagePrecision,
  resolveRowUsagePrecision,
  mergeUsagePrecision,
  mergeUsagePrecisionWithTokens,
  emptyPrecisionBuckets,
  precisionBucketKey,
  addPrecisionTokens,
  deriveAggregatePrecision,
  describeAggregatePrecision,
  describeRangeCoverage,
  normalizeComponentPrecision,
  mergeComponentPrecision,
  deriveCostView,
  deriveCostPrecision,
};
