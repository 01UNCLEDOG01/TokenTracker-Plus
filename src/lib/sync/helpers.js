"use strict";
// E3-C Batch 1: pure sync helpers and queue/state projection helpers extracted
// from src/commands/sync.js. Function bodies are byte-identical to the baseline.
const { streamQueueScan } = require("../queue-stream-rewrite");

function formatSyncUploadSummaryLine({ runtimeDeviceToken, uploadResult, tokenPresentOnDisk }) {
  if (runtimeDeviceToken) {
    return `- Uploaded: ${uploadResult.inserted} inserted, ${uploadResult.skipped} skipped`;
  }
  if (tokenPresentOnDisk) {
    return "- Uploaded: skipped (handled by local server; device token is set)";
  }
  return "- Uploaded: skipped (no device token)";
}

const AUTO_SYNC_SOURCE_ALIASES = new Map([
  ["code", "every-code"],
  ["commandcode", "command-code"],
  ["deepseek", "dsh"],
  ["everycode", "every-code"],
  ["kilo", "kilo-cli"],
  ["kilo-code", "kilocode"],
  ["kimi_code", "kimi-code"],
  ["roo-code", "roocode"],
]);

const AUTO_SYNC_SOURCES = new Set([
  "acode",
  "antigravity",
  "amp",
  "autoclaw",
  "anythingllm",
  "claude",
  "deepai",
  "claude-science",
  "cline",
  "codearts",
  "codebuddy",
  "codex",
  "agent2api",
  "cola",
  "command-code",
  "copilot",
  "craft",
  "cursor",
  "devin",
  "droid",
  "dumate",
  "dsh",
  "every-code",
  "gemini",
  "goose",
  "grok",
  "hermes",
  "kilo-cli",
  "kilocode",
  "kiro",
  "kimi",
  "kimi-code",
  "lmstudio",
  "loomy",
  "magpie",
  "mimo",
  "minimax-code",
  "muse",
  "omo",
  "omp",
  "opencode",
  "opensquilla",
  "openclaw",
  "junie",
  "opencodereview",
  "pi",
  "prime-agent",
  "qoder",
  "qoder-cn",
  "quwork",
  "raccoon",
  "reasonix",
  "roocode",
  "trae-cn",
  "trae",
  "tuanjie-cowork",
  "teleagent",
  "unsloth",
  "vibe",
  "jcode",
  "workbuddy",
  "workbuddy-ai",
  "zcode",
  "zed",
]);

function mergeParseResult(total, next) {
  return {
    recordsProcessed: total.recordsProcessed + next.recordsProcessed,
    eventsAggregated: total.eventsAggregated + next.eventsAggregated,
    bucketsQueued: total.bucketsQueued + next.bucketsQueued,
  };
}

function copilotAppBaselineTotal(baseline) {
  return (
    Math.max(0, Number(baseline?.input) || 0) +
    Math.max(0, Number(baseline?.output) || 0) +
    Math.max(0, Number(baseline?.cached) || 0) +
    Math.max(0, Number(baseline?.reasoning) || 0)
  );
}

function mergeCopilotAppDbStates(primary = {}, alias = {}) {
  const primaryUpdatedAt = Date.parse(primary?.updatedAt || "") || 0;
  const aliasUpdatedAt = Date.parse(alias?.updatedAt || "") || 0;
  const newer = aliasUpdatedAt > primaryUpdatedAt ? alias : primary;
  const sessionTotals = {};
  for (const state of [primary, alias]) {
    for (const [sessionId, baseline] of Object.entries(
      state?.sessionTotals || {},
    )) {
      const current = sessionTotals[sessionId];
      const baselineTotal = copilotAppBaselineTotal(baseline);
      const currentTotal = copilotAppBaselineTotal(current);
      const baselineUpdatedAt = Date.parse(baseline?.updatedAt || "") || 0;
      const currentUpdatedAt = Date.parse(current?.updatedAt || "") || 0;
      if (
        !current ||
        baselineTotal > currentTotal ||
        (baselineTotal === currentTotal &&
          baselineUpdatedAt > currentUpdatedAt)
      ) {
        sessionTotals[sessionId] = baseline;
      }
    }
  }
  return { ...primary, ...newer, sessionTotals };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function resolveAutoSourceScope(opts) {
  if (!opts?.auto) return null;
  if (opts.fromOpenclaw) return "openclaw";
  if (opts.fromRetry) return normalizeSyncSource(opts.source);
  if (!opts.fromNotify) return null;
  return normalizeSyncSource(opts.source);
}

function normalizeSyncSource(value) {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase();
  if (!normalized) return null;
  const aliased = AUTO_SYNC_SOURCE_ALIASES.get(normalized) || normalized;
  return AUTO_SYNC_SOURCES.has(aliased) ? aliased : null;
}

function normalizeString(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeNonNegativeInt(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.floor(n);
}

function normalizeIsoOrEpoch(value) {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.length > 0 && !Number.isNaN(Date.parse(trimmed))) return trimmed;
    const numeric = Number(trimmed);
    if (Number.isFinite(numeric) && numeric > 0) {
      const ms = numeric < 1e12 ? Math.floor(numeric * 1000) : Math.floor(numeric);
      const iso = new Date(ms).toISOString();
      if (!Number.isNaN(Date.parse(iso))) return iso;
    }
  }

  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return null;
  const ms = n < 1e12 ? Math.floor(n * 1000) : Math.floor(n);
  const dt = new Date(ms);
  if (Number.isNaN(dt.getTime())) return null;
  return dt.toISOString();
}

function deriveAutoSkipReason({ decision, state }) {
  if (!decision || decision.reason !== "throttled") return decision?.reason || "unknown";
  const backoffUntilMs = Number(state?.backoffUntilMs || 0);
  const nextAllowedAtMs = Number(state?.nextAllowedAtMs || 0);
  if (backoffUntilMs > 0 && backoffUntilMs >= nextAllowedAtMs) return "backoff";
  return "throttled";
}

function coerceRetryMs(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.floor(n);
}

function normalizeGrokRepairSource(value) {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

function normalizeGrokRepairModel(value) {
  return typeof value === "string" && value.trim() ? value.trim() : "grok-build";
}

function normalizeGrokRepairNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function toGrokRepairHalfHourStart(value) {
  if (value == null) return null;
  const millis =
    typeof value === "number"
      ? value < 10_000_000_000
        ? value * 1000
        : value
      : Date.parse(String(value));
  if (!Number.isFinite(millis)) return null;
  const halfHourMs = 30 * 60 * 1000;
  return new Date(Math.floor(millis / halfHourMs) * halfHourMs).toISOString();
}

function estimateGrokRepairTotals(totalTokens, conversationCount) {
  const total = Math.trunc(normalizeGrokRepairNumber(totalTokens));
  const inputTokens = Math.round(total * 0.8);
  const outputTokens = Math.max(0, total - inputTokens);
  return {
    input_tokens: inputTokens,
    cached_input_tokens: 0,
    cache_creation_input_tokens: 0,
    output_tokens: outputTokens,
    reasoning_output_tokens: 0,
    total_tokens: total,
    billable_total_tokens: total,
    conversation_count: Math.trunc(normalizeGrokRepairNumber(conversationCount)),
  };
}

function addGrokRepairTotals(target, delta) {
  target.input_tokens += delta.input_tokens;
  target.cached_input_tokens += delta.cached_input_tokens;
  target.cache_creation_input_tokens += delta.cache_creation_input_tokens;
  target.output_tokens += delta.output_tokens;
  target.reasoning_output_tokens += delta.reasoning_output_tokens;
  target.total_tokens += delta.total_tokens;
  target.billable_total_tokens += delta.billable_total_tokens;
  target.conversation_count += delta.conversation_count;
}

function projectUsageKeysFromQueueRows(rows, source) {
  const keys = [];
  for (const line of Array.isArray(rows) ? rows : []) {
    let row;
    try {
      row = JSON.parse(line);
    } catch (_e) {
      continue;
    }
    const key = projectUsageKeyFromFields({
      projectKey: row?.project_key,
      source: row?.source,
      hourStart: row?.hour_start,
    });
    if (key && row?.source === source) keys.push(key);
  }
  return keys;
}

function projectUsageKeysFromState(projectState, source) {
  const buckets =
    projectState && typeof projectState === "object" && projectState.buckets
      ? projectState.buckets
      : {};
  const keys = [];
  for (const [key, bucket] of Object.entries(buckets)) {
    const bucketSource = typeof bucket?.source === "string" ? bucket.source : key.split("|")[1];
    if (bucketSource !== source) continue;
    const usageKey =
      projectUsageKeyFromFields({
        projectKey: bucket?.project_key,
        source: bucketSource,
        hourStart: bucket?.hour_start,
      }) || key;
    keys.push(usageKey);
  }
  return keys;
}

function projectUsageKeyFromFields({ projectKey, source, hourStart }) {
  if (
    typeof projectKey !== "string" ||
    typeof source !== "string" ||
    typeof hourStart !== "string" ||
    !projectKey ||
    !source ||
    !hourStart
  ) {
    return null;
  }
  return `${projectKey}|${source}|${hourStart}`;
}

async function projectUsageTotalsFromQueuePath(queuePath, source) {
  if (typeof queuePath !== "string" || !queuePath) return new Map();
  const totals = new Map();
  try {
    await streamQueueScan(queuePath, (row) => {
      if (row?.source !== source) return true;
      const key = projectUsageKeyFromFields({
        projectKey: row?.project_key,
        source: row?.source,
        hourStart: row?.hour_start,
      });
      if (key && row?.source === source) {
        setMaxTotal(totals, key, Number(row.total_tokens || 0));
      }
      return true;
    });
  } catch (e) {
    if (e?.code !== "ENOENT") throw e;
    return new Map();
  }
  return totals;
}

function projectUsageTotalsFromQueueRows(rows, source) {
  const totals = new Map();
  for (const line of Array.isArray(rows) ? rows : []) {
    let row;
    try {
      row = JSON.parse(line);
    } catch (_e) {
      continue;
    }
    const key = projectUsageKeyFromFields({
      projectKey: row?.project_key,
      source: row?.source,
      hourStart: row?.hour_start,
    });
    if (!key || row?.source !== source) continue;
    setMaxTotal(totals, key, Number(row.total_tokens || 0));
  }
  return totals;
}

function projectUsageTotalsFromState(projectState, source) {
  const buckets =
    projectState && typeof projectState === "object" && projectState.buckets
      ? projectState.buckets
      : {};
  const totals = new Map();
  for (const [key, bucket] of Object.entries(buckets)) {
    const bucketSource = typeof bucket?.source === "string" ? bucket.source : key.split("|")[1];
    if (bucketSource !== source) continue;
    const usageKey =
      projectUsageKeyFromFields({
        projectKey: bucket?.project_key,
        source: bucketSource,
        hourStart: bucket?.hour_start,
      }) || key;
    setMaxTotal(totals, usageKey, Number(bucket?.totals?.total_tokens || 0));
  }
  return totals;
}

async function mainUsageHourTotalsFromQueuePath(queuePath, source) {
  if (typeof queuePath !== "string" || !queuePath) return new Map();
  const modelTotals = new Map();
  try {
    await streamQueueScan(queuePath, (row) => {
      if (row?.source !== source || typeof row?.hour_start !== "string") return true;
      const model = typeof row?.model === "string" && row.model ? row.model : "unknown";
      setMaxTotal(modelTotals, `${row.source}|${model}|${row.hour_start}`, Number(row.total_tokens || 0));
      return true;
    });
  } catch (e) {
    if (e?.code !== "ENOENT") throw e;
    return new Map();
  }
  return modelTotals;
}

function mainUsageHourTotalsFromQueueRows(rows, source) {
  const modelTotals = new Map();
  for (const line of Array.isArray(rows) ? rows : []) {
    let row;
    try {
      row = JSON.parse(line);
    } catch (_e) {
      continue;
    }
    if (row?.source !== source || typeof row?.hour_start !== "string") continue;
    const model = typeof row?.model === "string" && row.model ? row.model : "unknown";
    setMaxTotal(modelTotals, `${row.source}|${model}|${row.hour_start}`, Number(row.total_tokens || 0));
  }
  return collapseModelTotalsByHour(modelTotals);
}

function mainUsageHourTotalsFromState(hourlyState, source) {
  const buckets =
    hourlyState && typeof hourlyState === "object" && hourlyState.buckets
      ? hourlyState.buckets
      : {};
  const modelTotals = new Map();
  for (const [key, bucket] of Object.entries(buckets)) {
    const parts = key.split("|");
    const bucketSource = typeof bucket?.source === "string" ? bucket.source : parts[0];
    if (bucketSource !== source) continue;
    const model = typeof bucket?.model === "string" && bucket.model ? bucket.model : parts[1] || "unknown";
    const hourStart =
      typeof bucket?.hour_start === "string" && bucket.hour_start ? bucket.hour_start : parts[2];
    if (typeof hourStart !== "string" || !hourStart) continue;
    setMaxTotal(modelTotals, `${bucketSource}|${model}|${hourStart}`, Number(bucket?.totals?.total_tokens || 0));
  }
  return collapseModelTotalsByHour(modelTotals);
}

function collapseModelTotalsByHour(modelTotals) {
  const totals = new Map();
  for (const [key, total] of modelTotals.entries()) {
    const [source, , hourStart] = key.split("|");
    const hourKey = `${source}|${hourStart}`;
    totals.set(hourKey, (totals.get(hourKey) || 0) + total);
  }
  return totals;
}

function mergeMaxTotals(...maps) {
  const merged = new Map();
  for (const map of maps) {
    if (!(map instanceof Map)) continue;
    for (const [key, total] of map.entries()) {
      setMaxTotal(merged, key, total);
    }
  }
  return merged;
}

function setMaxTotal(map, key, total) {
  if (!key || !Number.isFinite(total)) return;
  const prev = map.get(key);
  if (!Number.isFinite(prev) || total > prev) map.set(key, total);
}

module.exports = {
  formatSyncUploadSummaryLine,
  mergeParseResult,
  copilotAppBaselineTotal,
  mergeCopilotAppDbStates,
  normalizeString,
  normalizeNonNegativeInt,
  normalizeIsoOrEpoch,
  normalizeSyncSource,
  resolveAutoSourceScope,
  deriveAutoSkipReason,
  coerceRetryMs,
  sleep,
  normalizeGrokRepairSource,
  normalizeGrokRepairModel,
  normalizeGrokRepairNumber,
  toGrokRepairHalfHourStart,
  estimateGrokRepairTotals,
  addGrokRepairTotals,
  projectUsageKeyFromFields,
  projectUsageKeysFromQueueRows,
  projectUsageKeysFromState,
  projectUsageTotalsFromQueueRows,
  projectUsageTotalsFromState,
  projectUsageTotalsFromQueuePath,
  mainUsageHourTotalsFromQueueRows,
  mainUsageHourTotalsFromState,
  mainUsageHourTotalsFromQueuePath,
  collapseModelTotalsByHour,
  mergeMaxTotals,
  setMaxTotal,
  AUTO_SYNC_SOURCE_ALIASES,
  AUTO_SYNC_SOURCES,
};
