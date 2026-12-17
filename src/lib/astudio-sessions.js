"use strict";

// AStudio (讯飞 astron-studio 桌面端) conversation sessions.
//
// Evidence layers, in trust order:
//   1. `turn.gateway-usage.updated` request settlements in state.sqlite
//      (requestId, requested/effective model, timestamp, token usage).
//   2. AStudio's own overlay rollout JSONL (`acode-home-overlay/sessions/...`):
//      turn_context model + token_count cumulative/delta usage per call. This
//      is an existing durable app asset and covers history after the state DB
//      prunes its runtime events. We read only metadata/usage, never content.
//   3. `thread.token-usage.updated` cumulative snapshots (thread total
//      authority), plus their reported per-event deltas as a last-resort dated
//      source when no call ledger exists for a thread.
//   4. A small content-free facts ledger owned by TokenTracker so confirmed
//      requestIds/models/times/usage survive event pruning, restart, sidecar
//      rebuild and install upgrade.
//
// Usage not covered by real call facts is never dated by the thread's current
// selection, updated_at, creation time or the first retained event. It stays
// in the session/history ledger as explicit date-quality metadata and is kept
// out of the dated usage buckets.
//
// This reader turns that into the shared session-row shape (same contract as
// the kiro-cli-transcript lane): one row per thread that actually produced
// token usage.

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { DatabaseSync } = require("node:sqlite");
const { resolveAStudioPaths } = require("./astudio-limits");
const {
  resolveAstudioFactsPath,
  resolveAstudioOverlaySessionsRoot,
  acquireAstudioFactsLock,
  extractGatewayUsage,
  extractRolloutUsage,
  extractThreadTotalsUsage,
  extractThreadDeltaUsage,
  validateUsageFields,
  loadAstudioFacts,
  saveAstudioFactsIfChanged,
  readRolloutUsageFacts,
  mergeRolloutCalls,
  mergeGatewayRequest,
  bindRolloutCallsToThread,
  linkGatewayRequestsForThread,
  callsForThread,
} = require("./astudio-usage-facts");

const SIDECAR_VERSION = 53; // must match session-analytics.js
const USAGE_SOURCE = "astudio-conversation-db";
const TOKEN_USAGE_EVENT = "thread.token-usage.updated";
const GATEWAY_USAGE_EVENT = "turn.gateway-usage.updated";

// Process-level row cache keyed by the resolved db path (the sidecar is the
// cross-process store; this only spares a re-parse within one build).
const rowCache = new Map();

function dbStatKey(dbPath) {
  try {
    const stat = fs.statSync(dbPath);
    return `${stat.mtimeMs}:${stat.size}`;
  } catch {
    return null;
  }
}

function listFilesUnder(root, suffix) {
  const out = [];
  if (!root || !fs.existsSync(root)) return out;
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.isFile() && full.endsWith(suffix)) out.push(full);
    }
  }
  return out.sort();
}

async function dependencySignature(home, dbPath) {
  const hashFile = async (file) => {
    try {
      const data = await fs.promises.readFile(file);
      return crypto.createHash("sha256").update(data).digest("hex");
    } catch {
      return "absent";
    }
  };
  const facts = await hashFile(resolveAstudioFactsPath(home));
  const overlayRoot = resolveAstudioOverlaySessionsRoot(dbPath);
  const rolloutParts = [];
  for (const file of listFilesUnder(overlayRoot, ".jsonl")) {
    const rel = path.relative(overlayRoot, file).split(path.sep).join("/");
    try {
      const stat = await fs.promises.stat(file);
      rolloutParts.push(`${rel}:${stat.size}:${stat.mtimeMs}`);
    } catch {
      rolloutParts.push(`${rel}:absent`);
    }
  }
  return `facts:${facts}|rollout:${rolloutParts.join(",")}`;
}

function finite(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function optionalFinite(value) {
  if (value == null || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function readThreads(db) {
  return db.prepare(
    "SELECT thread_id, project_id, title, model_selection_json, created_at, updated_at FROM projection_threads"
  ).all();
}

function readTurnCounts(db) {
  const counts = new Map();
  for (const row of db.prepare("SELECT thread_id, COUNT(*) AS n FROM projection_turns GROUP BY thread_id").all()) {
    counts.set(String(row.thread_id), Number(row.n));
  }
  return counts;
}

function readProviderThreadIds(db) {
  const map = new Map();
  for (const row of db.prepare(
    `SELECT thread_id, event_json FROM provider_runtime_events
     WHERE event_type IN (?, ?) ORDER BY sequence`,
  ).all(TOKEN_USAGE_EVENT, GATEWAY_USAGE_EVENT)) {
    let event;
    try {
      event = JSON.parse(row.event_json);
    } catch {
      continue;
    }
    const providerThreadId =
      event?.providerRefs?.providerThreadId ||
      event?.raw?.payload?.threadId ||
      null;
    if (providerThreadId) map.set(String(row.thread_id), String(providerThreadId));
  }
  return map;
}

// Collect retained cumulative token events. The LAST token-usage event is the
// thread authority; earlier events are also kept because their reported delta
// fields can provide dated evidence when there are no call facts yet.
function readTokenUsageByThread(db) {
  const byThread = new Map();
  for (const row of db.prepare(
    `SELECT thread_id, sequence, event_json FROM provider_runtime_events
     WHERE event_type = ? ORDER BY sequence`,
  ).all(TOKEN_USAGE_EVENT)) {
    let event;
    try {
      event = JSON.parse(row.event_json);
    } catch {
      continue;
    }
    const usage = event?.payload?.usage;
    if (!usage) continue;
    const at = typeof event.createdAt === "string" && Number.isFinite(Date.parse(event.createdAt))
      ? new Date(event.createdAt).toISOString()
      : null;
    const totalsRaw = extractThreadTotalsUsage(usage);
    const deltaRaw = extractThreadDeltaUsage(usage);
    const fallbackTotal = (() => {
      const candidates = [
        usage.totalProcessedTokens,
        usage.usedTokens,
        Number.isFinite(Number(usage.totalInputTokens)) && Number.isFinite(Number(usage.totalOutputTokens))
          ? Number(usage.totalInputTokens) + Number(usage.totalOutputTokens)
          : null,
      ];
      for (const candidate of candidates) {
        const n = optionalFinite(candidate);
        if (n != null && n > 0) return n;
      }
      return null;
    })();
    const threadId = String(row.thread_id);
    const eventRecord = {
      sequence: Number(row.sequence),
      at,
      totalsRaw,
      deltaRaw,
      fallbackTotal,
      lifecycleGeneration:
        event?.lifecycleGeneration ??
        event?.payload?.lifecycleGeneration ??
        event?.raw?.payload?.lifecycleGeneration ??
        null,
      validation: totalsRaw ? validateUsageFields(totalsRaw) : null,
    };
    const prior = byThread.get(threadId);
    if (!prior) {
      byThread.set(threadId, {
        events: [eventRecord],
        firstEventAt: at,
        eventCount: 1,
      });
    } else {
      prior.events.push(eventRecord);
      if (at && (!prior.firstEventAt || Date.parse(at) < Date.parse(prior.firstEventAt))) prior.firstEventAt = at;
      prior.eventCount += 1;
    }
  }
  return byThread;
}

// Gateway usage is the only retained state-DB layer that carries a requestId
// and both requested/effective models. Each requestId is one logical request;
// repeated "completed" events are revisions/dedupes, started events carry no
// usage. Invalid usage is retained here so the requestId does not disappear;
// validation decides whether it can be counted.
function readGatewayUsageByThread(db) {
  const byRequest = new Map();
  for (const row of db.prepare(
    `SELECT thread_id, sequence, event_json FROM provider_runtime_events
     WHERE event_type = ? ORDER BY sequence`,
  ).all(GATEWAY_USAGE_EVENT)) {
    let event;
    try {
      event = JSON.parse(row.event_json);
    } catch {
      continue;
    }
    const requests = Array.isArray(event?.payload?.requests) ? event.payload.requests : [];
    const at = typeof event.createdAt === "string" && Number.isFinite(Date.parse(event.createdAt))
      ? new Date(event.createdAt).toISOString()
      : null;
    for (const request of requests) {
      if (!request?.requestId) continue;
      if (request.status && request.status !== "completed") continue;
      const key = `${row.thread_id}\0${request.requestId}`;
      const prior = byRequest.get(key);
      if (prior && prior.sequence > Number(row.sequence)) continue;
      byRequest.set(key, {
        threadId: String(row.thread_id),
        requestId: String(request.requestId),
        responseId: request.responseId || null,
        sequence: Number(row.sequence),
        at,
        requestedModel: request.requestedModel || null,
        effectiveModel: request.effectiveModel || null,
        usage: request.usage || null,
      });
    }
  }
  const byThread = new Map();
  for (const request of byRequest.values()) {
    if (!byThread.has(request.threadId)) byThread.set(request.threadId, []);
    byThread.get(request.threadId).push(request);
  }
  return byThread;
}

// Canonical token accounting (same shared contract as CLAUDE.md):
// raw input includes cache reads; raw output includes reasoning. Dashboard
// formulas expect input_tokens = non-cached input, cached_input_tokens =
// cache reads, output_tokens = full output with reasoning as a subset.
// Kept for compatibility with callers/tests; the collector itself validates
// fields first and never uses this clamp to hide invalid cache/output data.
function canonicalUsage(rawInput, rawCached, rawOutput, rawReasoning) {
  const inputInclusive = Math.max(0, finite(rawInput));
  const cached = Math.min(Math.max(0, finite(rawCached)), inputInclusive);
  const output = Math.max(0, finite(rawOutput));
  const reasoning = Math.max(0, finite(rawReasoning));
  const input = inputInclusive - cached;
  return {
    input_tokens: input,
    cached_input_tokens: cached,
    cache_creation_input_tokens: 0,
    output_tokens: output,
    reasoning_output_tokens: reasoning,
    total_tokens: input + cached + output,
  };
}

function zeroTokens() {
  return {
    input_tokens: 0,
    cached_input_tokens: 0,
    cache_creation_input_tokens: 0,
    output_tokens: 0,
    reasoning_output_tokens: 0,
    total_tokens: 0,
  };
}

function addTokenTotals(target, tokens) {
  for (const field of [
    "input_tokens",
    "cached_input_tokens",
    "cache_creation_input_tokens",
    "output_tokens",
    "reasoning_output_tokens",
    "total_tokens",
  ]) target[field] = finite(target[field]) + finite(tokens?.[field]);
}

function bucketStartMs(ms) {
  return Math.floor(ms / 1_800_000) * 1_800_000;
}

function buildCallBuckets(calls) {
  const buckets = new Map();
  const invalidCalls = [];
  const known = zeroTokens();
  let countedCalls = 0;
  for (const call of calls || []) {
    if (!call?.validation?.valid || !call?.usage_canonical) {
      invalidCalls.push(call);
      continue;
    }
    const ms = Date.parse(call.occurred_at);
    if (!Number.isFinite(ms)) {
      invalidCalls.push({ ...call, validation: { ...(call.validation || {}), valid: false, errors: [...(call.validation?.errors || []), "invalid_occurred_at"] } });
      continue;
    }
    const tokens = call.usage_canonical;
    if (finite(tokens.total_tokens) <= 0) continue;
    const model = call.model || "unknown";
    const key = `${model}\0${bucketStartMs(ms)}`;
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = {
        timestamp: new Date(bucketStartMs(ms)).toISOString(),
        model,
        ...tokens,
        request_count: 0,
        request_count_known: true,
        request_id_known_count: 0,
        token_scope: "astudio_call",
        time_basis: "call_event",
        date_quality: "exact_event",
        history_complete: false,
      };
      buckets.set(key, bucket);
    } else {
      addTokenTotals(bucket, tokens);
    }
    bucket.request_count += 1;
    if (call.request_id) bucket.request_id_known_count += 1;
    countedCalls += 1;
    addTokenTotals(known, tokens);
  }
  return {
    buckets: [...buckets.values()].sort(
      (a, b) => a.timestamp.localeCompare(b.timestamp) || a.model.localeCompare(b.model),
    ),
    known,
    countedCalls,
    invalidCalls,
  };
}

function buildDeltaBuckets(events) {
  const buckets = new Map();
  const known = zeroTokens();
  let usedEvents = 0;
  for (const event of events || []) {
    if (!event?.at) continue;
    const ms = Date.parse(event.at);
    if (!Number.isFinite(ms)) continue;
    const delta = event.deltaRaw;
    if (!delta) continue;
    const check = validateUsageFields(delta);
    if (!check.valid || finite(check.canonical.total_tokens) <= 0) continue;
    const key = `unknown\0${bucketStartMs(ms)}`;
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = {
        timestamp: new Date(bucketStartMs(ms)).toISOString(),
        model: "unknown",
        ...check.canonical,
        request_count: 0,
        request_count_known: false,
        request_id_known_count: 0,
        token_scope: "thread_cumulative_delta",
        time_basis: "token_usage_event",
        date_quality: "cumulative_delta_event",
        history_complete: false,
      };
      buckets.set(key, bucket);
    } else {
      addTokenTotals(bucket, check.canonical);
    }
    usedEvents += 1;
    addTokenTotals(known, check.canonical);
  }
  return {
    buckets: [...buckets.values()].sort(
      (a, b) => a.timestamp.localeCompare(b.timestamp) || a.model.localeCompare(b.model),
    ),
    known,
    usedEvents,
  };
}

function snapshotTotalValue(event) {
  if (event?.validation?.valid) return event.validation.canonical.total_tokens;
  return event?.fallbackTotal ?? null;
}

function makeSnapshot(event, observedAt) {
  if (!event) return null;
  const validation = event.validation;
  const total = validation?.valid ? validation.canonical.total_tokens : event.fallbackTotal;
  if (!(finite(total) > 0)) return null;
  return {
    sequence: event.sequence,
    at: event.at,
    fields_valid: Boolean(validation?.valid),
    raw: validation?.raw || extractThreadTotalsUsage(event.totalsRaw) || null,
    canonical: validation?.valid ? validation.canonical : null,
    total_tokens: total,
    errors: validation?.errors || ["missing_usage"],
    lifecycle_generation: event.lifecycleGeneration ?? null,
    observed_at: observedAt,
  };
}

function snapshotSignature(snapshot) {
  if (!snapshot) return "";
  return JSON.stringify({
    sequence: snapshot.sequence,
    at: snapshot.at,
    fields_valid: Boolean(snapshot.fields_valid),
    raw: snapshot.raw || null,
    canonical: snapshot.canonical || null,
    total_tokens: snapshot.total_tokens,
    errors: snapshot.errors || [],
    lifecycle_generation: snapshot.lifecycle_generation ?? null,
  });
}

function selectSnapshot(events, storedSnapshot) {
  const rawLatest = events.length ? events[events.length - 1] : null;
  const stored = storedSnapshot || null;
  let selected = stored;
  let fromRaw = false;
  let changed = false;
  if (rawLatest && (!stored || rawLatest.sequence >= stored.sequence)) {
    const candidate = makeSnapshot(rawLatest, new Date().toISOString());
    if (candidate && (!stored || snapshotSignature(candidate) !== snapshotSignature(stored))) {
      selected = candidate;
      fromRaw = true;
      changed = true;
    } else if (candidate && !stored) {
      selected = candidate;
      fromRaw = true;
      changed = true;
    }
  }
  if (!selected && rawLatest) {
    selected = makeSnapshot(rawLatest, new Date().toISOString());
    fromRaw = Boolean(selected);
    changed = Boolean(selected);
  }
  return { snapshot: selected, fromRaw, changed, rawLatest };
}

function detectSnapshotReset(events, storedSnapshot, selectedSnapshot) {
  let reset = false;
  let previous = null;
  let previousTotal = null;
  for (const event of events) {
    const total = snapshotTotalValue(event);
    if (previousTotal != null && total != null && total < previousTotal) reset = true;
    if (
      previous != null &&
      event.lifecycleGeneration != null &&
      previous.lifecycleGeneration != null &&
      event.lifecycleGeneration !== previous.lifecycleGeneration
    ) {
      reset = true;
    }
    previous = event;
    previousTotal = total;
  }
  if (
    storedSnapshot &&
    selectedSnapshot &&
    selectedSnapshot.sequence > storedSnapshot.sequence &&
    finite(selectedSnapshot.total_tokens) > 0 &&
    finite(storedSnapshot.total_tokens) > 0 &&
    finite(selectedSnapshot.total_tokens) < finite(storedSnapshot.total_tokens)
  ) {
    reset = true;
  }
  return reset;
}

function makeUndated(
  evidence,
  {
    tokenSplitUnknown = false,
    dateQuality = "unknown",
    timeRange = null,
    timeBasis = "unknown_history_remainder",
  } = {},
) {
  const tokens = tokenSplitUnknown
    ? { ...zeroTokens(), total_tokens: finite(evidence.total_tokens) }
    : {
        input_tokens: finite(evidence.input_tokens),
        cached_input_tokens: finite(evidence.cached_input_tokens),
        cache_creation_input_tokens: finite(evidence.cache_creation_input_tokens),
        output_tokens: finite(evidence.output_tokens),
        reasoning_output_tokens: finite(evidence.reasoning_output_tokens),
        total_tokens: finite(evidence.total_tokens),
      };
  return {
    model: "unknown",
    date_quality: dateQuality,
    time_range: timeRange,
    tokens,
    token_split_unknown: Boolean(tokenSplitUnknown),
    request_count: 0,
    request_count_known: false,
    token_scope: "thread_cumulative_remainder",
    time_basis: timeBasis,
    history_complete: false,
  };
}

function residualTokens(total, known) {
  const out = zeroTokens();
  for (const field of [
    "input_tokens",
    "cached_input_tokens",
    "cache_creation_input_tokens",
    "output_tokens",
    "reasoning_output_tokens",
  ]) {
    out[field] = Math.max(0, finite(total[field]) - finite(known[field]));
  }
  out.total_tokens =
    out.input_tokens +
    out.cached_input_tokens +
    out.cache_creation_input_tokens +
    out.output_tokens;
  return out;
}

function tokensWithinSnapshot(known, snapshotCanonical) {
  for (const field of [
    "input_tokens",
    "cached_input_tokens",
    "cache_creation_input_tokens",
    "output_tokens",
    "reasoning_output_tokens",
    "total_tokens",
  ]) {
    if (finite(known[field]) > finite(snapshotCanonical[field])) return false;
  }
  return true;
}

function reconcileUsage({
  calls,
  events,
  snapshot,
  resetDetected,
  snapshotSource,
  observationWindow,
  persistedUndated,
}) {
  const callFacts = buildCallBuckets(calls);
  const validCallCount = callFacts.countedCalls;
  const callTotal = callFacts.known;
  let datedBuckets = [];
  let undatedUsage = [];
  let totalTokens = zeroTokens();
  let status = "no_usage";
  let conflict = false;
  let deltaFallback = false;
  let countedCalls = validCallCount;
  let requestCountKnown = validCallCount > 0;

  if (validCallCount > 0) {
    if (!snapshot || !(finite(snapshot.total_tokens) > 0)) {
      datedBuckets = callFacts.buckets;
      totalTokens = callTotal;
      status = "snapshot_missing_calls_authoritative";
    } else if (!snapshot.fields_valid) {
      datedBuckets = callFacts.buckets;
      totalTokens = callTotal;
      status = "snapshot_fields_invalid_events_authoritative";
      conflict = true;
    } else if (tokensWithinSnapshot(callTotal, snapshot.canonical)) {
      datedBuckets = callFacts.buckets;
      if (finite(callTotal.total_tokens) === finite(snapshot.canonical.total_tokens)) {
        totalTokens = snapshot.canonical;
        status = resetDetected ? "counter_reset_reconciled" : "reconciled";
      } else {
        const residual = residualTokens(snapshot.canonical, callTotal);
        totalTokens = snapshot.canonical;
        if (residual.total_tokens > 0) undatedUsage.push(makeUndated(residual));
        status = resetDetected ? "counter_reset_remainder_unknown" : "remainder_unknown";
      }
    } else {
      // A field (or the total) in the retained request facts exceeds the
      // cumulative snapshot. Do not clamp facts to the snapshot and do not
      // fabricate a positive remainder: the request facts are the granular
      // evidence and the discrepancy is exposed for recovery.
      datedBuckets = callFacts.buckets;
      totalTokens = callTotal;
      status = resetDetected ? "counter_reset_events_authoritative" : "snapshot_conflict_events_authoritative";
      conflict = true;
    }
  } else {
    const delta = buildDeltaBuckets(events);
    if (delta.usedEvents > 0) {
      deltaFallback = true;
      requestCountKnown = false;
      datedBuckets = delta.buckets;
      if (!snapshot || !(finite(snapshot.total_tokens) > 0)) {
        totalTokens = delta.known;
        status = "snapshot_missing_cumulative_deltas";
      } else if (!snapshot.fields_valid) {
        totalTokens = delta.known;
        status = "snapshot_fields_invalid_deltas_authoritative";
        conflict = true;
      } else if (tokensWithinSnapshot(delta.known, snapshot.canonical)) {
        totalTokens = snapshot.canonical;
        const residual = residualTokens(snapshot.canonical, delta.known);
        if (residual.total_tokens > 0) undatedUsage.push(makeUndated(residual));
        status = residual.total_tokens > 0 ? "remainder_unknown_cumulative_deltas" : "reconciled_cumulative_deltas";
      } else {
        totalTokens = delta.known;
        status = "snapshot_conflict_cumulative_deltas";
        conflict = true;
      }
    } else if (snapshot && finite(snapshot.total_tokens) > 0) {
      if (snapshot.fields_valid) {
        totalTokens = snapshot.canonical;
        const persistedMatches =
          persistedUndated &&
          Array.isArray(persistedUndated.entries) &&
          persistedUndated.entries.length > 0 &&
          Number(persistedUndated.snapshot_sequence) === Number(snapshot.sequence) &&
          finite(persistedUndated.total_tokens) === finite(snapshot.canonical.total_tokens);
        let persistedUsed = false;
        if (persistedMatches) {
          const check = zeroTokens();
          for (const entry of persistedUndated.entries) addTokenTotals(check, entry.tokens);
          if (
            finite(check.input_tokens) === finite(snapshot.canonical.input_tokens) &&
            finite(check.cached_input_tokens) === finite(snapshot.canonical.cached_input_tokens) &&
            finite(check.output_tokens) === finite(snapshot.canonical.output_tokens) &&
            finite(check.total_tokens) === finite(snapshot.canonical.total_tokens)
          ) {
            undatedUsage = persistedUndated.entries;
            status = persistedUndated.status || "undated_history_persisted";
            persistedUsed = true;
          }
        }
        if (persistedUsed) {
          // persisted observation-derived categories are stable across scans
        } else {
        const boundedUsable =
          observationWindow &&
          !resetDetected &&
          observationWindow.previousCanonical &&
          tokensWithinSnapshot(observationWindow.previousCanonical, snapshot.canonical) &&
          finite(observationWindow.previousCanonical.total_tokens) < finite(snapshot.canonical.total_tokens);
        if (boundedUsable) {
          // prior is the previous cumulative total (unknown date); increment is
          // the observable delta between two snapshot observations (bounded).
          const priorTokens = { ...observationWindow.previousCanonical };
          const increment = {};
          for (const field of [
            "input_tokens",
            "cached_input_tokens",
            "cache_creation_input_tokens",
            "output_tokens",
            "reasoning_output_tokens",
            "total_tokens",
          ]) {
            increment[field] = finite(snapshot.canonical[field]) - finite(priorTokens[field]);
          }
          if (finite(priorTokens.total_tokens) > 0) {
            undatedUsage.push(makeUndated(priorTokens));
          }
          if (finite(increment.total_tokens) > 0) {
            undatedUsage.push(
              makeUndated(increment, {
                dateQuality: "bounded_range",
                timeRange: {
                  from: observationWindow.from,
                  to: observationWindow.to,
                },
                timeBasis: "snapshot_observation_window",
              }),
            );
          }
          status = "undated_history_with_bounded_increment";
        } else {
          undatedUsage.push(makeUndated({ ...snapshot.canonical }));
          status = "undated_history_only";
        }
        }
      } else {
        totalTokens = { ...zeroTokens(), total_tokens: finite(snapshot.total_tokens) };
        undatedUsage.push(makeUndated({ total_tokens: finite(snapshot.total_tokens) }, { tokenSplitUnknown: true }));
        status = "snapshot_fields_invalid_undated";
        conflict = true;
      }
    }
  }

  return {
    buckets: datedBuckets,
    undatedUsage,
    totalTokens,
    status,
    conflict,
    deltaFallback,
    countedCalls,
    requestCountKnown,
    invalidCalls: callFacts.invalidCalls,
    callTotal,
    snapshotSource,
  };
}

function buildRow(
  thread,
  {
    reconciliation,
    turnCount,
    projectRefById,
    snapshot,
    storedThread,
    resetDetected,
    providerThreadId,
  },
) {
  const { buckets: datedBuckets, undatedUsage, totalTokens } = reconciliation;
  if (!datedBuckets.length && !undatedUsage.length) return null;

  const modelUsage = new Map();
  const sessionTokens = zeroTokens();
  const allBuckets = [...datedBuckets];
  for (const entry of undatedUsage) {
    // Undated entries are kept out of usage_buckets/local dated rows. They are
    // still part of the session/history total and model ledger.
    allBuckets.push({
      ...entry,
      // sentinel only used to aggregate model_usage/tokens; no timestamp is
      // written and callers must not emit this as a dated usage row.
      __undated: true,
    });
  }
  for (const bucket of allBuckets) {
    addTokenTotals(sessionTokens, bucket.tokens || bucket);
    const model = bucket.model || "unknown";
    let row = modelUsage.get(model);
    if (!row) {
      row = {
        model,
        input_tokens: 0,
        cached_input_tokens: 0,
        cache_creation_input_tokens: 0,
        output_tokens: 0,
        reasoning_output_tokens: 0,
        total_tokens: 0,
      };
      modelUsage.set(model, row);
    }
    addTokenTotals(row, bucket.tokens || bucket);
  }
  // A total-only undated entry (snapshot split invalid) must not invent token
  // fields. Report the raw total explicitly while keeping the field columns at
  // zero and the conflict visible.
  const anyTokenSplitUnknown = undatedUsage.some((entry) => entry.token_split_unknown);
  if (anyTokenSplitUnknown) {
    sessionTokens.total_tokens = undatedUsage.reduce(
      (sum, entry) => sum + finite(entry.tokens.total_tokens),
      0,
    );
  }
  const models = [...modelUsage.values()];
  const selectedModel = (() => {
    try {
      const selected = JSON.parse(thread.model_selection_json || "{}").model;
      return typeof selected === "string" && selected.trim() ? selected.trim() : "unknown";
    } catch {
      return "unknown";
    }
  })();
  const modelName = models.length === 1 ? models[0].model : "mixed";
  const knownRequests = reconciliation.countedCalls;
  const invalidCallCount = reconciliation.invalidCalls.length;
  const hasUnknownModelBucket = allBuckets.some((bucket) => bucket.model === "unknown");
  const hasUnknownRemainder = undatedUsage.length > 0 || reconciliation.deltaFallback;
  const historyComplete =
    !hasUnknownRemainder &&
    !reconciliation.conflict &&
    invalidCallCount === 0 &&
    ["reconciled", "counter_reset_reconciled"].includes(reconciliation.status);
  const complete = historyComplete && !hasUnknownModelBucket;
  for (const bucket of datedBuckets) bucket.history_complete = complete;
  const projectId = String(thread.project_id || "");
  const projectRef = projectRefById.get(projectId) || null;
  const requestRevisionCount = Number(storedThread?.last_request_revision_count || 0);
  return {
    version: SIDECAR_VERSION,
    session_hash: null, // filled by the caller via sessionHash()
    session_id: String(thread.thread_id),
    title: String(thread.title || "").trim() || null,
    source: "astudio",
    project_key: projectId || null,
    project_ref: projectRef,
    model: modelName,
    model_usage: models,
    usage_buckets: datedBuckets,
    // Explicit, non-dated history remainder. It has no timestamp and no
    // request count; local date-range views must not emit it as a dated row.
    undated_usage: undatedUsage,
    date_unknown_tokens: undatedUsage.reduce(
      (sum, entry) => sum + finite(entry.tokens.total_tokens),
      0,
    ),
    tokens: sessionTokens,
    started_at: thread.created_at || null,
    ended_at: thread.updated_at || null,
    total_tokens: sessionTokens.total_tokens,
    // No per-turn timestamps: the app reports cumulative counters only, so any
    // duration would be a lifecycle-span guess full of idle time — not an
    // honest speed basis. The speed column renders "—" for this source.
    active_ms: 0,
    speed_active_ms: 0,
    turns: turnCount,
    edit_turns: 0,
    retry_turns: 0,
    subagent_calls: 0,
    provenance: "local-session-log",
    usage_source: USAGE_SOURCE,
    usage_precision: "reported",
    usage_is_incomplete: !complete || !reconciliation.requestCountKnown,
    history_complete: complete,
    usage_events: turnCount,
    model_calls: knownRequests,
    model_calls_is_partial:
      hasUnknownRemainder || invalidCallCount > 0 || reconciliation.deltaFallback,
    selected_model: selectedModel,
    provider_thread_id: providerThreadId || null,
    model_attribution: reconciliation.deltaFallback
      ? "cumulative_delta_unknown_model"
      : hasUnknownRemainder || invalidCallCount > 0 || reconciliation.conflict
        ? "call_events_partial_unknown_history"
        : "call_events",
    reconciliation: {
      status: reconciliation.status,
      snapshot_source: reconciliation.snapshotSource || null,
      snapshot_sequence: snapshot?.sequence ?? null,
      snapshot_event_at: snapshot?.at ?? null,
      snapshot_total_tokens: snapshot ? finite(snapshot.total_tokens) : null,
      snapshot_fields_valid: snapshot ? Boolean(snapshot.fields_valid) : false,
      snapshot_errors: snapshot?.errors || [],
      counted_call_tokens: finite(reconciliation.callTotal?.total_tokens),
      counted_call_count: knownRequests,
      counted_request_ids: datedBuckets.reduce((sum, bucket) => sum + finite(bucket.request_id_known_count), 0),
      invalid_call_count: invalidCallCount,
      request_revision_count: requestRevisionCount,
      residual_undated_tokens: undatedUsage.reduce(
        (sum, entry) => sum + finite(entry.tokens.total_tokens),
        0,
      ),
      counter_reset: Boolean(resetDetected),
      events_authoritative: Boolean(
        reconciliation.conflict ||
          reconciliation.status === "snapshot_missing_calls_authoritative" ||
          reconciliation.status === "snapshot_fields_invalid_events_authoritative" ||
          reconciliation.status === "snapshot_missing_cumulative_deltas" ||
          reconciliation.status === "snapshot_fields_invalid_deltas_authoritative" ||
          reconciliation.status === "snapshot_conflict_cumulative_deltas",
      ),
    },
    cost_is_partial:
      hasUnknownModelBucket ||
      undatedUsage.length > 0 ||
      reconciliation.conflict ||
      invalidCallCount > 0,
    tool_calls: 0,
    tool_failures: 0,
    error_count: 0,
    context_tokens_used: 0,
    context_window_tokens: 0,
  };
}

function cloneSnapshotForLedger(snapshot) {
  if (!snapshot) return null;
  return {
    sequence: snapshot.sequence,
    at: snapshot.at,
    fields_valid: Boolean(snapshot.fields_valid),
    raw: snapshot.raw || null,
    canonical: snapshot.canonical || null,
    total_tokens: snapshot.total_tokens,
    errors: snapshot.errors || [],
    lifecycle_generation: snapshot.lifecycle_generation ?? null,
    observed_at: snapshot.observed_at || new Date().toISOString(),
  };
}

function requestRevisionCountForThread(bucket, threadId) {
  let count = 0;
  for (const request of Object.values(bucket.requests)) {
    if (request.thread_id !== threadId) continue;
    const revision = Number(request.revision || 0);
    if (revision > 0) count += revision;
  }
  return count;
}

async function readAstudioSessions({
  home,
  env = process.env,
  platform = process.platform,
  registryRunner,
  verifyRead = false,
} = {}) {
  let paths;
  try {
    paths = await resolveAStudioPaths({ home, env, platform, registryRunner });
  } catch {
    return [];
  }
  if (!paths?.dbPath || !fs.existsSync(paths.dbPath)) return [];
  // Production passes the tracker home explicitly. Isolated tests may only
  // set ASTUDIO_HOME; use it as the local persistence root rather than writing
  // facts into the repository or the real user profile.
  const factsHome = home || env.ASTUDIO_HOME || os.homedir();
  const dbKey = dbStatKey(paths.dbPath);
  if (!dbKey) return [];
  const dependencyKey = await dependencySignature(factsHome, paths.dbPath);
  const statKey = `${dbKey}|${dependencyKey}`;
  const cacheKey = path.resolve(paths.dbPath);
  const cached = rowCache.get(cacheKey);
  if (cached && cached.statKey === statKey && (!verifyRead || fs.existsSync(paths.dbPath))) {
    return cached.rows;
  }

  let db;
  try {
    db = new DatabaseSync(paths.dbPath, { readOnly: true });
  } catch {
    return [];
  }
  let rows;
  let factsStore = null;
  let factsLock = null;
  let cacheable = true;
  let finalStatKey = statKey;
  try {
    const threads = readThreads(db);
    if (!threads.length) {
      rows = [];
    } else {
      try {
        factsLock = await acquireAstudioFactsLock(resolveAstudioFactsPath(factsHome));
      } catch {
        factsLock = null;
      }
      if (!factsLock) cacheable = false;
      factsStore = await loadAstudioFacts(factsHome);
      const overlayRoot = resolveAstudioOverlaySessionsRoot(paths.dbPath);
      const rollout = await readRolloutUsageFacts(overlayRoot, factsStore.bucket.rollout_sources);
      mergeRolloutCalls(factsStore.bucket, rollout.calls);
      Object.assign(factsStore.bucket.rollout_sources, rollout.parsedSources);

      const usageByThread = readTokenUsageByThread(db);
      const gatewayByThread = readGatewayUsageByThread(db);
      const providerThreadByThread = readProviderThreadIds(db);
      const turnCounts = readTurnCounts(db);
      const projectRefs = new Map(
        db.prepare("SELECT project_id, workspace_root FROM projection_projects").all()
          .filter((row) => row.project_id && row.workspace_root)
          .map((row) => [String(row.project_id), String(row.workspace_root)]),
      );
      const bucket = factsStore.bucket;

      // Merge requests and rollout calls before building rows so request
      // revisions and late-arriving rollout evidence can link to each other.
      for (const thread of threads) {
        const threadId = String(thread.thread_id);
        const storedThread = bucket.threads[threadId] || null;
        const providerThreadId =
          providerThreadByThread.get(threadId) ||
          storedThread?.provider_thread_id ||
          null;
        if (!bucket.threads[threadId]) bucket.threads[threadId] = { thread_id: threadId };
        const threadRecord = bucket.threads[threadId];
        if (providerThreadId && threadRecord.provider_thread_id !== providerThreadId) {
          threadRecord.provider_thread_id = providerThreadId;
          threadRecord.provider_thread_id_observed_at = new Date().toISOString();
        }
        if (providerThreadId) bindRolloutCallsToThread(bucket, threadId, providerThreadId);
        for (const request of gatewayByThread.get(threadId) || []) {
          mergeGatewayRequest(bucket, request, threadId, providerThreadId);
        }
        linkGatewayRequestsForThread(bucket, threadId, providerThreadId);
      }

      const entries = [];
      for (const thread of threads) {
        const threadId = String(thread.thread_id);
        const threadRecord = bucket.threads[threadId] || (bucket.threads[threadId] = { thread_id: threadId });
        const providerThreadId =
          providerThreadByThread.get(threadId) ||
          threadRecord.provider_thread_id ||
          null;
        const usageInfo = usageByThread.get(threadId) || { events: [], firstEventAt: null, eventCount: 0 };
        const storedSnapshot = threadRecord.last_snapshot || null;
        const selected = selectSnapshot(usageInfo.events, storedSnapshot);
        const snapshot = selected.snapshot;
        const resetDetected = detectSnapshotReset(usageInfo.events, storedSnapshot, snapshot);
        let snapshotSource = "persisted";
        if (selected.fromRaw) snapshotSource = "state_db";
        else if (!storedSnapshot && snapshot) snapshotSource = "state_db";
        if (!snapshot && !callsForThread(bucket, threadId, providerThreadId).length) continue;

        const resetCount = Number(threadRecord.reset_count || 0) + (resetDetected && selected.fromRaw ? 1 : 0);
        if (selected.changed && snapshot) {
          threadRecord.last_snapshot = cloneSnapshotForLedger(snapshot);
        } else if (snapshot && !threadRecord.last_snapshot) {
          threadRecord.last_snapshot = cloneSnapshotForLedger(snapshot);
        }
        if (usageInfo.firstEventAt) {
          if (!threadRecord.first_usage_event_at || Date.parse(usageInfo.firstEventAt) < Date.parse(threadRecord.first_usage_event_at)) {
            threadRecord.first_usage_event_at = usageInfo.firstEventAt;
          }
        }
        if (resetDetected && selected.fromRaw) threadRecord.reset_count = resetCount;

        const calls = callsForThread(bucket, threadId, providerThreadId);
        const observationWindow =
          storedSnapshot &&
          selected.fromRaw &&
          snapshot &&
          Number(snapshot.sequence) > Number(storedSnapshot.sequence) &&
          storedSnapshot.fields_valid &&
          snapshot.fields_valid &&
          storedSnapshot.canonical &&
          snapshot.canonical &&
          storedSnapshot.observed_at &&
          snapshot.observed_at
            ? {
                previousCanonical: storedSnapshot.canonical,
                from: storedSnapshot.observed_at,
                to: snapshot.observed_at,
              }
            : null;
        const reconciliation = reconcileUsage({
          calls,
          events: usageInfo.events,
          snapshot,
          resetDetected,
          snapshotSource,
          observationWindow,
          persistedUndated: threadRecord.last_undated || null,
        });
        const row = buildRow(thread, {
          reconciliation,
          turnCount: turnCounts.get(threadId) || 0,
          projectRefById: projectRefs,
          snapshot,
          storedThread: { ...threadRecord, last_request_revision_count: requestRevisionCountForThread(bucket, threadId) },
          resetDetected,
          providerThreadId,
        });
        if (!row) continue;
        row.reconciliation.request_revision_count = requestRevisionCountForThread(bucket, threadId);
        const undatedTotal = row.undated_usage.reduce(
          (sum, entry) => sum + finite(entry.tokens.total_tokens),
          0,
        );
        if (row.undated_usage.length > 0) {
          threadRecord.last_undated = {
            snapshot_sequence: snapshot?.sequence ?? null,
            total_tokens: undatedTotal,
            status: row.reconciliation.status,
            entries: JSON.parse(JSON.stringify(row.undated_usage)),
          };
        } else if (threadRecord.last_undated) {
          delete threadRecord.last_undated;
        }
        threadRecord.last_reconciliation = {
          status: row.reconciliation.status,
          snapshot_total_tokens: row.reconciliation.snapshot_total_tokens,
          snapshot_fields_valid: row.reconciliation.snapshot_fields_valid,
          counted_call_tokens: row.reconciliation.counted_call_tokens,
          counted_call_count: row.reconciliation.counted_call_count,
          invalid_call_count: row.reconciliation.invalid_call_count,
          residual_undated_tokens: row.reconciliation.residual_undated_tokens,
          request_revision_count: row.reconciliation.request_revision_count,
          counter_reset: row.reconciliation.counter_reset,
        };
        threadRecord.provider_thread_id = providerThreadId || threadRecord.provider_thread_id || null;
        entries.push(row);
      }
      rows = entries.map((row) => ({ row, statKey }));
      if (factsLock) {
        try {
          await saveAstudioFactsIfChanged(factsStore);
        } catch {
          /* collection must still succeed when the home is read-only */
        }
      }
      finalStatKey = `${dbKey}|${await dependencySignature(factsHome, paths.dbPath)}`;
      rows = rows.map((entry) => ({ ...entry, statKey: finalStatKey }));
    }
  } catch {
    rows = [];
  } finally {
    try { db.close(); } catch { /* already closed */ }
    if (factsLock) await factsLock.release();
  }

  if (cacheable) rowCache.set(cacheKey, { statKey: finalStatKey, rows });
  return rows;
}

module.exports = {
  readAstudioSessions,
  canonicalAstudioUsage: canonicalUsage,
  USAGE_SOURCE,
  TOKEN_USAGE_EVENT,
  GATEWAY_USAGE_EVENT,
};
