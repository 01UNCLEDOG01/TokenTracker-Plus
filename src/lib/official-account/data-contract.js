'use strict';

/**
 * TT-OAI-V2 W04: unified data contract for fusion-aware statistics views.
 *
 * The official ledger only provides date buckets and a lifetime total. It has
 * no model, device, session, request, cost or workspace-level breakdown, so
 * those views can never attribute official tokens. This module states, per
 * view, which basis is authoritative today, so every page reports the same
 * answer instead of silently mixing bases.
 */

const FUSION_CONTRACT_SCHEMA_VERSION = 'official-account-fusion-contract/v1';

// Dimensions the official account/usage/read source cannot supply.
const OFFICIAL_UNAVAILABLE_DIMENSIONS = Object.freeze([
  'hour',
  'model',
  'device',
  'session',
  'request',
  'project',
  'cost',
  'workspace_breakdown'
]);

// Views whose data basis is fully determined by the (read-only) fusion preview
// only when the fused total itself is exact. Until then they stay on the local
// ledger plus the explicitly separated fusion range.
const VIEWS = Object.freeze({
  today: { period: 'today', fusion_capable: true },
  last_7_days: { period: '7d', fusion_capable: true },
  last_30_days: { period: '30d', fusion_capable: true },
  lifetime: { period: 'lifetime', fusion_capable: true },
  trend: { period: 'daily', fusion_capable: false, reason: 'official_daily_buckets_not_merged_into_trend' },
  heatmap: { period: 'hourly', fusion_capable: false, reason: 'official_has_no_hourly_dimension' },
  model_breakdown: { period: 'lifetime', fusion_capable: false, reason: 'official_has_no_model_dimension' },
  leaderboard: { period: 'lifetime', fusion_capable: false, reason: 'official_has_no_session_or_device_dimension' },
  achievements: { period: 'lifetime', fusion_capable: false, reason: 'official_has_no_session_or_model_dimension' },
  cloud_summary: { period: 'lifetime', fusion_capable: false, reason: 'remote_official_payload_not_fused' }
});

/**
 * @param {object|null} fusion result from computeFusion (or null when no
 *        official workspace is bound).
 * @param {{evaluatedPeriod?: string|null}} [options] period the fusion result
 *        was computed for; null means all-time / lifetime.
 */
function buildFusionDataContract(fusion, { evaluatedPeriod = null } = {}) {
  const exact = Boolean(fusion && fusion.status === 'exact' && fusion.official_included === true);
  const range = Boolean(
    fusion
    && fusion.official_included === true
    && fusion.lower_bound_tokens != null
    && fusion.upper_bound_tokens != null
  );
  const exactPeriod = exact ? (evaluatedPeriod || 'lifetime') : null;
  const views = {};
  for (const [name, def] of Object.entries(VIEWS)) {
    let basis = 'local_ledger';
    let reason = def.reason || null;
    if (def.fusion_capable) {
      if (exact && def.period === exactPeriod) {
        basis = 'fused_exact';
        reason = 'fusion_exact_for_evaluated_period';
      } else if (exact) {
        basis = 'local_ledger_with_separate_fusion_exact';
        reason = `fusion_exact_evaluated_for_${exactPeriod}_only`;
      } else if (range) {
        basis = 'local_ledger_with_separate_fusion_range';
        reason = 'fusion_not_exact';
      } else {
        basis = 'local_ledger_with_independent_official_ledger';
        reason = 'fusion_unavailable';
      }
    }
    views[name] = {
      basis,
      official_included_in_view: basis === 'fused_exact',
      fusion_applied: basis === 'fused_exact',
      reason
    };
  }
  return {
    schema_version: FUSION_CONTRACT_SCHEMA_VERSION,
    fusion_status: fusion ? fusion.status || null : null,
    evaluated_period: exactPeriod,
    official_attribution_dimensions: Object.fromEntries(
      OFFICIAL_UNAVAILABLE_DIMENSIONS.map((d) => [d, false])
    ),
    views
  };
}

/**
 * Contract for existing local statistics endpoints. These endpoints never
 * merge official activity; they remain on the local ledger while the official
 * ledger is presented separately. Keeping this stable (independent of the
 * official service state) preserves the W06 isolation guarantee that enabling
 * or syncing official activity never changes an existing stats response.
 */
function buildLocalStatisticsDataContract() {
  return {
    ...buildFusionDataContract(null),
    statistics_scope: 'local_ledger_only'
  };
}

module.exports = {
  FUSION_CONTRACT_SCHEMA_VERSION,
  OFFICIAL_UNAVAILABLE_DIMENSIONS,
  VIEWS,
  buildFusionDataContract,
  buildLocalStatisticsDataContract
};