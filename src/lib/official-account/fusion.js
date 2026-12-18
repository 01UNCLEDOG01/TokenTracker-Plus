'use strict';

/**
 * TT-OAI-V2 W03/W10: conditional fusion of the official OpenAI account ledger
 * with the local TokenTracker ledger.
 *
 * Safety invariants:
 *   - never mutate either ledger; output is a pure derived view;
 *   - never fabricate event-level dedup (official data is daily-only);
 *   - fail closed: missing coverage metadata, missing/unknown day gaps,
 *     unverified timezone/date alignment, stale or pending revisions can never
 *     produce `exact`;
 *   - bounds are only emitted when the two inputs are comparable (trusted
 *     official view with explicit window/daily/lifetime and explicit coverage
 *     metadata); otherwise the result stays independent;
 *   - multi-workspace calls never reuse an unpartitioned localRows array for
 *     more than one workspace.
 */

const FUSION_ALGORITHM_VERSION = 'official-account-fusion/v5';

const LOCAL_COMPONENTS = Object.freeze({
  FIRST_PARTY_BOUND: 'local_codex_first_party_bound',
  FIRST_PARTY_UNBOUND: 'local_codex_first_party_unbound',
  PROXY_UNVERIFIED: 'local_codex_proxy_unverified',
  UNKNOWN: 'local_codex_unknown',
  THIRD_PARTY: 'local_codex_third_party',
  OTHER_ACCOUNT: 'local_codex_other_account',
  OTHER_TOOLS: 'local_other_tools'
});

const RISKY_COMPONENTS = new Set([
  LOCAL_COMPONENTS.FIRST_PARTY_UNBOUND,
  LOCAL_COMPONENTS.PROXY_UNVERIFIED,
  LOCAL_COMPONENTS.UNKNOWN
]);

// TT-OAI-V3 W08: NO component is unconditionally proven non-official. Even
// OTHER_TOOLS can include activity billed to the same ChatGPT/OpenAI account
// (ChatGPT Work/Codex shared allowance, Excel/Sheets add-ins, dots, OpenAI API
// or OpenAI-compatible adapters). Every non-official component requires a
// resolved, applicable, unexpired proof object whose evidence traces to a
// trusted source; strings / queue self-declarations are ignored.
const PROVEN_NON_OFFICIAL_COMPONENTS = new Set();

const { NON_OVERLAP_PROOF_TYPES, isResolvedProofApplicable } = require('./non-overlap-proof');

const NON_OVERLAP_PROOFS = Object.freeze({
  INDEPENDENT_THIRD_PARTY_BILLING: NON_OVERLAP_PROOF_TYPES.INDEPENDENT_THIRD_PARTY_BILLING,
  DISTINCT_TEAM_WORKSPACE: NON_OVERLAP_PROOF_TYPES.DISTINCT_TEAM_WORKSPACE,
  INDEPENDENT_OTHER_TOOL_BILLING: NON_OVERLAP_PROOF_TYPES.INDEPENDENT_OTHER_TOOL_BILLING
});

const FUSION_STATUS = Object.freeze({
  EXACT: 'exact',
  BOUNDED: 'bounded',
  INDEPENDENT_ONLY: 'independent_only',
  HOLD_INCONSISTENT: 'hold_inconsistent',
  HOLD_BOUNDARY_UNVERIFIED: 'hold_boundary_unverified',
  HOLD_WORKSPACE_UNPARTITIONED: 'hold_workspace_unpartitioned'
});

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function isValidDate(value) {
  if (typeof value !== 'string') return false;
  const m = DATE_RE.exec(value);
  if (!m) return false;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

function shiftDate(date, deltaDays) {
  const m = DATE_RE.exec(date);
  const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + deltaDays));
  const y = dt.getUTCFullYear();
  const mo = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const d = String(dt.getUTCDate()).padStart(2, '0');
  return `${y}-${mo}-${d}`;
}

function toBigIntTokens(value, label) {
  if (typeof value === 'bigint') {
    if (value < 0n) throw new Error(`${label} must be non-negative`);
    return value;
  }
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new Error(`${label} must be a safe non-negative integer`);
    }
    return BigInt(value);
  }
  if (typeof value === 'string' && /^\d+$/.test(value)) return BigInt(value);
  throw new Error(`${label} must be an integer or decimal string`);
}

function sumRows(rows) {
  let total = 0n;
  for (const r of rows) total += r.tokensBig;
  return total;
}

function normalizeLocalRows(localRows) {
  const out = [];
  if (!Array.isArray(localRows)) return out;
  for (let i = 0; i < localRows.length; i += 1) {
    const row = localRows[i];
    if (!row || typeof row !== 'object') throw new Error(`localRows[${i}] must be an object`);
    if (!isValidDate(row.date)) throw new Error(`localRows[${i}].date is invalid`);
    const component = String(row.component || '');
    if (!Object.values(LOCAL_COMPONENTS).includes(component)) {
      throw new Error(`localRows[${i}].component is unknown: ${component}`);
    }
    // W08: only a structured resolved proof object is considered. A bare
    // string (or any queue-row self-declared label) is discarded and the row
    // stays in the risk band.
    const proof = row.non_overlap_proof && typeof row.non_overlap_proof === 'object' && !Array.isArray(row.non_overlap_proof)
      ? row.non_overlap_proof
      : null;
    out.push({
      date: row.date,
      component,
      tokensBig: toBigIntTokens(row.tokens, `localRows[${i}].tokens`),
      source: typeof row.source === 'string' ? row.source : null,
      nonOverlapProof: proof
    });
  }
  return out;
}

function normalizeCoverageBoolean(value) {
  if (value === true) return true;
  if (value === false) return false;
  return null;
}

function normalizeMissingDays(value) {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0) return value;
  if (typeof value === 'string' && /^\d+$/.test(value)) return Number(value);
  return null;
}

function normalizeOfficial(official) {
  const daily = Array.isArray(official.daily) ? official.daily.map((b, i) => {
    if (!b || !isValidDate(b.date)) throw new Error(`official.daily[${i}].date is invalid`);
    return { date: b.date, tokensBig: toBigIntTokens(b.tokens, `official.daily[${i}].tokens`) };
  }) : [];
  daily.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  const lifetimeBig = official.lifetime_tokens === null || official.lifetime_tokens === undefined
    ? null
    : toBigIntTokens(official.lifetime_tokens, 'official.lifetime_tokens');
  const windowStart = official.window_start || (daily[0] ? daily[0].date : null);
  const windowEnd = official.window_end || (daily[daily.length - 1] ? daily[daily.length - 1].date : null);
  return {
    workspaceScopeKey: official.workspace_scope_key || null,
    accountAlias: official.account_alias || null,
    identityStability: typeof official.identity_stability === 'string' ? official.identity_stability : null,
    mergeBlockedReason: typeof official.merge_blocked_reason === 'string' && official.merge_blocked_reason
      ? official.merge_blocked_reason
      : null,
    trustState: official.trust_state || null,
    timezoneStatus: official.timezone_status || 'unknown',
    dateAlignment: official.date_alignment || 'unverified',
    revisionPendingConfirmation: Boolean(official.revision && official.revision.pending_confirmation),
    // Fail-closed: missing values are preserved as null and block fusion
    // rather than defaulting to optimistic values.
    historyWindowGuaranteed: normalizeCoverageBoolean(official.history_window_guaranteed),
    missingDaysWithinWindow: normalizeMissingDays(official.missing_days_within_window),
    stale: official.stale === true,
    planType: typeof official.plan_type === 'string' && official.plan_type
      ? official.plan_type.trim().toLowerCase()
      : null,
    capturedAt: typeof official.captured_at === 'string' && official.captured_at.trim()
      ? official.captured_at.trim()
      : null,
    workspaceAlias: typeof official.workspace_alias === 'string' && official.workspace_alias.trim()
      ? official.workspace_alias.trim()
      : null,
    observedScopeHash: typeof official.observed_scope_hash === 'string' && official.observed_scope_hash.trim()
      ? official.observed_scope_hash.trim()
      : null,
    daily,
    lifetimeBig,
    windowStart,
    windowEnd
  };
}

// TT-OAI-V3 W03: eligibility problems are split into two classes.
//   - HARD problems make even a bounded comparison meaningless (the official
//     ledger itself is untrusted/incomplete as a ledger of record): the result
//     stays `independent_only`.
//   - SOFT problems only block *exact merge* (the official identity is bound
//     to a rotating workspace scope / member set, so per-token replacement
//     cannot be proven). Under soft-only blocks the engine still emits a
//     conservative range: the official total enters the lower bound, every
//     identity-bound local row stays in the upper-bound risk band, and
//     `exact` can never be produced.
function officialEligibilityProblems(official) {
  const hard = [];
  const soft = [];
  if (official.trustState !== 'verified_official') hard.push('official_trust_state_not_verified_official');
  if (!official.accountAlias) hard.push('official_account_alias_missing');
  if (!official.workspaceScopeKey) hard.push('official_workspace_identity_missing');
  // workspace_scope_key is a rotating scope, not a permanent workspace identity.
  // Require explicit proof that identity is stable and merging was not blocked.
  if (official.identityStability !== 'verified') soft.push('official_identity_stability_not_verified');
  if (official.mergeBlockedReason) soft.push('official_identity_merge_blocked');
  if (!official.windowStart || !official.windowEnd) hard.push('official_window_missing');
  if (official.daily.length === 0) hard.push('official_daily_buckets_missing');
  if (official.lifetimeBig === null) {
    hard.push('official_lifetime_tokens_missing');
  } else if (official.daily.length > 0) {
    const sum = sumRows(official.daily);
    if (sum !== official.lifetimeBig) hard.push('official_lifetime_mismatch_daily_sum');
  }
  // Missing coverage metadata makes even a bounded comparison incomparable.
  if (official.historyWindowGuaranteed === null) hard.push('official_history_window_guarantee_metadata_missing');
  if (official.missingDaysWithinWindow === null) hard.push('official_missing_days_metadata_missing');
  return {
    hard,
    soft,
    all: [...hard, ...soft]
  };
}

/** Per-component local totals (decimal strings) for audit / UI breakdown. */
function localBreakdown(normalizedLocal) {
  const totals = {};
  for (const component of Object.values(LOCAL_COMPONENTS)) totals[component] = 0n;
  for (const row of normalizedLocal) totals[row.component] += row.tokensBig;
  const out = {};
  for (const [component, value] of Object.entries(totals)) out[component] = value.toString();
  return out;
}

function isTimezoneVerified(timezoneStatus) {
  if (typeof timezoneStatus !== 'string') return false;
  const value = timezoneStatus.trim().toLowerCase();
  return value === 'utc_verified' || value === 'verified' || value === 'verified_utc';
}

function independentResult(normalizedLocal, official, status, reasons) {
  const localTotal = sumRows(normalizedLocal);
  return {
    algorithm_version: FUSION_ALGORITHM_VERSION,
    status,
    official_included: false,
    exact_total_tokens: null,
    lower_bound_tokens: localTotal.toString(),
    upper_bound_tokens: localTotal.toString(),
    official_total_tokens: official && official.lifetimeBig !== null ? official.lifetimeBig.toString() : null,
    local_total_tokens: localTotal.toString(),
    unreconciled_tokens: localTotal.toString(),
    breakdown: {
      official_account_openai: '0',
      local_counted_in_lower_bound: localTotal.toString(),
      local_unverified_overlap_at_risk: '0',
      local_outside_window: '0'
    },
    local_breakdown: localBreakdown(normalizedLocal),
    reasons
  };
}

function withheldWorkspaceResult(official, status, reasons) {
  return {
    algorithm_version: FUSION_ALGORITHM_VERSION,
    status,
    official_included: false,
    exact_total_tokens: null,
    lower_bound_tokens: null,
    upper_bound_tokens: null,
    official_total_tokens: official && official.lifetimeBig !== null ? official.lifetimeBig.toString() : null,
    local_total_tokens: null,
    unreconciled_tokens: null,
    breakdown: null,
    reasons
  };
}

/**
 * Whether a local row is PROVEN not to overlap the official ledger.
 *
 * Evidence dimensions are deliberately separate:
 *   - account identity (alias mismatch) != workspace membership != billing subject;
 *   - third-party hostname != billing subject.
 *
 * Therefore:
 *   - OTHER_TOOLS: proven non-Codex source family, outside the Codex account ledger;
 *   - THIRD_PARTY: only with explicit independent third-party billing proof;
 *   - OTHER_ACCOUNT: only with explicit proof of a distinct Team workspace AND
 *     the official ledger being a Team ledger;
 *   - everything else stays at risk unless/until proof exists.
 */
function isProvenNonOfficialRow(row, official, now = null) {
  if (PROVEN_NON_OFFICIAL_COMPONENTS.has(row.component)) return true;
  if (!row.nonOverlapProof || !official) return false;
  if (row.component !== LOCAL_COMPONENTS.THIRD_PARTY
    && row.component !== LOCAL_COMPONENTS.OTHER_ACCOUNT
    && row.component !== LOCAL_COMPONENTS.OTHER_TOOLS) return false;
  return isResolvedProofApplicable({
    proof: row.nonOverlapProof,
    official,
    component: row.component,
    now,
    source: row.source || null
  });
}

/**
 * Compute the fused trusted-total view for one official workspace scope.
 *
 * @param {object} input
 * @param {object|null} input.official  official ledger view (one workspace scope)
 * @param {Array} input.localRows       [{ date, component, tokens }]
 * @param {{from:string,to:string}|null} [input.period]  inclusive local-date period; null = all-time
 */
function computeFusion({ official, localRows, period = null, now = null } = {}) {
  const rows = normalizeLocalRows(localRows);
  if (period) {
    if (!period || !isValidDate(period.from) || !isValidDate(period.to) || period.from > period.to) {
      return independentResult([], null, FUSION_STATUS.INDEPENDENT_ONLY, ['invalid_period']);
    }
  }
  const rowsInPeriod = period
    ? rows.filter((r) => r.date >= period.from && r.date <= period.to)
    : rows;

  if (!official) {
    return independentResult(rowsInPeriod, null, FUSION_STATUS.INDEPENDENT_ONLY, ['official_ledger_unavailable']);
  }
  const normalized = normalizeOfficial(official);
  const problems = officialEligibilityProblems(normalized);
  if (problems.hard.length > 0) {
    return independentResult(rowsInPeriod, normalized, FUSION_STATUS.INDEPENDENT_ONLY, problems.all);
  }
  // Soft-only block (identity stability / merge eligibility): keep the
  // official ledger in the range as a conservative lower bound, but never
  // allow `exact` and never treat identity-bound local rows as covered.
  const identitySoftBlocked = problems.soft.length > 0;

  const { windowStart, windowEnd } = normalized;
  const alignmentVerified = normalized.dateAlignment === 'verified' && isTimezoneVerified(normalized.timezoneStatus);
  const fullWindowCovered = !period || (period.from <= windowStart && period.to >= windowEnd);
  // With unverified timezone boundaries, a local date within one day of the
  // official window edge could still fall inside the official window.
  const marginStart = alignmentVerified ? windowStart : shiftDate(windowStart, -1);
  const marginEnd = alignmentVerified ? windowEnd : shiftDate(windowEnd, 1);
  const outsideMargin = period
    ? (period.to < marginStart || period.from > marginEnd)
    : false;
  const intersectsWindow = !period || !(period.to < marginStart || period.from > marginEnd);

  if (outsideMargin) {
    // Period is safely outside the official window (even allowing a one-day
    // timezone boundary shift): official data cannot apply, so this is an
    // independent local total, never a fused "exact" result.
    return independentResult(rowsInPeriod, normalized, FUSION_STATUS.INDEPENDENT_ONLY, ['period_outside_official_window']);
  }

  if (!intersectsWindow) {
    // Only the one-day timezone boundary band is touched; date boundaries are
    // not verified, so no exact or bounded combination is safe.
    return independentResult(rowsInPeriod, normalized, FUSION_STATUS.HOLD_BOUNDARY_UNVERIFIED, [
      'period_near_official_window_boundary_timezone_unverified'
    ]);
  }

  if (!fullWindowCovered && normalized.dateAlignment !== 'verified') {
    return independentResult(rowsInPeriod, normalized, FUSION_STATUS.HOLD_BOUNDARY_UNVERIFIED, [
      'partial_period_requires_verified_official_date_alignment'
    ]);
  }
  if (!fullWindowCovered && !isTimezoneVerified(normalized.timezoneStatus)) {
    return independentResult(rowsInPeriod, normalized, FUSION_STATUS.HOLD_BOUNDARY_UNVERIFIED, [
      'partial_period_requires_verified_official_timezone'
    ]);
  }

  const officialRowsInScope = fullWindowCovered
    ? normalized.daily
    : normalized.daily.filter((b) => b.date >= period.from && b.date <= period.to);
  const officialSum = sumRows(officialRowsInScope);

  const insideInterior = [];
  const boundaryBand = [];
  const outsideCertain = [];
  for (const row of rowsInPeriod) {
    const insideMargin = row.date >= marginStart && row.date <= marginEnd;
    if (alignmentVerified) {
      if (row.date >= windowStart && row.date <= windowEnd) insideInterior.push(row);
      else outsideCertain.push(row);
    } else if (row.date > windowStart && row.date < windowEnd) {
      insideInterior.push(row);
    } else if (row.date >= marginStart && row.date <= marginEnd) {
      boundaryBand.push(row);
    } else {
      outsideCertain.push(row);
    }
  }
  // A single-day official window has no strict interior under unverified
  // timezone alignment; its day is part of the boundary band.
  if (!alignmentVerified && windowStart === windowEnd) {
    for (let i = insideInterior.length - 1; i >= 0; i -= 1) {
      boundaryBand.push(insideInterior.splice(i, 1)[0]);
    }
  }

  const boundInterior = insideInterior.filter((r) => r.component === LOCAL_COMPONENTS.FIRST_PARTY_BOUND);
  const provenNonOfficialInside = insideInterior.filter((r) => isProvenNonOfficialRow(r, normalized, now));
  const riskyInterior = insideInterior.filter((r) => r.component !== LOCAL_COMPONENTS.FIRST_PARTY_BOUND
    && !isProvenNonOfficialRow(r, normalized, now));

  const boundBoundary = boundaryBand.filter((r) => r.component === LOCAL_COMPONENTS.FIRST_PARTY_BOUND);
  const provenNonOfficialBoundary = boundaryBand.filter((r) => isProvenNonOfficialRow(r, normalized, now));
  const riskyBoundary = boundaryBand.filter((r) => r.component !== LOCAL_COMPONENTS.FIRST_PARTY_BOUND
    && !isProvenNonOfficialRow(r, normalized, now));

  const boundInteriorSum = sumRows(boundInterior);
  const riskyInteriorSum = sumRows(riskyInterior);
  const provenNonOfficialInsideSum = sumRows(provenNonOfficialInside);
  const boundBoundarySum = sumRows(boundBoundary);
  const riskyBoundarySum = sumRows(riskyBoundary);
  const provenNonOfficialBoundarySum = sumRows(provenNonOfficialBoundary);
  const outsideBound = outsideCertain.filter((r) => r.component === LOCAL_COMPONENTS.FIRST_PARTY_BOUND);
  const outsideProvenNonOfficial = outsideCertain.filter((r) => r.component !== LOCAL_COMPONENTS.FIRST_PARTY_BOUND
    && isProvenNonOfficialRow(r, normalized, now));
  const outsideUnprovenNonBound = outsideCertain.filter((r) => r.component !== LOCAL_COMPONENTS.FIRST_PARTY_BOUND
    && !isProvenNonOfficialRow(r, normalized, now));
  const outsideBoundSum = sumRows(outsideBound);
  const outsideProvenNonOfficialSum = sumRows(outsideProvenNonOfficial);
  const outsideUnprovenNonBoundSum = sumRows(outsideUnprovenNonBound);

  // Necessary consistency guard: a verified first-party-covered candidate
  // cannot exceed the official total that is supposed to cover it.
  let inconsistent = false;
  const reasons = [];
  if (boundInteriorSum > officialSum) {
    inconsistent = true;
    reasons.push('local_first_party_bound_exceeds_official_total');
  }
  if (!inconsistent && !fullWindowCovered && normalized.dateAlignment === 'verified' && isTimezoneVerified(normalized.timezoneStatus)) {
    const officialByDate = new Map(officialRowsInScope.map((b) => [b.date, b.tokensBig]));
    const boundByDate = new Map();
    for (const r of boundInterior) {
      boundByDate.set(r.date, (boundByDate.get(r.date) || 0n) + r.tokensBig);
    }
    for (const [date, sum] of boundByDate.entries()) {
      if (sum > (officialByDate.get(date) || 0n)) {
        inconsistent = true;
        reasons.push(`local_first_party_bound_exceeds_official_day:${date}`);
        break;
      }
    }
  }
  if (inconsistent) {
    const result = independentResult(rowsInPeriod, normalized, FUSION_STATUS.HOLD_INCONSISTENT, reasons);
    result.exact_total_tokens = null;
    return result;
  }

  const pendingRevision = normalized.revisionPendingConfirmation;
  const coverageCaveats = [];
  if (normalized.historyWindowGuaranteed !== true) coverageCaveats.push('official_history_window_coverage_not_guaranteed');
  if (normalized.missingDaysWithinWindow > 0) coverageCaveats.push('official_missing_days_within_window');
  if (normalized.stale) coverageCaveats.push('official_snapshot_stale');
  if (!isTimezoneVerified(normalized.timezoneStatus)) coverageCaveats.push('official_timezone_unverified_exact_withheld');
  if (normalized.dateAlignment !== 'verified') coverageCaveats.push('official_date_alignment_unverified_exact_withheld');

  const softReasons = identitySoftBlocked ? problems.soft : [];
  // Under a soft identity block, identity-bound rows can never be treated as
  // proven-covered: keep them in the at-risk band so the range stays honest.
  const nonExactCaveat = pendingRevision || coverageCaveats.length > 0 || !alignmentVerified || identitySoftBlocked;

  // If coverage is not guaranteed, a verified-covered candidate might be
  // absent from the official total; keep it in the unknown band instead of
  // subtracting it from the lower bound.
  const coveredCandidateAtRisk = identitySoftBlocked
    || normalized.historyWindowGuaranteed !== true
    || normalized.missingDaysWithinWindow > 0
    || pendingRevision
    || normalized.stale;

  // Without verified alignment, even strict interior bound rows are kept as
  // an upper-bound candidate (date labels might be offset by a day).
  const boundRisk = alignmentVerified
    ? (coveredCandidateAtRisk ? boundInteriorSum : 0n)
    : boundInteriorSum;
  // First-party-bound rows dated outside the observed official window are NOT
  // safe to add to the lower bound unless coverage of the official window is
  // guaranteed: an unobserved official lifetime may still include them (older
  // history outside the returned buckets). Keep them in the unknown band.
  const outsideBoundRisk = coveredCandidateAtRisk ? outsideBoundSum : 0n;
  const outsideBoundModelled = outsideBoundSum - outsideBoundRisk;
  // W08: an unproven non-official row is never added to the lower bound, even
  // if it falls outside the observed official window. Only a resolved proof
  // traceable to trusted evidence can establish non-overlap.
  const outsideUnprovenRisk = outsideUnprovenNonBoundSum;
  const outsideUnprovenModelled = 0n;
  const outsideSafeSum = outsideProvenNonOfficialSum + outsideUnprovenModelled;
  const riskyNonOfficialSum = riskyInteriorSum + riskyBoundarySum + outsideUnprovenRisk;
  const provenNonOfficialSum = provenNonOfficialInsideSum + provenNonOfficialBoundarySum + outsideProvenNonOfficialSum;
  const riskyForRange = riskyInteriorSum + riskyBoundarySum + boundBoundarySum + boundRisk + outsideBoundRisk + outsideUnprovenRisk;
  const boundDroppedAsCovered = alignmentVerified && !coveredCandidateAtRisk ? boundInteriorSum : 0n;

  if (pendingRevision) reasons.push('official_revision_pending_confirmation');
  for (const caveat of coverageCaveats) reasons.push(caveat);
  for (const softReason of softReasons) reasons.push(softReason);
  const exact = !nonExactCaveat && riskyForRange === 0n;

  const lower = officialSum + outsideSafeSum + outsideBoundModelled + provenNonOfficialInsideSum + provenNonOfficialBoundarySum;
  const upper = lower + (exact ? 0n : riskyForRange);

  if (!fullWindowCovered) reasons.push('period_is_subset_of_official_window_alignment_verified');
  if (riskyForRange > 0n) reasons.push('local_rows_with_unverified_overlap_reported_as_range');

  return {
    algorithm_version: FUSION_ALGORITHM_VERSION,
    status: exact ? FUSION_STATUS.EXACT : FUSION_STATUS.BOUNDED,
    official_included: true,
    exact_total_tokens: exact ? lower.toString() : null,
    lower_bound_tokens: lower.toString(),
    upper_bound_tokens: upper.toString(),
    official_total_tokens: officialSum.toString(),
    local_total_tokens: sumRows(rowsInPeriod).toString(),
    unreconciled_tokens: (exact ? 0n : riskyForRange).toString(),
    coverage: {
      official_window: { start: windowStart, end: windowEnd },
      official_date_alignment: normalized.dateAlignment,
      official_timezone_status: normalized.timezoneStatus,
      official_timezone_verified: isTimezoneVerified(normalized.timezoneStatus),
      official_active_days: normalized.daily.filter((b) => b.tokensBig > 0n).length,
      local_first_party_bound_covered_tokens: boundInteriorSum.toString(),
      local_first_party_bound_dropped_as_covered_tokens: boundDroppedAsCovered.toString(),
      local_boundary_band_rows_included_in_range: boundBoundarySum + riskyBoundarySum > 0n,
      official_net_new_tokens: officialSum >= boundDroppedAsCovered ? (officialSum - boundDroppedAsCovered).toString() : '0',
      local_outside_bound_tokens: outsideBoundSum.toString(),
      local_outside_bound_dropped_as_at_risk: outsideBoundRisk.toString(),
      local_outside_non_bound_counted: outsideSafeSum.toString(),
      unchanged_local_outside_window_tokens: outsideSafeSum.toString(),
      local_proven_non_official_counted_tokens: provenNonOfficialSum.toString(),
      local_unproven_non_official_at_risk_tokens: riskyNonOfficialSum.toString()
    },
    breakdown: {
      official_account_openai: officialSum.toString(),
      local_counted_in_lower_bound: (outsideSafeSum + outsideBoundModelled + provenNonOfficialInsideSum + provenNonOfficialBoundarySum).toString(),
      local_first_party_bound_dropped_as_covered: boundDroppedAsCovered.toString(),
      // Upper-bound band withheld from the lower bound because overlap with the
      // official window cannot be proven. Includes risky interior rows, both
      // boundary-band risks (when timezone/date alignment is unverified), and
      // outside-window first-party bound rows when coverage is not guaranteed.
      local_unverified_overlap_at_risk: riskyForRange.toString(),
      local_outside_window: outsideSafeSum.toString(),
      local_proven_non_official_counted: provenNonOfficialSum.toString(),
      local_unproven_non_official_at_risk: riskyNonOfficialSum.toString()
    },
    local_breakdown: localBreakdown(rowsInPeriod),
    reasons
  };
}

function workspaceKeyOf(official) {
  if (!official || typeof official !== 'object') return null;
  return typeof official.workspace_scope_key === 'string' && official.workspace_scope_key
    ? official.workspace_scope_key
    : null;
}

/**
 * Multi-workspace roll-up. Workspaces are computed independently and never
 * summed together by default. An unpartitioned localRows array is never
 * reused for multiple official workspaces.
 */
function computeFusionSet({ officials = [], localRows = [], localRowsByWorkspace = null, period = null, now = null } = {}) {
  const list = Array.isArray(officials) ? officials : [];
  const hasPartition = localRowsByWorkspace instanceof Map || (localRowsByWorkspace && typeof localRowsByWorkspace === 'object');
  if (list.length > 1 && !hasPartition) {
    const perWorkspace = list.map((official) => {
      const normalized = official ? normalizeOfficial(official) : null;
      return {
        workspace_scope_key: workspaceKeyOf(official),
        result: withheldWorkspaceResult(normalized, FUSION_STATUS.HOLD_WORKSPACE_UNPARTITIONED, [
          'local_rows_not_partitioned_by_workspace'
        ])
      };
    });
    return {
      algorithm_version: FUSION_ALGORITHM_VERSION,
      per_workspace: perWorkspace,
      combined: null,
      combined_reason: 'cross_workspace_sum_not_provided_by_default'
    };
  }
  const perWorkspace = list.map((official) => {
    const key = workspaceKeyOf(official);
    let rowsForWorkspace;
    const extraReasons = [];
    if (hasPartition) {
      const partition = localRowsByWorkspace instanceof Map
        ? localRowsByWorkspace.get(key)
        : localRowsByWorkspace[key];
      if (Array.isArray(partition)) rowsForWorkspace = partition;
      else {
        rowsForWorkspace = [];
        extraReasons.push('local_rows_for_workspace_missing');
      }
    } else {
      rowsForWorkspace = list.length === 1 ? localRows : [];
      if (list.length > 1) extraReasons.push('local_rows_not_partitioned_by_workspace');
    }
    if (list.length > 1 && !hasPartition) {
      return {
        workspace_scope_key: key,
        result: withheldWorkspaceResult(official ? normalizeOfficial(official) : null, FUSION_STATUS.HOLD_WORKSPACE_UNPARTITIONED, extraReasons)
      };
    }
    if (extraReasons.length > 0) {
      // A partitioned multi-workspace request with a missing slice cannot fall
      // back to an empty local ledger (which could otherwise look "exact").
      return {
        workspace_scope_key: key,
        result: withheldWorkspaceResult(official ? normalizeOfficial(official) : null, FUSION_STATUS.HOLD_WORKSPACE_UNPARTITIONED, extraReasons)
      };
    }
    const result = computeFusion({ official, localRows: rowsForWorkspace, period, now });
    if (extraReasons.length > 0) {
      result.reasons = [...new Set([...(result.reasons || []), ...extraReasons])];
    }
    return {
      workspace_scope_key: key,
      result
    };
  });
  return {
    algorithm_version: FUSION_ALGORITHM_VERSION,
    per_workspace: perWorkspace,
    combined: null,
    combined_reason: 'cross_workspace_sum_not_provided_by_default'
  };
}

module.exports = {
  FUSION_ALGORITHM_VERSION,
  LOCAL_COMPONENTS,
  FUSION_STATUS,
  RISKY_COMPONENTS,
  PROVEN_NON_OFFICIAL_COMPONENTS,
  NON_OVERLAP_PROOFS,
  isValidDate,
  isTimezoneVerified,
  computeFusion,
  computeFusionSet
};