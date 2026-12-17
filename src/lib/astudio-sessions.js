"use strict";

// AStudio (讯飞 astron-studio 桌面端) conversation sessions.
//
// The app keeps its conversation inventory in userdata/state.sqlite:
//   projection_threads      — one row per conversation: title, project,
//                             model_selection_json, created/updated
//   projection_turns       — turn lifecycle timestamps
//   provider_runtime_events — `thread.token-usage.updated` rows carry the
//                             cumulative per-thread token counters
//                             (input/cached/input/output/reasoning)
//
// This reader turns that into the shared session-row shape (same contract as
// the kiro-cli-transcript lane): one row per thread that actually produced
// token usage. The thread's last cumulative event supplies the authoritative
// total. Model attribution comes ONLY from per-request gateway settlements;
// the thread's current model is a UI selection, not evidence that every
// historical token used that model. Usage not covered by a retained gateway
// settlement is kept as an explicit unknown-model remainder.

const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { resolveAStudioPaths } = require("./astudio-limits");

const SIDECAR_VERSION = 52; // must match session-analytics.js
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

function finite(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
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

// Cumulative usage per thread: the LAST token-usage event wins (the counters
// are cumulative, so summing events would double-count every turn). The first
// retained event timestamp is the earliest evidence we have for the historical
// remainder; thread.updated_at is metadata and can move without any new usage.
function readTokenUsageByThread(db) {
  const byThread = new Map();
  for (const row of db.prepare(
    `SELECT thread_id, event_json FROM provider_runtime_events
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
    const threadId = String(row.thread_id);
    const prior = byThread.get(threadId);
    byThread.set(threadId, {
      input: finite(usage.totalInputTokens),
      cached: finite(usage.totalCachedInputTokens),
      output: finite(usage.totalOutputTokens),
      reasoning: finite(usage.totalReasoningOutputTokens),
      firstEventAt: prior?.firstEventAt || at,
      eventCount: (prior?.eventCount || 0) + 1,
    });
  }
  return byThread;
}

// Gateway usage is the only AStudio usage layer that carries a model id.
// Each requestId has one logical settlement; the real app emits duplicate
// "completed" events with identical usage (and a started event without usage),
// so dedupe by thread + requestId before counting requests or tokens.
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
      if (!request?.requestId || !request?.usage) continue;
      if (request.status && request.status !== "completed") continue;
      if (!at) continue;
      const key = `${row.thread_id}\0${request.requestId}`;
      const prior = byRequest.get(key);
      if (prior && prior.sequence > Number(row.sequence)) continue;
      byRequest.set(key, {
        threadId: String(row.thread_id),
        requestId: String(request.requestId),
        sequence: Number(row.sequence),
        at,
        model: String(request.effectiveModel || request.requestedModel || "unknown"),
        usage: {
          input: finite(request.usage.inputTokens),
          cached: finite(request.usage.cachedInputTokens),
          output: finite(request.usage.outputTokens),
          reasoning: finite(request.usage.reasoningOutputTokens),
        },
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

function bucketStartMs(ms) {
  return Math.floor(ms / 1_800_000) * 1_800_000;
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

function buildGatewayBuckets(requests) {
  const buckets = new Map();
  for (const request of requests || []) {
    const bucketMs = bucketStartMs(Date.parse(request.at));
    if (!Number.isFinite(bucketMs)) continue;
    const tokens = canonicalUsage(request.usage.input, request.usage.cached, request.usage.output, request.usage.reasoning);
    if (tokens.total_tokens <= 0) continue;
    const key = `${request.model}\0${bucketMs}`;
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = {
        timestamp: new Date(bucketMs).toISOString(),
        model: request.model,
        ...tokens,
        request_count: 0,
        request_count_known: true,
        token_scope: "gateway_request",
        time_basis: "gateway_settlement",
        history_complete: false,
      };
      buckets.set(key, bucket);
    } else {
      addTokenTotals(bucket, tokens);
    }
    bucket.request_count += 1;
  }
  return [...buckets.values()].sort((a, b) => a.timestamp.localeCompare(b.timestamp) || a.model.localeCompare(b.model));
}

function buildRow(thread, usage, gatewayRequests, turnCount, projectRefById) {
  // The thread's current selection is NOT historical proof. It is deliberately
  // not used to name any usage bucket; the session title/metadata may still
  // change without affecting attributed usage.
  const total = canonicalUsage(usage.input, usage.cached, usage.output, usage.reasoning);
  const knownBuckets = buildGatewayBuckets(gatewayRequests);
  const known = {
    input_tokens: 0,
    cached_input_tokens: 0,
    cache_creation_input_tokens: 0,
    output_tokens: 0,
    reasoning_output_tokens: 0,
    total_tokens: 0,
  };
  for (const bucket of knownBuckets) addTokenTotals(known, bucket);
  const remainder = {};
  for (const field of [
    "input_tokens",
    "cached_input_tokens",
    "cache_creation_input_tokens",
    "output_tokens",
    "reasoning_output_tokens",
  ]) {
    remainder[field] = Math.max(0, finite(total[field]) - finite(known[field]));
  }
  remainder.total_tokens =
    remainder.input_tokens + remainder.cached_input_tokens +
    remainder.cache_creation_input_tokens + remainder.output_tokens;
  const buckets = [...knownBuckets];
  if (remainder.total_tokens > 0) {
    const anchor = usage.firstEventAt || thread.created_at || thread.updated_at || null;
    const anchorMs = anchor ? Date.parse(anchor) : NaN;
    buckets.push({
      timestamp: Number.isFinite(anchorMs) ? new Date(anchorMs).toISOString() : new Date(0).toISOString(),
      model: "unknown",
      ...remainder,
      request_count: 0,
      request_count_known: false,
      token_scope: "thread_cumulative_remainder",
      time_basis: "first_retained_usage_event",
      history_complete: false,
    });
  }
  if (!buckets.length) return null;

  const modelUsage = new Map();
  const sessionTokens = {
    input_tokens: 0,
    cached_input_tokens: 0,
    cache_creation_input_tokens: 0,
    output_tokens: 0,
    reasoning_output_tokens: 0,
    total_tokens: 0,
  };
  for (const bucket of buckets) {
    addTokenTotals(sessionTokens, bucket);
    let row = modelUsage.get(bucket.model);
    if (!row) {
      row = {
        model: bucket.model,
        input_tokens: 0,
        cached_input_tokens: 0,
        cache_creation_input_tokens: 0,
        output_tokens: 0,
        reasoning_output_tokens: 0,
        total_tokens: 0,
      };
      modelUsage.set(bucket.model, row);
    }
    addTokenTotals(row, bucket);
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
  const knownRequests = knownBuckets.reduce((sum, bucket) => sum + bucket.request_count, 0);
  const remainderTotal = remainder.total_tokens;
  const hasUnknownRemainder = remainderTotal > 0;
  const hasUnknownModelBucket = buckets.some((bucket) => bucket.model === "unknown");
  const projectId = String(thread.project_id || "");
  const projectRef = projectRefById.get(projectId) || null;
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
    usage_buckets: buckets,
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
    usage_is_incomplete: hasUnknownRemainder || knownRequests === 0 || hasUnknownModelBucket,
    usage_events: turnCount,
    model_calls: knownRequests,
    model_calls_is_partial: hasUnknownRemainder,
    selected_model: selectedModel,
    model_attribution: hasUnknownModelBucket ? "partial_unknown_history" : "gateway_events",
    tool_calls: 0,
    tool_failures: 0,
    error_count: 0,
    context_tokens_used: 0,
    context_window_tokens: 0,
  };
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

  const statKey = dbStatKey(paths.dbPath);
  if (!statKey) return [];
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
  try {
    const threads = readThreads(db);
    if (!threads.length) {
      rows = [];
    } else {
      const usageByThread = readTokenUsageByThread(db);
      const gatewayByThread = readGatewayUsageByThread(db);
      const turnCounts = readTurnCounts(db);
      const projectRefs = new Map(
        db.prepare("SELECT project_id, workspace_root FROM projection_projects").all()
          .filter((row) => row.project_id && row.workspace_root)
          .map((row) => [String(row.project_id), String(row.workspace_root)]),
      );
      const entries = [];
      for (const thread of threads) {
        const usage = usageByThread.get(String(thread.thread_id));
        if (!usage) continue;
        const canonical = canonicalUsage(usage.input, usage.cached, usage.output, usage.reasoning);
        if (canonical.total_tokens <= 0) continue;
        const row = buildRow(
          thread,
          usage,
          gatewayByThread.get(String(thread.thread_id)) || [],
          turnCounts.get(String(thread.thread_id)) || 0,
          projectRefs,
        );
        if (row) entries.push(row);
      }
      rows = entries.map((row) => ({ row, statKey }));
    }
  } catch {
    rows = [];
  } finally {
    try { db.close(); } catch { /* already closed */ }
  }

  rowCache.set(cacheKey, { statKey, rows });
  return rows;
}

module.exports = {
  readAstudioSessions,
  canonicalAstudioUsage: canonicalUsage,
  USAGE_SOURCE,
  TOKEN_USAGE_EVENT,
  GATEWAY_USAGE_EVENT,
};
