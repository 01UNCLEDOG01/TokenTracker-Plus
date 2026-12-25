"use strict";
// TT-ENG-V1 E3-A.2 Batch 6: Cursor API CSV reader (verbatim).
const path = require("node:path");
const { ensureDir } = require("../../fs");
const {
  DEFAULT_SOURCE, DEFAULT_MODEL,
  normalizeModelInput, normalizeSourceInput, toUtcHalfHourStart, getHourlyBucket, addTotals, bucketKey,
  initTotals, parseBucketKey,
} = require("../core/shared");

const CURSOR_GROK_BOT_TOKEN_FIELDS = Object.freeze([
  ["inputTokens", "input_tokens"],
  ["cacheReadTokens", "cached_input_tokens"],
  ["cacheWriteTokens", "cache_creation_input_tokens"],
  ["outputTokens", "output_tokens"],
]);

function cursorGrokBotTokenBasis(rows) {
  return CURSOR_GROK_BOT_TOKEN_FIELDS.map(([field]) =>
    rows.reduce((sum, row) => sum + (Number(row?.[field]) || 0), 0));
}

function mergeCursorGrokBotUsage(csv, events) {
  const { isCursorGrokBot } = require("../../cursor-config");
  const key = (row) => JSON.stringify([toUtcHalfHourStart(row.date), String(row.model || "").toLowerCase()]);
  const grouped = (records) => {
    const groups = new Map();
    for (const record of records) {
      if (!isCursorGrokBot(record?.model)) continue;
      const bucket = key(record);
      if (!groups.has(bucket)) groups.set(bucket, []);
      groups.get(bucket).push(record);
    }
    return groups;
  };
  const csvGroups = grouped(csv);
  const eventGroups = grouped(events);
  const replacements = new Map();
  for (const [bucket, eventRows] of eventGroups) {
    const csvRows = csvGroups.get(bucket);
    if (!csvRows) {
      replacements.set(bucket, eventRows);
      continue;
    }
    const eventBasis = cursorGrokBotTokenBasis(eventRows);
    const sameBasis = csvRows.length === eventRows.length &&
      cursorGrokBotTokenBasis(csvRows).every((value, index) => value === eventBasis[index]);
    const eventCostComplete = eventRows.every((row) =>
      row?.tokenUsage && row.tokenUsage.totalCents !== undefined);
    if (sameBasis && (eventCostComplete || !csvRows.some((row) => Number(row.cost) > 0))) {
      replacements.set(bucket, eventRows);
    }
  }
  return csv
    .filter((row) => !isCursorGrokBot(row?.model) || !replacements.has(key(row)))
    .concat([...replacements.values()].flat());
}

function createCursorApiAdapter({ normalizeHourlyState, enqueueTouchedBuckets, isAllZeroUsage }) {
  async function parseCursorApiIncremental({
    records,
    cursors,
    queuePath,
    onProgress,
    source,
    grokBotRecords = [],
  }) {
    await ensureDir(path.dirname(queuePath));
    const defaultSource = normalizeSourceInput(source) || "cursor";
    const hourlyState = normalizeHourlyState(cursors?.hourly);
    const touchedBuckets = new Set();

    // Cursor's CSV is an account-level API export, not an append-only local log.
    // Treat the fetched CSV as authoritative so historical backfills and row
    // corrections replace prior local bucket totals instead of being skipped.
    const lastTs = cursors?.cursorApi?.lastRecordTimestamp || null;
    let latestTs = lastTs;
    let eventsAggregated = 0;
    const cb = typeof onProgress === "function" ? onProgress : null;
    const { normalizeCursorUsage, isCursorGrokBot } = require("../../cursor-config");
    const previousBotTotals = new Map();
    let csvRecords = Array.isArray(records) ? records : [];
    const botRecords = Array.isArray(grokBotRecords) ? grokBotRecords : [];
    records = mergeCursorGrokBotUsage(csvRecords, botRecords);

    if (csvRecords.length > 0) {
      // Guard (2026-06 audit): only wipe buckets the fetched export can
      // actually rebuild. The wipe-then-refill design assumes the CSV is a
      // FULL-history export; if Cursor ever windows or truncates the export,
      // unconditionally zeroing every bucket would erase (and upload zeros
      // over) all history older than the response. Wiping from the earliest
      // record onward is identical for full exports and fail-safe for
      // partial ones.
      let earliestBucketStart = null;
      let latestIncomingBucketStart = null;
      for (const record of csvRecords) {
        if (!record?.date) continue;
        const b = toUtcHalfHourStart(record.date);
        if (!b) continue;
        if (!earliestBucketStart || b < earliestBucketStart) earliestBucketStart = b;
        if (!latestIncomingBucketStart || b > latestIncomingBucketStart) latestIncomingBucketStart = b;
      }
      // A truncated export that still starts at the beginning of history but
      // ends early would otherwise wipe every newer local bucket and upload
      // zeros over the cloud copy. Refuse the replacement when the ledger
      // already has newer Cursor usage than the export can rebuild.
      let latestExistingBucketStart = null;
      for (const [key, bucket] of Object.entries(hourlyState.buckets || {})) {
        const parsed = parseBucketKey(key);
        const sourceKey = normalizeSourceInput(parsed.source) || DEFAULT_SOURCE;
        if (sourceKey !== defaultSource || isCursorGrokBot(parsed.model)) continue;
        if (!(Number(bucket?.totals?.total_tokens) > 0) || !parsed.hourStart) continue;
        if (!latestExistingBucketStart || parsed.hourStart > latestExistingBucketStart) {
          latestExistingBucketStart = parsed.hourStart;
        }
      }
      for (const row of await require("../../local-api").readQueueData(queuePath)) {
        if (row?.source !== defaultSource || isCursorGrokBot(row?.model)) continue;
        if (!(Number(row.total_tokens) > 0) || !row.hour_start) continue;
        if (!latestExistingBucketStart || row.hour_start > latestExistingBucketStart) {
          latestExistingBucketStart = row.hour_start;
        }
      }
      const windowedExport = csvRecords.some((r) => r.windowedExport);
      if (!windowedExport && latestIncomingBucketStart && latestExistingBucketStart
          && latestIncomingBucketStart < latestExistingBucketStart) {
        // A full-history API export that ends early must not wipe newer local
        // buckets. Skip the stale CSV replacement, but keep any Grok Bot rows
        // that arrived in the same sync so they can still be queued.
        csvRecords = [];
        records = botRecords;
      }
      // No parseable record date at all means the export is malformed —
      // refilling would add nothing, so wiping would zero out (and upload
      // zeros over) the entire history. Skip the wipe entirely.
      // A manually selected month cannot retract a later month or another
      // product. Replace only exact buckets covered by the unified export.
      const covered = csvRecords.some((r) => r.windowedExport)
        ? new Set(csvRecords.map((r) => bucketKey(defaultSource, r.model, toUtcHalfHourStart(r.date))))
        : null;
      if (csvRecords.length > 0) {
        if (covered) {
          const incoming = new Map();
          for (const row of csvRecords) {
            const key = bucketKey(defaultSource, row.model, toUtcHalfHourStart(row.date));
            const totals = incoming.get(key) || initTotals();
            addTotals(totals, { ...normalizeCursorUsage(row), conversation_count: 1 });
            incoming.set(key, totals);
          }
          const binding = path.join(path.dirname(queuePath), "cursor-export-owner.sha256");
          const owner = await require("node:fs/promises").readFile(binding, "utf8").catch((error) => {
            if (error.code !== "ENOENT") throw error;
            return null;
          });
          if (!csvRecords.principalDigest || (owner !== null && owner !== csvRecords.principalDigest)) {
            throw new Error("Cursor export account does not match this tracker");
          }
          // The queue can be newer than a restored cursor generation.
          const checkPrior = (key, prior) => {
            const totals = incoming.get(key);
            if (totals && prior && ["input_tokens", "cached_input_tokens", "cache_creation_input_tokens",
              "output_tokens", "conversation_count", "total_tokens"].some((field) => totals[field] < (prior[field] || 0))) {
              throw new Error("Partial Cursor export would reduce an existing bucket");
            }
          };
          for (const key of covered) checkPrior(key, hourlyState.buckets[key]?.totals);
          for (const row of await require("../../local-api").readQueueData(queuePath)) {
            if (row.source === defaultSource) checkPrior(bucketKey(defaultSource, row.model, row.hour_start), row);
          }
          if (owner === null) {
            await require("../../session-persistence").writeAtomic(binding, csvRecords.principalDigest, null);
          }
        }
        if (earliestBucketStart) {
          for (const [key, bucket] of Object.entries(hourlyState.buckets || {})) {
            if (covered && !covered.has(key)) continue;
            const parsed = parseBucketKey(key);
            const sourceKey = normalizeSourceInput(parsed.source) || DEFAULT_SOURCE;
            if (sourceKey !== defaultSource || isCursorGrokBot(parsed.model)) continue;
            if (!bucket?.totals) continue;
            if (parsed.hourStart && parsed.hourStart < earliestBucketStart) continue;
            if (latestIncomingBucketStart && parsed.hourStart && parsed.hourStart > latestIncomingBucketStart) continue;
            bucket.totals = initTotals();
            touchedBuckets.add(key);
          }
        }
      }
    }

    const total = records.length;

    for (let i = 0; i < records.length; i++) {
      const record = records[i];
      const recordDate = record.date;
      if (!recordDate) continue;

      const delta = normalizeCursorUsage(record);
      if (isAllZeroUsage(delta)) continue;

      delta.conversation_count = 1;

      const bucketStart = toUtcHalfHourStart(recordDate);
      if (!bucketStart) continue;

      const model = normalizeModelInput(record.model) || DEFAULT_MODEL;
      const bucket = getHourlyBucket(hourlyState, defaultSource, model, bucketStart);
      const key = bucketKey(defaultSource, model, bucketStart);
      if (isCursorGrokBot(model) && !touchedBuckets.has(key)) {
        previousBotTotals.set(key, { ...bucket.totals });
        bucket.totals = initTotals();
      }
      addTotals(bucket.totals, delta);
      touchedBuckets.add(key);

      eventsAggregated += 1;

      // Track latest timestamp
      if (!latestTs || recordDate > latestTs) {
        latestTs = recordDate;
      }

      if (cb && (i % 200 === 0 || i === records.length - 1)) {
        cb({
          index: i + 1,
          total,
          eventsAggregated,
          bucketsQueued: touchedBuckets.size,
        });
      }
    }

    const sameCursorTokenBasis = (a, b) =>
      CURSOR_GROK_BOT_TOKEN_FIELDS.every(([, totalField]) => {
        return (Number(a?.[totalField]) || 0) === (Number(b?.[totalField]) || 0);
      }) &&
      (Number(a?.conversation_count) || 0) === (Number(b?.conversation_count) || 0);
    for (const [key, prior] of previousBotTotals) {
      const current = hourlyState.buckets[key]?.totals;
      if (!current) continue;
      const usedReportedCost = Number(current.total_cost_usd) > 0;
      if (!usedReportedCost && Number(prior.total_cost_usd) > 0 && sameCursorTokenBasis(prior, current)) {
        current.total_cost_usd = prior.total_cost_usd;
      }
    }
    const bucketsQueued = await enqueueTouchedBuckets({ queuePath, hourlyState, touchedBuckets });
    hourlyState.updatedAt = new Date().toISOString();
    cursors.hourly = hourlyState;

    // Update cursor state
    if (!cursors.cursorApi) cursors.cursorApi = {};
    if (latestTs && latestTs !== lastTs) {
      cursors.cursorApi.lastRecordTimestamp = latestTs;
    }
    cursors.cursorApi.updatedAt = new Date().toISOString();

    return { recordsProcessed: total, eventsAggregated, bucketsQueued };
  }

  return { parseCursorApiIncremental };
}

module.exports = { createCursorApiAdapter };
