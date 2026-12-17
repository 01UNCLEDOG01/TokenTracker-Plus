'use strict';

/**
 * TT-OAI-V2 W03: conditional fusion of the official OpenAI account ledger with
 * the local TokenTracker ledger.
 *
 * What this module will and will not do:
 *   - It never mutates or rewrites either ledger. It computes a derived view
 *     that can be recomputed and rolled back at any time.
 *   - It never fabricates event-level dedup: the official ledger only exposes
 *     per-day totals, so rows cannot be matched one by one.
 *   - Fusion is *conditional*. A workspace's official ledger is only used when
 *     its trust/consistency checks pass. Local first-party rows are only
 *     dropped from the local side when their provenance is verified
 *     (`local_codex_first_party_bound`) and the official total is >= the local
 *     bound total (necessary consistency guard, not a sufficiency proof).
 *   - Any local usage that *might* already be inside the official total
 *     (unbound first-party, loopback proxy, unknown provenance) is reported as
 *     an explicit range [lower, upper] instead of a fake exact number.
 *   - A partial-period request is refused while the official date boundary is
 *     unverified; whole-window and all-time views remain available.
 */

const FUSION_ALGORITHM_VERSION = 'official-account-fusion/v1';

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

const PROVEN_NON_OFFICIAL_COMPONENTS = new Set([
  LOCAL_COMPONENTS.THIRD_PARTY,
  LOCAL_COMPONENTS.OTHER_ACCOUNT,
  LOCAL_COMPONENTS.OTHER_TOOLS
]);

const FUSION_STATUS = Object.freeze({
  EXACT: 'exact',
  BOUNDED: 'bounded',
  INDEPENDENT_ONLY: 'independent_only',
  HOLD_INCONSISTENT: 'hold_inconsistent',
  HOLD_BOUNDARY_UNVERIFIED: 'hold_boundary_unverified'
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
    out.push({
      date: row.date,
      component,
      tokensBig: toBigIntTokens(row.tokens, `localRows[${i}].tokens`)
    });
  }
  return out;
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
    trustState: official.trust_state || null,
    timezoneStatus: official.timezone_status || 'unknown',
    dateAlignment: official.date_alignment || 'unverified',
    revisionPendingConfirmation: Boolean(official.revision && official.revision.pending_confirmation),
    // Conservative defaults keep older callers exact; explicit coverage gaps
    // or a stale snapshot disable exact fusion.
    historyWindowGuaranteed: official.history_window_guaranteed !== false,
    missingDaysWithinWindow: Math.max(0, Math.trunc(Number(official.missing_days_within_window) || 0)),
    stale: official.stale === true,
    daily,
    lifetimeBig,
    windowStart,
    windowEnd
  };
}

function officialEligibilityProblems(official) {
  const problems = [];
  if (official.trustState !== 'verified_official') problems.push('official_trust_state_not_verified_official');
  if (!official.accountAlias) problems.push('official_account_alias_missing');
  if (!official.windowStart || !official.windowEnd) problems.push('official_window_missing');
  if (official.daily.length === 0) problems.push('official_daily_buckets_missing');
  if (official.lifetimeBig === null) {
    problems.push('official_lifetime_tokens_missing');
  } else if (official.daily.length > 0) {
    const sum = sumRows(official.daily);
    if (sum !== official.lifetimeBig) problems.push('official_lifetime_mismatch_daily_sum');
  }
  return problems;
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
      local_risky_inside_window: '0',
      local_outside_window: '0'
    },
    reasons
  };
}

/**
 * Compute the fused trusted-total view for one official workspace scope.
 *
 * @param {object} input
 * @param {object|null} input.official  official ledger view (one workspace scope)
 * @param {Array} input.localRows       [{ date, component, tokens }]
 * @param {{from:string,to:string}|null} [input.period]  inclusive local-date period; null = all-time
 */
function computeFusion({ official, localRows, period = null } = {}) {
  const rows = normalizeLocalRows(localRows);
  const rowsInPeriod = period
    ? rows.filter((r) => r.date >= period.from && r.date <= period.to)
    : rows;

  if (!official) {
    return independentResult(rowsInPeriod, null, FUSION_STATUS.INDEPENDENT_ONLY, ['official_ledger_unavailable']);
  }
  const normalized = normalizeOfficial(official);
  const problems = officialEligibilityProblems(normalized);
  if (problems.length > 0) {
    return independentResult(rowsInPeriod, normalized, FUSION_STATUS.INDEPENDENT_ONLY, problems);
  }

  const { windowStart, windowEnd } = normalized;
  const fullWindowCovered = !period || (period.from <= windowStart && period.to >= windowEnd);
  const intersectsWindow = !period || !(period.to < windowStart || period.from > windowEnd);

  if (!intersectsWindow) {
    // Period is entirely outside the official window: local data is authoritative.
    const localTotal = sumRows(rowsInPeriod);
    return {
      algorithm_version: FUSION_ALGORITHM_VERSION,
      status: FUSION_STATUS.EXACT,
      official_included: false,
      exact_total_tokens: localTotal.toString(),
      lower_bound_tokens: localTotal.toString(),
      upper_bound_tokens: localTotal.toString(),
      official_total_tokens: '0',
      local_total_tokens: localTotal.toString(),
      unreconciled_tokens: '0',
      breakdown: {
        official_account_openai: '0',
        local_counted_in_lower_bound: localTotal.toString(),
        local_risky_inside_window: '0',
        local_outside_window: localTotal.toString()
      },
      reasons: ['period_outside_official_window']
    };
  }

  if (!fullWindowCovered && normalized.dateAlignment !== 'verified') {
    return independentResult(rowsInPeriod, normalized, FUSION_STATUS.HOLD_BOUNDARY_UNVERIFIED, [
      'partial_period_requires_verified_official_date_alignment'
    ]);
  }

  const officialRowsInScope = fullWindowCovered
    ? normalized.daily
    : normalized.daily.filter((b) => b.date >= period.from && b.date <= period.to);
  const officialSum = sumRows(officialRowsInScope);

  const inside = rowsInPeriod.filter((r) => r.date >= windowStart && r.date <= windowEnd);
  const outside = rowsInPeriod.filter((r) => r.date < windowStart || r.date > windowEnd);

  const boundInside = inside.filter((r) => r.component === LOCAL_COMPONENTS.FIRST_PARTY_BOUND);
  const riskyInside = inside.filter((r) => RISKY_COMPONENTS.has(r.component));
  const provenNonOfficialInside = inside.filter((r) => PROVEN_NON_OFFICIAL_COMPONENTS.has(r.component));

  const boundSum = sumRows(boundInside);
  const riskySum = sumRows(riskyInside);
  const outsideSum = sumRows(outside);
  const provenNonOfficialSum = sumRows(provenNonOfficialInside);

  // Necessary consistency guard: a "covered" local bound cannot be larger than
  // the official ledger that is supposed to cover it. This alone does NOT prove
  // containment; it only blocks obviously impossible fusions.
  let inconsistent = false;
  const reasons = [];
  if (boundSum > officialSum) {
    inconsistent = true;
    reasons.push('local_first_party_bound_exceeds_official_total');
  }
  if (!inconsistent && !fullWindowCovered && normalized.dateAlignment === 'verified') {
    const officialByDate = new Map(officialRowsInScope.map((b) => [b.date, b.tokensBig]));
    const boundByDate = new Map();
    for (const r of boundInside) {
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
  if (!normalized.historyWindowGuaranteed) coverageCaveats.push('official_history_window_coverage_not_guaranteed');
  if (normalized.missingDaysWithinWindow > 0) coverageCaveats.push('official_missing_days_within_window');
  if (normalized.stale) coverageCaveats.push('official_snapshot_stale');
  const nonExactCaveat = pendingRevision || coverageCaveats.length > 0;
  const riskyForRange = nonExactCaveat ? riskySum + boundSum : riskySum;
  if (pendingRevision) reasons.push('official_revision_pending_confirmation');
  for (const caveat of coverageCaveats) reasons.push(caveat);
  const exact = riskyForRange === 0n && !nonExactCaveat;

  const lower = officialSum + outsideSum + provenNonOfficialSum;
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
      official_active_days: normalized.daily.filter((b) => b.tokensBig > 0n).length,
      local_first_party_bound_covered_tokens: boundSum.toString(),
      official_net_new_tokens: officialSum >= boundSum ? (officialSum - boundSum).toString() : '0',
      unchanged_local_outside_window_tokens: outsideSum.toString()
    },
    breakdown: {
      official_account_openai: officialSum.toString(),
      local_counted_in_lower_bound: (outsideSum + provenNonOfficialSum).toString(),
      local_first_party_bound_dropped_as_covered: boundSum.toString(),
      local_risky_inside_window: riskyForRange.toString(),
      local_outside_window: outsideSum.toString()
    },
    reasons
  };
}

/**
 * Multi-workspace roll-up. Workspaces are computed independently and never
 * summed together by default (cross-workspace addition is a product decision
 * that requires explicit labelling, not an implicit side effect).
 */
function computeFusionSet({ officials = [], localRows = [], period = null } = {}) {
  const list = Array.isArray(officials) ? officials : [];
  const perWorkspace = list.map((official) => ({
    workspace_scope_key: official && official.workspace_scope_key ? official.workspace_scope_key : null,
    result: computeFusion({ official, localRows, period })
  }));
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
  isValidDate,
  computeFusion,
  computeFusionSet
};