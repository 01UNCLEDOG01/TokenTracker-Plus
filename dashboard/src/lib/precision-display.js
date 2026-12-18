// TT-PRECISION-V1 P03 — read-side display rules for usage precision.
//
// Mirrors src/lib/precision-contract.js (backend enum/aggregation). The UI must
// never invent precision: a missing payload reads as `unknown`, an estimated
// total is never presented as exact, and a total with unknown parts is labelled
// as partial data instead of a complete figure.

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
 * Turn a summary `precision` block into the one-line disclosure the hero shows.
 * Returns null when nothing needs disclosing (a fully measured total, or a
 * payload that carries no precision information on a local response).
 */
export function describePrecisionNotice(precision, { accountView = false } = {}) {
  if (!precision || typeof precision !== "object") {
    if (accountView) {
      return { kind: "cloud_unverified", labelKey: "usage.precision.notice.cloud" };
    }
    return null;
  }
  const label = normalizePrecision(precision.precision);
  // Cloud aggregate: never claim local measurement, even if the payload happens
  // to carry a split (it comes from another device's rows, unverified here).
  if (precision.scope === "cloud") {
    return { kind: "cloud_unverified", labelKey: "usage.precision.notice.cloud" };
  }
  const exact = Number(precision.exact_tokens) || 0;
  const reported = Number(precision.reported_tokens) || 0;
  const estimated = Number(precision.estimated_tokens) || 0;
  const unknown = Number(precision.unknown_tokens) || 0;
  const measured = exact + reported + estimated + unknown;
  if (measured === 0) return null;

  const detail = {
    exact_tokens: exact,
    reported_tokens: reported,
    estimated_tokens: estimated,
    unknown_tokens: unknown,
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
    const mixed = exact + reported > 0 || label === PRECISION.MIXED;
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
      kind: label === PRECISION.MIXED ? "mixed_unknown" : "partial_data",
      labelKey: label === PRECISION.MIXED
        ? "usage.precision.notice.mixed"
        : "usage.precision.notice.partial_data",
      detail,
    };
  }
  if (label === PRECISION.REPORTED || label === PRECISION.REPORTED_INCOMPLETE) {
    return { kind: "reported", labelKey: "usage.precision.notice.reported", detail };
  }
  // No estimated and no unknown tokens left: nothing to disclose. An `exact`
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

/** Session-row badge: only estimated/mixed earn a badge; unknown stays quiet. */
export function sessionPrecisionBadgeKey(session, { creditEstimate = false } = {}) {
  if (creditEstimate) return "sessions.badge.estimated";
  const precision = normalizePrecision(session?.usage_precision);
  if (precision === PRECISION.ESTIMATED) return "sessions.badge.estimated";
  if (precision === PRECISION.MIXED) return "sessions.badge.estimated_partial";
  return null;
}