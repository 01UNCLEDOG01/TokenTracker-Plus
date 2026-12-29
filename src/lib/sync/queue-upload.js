"use strict";
// E3-C Batch 2: queue batch reader, cloud drain and upload-state markers extracted
// from src/commands/sync.js. Function bodies are byte-identical to the baseline
// except the relocated lazy require of ../local-api (was ../lib/local-api).
const fs = require("node:fs/promises");
const { constants: fsConstants } = require("node:fs");
const path = require("node:path");
const { functionUrlFor, fetchFunctionResponse } = require("../function-url");
const { parseRetryAfterMs } = require("../upload-throttle");
const { iterateQueueLines, sessionSnapshotMs, UPLOAD_INFLIGHT_FILE } = require("../upload-queue");
const { readTraeEvidencePools, evidenceRowsForUpload } = require("../trae-fold-evidence");
const { readJson, writeJson } = require("../fs");

const UPLOAD_BUDGET_MS = 90_000;

async function safeStatSize(p) {
  try {
    const st = await fs.stat(p);
    return st && st.isFile() ? st.size : 0;
  } catch (err) {
    // A missing queue path is a legitimate empty backlog. Every other stat
    // failure is a real read fault: silently converting it to 0 would let a
    // drain report success with pending rows skipped.
    if (err && (err.code === "ENOENT" || err.code === "ENOTDIR")) return 0;
    throw err;
  }
}

const INGEST_SLUG = "tokentracker-ingest";

const MAX_INGEST_BUCKETS = 500;
const CLOUD_PRIORITY_REPLAY_VERSION = 1;
// Non-blocking read so an unexpected FIFO/device-shaped queue path cannot park
// the single-handle open. Windows has no O_NONBLOCK (0), where the fstat check
// below still rejects non-regular files immediately after open.
const QUEUE_OPEN_FLAGS = fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK || 0);
const MAX_ASTUDIO_UNDATED_ROWS = 200;
const MAX_ASTUDIO_UNDATED_BYTES = 256 * 1024;

function normalizeAstudioUndatedRecord(record) {
  if (!record || record.kind !== "astudio_undated") return null;
  if (String(record.source || "").toLowerCase() !== "astudio") return null;
  if (!Array.isArray(record.snapshot) || record.snapshot.length > MAX_ASTUDIO_UNDATED_ROWS) return null;
  const rows = [];
  for (const entry of record.snapshot) {
    if (!entry || typeof entry !== "object") return null;
    const model = typeof entry.model === "string" ? entry.model.trim() : "";
    const dateQuality = typeof entry.date_quality === "string" ? entry.date_quality.trim() : "unknown";
    if (!model || model.length > 200 || !dateQuality || dateQuality.length > 64) return null;
    const fields = [
      "input_tokens",
      "cached_input_tokens",
      "cache_creation_input_tokens",
      "output_tokens",
      "reasoning_output_tokens",
      "total_tokens",
    ];
    const nums = {};
    for (const key of fields) {
      const n = Number(entry[key] ?? 0);
      if (!Number.isSafeInteger(n) || n < 0) return null;
      nums[key] = n;
    }
    if (nums.total_tokens <= 0) continue;
    rows.push({
      model,
      date_quality: dateQuality,
      token_split_unknown: entry.token_split_unknown === true,
      ...nums,
      conversation_count_unknown: entry.conversation_count_unknown !== false,
      cost_is_partial: entry.cost_is_partial !== false,
    });
  }
  if (JSON.stringify(rows).length > MAX_ASTUDIO_UNDATED_BYTES) return null;
  return rows;
}

async function markUploadInFlight(queueStatePath) {
  try {
    await writeJson(path.join(path.dirname(queueStatePath), UPLOAD_INFLIGHT_FILE), { since: new Date().toISOString() });
  } catch {
    // The overlay only ever loses credit here, never correctness.
  }
}

async function clearUploadInFlight(queueStatePath) {
  try {
    await fs.unlink(path.join(path.dirname(queueStatePath), UPLOAD_INFLIGHT_FILE));
  } catch {
    // Never uploaded, or already cleared by another drain.
  }
}

async function markCloudBaseline(queueStatePath, state, { voidBaseline = false, confirmed = true } = {}) {
  if (voidBaseline) delete state.cloudBaselineOffset;
  else if (state.cloudBaselineOffset === (Number(state.offset) || 0)) {
    await clearUploadInFlight(queueStatePath);
    return;
  } else if (!confirmed) {
    await clearUploadInFlight(queueStatePath);
    return;
  } else state.cloudBaselineOffset = Number(state.offset) || 0;
  state.updatedAt = new Date().toISOString();
  try {
    await writeJson(queueStatePath, state);
  } catch {
    // A state file we cannot write only costs the overlay its next round of
    // credit; it can never make the overlay report a wrong number.
  }
  await clearUploadInFlight(queueStatePath);
}

async function drainQueueToCloud({ baseUrl, anonKey, deviceToken, queuePath, queueStatePath, maxBatches = 5, batchSize = 200, maxDurationMs = UPLOAD_BUDGET_MS, canUpload = () => true }) {
  const state = (await readJson(queueStatePath)) || { offset: 0 };
  let offset = Number(state.offset || 0);
  let inserted = 0;
  let skipped = 0;
  let batches = 0;
  let cloudAccess = null;
  const uploadId = crypto.randomUUID();
  const deadline = Date.now() + maxDurationMs;
  let batchBudget = Math.min(maxBatches, 100);
  let requestSignal = null;
  const resultSoFar = () => ({ inserted, skipped, batches, ...(cloudAccess?.next_allowed_at ? { cloudAccess } : {}) });

  const limit = Math.min(Math.max(1, Math.floor(Number(batchSize || 200))), MAX_INGEST_BUCKETS);
  // TRAE cache-fold evidence rides the FIRST batch of a drain (owner report
  // 2026-11-15: the account view billed TRAE CN at the ceiling because the
  // cloud had no measured pools). Read lazily so a drain that never reaches a
  // batch pays nothing; a device with no TRAE history uploads nothing, so it
  // can never clobber a real pool cloud-side. If the read fails, the drain
  // proceeds without evidence — the next sync retries.
  let evidenceRows = null;
  let queueSize = 0;

  try {
    // Stat inside the failure boundary so a real stat fault voids the ambiguous
    // baseline and clears the in-flight marker just like a failed queue read.
    queueSize = await safeStatSize(queuePath);
    for (let batch = 0; batch < batchBudget; batch++) {
      if (Date.now() >= deadline) break;
      if (offset >= queueSize) break;
      const result = await readQueueBatch(queuePath, offset, limit);
      // A states-only or undated-snapshot tail is still a meaningful upload:
      // it advances the canonical session/undated corrections cloud-side.
      if (
        result.buckets.length === 0 &&
        result.sessionStates.length === 0 &&
        (result.astudioUndated ?? null) === null
      ) {
        // Complete ignored control/malformed rows need no cloud request, but
        // must not leave a permanent pending tail. Incomplete bytes stay put.
        if (result.nextOffset > offset) {
          offset = result.nextOffset;
          state.offset = offset;
          await markCloudBaseline(queueStatePath, state, { confirmed: true });
        }
        break;
      }

      const root = baseUrl.replace(/\/$/, "");
      const headers = {
        "Content-Type": "application/json",
        Accept: "application/json",
        Authorization: `Bearer ${deviceToken}`,
      };
      if (anonKey) headers.apikey = anonKey;
      // Re-read after parsing/each batch so switching off stops an active drain.
      if (!canUpload()) break;
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) break;
      requestSignal = AbortSignal.timeout(Math.max(1, Math.ceil(remainingMs)));
      // Raise the in-flight marker before the request: the account view must not
      // pad a cloud read with a delta while this batch may already be applied
      // cloud-side. It stays raised across the rest of the drain (the next batch
      // raises it again) and is cleared by the closing markCloudBaseline, so a
      // process that dies mid-request leaves it for the next drain to clear.
      await markUploadInFlight(queueStatePath);
      if (evidenceRows === null) {
        try {
          evidenceRows = evidenceRowsForUpload(await readTraeEvidencePools());
        } catch {
          evidenceRows = [];
        }
      }
      const batchEvidence = batch === 0 ? evidenceRows : [];
      const res = await fetchFunctionResponse(
        functionUrlFor(root, INGEST_SLUG, { anonKey }),
        {
        method: "POST",
        headers,
        signal: requestSignal,
        body: JSON.stringify({
          upload_id: uploadId,
          hourly: result.buckets,
          ...(result.sessionStates.length > 0
            ? { account_session_states: result.sessionStates }
            : {}),
          // Presence of the key matters: an empty array is an explicit
          // "no undated AStudio history" snapshot that clears a stale cloud
          // snapshot after a local correction/removal.
          ...((result.astudioUndated ?? null) !== null
            ? { astudio_undated: result.astudioUndated }
            : {}),
          ...(batchEvidence.length > 0 ? { trae_evidence: batchEvidence } : {}),
        }),
      });

      const rawText = await res.text();
      let data = {};
      try { data = JSON.parse(rawText); } catch { data = {}; }
      if (!res.ok) {
        const err = new Error(`HTTP ${res.status}: ${rawText.substring(0, 500)}`);
        err.status = res.status;
        err.code = res.status === 401 ? "CLOUD_DEVICE_TOKEN_REJECTED"
          : typeof data?.code === "string" ? data.code
            : res.status === 403 ? "CLOUD_UPLOAD_FORBIDDEN" : "CLOUD_UPLOAD_FAILED";
        const retryAfter = res.headers?.get?.("Retry-After") ?? null;
        const retryAfterMs = parseRetryAfterMs(retryAfter);
        if (retryAfterMs !== null) err.retryAfterMs = retryAfterMs;
        throw err;
      }

      cloudAccess = data;
      if (data.upload_scope === "community") batchBudget = Math.min(batchBudget, 10);
      inserted += Number(data?.inserted || 0);
      skipped += Number(data?.skipped || 0);
      batches += 1;

      offset = result.nextOffset;
      state.offset = offset;
      state.cloudBaselineOffset = offset;
      state.updatedAt = new Date().toISOString();
      await writeJson(queueStatePath, state);
    }
  } catch (error) {
    // A bounded drain can finish partially without discarding successful
    // offsets or the server cooldown. Other failures retain their retry path.
    const requestTimedOut = requestSignal?.aborted && requestSignal.reason?.name === "TimeoutError" &&
      (error === requestSignal.reason || error.name === "TimeoutError" || error.name === "AbortError");
    // The pending overlay may only add rows the cloud does NOT hold, and an
    // ambiguous failure (no response, a 5xx, a timeout) leaves that unknown: the
    // server may have applied the batch while our offset never moved. Void the
    // watermark so the overlay stands down. A 4xx is definitive - nothing was
    // applied - so whatever watermark already stood is left untouched; either
    // way this drain confirms nothing and must not reassert the offset.
    const ambiguous = !Number.isFinite(Number(error?.status)) || Number(error.status) >= 500;
    await markCloudBaseline(queueStatePath, state, { voidBaseline: ambiguous || requestTimedOut, confirmed: false });
    if (!requestTimedOut || batches === 0) {
      error.uploadResult = resultSoFar();
      throw error;
    }
  }
  // Only a drain that got a confirming response from the cloud reasserts the
  // watermark (the in-loop write already did when a batch landed). A no-op drain
  // still calls through to clear a marker a killed process may have left, but
  // must not rederive the watermark from an offset whose last attempt went
  // unanswered.
  await markCloudBaseline(queueStatePath, state, { confirmed: batches > 0 });
  return resultSoFar();
}

// One-time history replay for the retained Codex Priority token subsets.
//
// The cloud only started keeping priority_input_tokens & friends in step 61, so
// rows uploaded before that carry Standard-only numbers and the account view
// under-bills them. The local queue is append-only and the cloud upsert is keyed
// by (user,device,hour,source,model), so re-sending the queue is idempotent: it
// overwrites the same rows with the same tokens plus the missing Priority
// columns. The cursor lives in the queue state (`cloudPriorityReplayOffset`) so
// an interrupted replay resumes where it stopped, and the version marker stops
// any further pass once the tail is reached.
async function replayQueueForPriorityCloudCost({ baseUrl, anonKey, deviceToken, queuePath, queueStatePath, maxBatches = 200, batchSize = 200, maxDurationMs = UPLOAD_BUDGET_MS, canUpload = () => true }) {
  const state = (await readJson(queueStatePath)) || {};
  if (state.cloudPriorityReplayVersion === CLOUD_PRIORITY_REPLAY_VERSION) {
    return { replayed: true, batches: 0, inserted: 0, skipped: 0 };
  }
  // Only the already-uploaded prefix needs the backfill, and only that prefix is
  // guaranteed to stay byte-identical: compactPendingQueue copies [0, offset)
  // verbatim and rewrites only the pending tail. Targeting the drain watermark
  // therefore keeps this cursor valid across a compaction, and the untouched
  // tail is uploaded by the ordinary drain with its Priority keys already in
  // place.
  const queueSize = await safeStatSize(queuePath);
  const drainOffset = Math.max(0, Math.floor(Number(state.offset || 0)));
  const replayLimit = Math.min(queueSize, drainOffset);
  if (replayLimit <= 0) {
    state.cloudPriorityReplayVersion = CLOUD_PRIORITY_REPLAY_VERSION;
    delete state.cloudPriorityReplayOffset;
    state.updatedAt = new Date().toISOString();
    await writeJson(queueStatePath, state);
    return { replayed: true, batches: 0, inserted: 0, skipped: 0 };
  }

  let offset = Math.min(Number(state.cloudPriorityReplayOffset || 0), replayLimit);
  const limit = Math.min(Math.max(1, Math.floor(Number(batchSize || 200))), MAX_INGEST_BUCKETS);
  const batchBudget = Math.min(Math.max(1, Math.floor(Number(maxBatches || 200))), 10_000);
  const uploadId = `priority-replay-${crypto.randomUUID()}`;
  const root = baseUrl.replace(/\/$/, "");
  const headers = { "Content-Type": "application/json", Accept: "application/json", Authorization: `Bearer ${deviceToken}` };
  if (anonKey) headers.apikey = anonKey;
  const deadline = Date.now() + maxDurationMs;
  let inserted = 0;
  let skipped = 0;
  let batches = 0;

  for (let batch = 0; batch < batchBudget; batch++) {
    if (offset >= replayLimit) break;
    if (Date.now() >= deadline) break;
    if (!canUpload()) break;
    const result = await readQueueBatch(queuePath, offset, limit);
    if (result.nextOffset <= offset) break;
    if (result.buckets.length > 0) {
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) break;
      const signal = AbortSignal.timeout(Math.max(1, Math.ceil(remainingMs)));
      const res = await fetchFunctionResponse(
        functionUrlFor(root, INGEST_SLUG, { anonKey }),
        {
          method: "POST",
          headers,
          signal,
          body: JSON.stringify({ upload_id: uploadId, hourly: result.buckets }),
        },
      );
      const rawText = await res.text();
      let data = {};
      try { data = JSON.parse(rawText); } catch { data = {}; }
      if (!res.ok) {
        const err = new Error(`HTTP ${res.status}: ${rawText.substring(0, 500)}`);
        err.status = res.status;
        err.code = res.status === 401 ? "CLOUD_DEVICE_TOKEN_REJECTED"
          : typeof data?.code === "string" ? data.code
            : res.status === 403 ? "CLOUD_UPLOAD_FORBIDDEN" : "CLOUD_UPLOAD_FAILED";
        err.priorityReplayResult = { replayed: false, batches, inserted, skipped };
        throw err;
      }
      inserted += Number(data?.inserted || 0);
      skipped += Number(data?.skipped || 0);
      batches += 1;
    }
    offset = result.nextOffset;
    state.cloudPriorityReplayOffset = offset;
    state.updatedAt = new Date().toISOString();
    await writeJson(queueStatePath, state);
  }

  const complete = offset >= replayLimit;
  if (complete) {
    state.cloudPriorityReplayVersion = CLOUD_PRIORITY_REPLAY_VERSION;
    delete state.cloudPriorityReplayOffset;
    state.updatedAt = new Date().toISOString();
    await writeJson(queueStatePath, state);
  }
  return { replayed: complete, batches, inserted, skipped };
}

async function readQueueBatch(queuePath, startOffset, maxBuckets) {
  const empty = { buckets: [], sessionStates: [], nextOffset: startOffset };
  // Open once, then inspect the opened file handle (fstat). Avoids the
  // stat-then-open-by-path TOCTOU window flagged by CodeQL js/file-system-race;
  // the size and bytes always come from the same descriptor.
  let handle;
  try {
    handle = await fs.open(queuePath, QUEUE_OPEN_FLAGS);
  } catch (err) {
    // Missing / non-regular paths are the documented empty-batch cases
    // (baseline stat() returned null or !isFile()). Every other open failure
    // (permissions, I/O, descriptor exhaustion) must propagate to the caller.
    if (err && (err.code === "ENOENT" || err.code === "ENOTDIR" || err.code === "EISDIR")) return empty;
    // A non-regular path can fail open before fstat (e.g. socket ENXIO or an
    // unreadable FIFO EACCES). Match the baseline stat(!isFile) -> empty result
    // without re-opening; a real regular-file failure still propagates.
    if (err && ["EACCES", "EPERM", "EOPNOTSUPP", "ENXIO"].includes(err.code)) {
      try {
        const st = await fs.stat(queuePath);
        if (!st.isFile()) return empty;
      } catch {
        // Keep the original open error if the type probe itself fails.
      }
    }
    throw err;
  }
  let primaryError = null;
  try {
    // fstat failures are real read failures: let them propagate, but always
    // release the descriptor before returning the error to the caller.
    const st = await handle.stat();
    if (!st.isFile() || startOffset >= st.size) return empty;

    const bucketMap = new Map();
    // Account session states (kind: "account_session_state") are queue
    // control records, not usage rows: collect them separately so they ride
    // the same upload (after the bucket rows in file order) without entering
    // the bucket stream. Keyed by (source, session_id), use the strictly newer
    // snapshot_verified_at and retain the first row on ties, matching account
    // truth even after a clock rollback. Only one observation per session may
    // reach the ingest batch (duplicates would affect one ON CONFLICT row twice).
    // snapshot_verified_at rides along verbatim from the ORIGINAL fetch, so a
    // transport retry never fakes logical freshness.
    //
    // Batching: session-state records count toward the SAME per-batch record
    // cap (maxBuckets) as bucket rows. The ingest edge rejects a request with
    // more than 500 states (HTTP 400); before they counted, a states-heavy
    // queue (a fresh device's first 30-day TRAE sync appends one record per
    // observed session) was read in ONE uncapped batch - the 400 left the
    // queue offset untouched and every retry re-read the identical oversized
    // request, a permanent upload failure. The configured batch is capped at
    // MAX_INGEST_BUCKETS=500, so every request stays within the edge limit.
    const sessionStateMap = new Map();
    const sessionStateStamps = new Map();
    let astudioUndated = null;
    let offset = startOffset;
    let linesRead = 0;
    for await (const record of iterateQueueLines(handle, startOffset, st.size)) {
      // A producer may still be writing the last row; retry it once complete.
      if (!record.complete) break;
      const line = record.bytes.toString("utf8");
      offset += record.bytes.length;
      if (!line.trim()) continue;
      let bucket;
      try {
        bucket = JSON.parse(line);
      } catch (_e) {
        continue;
      }
      if (bucket?.kind === "account_session_state") {
        if (typeof bucket.source === "string" && typeof bucket.session_id === "string" && bucket.session_id.trim()) {
          const ssSource = bucket.source.trim().toLowerCase();
          const stateKey = ssSource + "|" + bucket.session_id.trim();
          const sessionState = {
            source: ssSource,
            session_id: bucket.session_id.trim(),
            model: typeof bucket.model === "string" ? bucket.model : "",
            bucket_start: typeof bucket.bucket_start === "string" ? bucket.bucket_start : "",
            input_tokens: Number(bucket.input_tokens) || 0,
            output_tokens: Number(bucket.output_tokens) || 0,
            cached_input_tokens: Number(bucket.cached_input_tokens) || 0,
            cache_creation_input_tokens: Number(bucket.cache_creation_input_tokens) || 0,
            reasoning_output_tokens: Number(bucket.reasoning_output_tokens) || 0,
            total_tokens: Number(bucket.total_tokens) || 0,
            // TRAE CN bill money rides the canonical observation to the account
            // view's credits card (display metric only — never cost). Omitted
            // when the record predates the capture.
            ...(Number(bucket.credits) > 0 ? { credits: Number(bucket.credits) } : {}),
            ...(Number(bucket.cost_cny) > 0 ? { cost_cny: Number(bucket.cost_cny) } : {}),
            ...(typeof bucket.snapshot_verified_at === "string" && bucket.snapshot_verified_at
              ? { snapshot_verified_at: bucket.snapshot_verified_at }
              : {}),
          };
          const priorState = sessionStateMap.get(stateKey);
          const verifiedMs = sessionSnapshotMs(bucket);
          const priorVerifiedMs = sessionStateStamps.get(stateKey) ?? null;
          if (!priorState || (verifiedMs !== null && (priorVerifiedMs === null || verifiedMs > priorVerifiedMs))) {
            sessionStateMap.set(stateKey, sessionState);
            sessionStateStamps.set(stateKey, verifiedMs);
          }
          // Counted like a bucket row: the record rides THIS batch and its
          // bytes are covered by nextOffset, so the next batch resumes right
          // after it.
          linesRead += 1;
          if (linesRead >= maxBuckets) break;
        }
        continue;
      }
      if (bucket?.kind === "astudio_undated") {
        const snapshot = normalizeAstudioUndatedRecord(bucket);
        if (snapshot !== null) {
          // The producer appends a full snapshot only when it changes; file
          // order is chronological, so the last record in this batch wins.
          astudioUndated = snapshot;
          linesRead += 1;
          if (linesRead >= maxBuckets) break;
        }
        continue;
      }
      // Pre-release watermark records from this feature branch's dev queues
      // are obsolete control records: drop them instead of letting them enter
      // the bucket stream (they carry no hour_start and would be skipped
      // downstream anyway, but be explicit).
      if (bucket?.kind === "account_sync_watermark") continue;
      const hourStart = typeof bucket?.hour_start === "string" ? bucket.hour_start : null;
      if (!hourStart) continue;
      const source = (typeof bucket?.source === "string" ? bucket.source.trim().toLowerCase() : "") || "codex";
      const model = (typeof bucket?.model === "string" ? bucket.model.trim() : "") || "unknown";
      bucket.source = source;
      bucket.model = model;
      // Apply the same legacy-row corrections every local reader applies
      // (local-api readQueueData / project queue / wrapped aggregator). Without
      // this the cloud permanently kept the RAW legacy values — e.g. old Codex
      // rows whose input_tokens still include cached tokens (6-7x inflated) —
      // while the local dashboard showed corrected numbers.
      bucket = require("../local-api").normalizeQueueRow(bucket);
      if (source === "openai") {
        const spaceHash = typeof bucket?.official_space_hash === "string"
          ? bucket.official_space_hash.trim().toLowerCase()
          : "";
        if (spaceHash) bucket.official_space_hash = spaceHash;
        const mapKey = `${source}|${model}|${hourStart}|${spaceHash}`;
        const prev = bucketMap.get(mapKey);
        const nextMs = typeof bucket?.official_observed_at === "string" && bucket.official_observed_at.trim()
          ? Date.parse(bucket.official_observed_at.trim())
          : NaN;
        const prevMs = prev && typeof prev.official_observed_at === "string" && prev.official_observed_at.trim()
          ? Date.parse(prev.official_observed_at.trim())
          : NaN;
        const shouldSet = !prev
          || !Number.isFinite(prevMs)
          || (Number.isFinite(nextMs) && nextMs >= prevMs);
        if (shouldSet) {
          if (
            bucket.official_record_state !== "tombstone"
            && bucket.official_retire_legacy_tokens == null
            && prev
            && prev.official_record_state !== "tombstone"
            && prev.official_retire_legacy_tokens != null
          ) {
            bucket = { ...bucket, official_retire_legacy_tokens: prev.official_retire_legacy_tokens };
          }
          bucketMap.set(mapKey, bucket);
        }
      } else {
        bucketMap.set(`${source}|${model}|${hourStart}`, bucket);
      }
      linesRead += 1;
      if (linesRead >= maxBuckets) break;

    }

    return {
      buckets: Array.from(bucketMap.values()),
      sessionStates: Array.from(sessionStateMap.values()),
      ...(astudioUndated !== null ? { astudioUndated } : {}),
      nextOffset: offset,
    };
  } catch (err) {
    primaryError = err;
    throw err;
  } finally {
    try {
      await handle.close();
    } catch (closeErr) {
      // Preserve the primary open/read/fstat error; surface a close-only error.
      if (!primaryError) throw closeErr;
    }
  }
}

module.exports = {
  safeStatSize,
  markUploadInFlight,
  clearUploadInFlight,
  markCloudBaseline,
  drainQueueToCloud,
  replayQueueForPriorityCloudCost,
  CLOUD_PRIORITY_REPLAY_VERSION,
  readQueueBatch,
  UPLOAD_BUDGET_MS,
  INGEST_SLUG,
  MAX_INGEST_BUCKETS,
};
