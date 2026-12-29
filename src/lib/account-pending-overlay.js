"use strict";

// The signed-in dashboard reads `?account=1` and the local server answers with
// the cloud cross-device aggregate. That aggregate only knows what this device
// has already uploaded, so a device whose upload window is spent (free tier
// uploads once per UTC day - upstream TT #1132) shows a stale Today = 0 on
// every client until the next drain. The rows are on disk the whole time.
//
// This module folds the not-yet-uploaded delta of this device's own rows into
// the cloud payload:
//
//   shown = cloud + local(now) - local(at upload)
//
// The subtraction is what makes it safe for a row that was already uploaded and
// then grew locally (the queue is an append log: a later row for the same
// source|model|hour supersedes the earlier one, and only the DIFFERENCE is
// missing from the cloud). local-api.js decides *whether* the cloud's contents
// are known (cloudBaselineOffset watermark, no upload in flight) and reads the
// two row sets; this module only does the arithmetic and the payload fold.
//
// Nothing is uploaded: this rewrites the response on its way out.
//
// Deliberate deviations from upstream's implementation, each because this fork
// already has the semantics in a different place:
//   - Account-level sources (cursor, trae-cn) get no overlay: their truth is
//     per-account and deduped across devices (account-usage-dedup.js), so this
//     device's rows are already represented cloud-side.
//   - Qoder CN and Qoder international carry their own dedicated folds into the
//     same payload (applyAccountViewQoderMerge / applyAccountViewQoderIntlMerge,
//     called from local-api.js), so overlaying them here would count twice.
//   - Provider-reported money is NOT dropped: computeRowCost already prefers an
//     authoritative row cost, and the delta of a provider-reported row is the
//     same kind of number, so re-pricing it locally would disagree with the
//     cloud's own pricing of the uploaded part.

const { isAccountLevelSource, isOfficialSupplementSource } = require("./source-metadata");
const { applyAccountViewRowsMerge } = require("./qoder-cn-account-merge");

const TOKEN_FIELDS = [
  "total_tokens",
  "billable_total_tokens",
  "input_tokens",
  "output_tokens",
  "cached_input_tokens",
  "cache_creation_input_tokens",
  "reasoning_output_tokens",
  "priority_input_tokens",
  "priority_cached_input_tokens",
  "priority_cache_creation_input_tokens",
  "priority_output_tokens",
  "priority_reasoning_output_tokens",
];

const DEDICATED_FOLD_SOURCES = new Set(["qoder", "qoder-cn"]);

function num(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function isOverlaySource(source) {
  const normalized = String(source || "").trim().toLowerCase();
  if (!normalized) return false;
  // P0 OpenAI double-count (2026-12-21): the official-supplement upload row is
  // account/space-level truth owned by the cloud ledger. Folding an un-uploaded
  // revision into a cloud payload that already holds the previous revision of
  // the same day would add both (old + new) instead of superseding.
  if (isOfficialSupplementSource(normalized)) return false;
  return !isAccountLevelSource(normalized) && !DEDICATED_FOLD_SOURCES.has(normalized);
}

/**
 * `now` minus `atUpload`, per row key, over the union of token fields.
 *
 * Both arguments are folded row maps ({ key -> row }) built with the live
 * queue reader's own key and supersede rules - see readQueueRows in local-api.js.
 * A key whose fields all cancel out is dropped, so an untouched queue yields an
 * empty list and the caller can skip the payload rewrite entirely.
 */
function buildPendingDeltaRows(now, atUpload) {
  const out = [];
  for (const [key, nowRow] of now) {
    if (!isOverlaySource(nowRow?.source)) continue;
    const uploadedRow = atUpload?.get(key);
    const delta = {};
    let changed = false;
    for (const field of TOKEN_FIELDS) {
      const before = num(uploadedRow?.[field]);
      const after = num(nowRow[field]);
      delta[field] = after - before;
      if (delta[field] !== 0) changed = true;
    }
    if (!changed) continue;
    // total_cost_usd travels as the difference for the same reason the token
    // fields do: the cloud already holds the uploaded part of the bill.
    const deltaCost = num(nowRow.total_cost_usd) - num(uploadedRow?.total_cost_usd);
    out.push({
      source: nowRow.source,
      model: nowRow.model,
      hour_start: nowRow.hour_start,
      ...delta,
      total_cost_usd: deltaCost,
    });
  }
  return out;
}

/**
 * Mutate a cloud account-view payload in place, adding this device's
 * not-yet-uploaded usage. Never throws: an unrecognised shape is untouched.
 */
function applyAccountViewPendingOverlay(usageSlug, payload, { now, atUpload, searchParams, offsetMinutes = 480 } = {}) {
  try {
    if (!payload || typeof payload !== "object") return payload;
    if (!(now instanceof Map) || !(atUpload instanceof Map)) return payload;
    const rows = buildPendingDeltaRows(now, atUpload);
    if (rows.length === 0) return payload;
    return applyAccountViewRowsMerge(usageSlug, payload, { rows, searchParams, offsetMinutes });
  } catch (_error) {
    return payload;
  }
}

module.exports = {
  TOKEN_FIELDS,
  buildPendingDeltaRows,
  applyAccountViewPendingOverlay,
  isOverlaySource,
};
