"use strict";
// E3-C follow-up C5: pure repair-planning and row-shaping helpers extracted from
// src/commands/sync.js. Function bodies are byte-identical to the frozen
// first-stage baseline; only module imports were added.
const { bucketKey, codexSessionIdFromPath, toUtcHalfHourStart } = require("../rollout");
const { isCodexSessionCursorPath } = require("../cursor-store");
const {
  normalizeGrokRepairModel,
  normalizeGrokRepairNumber,
  toGrokRepairHalfHourStart,
  estimateGrokRepairTotals,
  addGrokRepairTotals,
} = require("./helpers");

function buildGrokRepairRowsFromSnapshots(sessionSnapshots) {
  if (!sessionSnapshots || typeof sessionSnapshots !== "object") return [];

  const buckets = new Map();
  for (const snapshot of Object.values(sessionSnapshots)) {
    if (!snapshot || typeof snapshot !== "object") continue;
    const totalTokens = Math.trunc(normalizeGrokRepairNumber(snapshot.totalTokens));
    if (totalTokens <= 0) continue;

    const hourStart = toGrokRepairHalfHourStart(
      snapshot.lastEventTimestamp || snapshot.updatedAt,
    );
    if (!hourStart) continue;

    const model = normalizeGrokRepairModel(snapshot.model);
    const key = bucketKey("grok", model, hourStart);
    let totals = buckets.get(key);
    if (!totals) {
      totals = {
        source: "grok",
        model,
        hour_start: hourStart,
        input_tokens: 0,
        cached_input_tokens: 0,
        cache_creation_input_tokens: 0,
        output_tokens: 0,
        reasoning_output_tokens: 0,
        total_tokens: 0,
        billable_total_tokens: 0,
        conversation_count: 0,
      };
      buckets.set(key, totals);
    }
    addGrokRepairTotals(
      totals,
      estimateGrokRepairTotals(totalTokens, snapshot.messageCount),
    );
  }

  return Array.from(buckets.values()).sort((a, b) => {
    const timeCompare = a.hour_start.localeCompare(b.hour_start);
    return timeCompare || a.model.localeCompare(b.model);
  });
}

function serializeGrokRepairRow(row) {
  return JSON.stringify({
    source: "grok",
    model: normalizeGrokRepairModel(row.model),
    hour_start: row.hour_start,
    input_tokens: row.input_tokens || 0,
    cached_input_tokens: row.cached_input_tokens || 0,
    cache_creation_input_tokens: row.cache_creation_input_tokens || 0,
    output_tokens: row.output_tokens || 0,
    reasoning_output_tokens: row.reasoning_output_tokens || 0,
    total_tokens: row.total_tokens || 0,
    billable_total_tokens: row.billable_total_tokens || 0,
    conversation_count: row.conversation_count || 0,
  });
}

function zcodeHourStartMs(hourStart) {
  if (typeof hourStart !== "string" || !hourStart.trim()) return null;
  const ms = Date.parse(hourStart);
  return Number.isFinite(ms) ? ms : null;
}

function zcodeHourFromMainBucketKey(key) {
  if (typeof key !== "string" || !key.startsWith("zcode|")) return null;
  const parts = key.split("|");
  return parts.length >= 3 ? parts.slice(2).join("|") : null;
}

function zcodeHourFromProjectBucketKey(key) {
  if (typeof key !== "string") return null;
  const marker = "|zcode|";
  const idx = key.indexOf(marker);
  if (idx < 0) return null;
  const hour = key.slice(idx + marker.length);
  return hour || null;
}

function zcodeHourFromGroupQueuedKey(key) {
  if (typeof key !== "string" || !key.startsWith("zcode|")) return null;
  return key.slice("zcode|".length) || null;
}

function zcodeHourIsPreWindow(hourStart, preserveBeforeMs) {
  if (!Number.isFinite(preserveBeforeMs)) return false;
  const hourMs = zcodeHourStartMs(hourStart);
  return hourMs != null && hourMs < preserveBeforeMs;
}

function zcodePreserveBeforeMsFromFloor(floorMs) {
  if (!Number.isFinite(floorMs)) return null;
  const iso = toUtcHalfHourStart(floorMs);
  const ms = iso ? Date.parse(iso) : floorMs;
  return Number.isFinite(ms) ? ms : null;
}

function zcodeRowTotals(row) {
  return {
    input_tokens: Number(row?.input_tokens) || 0,
    cached_input_tokens: Number(row?.cached_input_tokens) || 0,
    cache_creation_input_tokens: Number(row?.cache_creation_input_tokens) || 0,
    output_tokens: Number(row?.output_tokens) || 0,
    reasoning_output_tokens: Number(row?.reasoning_output_tokens) || 0,
    total_tokens: Number(row?.total_tokens) || 0,
    conversation_count: Number(row?.conversation_count) || 0,
  };
}

function zcodeTotalsDominate(candidate, baseline) {
  if (!candidate) return false;
  if (!baseline) return (candidate.total_tokens || 0) > 0;
  return (candidate.total_tokens || 0) > (baseline.total_tokens || 0);
}

function codexLegacyUnknownHours(hourlyState) {
  const buckets = hourlyState?.buckets;
  if (!buckets || typeof buckets !== "object") return new Set();
  const modelsByHour = new Map();
  for (const key of Object.keys(buckets)) {
    if (!buckets[key]?.totals) continue;
    const parts = String(key).split("|");
    if (parts[0] !== "codex") continue;
    const hourStart = parts.slice(2).join("|");
    if (!hourStart) continue;
    let models = modelsByHour.get(hourStart);
    if (!models) {
      models = new Set();
      modelsByHour.set(hourStart, models);
    }
    models.add(parts[1]);
  }
  const legacy = new Set();
  for (const [hourStart, models] of modelsByHour) {
    if (models.size === 1 && models.has("unknown")) legacy.add(hourStart);
  }
  return legacy;
}

const CODEX_UNKNOWN_DUP_FIELDS = [
  "input_tokens",
  "cached_input_tokens",
  "cache_creation_input_tokens",
  "output_tokens",
  "reasoning_output_tokens",
  "total_tokens",
  "conversation_count",
];

function planCodexLegacyUnknownRetractions(legacyHours, rowsByHour) {
  const retract = [];
  for (const hourStart of legacyHours) {
    const rows = rowsByHour.get(hourStart);
    if (!rows) continue;
    const unknown = rows.get("unknown");
    if (!unknown || (Number(unknown.total_tokens) || 0) <= 0) continue;
    const models = [...rows.entries()].filter(
      ([model, row]) => model !== "unknown" && (Number(row?.total_tokens) || 0) > 0,
    );
    if (models.length === 0) continue;
    const sum = {};
    for (const field of CODEX_UNKNOWN_DUP_FIELDS) {
      sum[field] = models.reduce((total, [, row]) => total + (Number(row?.[field]) || 0), 0);
    }
    const matchesSum = CODEX_UNKNOWN_DUP_FIELDS.every(
      (field) => (Number(unknown[field]) || 0) === sum[field],
    );
    const matchesSingle = models.some(([, row]) => CODEX_UNKNOWN_DUP_FIELDS.every(
      (field) => (Number(unknown[field]) || 0) === (Number(row?.[field]) || 0),
    ));
    if (matchesSum || matchesSingle) retract.push(hourStart);
  }
  return retract;
}

function codebuddyUsageRowKey(row) {
  if (!row || row.source !== "codebuddy") return null;
  const model = typeof row.model === "string" && row.model ? row.model : "unknown";
  const hourStart = typeof row.hour_start === "string" && row.hour_start ? row.hour_start : null;
  return hourStart ? bucketKey("codebuddy", model, hourStart) : null;
}

function codebuddyZeroUsageRow(model, hourStart) {
  return {
    source: "codebuddy",
    model: model || "unknown",
    hour_start: hourStart,
    input_tokens: 0,
    cached_input_tokens: 0,
    cache_creation_input_tokens: 0,
    output_tokens: 0,
    reasoning_output_tokens: 0,
    total_tokens: 0,
    billable_total_tokens: 0,
    conversation_count: 0,
  };
}

function isWorkbuddyFamilySource(value) {
  return value === "workbuddy" || value === "workbuddy-ai";
}

function isWorkbuddyFamilyBucketKey(key) {
  return isWorkbuddyFamilySource(String(key || "").split("|")[0]);
}

function isCodexHistoryCovered(cursors, rolloutFiles) {
  const scannedPaths = new Set();
  const scannedSessionIds = new Set();
  for (const entry of Array.isArray(rolloutFiles) ? rolloutFiles : []) {
    const fp = typeof entry === "string" ? entry : entry?.path;
    const src = typeof entry === "string" ? "codex" : String(entry?.source || "codex");
    if (!fp || src !== "codex") continue;
    scannedPaths.add(fp);
    const id = codexSessionIdFromPath(fp);
    if (id) scannedSessionIds.add(id);
  }
  if (!cursors.files || typeof cursors.files !== "object") return true;
  for (const fp of Object.keys(cursors.files)) {
    if (!isCodexSessionCursorPath(fp)) continue;
    if (scannedPaths.has(fp)) continue;
    const id = codexSessionIdFromPath(fp);
    if (id && scannedSessionIds.has(id)) continue;
    return false;
  }
  return true;
}

module.exports = {
  codexLegacyUnknownHours,
  planCodexLegacyUnknownRetractions,
  isCodexHistoryCovered,
  zcodeHourStartMs,
  zcodeHourFromMainBucketKey,
  zcodeHourFromProjectBucketKey,
  zcodeHourFromGroupQueuedKey,
  zcodePreserveBeforeMsFromFloor,
  zcodeHourIsPreWindow,
  zcodeTotalsDominate,
  zcodeRowTotals,
  codebuddyZeroUsageRow,
  codebuddyUsageRowKey,
  isWorkbuddyFamilySource,
  isWorkbuddyFamilyBucketKey,
  buildGrokRepairRowsFromSnapshots,
  serializeGrokRepairRow,
  CODEX_UNKNOWN_DUP_FIELDS,
};
