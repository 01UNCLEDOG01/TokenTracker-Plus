"use strict";

const fs = require("node:fs/promises");
const fssync = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { canonicalModelName } = require("../../model-canonical");
const { USD_TICKS_PER_USD } = require("../../grok-usage");

const DEFAULT_SOURCE = "codex";
const DEFAULT_MODEL = "unknown";
const BUCKET_SEPARATOR = "|";

function toNonNegativeInt(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.floor(n);
}

// Cost values are fractional dollars, so unlike toNonNegativeInt this keeps
// the decimals instead of flooring to whole units.
function toNonNegativeNumber(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) return 0;
  return n;
}

function firstPresentNonNegativeInt(values) {
  for (const value of values) {
    if (value !== undefined && value !== null) {
      return toNonNegativeInt(value);
    }
  }
  return 0;
}

function firstPositiveOrPresentNonNegativeInt(values) {
  let firstPresent = null;
  for (const value of values) {
    if (value === undefined || value === null) continue;
    const n = toNonNegativeInt(value);
    if (firstPresent === null) firstPresent = n;
    if (n > 0) return n;
  }
  return firstPresent === null ? 0 : firstPresent;
}

function coerceEpochMs(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return 0;
  if (n < 1e12) return Math.floor(n * 1000);
  return Math.floor(n);
}

async function safeReadDir(dir) {
  try {
    return await fs.readdir(dir, { withFileTypes: true });
  } catch (_e) {
    return [];
  }
}

function expandHomePath(dir, env = process.env) {
  if (typeof dir !== "string" || !dir) return dir;
  if (dir !== "~" && !dir.startsWith("~/")) return dir;
  const home = env.HOME || os.homedir();
  return dir === "~" ? home : path.join(home, dir.slice(2));
}

function normalizeNonNegativeNumber(value) {
  const n = Number(value || 0);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return n;
}

function normalizeSourceInput(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim().toLowerCase();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeModelInput(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  // KI-031: fold verified alias spellings onto the canonical SKU name at ingest.
  return trimmed.length > 0 ? canonicalModelName(trimmed) : null;
}

function bucketKey(source, model, hourStart) {
  const safeSource = normalizeSourceInput(source) || DEFAULT_SOURCE;
  const safeModel = normalizeModelInput(model) || DEFAULT_MODEL;
  return `${safeSource}${BUCKET_SEPARATOR}${safeModel}${BUCKET_SEPARATOR}${hourStart}`;
}

function projectBucketKey(projectKey, source, hourStart) {
  const safeSource = normalizeSourceInput(source) || DEFAULT_SOURCE;
  return `${projectKey}${BUCKET_SEPARATOR}${safeSource}${BUCKET_SEPARATOR}${hourStart}`;
}

function groupBucketKey(source, hourStart) {
  const safeSource = normalizeSourceInput(source) || DEFAULT_SOURCE;
  return `${safeSource}${BUCKET_SEPARATOR}${hourStart}`;
}

function parseBucketKey(key) {
  if (typeof key !== "string") {
    return { source: DEFAULT_SOURCE, model: DEFAULT_MODEL, hourStart: "" };
  }
  const first = key.indexOf(BUCKET_SEPARATOR);
  if (first <= 0) return { source: DEFAULT_SOURCE, model: DEFAULT_MODEL, hourStart: key };
  const second = key.indexOf(BUCKET_SEPARATOR, first + 1);
  if (second <= 0) {
    return { source: key.slice(0, first), model: DEFAULT_MODEL, hourStart: key.slice(first + 1) };
  }
  return {
    source: key.slice(0, first),
    model: key.slice(first + 1, second),
    hourStart: key.slice(second + 1),
  };
}

function toUtcHalfHourStart(ts) {
  const dt = new Date(ts);
  if (!Number.isFinite(dt.getTime())) return null;
  const minutes = dt.getUTCMinutes();
  const halfMinute = minutes >= 30 ? 30 : 0;
  const bucketStart = new Date(
    Date.UTC(
      dt.getUTCFullYear(),
      dt.getUTCMonth(),
      dt.getUTCDate(),
      dt.getUTCHours(),
      halfMinute,
      0,
      0,
    ),
  );
  return bucketStart.toISOString();
}

function initTotals() {
  return {
    input_tokens: 0,
    cached_input_tokens: 0,
    cache_creation_input_tokens: 0,
    output_tokens: 0,
    reasoning_output_tokens: 0,
    total_tokens: 0,
    billable_total_tokens: 0,
    total_cost_usd: 0,
    conversation_count: 0,
  };
}

const PRIORITY_SUBSET_FIELDS = [
  ["priority_input_tokens", "input_tokens"],
  ["priority_cached_input_tokens", "cached_input_tokens"],
  ["priority_cache_creation_input_tokens", "cache_creation_input_tokens"],
  ["priority_output_tokens", "output_tokens"],
  ["priority_reasoning_output_tokens", "reasoning_output_tokens"],
];

const ULTRAFAST_SUBSET_FIELDS = [
  ["ultrafast_input_tokens", "input_tokens"],
  ["ultrafast_cached_input_tokens", "cached_input_tokens"],
  ["ultrafast_cache_creation_input_tokens", "cache_creation_input_tokens"],
  ["ultrafast_output_tokens", "output_tokens"],
  ["ultrafast_reasoning_output_tokens", "reasoning_output_tokens"],
];

const SPEED_TIER_SUBSET_FIELDS = [...PRIORITY_SUBSET_FIELDS, ...ULTRAFAST_SUBSET_FIELDS];

function addPriorityUsage(target, delta) {
  for (const [field, base] of PRIORITY_SUBSET_FIELDS) {
    const value = Number(delta?.[base] || 0);
    if (value > 0) target[field] = (Number(target[field]) || 0) + value;
  }
}

function addUltrafastUsage(target, delta) {
  for (const [field, base] of ULTRAFAST_SUBSET_FIELDS) {
    const value = Number(delta?.[base] || 0);
    if (value > 0) target[field] = (Number(target[field]) || 0) + value;
  }
}

function prioritySubsetOf(totals) {
  const subset = {};
  for (const [field] of SPEED_TIER_SUBSET_FIELDS) {
    const value = Number(totals?.[field]) || 0;
    if (value > 0) subset[field] = value;
  }
  return subset;
}

function addTotals(target, delta) {
  for (const [field] of SPEED_TIER_SUBSET_FIELDS) {
    const value = Number(delta?.[field]) || 0;
    if (value > 0) target[field] = (Number(target[field]) || 0) + value;
  }
  target.input_tokens += delta.input_tokens || 0;
  target.cached_input_tokens += delta.cached_input_tokens || 0;
  target.cache_creation_input_tokens += delta.cache_creation_input_tokens || 0;
  if (delta.cache_observed_input_tokens != null) {
    target.cache_observed_input_tokens = (Number(target.cache_observed_input_tokens) || 0) +
      Number(delta.cache_observed_input_tokens) || 0;
  }
  target.output_tokens += delta.output_tokens || 0;
  target.reasoning_output_tokens += delta.reasoning_output_tokens || 0;
  target.total_tokens += delta.total_tokens || 0;
  target.billable_total_tokens += delta.billable_total_tokens ?? delta.total_tokens ?? 0;
  target.total_cost_usd = Math.round(
    ((target.total_cost_usd || 0) + (delta.total_cost_usd || 0)) * USD_TICKS_PER_USD,
  ) / USD_TICKS_PER_USD;
  target.conversation_count += delta.conversation_count || 0;
  if (Number(delta.credits) > 0) {
    target.credits = Math.round(((target.credits || 0) + Number(delta.credits)) * 1e6) / 1e6;
  }
  if (Number(delta.cost_cny) > 0) {
    target.cost_cny = Math.round(((target.cost_cny || 0) + Number(delta.cost_cny)) * 1e6) / 1e6;
  }
}

function subtractTotals(target, totals) {
  for (const [field] of PRIORITY_SUBSET_FIELDS) {
    const current = Number(target[field]) || 0;
    if (current <= 0) continue;
    target[field] = Math.max(0, current - (Number(totals?.[field]) || 0));
  }
  target.input_tokens = Math.max(0, target.input_tokens - (totals.input_tokens || 0));
  target.cached_input_tokens = Math.max(
    0,
    target.cached_input_tokens - (totals.cached_input_tokens || 0),
  );
  target.cache_creation_input_tokens = Math.max(
    0,
    target.cache_creation_input_tokens - (totals.cache_creation_input_tokens || 0),
  );
  target.output_tokens = Math.max(0, target.output_tokens - (totals.output_tokens || 0));
  target.reasoning_output_tokens = Math.max(
    0,
    target.reasoning_output_tokens - (totals.reasoning_output_tokens || 0),
  );
  target.total_tokens = Math.max(0, target.total_tokens - (totals.total_tokens || 0));
  target.billable_total_tokens = Math.max(
    0,
    target.billable_total_tokens -
      (totals.billable_total_tokens ?? totals.total_tokens ?? 0),
  );
  target.total_cost_usd = Math.max(
    0,
    Math.round(
      ((target.total_cost_usd || 0) - (totals.total_cost_usd || 0)) * USD_TICKS_PER_USD,
    ) / USD_TICKS_PER_USD,
  );
  target.conversation_count = Math.max(
    0,
    target.conversation_count - (totals.conversation_count || 0),
  );
  for (const field of ["credits", "cost_cny"]) {
    if (totals[field] == null && target[field] == null) continue;
    const next = Math.max(
      0,
      Math.round(((target[field] || 0) - (totals[field] || 0)) * 1e6) / 1e6,
    );
    if (next > 0) target[field] = next;
    else delete target[field];
  }
}

function totalsKey(totals) {
  const base = [
    totals.input_tokens || 0,
    totals.cached_input_tokens || 0,
    totals.cache_creation_input_tokens || 0,
    totals.output_tokens || 0,
    totals.reasoning_output_tokens || 0,
    totals.total_tokens || 0,
    totals.billable_total_tokens ?? totals.total_tokens ?? 0,
    totals.total_cost_usd || 0,
    totals.conversation_count || 0,
  ].join("|");
  const priority = PRIORITY_SUBSET_FIELDS.map(([field]) => Number(totals[field]) || 0);
  const ultrafast = ULTRAFAST_SUBSET_FIELDS.map(([field]) => Number(totals[field]) || 0);
  let key = base;
  if (priority.some((value) => value > 0)) key += `|p:${priority.join(",")}`;
  if (ultrafast.some((value) => value > 0)) key += `|u:${ultrafast.join(",")}`;
  if (Number(totals.cache_observed_input_tokens) > 0) key += `|o:${totals.cache_observed_input_tokens}`;
  const creditsValue = Math.round((Number(totals.credits) || 0) * 1e6) / 1e6;
  const costCnyValue = Math.round((Number(totals.cost_cny) || 0) * 1e6) / 1e6;
  if (creditsValue > 0 || costCnyValue > 0) key += `|c:${creditsValue},${costCnyValue}`;
  return key;
}

function cloneTotals(totals) {
  const cloned = initTotals();
  addTotals(cloned, totals || {});
  return cloned;
}

function getHourlyBucket(state, source, model, hourStart) {
  const buckets = state.buckets;
  const normalizedSource = normalizeSourceInput(source) || DEFAULT_SOURCE;
  const normalizedModel = normalizeModelInput(model) || DEFAULT_MODEL;
  const key = bucketKey(normalizedSource, normalizedModel, hourStart);
  let bucket = buckets[key];
  if (!bucket || typeof bucket !== "object") {
    bucket = { totals: initTotals(), queuedKey: null };
    buckets[key] = bucket;
    return bucket;
  }

  if (!bucket.totals || typeof bucket.totals !== "object") {
    bucket.totals = initTotals();
  }

  if (bucket.queuedKey != null && typeof bucket.queuedKey !== "string") {
    bucket.queuedKey = null;
  }

  return bucket;
}

function getProjectBucket(state, projectKey, source, hourStart, projectRef) {
  const buckets = state.buckets;
  const normalizedSource = normalizeSourceInput(source) || DEFAULT_SOURCE;
  const key = projectBucketKey(projectKey, normalizedSource, hourStart);
  let bucket = buckets[key];
  if (!bucket || typeof bucket !== "object") {
    bucket = {
      totals: initTotals(),
      queuedKey: null,
      project_key: projectKey,
      project_ref: projectRef,
      source: normalizedSource,
      hour_start: hourStart,
    };
    buckets[key] = bucket;
    return bucket;
  }

  if (!bucket.totals || typeof bucket.totals !== "object") {
    bucket.totals = initTotals();
  }

  if (bucket.queuedKey != null && typeof bucket.queuedKey !== "string") {
    bucket.queuedKey = null;
  }

  if (projectRef) bucket.project_ref = projectRef;
  if (projectKey) bucket.project_key = projectKey;
  bucket.source = normalizedSource;
  bucket.hour_start = hourStart;

  return bucket;
}

// Extract selected top-level fields from one JSON object line without JSON-decoding body content.
function findDshJsonProperty(raw, wantedKey) {
  const text = String(raw || "");
  const skipWhitespace = (index) => {
    while (index < text.length && /\s/.test(text[index])) index += 1;
    return index;
  };
  const stringEnd = (start) => {
    if (text[start] !== '"') return -1;
    for (let index = start + 1; index < text.length; index++) {
      if (text[index] === "\\") {
        index += 1;
      } else if (text[index] === '"') {
        return index + 1;
      }
    }
    return -1;
  };
  const valueEnd = (start) => {
    const first = text[start];
    if (first === '"') return stringEnd(start);
    if (first === "{" || first === "[") {
      const stack = [first === "{" ? "}" : "]"];
      let inString = false;
      for (let index = start + 1; index < text.length; index++) {
        const char = text[index];
        if (inString) {
          if (char === "\\") index += 1;
          else if (char === '"') inString = false;
          continue;
        }
        if (char === '"') {
          inString = true;
        } else if (char === "{") {
          stack.push("}");
        } else if (char === "[") {
          stack.push("]");
        } else if (char === stack.at(-1)) {
          stack.pop();
          if (stack.length === 0) return index + 1;
        }
      }
      return -1;
    }
    let index = start;
    while (index < text.length && !/[\s,}\]]/.test(text[index])) index += 1;
    return index > start ? index : -1;
  };

  let index = skipWhitespace(0);
  if (text[index] !== "{") return null;
  index += 1;
  while (index < text.length) {
    index = skipWhitespace(index);
    if (text[index] === "}") return null;
    const keyStart = index;
    const keyEnd = stringEnd(keyStart);
    if (keyEnd < 0) return null;
    let key;
    try {
      key = JSON.parse(text.slice(keyStart, keyEnd));
    } catch {
      return null;
    }
    index = skipWhitespace(keyEnd);
    if (text[index] !== ":") return null;
    index = skipWhitespace(index + 1);
    const start = index;
    const end = valueEnd(start);
    if (end < 0) return null;
    if (key === wantedKey) return text.slice(start, end);
    index = skipWhitespace(end);
    if (text[index] === ",") {
      index += 1;
      continue;
    }
    if (text[index] === "}") return null;
    return null;
  }
  return null;
}

function parseDshJsonString(raw) {
  if (typeof raw !== "string" || raw[0] !== '"') return null;
  try {
    const value = JSON.parse(raw);
    return typeof value === "string" ? value : null;
  } catch {
    return null;
  }
}

function parseDshJsonNumber(raw) {
  if (typeof raw !== "string") return NaN;
  const value = Number(raw);
  return Number.isFinite(value) ? value : NaN;
}

function parseDshUsageSlice(raw) {
  if (typeof raw !== "string") return null;
  return {
    inputTokens: parseDshJsonNumber(findDshJsonProperty(raw, "inputTokens")),
    outputTokens: parseDshJsonNumber(findDshJsonProperty(raw, "outputTokens")),
    cacheReadTokens: parseDshJsonNumber(findDshJsonProperty(raw, "cacheReadTokens")),
    cacheWriteTokens: parseDshJsonNumber(findDshJsonProperty(raw, "cacheWriteTokens")),
    reasoningTokens: parseDshJsonNumber(findDshJsonProperty(raw, "reasoningTokens")),
  };
}

function normalizeMessageKeyPart(value) {
  if (typeof value !== "string") return "";
  return value.trim();
}

/**
 * Opens `filePath` once, stats the open descriptor, and reads UTF-8 only when
 * `shouldRead(stat)` returns true, eliminating path-based TOCTOU races.
 */
function statAndReadFileIfChangedSync(filePath, shouldRead) {
  let fd;
  try {
    fd = fssync.openSync(filePath, "r");
  } catch {
    return null;
  }
  try {
    const stat = fssync.fstatSync(fd);
    if (typeof shouldRead === "function" && !shouldRead(stat)) {
      return { stat, raw: null, skipped: true };
    }
    return { stat, raw: fssync.readFileSync(fd, "utf8"), skipped: false };
  } catch {
    return null;
  } finally {
    fssync.closeSync(fd);
  }
}

function parseIsoTimestampMs(value) {
  if (typeof value !== "string" || !value.trim()) return 0;
  const ms = Date.parse(value.trim());
  return Number.isFinite(ms) && ms > 0 ? ms : 0;
}

function normalizeLocalStudioTokens(usage) {
  if (!usage || typeof usage !== "object") return null;
  const prompt = toNonNegativeInt(
    usage.prompt_tokens ?? usage.promptTokens ?? usage.input_tokens ?? usage.inputTokens,
  );
  const completion = toNonNegativeInt(
    usage.completion_tokens ?? usage.completionTokens ?? usage.output_tokens ?? usage.outputTokens,
  );
  const total = Math.max(
    toNonNegativeInt(usage.total_tokens ?? usage.totalTokens),
    prompt + completion,
  );
  if (total <= 0) return null;
  const promptDetails = usage.prompt_tokens_details
    || usage.input_tokens_details
    || usage.inputTokensDetails
    || {};
  const outputDetails = usage.completion_tokens_details
    || usage.output_tokens_details
    || usage.completionTokensDetails
    || usage.outputTokensDetails
    || {};
  const cacheRead = Math.min(
    prompt,
    Math.max(
      toNonNegativeInt(promptDetails.cached_tokens ?? promptDetails.cache_read_tokens),
      toNonNegativeInt(usage.cached_tokens),
    ),
  );
  const cacheWrite = Math.min(
    Math.max(0, prompt - cacheRead),
    Math.max(
      toNonNegativeInt(
        promptDetails.cache_creation_input_tokens ?? promptDetails.cache_write_tokens,
      ),
      toNonNegativeInt(usage.cache_creation_input_tokens),
    ),
  );
  const reasoning = Math.min(
    completion,
    Math.max(
      toNonNegativeInt(outputDetails.reasoning_tokens),
      toNonNegativeInt(usage.reasoning_tokens),
    ),
  );
  return {
    input_tokens: Math.max(0, total - completion - cacheRead - cacheWrite),
    cached_input_tokens: cacheRead,
    cache_creation_input_tokens: cacheWrite,
    output_tokens: Math.max(0, completion - reasoning),
    reasoning_output_tokens: reasoning,
    total_tokens: total,
    billable_total_tokens: total,
    total_cost_usd: 0,
    conversation_count: 1,
  };
}

// Qoder-family cursor state normalizer, shared by the Qoder and ClaudeScience
// adapters (E3-A invariant 0: no cross-adapter imports).
function normalizeQoderState(raw) {
  const state = raw && typeof raw === "object" ? raw : {};
  const messages = state.messages && typeof state.messages === "object" ? state.messages : {};
  return {
    messages,
    updatedAt: typeof state.updatedAt === "string" ? state.updatedAt : null,
  };
}

// Timestamp parser shared by the Jcode and Copilot-session-state adapters.
// Kept in core to avoid cross-adapter coupling (E3-A invariant 0).
function jcodeTimestampMs(raw, fallbackMs) {
  if (typeof raw === "string" && raw.trim()) {
    let text = raw.trim();
    // Naive local timestamps are UTC in this format; Date.parse would read
    // them as local time and skew half-hour buckets across time zones.
    if (/^\d{4}-\d{2}-\d{2}T[\d:.]+$/.test(text) && !/(Z|[+-]\d{2}:?\d{2})$/.test(text)) text += "Z";
    const parsed = Date.parse(text);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  if (Number.isFinite(Number(raw)) && Number(raw) > 0) return Number(raw);
  return fallbackMs;
}

function isAllZeroUsage(u) {
  if (!u || typeof u !== "object") return true;
  for (const k of [
    "input_tokens",
    "cached_input_tokens",
    "cache_creation_input_tokens",
    "output_tokens",
    "reasoning_output_tokens",
    "total_tokens",
  ]) {
    if (Number(u[k] || 0) !== 0) return false;
  }
  return true;
}

function sameGeminiTotals(a, b) {
  if (!a || !b) return false;
  return (
    a.input_tokens === b.input_tokens &&
    a.cached_input_tokens === b.cached_input_tokens &&
    a.cache_creation_input_tokens === b.cache_creation_input_tokens &&
    a.output_tokens === b.output_tokens &&
    a.reasoning_output_tokens === b.reasoning_output_tokens &&
    a.total_tokens === b.total_tokens
  );
}

function diffGeminiTotals(current, previous) {
  if (!current || typeof current !== "object") return null;
  if (!previous || typeof previous !== "object") return current;
  if (sameGeminiTotals(current, previous)) return null;

  const totalReset = (current.total_tokens || 0) < (previous.total_tokens || 0);
  if (totalReset) return current;

  const delta = {
    input_tokens: Math.max(0, (current.input_tokens || 0) - (previous.input_tokens || 0)),
    cached_input_tokens: Math.max(
      0,
      (current.cached_input_tokens || 0) - (previous.cached_input_tokens || 0),
    ),
    cache_creation_input_tokens: Math.max(
      0,
      (current.cache_creation_input_tokens || 0) - (previous.cache_creation_input_tokens || 0),
    ),
    output_tokens: Math.max(0, (current.output_tokens || 0) - (previous.output_tokens || 0)),
    reasoning_output_tokens: Math.max(
      0,
      (current.reasoning_output_tokens || 0) - (previous.reasoning_output_tokens || 0),
    ),
    total_tokens: Math.max(0, (current.total_tokens || 0) - (previous.total_tokens || 0)),
  };

  return isAllZeroUsage(delta) ? null : delta;
}

// OpenCode rows are authoritative snapshots of one message and can be
// corrected downward or move tokens between cache/output columns. Signed
// deltas replace the prior contribution instead of treating a correction as a
// fresh cumulative reset. Gemini keeps its provider-specific reset behavior.

module.exports = {
  isAllZeroUsage,
  sameGeminiTotals,
  diffGeminiTotals,
  DEFAULT_SOURCE,
  DEFAULT_MODEL,
  BUCKET_SEPARATOR,
  toNonNegativeInt,
  toNonNegativeNumber,
  firstPresentNonNegativeInt,
  firstPositiveOrPresentNonNegativeInt,
  coerceEpochMs,
  safeReadDir,
  expandHomePath,
  normalizeNonNegativeNumber,
  normalizeSourceInput,
  normalizeModelInput,
  bucketKey,
  projectBucketKey,
  groupBucketKey,
  parseBucketKey,
  toUtcHalfHourStart,
  initTotals,
  PRIORITY_SUBSET_FIELDS,
  ULTRAFAST_SUBSET_FIELDS,
  SPEED_TIER_SUBSET_FIELDS,
  addPriorityUsage,
  addUltrafastUsage,
  prioritySubsetOf,
  addTotals,
  subtractTotals,
  totalsKey,
  cloneTotals,
  getHourlyBucket,
  getProjectBucket,
  findDshJsonProperty,
  parseDshJsonString,
  parseDshJsonNumber,
  parseDshUsageSlice,
  normalizeMessageKeyPart,
  parseIsoTimestampMs,
  statAndReadFileIfChangedSync,
  normalizeLocalStudioTokens,
  jcodeTimestampMs,
  normalizeQoderState,
};
