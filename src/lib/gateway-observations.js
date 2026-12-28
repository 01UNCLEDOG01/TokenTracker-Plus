"use strict";

// These are *observations*, not billable usage. Neither gateway exposes a
// proven request identity shared with the native client (or the other gateway).
// Keep the aggregate in the same cursor generation as its consumed watermark,
// never in hourly.buckets, queue.jsonl, upload rows, pricing or rankings.
const GATEWAYS = ["agent2api", "magpie"];
const SCHEMA = 1;
const REASONS = ["tracked_client_unverified", "client_not_scanned", "unknown_client"];
const FIELDS = ["input_tokens", "cached_input_tokens", "cache_creation_input_tokens", "output_tokens"];

function emptyObservationState() {
  return { version: SCHEMA, gateways: {} };
}

function ensureGatewayObservationPolicy(cursors, now = new Date().toISOString(), { preserveLegacyHistory = true, legacyGatewayRisk = preserveLegacyHistory } = {}) {
  const prior = cursors.gatewayObservations;
  if (prior && prior.version !== SCHEMA) throw new Error("Unsupported gateway observation schema");
  if (Number.isFinite(Date.parse(prior?.policyStartedAt))) return false;
  cursors.gatewayObservations = { ...(prior || emptyObservationState()), policyStartedAt: now, preserveLegacyHistory, legacyGatewayRisk };
  return true;
}

function stageGatewayObservation(cursors, gateway, legacyBoundary, { newSegment = false } = {}) {
  const prior = cursors.gatewayObservations;
  if (prior && prior.version !== SCHEMA) throw new Error("Unsupported gateway observation schema");
  const state = { ...(prior || emptyObservationState()), gateways: { ...(prior?.gateways || {}) } };
  const previous = state.gateways[gateway];
  const entry = previous
    ? { ...previous, segments: [...previous.segments] }
    : { policyStartedAt: new Date().toISOString(), legacyBoundary, segments: [] };
  let segment = entry.segments.at(-1);
  if (!segment || newSegment) {
    segment = { overlapUnknown: newSegment, buckets: {}, invalidRecords: 0 };
    entry.segments.push(segment);
  } else {
    segment = { ...segment, buckets: { ...segment.buckets } };
    entry.segments[entry.segments.length - 1] = segment;
  }
  state.gateways[gateway] = entry;
  return { state, entry, segment };
}

function recordGatewayObservation(stage, bucketStart, reason, raw) {
  const { segment } = stage;
  if (!bucketStart || !REASONS.includes(reason) || !FIELDS.every((field) =>
    Number.isSafeInteger(raw[field]) && raw[field] >= 0)) {
    segment.invalidRecords += 1;
    return false;
  }
  const total = FIELDS.reduce((sum, field) => sum + raw[field], 0);
  if (!Number.isSafeInteger(total)) {
    segment.invalidRecords += 1;
    return false;
  }
  if (!total) return false;
  const key = `${bucketStart}|${reason}`;
  const bucket = { ...(segment.buckets[key] || { requests: 0, ...Object.fromEntries(FIELDS.map((field) => [field, 0])) }) };
  for (const field of FIELDS) bucket[field] += raw[field];
  bucket.requests += 1;
  if (![bucket.requests, ...FIELDS.map((field) => bucket[field])].every(Number.isSafeInteger) ||
      !Number.isSafeInteger(FIELDS.reduce((sum, field) => sum + bucket[field], 0))) {
    segment.invalidRecords += 1;
    return false;
  }
  segment.buckets[key] = bucket;
  return true;
}

function observationReason(clientSource, sourceAllowed) {
  if (!clientSource) return "unknown_client";
  // This flag describes a scan's scope, not a user's durable source settings.
  if (typeof sourceAllowed === "function" && !sourceAllowed(clientSource)) return "client_not_scanned";
  return "tracked_client_unverified";
}

function gatewayObservationView(cursors, dayInRange = () => true) {
  const state = cursors?.gatewayObservations;
  if (state && state.version !== SCHEMA) return { available: false, included_in_totals: false, gateways: [] };
  return {
    available: true,
    included_in_totals: false,
    legacy_usage_preserved: true,
    legacy_claude_repair_deferred: state?.legacyClaudeRepairDeferred === true,
    // Known native outputs are already part of normal usage, never added here.
    claude_output_only: Object.entries(state?.claudeOutputOnly || {}).reduce((sum, [start, row]) => {
      if (dayInRange(start)) { sum.requests += row.requests; sum.output_tokens += row.output_tokens; }
      return sum;
    }, { requests: 0, output_tokens: 0 }),
    claude_unattributed_output: Object.entries(state?.claudeOutputOnly || {}).reduce((sum, [start, row]) => {
      if (dayInRange(start)) {
        sum.requests += row.unattributed_requests || 0;
        sum.output_tokens += row.unattributed_output_tokens || 0;
      }
      return sum;
    }, { requests: 0, output_tokens: 0 }),
    gateways: GATEWAYS.map((gateway) => {
      const entry = state?.gateways?.[gateway];
      if (!entry) return { gateway, status: "not_observed", segments: [] };
      return {
        gateway,
        status: entry.status || "observed",
        policy_started_at: entry.policyStartedAt,
        observed_at: entry.observedAt || null,
        ...(gateway === "agent2api" ? { legacy_session_status: entry.legacySessionStatus || (entry.legacyBoundary > 0 ? "unverified" : "none") } : {}),
        segments: entry.segments.map((segment) => {
          const reasons = Object.fromEntries(REASONS.map((reason) => [reason, {
            requests: 0, ...Object.fromEntries(FIELDS.map((field) => [field, 0]))
          }]));
          for (const [key, row] of Object.entries(segment.buckets || {})) {
            const [start, reason] = key.split("|");
            if (!reasons[reason] || !dayInRange(start)) continue;
            for (const field of ["requests", ...FIELDS]) reasons[reason][field] += row[field] || 0;
          }
          return {
            overlap_unknown: segment.overlapUnknown === true,
            invalid_records: segment.invalidRecords || 0,
            reasons: Object.entries(reasons).filter(([, row]) => row.requests > 0).map(([reason, row]) => ({
              reason, ...row, observed_tokens: FIELDS.reduce((sum, field) => sum + row[field], 0)
            })),
          };
        }),
      };
    }),
  };
}

module.exports = { ensureGatewayObservationPolicy, stageGatewayObservation, recordGatewayObservation, observationReason, gatewayObservationView };
