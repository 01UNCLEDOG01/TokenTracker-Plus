"use strict";

// Disk snapshots only persist the calculated badge presentation contract.
// Stored or requested metadata never defines a new badge, field or path.
const { ALL_LOCAL_BADGE_THRESHOLDS } = require("./badge-thresholds");
const { BADGE_TIER_KEYS, sanitizeValue } = require("./badge-earned-values");

const SCHEMA = 4;
const MAX_BYTES = 2 * 1024 * 1024;
const META_FIELDS = Object.freeze({
  project_devotion: ["project_key"], refactor_titan: ["project_key"],
  deep_diver: ["models"], dragon_heir: ["families"],
  token_arbitrageur: ["platforms"], phoenix: ["gap_start", "return_day"],
  iron_month: ["month"], multitool_day: ["day", "tools"], full_blast: ["week"],
  big_day: ["day"], trendsetter: ["first_day", "debut_week", "beta", "codename", "unjudged", "late"],
  podium: ["scope"], heart_model: ["model"],
  session_marathon: ["session_hash"], sprinter: ["session_hash"],
});
const ARRAYS = new Set(["models", "families", "platforms", "tools"]);
const DATES = new Set(["gap_start", "return_day", "day", "week", "first_day"]);
const COUNTS = new Set(["debut_week", "beta", "codename", "unjudged", "late"]);

function validNumber(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function safeText(value) {
  return typeof value === "string" && value.length <= 4096 && !/[\u0000-\u001f\u007f]/.test(value);
}

function validTimestamp(value) {
  return safeText(value) && /^\d{4}-\d{2}-\d{2}(?:T[0-9:.+-]+Z?)?$/.test(value) &&
    Number.isFinite(Date.parse(value));
}

function projectMeta(id, value) {
  const out = {};
  for (const key of META_FIELDS[id] || []) {
    if (!value || !Object.prototype.hasOwnProperty.call(value, key)) continue;
    const field = value[key];
    if (ARRAYS.has(key)) {
      if (Array.isArray(field) && field.length <= 10_000 && field.every(safeText)) out[key] = field.slice();
    } else if (DATES.has(key)) {
      if (safeText(field) && /^\d{4}-\d{2}-\d{2}$/.test(field) && validTimestamp(field)) out[key] = field;
    } else if (key === "month") {
      if (safeText(field) && /^\d{4}-(?:0[1-9]|1[0-2])$/.test(field)) out[key] = field;
    } else if (COUNTS.has(key)) {
      if (validNumber(field)) out[key] = field;
    } else if (key === "scope") {
      if (field === "local") out[key] = "local";
    } else if (safeText(field) || (key === "session_hash" && field === null)) {
      out[key] = field;
    }
  }
  return out;
}

function projectBadge(row) {
  if (!row || typeof row.id !== "string" || !Object.hasOwn(ALL_LOCAL_BADGE_THRESHOLDS, row.id) ||
      !Number.isInteger(row.tier) || row.tier < 0 || row.tier > 4 || !validNumber(row.metric_value) ||
      !Array.isArray(row.thresholds) || row.thresholds.length !== 4 || !row.thresholds.every(validNumber) ||
      typeof row.lower_is_better !== "boolean" ||
      (row.next_threshold !== null && !validNumber(row.next_threshold))) return null;
  const achieved = {};
  for (const key of BADGE_TIER_KEYS) {
    const value = row.achieved?.[key];
    if (value != null && !validTimestamp(value)) return null;
    achieved[key] = value ?? null;
  }
  return {
    id: row.id, tier: row.tier, metric_value: row.metric_value,
    thresholds: row.thresholds.slice(), lower_is_better: row.lower_is_better,
    next_threshold: row.next_threshold, achieved, meta: projectMeta(row.id, row.meta),
  };
}

function projectEarnedValues(value) {
  const out = {};
  if (!value || typeof value !== "object" || Array.isArray(value)) return out;
  for (const id of Object.keys(ALL_LOCAL_BADGE_THRESHOLDS)) {
    const tiers = {};
    for (const key of BADGE_TIER_KEYS) {
      const amount = sanitizeValue(value[id]?.[key]);
      if (amount !== null) tiers[key] = amount;
    }
    if (Object.keys(tiers).length) out[id] = tiers;
  }
  return out;
}

// Preserve the legacy schema-4 zone-key format while restricting its contents
// to actual time zones and offsets. An invalid/unknown zone can still get a
// live computation, but its request text never becomes a persistent cache key.
function canonicalCacheTzKey(value) {
  if (typeof value !== "string" || value.length > 132) return null;
  const split = value.lastIndexOf(":");
  if (split < 0) return null;
  const zone = value.slice(0, split);
  const offsetText = value.slice(split + 1);
  if (!/^-?\d{1,4}$/.test(offsetText)) return null;
  const offset = Number(offsetText);
  if (!Number.isInteger(offset) || Math.abs(offset) > 1440) return null;
  if (!zone) return `:${offset}`;
  try {
    const canonical = new Intl.DateTimeFormat("en-US", { timeZone: zone }).resolvedOptions().timeZone;
    if (!/^[A-Za-z0-9_+/:.-]{1,120}$/.test(canonical)) return null;
    return `${canonical}:${offset}`;
  } catch {
    return null;
  }
}

function projectAchievementsDiskCache(value, expectedTzKey) {
  const tzKey = canonicalCacheTzKey(expectedTzKey);
  const payload = value?.payload;
  if (!tzKey || value?.schema !== SCHEMA || canonicalCacheTzKey(value.tzKey) !== tzKey ||
      !validNumber(value.savedAt) || !validTimestamp(payload?.generated_at) ||
      typeof payload?.sessions_pending !== "boolean" || !Array.isArray(payload.achievements)) return null;
  const achievements = [];
  const seen = new Set();
  for (const row of payload.achievements) {
    const projected = projectBadge(row);
    if (!projected || seen.has(projected.id)) return null;
    seen.add(projected.id);
    achievements.push(projected);
  }
  if (!achievements.length) return null;
  return {
    schema: SCHEMA, tzKey, savedAt: value.savedAt,
    payload: { generated_at: payload.generated_at, achievements, sessions_pending: payload.sessions_pending },
    earnedValues: projectEarnedValues(value.earnedValues),
  };
}

module.exports = { SCHEMA, MAX_BYTES, projectAchievementsDiskCache };
