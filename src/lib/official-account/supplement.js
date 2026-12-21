'use strict';

/**
 * TT-OAI-V4 W01: official supplement (官方补充量).
 *
 * Product goal (总控 2026-12-19 裁定): the OpenAI official account ledger is
 * collected so that usage which the local scanner can never see — web/cloud
 * tasks, other devices, and clients such as Dot that draw on the same ChatGPT
 * allowance — can be ADDED to the home "累计 Token" total. It is not a fusion
 * of every AI tool into one canonical ledger.
 *
 * The number this module produces is:
 *
 *     supplement = Σ_day max(0, official_day − local_overlap_day)
 *
 * where `official_day` comes from the official daily buckets and
 * `local_overlap_day` is the local Codex usage on that UTC day that could
 * possibly be part of the same account ledger. Subtracting per day (not in
 * aggregate) is what makes the result explainable: a day the official ledger
 * already covers is never paid twice, and a day the official ledger covers far
 * more than this machine does contributes exactly the residual.
 *
 * Invariants (enforced, not assumed):
 *   - a pure derived view: neither ledger is written, no session/model/device/
 *     cost record is fabricated;
 *   - fail closed — an untrusted official snapshot or an unreadable local
 *     ledger yields `status: 'unavailable'` with `supplement_tokens: null`,
 *     never 0 (0 would assert "nothing to add");
 *   - `supplement ≤ official lifetime` and `supplement ≥ 0` by construction;
 *   - a day where local usage exceeds the official bucket contributes 0, never
 *     a negative amount, and is counted as over-deducted so the UI can show it;
 *   - identity/coverage caveats never raise the number, they only lower its
 *     precision label.
 */

const SUPPLEMENT_SCHEMA_VERSION = 'official-account-supplement/v1';
const SUPPLEMENT_ALGORITHM_VERSION = 'official-account-supplement-algorithm/v1';

/**
 * Local components that can be part of the SAME official account ledger.
 * Everything else is left out of the deduction:
 *   - `local_codex_other_account` / `local_codex_third_party` are proven NOT to
 *     belong to this ledger, so deducting them would understate real usage;
 *   - `local_other_tools` is a different provider family the official ledger
 *     does not measure (deducting it would silently erase non-Codex usage).
 */
const OVERLAP_COMPONENTS = Object.freeze([
  'local_codex_first_party_bound',
  'local_codex_first_party_unbound',
  'local_codex_proxy_unverified',
  'local_codex_unknown'
]);

const NON_OVERLAP_COMPONENTS = Object.freeze([
  'local_codex_other_account',
  'local_codex_third_party',
  'local_other_tools'
]);

const PRECISION_LEVELS = Object.freeze({
  VERIFIED: 'verified',
  CONSERVATIVE: 'conservative',
  DEGRADED: 'degraded'
});

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function isIsoDate(value) {
  if (typeof value !== 'string' || !DATE_RE.test(value)) return false;
  const ms = Date.parse(`${value}T00:00:00Z`);
  if (!Number.isFinite(ms)) return false;
  return new Date(ms).toISOString().slice(0, 10) === value;
}

function toBigInt(value) {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null;
    return BigInt(Math.trunc(value));
  }
  if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) return BigInt(value.trim());
  return null;
}

function normalizeOfficial(official) {
  if (!official || typeof official !== 'object') return null;
  const rawDaily = Array.isArray(official.daily) ? official.daily : [];
  const daily = [];
  for (const bucket of rawDaily) {
    if (!bucket || !isIsoDate(bucket.date)) return { invalid: 'official_daily_invalid' };
    const tokens = toBigInt(bucket.tokens);
    if (tokens === null || tokens < 0n) return { invalid: 'official_daily_invalid' };
    daily.push({ date: bucket.date, tokens });
  }
  daily.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  const lifetime = official.lifetime_tokens === null || official.lifetime_tokens === undefined
    ? null
    : toBigInt(official.lifetime_tokens);
  return {
    workspaceScopeKey: official.workspace_scope_key || null,
    // P0 OpenAI double-count (2026-12-21): non-personal space fingerprint
    // (16 hex chars, derived from the observed workspace alias + backend origin;
    // identical across installs of one space, unlike the installation-bound
    // workspace_scope_key). It lets the cloud dedupe the account/space-level
    // supplement across devices WITHOUT trusting date/model/token equality.
    observedScopeHash: typeof official.observed_scope_hash === 'string'
      && /^[0-9a-f]{8,64}$/i.test(official.observed_scope_hash.trim())
      ? official.observed_scope_hash.trim().toLowerCase()
      : null,
    accountAlias: official.account_alias || null,
    trustState: official.trust_state || null,
    timezoneStatus: official.timezone_status || 'unknown',
    dateAlignment: official.date_alignment || 'unverified',
    identityStability: official.identity_stability || null,
    mergeBlockedReason: official.merge_blocked_reason || null,
    planType: official.plan_type || null,
    historyWindowGuaranteed: official.history_window_guaranteed === true
      ? true
      : official.history_window_guaranteed === false
        ? false
        : null,
    missingDaysWithinWindow: typeof official.missing_days_within_window === 'number'
      && Number.isInteger(official.missing_days_within_window)
      && official.missing_days_within_window >= 0
      ? official.missing_days_within_window
      : (typeof official.missing_days_within_window === 'string'
        && /^\d+$/.test(official.missing_days_within_window)
        ? Number(official.missing_days_within_window)
        : null),
    windowStart: official.window_start || (daily[0] ? daily[0].date : null),
    windowEnd: official.window_end || (daily.length ? daily[daily.length - 1].date : null),
    stale: official.stale === true,
    pendingRevision: Boolean(official.revision && official.revision.pending_confirmation),
    // W03-A: when this official snapshot was captured; tells the cloud which
    // revision of a space-day official bucket is newer (revised down/up/withdrawn).
    capturedAt: typeof official.captured_at === 'string' && official.captured_at.trim()
      ? official.captured_at.trim()
      : null,
    daily,
    lifetime
  };
}

function unavailable(reason, extra = {}) {
  return {
    schema_version: SUPPLEMENT_SCHEMA_VERSION,
    algorithm_version: SUPPLEMENT_ALGORITHM_VERSION,
    status: 'unavailable',
    workspace_scope_key: null,
    official_total_tokens: null,
    official_window: { from: null, to: null },
    local_overlap_tokens: null,
    supplement_tokens: null,
    days: [],
    days_with_official: 0,
    days_local_exceeds_official: 0,
    excluded_local: { other_account: null, third_party: null, other_tools: null },
    precision: null,
    dedupe_rule: 'per_day_floor',
    reasons: [reason],
    ...extra
  };
}

function availabilityProblem(official) {
  if (!official) return 'official_ledger_unavailable';
  if (official.invalid) return official.invalid;
  if (official.trustState !== 'verified_official') return 'official_trust_state_not_verified';
  if (!official.workspaceScopeKey) return 'official_workspace_identity_missing';
  if (!official.windowStart || !official.windowEnd) return 'official_window_missing';
  if (official.daily.length === 0) return 'official_daily_buckets_missing';
  if (official.lifetime === null) return 'official_lifetime_tokens_missing';
  let sum = 0n;
  for (const bucket of official.daily) sum += bucket.tokens;
  if (sum !== official.lifetime) return 'official_lifetime_mismatch_daily_sum';
  if (official.historyWindowGuaranteed === null) return 'official_history_window_guarantee_metadata_missing';
  if (official.missingDaysWithinWindow === null) return 'official_missing_days_metadata_missing';
  if (official.pendingRevision) return 'official_revision_pending_confirmation';
  return null;
}

/**
 * Bucket the local fusion rows into per-UTC-day amounts.
 * Rows carrying an unknown component are ignored rather than guessed at.
 */
function bucketLocalRows(localRows) {
  const overlap = new Map();
  const excluded = { other_account: 0n, third_party: 0n, other_tools: 0n };
  let unknownRows = 0;
  for (const row of localRows) {
    if (!row || typeof row !== 'object') continue;
    const date = isIsoDate(row.date) ? row.date : null;
    const component = typeof row.component === 'string' ? row.component : null;
    if (!date || !component) {
      unknownRows += 1;
      continue;
    }
    const tokens = toBigInt(row.tokens);
    if (tokens === null || tokens < 0n) {
      unknownRows += 1;
      continue;
    }
    if (OVERLAP_COMPONENTS.includes(component)) {
      overlap.set(date, (overlap.get(date) || 0n) + tokens);
    } else if (component === 'local_codex_other_account') {
      excluded.other_account += tokens;
    } else if (component === 'local_codex_third_party') {
      excluded.third_party += tokens;
    } else if (component === 'local_other_tools') {
      excluded.other_tools += tokens;
    } else {
      unknownRows += 1;
    }
  }
  return { overlap, excluded, unknownRows };
}

function precisionOf(official, { daysLocalExceedsOfficial, localOverlapTotal }) {
  const caveats = [];
  const timezoneVerified = official.timezoneStatus === 'utc_verified'
    || official.timezoneStatus === 'verified'
    || official.timezoneStatus === 'verified_utc';
  if (!timezoneVerified) caveats.push('official_day_boundary_unverified');
  if (official.dateAlignment !== 'verified') caveats.push('official_date_alignment_unverified');
  if (official.historyWindowGuaranteed !== true) caveats.push('official_history_window_not_guaranteed');
  if (official.missingDaysWithinWindow > 0) caveats.push('official_missing_days_within_window');
  if (official.identityStability !== 'verified') caveats.push('official_identity_stability_unverified');
  if (official.mergeBlockedReason) caveats.push(`official_merge_blocked:${official.mergeBlockedReason}`);
  if (official.stale) caveats.push('official_snapshot_stale');
  if (daysLocalExceedsOfficial > 0) caveats.push('local_exceeds_official_on_some_days');
  if (localOverlapTotal > official.lifetime) caveats.push('local_overlap_exceeds_official_total');

  let level = PRECISION_LEVELS.CONSERVATIVE;
  if (caveats.length === 0) level = PRECISION_LEVELS.VERIFIED;
  if (localOverlapTotal > official.lifetime) level = PRECISION_LEVELS.DEGRADED;
  return { level, caveats };
}

/**
 * Compute the official-only supplement for ONE official workspace scope.
 *
 * @param {object} input
 * @param {object} [input.official]   official fusion input (buildOfficialFusionInput shape)
 * @param {Array}  [input.localRows]  [{ date, component, tokens }] from the local fusion rows
 */
function computeOfficialSupplement({ official = null, localRows = null } = {}) {
  const normalized = normalizeOfficial(official);
  const problem = availabilityProblem(normalized);
  if (problem) {
    return unavailable(problem, {
      workspace_scope_key: normalized && !normalized.invalid ? normalized.workspaceScopeKey : null
    });
  }
  if (!Array.isArray(localRows)) {
    // An unreadable local ledger is NOT evidence of "no local usage": adding the
    // whole official total would double count. Fail closed instead.
    return unavailable('local_ledger_unavailable', {
      workspace_scope_key: normalized.workspaceScopeKey,
      official_total_tokens: normalized.lifetime.toString(),
      official_window: { from: normalized.windowStart, to: normalized.windowEnd }
    });
  }

  const { overlap, excluded, unknownRows } = bucketLocalRows(localRows);
  const days = [];
  let supplementTotal = 0n;
  let overlapTotal = 0n;
  let localExceeds = 0;
  for (const bucket of normalized.daily) {
    const localDay = overlap.get(bucket.date) || 0n;
    overlapTotal += localDay;
    const residual = bucket.tokens - localDay;
    const daySupplement = residual > 0n ? residual : 0n;
    if (residual < 0n) localExceeds += 1;
    supplementTotal += daySupplement;
    days.push({
      date: bucket.date,
      official_tokens: bucket.tokens.toString(),
      local_overlap_tokens: localDay.toString(),
      supplement_tokens: daySupplement.toString()
    });
  }

  const precision = precisionOf(normalized, {
    daysLocalExceedsOfficial: localExceeds,
    localOverlapTotal: overlapTotal
  });
  const reasons = [...precision.caveats];
  if (unknownRows > 0) reasons.push('local_rows_with_unknown_component_ignored');

  return {
    schema_version: SUPPLEMENT_SCHEMA_VERSION,
    algorithm_version: SUPPLEMENT_ALGORITHM_VERSION,
    status: 'computed',
    workspace_scope_key: normalized.workspaceScopeKey,
    observed_scope_hash: normalized.observedScopeHash,
    observed_at: normalized.capturedAt || null,
    account_alias: normalized.accountAlias,
    plan_type: normalized.planType,
    official_total_tokens: normalized.lifetime.toString(),
    official_window: { from: normalized.windowStart, to: normalized.windowEnd },
    local_overlap_tokens: overlapTotal.toString(),
    supplement_tokens: supplementTotal.toString(),
    days,
    days_with_official: normalized.daily.length,
    days_local_exceeds_official: localExceeds,
    excluded_local: {
      other_account: excluded.other_account.toString(),
      third_party: excluded.third_party.toString(),
      other_tools: excluded.other_tools.toString()
    },
    precision,
    dedupe_rule: 'per_day_floor',
    formula: 'sum(max(0, official_day - local_codex_overlap_day))',
    reasons
  };
}

/**
 * Sum the supplement that falls inside an inclusive local-date range.
 * Returns `null` when the range cannot be evaluated (unavailable supplement).
 */
function sumSupplementForRange(supplement, from, to) {
  if (!supplement || supplement.status !== 'computed' || !Array.isArray(supplement.days)) return null;
  let total = 0n;
  for (const day of supplement.days) {
    if (from && day.date < from) continue;
    if (to && day.date > to) continue;
    total += toBigInt(day.supplement_tokens) || 0n;
  }
  return total.toString();
}

module.exports = {
  SUPPLEMENT_SCHEMA_VERSION,
  SUPPLEMENT_ALGORITHM_VERSION,
  OVERLAP_COMPONENTS,
  NON_OVERLAP_COMPONENTS,
  PRECISION_LEVELS,
  computeOfficialSupplement,
  sumSupplementForRange
};
