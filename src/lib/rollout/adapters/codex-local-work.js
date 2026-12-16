"use strict";
// TT-ENG-V1 E3-A.2 Batch 7: Codex local-Work events reader (verbatim).
const crypto = require("node:crypto");
const fs = require("node:fs/promises");
const path = require("node:path");
const {
  normalizeModelInput, toUtcHalfHourStart, getHourlyBucket, addTotals, bucketKey,
  initTotals, subtractTotals, totalsKey, parseBucketKey,
} = require("../core/shared");

function createCodexLocalWorkAdapter({ normalizeHourlyState, enqueueTouchedBuckets }) {
  async function parseCodexLocalWorkIncremental({
    eventsPath,
    cursors,
    queuePath,
  } = {}) {
    if (!eventsPath || !queuePath) return { recordsProcessed: 0, eventsAggregated: 0, bucketsQueued: 0 };
    let eventsHandle;
    try {
      eventsHandle = await fs.open(eventsPath, "r");
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      return { recordsProcessed: 0, eventsAggregated: 0, bucketsQueued: 0 };
    }
    try {
    const stat = await eventsHandle.stat();
    if (!stat.isFile()) throw new Error("Codex local Work event path is not a file");
    const state = normalizeHourlyState(cursors?.hourly);
    const { writeJsonAtomicSync } = require("../../atomic-json");
    const checkpointPath = path.join(path.dirname(eventsPath), "codex-local-work.events.checkpoint.json");
    const contributionFields = [
      "input_tokens",
      "cached_input_tokens",
      "cache_creation_input_tokens",
      "output_tokens",
      "reasoning_output_tokens",
      "total_tokens",
      "billable_total_tokens",
      "conversation_count",
    ];
    const normalizeContribution = (value) => {
      if (!value || typeof value !== "object") return null;
      const totals = Object.fromEntries(contributionFields.map((field) => [
        field,
        Number.isSafeInteger(Number(value[field])) && Number(value[field]) >= 0
          ? Number(value[field])
          : 0,
      ]));
      totals.total_cost_usd = 0;
      return totals;
    };
    const covers = (totals, contribution) => contributionFields.every(
      (field) => Number(totals?.[field]) >= Number(contribution?.[field]),
    );
    const sameContribution = (a, b) => contributionFields.every(
      (field) => Number(a?.[field] || 0) === Number(b?.[field] || 0),
    );
    const eventContribution = (usage, conversationCount) => ({
      input_tokens: Number(usage.input),
      cached_input_tokens: Number(usage.cacheRead),
      cache_creation_input_tokens: Number(usage.cacheWrite),
      output_tokens: Number(usage.output),
      reasoning_output_tokens: Number(usage.reasoning),
      total_tokens: Number(usage.total),
      billable_total_tokens: Number(usage.total),
      total_cost_usd: 0,
      conversation_count: Number(conversationCount) === 1 ? 1 : 0,
    });
    let checkpoint = null;
    try {
      checkpoint = JSON.parse(await fs.readFile(checkpointPath, "utf8"));
    } catch (error) {
      if (error.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
    }
    const checkpointVersion = Number(checkpoint?.version);
    const checkpointOffset = Number.isSafeInteger(checkpoint?.offset) && checkpoint.offset >= 0
      ? checkpoint.offset
      : null;
    const checkpointBuckets = {};
    if (checkpointVersion === 1 && checkpoint?.buckets && typeof checkpoint.buckets === "object") {
      for (const [key, value] of Object.entries(checkpoint.buckets)) {
        const contribution = normalizeContribution(value);
        if (contribution) checkpointBuckets[key] = contribution;
      }
    }
    const seenEventIds = new Set(
      checkpointVersion === 1 && Array.isArray(checkpoint?.eventIds)
        ? checkpoint.eventIds.filter((value) => typeof value === "string" && value.length > 0)
        : [],
    );
    const checkpointPrefixLength = checkpointOffset && checkpointOffset > 0
      ? Math.min(checkpointOffset, 64 * 1024)
      : 0;
    let checkpointPrefixMatches = checkpointVersion === 1 &&
      checkpointOffset !== null &&
      checkpointOffset <= stat.size &&
      Number.isSafeInteger(checkpoint?.prefixLength) &&
      checkpoint.prefixLength === checkpointPrefixLength;
    if (checkpointPrefixMatches && checkpointPrefixLength > 0) {
      const prefix = Buffer.alloc(checkpointPrefixLength);
      const { bytesRead } = await eventsHandle.read(prefix, 0, checkpointPrefixLength, 0);
      checkpointPrefixMatches = bytesRead === checkpointPrefixLength &&
        crypto.createHash("sha256").update(prefix).digest("hex") === checkpoint.prefixHash;
    }
    const resumeCheckpoint = checkpointVersion === 1 && checkpointPrefixMatches;
    let offset = resumeCheckpoint ? checkpointOffset : 0;
    if (!resumeCheckpoint) {
      for (const key of Object.keys(checkpointBuckets)) delete checkpointBuckets[key];
      seenEventIds.clear();
    }
    const touchedBuckets = new Set();
    let recordsProcessed = 0;
    let eventsAggregated = 0;
    let nextOffset = offset;
    let latestObservedAt = resumeCheckpoint && typeof checkpoint?.latestObservedAt === "string"
      ? checkpoint.latestObservedAt
      : null;
    if (offset < stat.size) {
      const { iterateQueueLines } = require("../../upload-queue");
      for await (const line of iterateQueueLines(eventsHandle, offset, stat.size)) {
          if (!line.complete) break;
          recordsProcessed += 1;
          nextOffset = line.start + line.bytes.length;
          let event;
          try {
            event = JSON.parse(line.bytes.toString("utf8"));
          } catch {
            continue;
          }
          if (event?.kind !== "codex_local_work_usage") continue;
          const eventId = typeof event.eventId === "string" && event.eventId.length > 0
            ? `id:${event.eventId}`
            : `sha256:${crypto.createHash("sha256").update(line.bytes).digest("hex")}`;
          if (seenEventIds.has(eventId)) continue;
          const observedAt = typeof event.observedAt === "string" ? event.observedAt : "";
          const bucketStart = toUtcHalfHourStart(observedAt);
          const usage = event.usage && typeof event.usage === "object" ? event.usage : {};
          const fields = ["input", "cacheRead", "cacheWrite", "output", "reasoning", "total"];
          if (!bucketStart || fields.some((field) => !Number.isSafeInteger(Number(usage[field])) || Number(usage[field]) < 0)) {
            continue;
          }
          seenEventIds.add(eventId);
          const model = normalizeModelInput(event.model) || "codex-local-work";
          const key = bucketKey("codex", model, bucketStart);
          const contribution = checkpointBuckets[key] || initTotals();
          addTotals(contribution, eventContribution(usage, event.conversationCount));
          checkpointBuckets[key] = normalizeContribution(contribution);
          eventsAggregated += 1;
          if (!latestObservedAt || observedAt > latestObservedAt) latestObservedAt = observedAt;
      }
    }
    for (const [key, desired] of Object.entries(checkpointBuckets)) {
      const parsed = parseBucketKey(key);
      if (parsed.source !== "codex" || !parsed.hourStart) continue;
      const bucket = getHourlyBucket(state, "codex", parsed.model, parsed.hourStart);
      const applied = normalizeContribution(bucket.codexLocalWorkContribution);
      if (sameContribution(applied, desired)) continue;
      // A cursor rebuild removes this marker with the bucket. Re-applying the
      // detached ledger contribution then restores the same aggregate without
      // replaying every event into the new bucket.
      if (applied && covers(bucket.totals, applied)) subtractTotals(bucket.totals, applied);
      addTotals(bucket.totals, desired);
      bucket.codexLocalWorkContribution = desired;
      touchedBuckets.add(key);
    }
    const bucketsQueued = await enqueueTouchedBuckets({ queuePath, hourlyState: state, touchedBuckets });
    if (bucketsQueued > 0) state.updatedAt = new Date().toISOString();
    const finalStat = await eventsHandle.stat();
    if (finalStat.size < nextOffset) {
      throw new Error("Codex local Work event ledger changed during sync");
    }
    const prefixLength = Math.min(nextOffset, 64 * 1024);
    let prefixHash = null;
    if (prefixLength > 0) {
      const prefix = Buffer.alloc(prefixLength);
      const { bytesRead } = await eventsHandle.read(prefix, 0, prefixLength, 0);
      if (bytesRead !== prefixLength) {
        throw new Error("Codex local Work event ledger changed during sync");
      }
      prefixHash = crypto.createHash("sha256").update(prefix).digest("hex");
    }
    writeJsonAtomicSync(checkpointPath, {
      version: 1,
      offset: nextOffset,
      prefixLength,
      prefixHash,
      eventIds: [...seenEventIds].sort(),
      buckets: checkpointBuckets,
      latestObservedAt,
      updatedAt: new Date().toISOString(),
    });
    cursors.hourly = state;
    cursors.codexLocalWork = {
      offset: nextOffset,
      latestObservedAt,
      updatedAt: new Date().toISOString(),
    };
    return { recordsProcessed, eventsAggregated, bucketsQueued };
    } finally {
      await eventsHandle.close();
    }
  }

  return { parseCodexLocalWorkIncremental };
}

module.exports = { createCodexLocalWorkAdapter };
