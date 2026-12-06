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
// token usage. Token counts are the app's own cumulative figures, so the last
// event per thread wins — never a sum over events (that would double-count
// every turn boundary). Cost stays unpriced unless a pricing override exists:
// the app's internal model ids (e.g. xopdsv4flash0731in) are not public SKUs.

const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { resolveAStudioPaths } = require("./astudio-limits");

const SIDECAR_VERSION = 51; // must match session-analytics.js
const USAGE_SOURCE = "astudio-conversation-db";
const TOKEN_USAGE_EVENT = "thread.token-usage.updated";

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
// are cumulative, so summing events would double-count every turn).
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
    byThread.set(String(row.thread_id), {
      input: finite(usage.totalInputTokens),
      cached: finite(usage.totalCachedInputTokens),
      output: finite(usage.totalOutputTokens),
      reasoning: finite(usage.totalReasoningOutputTokens),
    });
  }
  return byThread;
}

function buildRow(thread, usage, turnCount, projectRefById) {
  let model = "unknown";
  try {
    model = String(JSON.parse(thread.model_selection_json || "{}").model || "unknown");
  } catch { /* malformed selection json falls back to unknown */ }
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
    model,
    model_usage: [{
      model,
      input_tokens: usage.input,
      cached_input_tokens: usage.cached,
      cache_creation_input_tokens: 0,
      output_tokens: usage.output,
      reasoning_output_tokens: usage.reasoning,
      total_tokens: usage.input + usage.output + usage.reasoning,
    }],
    tokens: {
      input_tokens: usage.input,
      cached_input_tokens: usage.cached,
      cache_creation_input_tokens: 0,
      output_tokens: usage.output,
      reasoning_output_tokens: usage.reasoning,
      total_tokens: usage.input + usage.output + usage.reasoning,
    },
    started_at: thread.created_at || null,
    ended_at: thread.updated_at || null,
    total_tokens: usage.input + usage.output + usage.reasoning,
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
    usage_is_incomplete: false,
    usage_events: turnCount,
    model_calls: turnCount,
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
      const turnCounts = readTurnCounts(db);
      const projectRefs = new Map(
        db.prepare("SELECT project_id, workspace_root FROM projection_projects").all()
          .filter((row) => row.project_id && row.workspace_root)
          .map((row) => [String(row.project_id), String(row.workspace_root)]),
      );
      const entries = [];
      for (const thread of threads) {
        const usage = usageByThread.get(String(thread.thread_id));
        if (!usage || (usage.input + usage.output + usage.reasoning) <= 0) continue;
        entries.push(buildRow(thread, usage, turnCounts.get(String(thread.thread_id)) || 0, projectRefs));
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
  USAGE_SOURCE,
  TOKEN_USAGE_EVENT,
};