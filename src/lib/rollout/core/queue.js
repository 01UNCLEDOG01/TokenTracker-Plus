"use strict";

const fs = require("node:fs/promises");
const fssync = require("node:fs");
const {
  BUCKET_SEPARATOR,
  addTotals,
  getHourlyBucket,
  subtractTotals,
  DEFAULT_MODEL,
  bucketKey,
  initTotals,
  normalizeModelInput,
  totalsKey,
} = require("./shared");
const { mergeUsagePrecision, mergeUsagePrecisionWithTokens } = require("../../precision-contract");

// TT-PRECISION-V1 P01: single merge rule for every source. Kept under the old
// name because grok-build/trae call it directly. Legacy `null` stays `null`
// when both sides are untagged and is read as `unknown` downstream.
//
// P06-A: callers that already know how much usage each side represents must
// pass `{ currentTokens, nextTokens }` as the third argument. An untagged side
// with tokens is *counted but unverified*, so a precise sibling can no longer
// overwrite it; an untagged side with zero tokens is an empty initialiser and
// disappears from the merge exactly as before.
function mergeGrokUsagePrecision(current, next, usage) {
  if (usage && typeof usage === "object") {
    return mergeUsagePrecisionWithTokens(current, next, usage);
  }
  return mergeUsagePrecision(current, next);
}

function clearSourceHourlyBuckets(hourlyState, source) {
  if (!hourlyState || typeof hourlyState !== "object") return;
  const prefix = `${source}${BUCKET_SEPARATOR}`;
  const buckets = hourlyState.buckets && typeof hourlyState.buckets === "object" ? hourlyState.buckets : null;
  if (buckets) {
    for (const key of Object.keys(buckets)) {
      if (key.startsWith(prefix)) delete buckets[key];
    }
  }
  const groupQueued =
    hourlyState.groupQueued && typeof hourlyState.groupQueued === "object"
      ? hourlyState.groupQueued
      : null;
  if (groupQueued) {
    for (const key of Object.keys(groupQueued)) {
      if (key.startsWith(prefix)) delete groupQueued[key];
    }
  }
}

async function retractStaleSourceQueueRows(queuePath, source, keepKeys) {
  if (!queuePath) return 0;
  let raw = "";
  try {
    raw = fssync.readFileSync(queuePath, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return 0;
    throw error;
  }

  const latestRows = new Map();
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    if ((row?.source || "") !== source) continue;
    const model = normalizeModelInput(row.model) || DEFAULT_MODEL;
    const hourStart = typeof row.hour_start === "string" ? row.hour_start : null;
    if (!hourStart) continue;
    latestRows.set(bucketKey(source, model, hourStart), { model, hour_start: hourStart, row });
  }

  const zero = initTotals();
  const lines = [];
  for (const [key, entry] of latestRows.entries()) {
    if (keepKeys.has(key)) continue;
    if (totalsKey(entry.row) === totalsKey(zero)) continue;
    lines.push(
      JSON.stringify({
        source,
        model: entry.model,
        hour_start: entry.hour_start,
        ...zero,
      }),
    );
  }
  if (lines.length === 0) return 0;
  await fs.appendFile(queuePath, `${lines.join("\n")}\n`, "utf8");
  return lines.length;
}

function stageProviderBuckets(buckets, isOwnedBucket) {
  const staged = {};
  for (const [key, bucket] of Object.entries(buckets || {})) {
    staged[key] =
      bucket && typeof bucket === "object" && isOwnedBucket(key, bucket)
        ? {
            ...bucket,
            totals:
              bucket.totals && typeof bucket.totals === "object"
                ? { ...bucket.totals }
                : bucket.totals,
          }
        : bucket;
  }
  return staged;
}

function reconcilePassiveUsageEvent({ event, source, messages, hourlyState, touchedBuckets }) {
  const previous = messages[event.key];
  const unchanged = previous
    && previous.model === event.model
    && previous.bucketStart === event.bucketStart
    && totalsKey(previous.totals) === totalsKey(event.totals);
  if (unchanged) return false;

  if (previous?.model && previous?.bucketStart && previous?.totals) {
    const oldBucket = getHourlyBucket(hourlyState, source, previous.model, previous.bucketStart);
    subtractTotals(oldBucket.totals, previous.totals);
    touchedBuckets.add(bucketKey(source, previous.model, previous.bucketStart));
  }
  const bucket = getHourlyBucket(hourlyState, source, event.model, event.bucketStart);
  addTotals(bucket.totals, event.totals);
  touchedBuckets.add(bucketKey(source, event.model, event.bucketStart));
  messages[event.key] = {
    model: event.model,
    bucketStart: event.bucketStart,
    totals: event.totals,
    updatedAt: new Date().toISOString(),
  };
  return true;
}

module.exports = {
  mergeUsagePrecision: mergeGrokUsagePrecision,
  mergeGrokUsagePrecision,
  mergeUsagePrecisionWithTokens,
  clearSourceHourlyBuckets,
  retractStaleSourceQueueRows,
  stageProviderBuckets,
  reconcilePassiveUsageEvent,
};
