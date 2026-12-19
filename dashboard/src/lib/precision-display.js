// TT-PRECISION-V1 P03/P06 — read-side display rules for usage precision.
//
// Mirrors src/lib/precision-contract.js (backend enum/aggregation). The UI must
// never invent precision: a missing payload reads as `unknown`, an estimated
// total is never presented as exact, and a total with unknown parts is labelled
// as partial data instead of a complete figure.
//
// P06-E: "we could not fetch the split" is its own state. It must not render as
// silence (which reads as "verified") and must not touch the hero number.

export const PRECISION = Object.freeze({
  EXACT: "exact",
  REPORTED: "reported",
  ESTIMATED: "estimated",
  REPORTED_INCOMPLETE: "reported_incomplete",
  MIXED: "mixed",
  UNAVAILABLE: "unavailable",
  UNKNOWN: "unknown",
});

const KNOWN = new Set([
  PRECISION.EXACT,
  PRECISION.REPORTED,
  PRECISION.ESTIMATED,
  PRECISION.REPORTED_INCOMPLETE,
  PRECISION.MIXED,
  PRECISION.UNAVAILABLE,
]);

/** `null` / missing / unknown tokens read as `unknown`, never as exact. */
export function normalizePrecision(value) {
  if (typeof value !== "string") return PRECISION.UNKNOWN;
  const trimmed = value.trim().toLowerCase();
  return KNOWN.has(trimmed) ? trimmed : PRECISION.UNKNOWN;
}

export function isEstimatedPrecision(value) {
  const precision = normalizePrecision(value);
  return precision === PRECISION.ESTIMATED || precision === PRECISION.MIXED;
}

/**
 * Does the precision split describe the total currently on screen?
 *
 * The split is served by its own endpoint while the hero number comes from the
 * summary; two responses can come from different queue snapshots. Attaching a
 * stale split to a fresh total would be a silent lie, so the caller drops the
 * breakdown and says "unverified" instead.
 */
export function isPrecisionConsistentWithTotal(precision, totalTokens) {
  if (!precision || typeof precision !== "object") return false;
  // No number to compare against: the caller is not cross-checking, so do not
  // manufacture a mismatch.
  if (totalTokens === null || totalTokens === undefined || totalTokens === "") return true;
  const measured = Number(precision.measured_tokens);
  const total = Number(totalTokens);
  if (!Number.isFinite(measured)) return false;
  if (!Number.isFinite(total)) return false;
  return measured === total;
}

/**
 * Turn a summary `precision` block into the one-line disclosure the hero shows.
 *
 * `fetchState` is the client state for the precision endpoint:
 *   "loading"                                    -> no disclosure yet (no flash)
 *   "ok"                                         -> use the payload
 *   "endpoint_missing" | "endpoint_error" |
 *   "timeout" | "bad_payload"                    -> unverified notice
 */
export function describePrecisionNotice(
  precision,
  { accountView = false, fetchState = "ok", summaryTotalTokens = null } = {},
) {
  if (fetchState === "loading") return null;
  if (fetchState && fetchState !== "ok") {
    return {
      kind: "unverified",
      labelKey: "usage.precision.notice.unverified",
      reason: fetchState,
      detail: null,
    };
  }
  if (!precision || typeof precision !== "object") {
    if (accountView) {
      return { kind: "cloud_unverified", labelKey: "usage.precision.notice.cloud", detail: null };
    }
    // Local view with no split at all: the precision of this total is unknown.
    return {
      kind: "unverified",
      labelKey: "usage.precision.notice.unverified",
      reason: "no_payload",
      detail: null,
    };
  }
  // Cloud aggregate: never claim local measurement, even if the payload happens
  // to carry a split (it comes from another device's rows, unverified here).
  if (precision.scope === "cloud") {
    return { kind: "cloud_unverified", labelKey: "usage.precision.notice.cloud", detail: null };
  }

  const exact = Number(precision.exact_tokens) || 0;
  const reported = Number(precision.reported_tokens) || 0;
  const estimated = Number(precision.estimated_tokens) || 0;
  const unknown = Number(precision.unknown_tokens) || 0;
  const incomplete = Number(precision.incomplete_tokens) || 0;
  const measured = exact + reported + estimated + unknown;

  // The split does not belong to the number on screen (different snapshot or a
  // different scope). Keep the disclosure, drop the numbers.
  if (!isPrecisionConsistentWithTotal(precision, summaryTotalTokens)) {
    return {
      kind: "stale",
      labelKey: "usage.precision.notice.unverified",
      reason: "total_mismatch",
      detail: null,
    };
  }

  if (measured === 0) return null;

  const detail = {
    exact_tokens: exact,
    reported_tokens: reported,
    estimated_tokens: estimated,
    unknown_tokens: unknown,
    incomplete_tokens: incomplete,
  };
  const hasEstimated = estimated > 0;
  const hasUnknown = unknown > 0;

  if (hasEstimated && hasUnknown) {
    return { kind: "mixed_partial", labelKey: "usage.precision.notice.mixed_partial", detail };
  }
  if (hasEstimated) {
    // `mixed` is derived from the split itself, not trusted from the label: a
    // payload that says "estimated 90 + reported 10" mixes two sources even if
    // its own label was never filled in.
    const mixed = exact + reported > 0 || normalizePrecision(precision.precision) === PRECISION.MIXED;
    return {
      kind: mixed ? "mixed" : "estimated",
      labelKey: mixed
        ? "usage.precision.notice.mixed"
        : "usage.precision.notice.estimated",
      detail,
    };
  }
  if (hasUnknown) {
    return {
      kind: normalizePrecision(precision.precision) === PRECISION.MIXED ? "mixed_unknown" : "partial_data",
      labelKey: normalizePrecision(precision.precision) === PRECISION.MIXED
        ? "usage.precision.notice.mixed"
        : "usage.precision.notice.partial_data",
      detail,
    };
  }
  // Client-reported but flagged incomplete: reported, with a gap admitted.
  if (incomplete > 0 || normalizePrecision(precision.precision) === PRECISION.REPORTED_INCOMPLETE) {
    return { kind: "reported_incomplete", labelKey: "usage.precision.notice.reported", detail };
  }
  if (normalizePrecision(precision.precision) === PRECISION.REPORTED) {
    return { kind: "reported", labelKey: "usage.precision.notice.reported", detail };
  }
  // No estimated, no unknown, no admitted gap: nothing to disclose. An `exact`
  // label and an unfilled label over purely exact tokens both land here.
  return null;
}

/**
 * Copy args for the expandable breakdown line ("exact 1.2M · reported …").
 * Values stay raw numbers so the caller's token formatter stays authoritative.
 */
export function precisionBreakdownArgs(detail) {
  if (!detail || typeof detail !== "object") return null;
  return {
    exact: Number(detail.exact_tokens) || 0,
    reported: Number(detail.reported_tokens) || 0,
    estimated: Number(detail.estimated_tokens) || 0,
    unknown: Number(detail.unknown_tokens) || 0,
  };
}

/**
 * Component lines for the expanded panel (P06-D). A component only earns a line
 * when it carries tokens *and* its provenance differs from the row-level label
 * the hero already states — otherwise the panel would repeat itself.
 */
export function componentPrecisionLines(components, { rowPrecision = null } = {}) {
  if (!components || typeof components !== "object") return [];
  const row = normalizePrecision(rowPrecision);
  const lines = [];
  for (const [component, payload] of Object.entries(components)) {
    if (!payload || typeof payload !== "object") continue;
    const tokens = Number(payload.tokens);
    if (!Number.isFinite(tokens) || tokens <= 0) continue;
    const precision = normalizePrecision(payload.precision);
    if (precision === row) continue;
    lines.push({ component, precision, tokens });
  }
  return lines;
}

export const PRECISION_AXES = Object.freeze({
  PRECISION: "precision",
  COLLECTION: "collection",
  DIMENSIONS: "dimensions",
});

/**
 * P06-B2 — the three coverage axes, stated separately (expanded panel only).
 *
 * "These tokens are measured exactly", "the whole window was collected" and
 * "every input/output/cache dimension is present" are three different facts and
 * must never collapse into one flag:
 *   - precision  — from `coverage.precision_claim`; `verified` is already stated
 *     by the one-line notice, so only the limited states get a line here.
 *   - collection — `coverage.collection_complete`. `null` / absent (the only
 *     values this server produces unless a collector attests otherwise) reads as
 *     `unverified`, never as complete.
 *   - dimensions — `coverage.dimensions_verified`. Default false; an older
 *     payload without `coverage` reports `unverified` rather than assuming the
 *     best case.
 *
 * Each line carries a fully-resolved copy key: no interpolation, so the panel
 * stays one short sentence per axis and needs no badge.
 */
export function coveragePrecisionLines(precision) {
  if (!precision || typeof precision !== "object") return [];
  const coverage =
    precision.coverage && typeof precision.coverage === "object" ? precision.coverage : {};
  const lines = [];
  const precisionClaim =
    typeof coverage.precision_claim === "string" ? coverage.precision_claim : "unverified";
  if (precisionClaim === "partial") {
    lines.push({
      axis: PRECISION_AXES.PRECISION,
      status: "partial",
      labelKey: "usage.precision.axis.precision_partial",
    });
  } else if (precisionClaim === "unavailable") {
    lines.push({
      axis: PRECISION_AXES.PRECISION,
      status: "unavailable",
      labelKey: "usage.precision.axis.precision_unavailable",
    });
  }
  const collection =
    coverage.collection_complete === true
      ? "complete"
      : coverage.collection_complete === false
        ? "partial"
        : "unverified";
  lines.push({
    axis: PRECISION_AXES.COLLECTION,
    status: collection,
    labelKey: `usage.precision.axis.collection_${collection}`,
  });
  const dimensions = coverage.dimensions_verified === true ? "verified" : "unverified";
  lines.push({
    axis: PRECISION_AXES.DIMENSIONS,
    status: dimensions,
    labelKey: `usage.precision.axis.dimensions_${dimensions}`,
  });
  return lines;
}

/** Session-row badge: only estimated/mixed earn a badge; unknown stays quiet. */
export function sessionPrecisionBadgeKey(session, { creditEstimate = false } = {}) {
  if (creditEstimate) return "sessions.badge.estimated";
  const precision = normalizePrecision(session?.usage_precision);
  if (precision === PRECISION.ESTIMATED) return "sessions.badge.estimated";
  if (precision === PRECISION.MIXED) return "sessions.badge.estimated_partial";
  return null;
}
