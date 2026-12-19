'use strict';

/**
 * TT-OAI-V4 W08: official day-bucket boundary probe.
 *
 * The Codex app-server reports account usage as a list of dated buckets but does
 * NOT publish the boundary it used (`official_timezone_status: unknown`). Two
 * consequences:
 *
 *   1. `supplement.js` must pick one basis. It uses the bucket date as-is and
 *      labels it `day_basis: 'official_utc_day'` — a declared assumption, not a
 *      verified fact.
 *   2. Nobody may "fix" the boundary by shifting buckets, spreading a missing
 *      day across neighbours, or inventing hourly detail. Those would be new
 *      numbers with no evidence behind them.
 *
 * What IS legitimate is measurement: bucket the *local* hourly ledger under
 * several candidate boundaries and report how well each one explains the
 * official buckets. This module is read-only and only produces diagnostics. It
 * never rewrites a bucket and never changes a reported total.
 *
 * A better fit is evidence of a boundary mismatch, not proof of the exact
 * boundary: local coverage is never the whole account (web/cloud/Dot usage is
 * missing locally), so the official bucket can legitimately exceed the local
 * day under the CORRECT boundary too.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function isDayKey(value) {
  return typeof value === 'string' && DATE_RE.test(value)
    && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;
}

function toNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

/**
 * Shift an instant and return the calendar date it falls on under `offsetMin`.
 * Only the date is used, so DST-free offsets are assumed (the probe is a
 * diagnostic, not a timezone database).
 */
function dayKeyAtOffset(iso, offsetMin) {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms + offsetMin * 60 * 1000).toISOString().slice(0, 10);
}

function bucketLocal(localRows, offsetMin) {
  const out = new Map();
  for (const row of Array.isArray(localRows) ? localRows : []) {
    if (!row) continue;
    const day = dayKeyAtOffset(row.hour_start || row.hourStart, offsetMin);
    if (!day) continue;
    const tokens = toNumber(row.total_tokens != null ? row.total_tokens : row.tokens);
    if (tokens <= 0) continue;
    out.set(day, (out.get(day) || 0) + tokens);
  }
  return out;
}

/**
 * @param {object} input
 * @param {Array}  input.officialDays  [{ date, tokens }] official buckets
 * @param {Array}  input.localRows     [{ hour_start, total_tokens }] local hourly rows
 * @param {Array}  [input.offsets]     candidate offsets in minutes
 */
function probeDayBoundary({ officialDays = [], localRows = [], offsets = [0, 480, 540] } = {}) {
  const official = new Map();
  for (const bucket of officialDays) {
    if (!bucket || !isDayKey(bucket.date)) continue;
    official.set(bucket.date, toNumber(bucket.tokens));
  }
  const dates = [...official.keys()].sort();
  if (dates.length === 0) return { status: 'no_official_days', offsets: [] };
  const windowFrom = dates[0];
  const windowTo = dates[dates.length - 1];
  const officialTotal = dates.reduce((sum, d) => sum + official.get(d), 0);

  const candidates = [];
  for (const offsetMin of offsets) {
    const local = bucketLocal(localRows, offsetMin);
    let overlap = 0;
    let residual = 0;
    let daysLocalExceeds = 0;
    let daysWithLocalOnly = 0;
    let daysWithOfficialOnly = 0;
    const days = [];
    for (const date of dates) {
      const off = official.get(date) || 0;
      const loc = local.get(date) || 0;
      const dayResidual = Math.max(0, off - loc);
      overlap += Math.min(off, loc);
      residual += dayResidual;
      if (loc > off) daysLocalExceeds += 1;
      if (loc === 0) daysWithOfficialOnly += 1;
      days.push({ date, official: off, local: loc, residual: dayResidual });
    }
    for (const date of local.keys()) {
      if (date >= windowFrom && date <= windowTo && !official.has(date)) daysWithLocalOnly += 1;
    }
    candidates.push({
      offset_minutes: offsetMin,
      local_overlap_tokens: overlap,
      residual_tokens: residual,
      days_local_exceeds_official: daysLocalExceeds,
      days_official_without_local: daysWithOfficialOnly,
      days_local_without_official: daysWithLocalOnly,
      coverage_ratio: officialTotal > 0 ? overlap / officialTotal : null,
      days
    });
  }

  // Rank by "how well does this boundary explain the official buckets" without
  // ever claiming the winner is the real boundary: fewer over-deductions and a
  // larger explained share both point the same way.
  const ranked = candidates
    .slice()
    .sort((a, b) => (a.days_local_exceeds_official - b.days_local_exceeds_official)
      || (b.coverage_ratio - a.coverage_ratio));
  return {
    status: 'probed',
    window: { from: windowFrom, to: windowTo },
    official_total_tokens: officialTotal,
    official_day_count: dates.length,
    candidates,
    best_fit_offset_minutes: ranked.length ? ranked[0].offset_minutes : null,
    verdict: 'diagnostic_only',
    notes: [
      'official_bucket_boundary_not_published_by_source',
      'local_coverage_is_partial_so_an_exact_fit_is_not_expected',
      'no_bucket_is_shifted_and_no_total_is_rewritten'
    ]
  };
}

module.exports = {
  probeDayBoundary,
  dayKeyAtOffset,
  bucketLocal
};
