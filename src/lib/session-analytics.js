"use strict";

// Metadata-only session analytics sidecar.
//
// Never persisted, anywhere: prompts, assistant message bodies, tool arguments,
// command output, diffs. Prompts are read only to fingerprint a repeated
// request (a one-way hash, never stored).
//
// Persisted to the LOCAL sidecar only (~/.tokentracker/tracker, 0600 file in a
// 0700 dir), because the session browser needs them to identify and resume a
// session:
//   - `title`  — the one line the agent wrote to name the session (Claude's
//     "ai-title" record, Codex's thread_name). Agent-authored, not the user's
//     prompt, but it does summarize what the session was about, so treat it as
//     session content: local-only, never uploaded.
//   - `session_id` — the vendor session UUID, needed for `--resume`.
//   - `project_ref` — the session's working directory. The resume command only
//     works from that directory, so the UI shows it and lets the user copy it.
//
// All three are stripped in summarizeSessions() before anything reaches the
// cloud or a CSV export, and the browser endpoint that keeps them is served
// only over loopback. `test/session-analytics.test.js` guards that boundary —
// if you add a field here, decide which side of it the field belongs on.

const crypto = require("node:crypto");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const os = require("node:os");
const { DatabaseSync } = require("node:sqlite");
const path = require("node:path");
// TT-PRECISION-V1 P01 contract: precision merge/read rules live in one module.
const {
  mergeUsagePrecisionWithTokens,
  mergeComponentPrecision,
} = require("./precision-contract");
const {
  resolveAutoClawSessionFiles,
  resolveColaSessionFiles,
  scanAutoClawSession,
  scanColaSession,
  resolveJunieSessionFiles,
  scanJunieSession,
  resolveOpenCodeReviewSessionFiles,
  scanOpenCodeReviewSession,
  resolveAmpThreadFiles,
  scanAmpSession,
} = require("./agent-jsonl-sessions");
const { resolveCoworkChatFiles, scanCoworkChat } = require("./cowork-sessions");
const { readRaccoonAggregate, raccoonRecordFromAggregate, resolveRaccoonSessionFiles } = require("./raccoon-sessions");
const { qoderIntlRouterNames, qoderCnRouterNames } = require("./qoder-intl-credits");
const readline = require("node:readline");
const {
  ANTIGRAVITY_EXTRACTOR_REVISION,
  claudeMessageDedupKey,
  claudeMessageDedupKeys,
  claudeMessageAlreadySeen,
  rememberClaudeMessage,
  coerceEpochMs,
  deriveOpencodeMessageFingerprint,
  listClaudeProjectFiles,
  listRolloutFilesDeep,
  normalizeClaudeUsage,
  normalizeOpencodeModelFields,
  normalizeOpencodeTokens,
  readDshSessionText,
  inspectDshZstdFrames,
  decodeDshZstd,
  readZcodeDbMessages,
  resolveDshSessionFiles,
  resolveQuWorkSessionFiles,
  resolveDevinDbPath,
  resolveCodeartsDbPath,
  resolveWorkbuddyDefaultModel,
  resolveWorkbuddyHomes,
  resolveWorkbuddyProjectFiles,
  resolveWorkbuddyProjectFilesAll,
  resolveKiroCliSessionFiles,
  readKiroCliSessionTurns,
  readKiroCliV2SessionTurns,
  canonicalizeKiroCliModelId,
  resolveZcodeInstallPaths,
  workbuddySourceForPath,
  workbuddyUsageFromRawUsage,
} = require("./rollout");
const { parseCodexRolloutFile } = require("./codex-rollout-parser");
const { computeRowCost, getModelPricingInfo, datedRowDay } = require("./pricing");
const { lookupTokenMonitorSessionTotals } = require("./token-monitor-speed");
const { sessionArchivePath, readSessionArchiveAsync, reconcileSessionArchive, serializeSessionArchiveAsync } = require("./session-archive");
const { normalizePerformance, mergePerformance, createClaudePerformanceCollector, createCodexPerformanceCollector, createZcodePerformanceCollector } = require("./session-performance");
const { lookupTokenMonitorPerformance } = require("./token-monitor-speed");
const { readSqliteJsonRows, readSqliteJsonRowsAsync } = require("./sqlite-reader");
const { resolveZcodeNativeDbPath, resolveInstallPaths } = require("./install-resolver");
const { readCursorStateSummary } = require("./cursor-store");
const { legacyGatewaySessionRows, legacyGatewaySessionProof } = require("./rollout/adapters/gateway-local");
const { resolveTrackerPathsSync: resolveGatewayTrackerPaths } = require("./tracker-paths");
const { discoverT3Databases, readT3NativeMetadata } = require("./t3-native-metadata");
const { readAstudioSessions } = require("./astudio-sessions");
const { USD_TICKS_PER_USD, normalizeGrokUsage } = require("./grok-usage");
const wsl = require("./wsl-probe");
const { resolveLoomyDbPaths } = require("./loomy-paths");
const { resolveTeleagentDbPaths } = require("./teleagent-paths");
const { readTraeSessionRows, readTraeCnRequestSessionRows, resolveTraeDbPaths, resolveTraeCnLocalDbPath } = require("./trae-db");
const { normalizeTraeUsage, normalizeTraeModel } = require("./trae-usage");
const { discoverKimiWireFiles, kimiSessionDependencies, readKimiSessions } = require("./kimi-session");
const { discoverOmpSessionFiles, ompSessionDependencies, readOmpSessions } = require("./omp-session");
const { discoverMinimaxSessionFiles, readMinimaxCodeSession } = require("./minimax-session");
const { readDevinSessions } = require("./devin-session");
const {
  appendUniqueDirs,
  dedupeDirsByRealpath,
  expandHome,
  loadScanRootsConfig,
  normalizeScanRootsConfig,
  scanRootDirState,
} = require("./scan-roots");

// Bump the sidecar when derived metrics change so cached rows are rebuilt
// instead of leaving the dashboard on the previous (over-counted) heuristic.
// v7 adds the raw session_id (local-only, needed to build resume commands for
// the session browser); it never leaves the Node process through the cloud.
// v8 adds an agent-authored one-line title: Claude's "ai-title" session-log
// record and Codex's thread_name from session_index.jsonl. Both are metadata
// the agent wrote itself, never the raw prompt body, and stay local-only
// alongside session_id (no self-parsed prompt fallback, so the strict
// metadata-only guarantee holds).
// v9 changes derived metrics, so every cached row must be rebuilt:
//   - duration_ms is now *active* time (see IDLE_GAP_MS), not the wall-clock
//     span between the first and last log line, which read as 89 days on
//     resumed/forked sessions.
//   - session_id is only set when the log actually contained a sessionId
//     record. It used to fall back to the file's basename, which produced
//     resume commands for non-session files (`claude --resume journal`).
// v10 adds Grok Build sessions (~/.grok/sessions/**/updates.jsonl), scanned
// from turn_completed.usage + tool_call metadata. Bump so Claude/Codex rows
// stay valid while Grok entries appear on the next full rebuild.
// v11 groups native/WSL copies of one logical Claude/Codex session and scans
// their union, deduping shared records while retaining divergent tails.
// v12 fixes Grok's mutually exclusive token columns, retains exact reported
// cost, and adds metadata-only usage diagnostics to the local session browser.
// v13 stores per-model Codex usage (including observed reroutes and the exact
// long-context subset) and folds delivery signals into the token parser's
// single pass instead of parsing every Codex file twice.
// v14 adds request-level estimated performance and Claude model usage.
// v15/v16 tighten Codex delivery-signal parsing (uncommented bump).
// v17 adds ZCode sessions from ~/.zcode/cli/db/db.sqlite — one SQLite db
// scanning to many per-session rows — so every cached row is rebuilt.
// v18 corrects ZCode project keys and request timestamp units, and invalidates
// inventories that earlier builds may have cached after a failed database read.
// v19 scans both ZCode installs as one deduplicated inventory and separates
// provider retries from repeated user requests.
// v20 also invalidates unchanged-stat caches after an observed database lock.
// v21 retains the request count when several ZCode events share a minute.
// v22 adds metadata-only OpenCode database sessions.
// v23 excludes database updates and user records from request durations.
// v24 keeps OpenCode usage dates at event time and fork history on its ancestor.
// v25 adds Kimi wire sessions, including official/legacy migration dedup.
// v26 retains Codex Ultrafast (service_tier ultrafast) subset columns so
// date-filtered session views and cached sidecars keep the 6x premium.
// v32 measures dsh generation time from step/start to the last streamed chunk
// of that step. Counting from the first chunk charged a step's output but not
// the queueing/reasoning that produced it, inflating dsh's tokens/s ~29%.
// v33 keeps antigravity's own per-generation counts when they are exact
// instead of replacing them with Token Monitor's archive.
// v36 adds oh-my-pi (omp) sessions from ~/.omp/agent/sessions/**/*.jsonl
// (absorbed from upstream #871; our lineage had reached v35 by then).
// v37 keeps the router id of Qoder rows that carry no usage, so a CN session
// knows its model and the credit-derived pool split can be priced per model
// instead of collapsing to ¥0.
// v38 records the per-model message counts behind that attribution, so a
// session that mixed two routers splits its allocated tokens by measured
// message counts instead of being dropped as unattributable.
// v39 adds SenseTime Raccoon (box-agent) sessions, read incrementally from a
// single append-only trace file that is already hundreds of MB on this machine.
// v40 credits ZCode sessions with the input side their own database never
// recorded: model_usage rows for self-added providers carry output alone
// (input 0, cache 0), so the agent2api gateway's authoritative prompt/cache
// counters are matched back per request and booked into the owning session.
// v41 adds TRAE (intl / TRAE SOLO) and merged Trae CN sessions from the same
// SQLCipher-encrypted local databases the usage side already reads.
// v42 gives those sessions a 速率: second-resolution turn spans feed the
// zcode-style collector (output+reasoning over turn wall time), with the
// wall-clock estimate as the fallback for sessions whose spans never qualify.
// v43 splits 挂机 from 工作: speed_active_ms carries the UNBRIDGED turn-span
// union (pure working time) as the wall-clock fallback's denominator, and a
// span-less session falls back to its chat_session row's created→updated span
// instead of reporting zero active time.
// v44 extends the working-time denominator to WorkBuddy (usage-record gaps,
// capped at five minutes — the qoder precedent) and Antigravity (usage-minute
// gaps, same cap) so their wall-clock rates stop diluting with idle time.
// v47 retires v44's Antigravity "usage-minute" assumption: those buckets are
// UTC half-hour granules, so any session inside one bucket collapsed to the
// 1s seed and divided its whole output by one second (20k+ tok/s absurdities,
// 30 of 77 sessions here). A single distinct bucket timestamp now means "no
// interval information" — speed_active_ms stays 0 and the wall-clock fallback
// uses the measured active_ms span instead.
// v48 excludes DSH failed-retry steps (v4 assistant/attempt; v1 assistant/
// chunk finish with error/aborted) from speed samples — the retry span
// includes failed work and backoff. Tokens were and stay booked; unchanged
// logs rebuild so historical sessions lose the retry drag.
// v49 deduplicates Claude cli/sdk-cli copies by both message id and request id,
// and only claims an id after non-zero usage so stale caches are rebuilt.
// v50 adds MiniMax wall-clock speed, counts Qoder assistant turns without
// usage, lists CodeArts sessions, and reads TRAE CN's per-request ledger.
// v51 treats TRAE/TRAE CN as database-backed sources so every session is
// retained across forced and warm rebuilds.
const SIDECAR_VERSION = 53;
const EDIT_TOOLS = new Set([
  "apply_patch",
  "edit",
  "write",
  "multiedit",
  "notebookedit",
  // Grok Build write tools (ACP tool titles / x.ai/tool.name).
  "search_replace",
  "str_replace",
  "create_file",
  "write_file",
]);
const PLACEHOLDER_MODELS = new Set(["<synthetic>", "synthetic", "<unknown>", "unknown"]);
const CLAUDE_MEM_OBSERVER_PROJECT_SUFFIX = "--claude-mem-observer-sessions";
const CODEX_SUBAGENT_TOOLS = new Set(["spawn_agent", "multi_agent_v1__spawn_agent"]);
const CODEX_SIGNAL_TOOLS = new Set([...EDIT_TOOLS, ...CODEX_SUBAGENT_TOOLS]);
const GROK_SUBAGENT_TOOLS = new Set(["spawn_subagent", "spawn_agent"]);

function normalizeSessionModel(value) {
  if (typeof value !== "string") return null;
  const model = value.trim();
  if (!model || PLACEHOLDER_MODELS.has(model.toLowerCase())) return null;
  return model;
}

function resolveSessionSidecarPath(home = os.homedir()) {
  return path.join(home, ".tokentracker", "tracker", "session.queue.jsonl");
}

function sessionHash(source, id) {
  return crypto.createHash("sha256").update(`${source}\0${id || "unknown"}`).digest("hex").slice(0, 24);
}

function finite(value) {
  const number = Number(value || 0);
  return Number.isFinite(number) && number > 0 ? number : 0;
}

function tokenTotals(usage) {
  const input_tokens = finite(usage?.input_tokens);
  const cached_input_tokens = finite(usage?.cache_read_input_tokens ?? usage?.cached_input_tokens);
  const cache_creation_input_tokens = finite(usage?.cache_creation_input_tokens);
  const output_tokens = finite(usage?.output_tokens);
  const reasoning_output_tokens = finite(usage?.reasoning_output_tokens);
  const total_tokens = input_tokens + cached_input_tokens + cache_creation_input_tokens + output_tokens;
  return { input_tokens, cached_input_tokens, cache_creation_input_tokens, output_tokens, reasoning_output_tokens, total_tokens };
}

function addTotals(target, delta) {
  for (const key of ["input_tokens", "cached_input_tokens", "cache_creation_input_tokens", "output_tokens", "reasoning_output_tokens", "total_tokens"]) {
    target[key] = finite(target[key]) + finite(delta?.[key]);
  }
  for (const key of MODEL_USAGE_SUM_FIELDS) {
    if (!/^(?:long_context_|priority_|ultrafast_)|^(?:usage_events|rerouted_usage_events|long_context_usage_events|priority_usage_events|ultrafast_usage_events)$/.test(key)) continue;
    if (delta?.[key]) target[key] = finite(target[key]) + finite(delta[key]);
  }
}

function emptyTotals() {
  return tokenTotals({});
}

function mergeUsageMetadata(target, usage) {
  for (const field of ["selected_models", "reroute_reasons"]) {
    if (Array.isArray(usage[field])) target[field] = [...new Set([...(target[field] || []), ...usage[field]])];
  }
  if (usage.model_attribution === "effective") target.model_attribution = "effective";
}

const MODEL_USAGE_SUM_FIELDS = [
  "input_tokens",
  "cached_input_tokens",
  "cache_creation_input_tokens",
  "output_tokens",
  "reasoning_output_tokens",
  "total_tokens",
  "long_context_input_tokens",
  "long_context_cached_input_tokens",
  "long_context_cache_creation_input_tokens",
  "long_context_output_tokens",
  "long_context_reasoning_output_tokens",
  "priority_input_tokens",
  "priority_cached_input_tokens",
  "priority_cache_creation_input_tokens",
  "priority_output_tokens",
  "priority_reasoning_output_tokens",
  "priority_long_context_input_tokens",
  "priority_long_context_cached_input_tokens",
  "priority_long_context_cache_creation_input_tokens",
  "priority_long_context_output_tokens",
  "priority_long_context_reasoning_output_tokens",
  "ultrafast_input_tokens",
  "ultrafast_cached_input_tokens",
  "ultrafast_cache_creation_input_tokens",
  "ultrafast_output_tokens",
  "ultrafast_reasoning_output_tokens",
  "ultrafast_long_context_input_tokens",
  "ultrafast_long_context_cached_input_tokens",
  "ultrafast_long_context_cache_creation_input_tokens",
  "ultrafast_long_context_output_tokens",
  "ultrafast_long_context_reasoning_output_tokens",
  "usage_events",
  "rerouted_usage_events",
  "long_context_usage_events",
  "priority_usage_events",
  "ultrafast_usage_events",
  // Not a token counter: an edit turn is a turn, and turn_context both marks
  // where a turn begins and names its model, so an edit turn has exactly one
  // owner. Splitting it here keeps by_model.tokens_per_edit a ratio over one
  // population instead of this model's tokens over the whole session's turns.
  "edit_turns",
];

function normalizeModelUsageRows(rows) {
  const byModel = new Map();
  for (const value of Array.isArray(rows) ? rows : []) {
    const model = normalizeSessionModel(value?.model) || "unknown";
    let row = byModel.get(model);
    if (!row) {
      row = {
        model,
        ...Object.fromEntries(MODEL_USAGE_SUM_FIELDS.map((field) => [field, 0])),
        selected_models: new Set(),
        reroute_reasons: new Set(),
        model_attribution: "selected",
        performance: normalizePerformance(),
      };
      byModel.set(model, row);
    }
    for (const field of MODEL_USAGE_SUM_FIELDS) row[field] += finite(value?.[field]);
    row.performance = mergePerformance(row.performance, value?.performance);
    if (Array.isArray(value?.selected_models)) {
      for (const selected of value.selected_models) {
        const normalized = normalizeSessionModel(selected);
        if (normalized) row.selected_models.add(normalized);
      }
    } else if (model !== "unknown") {
      // serializeModelUsageRow() omits selected_models when it is just the
      // effective model repeated. An absent field therefore means "selected
      // == effective", which is the case for every non-rerouted row.
      row.selected_models.add(model);
    }
    for (const reason of Array.isArray(value?.reroute_reasons) ? value.reroute_reasons : []) {
      if (typeof reason === "string" && reason.trim()) row.reroute_reasons.add(reason.trim());
    }
    if (value?.model_attribution === "effective" || finite(value?.rerouted_usage_events) > 0) {
      row.model_attribution = "effective";
    }
  }
  return [...byModel.values()]
    .filter((row) => ["total_tokens", "input_tokens", "cached_input_tokens", "cache_creation_input_tokens", "output_tokens", "reasoning_output_tokens"]
      .some((field) => row[field] > 0))
    .map((row) => ({
      ...row,
      selected_models: [...row.selected_models].sort(),
      reroute_reasons: [...row.reroute_reasons].sort(),
    }))
    .sort((a, b) => b.total_tokens - a.total_tokens || a.model.localeCompare(b.model));
}

// The sidecar is re-read on every dashboard request, so keep it small: omit
// the model_usage fields that normalizeModelUsageRows() reconstructs on read.
// These omissions are lossless - zero counters default to 0, an absent
// selected_models re-seeds from `model`, model_attribution is derived from
// rerouted_usage_events, and cost_usd/pricing are always recomputed by
// repriceSessionRecord(). Worth ~19% of the file on a 6.8k-session history,
// most of it the long_context_* counters for sessions with no requests over
// OPENAI_LONG_CONTEXT_INPUT_THRESHOLD in src/lib/pricing/index.js.
function serializeModelUsageRow(row) {
  const out = { model: row.model };
  for (const field of MODEL_USAGE_SUM_FIELDS) {
    const value = finite(row[field]);
    if (value !== 0) out[field] = value;
  }
  const selected = Array.isArray(row.selected_models) ? row.selected_models : [];
  if (!(selected.length === 1 && selected[0] === row.model)) out.selected_models = selected;
  if (Array.isArray(row.reroute_reasons) && row.reroute_reasons.length > 0) {
    out.reroute_reasons = row.reroute_reasons;
  }
  if (row.model_attribution === "effective") out.model_attribution = "effective";
  if (row.performance?.estimated_request_count || row.performance?.first_response_sample_count) out.performance = row.performance;
  return out;
}

function serializeSessionRecord(row) {
  if (!Array.isArray(row?.model_usage) || row.model_usage.length === 0) {
    return JSON.stringify(row);
  }
  return JSON.stringify({ ...row, model_usage: row.model_usage.map(serializeModelUsageRow) });
}

const { resolvePricingModel } = require("./routed-model-pricing");

const DATED_MODEL_TOKEN_FIELDS = [
  "input_tokens", "cached_input_tokens", "cache_creation_input_tokens",
  "output_tokens", "reasoning_output_tokens", "total_tokens",
];

function repriceSessionRecord(record) {
  // Buckets carry timestamps, so their cost is priced at the dated step in
  // force on the usage day (computeRowCost reads the bucket timestamp). The
  // model_usage rows are folded sums with no timestamp of their own: reuse the
  // bucket cost for the same pricing model when the token columns agree, so a
  // session after a dated boundary is not folded back to the old base rate.
  const bucketCostByModel = new Map();
  const bucketTokensByModel = new Map();
  const bucketDayByModel = new Map();
  if (Array.isArray(record.usage_buckets)) {
    record.usage_buckets = record.usage_buckets.map((bucket) => {
      const pricingModel = resolvePricingModel({ model: bucket.model, source: record.source });
      const cost = computeRowCost({ source: record.source, ...bucket, model: pricingModel });
      bucketCostByModel.set(pricingModel, (bucketCostByModel.get(pricingModel) || 0) + finite(cost));
      let sums = bucketTokensByModel.get(pricingModel);
      if (!sums) {
        sums = {};
        bucketTokensByModel.set(pricingModel, sums);
      }
      for (const field of DATED_MODEL_TOKEN_FIELDS) sums[field] = (sums[field] || 0) + finite(bucket[field]);
      const bucketDay = datedRowDay(bucket);
      if (bucketDay) {
        const previous = bucketDayByModel.get(pricingModel);
        if (!previous || bucketDay > previous) bucketDayByModel.set(pricingModel, bucketDay);
      }
      return { ...bucket, cost_usd: cost };
    });
  }
  const recordDisplayDay = datedRowDay({
    timestamp: record?.ended_at || record?.started_at || record?.created_at || record?.timestamp,
  });
  const modelUsage = normalizeModelUsageRows(record?.model_usage);
  if (modelUsage.length > 0) {
    let hasUnpricedUsage = false;
    for (const row of modelUsage) {
      const pricingModel = resolvePricingModel({ model: row.model, source: record.source });
      const bucketSums = bucketTokensByModel.get(pricingModel);
      const bucketsMatch = bucketSums != null
        && DATED_MODEL_TOKEN_FIELDS.every((field) => finite(bucketSums[field]) === finite(row[field]));
      row.cost_usd = bucketsMatch
        ? bucketCostByModel.get(pricingModel)
        : computeRowCost({
          source: record.source,
          ...row,
          model: pricingModel,
          ...(recordDisplayDay ? { day: recordDisplayDay } : {}),
        });
      row.pricing = getModelPricingInfo(pricingModel, {
        source: record.source,
        day: bucketDayByModel.get(pricingModel) || recordDisplayDay,
      });
      if (row.total_tokens > 0 && row.pricing.status === "unpriced") hasUnpricedUsage = true;
    }
    record.model_usage = modelUsage;
    record.model = modelUsage.length > 1 ? "mixed" : modelUsage[0].model;
    if (record.cost_source === "provider_reported" && Number.isFinite(Number(record.provider_cost_usd)) && Number(record.provider_cost_usd) >= 0) {
      record.cost_usd = Number(record.provider_cost_usd);
      if (modelUsage.length === 1) modelUsage[0].cost_usd = record.cost_usd;
    } else {
      record.cost_usd = modelUsage.reduce((sum, row) => sum + finite(row.cost_usd), 0);
      record.cost_source = "model_pricing";
      record.cost_is_partial = hasUnpricedUsage;
    }
    // Internal labels such as `codex-auto-review` expose token usage but not
    // an underlying public model/rate. Keep their tokens, leave their cost at
    // zero, and explicitly mark the session estimate as a known lower bound.
  } else {
    const providerCost = Number(record.provider_cost_usd);
    record.cost_usd = record.archived && record.cost_source === "archive_saved" && Number.isFinite(record.cost_usd)
      ? record.cost_usd
      : record.cost_source === "provider_reported" && Number.isFinite(providerCost) && providerCost >= 0
        ? providerCost
        : computeRowCost({ source: record.source, ...record.tokens, model: resolvePricingModel({ model: record.model, source: record.source }) });
    if (record.cost_source !== "provider_reported" && finite(record.total_tokens || record.tokens?.total_tokens) > 0
      && getModelPricingInfo(resolvePricingModel({ model: record.model, source: record.source }), { source: record.source }).status === "unpriced") record.cost_is_partial = true;
  }
  if (record.gateway_usage_status === "unverified_cached_input" || record.gateway_usage_status === "unavailable" || record.gateway_usage_status === "unverified") {
    record.cost_is_partial = true;
  }
  record.cost_per_edit = record.edit_turns > 0 ? record.cost_usd / record.edit_turns : null;
  return record;
}

// The model_usage wire contract is DENSE: every field dashboard/src/lib/
// sessions-api.ts declares is present on every row. Storage is free to be
// sparse - serializeModelUsageRow() drops zero counters, and a record with no
// model_usage at all (Grok sessions and sessions written
// by an older sidecar) has nothing to trim in the first place - but neither
// shape may leak into an API response, or the declared type describes a row
// that does not exist. Densify here, the one point both the by_model
// aggregation and toSessionBrowserRow() pass through.
function denseModelUsageRow(overrides = {}) {
  return {
    model: "unknown",
    ...Object.fromEntries(MODEL_USAGE_SUM_FIELDS.map((field) => [field, 0])),
    selected_models: [],
    reroute_reasons: [],
    model_attribution: "selected",
    cost_usd: 0,
    performance: normalizePerformance(),
    ...overrides,
  };
}

function modelUsageForAggregation(record) {
  const editTurns = finite(record?.edit_turns);
  const rows = normalizeModelUsageRows(record?.model_usage);
  if (rows.length === 0) {
    return [denseModelUsageRow({
      model: normalizeSessionModel(record?.model) || "unknown",
      ...record?.tokens,
      total_tokens: finite(record?.total_tokens || record?.tokens?.total_tokens),
      cost_usd: finite(record?.cost_usd),
      edit_turns: editTurns,
      performance: normalizePerformance(record?.performance),
      pricing: getModelPricingInfo(resolvePricingModel({ model: record?.model, source: record?.source }), { source: record?.source }),
    })];
  }
  const priced = rows.map((row) => denseModelUsageRow({
    ...row,
    pricing: getModelPricingInfo(resolvePricingModel({ model: row.model, source: record.source }), { source: record.source }),
    cost_usd: Number.isFinite(Number(row.cost_usd))
      ? Number(row.cost_usd)
      : computeRowCost({ source: record.source, ...row, model: resolvePricingModel({ model: row.model, source: record.source }) }),
  }));
  if (record.cost_source === "provider_reported" && priced.length === 1) priced[0].cost_usd = finite(record.cost_usd);
  // Sum(rows.edit_turns) has to equal record.edit_turns or the by_model column
  // stops summing to summary.edit_turns. It can fall short two ways: a sidecar
  // written before model_usage carried edit_turns, and an edit turn whose model
  // produced no billable delta, leaving no usage row to attach to. Fold the
  // residual into the busiest model - normalizeModelUsageRows() sorts by
  // total_tokens - which is the same approximation `retries` uses.
  const assigned = priced.reduce((sum, row) => sum + finite(row.edit_turns), 0);
  const residual = editTurns - assigned;
  if (residual > 0) priced[0].edit_turns = finite(priced[0].edit_turns) + residual;
  return priced;
}

function safeTimestamp(value) {
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) return null;
  return new Date(value).toISOString();
}

// A session that was resumed days later, or whose file replays inherited
// history from a fork, spans a wall-clock range that says nothing about how
// long the user actually worked (observed: 2142h / 89 days on a session with
// zero turns). Accumulate *active* time instead: the sum of gaps between
// consecutive log timestamps, excluding any gap longer than IDLE_GAP_MS. The
// long jump from replayed history to real work is one such gap, so it drops
// out on its own. started_at / ended_at still carry the true span.
const IDLE_GAP_MS = 30 * 60 * 1000;

function emptyBounds() {
  return { started_at: null, ended_at: null, active_ms: 0, _last_ts_ms: null };
}

function updateBounds(bounds, value) {
  const timestamp = safeTimestamp(value);
  if (!timestamp) return;
  if (!bounds.started_at || timestamp < bounds.started_at) bounds.started_at = timestamp;
  if (!bounds.ended_at || timestamp > bounds.ended_at) bounds.ended_at = timestamp;
  const ms = Date.parse(timestamp);
  if (!Number.isFinite(ms)) return;
  if (Number.isFinite(bounds._last_ts_ms)) {
    const delta = ms - bounds._last_ts_ms;
    // Ignore out-of-order lines and idle gaps; only real working time counts.
    if (delta > 0 && delta <= IDLE_GAP_MS) bounds.active_ms += delta;
  }
  bounds._last_ts_ms = ms;
}

// Throwaway per-agent checkouts (`.claude/worktrees/<id>`, `.codex/worktrees/…`)
// are not the project the user is working on, and the directory is usually gone
// by the time the session is browsed.
function isWorktreeRef(ref) {
  return /[\\/](worktrees|subagents)[\\/]/.test(String(ref || ""));
}

function projectKey(cwd, filePath) {
  const value = cwd || path.dirname(filePath || "");
  return path.basename(String(value).replace(/[\\/]+$/, "")) || "unknown";
}

function extractClaudePrompt(obj) {
  if (!obj || obj.type !== "user" || obj.isMeta) return null;
  const content = obj.message?.content;
  if (Array.isArray(content)) {
    if (content.length > 0 && content.every((block) => block?.type === "tool_result")) return null;
    const text = content
      .filter((block) => block?.type === "text" && typeof block.text === "string")
      .map((block) => block.text)
      .join("\n")
      .trim();
    if (!text) return null;
    if (text === "[Request interrupted by user]" || text.startsWith("<task-notification>")) return null;
    return text;
  }
  if (typeof content !== "string") return null;
  const text = content.trim();
  if (!text || text === "[Request interrupted by user]" || text.startsWith("<task-notification>")) return null;
  return text;
}

function promptFingerprint(prompt) {
  return crypto.createHash("sha256").update(prompt.replace(/\s+/g, " ")).digest("hex");
}

// Normalize a session title into a single short line. Titles come ONLY from
// the agent's own metadata (Claude's ai-title, Codex's thread_name) — never
// the raw prompt body — so the metadata-only privacy guarantee holds. They
// stay local-only alongside session_id.
function cleanSessionTitle(value) {
  if (typeof value !== "string") return null;
  const text = value.replace(/\s+/g, " ").trim();
  if (!text) return null;
  return text.length > 120 ? `${text.slice(0, 117).trimEnd()}…` : text;
}

function extractCodexPrompt(obj) {
  if (obj?.type !== "event_msg" || obj.payload?.type !== "user_message") return null;
  if (typeof obj.payload.message === "string") {
    const message = obj.payload.message.trim();
    return message || null;
  }
  const elements = Array.isArray(obj.payload.text_elements) ? obj.payload.text_elements : [];
  const text = elements
    .map((item) => {
      if (typeof item === "string") return item;
      if (typeof item?.text === "string") return item.text;
      if (typeof item?.value === "string") return item.value;
      return "";
    })
    .filter(Boolean)
    .join("\n")
    .trim();
  return text || null;
}

function canonicalToolName(value) {
  const name = String(value || "").trim().toLowerCase();
  if (!name) return "";
  return name.replace(/^functions[.:/]/, "").replace(/^tools[.:/]/, "");
}

function extractCodexSignalTools(payload) {
  if (!payload || !["function_call", "custom_tool_call"].includes(payload.type)) return [];
  const directName = canonicalToolName(payload.name);
  if (directName && directName !== "exec") return [directName];
  if (directName !== "exec" || typeof payload.input !== "string") return [];

  const names = [];
  for (const name of CODEX_SIGNAL_TOOLS) {
    const pattern = new RegExp(`\\btools\\.${name}\\s*\\(`, "gi");
    for (const _match of payload.input.matchAll(pattern)) names.push(name);
  }
  return names;
}

// TM's archive carries measured session totals for eleven clients. Use it to
// replace an undercount from our own transcript walk; never to overwrite a
// larger, already-exact number.
function applyTokenMonitorSessionTotals(record) {
  if (!record || !record.session_id || record.source === "antigravity") return;
  const totals = lookupTokenMonitorSessionTotals(record.source, record.session_id);
  if (!totals || !(totals.total_tokens > 0)) return;
  const current = finite(record.total_tokens || record.tokens?.total_tokens);
  if (totals.total_tokens <= current) return;
  record.input_tokens = totals.input_tokens;
  record.cached_input_tokens = totals.cached_input_tokens;
  record.cache_creation_input_tokens = totals.cache_creation_input_tokens;
  record.output_tokens = totals.output_tokens;
  record.reasoning_output_tokens = totals.reasoning_output_tokens;
  record.total_tokens = totals.total_tokens;
  record.tokens = { ...(record.tokens || {}), ...totals };
  if (Array.isArray(record.model_usage) && record.model_usage.length === 1) {
    Object.assign(record.model_usage[0], totals);
  }
  record.usage_source = "token-monitor-archive";
  record.usage_precision = "exact";
  record.usage_is_incomplete = false;
}

// These sources have no per-request timing in their local stores (and TM's
// timed counters are zero for them), but they do have output tokens and a
// measured wall-clock session span. Report that as an explicitly estimated
// speed instead of a blank column; precise collectors always win. TRAE's
// coarse turn spans (second-resolution created/updated) feed the collector
// where they qualify; the wall-clock estimate covers the sessions whose
// spans never do.
const WALL_CLOCK_SPEED_SOURCES = new Set(["workbuddy", "workbuddy-ai", "qoder", "qoder-cn", "antigravity", "trae", "trae-cn", "minimax-code"]);

function applyWallClockSpeed(record) {
  if (!record || !WALL_CLOCK_SPEED_SOURCES.has(String(record.source || "").toLowerCase())) return record;
  if (Number(record.performance?.estimated_tokens_per_second) > 0) return record;
  const output = finite(record.output_tokens) + finite(record.reasoning_output_tokens)
    || finite(record.tokens?.output_tokens) + finite(record.tokens?.reasoning_output_tokens);
  const duration = finite(record.speed_active_ms) || finite(record.active_ms) || finite(record.duration_ms);
  if (output <= 0 || duration <= 0) return record;
  record.performance = normalizePerformance({
    estimated_output_tokens: output,
    estimated_duration_ms: duration,
    estimated_request_count: Math.max(1, Math.floor(finite(record.turns))),
  });
  record.performance_source = "wall-clock";
  return record;
}

// Integer split that always consumes the whole value: rounding each share
// independently would leave tokens unallocated and break the pool invariant
// the session estimates are checked against, so the last slice takes the
// remainder.
function splitByWeights(value, weights) {
  const total = weights.reduce((sum, weight) => sum + Math.max(0, weight), 0);
  const parts = [];
  let left = value;
  weights.forEach((weight, index) => {
    if (index === weights.length - 1) {
      parts.push(Math.max(0, left));
      return;
    }
    const share = total > 0 ? Math.max(0, Math.round((value * Math.max(0, weight)) / total)) : 0;
    const take = Math.min(share, left);
    parts.push(take);
    left -= take;
  });
  return parts;
}

// Qoder's local transcripts carry no usage at all (every assistant row is
// zero), while the queue carries the official daily credit estimate. The
// sessions page has to show something: split the source's estimated queue
// total across its zero-usage sessions by turns, mark it estimated, and let
// the wall-clock fallback compute a speed. Sessions already carrying real
// tokens are left alone and subtracted from the pool.
function applyQoderSessionUsageEstimates(sessions, queueRows) {
  const sources = new Set(["qoder", "qoder-cn"]);
  const totals = new Map();
  for (const row of Array.isArray(queueRows) ? queueRows : []) {
    const source = String(row?.source || "").toLowerCase();
    if (!sources.has(source)) continue;
    const total = finite(row.total_tokens);
    if (total <= 0) continue;
    let acc = totals.get(source);
    if (!acc) {
      acc = { total: 0, input: 0, cached: 0, cacheWrite: 0, output: 0, reasoning: 0 };
      totals.set(source, acc);
    }
    acc.total += total;
    acc.input += finite(row.input_tokens);
    acc.cached += finite(row.cached_input_tokens);
    acc.cacheWrite += finite(row.cache_creation_input_tokens);
    acc.output += finite(row.output_tokens);
    acc.reasoning += finite(row.reasoning_output_tokens);
  }
  for (const [source, pool] of totals) {
    const group = (sessions || []).filter((session) => String(session?.source || "").toLowerCase() === source);
    if (!group.length) continue;
    const existing = group.reduce((sum, session) => sum + finite(session.total_tokens), 0);
    const remaining = Math.max(0, pool.total - existing);
    // Only sessions with assistant turns are real Qoder work. Empty or
    // user-only transcripts must not absorb the pool just because their
    // wall-clock span is long (that produced 236M-token empty sessions).
    let candidates = group.filter((session) => finite(session.total_tokens) <= 0 && finite(session.turns) > 0);
    if (!candidates.length) {
      candidates = group.filter((session) => finite(session.total_tokens) <= 0);
    }
    if (remaining <= 0 || !candidates.length) continue;
    const weights = candidates.map((session) => Math.max(1, finite(session.turns)));
    const weightTotal = weights.reduce((sum, weight) => sum + weight, 0);
    let left = remaining;
    let inputLeft = pool.input;
    let cachedLeft = pool.cached;
    let cacheWriteLeft = pool.cacheWrite;
    let outputLeft = pool.output;
    let reasoningLeft = pool.reasoning;
    candidates.forEach((session, index) => {
      const last = index === candidates.length - 1;
      const share = last ? left : Math.max(0, Math.round((remaining * weights[index]) / weightTotal));
      const total = last ? left : Math.min(share, left);
      const take = (value) => {
        if (last) return value;
        return Math.max(0, Math.min(value, Math.round((value * weights[index]) / weightTotal)));
      };
      const input = last ? inputLeft : take(inputLeft);
      const cached = last ? cachedLeft : take(cachedLeft);
      const cacheWrite = last ? cacheWriteLeft : take(cacheWriteLeft);
      const output = last ? outputLeft : take(outputLeft);
      const reasoning = last ? reasoningLeft : take(reasoningLeft);
      left -= total;
      inputLeft -= input;
      cachedLeft -= cached;
      cacheWriteLeft -= cacheWrite;
      outputLeft -= output;
      reasoningLeft -= reasoning;
      session.input_tokens = input;
      session.cached_input_tokens = cached;
      session.cache_creation_input_tokens = cacheWrite;
      session.output_tokens = output;
      session.reasoning_output_tokens = reasoning;
      session.total_tokens = total;
      session.tokens = {
        ...(session.tokens || {}),
        input_tokens: input,
        cached_input_tokens: cached,
        cache_creation_input_tokens: cacheWrite,
        output_tokens: output,
        reasoning_output_tokens: reasoning,
        total_tokens: total,
      };
      session.usage_precision = "estimated";
      session.usage_is_incomplete = true;
      session.usage_source = "qoder-credit-estimate";
      // Price the allocated tokens per model. The weights are the session's own
      // measured message counts, so this is not a global tokens-per-message
      // coefficient (KI-030 falsified assumption 1) — the only assumption is
      // that message length is even across models inside one session.
      const observedCounts = session.model_message_counts && typeof session.model_message_counts === "object"
        ? Object.entries(session.model_message_counts).filter(([, messages]) => finite(messages) > 0)
        : [];
      const estimatedModel = session.model || (source === "qoder-cn" ? "qoder-cn-estimated" : "qoder-estimated");
      const estimatedRows = [];
      if (observedCounts.length && total > 0) {
        const weights = observedCounts.map(([, messages]) => finite(messages));
        const parts = {
          input_tokens: splitByWeights(input, weights),
          cached_input_tokens: splitByWeights(cached, weights),
          cache_creation_input_tokens: splitByWeights(cacheWrite, weights),
          output_tokens: splitByWeights(output, weights),
          reasoning_output_tokens: splitByWeights(reasoning, weights),
          total_tokens: splitByWeights(total, weights),
        };
        observedCounts.forEach(([model, messages], index) => {
          const row = {
            model,
            input_tokens: parts.input_tokens[index],
            cached_input_tokens: parts.cached_input_tokens[index],
            cache_creation_input_tokens: parts.cache_creation_input_tokens[index],
            output_tokens: parts.output_tokens[index],
            reasoning_output_tokens: parts.reasoning_output_tokens[index],
            total_tokens: parts.total_tokens[index],
            usage_events: finite(messages),
            cost_usd: computeRowCost({
              source,
              model,
              input_tokens: parts.input_tokens[index],
              cached_input_tokens: parts.cached_input_tokens[index],
              cache_creation_input_tokens: parts.cache_creation_input_tokens[index],
              output_tokens: parts.output_tokens[index],
            }),
            performance: normalizePerformance(),
          };
          estimatedRows.push(row);
        });
      } else {
        estimatedRows.push({
          model: estimatedModel,
          input_tokens: input,
          cached_input_tokens: cached,
          cache_creation_input_tokens: cacheWrite,
          output_tokens: output,
          reasoning_output_tokens: reasoning,
          total_tokens: total,
          usage_events: finite(session.turns),
          // An unattributed row still resolves to no rate, so it stays at 0
          // rather than borrowing some other model's price.
          cost_usd: computeRowCost({
            source,
            model: estimatedModel,
            input_tokens: input,
            cached_input_tokens: cached,
            cache_creation_input_tokens: cacheWrite,
            output_tokens: output,
          }),
          performance: normalizePerformance(),
        });
      }
      session.model_usage = estimatedRows;
      session.model = estimatedRows.length === 1 ? estimatedRows[0].model : "mixed";
      session.cost_usd = estimatedRows.reduce((sum, row) => sum + row.cost_usd, 0);
      if (total > 0 && estimatedRows.some((row) => getModelPricingInfo(row.model, { source }).status === "unpriced")) {
        session.cost_is_partial = true;
      }
      applyWallClockSpeed(session);
    });
  }
  return sessions;
}

function finalizeRecord(record) {
  applyTokenMonitorSessionTotals(record);
  delete record._last_ts_ms;
  record.active_ms = Math.max(0, finite(record.active_ms));
  record.duration_ms = record.active_ms;
  record.total_tokens = finite(record.total_tokens || record.tokens?.total_tokens);
  record.performance = normalizePerformance(record.performance);
  applyWallClockSpeed(record);
  repriceSessionRecord(record);
  record.productive = record.edit_turns > 0;
  // A first-pass delivery has exactly one user turn containing an observed
  // edit and no repeated user request. The legacy one_shot field stays as an
  // API/CSV alias, but now follows this cross-provider definition.
  record.first_pass = record.edit_turns === 1 && record.retry_turns === 0;
  record.one_shot = record.first_pass;
  record.tokens_per_edit = record.edit_turns > 0 ? record.total_tokens / record.edit_turns : null;
  record.cost_per_edit = record.edit_turns > 0 ? record.cost_usd / record.edit_turns : null;
  return record;
}

function sessionStorageUsage(filePaths) {
  let bytes = 0;
  const allocated = process.platform !== "win32";
  for (const file of new Set(filePaths)) {
    try {
      const stat = fs.statSync(file);
      if (!stat.isFile()) continue;
      bytes += allocated && Number.isFinite(stat.blocks) ? stat.blocks * 512 : stat.size;
    } catch { /* deleted or unreadable while scanning */ }
  }
  return { session_store_bytes: bytes, session_store_metric: allocated ? "allocated" : "logical" };
}

function readableSessionPaths(filePath) {
  const candidates = (Array.isArray(filePath) ? filePath : [filePath]).filter(Boolean);
  const readable = candidates.filter((value) => sessionFileStatKey(value));
  if (!readable.length) {
    throw new Error("session files vanished before they could be scanned");
  }
  return readable;
}

function isRecoverableSessionReadError(error) {
  return ["ENOENT", "EACCES", "EPERM", "EISDIR", "EIO", "ESTALE"].includes(error?.code);
}

// `options` lets a same-shaped transcript from another product reuse this loop
// instead of duplicating it: `source` stamps the row (and therefore its session
// hash), `adaptRecord` maps one vendor record onto the Claude Code shape,
// `onUsage` observes each usage record that actually got counted (after dedup),
// and `recordExtras` contributes extra row fields.
async function scanClaudeSession(filePath, options = {}) {
  const source = typeof options.source === "string" && options.source ? options.source : "claude";
  const adaptRecord = typeof options.adaptRecord === "function" ? options.adaptRecord : null;
  const onUsage = typeof options.onUsage === "function" ? options.onUsage : null;
  const recordExtras = options.recordExtras && typeof options.recordExtras === "object" ? options.recordExtras : null;
  // Native and WSL mounts can disappear independently after discovery. Keep
  // the surviving mirror instead of dropping the whole logical session.
  const filePaths = readableSessionPaths(filePath);
  const primaryFilePath = filePaths[0] || String(filePath || "");
  const tokens = emptyTotals();
  // One logical cross-root group is cached and scanned as a unit, so widening
  // this set across that group stays deterministic. Unrelated files (including
  // same-UUID siblings inside one root) are never grouped here.
  const seenMessages = options.seenMessages || new Set();
  const archiveUsageEvents = [];
  const performanceCollector = createClaudePerformanceCollector();
  const modelUsageByModel = new Map();
  const editTurnsByModel = new Map();
  const bounds = emptyBounds();
  // The basename keeps grouping stable for files that never write a sessionId
  // record, but only an *observed* sessionId may become a resumable
  // session_id — otherwise non-session logs under ~/.claude/projects (e.g.
  // skill-injections.jsonl, journal.jsonl) yield `claude --resume journal`,
  // a command that always fails.
  let rawSessionId = path.basename(primaryFilePath, ".jsonl");
  let observedSessionId = null;
  let cwd = null;
  let model = "unknown";
  let aiTitle = null;
  let customTitle = null;
  let turns = 0;
  let editTurns = 0;
  let retryTurns = 0;
  let currentHadEdit = false;
  let currentTurnModel = null;
  let subagentCalls = 0;
  // Working time for the wall-clock rate fallback (WorkBuddy sessions; claude
  // itself never falls back): the qoder precedent — gaps between consecutive
  // usage-bearing assistant records, each capped at five minutes, with a 1s
  // seed for the first. Inter-turn idle (user away) drops out of the rate
  // denominator; the display span keeps using bounds.active_ms.
  let speedActiveMs = 0;
  let lastUsageMs = null;
  const subagentTypes = new Map();

  function closeTurn() {
    if (currentHadEdit) {
      editTurns += 1;
      const key = currentTurnModel || "unknown";
      editTurnsByModel.set(key, (editTurnsByModel.get(key) || 0) + 1);
    }
    currentHadEdit = false;
  }
  let lastPromptFingerprint = null;

  // A native path and a WSL path can expose the same logical session with a
  // shared prefix and different tails. Scan every tail, but suppress records
  // already present in an earlier root. Hashes stay in-memory only, preserving
  // the metadata-only persistence contract.
  const priorRecordHashes = options.seenRecordHashes || new Set();
  let scannedFiles = 0;
  for (const currentFilePath of filePaths) {
    const currentRecordHashes = new Set();
    try {
      // `rawLines` lets a source whose file is not line-delimited (Amp threads
      // are whole-file JSON) feed the same line loop synthetically: the caller
      // serializes its reconciled records to one JSON string per row and the
      // adapter below folds them back. The file itself is still stat'd for
      // session metadata; its bytes are simply not re-parsed.
      const input = Array.isArray(options.rawLines)
        ? require("node:stream").Readable.from(options.rawLines.map((line) => line + "\n"), { encoding: "utf8" })
        : fs.createReadStream(currentFilePath, { encoding: "utf8" });
      const lines = readline.createInterface({ input, crlfDelay: Infinity });
      for await (const line of lines) {
        if (filePaths.length > 1 || options.seenRecordHashes) {
          const recordHash = crypto.createHash("sha256").update(line).digest("base64url");
          if (priorRecordHashes.has(recordHash)) continue;
          currentRecordHashes.add(recordHash);
        }
        let parsed;
        try { parsed = JSON.parse(line); } catch { continue; }
        // An adapter may fold a vendor record into one Claude-shaped record, or
        // return null to drop records that carry no signal this loop understands.
        // Junie's LlmResponseMetadataEvent carries a modelUsage ARRAY (one row
        // per model inside one response), so an adapter may also return an
        // array — each element then runs the same per-record handling below.
        const adapted = adaptRecord ? adaptRecord(parsed, currentFilePath) : parsed;
        const recordBatch = Array.isArray(adapted) ? adapted : (adapted ? [adapted] : []);
        for (const obj of recordBatch) {
        const rawTimingKey = claudeMessageDedupKey(obj);
        const timingKey = rawTimingKey ? crypto.createHash("sha256").update(rawTimingKey).digest("hex") : null;
        const dedupKeys = claudeMessageDedupKeys(obj)
          .map((key) => crypto.createHash("sha256").update(key).digest("hex"));
        const usagePreview = obj.type === "assistant" && obj.message
          ? normalizeClaudeUsage(obj.message.usage)
          : null;
        const countedUsage = usagePreview && usagePreview.total_tokens > 0
          && !claudeMessageAlreadySeen(seenMessages, dedupKeys) ? usagePreview : null;
        performanceCollector.consume(obj, timingKey, countedUsage, normalizeSessionModel(obj.message?.model) || model);
        updateBounds(bounds, obj.timestamp || obj.message?.timestamp);
        if (typeof obj.sessionId === "string" && obj.sessionId) {
          rawSessionId = obj.sessionId;
          observedSessionId = obj.sessionId;
        }
        if (typeof obj.cwd === "string" && obj.cwd) cwd = obj.cwd;
        // Claude writes its own generated one-line summary as an "ai-title" record.
        // It is agent-authored metadata (not the raw prompt body); keep the latest.
        if (obj.type === "ai-title" && typeof obj.aiTitle === "string") {
          const cleaned = cleanSessionTitle(obj.aiTitle);
          if (cleaned) aiTitle = cleaned;
          continue;
        }
        // Manual Claude `/rename` writes a `custom-title` record; prefer the latest over ai-title.
        if (obj.type === "custom-title" && typeof obj.customTitle === "string") {
          const cleaned = cleanSessionTitle(obj.customTitle);
          if (cleaned) customTitle = cleaned;
          continue;
        }
        if (obj.type === "user") {
          const prompt = extractClaudePrompt(obj);
          if (!prompt) continue;
          const fingerprint = promptFingerprint(prompt);
          if (lastPromptFingerprint && fingerprint === lastPromptFingerprint) retryTurns += 1;
          lastPromptFingerprint = fingerprint;
          closeTurn();
          turns += 1;
          continue;
        }
        if (obj.type !== "assistant" || !obj.message) continue;
        if (claudeMessageAlreadySeen(seenMessages, dedupKeys)) continue;
        // A zero-usage copy must not claim an id needed by the billable record.
        const usage = usagePreview || normalizeClaudeUsage(obj.message.usage);
        if (usage.total_tokens > 0) rememberClaudeMessage(seenMessages, dedupKeys);
        const candidateModel = normalizeSessionModel(obj.message.model);
        if (candidateModel) model = candidateModel;
        currentTurnModel = model;
        // Called only for records that survived the response-id dedup, so an
        // adapter's extra per-record accounting matches the token totals exactly.
        if (onUsage) onUsage(obj, usage);
        const usageTs = Date.parse(obj?.timestamp || obj?.message?.timestamp || "");
        if (Number.isFinite(usageTs)) {
          if (lastUsageMs === null) speedActiveMs += 1000;
          else speedActiveMs += Math.min(300_000, Math.max(0, usageTs - lastUsageMs));
          lastUsageMs = usageTs;
        }
        addTotals(tokens, usage);
        if (usage.total_tokens > 0) {
          archiveUsageEvents.push({ hash: timingKey || crypto.createHash("sha256").update(line).digest("hex"), model, timestamp: obj.timestamp || obj.message?.timestamp, ...usage });
          const modelUsage = modelUsageByModel.get(model) || { model, ...emptyTotals(), usage_events: 0 };
          addTotals(modelUsage, usage);
          modelUsage.usage_events += 1;
          modelUsageByModel.set(model, modelUsage);
        }
        const content = Array.isArray(obj.message.content) ? obj.message.content : [];
        for (const block of content) {
          if (!block || block.type !== "tool_use") continue;
          const name = String(block.name || "").toLowerCase();
          if (EDIT_TOOLS.has(name)) currentHadEdit = true;
          if (name === "agent" || name === "task") {
            subagentCalls += 1;
            const subtype = typeof block.input?.subagent_type === "string"
              ? block.input.subagent_type.trim().slice(0, 64)
              : "unspecified";
            subagentTypes.set(subtype || "unspecified", (subagentTypes.get(subtype || "unspecified") || 0) + 1);
          }
        }
        }
      }
      scannedFiles += 1;
    } catch (error) {
      if (!isRecoverableSessionReadError(error)) throw error;
    } finally {
      for (const recordHash of currentRecordHashes) priorRecordHashes.add(recordHash);
    }
  }
  if (!scannedFiles) throw new Error("all grouped Claude session files failed during read");
  closeTurn();
  const performance = performanceCollector.finish();
  return finalizeRecord({
    version: SIDECAR_VERSION,
    session_hash: sessionHash(source, rawSessionId),
    session_id: observedSessionId || null,
    // Claude's own generated one-line title (the "ai-title" record). Agent-
    // authored metadata, never the raw prompt body. Local-only: stripped in
    // summarizeSessions before any cloud/CSV export. Null when Claude never
    // wrote one — the UI then falls back to the project name.
    title: customTitle || aiTitle,
    source,
    ...sessionStorageUsage(filePaths),

    project_key: projectKey(cwd, primaryFilePath),
    project_ref: cwd || null,
    model,
    model_usage: [...modelUsageByModel.values()].map((row) => ({
      ...row,
      edit_turns: finite(editTurnsByModel.get(row.model)),
      performance: performance.byModel.get(row.model) || normalizePerformance(),
    })),
    performance: performance.performance,
    ...bounds,
    speed_active_ms: speedActiveMs,
    turns,
    edit_turns: editTurns,
    retry_turns: retryTurns,
    subagent_calls: subagentCalls,
    subagent_types: Object.fromEntries([...subagentTypes.entries()].sort()),
    tokens,
    _archive_usage_events: archiveUsageEvents,
    ...(recordExtras || {}),
    provenance: { source: "local-session-log", confidence: "observed", retry_confidence: "inferred", content_retained: false },
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// WorkBuddy / WorkBuddy AI — per-conversation sessions
//
// Both editions are Claude-Code forks writing
//   ~/.workbuddy[-ai]/projects/<cwd>/<sessionId>.jsonl
//   ~/.workbuddy[-ai]/projects/<cwd>/<sessionId>/subagents/agent-*.jsonl
// but each record uses the vendor's own envelope: `type:"message"` plus a
// top-level `role` instead of Claude's `type:"assistant"/"user"`,
// `input_text`/`output_text` content blocks instead of `text`, tool calls as
// separate `function_call` records, epoch-millisecond numbers for timestamps,
// and usage on `providerData.rawUsage` instead of `message.usage`.
//
// toWorkbuddyClaudeRecord translates one record into the shape the shared
// Claude loop already reads, so turn counting, edit detection, retry
// detection, sub-agent counting, performance and repricing stay ONE
// implementation for both products.
// ─────────────────────────────────────────────────────────────────────────────
const WORKBUDDY_SUBAGENT_DIR = "subagents";

function isWorkbuddySubagentPath(filePath) {
  const segments = String(filePath || "").split(path.sep);
  return segments.includes(WORKBUDDY_SUBAGENT_DIR);
}

// A conversation, not a file, is the unit WorkBuddy's own UI shows: the main
// transcript plus the sub-agent transcripts it spawned. Sub-agent records carry
// their own session ids, so listing those files as separate rows would show one
// conversation several times and split its cost across rows. Group by the
// directory that names the owning session id, main transcript first.
function groupWorkbuddyConversationFiles(files) {
  const groups = new Map();
  const conversationKey = (filePath) => {
    const parts = String(filePath || "").split(path.sep);
    for (let i = parts.length - 2; i >= 1; i -= 1) {
      if (String(parts[i]).toLowerCase() !== WORKBUDDY_SUBAGENT_DIR) continue;
      // .../projects/<cwd>/<sessionId>/subagents/agent-x.jsonl
      return parts.slice(0, i - 1).join(path.sep) + path.sep + parts[i - 1];
    }
    const base = String(parts[parts.length - 1] || "").replace(/\.jsonl$/i, "");
    return parts.slice(0, parts.length - 1).join(path.sep) + path.sep + base;
  };
  for (const filePath of files || []) {
    if (typeof filePath !== "string" || !filePath) continue;
    const group = groups.get(conversationKey(filePath));
    if (group) group.push(filePath);
    else groups.set(conversationKey(filePath), [filePath]);
  }
  return [...groups.values()]
    .map((group) => group.sort((a, b) =>
      Number(isWorkbuddySubagentPath(a)) - Number(isWorkbuddySubagentPath(b))
      || String(a).localeCompare(String(b))))
    .sort((a, b) => String(a[0]).localeCompare(String(b[0])));
}

function workbuddyTimestamp(value) {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return new Date(value).toISOString();
  }
  if (typeof value === "string" && value) return value;
  return null;
}

function workbuddyContentBlocks(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return [];
  const blocks = [];
  for (const block of content) {
    const type = String(block?.type || "");
    if ((type === "input_text" || type === "output_text" || type === "text")
      && typeof block.text === "string") {
      blocks.push({ type: "text", text: block.text });
    }
  }
  return blocks;
}

// Same resolution order as the hourly collector: the routed model, then the
// requested model id, then the record's own model, then the configured default.
function workbuddyModelOf(provider, entry, fallbackModel) {
  const pick = (value) => (typeof value === "string" && value.trim() ? value.trim() : null);
  return pick(provider?.model) || pick(provider?.requestModelId)
    || pick(entry?.model) || pick(fallbackModel) || null;
}

// Re-emit WorkBuddy's rawUsage in the field names normalizeClaudeUsage reads.
// It subtracts reasoning from output_tokens and reads reasoning back out of
// output_tokens_details, so hand it the vendor total (output + reasoning) plus
// the mirror — the resulting five token fields then match the collector.
function claudeShapedUsageFromWorkbuddy(usage) {
  if (!usage || usage.allZero) return null;
  return {
    input_tokens: usage.input_tokens,
    cache_read_input_tokens: usage.cached_input_tokens,
    cache_creation_input_tokens: usage.cache_creation_input_tokens,
    output_tokens: usage.output_tokens + usage.reasoning_output_tokens,
    output_tokens_details: { reasoning_tokens: usage.reasoning_output_tokens },
  };
}

function toWorkbuddyClaudeRecord(entry, currentFilePath, fallbackModel) {
  if (!entry || typeof entry !== "object") return null;
  const fromSubagent = isWorkbuddySubagentPath(currentFilePath);
  const provider = entry.providerData && typeof entry.providerData === "object" ? entry.providerData : null;
  // A sub-agent transcript is folded into the conversation that spawned it, so
  // its own session id, cwd and title must never overwrite the main record's.
  const identity = {};
  if (!fromSubagent) {
    if (typeof entry.sessionId === "string" && entry.sessionId) identity.sessionId = entry.sessionId;
    if (typeof entry.cwd === "string" && entry.cwd) identity.cwd = entry.cwd;
  }
  const timestamp = workbuddyTimestamp(entry.timestamp);

  if (entry.type === "ai-title") {
    if (fromSubagent) return null;
    return { type: "ai-title", aiTitle: entry.aiTitle, timestamp, ...identity };
  }

  const usage = provider && provider.rawUsage ? workbuddyUsageFromRawUsage(provider.rawUsage) : null;
  // Only a metered record claims a response id. Dedup keys are what suppress a
  // second copy of the same round-trip, so tagging an unmetered record could
  // hide the metered one that shares its id and drop its tokens entirely.
  const metered = usage && !usage.allZero;
  const messageId = metered
    && ((typeof provider.messageId === "string" && provider.messageId)
      || (typeof entry.id === "string" && entry.id))
    ? (typeof provider.messageId === "string" && provider.messageId ? provider.messageId : entry.id)
    : undefined;

  if (entry.type === "message") {
    const role = String(entry.role || "").toLowerCase();
    if (role !== "user" && role !== "assistant") return null;
    return {
      type: role,
      timestamp,
      credits: metered ? usage.credits : 0,
      ...identity,
      message: {
        id: messageId,
        model: workbuddyModelOf(provider, entry, fallbackModel),
        content: workbuddyContentBlocks(entry.content),
        usage: role === "assistant" ? claudeShapedUsageFromWorkbuddy(usage) : undefined,
      },
    };
  }

  if (entry.type === "function_call") {
    // A tool call is its own round-trip and carries its own usage, which is why
    // the collector aggregates every rawUsage record rather than only replies.
    let input = null;
    if (typeof entry.arguments === "string") {
      try { input = JSON.parse(entry.arguments); } catch { input = null; }
    } else if (entry.arguments && typeof entry.arguments === "object") {
      input = entry.arguments;
    }
    return {
      type: "assistant",
      timestamp,
      credits: metered ? usage.credits : 0,
      ...identity,
      message: {
        id: messageId,
        model: workbuddyModelOf(provider, entry, fallbackModel),
        content: [{ type: "tool_use", name: String(entry.name || ""), input: input && typeof input === "object" ? input : {} }],
        usage: claudeShapedUsageFromWorkbuddy(usage),
      },
    };
  }

  // reasoning / function_call_result / file-history-snapshot and the rest carry
  // no billable usage and no signal this loop uses.
  return null;
}

// The edition's own settings.json carries the auto-router placeholder used when
// a record names no model at all. Take it from the transcript's own data dir:
// reading the ambient machine's settings would price a test session that lives
// in a temp home with this machine's default model.
const workbuddyDefaultModelByHome = new Map();
function workbuddyDefaultModelFor(filePath) {
  const segments = String(filePath || "").split(path.sep);
  const index = segments.findIndex((segment) => /^\.workbuddy(-ai)?$/i.test(segment));
  const editionHome = index > 0 ? segments.slice(0, index + 1).join(path.sep) : null;
  if (!editionHome) return resolveWorkbuddyDefaultModel(process.env);
  if (!workbuddyDefaultModelByHome.has(editionHome)) {
    workbuddyDefaultModelByHome.set(editionHome, resolveWorkbuddyDefaultModel({ WORKBUDDY_HOME: editionHome }));
  }
  return workbuddyDefaultModelByHome.get(editionHome);
}

async function scanWorkbuddySession(filePath) {
  const paths = Array.isArray(filePath) ? filePath : [filePath];
  const source = workbuddySourceForPath(paths[0]);
  const fallbackModel = workbuddyDefaultModelFor(paths[0]);
  const extras = { credits: 0 };
  return scanClaudeSession(filePath, {
    source,
    adaptRecord: (entry, currentFilePath) => toWorkbuddyClaudeRecord(entry, currentFilePath, fallbackModel),
    recordExtras: extras,
    onUsage: (record) => {
      const credit = Number(record?.credits);
      if (Number.isFinite(credit) && credit > 0) extras.credits += credit;
    },
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// OpenCode — conversations live in one SQLite database, not a file each
//
// OpenCode's `session` table is already one row per conversation and carries the
// five token columns, so a conversation's totals do not have to be reconstructed
// from transcripts. Verified on this machine: those columns sum to exactly the
// number the hourly collector queues for opencode (7,052,616,758), and adding up
// the per-message tokens gives the same figure - which is why the table is
// trusted for the totals while the message and part rows only supply the
// per-model split, the turn signals and the sub-agent counts.
//
// Model ids come from `message.modelID` verbatim, the same string the collector
// queues, so a conversation and its hourly row can never price differently. The
// database is opened read-only, so a running OpenCode is never disturbed.
// ─────────────────────────────────────────────────────────────────────────────
const OPENCODE_NO_TOOLS = new Set();
// OpenCode changes files with `edit`, `write` and `patch`. The shared EDIT_TOOLS
// set is deliberately not extended: Claude, Codex and Grok edit counts are
// measured with it, and adding a name there would silently move their history.
const OPENCODE_SUBAGENT_TOOLS = new Set(["task"]);
// OpenCode applies patches through a tool named "patch", which the shared
// edit set does not carry.
const OPENCODE_EDIT_TOOLS = new Set([...EDIT_TOOLS, "patch"]);

// One part row is one tool call, so subagent_calls counts calls; an edit turn
// is a message that used an edit tool (matching the definition used for the
// other sources, where a turn is one assistant response).
function tallyOpencodeToolSignals(rows) {
  const editMessages = new Set();
  const subagentTypes = new Map();
  let subagentCalls = 0;
  for (const row of rows) {
    const name = String(row?.tool || "").toLowerCase();
    if (!name) continue;
    if (OPENCODE_EDIT_TOOLS.has(name) && row?.message_id) editMessages.add(String(row.message_id));
    if (OPENCODE_SUBAGENT_TOOLS.has(name)) {
      subagentCalls += 1;
      subagentTypes.set(name, (subagentTypes.get(name) || 0) + 1);
    }
  }
  return {
    editTurns: editMessages.size,
    subagentCalls,
    subagentTypes: Object.fromEntries([...subagentTypes.entries()].sort()),
  };
}

function resolveOpencodeDatabase(home, env = process.env) {
  // Same precedence as the collector: an explicit OPENCODE_HOME names the data
  // directory, otherwise XDG_DATA_HOME (default ~/.local/share), then opencode.db.
  const explicit = typeof env.OPENCODE_HOME === "string" && env.OPENCODE_HOME.trim()
    ? env.OPENCODE_HOME.trim()
    : null;
  if (explicit) return path.join(explicit, "opencode.db");
  const xdg = typeof env.XDG_DATA_HOME === "string" && env.XDG_DATA_HOME.trim()
    ? env.XDG_DATA_HOME.trim()
    : path.join(home, ".local", "share");
  return path.join(xdg, "opencode", "opencode.db");
}

function opencodeCount(value) {
  const number = Math.floor(Number(value || 0));
  return Number.isFinite(number) && number > 0 ? number : 0;
}

function opencodeIso(value) {
  const ms = Number(value || 0);
  if (!Number.isFinite(ms) || ms <= 0) return null;
  return new Date(ms).toISOString();
}

function opencodeUsage(message) {
  const usage = {
    input_tokens: opencodeCount(message.input_tokens),
    cached_input_tokens: opencodeCount(message.cache_read),
    cache_creation_input_tokens: opencodeCount(message.cache_write),
    output_tokens: opencodeCount(message.output_tokens),
    reasoning_output_tokens: opencodeCount(message.reasoning_tokens),
  };
  usage.total_tokens = usage.input_tokens + usage.cached_input_tokens
    + usage.cache_creation_input_tokens + usage.output_tokens + usage.reasoning_output_tokens;
  return usage;
}

const OPENCODE_MESSAGE_SQL = `SELECT id,
      json_extract(data,'$.role') AS role,
      json_extract(data,'$.modelID') AS model,
      json_extract(data,'$.time.created') AS created,
      json_extract(data,'$.tokens.input') AS input_tokens,
      json_extract(data,'$.tokens.output') AS output_tokens,
      json_extract(data,'$.tokens.reasoning') AS reasoning_tokens,
      json_extract(data,'$.tokens.cache.read') AS cache_read,
      json_extract(data,'$.tokens.cache.write') AS cache_write
    FROM message WHERE session_id = ? ORDER BY time_created, id`;

const OPENCODE_TOOL_SQL = `SELECT message_id AS messageId, json_extract(data,'$.tool') AS tool
    FROM part WHERE session_id = ? AND json_extract(data,'$.type') = 'tool'`;

// Retries are the same user request twice in a row, which needs the prompt text.
// Only user messages are read, so the bulk of the part table (assistant text and
// reasoning) is never touched.
const OPENCODE_PROMPT_SQL = `SELECT p.message_id AS messageId, json_extract(p.data,'$.text') AS text
    FROM part p
    WHERE p.session_id = ? AND json_extract(p.data,'$.type') = 'text'
      AND (SELECT json_extract(m.data,'$.role') FROM message m WHERE m.id = p.message_id) = 'user'`;



const DSH_SOURCE = "dsh";
const QUWORK_SOURCE = "quwork";

// Harness keeps one directory per conversation:
//   <dsh-home>/sessions/<project-key>/<session-id>/session.v4.jsonl[.zstd]
// Every record is {type, seq, time, data}. Only assistant/message carries a
// usage block, and the routed model appears on request/context (assistant
// messages carry none), so each usage is attributed to the model in force when
// the record was written. Sub-agents are separate ids whose `session` header
// points back through parentSession, which is what lets them group under the
// parent instead of being listed as unrelated conversations.
const DSH_EDIT_TOOLS = new Set([...EDIT_TOOLS, "str_replace_editor", "apply_patch", "write_file", "edit_file"]);
const DSH_SUBAGENT_TOOLS = new Set(["agent", "subagent", "task"]);

function dshIso(value) {
  const ms = Number(value);
  if (!Number.isFinite(ms) || ms <= 0) return null;
  return new Date(ms).toISOString();
}

function dshUsageTotals(usage, source = DSH_SOURCE) {
  if (!usage || typeof usage !== "object") return null;
  const reasoning = finite(usage.reasoningTokens);
  const output = finite(usage.outputTokens);
  const totals = {
    input_tokens: finite(usage.inputTokens),
    cached_input_tokens: finite(usage.cacheReadTokens),
    cache_creation_input_tokens: finite(usage.cacheWriteTokens),
    output_tokens: output,
    // QuWork's provider reports outputTokens as including reasoningTokens, so
    // reasoning is recorded as an informational subset and not added again.
    reasoning_output_tokens: source === QUWORK_SOURCE ? Math.min(reasoning, output) : reasoning,
  };
  totals.total_tokens = totals.input_tokens + totals.cached_input_tokens
    + totals.cache_creation_input_tokens + totals.output_tokens
    + (source === QUWORK_SOURCE ? 0 : totals.reasoning_output_tokens);
  return totals;
}

function dshTextOf(data) {
  const content = data?.message?.content ?? data?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const block of content) {
    if (typeof block === "string") parts.push(block);
    else if (typeof block?.text === "string") parts.push(block.text);
  }
  return parts.join("\n").trim();
}

function dshToolName(data) {
  const name = data?.tool?.name || data?.name || data?.toolName || "";
  return typeof name === "string" ? name.trim().toLowerCase() : "";
}

function createDshParseState(source = DSH_SOURCE) {
  return {
    source,
    bounds: emptyBounds(),
    modelUsageByModel: new Map(),
    subagentTypes: new Map(),
    tokens: {
      input_tokens: 0, cached_input_tokens: 0, cache_creation_input_tokens: 0,
      output_tokens: 0, reasoning_output_tokens: 0, total_tokens: 0,
    },
    currentModel: null,
    sessionId: null,
    parentSessionId: null,
    cwd: null,
    title: null,
    createdAt: null,
    turns: 0,
    editTurns: 0,
    retryTurns: 0,
    subagentCalls: 0,
    currentTurnHadEdit: false,
    lastPromptFingerprint: null,
    // `${turn}:${step}` -> { start, end, out, chunkStart }. Generation time is
    // counted per assistant step, not per streamed message, so a step that
    // emits several messages does not pay its lead-in twice.
    stepWindows: new Map(),
  };
}

function closeDshTurn(state) {
  if (state.currentTurnHadEdit) state.editTurns += 1;
  state.currentTurnHadEdit = false;
}

function consumeDshRecord(state, record, source = state?.source || DSH_SOURCE) {
  const type = record?.type;
  const data = record?.data || null;
  const stamp = dshIso(record?.time);
  if (stamp) updateBounds(state.bounds, stamp);

  if (type === "session") {
    if (typeof record.id === "string" && record.id) state.sessionId = record.id;
    if (typeof record.cwd === "string" && record.cwd) state.cwd = record.cwd;
    if (typeof record.parentSession === "string" && record.parentSession) state.parentSessionId = record.parentSession;
    state.createdAt = dshIso(record.createdAt) || state.createdAt;
  } else if (type === "session/title") {
    if (typeof data?.title === "string" && data.title.trim()) state.title = data.title;
  } else if (type === "request/context") {
    if (typeof data?.model === "string" && data.model) state.currentModel = normalizeSessionModel(data.model);
  } else if (type === "turn/start") {
    closeDshTurn(state);
    state.turns += 1;
  } else if (type === "user/message") {
    const prompt = dshTextOf(data);
    if (!prompt) return;
    const fingerprint = promptFingerprint(prompt);
    if (state.lastPromptFingerprint && fingerprint === state.lastPromptFingerprint) state.retryTurns += 1;
    state.lastPromptFingerprint = fingerprint;
  } else if (type === "step/start") {
    const win = state.stepWindows.get(`${data?.turn}:${data?.step}`);
    if (win) win.start = Number(record.time);
    else state.stepWindows.set(`${data?.turn}:${data?.step}`, { start: Number(record.time), end: null, out: 0, chunkStart: null });
  } else if (type === "assistant/attempt" || type === "assistant/chunk") {
    // Failed-retry exclusion (upstream #1080): v4 records the failed try as
    // an assistant/attempt; v1 has no attempt event — the failed try ends as
    // a top-level assistant/chunk whose chunk is a finish with an error or
    // aborted reason. A retry's span includes the failed work and backoff, so
    // it cannot be a clean speed sample even when the eventual message
    // reports usage. Tokens stay booked (assistant/message adds them); only
    // the TIMING sample is dropped at finalize.
    const win = state.stepWindows.get(`${data?.turn}:${data?.step}`);
    if (win) {
      const chunk = data?.chunk;
      const failedFinish = type === "assistant/chunk"
        && chunk?.type === "finish"
        && (chunk?.reason?.kind === "error" || chunk?.reason?.kind === "aborted");
      if (type === "assistant/attempt" || failedFinish) win.failed = true;
    }
  } else if (type === "assistant/message") {
    const usage = dshUsageTotals(data?.usage, source);
    if (!usage || usage.total_tokens <= 0) return;
    addTotals(state.tokens, usage);
    const key = state.currentModel || "unknown";
    const entry = state.modelUsageByModel.get(key) || { model: key, ...emptyTotals(), usage_events: 0 };
    addTotals(entry, usage);
    entry.usage_events += 1;
    state.modelUsageByModel.set(key, entry);
    if (Array.isArray(data?.stream) && usage.output_tokens > 0) {
      let firstChunkMs = null;
      let lastChunkMs = null;
      for (const frame of data.stream) {
        const t = Number(frame?.time ?? frame?.time0);
        if (!Number.isFinite(t)) continue;
        if (firstChunkMs === null || t < firstChunkMs) firstChunkMs = t;
        if (lastChunkMs === null || t > lastChunkMs) lastChunkMs = t;
      }
      if (firstChunkMs !== null && lastChunkMs !== null) {
        const stepKey = `${data?.turn}:${data?.step}`;
        const win = state.stepWindows.get(stepKey)
          || { start: null, end: null, out: 0, chunkStart: null };
        if (win.chunkStart === null || firstChunkMs < win.chunkStart) win.chunkStart = firstChunkMs;
        if (win.end === null || lastChunkMs > win.end) win.end = lastChunkMs;
        win.out += usage.output_tokens;
        state.stepWindows.set(stepKey, win);
      }
    }
  } else if (type === "tool/call") {
    const name = dshToolName(data);
    if (!name) return;
    if (DSH_EDIT_TOOLS.has(name)) state.currentTurnHadEdit = true;
    if (DSH_SUBAGENT_TOOLS.has(name)) {
      state.subagentCalls += 1;
      state.subagentTypes.set(name, (state.subagentTypes.get(name) || 0) + 1);
    }
  } else if (type === "subagent/descriptor") {
    state.subagentCalls += 1;
  }
}

// Feed only complete lines; a torn tail stays pending until the next append.
async function feedDshText(state, pendingText, text) {
  const input = `${pendingText || ""}${text || ""}`;
  let offset = 0;
  let batchBytes = 0;
  let batchLines = 0;
  for (let end; (end = input.indexOf("\n", offset)) >= 0;) {
    const trimmed = input.slice(offset, end).trim();
    batchBytes += end + 1 - offset;
    batchLines += 1;
    offset = end + 1;
    if (trimmed) {
      let record;
      try { record = JSON.parse(trimmed); } catch { /* skip malformed complete lines */ }
      if (record !== undefined) consumeDshRecord(state, record, state.source || DSH_SOURCE);
    }
    // Large transcripts used to monopolize the event loop until all lines
    // were parsed. Yield between bounded batches, including malformed lines.
    if (batchLines >= 128 || batchBytes >= 256 * 1024) {
      await new Promise((resolve) => setImmediate(resolve));
      batchBytes = 0;
      batchLines = 0;
    }
  }
  return input.slice(offset);
}

function finalizeDshState(state, filePath) {
  const source = state.source || DSH_SOURCE;
  if (!state.sessionId) state.sessionId = path.basename(path.dirname(filePath));
  if (state.tokens.total_tokens <= 0 && state.turns <= 0) return null;
  const startedAt = state.createdAt || state.bounds.started_at;
  const endedAt = state.bounds.ended_at || state.createdAt;
  // An open turn has not seen its turn/start close yet; count it once here
  // without mutating state, so an incremental batch cannot close it twice.
  const editTurns = state.editTurns + (state.currentTurnHadEdit ? 1 : 0);
  // A step's window runs from step/start (the request actually left the client)
  // to its last streamed chunk. Measuring from the first chunk instead charges
  // the step's output but not the queueing/reasoning time that produced it,
  // which inflated dsh's rate ~29% against the measured archive.
  let timedOut = 0;
  let timedSpan = 0;
  let timedSteps = 0;
  for (const win of state.stepWindows.values()) {
    // A failed-retry step (assistant/attempt / v1 failed-finish chunk) has its
    // tokens booked above, but its span includes failed work and backoff —
    // never a clean speed sample.
    if (win.failed) continue;
    if (!(win.out > 0) || win.end == null) continue;
    const start = Number.isFinite(win.start) ? win.start : win.chunkStart;
    if (!Number.isFinite(start) || win.end <= start) continue;
    const span = win.end - start;
    if (span < 50 || span > 5 * 60 * 1000) continue;
    timedOut += win.out;
    timedSpan += span;
    timedSteps += 1;
  }
  let dshPerf = null;
  if (timedOut > 0 && timedSpan > 0) {
    dshPerf = {
      estimated_output_tokens: timedOut,
      estimated_duration_ms: timedSpan,
      estimated_request_count: Math.max(1, timedSteps),
      estimated_tokens_per_second: timedOut * 1000 / timedSpan,
      first_response_total_ms: 0,
      first_response_sample_count: 0,
      first_response_ms: null,
    };
  }
  if (!dshPerf) {
    dshPerf = lookupTokenMonitorPerformance(source, state.sessionId);
  }
  const row = {
    version: SIDECAR_VERSION,
    session_hash: sessionHash(source, state.sessionId),
    session_id: state.sessionId,
    parent_session_id: state.parentSessionId,
    title: cleanSessionTitle(state.title),
    source,
    project_key: projectKey(state.cwd, null),
    project_ref: typeof state.cwd === "string" && state.cwd ? state.cwd : null,
    model: state.modelUsageByModel.size === 1
      ? [...state.modelUsageByModel.values()][0].model
      : (state.modelUsageByModel.size > 1 ? "mixed" : (state.currentModel || "unknown")),
    model_usage: [...state.modelUsageByModel.values()].map((usage) => ({
      ...usage,
      performance: dshPerf || normalizePerformance(),
    })),
    performance: dshPerf || normalizePerformance(),
    ...state.bounds,
    started_at: startedAt,
    ended_at: endedAt,
    turns: state.turns,
    edit_turns: editTurns,
    retry_turns: state.retryTurns,
    subagent_calls: state.subagentCalls,
    subagent_types: Object.fromEntries([...state.subagentTypes.entries()].sort()),
    tokens: state.tokens,
    provenance: { source: "local-session-log", confidence: "observed", retry_confidence: "observed", content_retained: false },
  };
  const statKey = [
    state.sessionId, state.parentSessionId || "", state.title || "", state.cwd || "",
    state.tokens.total_tokens, state.turns, editTurns, state.retryTurns,
    state.subagentCalls, row.model_usage.length, endedAt || "",
  ].join("|");
  return { row: finalizeRecord(row), statKey };
}

async function parseDshSessionText(text, filePath, source = DSH_SOURCE) {
  const state = createDshParseState(source);
  const pending = await feedDshText(state, "", text);
  const built = finalizeDshState(state, filePath);
  return { state, pending, built };
}

async function buildDshSessionRow(filePath, source = DSH_SOURCE) {
  const text = await readDshSessionText(filePath);
  if (!text) return null;
  const parsed = await parseDshSessionText(text, filePath, source);
  return parsed.built;
}

const dshIncrementalCache = new Map();
const dshSessionReads = new Map();
const dshIncrementalStats = { fullReads: 0, incrementalReads: 0 };

function resetDshIncrementalCacheForTests() {
  dshIncrementalCache.clear();
  dshIncrementalStats.fullReads = 0;
  dshIncrementalStats.incrementalReads = 0;
}

function getDshIncrementalStatsForTests() {
  return { ...dshIncrementalStats };
}

function dshFileIdentity(filePath) {
  try {
    const stat = fs.statSync(filePath);
    return `${stat.dev}:${stat.ino}:${Math.floor(Number(stat.birthtimeMs) || 0)}`;
  } catch {
    return null;
  }
}

function dshContentDigest(buffer) {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

async function fullDshSession(filePath, source = DSH_SOURCE) {
  const initialStatKey = sessionFileStatKey(filePath);
  const text = await readDshSessionText(filePath);
  if (!text) return null;
  const parsed = await parseDshSessionText(text, filePath, source);
  dshIncrementalStats.fullReads += 1;
  // Parsing yields to the event loop; an append/replacement during that time
  // must not advance the byte cursor past content this snapshot never read.
  if (initialStatKey !== sessionFileStatKey(filePath)) {
    dshIncrementalCache.delete(path.resolve(filePath));
    return parsed.built ? { ...parsed.built, stale: true } : null;
  }
  const raw = fs.readFileSync(filePath);
  const stat = fs.statSync(filePath);
  if (raw.length !== stat.size) {
    dshIncrementalCache.delete(path.resolve(filePath));
    return parsed.built ? { ...parsed.built, stale: true } : null;
  }
  let frames = 0;
  if (filePath.endsWith(".zstd")) {
    try {
      frames = inspectDshZstdFrames(raw).frames;
    } catch {
      frames = 0;
    }
  }
  dshIncrementalCache.set(path.resolve(filePath), {
    identity: dshFileIdentity(filePath),
    bytesConsumed: raw.length,
    consumedDigest: dshContentDigest(raw),
    frames,
    state: parsed.state,
    pending: parsed.pending,
    line: parsed.built ? serializeSessionRecord(parsed.built.row) : null,
    statKey: parsed.built?.statKey || null,
  });
  return parsed.built;
}

function readDshSessionIncremental(filePath, source = DSH_SOURCE) {
  const key = path.resolve(filePath);
  // Parsing now yields. Serialize each file so concurrent callers cannot
  // apply the same append twice to its mutable incremental parse state.
  const previous = dshSessionReads.get(key);
  const run = () => readDshSessionIncrementalInternal(filePath, source);
  const current = previous ? previous.then(run, run) : run();
  dshSessionReads.set(key, current);
  const clear = () => { if (dshSessionReads.get(key) === current) dshSessionReads.delete(key); };
  current.then(clear, clear);
  return current;
}

async function readDshSessionIncrementalInternal(filePath, source = DSH_SOURCE) {
  const key = path.resolve(filePath);
  const cached = dshIncrementalCache.get(key);
  const identity = dshFileIdentity(filePath);
  if (!cached || cached.identity !== identity) return fullDshSession(filePath, source);
  let data;
  try {
    data = fs.readFileSync(filePath);
  } catch {
    dshIncrementalCache.delete(key);
    return null;
  }
  // Size alone cannot distinguish an in-place rewrite (JSONL equal-length
  // rewrite, ZSTD same-frame-count rewrite) from an unchanged or appended log.
  // Verify the previously consumed byte range before trusting the parse state.
  if (
    data.length < cached.bytesConsumed ||
    typeof cached.consumedDigest !== "string" ||
    dshContentDigest(data.subarray(0, cached.bytesConsumed)) !== cached.consumedDigest
  ) {
    return fullDshSession(filePath, source);
  }

  let newText = "";
  let bytesConsumed = cached.bytesConsumed;
  let frames = cached.frames;
  if (filePath.endsWith(".zstd")) {
    let info;
    try {
      info = inspectDshZstdFrames(data);
    } catch {
      // A torn append frame is not safe to parse yet; keep the last complete
      // row and retry on the next refresh instead of dropping the session.
      return cached.line
        ? { row: JSON.parse(cached.line), statKey: cached.statKey, stale: true }
        : null;
    }
    if (info.frames < cached.frames) return fullDshSession(filePath, source);
    if (info.frames === cached.frames) {
      const hasUnconsumedTrailingBytes = data.length !== cached.bytesConsumed;
      return cached.line
        ? {
            row: JSON.parse(cached.line),
            statKey: cached.statKey,
            ...(hasUnconsumedTrailingBytes ? { stale: true } : {}),
          }
        : null;
    }
    const nextFrameStart = info.frameRanges[cached.frames].start;
    if (nextFrameStart !== cached.bytesConsumed) return fullDshSession(filePath, source);
    const decoded = await decodeDshZstd(data.subarray(nextFrameStart));
    newText = decoded.toString("utf8");
    frames = info.frames;
    bytesConsumed = data.length;
  } else {
    if (data.length === cached.bytesConsumed) {
      return cached.line ? { row: JSON.parse(cached.line), statKey: cached.statKey } : null;
    }
    newText = data.subarray(cached.bytesConsumed).toString("utf8");
    bytesConsumed = data.length;
  }

  const pending = await feedDshText(cached.state, cached.pending, newText);
  const built = finalizeDshState(cached.state, filePath);
  cached.bytesConsumed = bytesConsumed;
  cached.consumedDigest = dshContentDigest(data.subarray(0, bytesConsumed));
  cached.frames = frames;
  cached.pending = pending;
  cached.line = built ? serializeSessionRecord(built.row) : null;
  cached.statKey = built?.statKey || null;
  dshIncrementalStats.incrementalReads += 1;
  return built;
}

// An absent or unreadable Harness home yields no rows: a machine without dsh
// must not lose the other providers' sessions over one missing directory.
// Parsed transcripts are cached per file stat; when a file grows, only the new
// bytes/frames are fed into the existing parse state. The row cache still
// serves completely unchanged files without touching the file contents.
async function readDshSessions({ home, env = process.env, verifyRead = false, source = DSH_SOURCE } = {}) {
  const dshEnv = { ...env };
  if (home && path.resolve(String(home)) !== path.resolve(os.homedir())) {
    if (source === QUWORK_SOURCE) {
      delete dshEnv.TOKENTRACKER_QUWORK_HOME;
      dshEnv.QUWORK_DSH_HOME = path.join(String(home), ".qurwork-desktop-dsh", ".dsh");
    } else {
      dshEnv.DSH_HOME = path.join(String(home), ".dsh");
    }
  }
  let files = [];
  try {
    files = source === QUWORK_SOURCE
      ? await resolveQuWorkSessionFiles(dshEnv, {})
      : await resolveDshSessionFiles(dshEnv, {});
  } catch {
    return [];
  }
  const out = [];
  for (const filePath of files) {
    try {
      if (verifyRead && !await fileStillReadable(filePath)) continue;
      const built = await readDshSessionIncremental(filePath, source);
      if (built) out.push({ row: built.row, statKey: built.statKey });
    } catch (error) {
      if (!process.env.NODE_TEST_CONTEXT) {
        console.warn(`[session-analytics] skipped ${source} session file: ${error?.message || error}`);
      }
    }
  }
  return out;
}


// ZCode keeps its conversations in one SQLite file (`~/.zcode/cli/db/db.sqlite`,
// or under $ZCODE_HOME) with the same message/part/session layout as OpenCode,
// but it persists *inclusive* counters: cache read/write are already inside
// input and reasoning is already inside output. The collector splits them before
// it books an hour (normalizeZcodeInclusiveTokens in rollout.js) and only counts
// completed requests, so the session rows are built from that same normalized
// view - reading the raw columns here would make the model column disagree with
// the row total, which is exactly the card/model mismatch this page has to avoid.
const ZCODE_SUBAGENT_TOOLS = new Set(["task", "agent"]);




function createCodexDeliverySignalCollector() {
  const bounds = emptyBounds();
  let turns = 0;
  let editTurns = 0;
  let retryTurns = 0;
  let currentTurnOpen = false;
  let currentTurnKey = null;
  let currentHadEdit = false;
  let hasTurnContext = false;
  let lastPromptFingerprint = null;
  let subagentCalls = 0;
  const subagentTypes = new Map();
  // The model the open turn belongs to, as decided by codex-model-attribution.
  // The parser hands it in rather than this collector re-reading
  // turn_context.payload.model, so there stays exactly one authority on which
  // model owns a turn - the same one that bills the turn's tokens.
  let currentTurnModel = null;
  const editTurnsByModel = new Map();

  function closeTurn() {
    if (currentTurnOpen && currentHadEdit) {
      editTurns += 1;
      const key = currentTurnModel || "unknown";
      editTurnsByModel.set(key, (editTurnsByModel.get(key) || 0) + 1);
    }
    currentHadEdit = false;
  }

  function beginTurn(key, model) {
    if (currentTurnOpen && key && currentTurnKey === key) return;
    if (currentTurnOpen) closeTurn();
    currentTurnOpen = true;
    currentTurnKey = key || null;
    currentTurnModel = model || null;
    turns += 1;
  }

  function consume(obj, model = null) {
    updateBounds(bounds, obj?.timestamp);
    if (obj?.type === "turn_context") {
      hasTurnContext = true;
      beginTurn(String(obj.payload?.turn_id || obj.timestamp || turns + 1), model);
      return;
    }
    // Between two turn_context rows the attributed model only moves when a
    // model/rerouted event fires mid-turn. recordModelUsage() bills the rest of
    // the turn's tokens to the new model, so the turn's edits have to move with
    // them - otherwise one turn's tokens and its edit count land on two
    // different rows and by_model.tokens_per_edit divides across models.
    if (currentTurnOpen && model && model !== currentTurnModel) currentTurnModel = model;
    const prompt = extractCodexPrompt(obj);
    if (prompt) {
      const fingerprint = promptFingerprint(prompt);
      if (lastPromptFingerprint && fingerprint === lastPromptFingerprint) retryTurns += 1;
      lastPromptFingerprint = fingerprint;
      if (!hasTurnContext) beginTurn(String(obj.timestamp || turns + 1), model);
      return;
    }
    if (obj?.type !== "response_item") return;
    const toolNames = extractCodexSignalTools(obj.payload);
    if (!toolNames.length) return;
    if (!currentTurnOpen) beginTurn(String(obj.timestamp || turns + 1), model);
    if (toolNames.some((name) => EDIT_TOOLS.has(name))) currentHadEdit = true;
    for (const name of toolNames) {
      if (!CODEX_SUBAGENT_TOOLS.has(name)) continue;
      subagentCalls += 1;
      const displayName = name === "multi_agent_v1__spawn_agent" ? "spawn_agent" : name;
      subagentTypes.set(displayName, (subagentTypes.get(displayName) || 0) + 1);
    }
  }

  function finish() {
    closeTurn();
    return {
      bounds,
      turns,
      editTurns,
      editTurnsByModel: Object.fromEntries(editTurnsByModel),
      retryTurns,
      subagentCalls,
      subagentTypes: Object.fromEntries([...subagentTypes.entries()].sort()),
    };
  }

  return { consume, finish };
}

async function scanCodexSession(filePath) {
  const filePaths = readableSessionPaths(filePath);
  const primaryFilePath = filePaths[0] || String(filePath || "");
  const signalCollector = createCodexDeliverySignalCollector();
  const performanceCollector = createCodexPerformanceCollector();
  const usageBuckets = new Map();
  const parsed = await parseCodexRolloutFile(filePaths, {
    seenTokenEvents: new Set(),
    collectBreakdowns: false,
    collectModelUsage: true,
    onObject(obj, model) {
      signalCollector.consume(obj, model);
      performanceCollector.consume(obj, model);
    },
    onUsage(event) {
      if (event.origin !== "compaction") performanceCollector.consumeUsage(event);
      if (!event.delta || event.delta.total_tokens <= 0) return;
      const ms = Date.parse(event.timestamp);
      if (!Number.isFinite(ms)) return;
      // Minute buckets preserve every current IANA local-midnight boundary
      // and every integer tz_offset_minutes accepted by the local API.
      const timestamp = new Date(Math.floor(ms / 60_000) * 60_000).toISOString();
      const key = `${timestamp}\u0000${event.model}`;
      const bucket = usageBuckets.get(key) || { timestamp, model: event.model || "unknown", ...emptyTotals() };
      addTotals(bucket, event.delta);
      mergeUsageMetadata(bucket, event.delta);
      usageBuckets.set(key, bucket);
    },
  });
  const signals = signalCollector.finish();
  const performance = performanceCollector.finish();
  // The collector keyed edit turns by the model the parser handed it, so the
  // keys are the same raw model ids parsed.modelUsage rows carry. A model whose
  // edit turns produced no billable delta has no row to land on;
  // modelUsageForAggregation() folds that residual into the busiest model so
  // the by_model column still sums to edit_turns.
  const editTurnsByModel = signals.editTurnsByModel || {};
  const modelUsage = (parsed.modelUsage || []).map((row) => ({
    ...row,
    edit_turns: finite(editTurnsByModel[row.model]),
    performance: performance.byModel.get(row.model) || normalizePerformance(),
  }));
  const parsedModel = normalizeSessionModel(parsed.model);
  const provider = normalizeSessionModel(parsed.provider);
  // Older Codex rollouts can omit turn_context.model. The shared parser then
  // falls back to model_provider (for example "openai"), which is provenance
  // rather than a model and must not become a model-table row.
  const observedModels = (parsed.modelUsage || [])
    .map((row) => normalizeSessionModel(row.model))
    .filter(Boolean);
  const model = observedModels.length > 1
    ? "mixed"
    : observedModels[0] || (
      parsedModel && parsedModel.toLowerCase() !== provider?.toLowerCase()
        ? parsedModel
        : "unknown"
    );
  // Codex's own thread title from session_index.jsonl (Codex-authored
  // metadata, keyed by session id). Null when Codex never named the thread —
  // the UI then falls back to the project name.
  const title = parsed.sessionId
    ? filePaths.map(loadCodexTitleIndex).map((index) => index.get(parsed.sessionId)).find(Boolean) || null
    : null;
  return finalizeRecord({
    version: SIDECAR_VERSION,
    session_hash: sessionHash("codex", parsed.sessionId || primaryFilePath),
    session_id: parsed.sessionId || null,
    // Local-only lineage. Codex v2 normally writes forked_from_id; keep
    // parent_thread_id as a compatibility fallback, but reject disagreement.
    parent_session_id: parsed.forkedFromId || parsed.parentThreadId || null,
    parent_link_conflict: Boolean(
      parsed.forkedFromId
      && parsed.parentThreadId
      && parsed.forkedFromId !== parsed.parentThreadId
    ),
    forked_from_id: parsed.forkedFromId || null,
    thread_source: typeof parsed.threadSource === "string" ? parsed.threadSource : null,
    agent_nickname: typeof parsed.agentNickname === "string" ? parsed.agentNickname : null,
    agent_role: typeof parsed.agentRole === "string" ? parsed.agentRole : null,
    // Local-only: stripped in summarizeSessions before any cloud/CSV export.
    title,
    source: "codex",
    ...sessionStorageUsage(filePaths),
    project_key: projectKey(parsed.cwd, primaryFilePath),
    project_ref: parsed.cwd || null,
    model,
    model_usage: modelUsage,
    usage_buckets: [...usageBuckets.values()],
    performance: performance.performance,
    ...signals.bounds,
    turns: signals.turns || finite(parsed.turnCount),
    edit_turns: signals.editTurns,
    retry_turns: signals.retryTurns,
    subagent_calls: signals.subagentCalls,
    subagent_types: signals.subagentTypes,
    tokens: parsed.totals || emptyTotals(),
    provenance: { source: "local-session-log", confidence: "observed", retry_confidence: "inferred", content_retained: false },
  });
}

// Grok Build sessions live at:
//   ~/.grok/sessions/<url-encoded-cwd>/<session-uuid>/updates.jsonl
// with sibling summary.json (id/cwd/title) and signals.json (aggregate
// counters). Billable tokens come only from turn_completed.usage — the same
// authority as the Grok usage parser — not from context-window totalTokens.
function resolveGrokHome(home = os.homedir(), env = process.env) {
  if (typeof env.TOKENTRACKER_GROK_HOME === "string" && env.TOKENTRACKER_GROK_HOME.trim()) {
    return path.resolve(env.TOKENTRACKER_GROK_HOME.trim());
  }
  if (typeof env.GROK_HOME === "string" && env.GROK_HOME.trim()) {
    return path.resolve(env.GROK_HOME.trim());
  }
  return path.join(home, ".grok");
}

function grokSummaryPathFor(updatesPath) {
  return path.join(path.dirname(updatesPath), "summary.json");
}

function grokSignalsPathFor(updatesPath) {
  return path.join(path.dirname(updatesPath), "signals.json");
}

function readJsonFileSync(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function grokTimestampIso(obj) {
  const metaMs = Number(obj?.params?._meta?.agentTimestampMs);
  if (Number.isFinite(metaMs) && metaMs > 0) return new Date(metaMs).toISOString();
  const top = Number(obj?.timestamp);
  if (!Number.isFinite(top) || top <= 0) return null;
  // Grok writes unix seconds on the envelope; ms values are already > 1e12.
  const ms = top > 1e12 ? top : top * 1000;
  return new Date(ms).toISOString();
}

function pickGrokModel(usage, fallback) {
  const modelUsage = usage?.modelUsage;
  if (modelUsage && typeof modelUsage === "object") {
    let bestName = null;
    let bestTokens = -1;
    for (const [name, entry] of Object.entries(modelUsage)) {
      const normalized = normalizeSessionModel(name);
      if (!normalized) continue;
      const tokens = finite(entry?.totalTokens ?? entry?.total_tokens)
        + finite(entry?.inputTokens ?? entry?.input_tokens)
        + finite(entry?.outputTokens ?? entry?.output_tokens);
      if (tokens >= bestTokens) {
        bestTokens = tokens;
        bestName = normalized;
      }
    }
    if (bestName) return bestName;
  }
  return normalizeSessionModel(fallback) || "unknown";
}

function extractGrokUserPrompt(update) {
  if (!update || update.sessionUpdate !== "user_message_chunk") return null;
  const content = update.content;
  if (typeof content === "string") {
    const text = content.trim();
    return text || null;
  }
  if (content && typeof content === "object") {
    if (typeof content.text === "string") {
      const text = content.text.trim();
      return text || null;
    }
  }
  return null;
}

function extractGrokToolName(update) {
  if (!update || update.sessionUpdate !== "tool_call") return "";
  const metaName = update._meta?.["x.ai/tool"]?.name;
  return canonicalToolName(metaName || update.title || "");
}

async function listGrokSessionFiles(sessionsRoot) {
  if (!fs.existsSync(sessionsRoot)) return [];
  const found = [];
  async function walk(dir, depth) {
    if (depth > 6) return;
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.name.startsWith(".")) continue;
      const full = path.join(dir, entry.name);
      const updatesPath = path.join(full, "updates.jsonl");
      try {
        const stat = await fsp.stat(updatesPath);
        if (stat.isFile() && stat.size > 0) {
          found.push(updatesPath);
          continue;
        }
      } catch { /* not a session leaf */ }
      await walk(full, depth + 1);
    }
  }
  await walk(sessionsRoot, 0);
  // Deterministic order so filesSignature is stable across readdir() shuffles.
  found.sort((a, b) => a.localeCompare(b));
  return found;
}

async function scanGrokSession(filePath) {
  const summary = readJsonFileSync(grokSummaryPathFor(filePath)) || {};
  const signals = readJsonFileSync(grokSignalsPathFor(filePath)) || {};
  const tokens = emptyTotals();
  const bounds = emptyBounds();
  const dirName = path.basename(path.dirname(filePath));
  let observedSessionId = typeof summary?.info?.id === "string" && summary.info.id
    ? summary.info.id
    : (/^[0-9a-f]{8}-[0-9a-f-]{27,}$/i.test(dirName) ? dirName : null);
  let cwd = typeof summary?.info?.cwd === "string" && summary.info.cwd
    ? summary.info.cwd
    : null;
  // Prefer agent-authored generated_title over free-form session_summary when
  // both exist; both are Grok metadata, never the raw user prompt body.
  const title = cleanSessionTitle(summary.generated_title)
    || cleanSessionTitle(summary.session_summary)
    || null;
  let model = pickGrokModel(null, signals.primaryModelId || summary.current_model_id);
  let turns = 0;
  let editTurns = 0;
  let retryTurns = 0;
  let currentHadEdit = false;
  let subagentCalls = 0;
  const subagentTypes = new Map();
  let usageEvents = 0;
  let providerCostEvents = 0;
  let providerCostUsd = 0;
  let modelCalls = 0;
  let apiDurationMs = 0;
  let usageIsIncomplete = false;
  let costIsPartial = false;
  let lastPromptFingerprint = null;
  // Grok streams user_message_chunk pieces for one prompt. Accumulate until
  // turn_completed, then fingerprint the full prompt for retry detection.
  let openUserTurn = false;
  let userChunkBuffer = "";

  function closeTurn() {
    if (currentHadEdit) editTurns += 1;
    currentHadEdit = false;
    if (userChunkBuffer) {
      const fingerprint = promptFingerprint(userChunkBuffer);
      if (lastPromptFingerprint && fingerprint === lastPromptFingerprint) retryTurns += 1;
      lastPromptFingerprint = fingerprint;
    }
    openUserTurn = false;
    userChunkBuffer = "";
  }

  const input = fs.createReadStream(filePath, { encoding: "utf8" });
  const lines = readline.createInterface({ input, crlfDelay: Infinity });
  for await (const line of lines) {
    let obj;
    try { obj = JSON.parse(line); } catch { continue; }
    updateBounds(bounds, grokTimestampIso(obj));
    const params = obj.params && typeof obj.params === "object" ? obj.params : {};
    if (typeof params.sessionId === "string" && params.sessionId) {
      observedSessionId = params.sessionId;
    }
    const update = params.update && typeof params.update === "object" ? params.update : null;
    if (!update) continue;
    const sessionUpdate = update.sessionUpdate;

    if (sessionUpdate === "user_message_chunk") {
      const piece = extractGrokUserPrompt(update);
      if (!piece) continue;
      // First non-empty chunk after a closed turn opens a new user turn;
      // later chunks only extend the fingerprint buffer.
      if (!openUserTurn) {
        turns += 1;
        openUserTurn = true;
        userChunkBuffer = piece;
      } else {
        userChunkBuffer += piece;
      }
      continue;
    }

    if (sessionUpdate === "tool_call") {
      // Tools belong to the current user turn. After turn_completed closes a
      // turn, a tool-only follow-up must open a new anonymous turn — otherwise
      // edit_turns can exceed turns.
      if (!openUserTurn) {
        turns += 1;
        openUserTurn = true;
      }
      const name = extractGrokToolName(update);
      if (EDIT_TOOLS.has(name)) currentHadEdit = true;
      if (GROK_SUBAGENT_TOOLS.has(name)) {
        subagentCalls += 1;
        const display = name === "spawn_agent" ? "spawn_subagent" : name;
        subagentTypes.set(display, (subagentTypes.get(display) || 0) + 1);
      }
      continue;
    }

    if (sessionUpdate === "turn_completed") {
      closeTurn();
      const usage = update.usage;
      const normalizedUsage = normalizeGrokUsage(usage);
      if (normalizedUsage) {
        usageEvents += 1;
        addTotals(tokens, normalizedUsage);
        modelCalls += finite(normalizedUsage.model_calls);
        apiDurationMs += finite(normalizedUsage.api_duration_ms);
        usageIsIncomplete ||= normalizedUsage.usage_is_incomplete;
        costIsPartial ||= normalizedUsage.cost_is_partial;
        if (normalizedUsage.total_cost_usd != null) {
          providerCostEvents += 1;
          providerCostUsd = Math.round(
            (providerCostUsd + normalizedUsage.total_cost_usd) * USD_TICKS_PER_USD,
          ) / USD_TICKS_PER_USD;
        }
      }
      const candidate = pickGrokModel(usage, model);
      if (candidate && candidate !== "unknown") model = candidate;
      continue;
    }
  }
  closeTurn();

  // Prefer observed turn_completed totals. Never invent billable totals from
  // signals.contextTokensUsed (context-window occupancy is not API usage);
  // leave zeros so listSessionsForBrowser filters empty sessions out.
  if (turns === 0 && finite(signals.turnCount) > 0) {
    turns = finite(signals.turnCount);
  }
  if (!Number.isFinite(Date.parse(bounds.started_at || "")) && summary.created_at) {
    updateBounds(bounds, summary.created_at);
  }
  if (!Number.isFinite(Date.parse(bounds.ended_at || "")) && (summary.last_active_at || summary.updated_at)) {
    updateBounds(bounds, summary.last_active_at || summary.updated_at);
  }
  if ((!model || model === "unknown") && signals.primaryModelId) {
    model = normalizeSessionModel(signals.primaryModelId) || model;
  }

  const hasCompleteProviderCost = usageEvents > 0
    && providerCostEvents === usageEvents
    && !usageIsIncomplete
    && !costIsPartial;

  return finalizeRecord({
    version: SIDECAR_VERSION,
    session_hash: sessionHash("grok", observedSessionId || filePath),
    session_id: observedSessionId || null,
    // Local-only: stripped in summarizeSessions before any cloud/CSV export.
    title,
    source: "grok",
    ...sessionStorageUsage([filePath, grokSummaryPathFor(filePath), grokSignalsPathFor(filePath)]),
    project_key: projectKey(cwd, filePath),
    project_ref: cwd || null,
    model: model || "unknown",
    ...bounds,
    turns,
    edit_turns: editTurns,
    retry_turns: retryTurns,
    subagent_calls: subagentCalls,
    subagent_types: Object.fromEntries([...subagentTypes.entries()].sort()),
    tokens,
    usage_events: usageEvents,
    usage_precision: usageIsIncomplete ? "reported_incomplete" : (usageEvents > 0 ? "reported" : "unavailable"),
    usage_is_incomplete: usageIsIncomplete,
    cost_is_partial: costIsPartial,
    cost_source: hasCompleteProviderCost ? "provider_reported" : "model_pricing",
    provider_cost_usd: hasCompleteProviderCost ? providerCostUsd : null,
    model_calls: modelCalls,
    api_duration_ms: apiDurationMs,
    context_tokens_used: finite(signals.contextTokensUsed),
    context_window_tokens: finite(signals.contextWindowTokens),
    context_usage_percent: finite(signals.contextWindowUsage),
    tool_calls: finite(signals.toolCallCount),
    tool_failures: finite(signals.toolFailureCount),
    error_count: finite(signals.errorCount),
    compaction_count: finite(signals.compactionCount),
    provenance: {
      source: "local-session-log",
      confidence: usageIsIncomplete ? "partial" : "observed",
      retry_confidence: "inferred",
      content_retained: false,
      usage: usageEvents > 0 ? "turn_completed.usage" : "unavailable",
      cost: hasCompleteProviderCost ? "provider_reported" : "model_pricing",
    },
  });
}

// Project and title metadata stay local. SQL projects only numeric usage and
// identity fields; user/assistant bodies and tool arguments never enter JS.
const OPENCODE_INPUT_CACHE_VERSION = 2;
const OPENCODE_SQLITE_OPTIONS = {
  label: "OpenCode",
  timeout: 30_000,
  maxBuffer: 50 * 1024 * 1024,
  readOnly: true,
  throwOnReadFailure: true,
};
const opencodeInputCache = new Map();
const opencodeInputStats = { fullReads: 0, incrementalReads: 0 };

function opencodeQuery(dbPath) {
  return (sql) => readSqliteJsonRowsAsync(dbPath, sql, OPENCODE_SQLITE_OPTIONS);
}

function opencodeDbIdentity(dbPath) {
  try {
    const stat = fs.statSync(dbPath);
    return `${stat.dev}:${stat.ino}:${Math.floor(Number(stat.birthtimeMs) || 0)}`;
  } catch {
    return null;
  }
}

function opencodeMessageRole(table) {
  return table === "session_message" ? "type" : "json_extract(data, '$.role')";
}

function opencodeMessageSelect(table) {
  const role = opencodeMessageRole(table);
  return `SELECT rowid AS _rowid, id, session_id, time_created, time_updated, ${role} AS role,
      CASE WHEN ${role} = 'assistant' THEN json_object(
        'tokens', json_extract(data, '$.tokens'),
        'modelID', json_extract(data, '$.modelID'),
        'providerID', json_extract(data, '$.providerID'),
        'model', json_extract(data, '$.model'),
        'time', json_extract(data, '$.time'),
        'path', json_object('cwd', json_extract(data, '$.path.cwd'))
      ) END AS metadata
      FROM ${table}`;
}

function opencodeMessageWhere(table, extra = "") {
  const role = opencodeMessageRole(table);
  return `WHERE ${role} IN ('user', 'assistant')${extra ? ` AND (${extra})` : ""}`;
}

function opencodePartSelect(table, { hasTimeUpdated = false, hasId = true } = {}) {
  // Legacy opencode `part` exposes a stable string `id` primary key. The newer
  // schema's `session_part` drops `id` (composite message_id + ordinal + type),
  // so select id only when the table actually has it; otherwise fall back to
  // rowid, which every SQLite table carries and is unique per row.
  const timeUpdated = hasTimeUpdated ? ", time_updated" : "";
  const partId = hasId ? "id" : "rowid AS id";
  return `SELECT rowid AS _rowid, ${partId}, session_id, message_id${timeUpdated},
      json_extract(data, '$.tool') AS tool
      FROM ${table}`;
}

async function readOpencodeSessionRows(query, tables) {
  const sessionRows = [];
  for (const table of ["session_v2", "session"]) {
    if (!tables.has(table)) continue;
    const columns = new Set((await query(`SELECT name FROM pragma_table_info('${table}')`)).map((row) => row.name));
    if (!columns.has("id")) continue;
    const selected = ["id", "parent_id", "directory", "title", "time_created", "time_updated"].filter((column) => columns.has(column));
    sessionRows.push(...await query(`SELECT ${selected.join(", ")} FROM ${table} ORDER BY id ASC`));
  }
  return sessionRows;
}

async function readOpencodeTableStats(query, table, { hasTimeUpdated = true } = {}) {
  if (!table) return { count: 0, maxRowId: 0, maxUpdatedAt: 0 };
  const updated = hasTimeUpdated ? ", MAX(time_updated) AS max_updated" : ", 0 AS max_updated";
  const rows = await query(`SELECT COUNT(*) AS count, MAX(rowid) AS max_row_id${updated} FROM ${table}`);
  const row = rows[0] || {};
  return {
    count: Math.max(0, Math.floor(Number(row.count) || 0)),
    maxRowId: Math.max(0, Math.floor(Number(row.max_row_id) || 0)),
    maxUpdatedAt: Math.max(0, Math.floor(Number(row.max_updated) || 0)),
  };
}

async function readOpencodeSessionInputsFull(dbPath) {
  const query = opencodeQuery(dbPath);
  const tables = new Set((await query("SELECT name FROM sqlite_master WHERE name IN ('session','session_v2','message','session_message','part','session_part')")).map((row) => row.name));
  const sessionRows = await readOpencodeSessionRows(query, tables);
  const messages = [];
  for (const table of ["message", "session_message"]) {
    if (!tables.has(table)) continue;
    messages.push(...await query(`${opencodeMessageSelect(table)} ${opencodeMessageWhere(table)} ORDER BY time_created ASC, id ASC`));
  }
  // Tool parts are the only place OpenCode records which tool ran, so the
  // panel's edit-turn and sub-agent columns are built from them. Both layouts
  // are probed: newer databases keep parts under session_part.
  const toolRows = [];
  const partColumnsByTable = new Map();
  for (const table of ["part", "session_part"]) {
    if (!tables.has(table)) continue;
    const partColumns = new Set((await query(`SELECT name FROM pragma_table_info('${table}')`)).map((row) => row.name));
    if (!partColumns.has("data") || !partColumns.has("session_id")) continue;
    partColumnsByTable.set(table, partColumns);
    const partHasId = partColumns.has("id");
    const partSortId = partHasId ? "id" : "rowid";
    toolRows.push(...await query(`${opencodePartSelect(table, {
      hasTimeUpdated: partColumns.has("time_updated"),
      hasId: partHasId,
    })}
      ${partColumns.has("time_created") ? `ORDER BY time_created ASC, ${partSortId} ASC` : `ORDER BY ${partSortId} ASC`}`));
  }
  // Incremental resume is safe for the single v1 `message` table. The v2 /
  // transitional layouts (session_message present) are cached the same way, but
  // with a per-table watermark so both the legacy `message`/`part` and the newer
  // `session_message`/`session_part` tables are read incrementally. A dropped
  // head row or a net row-count loss still forces a full rebuild (see
  // readOpencodeSessionInputs).
  const v2HasRows = tables.has("session_message")
    ? Number((await query("SELECT COUNT(*) AS count FROM session_message"))[0]?.count || 0) > 0
    : false;
  const layout = tables.has("message") && !v2HasRows ? "v1" : "full";
  const partColumns = partColumnsByTable.get("part") || new Set();
  const tableStats = {};
  for (const table of ["message", "session_message"]) {
    if (tables.has(table)) tableStats[`msg:${table}`] = await readOpencodeTableStats(query, table);
  }
  for (const table of ["part", "session_part"]) {
    if (!partColumnsByTable.has(table)) continue;
    const cols = partColumnsByTable.get(table);
    tableStats[`part:${table}`] = {
      ...(await readOpencodeTableStats(query, table, { hasTimeUpdated: cols.has("time_updated") })),
      hasTimeUpdated: cols.has("time_updated"),
      hasId: cols.has("id"),
    };
  }
  return {
    sessionRows,
    messages,
    toolRows,
    layout,
    tables: [...tables],
    partTable: partColumnsByTable.has("part") ? "part" : null,
    partHasTimeUpdated: partColumns.has("time_updated"),
    tableStats,
  };
}

function cacheOpencodeInputs(dbPath, data) {
  if (!data || !data.tableStats) return;
  const identity = opencodeDbIdentity(dbPath);
  if (!identity) return;
  opencodeInputCache.set(path.resolve(dbPath), {
    version: OPENCODE_INPUT_CACHE_VERSION,
    identity,
    layout: data.layout,
    tables: data.tables,
    partTable: data.partTable,
    partHasTimeUpdated: data.partHasTimeUpdated,
    sessionRows: data.sessionRows,
    sessionIds: data.sessionRows.map((row) => row.id),
    messages: data.messages,
    toolRows: data.toolRows,
    tableStats: data.tableStats,
  });
}

async function readOpencodeSessionInputs(dbPath, { allowCache = true, forceFull = false } = {}) {
  const full = async () => {
    opencodeInputStats.fullReads += 1;
    const data = await readOpencodeSessionInputsFull(dbPath);
    if (allowCache) cacheOpencodeInputs(dbPath, data);
    return data;
  };
  if (!allowCache || forceFull) {
    const data = await full();
    return { sessionRows: data.sessionRows, messages: data.messages, toolRows: data.toolRows };
  }
  const key = path.resolve(dbPath);
  const cached = opencodeInputCache.get(key);
  const identity = opencodeDbIdentity(dbPath);
  if (!cached || cached.version !== OPENCODE_INPUT_CACHE_VERSION || cached.identity !== identity) {
    const data = await full();
    return { sessionRows: data.sessionRows, messages: data.messages, toolRows: data.toolRows };
  }
  const query = opencodeQuery(dbPath);
  const freshTables = new Set((await query("SELECT name FROM sqlite_master WHERE name IN ('session','session_v2','message','session_message','part','session_part')")).map((row) => row.name));
  if (freshTables.size !== cached.tables.length || cached.tables.some((t) => !freshTables.has(t))) {
    const data = await full();
    return { sessionRows: data.sessionRows, messages: data.messages, toolRows: data.toolRows };
  }
  const sessionRows = await readOpencodeSessionRows(query, freshTables);
  const sessionIds = new Set(sessionRows.map((row) => row.id));
  if (sessionRows.length < cached.sessionIds.length || cached.sessionIds.some((id) => !sessionIds.has(id))) {
    const data = await full();
    return { sessionRows: data.sessionRows, messages: data.messages, toolRows: data.toolRows };
  }
  if (!cached.tableStats) {
    // Legacy cache shape (pre v2 watermark layout): rebuild once.
    const data = await full();
    return { sessionRows: data.sessionRows, messages: data.messages, toolRows: data.toolRows };
  }
  // Re-read every present table's watermark. If a table shrank or lost its head
  // row (edits/deletes), only a full rebuild is correct — resuming from a stale
  // watermark could resurrect rows that were already removed upstream.
  const nextTableStats = {};
  for (const [tk, prev] of Object.entries(cached.tableStats)) {
    const table = tk.slice(tk.indexOf(":") + 1);
    if (tk.startsWith("part:")) {
      nextTableStats[tk] = {
        ...(await readOpencodeTableStats(query, table, { hasTimeUpdated: prev.hasTimeUpdated })),
        hasTimeUpdated: prev.hasTimeUpdated,
        hasId: prev.hasId,
      };
    } else {
      nextTableStats[tk] = await readOpencodeTableStats(query, table);
    }
    if (nextTableStats[tk].count < prev.count || nextTableStats[tk].maxRowId < prev.maxRowId) {
      const data = await full();
      return { sessionRows: data.sessionRows, messages: data.messages, toolRows: data.toolRows };
    }
  }
  // Pull only rows added since each table's watermark (new tail or an updated
  // row), then merge onto the cached set with newest-wins dedup semantics.
  const messages = new Map(cached.messages.map((row) => [`${row.session_id}\0${row.id}`, row]));
  for (const tk of Object.keys(cached.tableStats)) {
    if (!tk.startsWith("msg:")) continue;
    const table = tk.slice(tk.indexOf(":") + 1);
    const prev = cached.tableStats[tk];
    const rows = await query(`${opencodeMessageSelect(table)} ${opencodeMessageWhere(table, `rowid > ${prev.maxRowId} OR time_updated >= ${prev.maxUpdatedAt}`)} ORDER BY time_created ASC, id ASC`);
    for (const row of rows) {
      const messageKey = `${row.session_id}\0${row.id}`;
      const previous = messages.get(messageKey);
      if (!previous || Number(row.time_updated) >= Number(previous.time_updated)) messages.set(messageKey, row);
    }
  }
  const toolRows = new Map();
  for (const row of cached.toolRows) {
    const id = String(row?.id || "");
    toolRows.set(id ? id : `anon:${toolRows.size}`, row);
  }
  for (const tk of Object.keys(cached.tableStats)) {
    if (!tk.startsWith("part:")) continue;
    const table = tk.slice(tk.indexOf(":") + 1);
    const prev = cached.tableStats[tk];
    const rows = await query(`${opencodePartSelect(table, { hasTimeUpdated: prev.hasTimeUpdated, hasId: prev.hasId })}
      WHERE rowid > ${prev.maxRowId}${prev.hasTimeUpdated ? ` OR time_updated >= ${prev.maxUpdatedAt}` : ""}
      ORDER BY rowid ASC`);
    for (const row of rows) {
      const id = String(row?.id || "");
      toolRows.set(id ? id : `anon:${toolRows.size}`, row);
    }
  }
  const next = {
    ...cached,
    sessionRows,
    sessionIds: sessionRows.map((row) => row.id),
    messages: [...messages.values()],
    toolRows: [...toolRows.values()],
    tableStats: nextTableStats,
  };
  opencodeInputCache.set(key, next);
  opencodeInputStats.incrementalReads += 1;
  return { sessionRows, messages: next.messages, toolRows: next.toolRows };
}

function resetOpencodeInputCacheForTests() {
  opencodeInputCache.clear();
  opencodeInputStats.fullReads = 0;
  opencodeInputStats.incrementalReads = 0;
}

function getOpencodeInputCacheStatsForTests() {
  return { ...opencodeInputStats };
}

// OpenCode and Loomy share one database schema (Loomy embeds its own OpenCode
// runtime), so both scan through this same code path. They still keep separate
// source labels, and the "one database → many cached rows" bookkeeping below
// treats them identically.
function isOpencodeFamilySource(source) {
  return source === "opencode" || source === "loomy" || source === "codearts" || source === "teleagent";
}

// TeleAgent routes every model call through its NewApi gateway, so the stored
// modelID is the confidential routed model name. Collapse it to a generic label
// before it reaches the persisted sidecar or the UI — token counts are unaffected
// and the dedup fingerprint still hashes the raw fields (never persisted raw).
// Preset TeleAgent tiers (chat-pro/flash/...) are product labels, not routed
// model identifiers, so only the NewApi provider is anonymized.
const TELEAGENT_ROUTED_MODEL_LABEL = "routed-model";
function teleagentDisplayModel(data, model) {
  if (String(data?.providerID || "") === "NewApi") return TELEAGENT_ROUTED_MODEL_LABEL;
  return model;
}

async function scanOpencodeSessions(dbPaths, options = {}) {
  const familySource = isOpencodeFamilySource(options.source) ? options.source : "opencode";
  const paths = [...new Set((Array.isArray(dbPaths) ? dbPaths : [dbPaths]).filter(Boolean))];
  const snapshots = [];
  const inputs = [];
  try {
    for (const dbPath of paths) {
      let effectivePath = dbPath;
      let fromSnapshot = false;
      if (wsl.isUncPath(dbPath)) {
        try {
          const snapshot = wsl.snapshotSqliteDb(dbPath);
          snapshots.push(snapshot);
          effectivePath = snapshot.path;
          fromSnapshot = true;
        } catch { /* Direct read determines whether this mount supports SQLite. */ }
      }
      inputs.push(await readOpencodeSessionInputs(effectivePath, {
        allowCache: !fromSnapshot,
        forceFull: Boolean(options.forceFull),
      }));
    }
    const sessionRows = new Map();
    const messages = new Map();
    const toolParts = new Map();
    for (const input of inputs) {
      for (const row of input.sessionRows) if (!sessionRows.has(row.id)) sessionRows.set(row.id, row);
      for (const row of input.toolRows || []) {
        const key = String(row?.id || "");
        if (key) {
          if (toolParts.has(key)) continue;
          toolParts.set(key, row);
          continue;
        }
        toolParts.set(`anon:${toolParts.size}`, row);
      }
      for (const row of input.messages) {
        const key = `${row.session_id}\0${row.id}`;
        const previous = messages.get(key);
        if (!previous || Number(row.time_updated) >= Number(previous.time_updated)) messages.set(key, row);
      }
    }
    const groups = new Map();
    const ancestors = new Map();
    const ancestorsOf = (id) => {
      if (ancestors.has(id)) return ancestors.get(id);
      const known = [];
      const seen = new Set([id]);
      let current = sessionRows.get(id);
      while (current?.parent_id && sessionRows.has(current.parent_id)) {
        if (seen.has(current.parent_id)) {
          ancestors.set(id, []);
          return [];
        }
        seen.add(current.parent_id);
        known.push(current.parent_id);
        current = sessionRows.get(current.parent_id);
      }
      ancestors.set(id, known);
      return known;
    };
    const sortedMessages = [...messages.values()]
      .sort((a, b) => Number(a.time_created) - Number(b.time_created))
      .map((row) => {
        const data = row.metadata ? JSON.parse(row.metadata) : {};
        const delta = normalizeOpencodeTokens(data.tokens);
        const fingerprint = delta && deriveOpencodeMessageFingerprint({ msg: data, totals: delta, source: familySource });
        return { row, data, delta, fingerprint };
      });
    // A fork may sort before its original when message creation times tie.
    // Select a known ancestor before aggregating; unknown/cyclic lineage keeps
    // the existing first-observed owner and never invents a parent connection.
    const owners = new Map();
    for (const { row, fingerprint } of sortedMessages) {
      if (!fingerprint) continue;
      const owner = owners.get(fingerprint);
      if (!owner || ancestorsOf(owner).includes(row.session_id)) owners.set(fingerprint, row.session_id);
    }
    for (const { row, data, delta, fingerprint } of sortedMessages) {
      const sessionId = String(row.session_id || "").trim();
      if (!sessionId) continue;
      let group = groups.get(sessionId);
      if (!group) {
        group = {
          bounds: emptyBounds(), tokens: emptyTotals(), models: new Map(), buckets: new Map(), spans: [],
          turns: 0, calls: 0, cwd: null, timedOutputTokens: 0, timedDurationMs: 0, timedRequests: 0,
        };
        groups.set(sessionId, group);
      }
      if (delta && delta.total_tokens > 0) {
        const owner = fingerprint && owners.get(fingerprint);
        if (owner && owner !== sessionId) continue;
        let model = normalizeSessionModel(normalizeOpencodeModelFields(data).modelId) || "unknown";
        if (familySource === "teleagent") model = teleagentDisplayModel(data, model);
        addTotals(group.tokens, delta);
        const usage = group.models.get(model) || { model, ...emptyTotals(), usage_events: 0 };
        addTotals(usage, delta);
        usage.usage_events += 1;
        group.models.set(model, usage);
        group.calls += 1;
        const timestampMs = coerceEpochMs(data.time?.completed) || coerceEpochMs(data.time?.created) || coerceEpochMs(row.time_created);
        if (timestampMs) {
          const timestamp = new Date(Math.floor(timestampMs / 60_000) * 60_000).toISOString();
          const key = `${timestamp}\0${model}`;
          const bucket = group.buckets.get(key) || { timestamp, model, ...emptyTotals(), usage_events: 0 };
          addTotals(bucket, delta);
          bucket.usage_events += 1;
          group.buckets.set(key, bucket);
        }
        if (!group.cwd && typeof data.path?.cwd === "string") group.cwd = data.path.cwd.trim() || null;
      }
      if (row.role === "user") group.turns += 1;
      const start = coerceEpochMs(data.time?.created) || coerceEpochMs(row.time_created);
      // DB time_updated can reflect a migration months after the request.
      // User records are instants; only an explicit assistant completion proves
      // execution time. Incomplete requests contribute their start point alone.
      const completed = row.role === "assistant" ? coerceEpochMs(data.time?.completed) : 0;
      const end = completed >= start ? completed : start;
      const opGeneratedTokens = Number(delta?.output_tokens || 0) + Number(delta?.reasoning_output_tokens || 0);
      if (row.role === "assistant" && completed > start && opGeneratedTokens > 0) {
        const reqDuration = completed - start;
        // No upper cap: an agentic assistant step keeps the database row open
        // across every tool call, so a five-minute bound silently discarded the
        // slowest steps — the exact ones that decide the session's rate. With
        // the cap the same sessions were 26% off the measured archive at p90;
        // without it they match to 0.00%.
        if (reqDuration >= 50) {
          group.timedOutputTokens += opGeneratedTokens;
          group.timedDurationMs += reqDuration;
          group.timedRequests += 1;
        }
      }
      if (start) updateBounds(group.bounds, new Date(start).toISOString());
      if (end) updateBounds(group.bounds, new Date(end).toISOString());
      if (start && end >= start) group.spans.push([start, end]);
    }
    // Bucket the parts once per session: a database can hold hundreds of
    // thousands of part rows and the group loop below runs per session.
    const toolPartsBySession = new Map();
    for (const part of toolParts.values()) {
      const partSession = String(part?.session_id || "").trim();
      if (!partSession) continue;
      const bucket = toolPartsBySession.get(partSession);
      if (bucket) bucket.push(part);
      else toolPartsBySession.set(partSession, [part]);
    }
    const records = [];
    for (const [sessionId, group] of groups) {
      const row = sessionRows.get(sessionId) || {};
      const cwd = typeof row.directory === "string" && row.directory.trim() ? row.directory.trim() : group.cwd;
      const modelUsage = [...group.models.values()];
      const toolSignals = tallyOpencodeToolSignals(toolPartsBySession.get(sessionId) || []);
      let activeMs = 0;
      let interval = null;
      for (const span of group.spans.sort((a, b) => a[0] - b[0])) {
        if (!interval) interval = [...span];
        else if (span[0] <= interval[1] + IDLE_GAP_MS) interval[1] = Math.max(interval[1], span[1]);
        else { activeMs += interval[1] - interval[0]; interval = [...span]; }
      }
      if (interval) activeMs += interval[1] - interval[0];
      let opencodePerf = null;
      if (group.timedOutputTokens > 0 && group.timedDurationMs > 0) {
        opencodePerf = {
          estimated_output_tokens: group.timedOutputTokens,
          estimated_duration_ms: group.timedDurationMs,
          estimated_request_count: Math.max(1, group.timedRequests || 1),
          estimated_tokens_per_second: group.timedOutputTokens * 1000 / group.timedDurationMs,
          first_response_total_ms: 0,
          first_response_sample_count: 0,
          first_response_ms: null,
        };
      }
      if (!opencodePerf) {
        opencodePerf = lookupTokenMonitorPerformance(familySource, sessionId);
      }
      records.push(finalizeRecord({
        version: SIDECAR_VERSION,
        session_hash: sessionHash(familySource, sessionId), session_id: sessionId,
        parent_session_id: typeof row.parent_id === "string" && row.parent_id.trim() ? row.parent_id.trim() : null,
        title: cleanSessionTitle(row.title), source: familySource,
        project_key: projectKey(cwd && cwd.replace(/\\/g, "/"), paths[0]), project_ref: cwd || null,
        model: modelUsage.length > 1 ? "mixed" : (modelUsage[0]?.model || "unknown"),
        model_usage: modelUsage.map((m) => ({ ...m, performance: opencodePerf || normalizePerformance() })),
        performance: opencodePerf || normalizePerformance(),
        usage_buckets: [...group.buckets.values()],
        ...group.bounds, active_ms: activeMs, tokens: group.tokens,
        turns: group.turns,
        edit_turns: toolSignals.editTurns,
        subagent_calls: toolSignals.subagentCalls,
        subagent_types: toolSignals.subagentTypes,
        // An OpenCode retry is a provider/API retry, not a repeated user
        // prompt; the database does not distinguish them, so nothing is inferred.
        retry_turns: 0,
        usage_events: group.calls, model_calls: group.calls,
        usage_precision: group.calls ? "reported" : "unavailable", cost_source: "model_pricing",
        provenance: { source: "local-session-log", confidence: "observed", retry_confidence: "unavailable", content_retained: false, usage: "opencode-db-metadata" },
      }));
    }
    return records;
  } finally {
    for (const snapshot of snapshots) snapshot.cleanup();
  }
}

// ZCode (Z.ai's CLI, an OpenCode fork) keeps everything in one SQLite DB at
// ~/.zcode/cli/db/db.sqlite: a `session` table (id/parent_id/directory/title),
// a `model_usage` table (per-request counters) and OpenCode's legacy `message`
// table (assistant messages with inclusive token snapshots). Billable tokens
// come from readZcodeDbMessages() — the exact same reader, inclusive→disjoint
// normalization and sub-agent provider blocklist the usage sync uses — so the
// session browser and the usage card can never drift apart. The per-request
// signal columns live only in model_usage, so they are read separately and
// feed performance/counter estimates only, never token totals.
function zcodeTableColumns(dbPath, table) {
  // throwOnReadFailure: a missing table answers pragma_table_info with an
  // empty row set (no error), so the only way to land in the reader's failure
  // path is a genuinely unreadable db — which must propagate, never read as
  // "no table" (see the throw in scanZcodeSessions below).
  const rows = readSqliteJsonRows(dbPath, `SELECT name FROM pragma_table_info('${table}')`, {
    label: "ZCode",
    timeout: 10_000,
    maxBuffer: 1024 * 1024,
    throwOnReadFailure: true,
  });
  return new Set((Array.isArray(rows) ? rows : []).map((row) => String(row?.name || "")));
}

// Messages from readZcodeDbMessages already carry disjoint opencode-shaped
// tokens ({ input, output, reasoning, cache.read, cache.write }); map them
// onto the session pipeline's column names. tokenTotals() recomputes the sum.
function zcodeMessageTotals(data) {
  const tokens = data?.tokens || {};
  const totals = tokenTotals({
    input_tokens: tokens.input,
    cached_input_tokens: tokens.cache?.read,
    cache_creation_input_tokens: tokens.cache?.write,
    output_tokens: tokens.output,
    reasoning_output_tokens: tokens.reasoning,
  });
  // The usage queue's total is input + output + cache_creation + cache_read +
  // reasoning_output (rollout.js addTotals); tokenTotals' generic total omits
  // reasoning. ZCode splits reasoning out of output, so fold it back in here or
  // the session browser undercounts every thinking request against the card.
  totals.total_tokens += totals.reasoning_output_tokens;
  return totals;
}

const ZCODE_SIGNAL_REQUIRED_COLUMNS = [
  "session_id", "model_id", "provider_id", "status", "started_at", "id",
  "output_tokens", "duration_ms", "time_to_first_token_ms", "query_source",
];

// One db yields many session rows, so unlike the per-file scanners this scan
// returns an array (the entries loop in buildSessionAnalyticsInternal handles
// both shapes). Errors on the db as a whole propagate: the caller counts the
// file as skipped instead of caching an empty inventory as "no sessions".
//
// WSL dbs arrive as UNC paths (\\wsl$\…), and SQLite over the Plan 9 bridge
// cannot take the locks even a read needs ("database is locked"). The usage
// readers snapshot such paths query-by-query; the scan runs several queries
// plus readZcodeDbMessages against one db, so snapshot once here and run the
// whole scan (metadata, signals, turns, tools, messages) against the local
// copy — otherwise the metadata query succeeds while the message read fails
// on the same database.
async function scanZcodeSessions(dbPaths, deps = {}) {
  const paths = [...new Set((Array.isArray(dbPaths) ? dbPaths : [dbPaths]).filter(Boolean))];
  const snapshots = [];
  const inputs = [];
  // The gateway rows come injected (the production dispatch reads the gateway
  // once per scan, both installs reconcile against the same requests table);
  // a bare call — tests, tooling — stays pure and keeps the output-only
  // totals the client's own ledger supports.
  const gatewayRows = Array.isArray(deps.gatewayRows) ? deps.gatewayRows : [];
  try {
    for (const dbPath of paths) {
      let effectiveDbPath = dbPath;
      if (wsl.isUncPath(dbPath)) {
        try {
          const snapshot = wsl.snapshotSqliteDb(dbPath);
          snapshots.push(snapshot);
          effectiveDbPath = snapshot.path;
        } catch (_error) { /* Direct read decides whether this UNC server supports SQLite. */ }
      }
      inputs.push(readZcodeSessionInputs(effectiveDbPath));
    }
    return buildZcodeSessionRecords(inputs, paths[0], gatewayRows, deps.gatewayPolicy);
  } finally {
    for (const snapshot of snapshots) snapshot.cleanup();
  }
}

/** Read metadata and numeric events from one database; real read failures propagate. */
function readZcodeSessionInputs(dbPath) {
  const options = { label: "ZCode", timeout: 30_000, maxBuffer: 50 * 1024 * 1024, readOnly: true, throwOnReadFailure: true };
  const sessionColumns = zcodeTableColumns(dbPath, "session");
  if (!sessionColumns.has("id")) return { sessionRows: [], messages: [], requestRows: [], turnRows: [], toolRows: [] };
  const optionalColumns = ["parent_id", "directory", "title", "time_created", "time_updated"];
  const selectColumns = ["id", ...optionalColumns.filter((name) => sessionColumns.has(name))];
  const orderBy = sessionColumns.has("time_created") ? " ORDER BY time_created ASC, id ASC" : " ORDER BY id ASC";
  const sessionRows = readSqliteJsonRows(
    dbPath,
    `SELECT ${selectColumns.join(", ")} FROM session${orderBy}`,
    options,
  );
  const messages = readZcodeDbMessages(dbPath, { readOnly: true }, { propagateReadFailure: true });
  const modelUsageColumns = zcodeTableColumns(dbPath, "model_usage");
  // The input/cache columns exist on every native model_usage layout; gating
  // them individually keeps a hypothetical partial schema reading its signals
  // instead of failing the whole query. They feed gateway reconciliation only
  // (reconcileGatewaySessionCredits below) — the signal path never totals them.
  const gatewayColumns = ["input_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"]
    .filter((name) => modelUsageColumns.has(name));
  const requestRows = ZCODE_SIGNAL_REQUIRED_COLUMNS.every((name) => modelUsageColumns.has(name))
    ? readSqliteJsonRows(dbPath, `SELECT id, session_id, model_id, status, started_at, output_tokens, duration_ms, time_to_first_token_ms, query_source${gatewayColumns.length ? `, ${gatewayColumns.join(", ")}` : ""}
       FROM model_usage
       WHERE status IN ('completed', 'error')
         AND trim(provider_id) != ''
         AND provider_id NOT LIKE '%anthropic%'
         AND provider_id NOT LIKE '%openai%'
         AND provider_id NOT LIKE '%google%'
       ORDER BY started_at ASC, id ASC`, options)
    : [];
  const turnColumns = zcodeTableColumns(dbPath, "turn_usage");
  const turnRows = turnColumns.has("session_id")
    ? readSqliteJsonRows(dbPath, `SELECT session_id${turnColumns.has("turn_id") ? ", turn_id" : ""} FROM turn_usage`, options)
    : [];
  const toolColumns = zcodeTableColumns(dbPath, "tool_usage");
  const toolRows = ["session_id", "tool_name", "turn_id"].every((name) => toolColumns.has(name))
    ? readSqliteJsonRows(dbPath, "SELECT session_id, turn_id, tool_name FROM tool_usage", options)
    : [];
  return { sessionRows, messages, requestRows, turnRows, toolRows };
}

/** Merge only shared event identities, retaining both installs' distinct tails. */
function uniqueZcodeRows(rows, keyFor) {
  const seen = new Set();
  return rows.filter((row) => {
    const key = keyFor(row);
    if (!key) return true;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function buildZcodeSessionRecords(inputs, displayPath, gatewayRows = [], gatewayPolicy = null) {
  const collect = (key) => inputs.flatMap((input) => input[key] || []);
  const eventKey = (row, sessionKey, idKey) => row?.[sessionKey] && row?.[idKey]
    ? `${row[sessionKey]}\u0000${row[idKey]}` : null;
  const sessionRows = uniqueZcodeRows(collect("sessionRows"), (row) => row?.id);
  const fingerprintOwners = new Map();
  const forkCopies = new Set();
  const messages = uniqueZcodeRows(collect("messages"), (row) => eventKey(row, "sessionID", "id"))
    .filter((message) => {
      // Use the ledger's existing narrow fork-copy contract, including both
      // timestamps, all token columns, model and provider. Never dedup two
      // separate turns within one session by counters alone.
      const fingerprint = deriveOpencodeMessageFingerprint({
        msg: message.data, totals: zcodeMessageTotals(message.data), source: "zcode",
      });
      const owner = fingerprint && fingerprintOwners.get(fingerprint);
      if (owner && owner !== message.sessionID) {
        forkCopies.add(eventKey(message, "sessionID", "id"));
        return false;
      }
      if (fingerprint) fingerprintOwners.set(fingerprint, message.sessionID);
      return true;
    });
  const requestRows = uniqueZcodeRows(collect("requestRows"), (row) => eventKey(row, "session_id", "id"))
    .filter((row) => !forkCopies.has(eventKey(row, "session_id", "id")));
  const turnRows = uniqueZcodeRows(collect("turnRows"), (row) => eventKey(row, "session_id", "turn_id"));
  const toolRows = collect("toolRows");
  const gatewayCredits = reconcileGatewaySessionCredits({ gatewayRows, requestRows });

  const messagesBySession = new Map();
  // propagateReadFailure: a failed native-usage query must abort the scan (the
  // caller counts the db as skipped) rather than silently degrade to the
  // legacy tables and cache a zero-token inventory for those sessions.
  for (const message of messages) {
    const sessionId = String(message?.sessionID || "").trim();
    if (!sessionId) continue;
    let group = messagesBySession.get(sessionId);
    if (!group) {
      group = [];
      messagesBySession.set(sessionId, group);
    }
    group.push(message);
  }

  // Request-level signals (never token totals). Only completed requests feed
  // duration-based estimates; error rows count toward error_count alone. The
  // provider filter mirrors isZcodeNativeMessage's blocklist (see rollout.js):
  // rows ZCode orchestrated through claude/codex/gemini sub-agents already
  // appear as their own provider's sessions and must not skew signals either.
  const signalsBySession = new Map();
  for (const row of requestRows) {
    const sessionId = String(row?.session_id || "").trim();
    if (!sessionId) continue;
    let signals = signalsBySession.get(sessionId);
    if (!signals) {
      signals = {
        collector: createZcodePerformanceCollector(),
        apiDurationMs: 0,
        compactionCount: 0,
        errorCount: 0,
        // Request wall-clock extremes from model_usage. Messages only carry
        // startedAt (the reader maps it to timeUpdated), so without these the
        // last generation's duration never reaches ended_at and a session's
        // final request reports a zero-length span.
        firstRequestIso: null,
        lastRequestEndIso: null,
        // [startMs, endMs] per request for the active-time union below.
        activeSpans: [],
      };
      signalsBySession.set(sessionId, signals);
    }
    // Match readZcodeNativeUsageMessages: databases may store epoch seconds
    // or milliseconds, but request spans and message bounds must share units.
    const requestStartMs = coerceEpochMs(row?.started_at);
    if (requestStartMs > 0) {
      const startIso = new Date(requestStartMs).toISOString();
      if (!signals.firstRequestIso || startIso < signals.firstRequestIso) signals.firstRequestIso = startIso;
      // duration_ms only exists on completed rows; an error request still
      // occupied its start instant, so its end falls back to the start.
      const durationMs = row.status === "completed" ? finite(row.duration_ms) : 0;
      const endIso = new Date(requestStartMs + durationMs).toISOString();
      if (!signals.lastRequestEndIso || endIso > signals.lastRequestEndIso) signals.lastRequestEndIso = endIso;
      signals.activeSpans.push([requestStartMs, requestStartMs + durationMs]);
    }
    if (row.status === "error") {
      signals.errorCount += 1;
      continue;
    }
    if (row.query_source === "compact") signals.compactionCount += 1;
    signals.apiDurationMs += finite(row.duration_ms);
    signals.collector.consumeUsage({
      model: normalizeSessionModel(row.model_id) || "unknown",
      outputTokens: finite(row.output_tokens),
      durationMs: finite(row.duration_ms),
      timeToFirstTokenMs: typeof row.time_to_first_token_ms === "number" ? row.time_to_first_token_ms : undefined,
    });
  }
  const turnsBySession = new Map();
  for (const row of turnRows) {
    const sessionId = String(row?.session_id || "").trim();
    if (!sessionId) continue;
    turnsBySession.set(sessionId, (turnsBySession.get(sessionId) || 0) + 1);
  }

  // ZCode writes Capitalized tool names (Edit/Write); EDIT_TOOLS is lowercase.
  // An edit turn is a turn that used an edit tool, matching the Grok definition.
  const editTurnsBySession = new Map();
  const editTurnIds = new Map();
  for (const row of toolRows) {
    if (!EDIT_TOOLS.has(String(row?.tool_name || "").toLowerCase())) continue;
    const sessionId = String(row?.session_id || "").trim();
    const turnId = String(row?.turn_id || "").trim();
    if (!sessionId || !turnId) continue;
    let turns = editTurnIds.get(sessionId);
    if (!turns) {
      turns = new Set();
      editTurnIds.set(sessionId, turns);
    }
    turns.add(turnId);
  }
  for (const [sessionId, turns] of editTurnIds) editTurnsBySession.set(sessionId, turns.size);
  // Sub-agent calls: the same tool_usage rows carry the tool name, so the
  // panel's subagents row keeps working after our own reader was dropped in
  // favour of upstream's (which resolves WSL and dual installs but never
  // counted these tools).
  const subagentsBySession = new Map();
  for (const row of toolRows) {
    const name = String(row?.tool_name || "").toLowerCase();
    if (!ZCODE_SUBAGENT_TOOLS.has(name)) continue;
    const sessionId = String(row?.session_id || "").trim();
    if (!sessionId) continue;
    let tally = subagentsBySession.get(sessionId);
    if (!tally) {
      tally = { calls: 0, types: new Map() };
      subagentsBySession.set(sessionId, tally);
    }
    tally.calls += 1;
    tally.types.set(name, (tally.types.get(name) || 0) + 1);
  }

  const records = [];
  for (const row of Array.isArray(sessionRows) ? sessionRows : []) {
    const sessionId = String(row?.id || "").trim();
    if (!sessionId) continue;
    const messages = messagesBySession.get(sessionId) || [];
    const tokens = emptyTotals();
    const modelUsageByModel = new Map();
    const bounds = emptyBounds();
    const usageBuckets = new Map();
    const messagePoints = [];
    let messageCwd = null;
    let inputlessNativeMessages = 0;
    for (const message of messages) {
      const data = message?.data || {};
      // OpenCode v1 messages carry a flat modelID; v2 (session_message era)
      // nests it as model.id, and some forks wrote model as a plain string.
      // Resolve every shape through the shared normalizer so by-model
      // attribution and pricing match the usage sync on v2-layout databases.
      const model = normalizeSessionModel(normalizeOpencodeModelFields(data).modelId) || "unknown";
      const delta = zcodeMessageTotals(data);
      if (delta.output_tokens + delta.reasoning_output_tokens > 0 &&
          !delta.input_tokens && !delta.cached_input_tokens && !delta.cache_creation_input_tokens) inputlessNativeMessages++;
      addTotals(tokens, delta);
      let usage = modelUsageByModel.get(model);
      if (!usage) {
        usage = { model, ...emptyTotals(), usage_events: 0 };
        modelUsageByModel.set(model, usage);
      }
      addTotals(usage, delta);
      usage.usage_events += 1;
      // Message timestamps are epoch-ms integers; updateBounds() only accepts
      // ISO strings and silently drops anything else.
      const timeUpdated = Number(message?.timeUpdated);
      if (Number.isFinite(timeUpdated) && timeUpdated > 0) {
        updateBounds(bounds, new Date(timeUpdated).toISOString());
        messagePoints.push(timeUpdated);
        // Minute buckets (same shape as the Codex scanner's) feed the from/to
        // day filter in scopeSessionUsage; without them a multi-day session
        // bills its whole lifetime to every day it touches.
        const timestamp = new Date(Math.floor(timeUpdated / 60_000) * 60_000).toISOString();
        const bucketKey = `${timestamp}\u0000${model}`;
        const bucket = usageBuckets.get(bucketKey) || { timestamp, model, ...emptyTotals(), usage_events: 0 };
        addTotals(bucket, delta);
        bucket.usage_events += 1;
        usageBuckets.set(bucketKey, bucket);
      }
      if (!messageCwd && typeof data.path?.cwd === "string" && data.path.cwd.trim()) {
        messageCwd = data.path.cwd.trim();
      }
    }
    // Gateway input credit (see reconcileGatewaySessionCredits): measured
    // usage completing requests this session's own ledger recorded without an
    // input side. Booked as tokens only — no usage_events, no new model rows'
    // request counts, no performance samples — under the anchor request's
    // model and minute so day-scoped views attribute it like any other usage.
    const appliedGatewayCredits = gatewayCredits.get(sessionId) || [];
    // Only sessions that actually consume a legacy credit need an alternate
    // projection. Freeze native measurements before that credit (and before
    // finalizeRecord may supplement from another archive) so losing the proof
    // cannot discard unrelated native input or subtract an unproved amount.
    const nativeUsage = gatewayPolicy && appliedGatewayCredits.length ? {
      tokens: { ...tokens },
      model_usage: [...modelUsageByModel.values()].map(row => ({ ...row })),
      usage_buckets: [...usageBuckets.values()].map(row => ({ ...row })),
    } : null;
    for (const credit of appliedGatewayCredits) {
      const model = normalizeSessionModel(normalizeOpencodeModelFields({ modelID: credit.modelId }).modelId) || "unknown";
      const delta = {
        input_tokens: credit.inputTokens,
        cached_input_tokens: credit.cachedInputTokens,
        cache_creation_input_tokens: 0,
        output_tokens: 0,
        reasoning_output_tokens: 0,
        total_tokens: credit.inputTokens + credit.cachedInputTokens,
      };
      addTotals(tokens, delta);
      let usage = modelUsageByModel.get(model);
      if (!usage) {
        usage = { model, ...emptyTotals(), usage_events: 0 };
        modelUsageByModel.set(model, usage);
      }
      addTotals(usage, delta);
      const timestamp = new Date(Math.floor(credit.startedMs / 60_000) * 60_000).toISOString();
      const bucketKey = `${timestamp}\u0000${model}`;
      const bucket = usageBuckets.get(bucketKey) || { timestamp, model, ...emptyTotals(), usage_events: 0 };
      addTotals(bucket, delta);
      usageBuckets.set(bucketKey, bucket);
    }
    // Sessions without any message (claude-import migrations the import did
    // not rebuild, sessions abandoned before the first reply) keep the row's
    // own wall-clock span; they end up with zero tokens and the browser's
    // existing total_tokens > 0 filter drops them from the listing.
    if (messages.length === 0) {
      const created = Number(row?.time_created);
      const updated = Number(row?.time_updated);
      if (Number.isFinite(created) && created > 0) updateBounds(bounds, new Date(created).toISOString());
      if (Number.isFinite(updated) && updated > 0) updateBounds(bounds, new Date(updated).toISOString());
    }

    const signals = signalsBySession.get(sessionId) || null;
    if (signals) {
      // Widen the wall-clock span with model_usage request extremes: message
      // timestamps are request starts, so the final request's duration would
      // otherwise vanish from ended_at (a 10s request reads as a 0-length
      // span). Direct comparison instead of updateBounds() keeps active_ms
      // (idle-gap working time) driven by the interval union below.
      if (signals.firstRequestIso && (!bounds.started_at || signals.firstRequestIso < bounds.started_at)) {
        bounds.started_at = signals.firstRequestIso;
      }
      if (signals.lastRequestEndIso && (!bounds.ended_at || signals.lastRequestEndIso > bounds.ended_at)) {
        bounds.ended_at = signals.lastRequestEndIso;
      }
    }
    // Active time = the union of request execution intervals plus message
    // instants, with spans ≤ IDLE_GAP_MS apart bridged. updateBounds' gap
    // accumulator only measures message-start-to-message-start, which loses
    // the execution time of every request but the last one (two 10s requests
    // around a 1h pause must read 20s, not 10s); the union also collapses
    // parallel requests instead of counting them twice. Legacy-only sessions
    // contribute points alone, which degenerates to the same idle-gap span
    // the generic scanners produce.
    const spans = [...(signals ? signals.activeSpans : []), ...messagePoints.map((ms) => [ms, ms])]
      .filter(([startMs, endMs]) => Number.isFinite(startMs) && Number.isFinite(endMs))
      .sort((a, b) => a[0] - b[0]);
    let unionActiveMs = 0;
    let unionStart = null;
    let unionEnd = null;
    for (const [startMs, endMs] of spans) {
      if (unionStart === null) {
        unionStart = startMs;
        unionEnd = endMs;
        continue;
      }
      if (startMs <= unionEnd + IDLE_GAP_MS) {
        if (endMs > unionEnd) unionEnd = endMs;
        continue;
      }
      unionActiveMs += unionEnd - unionStart;
      unionStart = startMs;
      unionEnd = endMs;
    }
    if (unionStart !== null) unionActiveMs += unionEnd - unionStart;
    bounds.active_ms = unionActiveMs;
    const finished = signals ? signals.collector.finish() : { performance: normalizePerformance(), byModel: new Map() };
    let zcodePerf = finished.performance;
    if (zcodePerf.estimated_tokens_per_second == null) {
      const tmPerf = lookupTokenMonitorPerformance("zcode", sessionId);
      if (tmPerf) zcodePerf = tmPerf;
    }
    const modelUsage = [...modelUsageByModel.values()].map((usage) => ({
      ...usage,
      performance: finished.byModel.get(usage.model) || zcodePerf || normalizePerformance(),
    }));
    const cwd = typeof row?.directory === "string" && row.directory.trim() ? row.directory.trim() : messageCwd;
    records.push(finalizeRecord({
      version: SIDECAR_VERSION,
      session_hash: sessionHash("zcode", sessionId),
      session_id: sessionId,
      // Local-only lineage: ZCode's own parent_id (subagent/workflow children).
      parent_session_id: typeof row?.parent_id === "string" && row.parent_id.trim() ? row.parent_id.trim() : null,
      // Local-only: stripped in summarizeSessions before any cloud/CSV export.
      title: cleanSessionTitle(row?.title),
      source: "zcode",
      // A database copied between Windows and POSIX retains its original cwd.
      project_key: projectKey(cwd && cwd.replace(/\\/g, "/"), displayPath),
      project_ref: cwd || null,
      model: modelUsage.length > 1 ? "mixed" : (modelUsage[0]?.model || "unknown"),
      model_usage: modelUsage,
      usage_buckets: [...usageBuckets.values()],
      ...bounds,
      turns: turnsBySession.get(sessionId) || 0,
      edit_turns: editTurnsBySession.get(sessionId) || 0,
      subagent_calls: subagentsBySession.get(sessionId)?.calls || 0,
      subagent_types: Object.fromEntries([...(subagentsBySession.get(sessionId)?.types || new Map()).entries()].sort()),
      // Provider/API retries are not repeated user requests. This numeric
      // metadata has no user-prompt repetition evidence.
      retry_turns: 0,
      tokens,
      usage_events: messages.length,
      usage_precision: messages.length > 0 ? "reported" : "unavailable",
      cost_source: "model_pricing",
      provider_cost_usd: null,
      model_calls: messages.length,
      api_duration_ms: signals ? signals.apiDurationMs : 0,
      error_count: signals ? signals.errorCount : 0,
      compaction_count: signals ? signals.compactionCount : 0,
      performance: zcodePerf,
      ...(gatewayPolicy ? { gateway_usage_policy: {
        key: gatewayPolicy.key, native_only: appliedGatewayCredits.length === 0,
        // Do not let another complete request in this model hide an input gap.
        native_input_incomplete: inputlessNativeMessages > appliedGatewayCredits.length,
        ...(nativeUsage ? { native: nativeUsage } : {}),
      } } : {}),
      provenance: {
        source: "local-session-log",
        confidence: "observed",
        retry_confidence: "unavailable",
        content_retained: false,
        usage: messages.length > 0 ? "zcode-db-messages" : "unavailable",
      },
    }));
  }
  return records;
}

// ZCode's model_usage rows for self-added providers (`new-provider*`) record
// the completion alone: input 0, cache 0 — the gateway's streamed responses
// omit usage (measured 2026-10-29: 6,439 glm rows, every one inputless). The
// agent2api requests table carries the authoritative prompt/cache counters for
// the same round trip but no session id, so each gateway row is matched back
// to the model_usage row it produced — same completion token count, nearest
// request start within a window — and its input side is credited to that row's
// session, split fresh/cached exactly like the usage card's credit
// (gatewayCreditTotals in rollout.js, which keeps output out because ZCode
// already logs it).
//
// Anchors are only model_usage rows that could not self-certify input; rows
// with input>0 already carry it and must not be credited twice. Matching is
// conservative: a row whose nearest anchor is already claimed is dropped
// rather than cascading onto another session's identical completion, and an
// exact-distance tie across sessions credits nobody. Measured on the
// reference box: 5,064 of 5,397 gateway rows match exactly one session, zero
// match two, zero claims contested.
const GATEWAY_INPUT_MATCH_WINDOW_MS = 120_000;

function reconcileGatewaySessionCredits({ gatewayRows, requestRows }) {
  const creditsBySession = new Map();
  if (!Array.isArray(gatewayRows) || !gatewayRows.length) return creditsBySession;
  const anchorsByOutput = new Map();
  for (const row of Array.isArray(requestRows) ? requestRows : []) {
    if (!row || String(row?.status || "") !== "completed") continue;
    if (finite(row?.input_tokens) > 0 || finite(row?.cache_read_input_tokens) > 0 ||
        finite(row?.cache_creation_input_tokens) > 0) continue;
    const output = finite(row?.output_tokens);
    const startedMs = coerceEpochMs(row?.started_at);
    const sessionId = String(row?.session_id || "").trim();
    const modelId = String(row?.model_id || "").trim();
    if (!sessionId || !output || !startedMs || !modelId) continue;
    const anchor = { sessionId, modelId, output, startedMs, used: false };
    if (!anchorsByOutput.has(output)) anchorsByOutput.set(output, []);
    anchorsByOutput.get(output).push(anchor);
  }
  if (!anchorsByOutput.size) return creditsBySession;
  for (const row of gatewayRows) {
    const ts = Number(row?.ts);
    const completion = finite(row?.completion);
    const prompt = finite(row?.prompt);
    const cacheRead = finite(row?.cacheRead);
    if (!Number.isFinite(ts) || !completion || !prompt) continue;
    const candidates = (anchorsByOutput.get(completion) || [])
      .filter((anchor) => Math.abs(anchor.startedMs - ts) <= GATEWAY_INPUT_MATCH_WINDOW_MS)
      .sort((a, b) => Math.abs(a.startedMs - ts) - Math.abs(b.startedMs - ts));
    if (!candidates.length) continue;
    const best = candidates[0];
    // Our own request was already credited through an earlier gateway row
    // (a logged retry): drop this row instead of spilling onto another
    // session's identical completion.
    if (best.used) continue;
    const tie = candidates.filter((anchor) =>
      Math.abs(anchor.startedMs - ts) === Math.abs(best.startedMs - ts));
    if (new Set(tie.map((anchor) => anchor.sessionId)).size > 1) continue;
    const gatewayModel = String(row?.model || "").trim().toLowerCase();
    if (gatewayModel && gatewayModel !== best.modelId.toLowerCase()) continue;
    const inputTokens = Math.max(0, prompt - cacheRead);
    if (!inputTokens && !cacheRead) continue;
    best.used = true;
    let credits = creditsBySession.get(best.sessionId);
    if (!credits) {
      credits = [];
      creditsBySession.set(best.sessionId, credits);
    }
    credits.push({
      modelId: best.modelId,
      startedMs: best.startedMs,
      inputTokens,
      cachedInputTokens: cacheRead,
    });
  }
  return creditsBySession;
}

// TRAE (intl / TRAE SOLO) and the merged Trae CN keep every conversation in one
// SQLCipher-encrypted SQLite database — the same stores the usage side already
// reads (trae-db.js), so the session browser cannot see a different history
// than the one that produced the card. deleted_at is ignored on both tables:
// the 2026-10-29 Work CN × SOLO CN merge soft-deleted the entire local history
// while the turns carry real billed usage (owner ruling: deleted sessions'
// stats stay visible — the user never deleted anything, the flag is a merge
// artifact). Turn usage goes through normalizeTraeUsage, the exact normalizer
// the usage queue books, so per-session totals can never drift from the card.
const TRAE_SNAPSHOT_RETRY_DELAY_MS = 3_000;

async function scanTraeSessions(dbPaths, { source = "trae" } = {}) {
  const paths = [...new Set((Array.isArray(dbPaths) ? dbPaths : [dbPaths]).filter(Boolean))];
  const records = [];
  for (const dbPath of paths) {
    let data = null;
    // A writer can invalidate every snapshot while TRAE is mid-turn (it
    // touches the WAL every few seconds). The reader's own three attempts are
    // back-to-back, so space scanner-level retries out; a rebuild that gives
    // up throws and the source is skipped for this cycle rather than cached
    // as an empty inventory.
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        data = await readTraeSessionRows(dbPath);
        break;
      } catch (err) {
        if (attempt === 2 || !/database changed during the read/i.test(String(err?.message || ""))) throw err;
        await new Promise((resolve) => setTimeout(resolve, TRAE_SNAPSHOT_RETRY_DELAY_MS));
      }
    }
    if (data) records.push(...buildTraeSessionRecords(data, source, dbPath));
  }
  return records;
}

async function scanTraeCnSessions(dbPaths) {
  const paths = [...new Set((Array.isArray(dbPaths) ? dbPaths : [dbPaths]).filter(Boolean))];
  const records = [];
  for (const dbPath of paths) {
    const data = await readTraeCnRequestSessionRows(dbPath);
    if (data) records.push(...buildTraeCnRequestSessionRecords(data, dbPath));
    else records.push(...await scanTraeSessions(dbPath, { source: "trae-cn" }));
  }
  return records;
}

function buildTraeCnRequestSessionRecords({ sessions, requests }, displayPath) {
  const metadata = new Map((sessions || []).map((row) => [row.sessionId, row]));
  const groups = new Map();
  for (const request of requests || []) {
    const sessionId = String(request?.session_id || "").trim();
    if (!sessionId) continue;
    let group = groups.get(sessionId);
    if (!group) {
      group = [];
      groups.set(sessionId, group);
    }
    group.push(request);
  }
  const records = [];
  for (const [sessionId, group] of groups) {
    const row = metadata.get(sessionId) || {};
    const tokens = emptyTotals();
    const modelUsageByModel = new Map();
    const bounds = emptyBounds();
    const usageBuckets = new Map();
    const collector = createZcodePerformanceCollector();
    const spans = [];
    let usageEvents = 0;
    let apiDurationMs = 0;
    let cwd = row.projectPath || null;
    for (const request of group) {
      const total = Number(request?.usage?.total);
      if (!Number.isSafeInteger(total) || total <= 0) continue;
      const exact = request.usage?.exact && typeof request.usage.exact === "object"
        ? request.usage.exact
        : null;
      let outputTokens;
      let freshInput;
      let cachedInput = 0;
      let reasoningOutput = 0;
      if (exact && (exact.prompt !== null || exact.output !== null)) {
        const prompt = exact.prompt !== null ? exact.prompt : Math.max(0, total - (exact.output || 0));
        outputTokens = exact.output !== null ? exact.output : Math.max(0, total - prompt);
        cachedInput = Math.min(prompt, exact.cacheRead || 0);
        reasoningOutput = exact.reasoning || 0;
        freshInput = prompt - cachedInput;
      } else {
        outputTokens = Number.isSafeInteger(request.usage.output) && request.usage.output >= 0
          ? Math.min(request.usage.output, total)
          : 0;
        freshInput = total - outputTokens;
      }
      const model = normalizeTraeModel(request.model);
      const delta = {
        input_tokens: freshInput,
        cached_input_tokens: cachedInput,
        cache_creation_input_tokens: 0,
        output_tokens: outputTokens,
        reasoning_output_tokens: reasoningOutput,
        total_tokens: total,
      };
      addTotals(tokens, delta);
      let usage = modelUsageByModel.get(model);
      if (!usage) {
        usage = { model, ...emptyTotals(), usage_events: 0 };
        modelUsageByModel.set(model, usage);
      }
      addTotals(usage, delta);
      usage.usage_events += 1;
      usageEvents += 1;
      const startMs = coerceEpochMs(request.created_at) || coerceEpochMs(request.updated_at);
      const updatedMs = coerceEpochMs(request.updated_at);
      const endMs = updatedMs > startMs ? updatedMs : startMs;
      if (startMs > 0) {
        updateBounds(bounds, new Date(startMs).toISOString());
        spans.push([startMs, endMs]);
        const timestamp = new Date(Math.floor(startMs / 60000) * 60000).toISOString();
        const key = `${timestamp}\0${model}`;
        const bucket = usageBuckets.get(key) || { timestamp, model, ...emptyTotals(), usage_events: 0 };
        addTotals(bucket, delta);
        bucket.usage_events += 1;
        usageBuckets.set(key, bucket);
      }
      if (startMs > 0 && endMs > startMs) {
        apiDurationMs += endMs - startMs;
        // exact_output_tokens_v1 already includes reasoning.
        collector.consumeUsage({
          model,
          outputTokens,
          durationMs: endMs - startMs,
        });
      }
      if (!cwd && typeof request.absolute_path === "string" && request.absolute_path) cwd = request.absolute_path;
    }
    if (!usageEvents) continue;
    let activeMs = 0;
    let workingMs = 0;
    let workStart = null;
    let workEnd = null;
    for (const [startMs, endMs] of spans.sort((a, b) => a[0] - b[0])) {
      if (workStart === null) {
        workStart = startMs;
        workEnd = endMs;
      } else if (startMs <= workEnd) {
        workEnd = Math.max(workEnd, endMs);
      } else {
        workingMs += workEnd - workStart;
        workStart = startMs;
        workEnd = endMs;
      }
    }
    if (workStart !== null) workingMs += workEnd - workStart;
    let interval = null;
    for (const [startMs, endMs] of spans.sort((a, b) => a[0] - b[0])) {
      if (!interval) interval = [startMs, endMs];
      else if (startMs <= interval[1] + IDLE_GAP_MS) interval[1] = Math.max(interval[1], endMs);
      else {
        activeMs += interval[1] - interval[0];
        interval = [startMs, endMs];
      }
    }
    if (interval) activeMs += interval[1] - interval[0];
    const created = coerceEpochMs(row.createdMs);
    const updated = coerceEpochMs(row.updatedMs);
    if (created > 0) updateBounds(bounds, new Date(created).toISOString());
    if (updated > 0) updateBounds(bounds, new Date(updated).toISOString());
    if (activeMs === 0 && created > 0 && updated > created) activeMs = updated - created;
    bounds.active_ms = activeMs;
    const finished = collector.finish();
    const modelUsage = [...modelUsageByModel.values()].map((usage) => ({
      ...usage,
      performance: finished.byModel.get(usage.model) || finished.performance || normalizePerformance(),
    }));
    records.push(finalizeRecord({
      version: SIDECAR_VERSION,
      session_hash: sessionHash("trae-cn", sessionId),
      session_id: sessionId,
      parent_session_id: null,
      title: cleanSessionTitle(row.title),
      source: "trae-cn",
      project_key: projectKey(cwd && cwd.replace(/\\/g, "/"), displayPath),
      project_ref: cwd || null,
      model: modelUsage.length > 1 ? "mixed" : (modelUsage[0]?.model || "unknown"),
      model_usage: modelUsage,
      usage_buckets: [...usageBuckets.values()],
      ...bounds,
      turns: Number(row.turnCount) || 0,
      edit_turns: 0,
      subagent_calls: 0,
      subagent_types: {},
      retry_turns: 0,
      tokens,
      usage_events: usageEvents,
      usage_precision: "reported",
      cost_source: "model_pricing",
      provider_cost_usd: null,
      model_calls: usageEvents,
      api_duration_ms: apiDurationMs,
      speed_active_ms: workingMs,
      error_count: 0,
      compaction_count: 0,
      performance: finished.performance || normalizePerformance(),
      provenance: {
        source: "local-session-log",
        confidence: "observed",
        retry_confidence: "unavailable",
        content_retained: false,
        usage: "trae-cn-request-ledger",
      },
    }));
  }
  for (const row of sessions || []) {
    if (!row?.sessionId || groups.has(row.sessionId)) continue;
    const bounds = emptyBounds();
    const created = coerceEpochMs(row.createdMs);
    const updated = coerceEpochMs(row.updatedMs);
    if (created > 0) updateBounds(bounds, new Date(created).toISOString());
    if (updated > 0) updateBounds(bounds, new Date(updated).toISOString());
    bounds.active_ms = created > 0 && updated > created ? updated - created : 0;
    records.push(finalizeRecord({
      version: SIDECAR_VERSION,
      session_hash: sessionHash("trae-cn", row.sessionId),
      session_id: row.sessionId,
      parent_session_id: null,
      title: cleanSessionTitle(row.title),
      source: "trae-cn",
      project_key: projectKey(row.projectPath && row.projectPath.replace(/\\/g, "/"), displayPath),
      project_ref: row.projectPath || null,
      model: "unknown",
      model_usage: [],
      usage_buckets: [],
      ...bounds,
      turns: Number(row.turnCount) || 0,
      edit_turns: 0,
      subagent_calls: 0,
      subagent_types: {},
      retry_turns: 0,
      tokens: emptyTotals(),
      usage_events: 0,
      usage_precision: "unavailable",
      cost_source: "model_pricing",
      provider_cost_usd: null,
      model_calls: 0,
      api_duration_ms: 0,
      speed_active_ms: 0,
      error_count: 0,
      compaction_count: 0,
      performance: normalizePerformance(),
      provenance: {
        source: "local-session-log",
        confidence: "observed",
        retry_confidence: "unavailable",
        content_retained: false,
        usage: "trae-cn-session-metadata",
      },
    }));
  }
  return records;
}

function buildTraeSessionRecords({ sessions, turns }, source, displayPath) {
  const turnsBySession = new Map();
  for (const turn of turns) {
    if (!turn.sessionId) continue;
    let group = turnsBySession.get(turn.sessionId);
    if (!group) {
      group = [];
      turnsBySession.set(turn.sessionId, group);
    }
    group.push(turn);
  }
  const records = [];
  for (const row of Array.isArray(sessions) ? sessions : []) {
    const sessionId = row?.sessionId;
    if (!sessionId) continue;
    const group = turnsBySession.get(sessionId) || [];
    const tokens = emptyTotals();
    const modelUsageByModel = new Map();
    const bounds = emptyBounds();
    const usageBuckets = new Map();
    const collector = createZcodePerformanceCollector();
    let usageEvents = 0;
    let anyEstimated = false;
    const turnIds = new Set();
    const activeSpans = [];
    for (const turn of group) {
      if (turn.turnId) turnIds.add(turn.turnId);
      const startMs = coerceEpochMs(turn.createdMs) || coerceEpochMs(turn.updatedMs);
      // chat_turn carries second-resolution created/updated — the turn's own
      // wall-clock span. Same-second turns degenerate to an instant.
      const endMsRaw = coerceEpochMs(turn.updatedMs);
      const endMs = endMsRaw > startMs ? endMsRaw : startMs;
      if (startMs > 0) {
        updateBounds(bounds, new Date(startMs).toISOString());
        activeSpans.push([startMs, endMs]);
      }
      // normalizeTraeUsage nulls out turns whose counters do not validate
      // against each other — they stay as activity, never as tokens.
      const totals = turn.usagePresent ? normalizeTraeUsage(turn.tokenUsage, { model: turn.model }) : null;
      if (!totals) continue;
      usageEvents += 1;
      if (totals.usage_precision === "estimated") anyEstimated = true;
      const model = normalizeTraeModel(turn.model);
      // Speed sample: turn generation (output + reasoning, the same numerator
      // zcode's raw output_tokens carries) over the turn's wall-clock span.
      // The accumulator's own thresholds (MIN_OUTPUT/MIN_DURATION) drop
      // too-small samples; sessions without qualifying spans fall back to the
      // wall-clock estimate via applyWallClockSpeed.
      if (startMs > 0 && endMs > startMs) {
        collector.consumeUsage({
          model,
          outputTokens: totals.output_tokens + totals.reasoning_output_tokens,
          durationMs: endMs - startMs,
        });
      }
      const delta = tokenTotals(totals);
      // tokenTotals' generic total omits reasoning; the usage queue's total
      // includes it (same fold-back as zcodeMessageTotals).
      delta.total_tokens += delta.reasoning_output_tokens;
      addTotals(tokens, delta);
      let usage = modelUsageByModel.get(model);
      if (!usage) {
        usage = { model, ...emptyTotals(), usage_events: 0 };
        modelUsageByModel.set(model, usage);
      }
      addTotals(usage, delta);
      usage.usage_events += 1;
      if (startMs > 0) {
        const timestamp = new Date(Math.floor(startMs / 60_000) * 60_000).toISOString();
        const bucketKey = `${timestamp}\u0000${model}`;
        const bucket = usageBuckets.get(bucketKey) || { timestamp, model, ...emptyTotals(), usage_events: 0 };
        addTotals(bucket, delta);
        bucket.usage_events += 1;
        usageBuckets.set(bucketKey, bucket);
      }
    }
    // Active time (duration display) = the union of turn wall-clock spans,
    // bridged across the same idle gap the zcode scan uses. The rate
    // denominator (speed_active_ms) is the UNBRIDGED span union instead —
    // pure working time with inter-turn idle excluded — so the wall-clock
    // fallback rates on the same working-time notion the collector samples.
    // When no span carries duration (intl TRAE writes created==updated, every
    // turn degenerates to an instant), both fall back to the chat_session
    // row's own created→updated span; a number from the store beats a blank.
    const spans = activeSpans.sort((a, b) => a[0] - b[0]);
    let unionActiveMs = 0;
    let unionStart = null;
    let unionEnd = null;
    let workingMs = 0;
    let workStart = null;
    let workEnd = null;
    for (const [startMs, endMs] of spans) {
      // Working time: merge overlaps, never bridge gaps.
      if (workStart === null) {
        workStart = startMs;
        workEnd = endMs;
      } else if (startMs <= workEnd) {
        if (endMs > workEnd) workEnd = endMs;
      } else {
        workingMs += workEnd - workStart;
        workStart = startMs;
        workEnd = endMs;
      }
      // Display time: bridge gaps ≤ IDLE_GAP_MS.
      if (unionStart === null) {
        unionStart = startMs;
        unionEnd = endMs;
        continue;
      }
      if (startMs <= unionEnd + IDLE_GAP_MS) {
        if (endMs > unionEnd) unionEnd = endMs;
        continue;
      }
      unionActiveMs += unionEnd - unionStart;
      unionStart = startMs;
      unionEnd = endMs;
    }
    if (workStart !== null) workingMs += workEnd - workStart;
    if (unionStart !== null) unionActiveMs += unionEnd - unionStart;
    if (unionActiveMs === 0) {
      // No span and no bridgeable instants carried any duration: the
      // chat_session row's created→updated span is the remaining store
      // evidence of activity (intl single-turn sessions land here).
      const created = coerceEpochMs(row.createdMs);
      const updated = coerceEpochMs(row.updatedMs);
      if (created > 0) updateBounds(bounds, new Date(created).toISOString());
      if (updated > 0) updateBounds(bounds, new Date(updated).toISOString());
      if (created > 0 && updated > created) unionActiveMs = updated - created;
    }
    bounds.active_ms = unionActiveMs;
    const speedActiveMs = workingMs;
    const finished = collector.finish();
    const modelUsage = [...modelUsageByModel.values()].map((usage) => ({
      ...usage,
      performance: finished.byModel.get(usage.model) || finished.performance || normalizePerformance(),
    }));
    const cwd = row.projectPath;
    records.push(finalizeRecord({
      version: SIDECAR_VERSION,
      session_hash: sessionHash(source, sessionId),
      session_id: sessionId,
      parent_session_id: null,
      // Agent/IDE-authored session title (chat_session.session_title) — the
      // user-visible name inside TRAE, not the raw prompt. Local-only.
      title: cleanSessionTitle(row.title),
      source,
      project_key: projectKey(cwd && cwd.replace(/\\/g, "/"), displayPath),
      project_ref: cwd || null,
      model: modelUsage.length > 1 ? "mixed" : (modelUsage[0]?.model || "unknown"),
      model_usage: modelUsage,
      usage_buckets: [...usageBuckets.values()],
      ...bounds,
      turns: turnIds.size || group.length,
      edit_turns: 0,
      subagent_calls: 0,
      subagent_types: {},
      retry_turns: 0,
      tokens,
      usage_events: usageEvents,
      usage_precision: usageEvents > 0 ? (anyEstimated ? "estimated" : "reported") : "unavailable",
      cost_source: "model_pricing",
      provider_cost_usd: null,
      model_calls: usageEvents,
      api_duration_ms: 0,
      // The rate denominator applyWallClockSpeed prefers: unbridged turn-span
      // working time. Zero for span-less sessions so the fallback falls
      // through to active_ms (the chat_session row span there).
      speed_active_ms: speedActiveMs,
      error_count: 0,
      compaction_count: 0,
      performance: finished.performance || normalizePerformance(),
      provenance: {
        source: "local-session-log",
        confidence: "observed",
        retry_confidence: "unavailable",
        content_retained: false,
        usage: usageEvents > 0 ? "trae-local-db" : "unavailable",
      },
    }));
  }
  return records;
}

// Multi-root discovery: on Windows a native install and a WSL one both count.
// `sync` already walks both Claude homes (src/commands/sync.js), so without this
// the WSL work lands in the token totals but is invisible in the session browser
// and its project list. TOKENTRACKER_WSL_MODE gates which sides are probed;
// duplicated files synced between environments collapse via the Codex session-id
// pass below and claudeMessageDedupKey downstream.
function providerRoots(home, providerDir, env, deps = {}) {
  const platform = deps.platform || process.platform;
  const homedir = deps.homedir || os.homedir;
  const discoverWslHome = deps.discoverWslHome || wsl.discoverWslHome;
  const roots = [];
  if (platform !== "win32" || wsl.shouldProbeNative(env)) {
    const useProcessCodexHome = providerDir === ".codex"
      && path.resolve(home) === path.resolve(homedir())
      && typeof env?.CODEX_HOME === "string"
      && env.CODEX_HOME.trim();
    // Same normalization as sync / the cursor store (scan-roots.expandHome):
    // a relative CODEX_HOME is anchored to home, never to process.cwd(), so
    // the browser walks the exact root the cursors were keyed under.
    const nativeRoot = useProcessCodexHome
      ? expandHome(env.CODEX_HOME, home)
      : path.join(home, providerDir);
    roots.push(nativeRoot);
  }
  // Only the machine's own home has a WSL sibling worth probing.
  // discoverWslHome resolves \\wsl$ independently of `home`, so probing for an
  // injected home (tests, a custom HOME) would splice the machine's live WSL
  // sessions into what the caller expects to be an isolated tree.
  //
  // This defaults rather than hard-codes: the whole reason to thread a
  // non-default home is to scan a tree that is not os.homedir(), and such a
  // caller would otherwise lose WSL discovery silently, with nothing failing.
  // `probeWsl` is the deliberate opt-in for that case.
  const probeWsl = deps.probeWsl !== undefined
    ? Boolean(deps.probeWsl)
    : path.resolve(home) === path.resolve(homedir());
  if (platform === "win32" && probeWsl && wsl.shouldProbeWsl(env)) {
    const wslRoot = discoverWslHome(providerDir, { env });
    if (wslRoot) roots.push(wslRoot);
  }
  // Extra roots (#657), mirroring src/commands/sync.js: CLAUDE_CONFIG_DIR is
  // the spawning process's implicit Claude root (additive — ~/.claude stays
  // scanned), and config.scanRoots.<provider> arrives as deps.extraRoots from
  // discoverSessionFiles. Extras are realpath-deduped against the roots above
  // so one directory listed under two spellings is walked once.
  const extras = [];
  const useProcessClaudeConfigDir = providerDir === ".claude"
    && path.resolve(home) === path.resolve(homedir())
    && typeof env?.CLAUDE_CONFIG_DIR === "string"
    && env.CLAUDE_CONFIG_DIR.trim();
  if (useProcessClaudeConfigDir) extras.push(expandHome(env.CLAUDE_CONFIG_DIR, home));
  for (const extra of Array.isArray(deps.extraRoots) ? deps.extraRoots : []) {
    if (typeof extra === "string" && extra) extras.push(path.resolve(extra));
  }
  return appendUniqueDirs([...new Set(roots)], extras);
}

// Group one logical session discovered under more than one root. A group is
// scanned as a unit so identical prefixes count once while divergent tails are
// both retained. Same-UUID siblings inside one Claude root stay separate: the
// path alone cannot prove which one a file in another root mirrors.
//
// Codex gets this from its session-id pass below; Claude only ever had per-file
// message dedup (`claudeMessageDedupKey` inside `scanClaudeSession`), which
// cannot see a second copy of the same file under a different path spelling.
// Every discovered path becomes its own row keyed by the resolved file path, so
// a WSL `$HOME` pointing at the Windows profile — the same files reachable as
// both `C:\Users\dev\.claude\...` and `\\wsl$\Ubuntu\home\dev\.claude\...` —
// duplicated sessions in the browser, the project list and the CSV export.
//
// Cross-root only, on purpose: a single root is passed through verbatim, so
// single-install machines are unaffected, and two same-named files inside one
// tree stay distinct (unproven identity must not delete a session). A basename
// without a session UUID never participates either.
function groupClaudeFilesAcrossRoots(groups) {
  const rootGroups = (groups || []).filter((group) => Array.isArray(group) && group.length > 0);
  if (rootGroups.length <= 1) return [...new Set(rootGroups[0] || [])].map((filePath) => [filePath]);
  const sessionIdOf = (filePath) =>
    path.basename(filePath).match(/^([0-9a-f-]{36})\.jsonl$/i)?.[1] || null;

  // A UUID appearing twice inside ONE root has no resolvable identity: nothing
  // in the paths says which sibling a copy in another root mirrors. Collapsing
  // by mtime there would evict a genuinely distinct transcript — and, when the
  // other root mirrors the sibling rather than the first file, keep that content
  // twice. Such UUIDs opt out of dedup entirely; an ambiguous duplicate is
  // cheap, a deleted session is not.
  const ambiguous = new Set();
  for (const group of rootGroups) {
    const seenHere = new Set();
    for (const filePath of group) {
      const id = sessionIdOf(filePath);
      if (!id) continue;
      if (seenHere.has(id)) ambiguous.add(id);
      seenHere.add(id);
    }
  }

  const groupedBySession = new Map();
  for (const group of rootGroups) {
    for (const filePath of group) {
      const id = sessionIdOf(filePath);
      if (!id || ambiguous.has(id)) continue;
      if (!groupedBySession.has(id)) groupedBySession.set(id, []);
      const paths = groupedBySession.get(id);
      if (!paths.includes(filePath)) paths.push(filePath);
    }
  }

  // Preserve root order and the first path as the representative cache key.
  const ordered = [];
  const emitted = new Set();
  for (const group of rootGroups) {
    for (const filePath of group) {
      const id = sessionIdOf(filePath);
      if (!id || ambiguous.has(id)) {
        if (!emitted.has(filePath)) {
          ordered.push([filePath]);
          emitted.add(filePath);
        }
        continue;
      }
      if (emitted.has(id)) continue;
      ordered.push(groupedBySession.get(id) || [filePath]);
      emitted.add(id);
    }
  }
  return ordered;
}

function sameFileContent(filePaths) {
  if (!Array.isArray(filePaths) || filePaths.length <= 1) return true;
  try {
    const first = fs.readFileSync(filePaths[0]);
    return filePaths.slice(1).every((filePath) => {
      const candidate = fs.readFileSync(filePath);
      return candidate.length === first.length && candidate.equals(first);
    });
  } catch {
    return false;
  }
}

// Compatibility helper used by focused discovery tests and callers that only
// need a flat list. Only byte-identical mirrors collapse; divergent copies are
// all returned so no transcript tail is discarded.
function dedupeClaudeFilesAcrossRoots(groups) {
  const mtimeOf = (filePath) => {
    try { return fs.statSync(filePath).mtimeMs; } catch { return -Infinity; }
  };
  const out = [];
  for (const filePaths of groupClaudeFilesAcrossRoots(groups)) {
    if (filePaths.length <= 1 || !sameFileContent(filePaths)) {
      out.push(...filePaths);
      continue;
    }
    out.push(filePaths.reduce((winner, candidate) => (
      mtimeOf(candidate) > mtimeOf(winner) ? candidate : winner
    )));
  }
  return [...new Set(out)];
}

function groupCodexFiles(filePaths) {
  const ordered = [];
  const bySession = new Map();
  for (const filePath of [...new Set(filePaths || [])]) {
    const id = path.basename(filePath).match(/([0-9a-f-]{36})\.jsonl(?:\.zstd?)?$/i)?.[1] || filePath;
    let group = bySession.get(id);
    if (!group) {
      group = [];
      bySession.set(id, group);
      ordered.push(group);
    }
    group.push(filePath);
  }
  return ordered;
}

async function scanKimiSessions(filePaths) {
  const rows = await readKimiSessions(Array.isArray(filePaths) ? filePaths : [filePaths]);
  return rows.map(({ identity, files, ...row }) => {
    let perf = row.performance;
    if (!perf || perf.estimated_tokens_per_second == null) {
      const tmPerf = lookupTokenMonitorPerformance("kimi", row.session_id || identity);
      if (tmPerf) perf = tmPerf;
    }
    return finalizeRecord({
      ...row, performance: perf, version: SIDECAR_VERSION, source: "kimi", session_hash: sessionHash("kimi", identity),
      project_key: projectKey(row.project_ref, files[0]), ...sessionStorageUsage(files),
    });
  });
}

async function scanOmpSessions(filePaths) {
  // Batch the whole OMP inventory so fork copies that reuse entry ids are
  // counted once across sessions (same contract as the hourly seenIds set).
  const rows = await readOmpSessions(Array.isArray(filePaths) ? filePaths : [filePaths]);
  return rows.map(({ identity, files, title, ...row }) => finalizeRecord({
    ...row,
    title: cleanSessionTitle(title),
    version: SIDECAR_VERSION,
    source: "omp",
    session_hash: sessionHash("omp", identity),
    project_key: projectKey(row.project_ref, files[0]),
    ...sessionStorageUsage(files),
  }));
}

async function scanOmpSession(filePath) {
  const rows = await scanOmpSessions([filePath]);
  return rows[0] || null;
}

async function scanMinimaxCodeSession(filePath) {
  const row = await readMinimaxCodeSession(filePath);
  if (!row) return null;
  return finalizeRecord({
    ...row,
    version: SIDECAR_VERSION,
    source: "minimax-code",
    session_hash: sessionHash("minimax-code", row.session_id),
    project_key: projectKey(row.project_ref, filePath),
    ...sessionStorageUsage([filePath]),
  });
}

async function scanDevinSessions(dbPath) {
  const effectivePath = Array.isArray(dbPath) ? dbPath[0] : dbPath;
  const rows = await readDevinSessions(effectivePath);
  return rows.map((row) => finalizeRecord({
    ...row,
    version: SIDECAR_VERSION,
    source: "devin",
    session_hash: sessionHash("devin", row.session_id),
    project_key: projectKey(row.project_ref, effectivePath),
    ...sessionStorageUsage([effectivePath]),
  }));
}

// SenseTime Raccoon keeps one append-only trace per session and the file can
// already be hundreds of MB, so the parse is incremental (see
// raccoon-sessions.js) and this wrapper only supplies the shared primitives:
// bounds, repricing, first_pass and the storage footprint stay ONE
// implementation with every other source.
function scanRaccoonSession(filePath) {
  let agg;
  try {
    agg = readRaccoonAggregate(filePath);
  } catch (error) {
    if (isRecoverableSessionReadError(error)) return null;
    throw error;
  }
  if (!agg || (!agg.calls && !agg.turns)) return null;
  return raccoonRecordFromAggregate(agg, filePath, {
    finalizeRecord,
    sessionHash,
    projectKey,
    sessionStorageUsage,
    normalizeSessionModel,
    normalizePerformance,
    version: SIDECAR_VERSION,
  });
}

async function discoverSessionFiles(home, env = process.env, deps = {}) {
  const grokHome = resolveGrokHome(home);
  // config.scanRoots (#657): read from the tracker config unless the caller
  // injects it (tests). A missing or malformed config yields no extras.
  const scanRootsConfig = deps.scanRootsConfig !== undefined
    ? normalizeScanRootsConfig(deps.scanRootsConfig)
    : await loadScanRootsConfig({ home });
  // expandHome resolves `~` and relative entries against `home` (never cwd);
  // only readable directories are walked, absence and stat errors alike.
  const extraRootsFor = (provider) => scanRootsConfig[provider]
    .map((root) => expandHome(root, home))
    .filter((root) => root && scanRootDirState(root).exists);
  const claudeRoots = providerRoots(home, ".claude", env, { ...deps, extraRoots: extraRootsFor("claude") });
  // WorkBuddy resolves its own roots from the environment (WORKBUDDY_HOME, WSL
  // mirrors, and the .workbuddy / .workbuddy-ai sibling pair), so the session
  // layer uses the same resolver as the collector and cannot scan a different
  // set of transcripts than the one that produced the hourly numbers. Tests and
  // callers may hand it an explicit file list instead.
  // HOME is pinned to the caller's `home`, never inherited from the process:
  // the other providers derive their roots from that argument, and leaving the
  // ambient HOME in place would make a scan of a temp home also pick up the
  // real machine's conversations.
  const workbuddyEnv = { ...env, HOME: home || env.HOME || os.homedir() };
  // Passive JSONL family (AutoClaw / Cola / Tuanjie Cowork): the same
  // resolvers the usage collectors use, so the browser cannot list a
  // different set of conversations than the one that produced the numbers.
  const jsonlEnv = { ...env, HOME: home || env.HOME || os.homedir() };
  const autoclawFiles = (() => { try { return resolveAutoClawSessionFiles({ env: jsonlEnv, home }); } catch { return []; } })();
  const colaFiles = (() => { try { return resolveColaSessionFiles({ env: jsonlEnv, home }); } catch { return []; } })();
  const coworkFiles = (() => { try { return resolveCoworkChatFiles({ env: jsonlEnv, home }); } catch { return []; } })();
  const junieFiles = (() => { try { return resolveJunieSessionFiles({ env: jsonlEnv, home }); } catch { return []; } })();
  const opencodeReviewFiles = (() => { try { return resolveOpenCodeReviewSessionFiles({ env: jsonlEnv, home }); } catch { return []; } })();
  const ampFiles = (() => { try { return resolveAmpThreadFiles({ env: jsonlEnv, home }); } catch { return []; } })();
  // SenseTime Raccoon: one trace file per session under
  // ~/.office-raccoon/agent/log/sessions. Only that level is listed - the
  // sibling runtime tree is 2.6 GB of binaries with no usage in it.
  const raccoonFiles = (() => {
    try {
      return deps.raccoonSessionFiles || resolveRaccoonSessionFiles({ env: jsonlEnv, home });
    } catch { return []; }
  })();
  // Antigravity keeps one SQLite database per conversation under
  // <home>/.gemini/antigravity/conversations; each pairs with a transcript
  // directory of the same uuid.
  // Variants match the transcript discovery in rollout.js (including the
  // Insiders build, upstream #1095); a missing variant directory is skipped.
  const antigravityDbs = ["antigravity", "antigravity-ide", "antigravity-insiders", "antigravity-cli"].flatMap((variant) => {
    try {
      const dir = path.join(home, ".gemini", variant, "conversations");
      return fs.readdirSync(dir)
        .filter((f) => f.endsWith(".db"))
        .sort()
        .map((f) => path.join(dir, f));
    } catch (_e) { return []; }
  });
  // T3 Code profiles (~/.t3/userdata/providers/antigravity/<profile>/
  // antigravity-acp, upstream TT #1124/#1126) use the same conversation-db +
  // sibling brain/ layout, so the shared scanner reads them unchanged; the
  // usage stays under the `antigravity` source like the transcripts do.
  {
    const { resolveT3AntigravityParent } = require("./antigravity-discovery");
    const t3Parent = resolveT3AntigravityParent({ home, env });
    try {
      const t3Dbs = fs.readdirSync(t3Parent, { withFileTypes: true }).flatMap((entry) => {
        if (!entry.isDirectory()) return [];
        const dir = path.join(t3Parent, entry.name, "antigravity-acp", "conversations");
        try {
          return fs.readdirSync(dir)
            .filter((f) => f.endsWith(".db"))
            .sort()
            .map((f) => path.join(dir, f));
        } catch (_e) { return []; }
      });
      antigravityDbs.push(...t3Dbs);
    } catch (_e) { /* no T3 state dir — nothing to add */ }
  }
  const workbuddyFiles = (deps.workbuddyProjectFiles
    || resolveWorkbuddyProjectFilesAll(workbuddyEnv)).filter((entry) => typeof entry === "string");
  const codexRoots = providerRoots(home, ".codex", env, { ...deps, extraRoots: extraRootsFor("codex") });
  // Two distinct roots may share one projects/ dir through a symlink; dedupe
  // the derived projects dirs by realpath (as sync does) so the browser never
  // lists the same transcript twice under two spellings.
  const claudeProjectsDirs = dedupeDirsByRealpath(claudeRoots.map((r) => path.join(r, "projects")));
  // listClaudeProjectFiles / listRolloutFilesDeep turn a listing error into an
  // empty result, so a root whose projects/ (or sessions/) exists but cannot be
  // read would look like "no sessions" and get cached as such. Report those
  // directories as incomplete discovery instead; the caller decides not to
  // persist a partial inventory (sync defers its repair on the same state).
  const incomplete = [];
  for (const dir of [
    ...claudeProjectsDirs,
    ...codexRoots.map((r) => path.join(r, "sessions")),
  ]) {
    const state = scanRootDirState(dir);
    if (state.error !== null) incomplete.push({ path: dir, error: state.error });
  }
  for (const workbuddyHome of (deps.workbuddyProjectFiles ? [] : resolveWorkbuddyHomes(workbuddyEnv))) {
    const state = scanRootDirState(path.join(workbuddyHome, "projects"));
    if (state.error !== null) incomplete.push({ path: path.join(workbuddyHome, "projects"), error: state.error });
  }
  const [claudeGroups, codexGroups, archivedGroups, grok] = await Promise.all([
    Promise.all(claudeProjectsDirs.map((dir) => listClaudeProjectFiles(dir))),
    Promise.all(codexRoots.map((r) => listRolloutFilesDeep(path.join(r, "sessions")))),
    Promise.all(codexRoots.map((r) => listRolloutFilesDeep(path.join(r, "archived_sessions")))),
    listGrokSessionFiles(path.join(grokHome, "sessions")),
  ]);
  const allClaude = groupClaudeFilesAcrossRoots(claudeGroups);
  const codex = [...new Set(codexGroups.flat())];
  const archived = [...new Set(archivedGroups.flat())];
  // Claude Memory stores thousands of background observer transcripts beside
  // real Claude Code sessions. They contain <synthetic>/haiku bookkeeping and
  // no user coding outcome, so scanning them both slows the card dramatically
  // and dilutes its efficiency metrics.
  const claude = allClaude.filter((filePaths) => !filePaths.some((filePath) => filePath
    .split(path.sep)
    .some((segment) => segment.endsWith(CLAUDE_MEM_OBSERVER_PROJECT_SUFFIX))));
  // ZCode has no sessions directory tree — one SQLite db per install. Resolve
  // it like the usage sync does (src/commands/sync.js): native candidate first
  // (ZCODE_HOME, home, win32 APPDATA fallback), then the WSL install when the
  // WSL mode probes it, picked with the same mode priority (default wsl-first)
  // so the browser reads the same install the usage card counts. "both"
  // preserves both paths; the scanner merges shared session/event identities.
  const zcodePlatform = deps.platform || process.platform;
  const zcodeNativeDbPath = (deps.resolveZcodeNativeDbPath || resolveZcodeNativeDbPath)({ home, env, platform: zcodePlatform });
  // Same WSL gate as providerRoots(): discoverWslHome resolves \\wsl$
  // independently of `home`, so a custom/injected home must not splice the
  // machine's live WSL db into an isolated scan. `probeWsl` is the deliberate
  // opt-in (defaults to true only for the machine's own home).
  const zcodeProbeWsl = deps.probeWsl !== undefined
    ? Boolean(deps.probeWsl)
    : path.resolve(home) === path.resolve((deps.homedir || os.homedir)());
  const zcodeWslHome = zcodePlatform === "win32" && zcodeProbeWsl && wsl.shouldProbeWsl(env)
    ? (deps.discoverWslHome || wsl.discoverWslHome)(".zcode", { env })
    : null;
  const zcodeExisting = (dbPath) => (dbPath && fs.existsSync(dbPath) ? dbPath : null);
  const zcodeWslDbPath = zcodeWslHome ? path.join(zcodeWslHome, "cli", "db", "db.sqlite") : null;
  const zcodeNativeExisting = zcodeExisting(zcodeNativeDbPath);
  const { cursors } = zcodePlatform === "win32"
    ? await readCursorStateSummary({ trackerDir: path.join(home, ".tokentracker", "tracker") })
    : {};
  const zcodePaths = resolveZcodeInstallPaths({
    nativeValue: zcodePlatform === "win32" ? zcodeNativeDbPath : zcodeNativeExisting,
    wslValue: zcodeWslDbPath,
  }, env, { platform: zcodePlatform, cursors });
  const zcode = [...new Set(Object.values(zcodePaths).filter(Boolean))];
  const opencodeNativeDir = env.OPENCODE_HOME || path.join(env.XDG_DATA_HOME || path.join(home, ".local", "share"), "opencode");
  const opencodeWslDir = zcodePlatform === "win32" && zcodeProbeWsl && wsl.shouldProbeWsl(env)
    ? (deps.discoverWslHome || wsl.discoverWslHome)(".local/share/opencode", { env }) : null;
  const opencodePaths = resolveInstallPaths({ nativeValue: opencodeNativeDir, wslValue: opencodeWslDir }, env, { platform: zcodePlatform });
  const opencode = [...new Set(Object.values(opencodePaths).filter(Boolean)
    .map((dir) => path.join(dir, "opencode.db")).filter((dbPath) => fs.existsSync(dbPath)))];
  // Loomy keeps its own embedded OpenCode database, so its conversations are
  // listed next to the standalone OpenCode install but under their own source.
  const loomy = resolveLoomyDbPaths({ env, home }).filter((dbPath) => fs.existsSync(dbPath));
  // CodeArts Agent embeds the same OpenCode schema in its own profile database.
  const codearts = (() => {
    try {
      const dbPath = resolveCodeartsDbPath({ ...env, HOME: home, USERPROFILE: home });
      return dbPath && fs.existsSync(dbPath) ? [dbPath] : [];
    } catch {
      return [];
    }
  })();
  // TeleAgent keeps one OpenCode-schema database per account under its XDG data
  // root; list every account under the distinct "teleagent" source.
  const teleagent = resolveTeleagentDbPaths({ env, home }).filter((dbPath) => fs.existsSync(dbPath));
  // Qoder international + CN write per-conversation transcripts beside the
  // other agent CLIs; list both editions under their own sources.
  const qoder = listQoderSessionFiles(path.join(home, ".qoder", "projects"), incomplete);
  const qoderCn = listQoderSessionFiles(path.join(home, ".qoder-cn", "projects"), incomplete);
  // Kimi (upstream v1.4.x): wire files across .kimi / .kimi-code roots.
  const kimiRoots = [".kimi", ".kimi-code"].flatMap((directory) => {
    const roots = providerRoots(home, directory, env, deps);
    const override = env[directory === ".kimi" ? "KIMI_HOME" : "KIMI_CODE_HOME"];
    if (override && path.resolve(home) === path.resolve((deps.homedir || os.homedir)())) {
      const native = path.join(home, directory);
      return roots.map((root) => root === native ? expandHome(override, home) : root);
    }
    return roots;
  });
  // Kimi 桌面版（Electron）把每个工作区的 CLI 会话写在 daimon runtime 的
  // kimi-code home 下：wire.jsonl 的格式与 CLI 完全一致，加入发现根即可被
  // 既有读取器解析。仅在扫描真实 home 时启用（与上方 KIMI_HOME 覆盖同款
  // 守卫），沙箱化的测试 home 不得混入真实桌面会话。(2026-10-16)
  if (path.resolve(home) === path.resolve((deps.homedir || os.homedir)())) {
    const kimiDesktopAppData = env?.APPDATA || path.join(home, "AppData", "Roaming");
    const kimiDesktopHome = path.join(kimiDesktopAppData, "kimi-desktop", "daimon-share", "daimon", "runtime", "kimi-code", "home");
    if ((deps.existsSync || fs.existsSync)(kimiDesktopHome)) kimiRoots.push(kimiDesktopHome);
  }
  const kimi = discoverKimiWireFiles(dedupeDirsByRealpath(kimiRoots), incomplete);
  const kiro = (() => {
    try {
      return resolveKiroCliSessionFiles({ ...env, HOME: home });
    } catch {
      return [];
    }
  })();
  const usingMachineHome = path.resolve(home) === path.resolve((deps.homedir || os.homedir)());
  const ompEnv = usingMachineHome
    ? { ...env, HOME: home }
    : { HOME: home, OMP_HOME: path.join(home, ".omp") };
  const omp = discoverOmpSessionFiles(ompEnv, incomplete);
  const minimaxCode = (() => {
    try {
      return discoverMinimaxSessionFiles(usingMachineHome ? env : { ...env, HOME: home, USERPROFILE: home });
    } catch {
      return [];
    }
  })();
  const devin = (() => {
    try {
      const dbPath = resolveDevinDbPath(usingMachineHome
        ? { ...env, HOME: home, USERPROFILE: home }
        : { ...env, HOME: home, USERPROFILE: home, APPDATA: path.join(home, "AppData", "Roaming") });
      return dbPath && fs.existsSync(dbPath) ? [dbPath] : [];
    } catch {
      return [];
    }
  })();
  // TRAE (intl + TRAE SOLO) and the merged Trae CN keep every conversation in
  // one SQLCipher-encrypted local database each — the same stores the usage
  // side reads. Absent installs simply drop out of the session page. The
  // resolvers read %APPDATA%, which the usage side takes from the process
  // environment: keep that when scanning the real home (a redirected APPDATA
  // must not split the session browser from the card), and pin it under the
  // caller's home only for injected test homes, which must never see the real
  // machine's stores (same guard as the kimi desktop roots below).
  const usingRealHome = path.resolve(home) === path.resolve((deps.homedir || os.homedir)());
  const traeEnv = usingRealHome ? env : { ...env, APPDATA: path.join(home, "AppData", "Roaming") };
  const trae = resolveTraeDbPaths(traeEnv).filter((dbPath) => fs.existsSync(dbPath));
  const traeCn = [resolveTraeCnLocalDbPath({ env: traeEnv, home, platform: deps.platform || process.platform })]
    .filter((dbPath) => dbPath && fs.existsSync(dbPath));
  return {
    claude,
    codex: groupCodexFiles([...codex, ...archived]),
    grok,
    // Two WorkBuddy builds, two ledgers: the conversation files are grouped per
    // home so each session keeps the edition it was written by.
    workbuddy: groupWorkbuddyConversationFiles(workbuddyFiles),
    autoclaw: autoclawFiles,
    cola: colaFiles,
    cowork: coworkFiles,
    junie: junieFiles,
    opencodereview: opencodeReviewFiles,
    amp: ampFiles,
    raccoon: raccoonFiles,
    antigravity: antigravityDbs,
    qoder,
    qoderCn,
    zcode,
    opencode,
    loomy,
    codearts,
    teleagent,
    kimi,
    kiro,
    omp,
    minimaxCode,
    devin,
    trae,
    traeCn,
    incomplete,
  };
}

// Warn once per unreadable directory per process: the dashboard polls this
// path, and a line per poll would flood the serve log.
const warnedIncompleteDiscovery = new Set();
function warnIncompleteDiscovery(incomplete) {
  for (const entry of incomplete) {
    if (warnedIncompleteDiscovery.has(entry.path)) continue;
    warnedIncompleteDiscovery.add(entry.path);
    if (!process.env.NODE_TEST_CONTEXT) {
      console.warn(`[session-analytics] session directory unreadable (${entry.error}), inventory incomplete: ${entry.path}`);
    }
  }
}

function sqliteWalStatKey(walPath) {
  try {
    const stat = fs.statSync(walPath);
    // A 0-byte SQLite -wal file holds zero frames and is equivalent to absent;
    // checkpoints/readers can touch its timestamps without changing data.
    if (stat.size === 0) return "empty";
    return `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
  } catch {
    return "empty";
  }
}

function antigravityTranscriptPathsFor(dbPath) {
  const uuid = path.basename(dbPath).replace(/\.db$/i, "");
  const antigravityRoot = path.dirname(path.dirname(dbPath));
  const transcriptDir = path.join(
    antigravityRoot, "brain", uuid, ".system_generated", "logs", "chunks", "transcript",
  );
  let chunkFiles = [];
  try {
    chunkFiles = fs.readdirSync(transcriptDir).filter((f) => f.endsWith(".jsonl")).sort();
  } catch (_e) { chunkFiles = []; }
  if (chunkFiles.length) return chunkFiles.map((f) => path.join(transcriptDir, f));
  const logsDir = path.join(antigravityRoot, "brain", uuid, ".system_generated", "logs");
  return ["transcript.jsonl", "transcript_full.jsonl"]
    .map((name) => path.join(logsDir, name))
    .filter((file) => fs.existsSync(file))
    .slice(0, 1);
}

function applyAntigravityMetadataOverlay(row, dbPath) {
  if (!row || !dbPath) return row;
  const uuid = row.session_id || path.basename(dbPath).replace(/\.db$/i, "");
  const { readAntigravitySessionMetadata } = require("./antigravity-session-metadata");
  const summary = readAntigravitySessionMetadata({
    conversationDbPath: dbPath,
    conversationId: uuid,
  });
  if (!summary) {
    if (row.status_source === "antigravity-conversation-summaries") {
      row.live_status = null;
      row.turn_ended = null;
      row.last_used_at = null;
      row.status_source = null;
    }
    return row;
  }
  if (summary.title) row.title = summary.title;
  else if (!row.title && summary.preview) row.title = summary.preview;
  row.parent_session_id = summary.parentSessionId || null;
  row.live_status = summary.liveStatus || null;
  row.turn_ended = summary.turnEnded ?? null;
  row.last_used_at = summary.lastActivityAt
    ? new Date(summary.lastActivityAt).toISOString()
    : summary.lastUserInputAt
      ? new Date(summary.lastUserInputAt).toISOString()
      : null;
  row.status_source = summary.source;
  return row;
}

function filesSignature(files) {
  const hash = crypto.createHash("sha256");
  for (const filePath of files) {
    if (typeof filePath === "string" && filePath.endsWith("-shm")) continue;
    try {
      const stat = fs.statSync(filePath);
      if (typeof filePath === "string" && filePath.endsWith("-wal") && stat.size === 0) continue;
      hash.update(`${filePath}\0${stat.size}\0${stat.mtimeMs}\0${stat.ctimeMs}\n`);
    } catch { /* vanished during discovery */ }
  }
  return hash.digest("hex");
}

function sessionFileCacheKey(source, filePath) {
  const filePaths = (Array.isArray(filePath) ? filePath : [filePath]).filter(Boolean);
  return crypto
    .createHash("sha256")
    .update(`${source}\0${filePaths.map((value) => path.resolve(value)).join("\0")}`)
    .digest("hex")
    .slice(0, 24);
}

function sessionFileStatKey(filePath) {
  try {
    const stat = fs.statSync(filePath);
    return `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
  } catch {
    return null;
  }
}

// Codex records its own per-thread title (thread_name) in
// ~/.codex/session_index.jsonl (`{ id, thread_name, updated_at }`). We read it
// once per build and memoize by the index's stat so repeated scans are cheap.
const codexTitleIndexCache = new Map();

function codexTitleIndexPathFor(filePath) {
  let current = path.dirname(path.resolve(filePath));
  while (true) {
    if (["sessions", "archived_sessions"].includes(path.basename(current))) {
      return path.join(path.dirname(current), "session_index.jsonl");
    }
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

function loadCodexTitleIndex(filePath) {
  const indexPath = codexTitleIndexPathFor(filePath);
  if (!indexPath) return new Map();
  const statKey = sessionFileStatKey(indexPath);
  const cached = codexTitleIndexCache.get(indexPath);
  if (cached && cached.statKey === statKey) return cached.titles;
  const titles = new Map();
  if (statKey) {
    try {
      for (const line of fs.readFileSync(indexPath, "utf8").split("\n")) {
        if (!line.trim()) continue;
        let obj;
        try { obj = JSON.parse(line); } catch { continue; }
        const id = typeof obj?.id === "string" ? obj.id : null;
        const name = cleanSessionTitle(obj?.thread_name);
        if (id && name) titles.set(id, name);
      }
    } catch { /* no index yet */ }
  }
  codexTitleIndexCache.set(indexPath, { statKey, titles });
  return titles;
}

function applyCodexTitleOverlay(row, filePath) {
  if (!row || !row.session_id) return row;
  const filePaths = (Array.isArray(filePath) ? filePath : [filePath]).filter(Boolean);
  row.title = filePaths
    .map(loadCodexTitleIndex)
    .map((index) => index.get(row.session_id))
    .find(Boolean) || null;
  return row;
}

// Codex rollout stat keys deliberately exclude session_index.jsonl so a
// thread rename does not force every rollout transcript to be re-parsed.
// Title updates are still detected by the whole-build filesSignature (which
// includes session_index.jsonl) and applied via applyCodexTitleOverlay().
// Grok titles live in sibling summary.json (and signals can change without
// touching updates.jsonl on some partial flushes).
function analyticsEntryStatKey(source, filePath) {
  const filePaths = (Array.isArray(filePath) ? filePath : [filePath]).filter(Boolean);
  const sessionStats = filePaths.map((value) => sessionFileStatKey(value) || "missing");
  if (sessionStats.every((value) => value === "missing")) return null;
  const sessionStat = sessionStats.join("|");
  if (source === "kimi") {
    return `${sessionStat}|metadata:${filesSignature(kimiSessionDependencies(filePaths))}`;
  }
  if (source === "omp") {
    return `${sessionStat}|metadata:${filesSignature(ompSessionDependencies([filePaths].flat()))}`;
  }
  if (source === "grok") {
    const primary = filePaths[0];
    return `${sessionStat}|summary:${sessionFileStatKey(grokSummaryPathFor(primary)) || "missing"}|signals:${sessionFileStatKey(grokSignalsPathFor(primary)) || "missing"}`;
  }
  if (source === "antigravity") {
    const dbPath = filePaths[0];
    const chunkPaths = antigravityTranscriptPathsFor(dbPath);
    // Match statAntigravityDatabase: track db, non-empty -wal, -journal, and
    // transcript chunks; omit -shm because read-only WAL opens churn -shm.
    // Include ANTIGRAVITY_EXTRACTOR_REVISION so extractor upgrades refresh
    // cached Antigravity session rows without invalidating other providers.
    return `${sessionStat}|wal:${sqliteWalStatKey(`${dbPath}-wal`)}|journal:${sessionFileStatKey(`${dbPath}-journal`) || "missing"}|chunks:${filesSignature(chunkPaths)}|ext:${ANTIGRAVITY_EXTRACTOR_REVISION}`;
  }
  if (source === "claude") {
    // Invalidate only Claude rows when Claude title resolution changes (prefer /rename custom-title).
    return `${sessionStat}|ct:1`;
  }
  if (source === "zcode" || source === "devin" || source === "trae" || source === "trae-cn" || isOpencodeFamilySource(source)) {
    // A WAL-mode db can absorb writes without touching the main file's mtime,
    // so non-empty WAL frames are part of the db's identity for cache checks.
    // -shm read marks and 0-byte WAL timestamps are ignored on purpose: a
    // read-only SQLite open rewrites them without changing any committed data.
    return `${sessionStat}|sidecars:${filePaths.map((filePath) =>
      `wal:${sqliteWalStatKey(`${filePath}-wal`)}`).join("|")}`;
  }
  return sessionStat;
}

function readSidecar(sidecarPath) {
  try {
    return fs.readFileSync(sidecarPath, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => repriceSessionRecord(JSON.parse(line)));
  } catch { return []; }
}

async function readSidecarAsync(sidecarPath) {
  const input = fs.createReadStream(sidecarPath, { encoding: "utf8" });
  const rows = [];
  let pending = "";
  try {
    for await (const chunk of input) {
      const lines = (pending + chunk).split("\n");
      pending = lines.pop();
      for (const line of lines) {
        if (!line) continue;
        rows.push(repriceSessionRecord(JSON.parse(line)));
        if (rows.length % 100 === 0) await new Promise((resolve) => setImmediate(resolve));
      }
    }
    if (pending) rows.push(repriceSessionRecord(JSON.parse(pending)));
    return rows;
  } catch {
    // Preserve the synchronous reader's all-or-nothing behavior on corrupt files.
    return [];
  }
}

const { writeAtomic, publish, digest, fileDigest } = require("./session-persistence");

// ── Antigravity conversations ──
//
// `filePath` is the conversation database (antigravity/conversations/
// <uuid>.db). Tokens are not in the transcript, so the scanner runs the
// usage parser (rollout.js) over the joined transcript chunks and reads
// its per-model contributions back out.
// Antigravity names a session by its first substantive user request. Every
// resumed turn arrives as a bare "继续"/"continue", so the literal first
// request is often useless as a label — keep it only as a fallback.
const ANTIGRAVITY_USER_REQUEST_RE = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/;
const ANTIGRAVITY_TRIVIAL_REQUEST = /^(?:继续|接着|continue|go on|ok|好的?|嗯)[。.!！?？]*$/i;

// Antigravity transcripts only carry MODEL-side events (PLANNER_RESPONSE /
// GENERIC / SYSTEM_MESSAGE) for some sessions, so the user prompt - the best
// title source - is not always in the chunks. It always lives in the
// conversation DB's trajectory_metadata_blob (id=main) as protobuf: repeated
// field 1 message entries with the text in a nested subtree (KI-031 probe,
// 2026-10-25). Generic wire-format walk, no schema dependency: collect
// printable strings and prefer the first prompt-like one (CJK first, then a
// sentence-like ASCII run; paths/URLs/ids excluded).
function antigravityBlobTitleFromBuffer(buffer) {
  const strings = [];
  const looksLikeText = (s) => s.length >= 6 && (/[\u4e00-\u9fff]{3,}/.test(s) || /[a-zA-Z]{6,}/.test(s));
  const isNoise = (s) => /^(?:file:\/\/|https?:\/\/|[a-z]:[\\/])/i.test(s.trim()) || /^[\w.-]+(?:\/[\w.-]+)+$/.test(s.trim());
  const walk = (bytes, depth) => {
    let i = 0;
    while (i < bytes.length) {
      let tag = 0, shift = 0, byte;
      do { if (i >= bytes.length) return; byte = bytes[i++]; tag |= (byte & 0x7f) << shift; shift += 7; } while (byte & 0x80);
      const wire = tag & 7;
      if (wire === 2) {
        let len = 0; shift = 0;
        do { if (i >= bytes.length) return; byte = bytes[i++]; len |= (byte & 0x7f) << shift; shift += 7; } while (byte & 0x80);
        if (i + len > bytes.length) return;
        const slice = bytes.subarray(i, i + len); i += len;
        const text = slice.toString("utf8");
        if (looksLikeText(text) && !isNoise(text) && !/[\u0000-\u0008\u000e-\u001f]/.test(text)) {
          strings.push(text.trim());
        }
        if (depth < 5) walk(slice, depth + 1);
      } else if (wire === 0) {
        let value = 0; shift = 0;
        do { if (i >= bytes.length) return; byte = bytes[i++]; value |= (byte & 0x7f) << shift; shift += 7; } while (byte & 0x80);
      } else {
        return;
      }
    }
  };
  walk(Buffer.from(buffer), 0);
  const cjk = strings.find((s) => /[\u4e00-\u9fff]/.test(s) && !ANTIGRAVITY_TRIVIAL_REQUEST.test(s));
  const sentence = strings.find((s) => s.includes(" ") && s.length >= 20 && !ANTIGRAVITY_TRIVIAL_REQUEST.test(s));
  const pick = cjk || sentence;
  return pick ? pick.replace(/\s+/g, " ").slice(0, 120) : null;
}
const ANTIGRAVITY_TITLE_MAX = 80;

function antigravityRequestText(content) {
  if (typeof content !== "string") return null;
  const match = content.match(ANTIGRAVITY_USER_REQUEST_RE);
  const body = (match ? match[1] : content).replace(/\s+/g, " ").trim();
  if (!body) return null;
  return body.length > ANTIGRAVITY_TITLE_MAX ? `${body.slice(0, ANTIGRAVITY_TITLE_MAX)}…` : body;
}

// ── Qoder / Qoder CN transcripts ────────────────────────────────────────────
// Both editions write Claude-Code-shaped JSONL under
// <home>/.qoder[-cn]/projects/<workdir>/<uuid>.jsonl. Qoder bills in credits
// and many assistant lines carry all-zero counters; sessions still list, and
// usage_precision says whether any transcript actually carried tokens.
function listQoderSessionFiles(projectsDir, incomplete) {
  const state = scanRootDirState(projectsDir);
  // Qoder is optional: an absent install is the normal case for most homes,
  // and must NOT count as incomplete discovery (that would stop sidecar
  // persistence for every other source on the machine).
  if (!state.exists) return [];
  if (state.error !== null) {
    incomplete.push({ path: projectsDir, error: state.error });
    return [];
  }
  const files = [];
  try {
    for (const entry of fs.readdirSync(projectsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const projectDir = path.join(projectsDir, entry.name);
      for (const file of fs.readdirSync(projectDir, { withFileTypes: true })) {
        if (file.isFile() && file.name.endsWith(".jsonl")) {
          files.push(path.join(projectDir, file.name));
        }
      }
    }
  } catch (error) {
    incomplete.push({ path: projectsDir, error: error?.message || String(error) });
  }
  return files.sort();
}

function qoderTitleFromContent(content) {
  if (typeof content === "string") return content.trim() || null;
  if (!Array.isArray(content)) return null;
  for (const part of content) {
    if (part && part.type === "text" && typeof part.text === "string" && part.text.trim()) {
      return part.text.trim();
    }
  }
  return null;
}

// Each Qoder profile names its own router ids, so a session must be resolved
// against the client that actually wrote it.
function qoderRouterNamesFor(source, home = os.homedir()) {
  return source === "qoder-cn" ? qoderCnRouterNames({ home }) : qoderIntlRouterNames({ home });
}

async function scanQoderSession(filePath, source = "qoder", { home = os.homedir() } = {}) {
  const text = await fs.promises.readFile(filePath, "utf8");
  const models = new Map();
  // Router ids seen on rows that carry no usage at all. Qoder CN zeroes every
  // token column, so `models` alone would leave the session with no model.
  const observedModels = new Map();
  let sessionId = null;
  let startedMs = null;
  let endedMs = null;
  let turns = 0;
  let usageEvents = 0;
  let title = null;
  let sawAnyToken = false;
  let speedActiveMs = 0;
  let lastAssistantMs = null;
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let row;
    try {
      row = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!sessionId && typeof row.sessionId === "string") sessionId = row.sessionId;
    const tsMs = Date.parse(row.timestamp || "");
    if (Number.isFinite(tsMs)) {
      if (startedMs === null || tsMs < startedMs) startedMs = tsMs;
      if (endedMs === null || tsMs > endedMs) endedMs = tsMs;
    }
    if (row.type === "user" && title === null) {
      title = qoderTitleFromContent(row.message?.content);
    }
    if (row.type !== "assistant" || !row.message) continue;
    turns += 1;
    // Qoder rows are sparse and a session can span days. Count only the gaps
    // between consecutive assistant rows, capped at five minutes, as active
    // time; the full started/ended span is useless for a token/second number.
    if (Number.isFinite(tsMs)) {
      if (lastAssistantMs === null) speedActiveMs += 1000;
      else speedActiveMs += Math.min(300000, Math.max(0, tsMs - lastAssistantMs));
      lastAssistantMs = tsMs;
    }
    const model = typeof row.message.model === "string" && row.message.model
      ? row.message.model
      : "unknown";
    // Record the router id even when the row has no usage object: Qoder CN
    // often writes assistant turns with credits but no token counters at all.
    const observedKey = model.toLowerCase();
    observedModels.set(observedKey, (observedModels.get(observedKey) || 0) + 1);
    const usage = row.message.usage;
    if (!usage) continue;
    const input = finite(usage.input_tokens);
    const cachedRead = finite(usage.cache_read_input_tokens);
    // Qoder nests the fresh-write breakdown one level down.
    const cacheWrites = usage.cache_creation || {};
    const cacheWrite = finite(usage.cache_creation_input_tokens)
      + finite(cacheWrites.ephemeral_5m_input_tokens)
      + finite(cacheWrites.ephemeral_1h_input_tokens);
    const output = finite(usage.output_tokens);
    if (input + cachedRead + cacheWrite + output <= 0) continue;
    usageEvents += 1;
    sawAnyToken = true;
    const bucket = models.get(model) || {
      model,
      input_tokens: 0,
      cached_input_tokens: 0,
      cache_creation_input_tokens: 0,
      output_tokens: 0,
      reasoning_output_tokens: 0,
      total_tokens: 0,
      usage_events: 0,
    };
    bucket.input_tokens += input;
    bucket.cached_input_tokens += cachedRead;
    bucket.cache_creation_input_tokens += cacheWrite;
    bucket.output_tokens += output;
    bucket.total_tokens = bucket.input_tokens + bucket.cached_input_tokens
      + bucket.cache_creation_input_tokens + bucket.output_tokens;
    bucket.usage_events += 1;
    models.set(model, bucket);
  }
  if (!sessionId) sessionId = path.basename(filePath, ".jsonl");
  // Qoder CN writes zero into every usage column, so the loop above can leave a
  // session with no model at all even though each row named its router id. Keep
  // those ids as zero-token buckets: the model itself is measured, only the
  // token figures are later derived from the credit pool. "Auto" is a selector
  // bucket rather than a model (KI-030 falsified assumption 3), so it stays out.
  const modelMessageCounts = {};
  if (models.size === 0 && observedModels.size > 0) {
    const routerNames = qoderRouterNamesFor(source, home);
    for (const [slug, messages] of observedModels) {
      const named = normalizeSessionModel(routerNames.get(slug) || "");
      if (!named || named.toLowerCase() === "auto") continue;
      models.set(slug, {
        model: named,
        input_tokens: 0,
        cached_input_tokens: 0,
        cache_creation_input_tokens: 0,
        output_tokens: 0,
        reasoning_output_tokens: 0,
        total_tokens: 0,
        usage_events: 0,
      });
      modelMessageCounts[named] = (modelMessageCounts[named] || 0) + messages;
    }
  }
  const modelUsage = [...models.values()].map((bucket) => ({
    ...bucket,
    cost_usd: computeRowCost({
      source,
      model: bucket.model,
      input_tokens: bucket.input_tokens,
      cached_input_tokens: bucket.cached_input_tokens,
      cache_creation_input_tokens: bucket.cache_creation_input_tokens,
      output_tokens: bucket.output_tokens,
    }),
  }));
  const totals = modelUsage.reduce((acc, bucket) => ({
    input_tokens: acc.input_tokens + bucket.input_tokens,
    cached_input_tokens: acc.cached_input_tokens + bucket.cached_input_tokens,
    cache_creation_input_tokens: acc.cache_creation_input_tokens + bucket.cache_creation_input_tokens,
    output_tokens: acc.output_tokens + bucket.output_tokens,
    total_tokens: acc.total_tokens + bucket.total_tokens,
  }), { input_tokens: 0, cached_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0, total_tokens: 0 });
  const costUsd = modelUsage.reduce((sum, bucket) => sum + bucket.cost_usd, 0);
  return finalizeRecord({
    version: SIDECAR_VERSION,
    session_hash: sessionHash(source, sessionId),
    session_id: sessionId,
    title: title || sessionId,
    source,
    project_key: path.basename(path.dirname(filePath)),
    project_ref: null,
    model: modelUsage.length > 1 ? "mixed" : (modelUsage[0]?.model ?? null),
    model_usage: modelUsage,
    // Measured per-model message counts, used to split the credit-derived pool
    // across models for sessions Qoder left with zero usage. Null when the
    // session reported real usage, where the split is already known.
    model_message_counts: Object.keys(modelMessageCounts).length ? modelMessageCounts : null,
    performance: {},
    started_at: startedMs !== null ? new Date(startedMs).toISOString() : null,
    ended_at: endedMs !== null ? new Date(endedMs).toISOString() : null,
    active_ms: startedMs !== null && endedMs !== null ? Math.max(0, endedMs - startedMs) : 0,
    speed_active_ms: speedActiveMs,
    turns,
    edit_turns: 0,
    retry_turns: 0,
    subagent_calls: 0,
    input_tokens: totals.input_tokens,
    cached_input_tokens: totals.cached_input_tokens,
    cache_creation_input_tokens: totals.cache_creation_input_tokens,
    output_tokens: totals.output_tokens,
    reasoning_output_tokens: 0,
    total_tokens: totals.total_tokens,
    cost_usd: costUsd,
    cost_source: "model_pricing",
    usage_precision: sawAnyToken ? "reported" : "unavailable",
    usage_is_incomplete: !sawAnyToken,
    usage_events: usageEvents,
    model_calls: usageEvents,
    tool_calls: 0,
    tool_failures: 0,
    error_count: 0,
    provenance: "measured",
  });
}

// Chunks are byte slices of one JSONL stream: a record can straddle a
// boundary. Joining them as text with separators splits that record into two
// unparseable halves, and the transcript parser stops at the first bad line.
function readAntigravityTranscriptChunks(chunkPaths) {
  return Buffer.concat(chunkPaths.map((f) => fs.readFileSync(f))).toString("utf8");
}

async function scanAntigravitySession(dbPath) {
  const uuid = path.basename(dbPath).replace(/\.db$/i, "");
  const antigravityRoot = path.dirname(path.dirname(dbPath));
  const logsDir = path.join(antigravityRoot, "brain", uuid, ".system_generated", "logs");
  const chunkPaths = antigravityTranscriptPathsFor(dbPath);
  const raw = chunkPaths.length ? readAntigravityTranscriptChunks(chunkPaths) : "";

  // Lazy require: rollout.js requires this module for the Claude scanner.
  const { parseAntigravityFile, readAntigravityWorkspace } = require("./rollout");
  const result = await parseAntigravityFile({
    filePath: chunkPaths[0] || path.join(logsDir, "transcript.jsonl"),
    rawBuffer: Buffer.from(raw),
    hourlyState: { buckets: {} },
    touchedBuckets: new Set(),
    applyBuckets: true,
    source: "antigravity",
  });

  let startedMs = null;
  let endedMs = null;
  let turns = 0;
  let editTurns = 0;
  let toolCalls = 0;
  let errorCount = 0;
  let firstRequestText = null;
  let substantiveRequestText = null;
  for (const line of raw.split(/\r?\n/)) {
    const text = line.trim();
    if (!text) continue;
    let rec;
    try { rec = JSON.parse(text); } catch (_e) { continue; }
    const ts = typeof rec?.created_at === "string" ? Date.parse(rec.created_at) : NaN;
    if (Number.isFinite(ts)) {
      if (startedMs === null || ts < startedMs) startedMs = ts;
      if (endedMs === null || ts > endedMs) endedMs = ts;
    }
    // The transcript names user turns USER_INPUT (the parser reads the same
    // type when it tracks model-selection changes).
    if (rec?.type === "USER_INPUT") {
      turns += 1;
      const requestText = antigravityRequestText(rec?.content);
      if (requestText) {
        if (firstRequestText === null) firstRequestText = requestText;
        if (substantiveRequestText === null && !ANTIGRAVITY_TRIVIAL_REQUEST.test(requestText)) {
          substantiveRequestText = requestText;
        }
      }
    }
    const calls = Array.isArray(rec?.tool_calls) ? rec.tool_calls : [];
    for (const call of calls) {
      toolCalls += 1;
      const name = String(call?.name || "").toLowerCase();
      if (EDIT_TOOLS.has(name)) editTurns += 1;
    }
    if (rec?.error) errorCount += 1;
  }

  const contributions = Object.values(result.contributions || {});
  const usageTimes = (result.usageBuckets || []).map((bucket) => Date.parse(bucket.timestamp)).filter(Number.isFinite);
  if (startedMs === null && usageTimes.length) startedMs = Math.min(...usageTimes);
  if (endedMs === null && usageTimes.length) endedMs = Math.max(...usageTimes);
  // Working time for the wall-clock rate fallback. Antigravity usage buckets
  // are UTC half-hour granules (toUtcHalfHourStart), so a session that never
  // crosses a bucket boundary yields a single distinct timestamp and the
  // interval sum carries no information — the 1s seed alone would divide the
  // session's whole output by one second (20k+ tok/s absurdities). Such a
  // session keeps speed_active_ms at 0, and applyWallClockSpeed falls through
  // to the measured active_ms span. Two or more distinct buckets keep the
  // qoder precedent: bucket gaps capped at five minutes, 1s seed. Idle between
  // turns still drops out of the rate denominator; the display span keeps
  // using active_ms.
  const distinctUsageTimes = [...new Set(usageTimes)].sort((a, b) => a - b);
  let speedActiveMs = 0;
  if (distinctUsageTimes.length >= 2) {
    let lastUsageMinute = null;
    for (const ts of distinctUsageTimes) {
      if (lastUsageMinute === null) speedActiveMs += 1000;
      else speedActiveMs += Math.min(300_000, Math.max(0, ts - lastUsageMinute));
      lastUsageMinute = ts;
    }
  }
  const byModel = new Map();
  for (const contribution of contributions) {
    const model = contribution?.model || result.currentModel || "antigravity-unknown";
    const totals = contribution?.totals || {};
    const acc = byModel.get(model) || {
      model,
      input_tokens: 0,
      cached_input_tokens: 0,
      cache_creation_input_tokens: 0,
      output_tokens: 0,
      reasoning_output_tokens: 0,
      total_tokens: 0,
    };
    acc.input_tokens += finite(totals.input_tokens);
    acc.cached_input_tokens += finite(totals.cached_input_tokens);
    acc.cache_creation_input_tokens += finite(totals.cache_creation_input_tokens);
    acc.output_tokens += finite(totals.output_tokens);
    acc.reasoning_output_tokens += finite(totals.reasoning_output_tokens);
    acc.total_tokens += finite(totals.total_tokens);
    byModel.set(model, acc);
  }
  let modelUsage = [...byModel.values()];
  if (!modelUsage.length && result.currentModel) {
    modelUsage.push({
      model: result.currentModel,
      input_tokens: 0, cached_input_tokens: 0, cache_creation_input_tokens: 0,
      output_tokens: 0, reasoning_output_tokens: 0, total_tokens: 0,
    });
  }
  let totals = modelUsage.reduce((acc, m) => ({
    input_tokens: acc.input_tokens + m.input_tokens,
    cached_input_tokens: acc.cached_input_tokens + m.cached_input_tokens,
    cache_creation_input_tokens: acc.cache_creation_input_tokens + m.cache_creation_input_tokens,
    output_tokens: acc.output_tokens + m.output_tokens,
    reasoning_output_tokens: acc.reasoning_output_tokens + m.reasoning_output_tokens,
    total_tokens: acc.total_tokens + m.total_tokens,
  }), { input_tokens: 0, cached_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, total_tokens: 0 });
  const usageEvents = finite(result.eventsAggregated);
  const usagePrecision = result.usagePrecision || "estimated";
  const project = contributions.find((c) => c?.projectKey) || {};
  const { readAntigravitySessionMetadata } = require("./antigravity-session-metadata");
  const summary = readAntigravitySessionMetadata({
    conversationDbPath: dbPath,
    conversationId: uuid,
  });
  const workspace = readAntigravityWorkspace(dbPath) || summary?.workspace;
  const projectRef = workspace || project.projectRef || null;
  const projectKey = workspace ? path.basename(workspace) : (project.projectKey || null);
  const storage = sessionStorageUsage([...chunkPaths, dbPath]);
  // KI-031 title backfill: sessions whose transcripts carry no USER_INPUT get
  // their prompt from the conversation DB's metadata blob. Transcript-derived
  // titles always win; if nothing readable exists anywhere it stays untitled
  // rather than inventing one.
  let blobTitle = null;
  if (!substantiveRequestText && !firstRequestText) {
    try {
      const { DatabaseSync } = require("node:sqlite");
      const db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const row = db.prepare("SELECT data FROM trajectory_metadata_blob WHERE id = 'main'").get();
        if (row?.data) blobTitle = antigravityBlobTitleFromBuffer(Buffer.from(row.data));
      } finally {
        db.close();
      }
    } catch (_error) { /* locked or unreadable: untitled stays untitled */ }
  }
  if (startedMs === null && summary?.lastUserInputAt) startedMs = summary.lastUserInputAt;
  if (summary?.turnEnded && summary.lastActivityAt) {
    endedMs = endedMs === null ? summary.lastActivityAt : Math.max(endedMs, summary.lastActivityAt);
  }
  let dbReadFailure = false;
  if (result.dbReadOk === false) {
    try {
      const dbSize = fs.statSync(dbPath).size;
      if (dbSize > 0) {
        // Distinguish real permission/lock/corrupt failures from a valid SQLite
        // database that simply has no gen_metadata table yet.
        try {
          const { DatabaseSync } = require("node:sqlite");
          const probe = new DatabaseSync(dbPath, { readOnly: true });
          try {
            const hasTable = probe.prepare(
              "SELECT 1 FROM sqlite_master WHERE type='table' AND name='gen_metadata' LIMIT 1",
            ).get();
            if (hasTable) dbReadFailure = true;
          } finally {
            probe.close();
          }
        } catch {
          dbReadFailure = true;
        }
      }
    } catch {
      dbReadFailure = true;
    }
  }
  const record = finalizeRecord({
    version: SIDECAR_VERSION,
    session_hash: sessionHash("antigravity", uuid),
    session_id: uuid,
    title: summary?.title || substantiveRequestText || firstRequestText || blobTitle || summary?.preview || null,
    source: "antigravity",
    ...storage,
    project_key: projectKey,
    project_ref: projectRef,
    parent_session_id: summary?.parentSessionId || null,
    live_status: summary?.liveStatus || null,
    turn_ended: summary?.turnEnded ?? null,
    last_used_at: summary?.lastActivityAt
      ? new Date(summary.lastActivityAt).toISOString()
      : summary?.lastUserInputAt
        ? new Date(summary.lastUserInputAt).toISOString()
        : null,
    status_source: summary ? summary.source : null,
    model: modelUsage[0]?.model ?? null,
    model_usage: modelUsage,
    usage_buckets: result.usageBuckets || [],
    performance: lookupTokenMonitorPerformance("antigravity", uuid) || {},
    started_at: startedMs ? new Date(startedMs).toISOString() : null,
    ended_at: endedMs ? new Date(endedMs).toISOString() : null,
    active_ms: startedMs !== null && endedMs !== null ? Math.max(0, endedMs - startedMs) : 0,
    speed_active_ms: speedActiveMs,
    turns,
    edit_turns: editTurns,
    retry_turns: 0,
    subagent_calls: 0,
    ...totals,
    tokens: { ...totals },
    provenance: "local-session-log",
    usage_source: "antigravity-conversation-db",
    native_model_enum: result.nonTokenModelEnum,
    usage_precision: usagePrecision,
    usage_is_incomplete: Boolean(result.usageIsIncomplete) || !result.dbReadOk,
    usage_events: usageEvents,
    model_calls: usageEvents,
    tool_calls: toolCalls,
    tool_failures: 0,
    error_count: errorCount,
    context_tokens_used: finite(result.contextTokens),
  });
  if (dbReadFailure) {
    Object.defineProperty(record, "_antigravity_db_read_failed", { value: true, enumerable: false });
  }
  return [record];
}
// Session files are read through the stream API, so an open probe through the
// same API exercises the same permission surface a real scan would hit. A stat
// match cannot see a permission failure — without this, a forced refresh would
// silently serve a cached row for a file it can no longer read.
async function scanKiroSessionFile(filePath) {
  const isV2 = path.basename(filePath) === "messages.jsonl";
  const sessionDir = path.dirname(filePath);
  let meta = {};
  try {
    meta = JSON.parse(fs.readFileSync(path.join(sessionDir, "session.json"), "utf8"));
  } catch {
    /* V2 messages are self-contained; legacy JSON carries its own metadata. */
  }
  if (!isV2) {
    try {
      meta = JSON.parse(fs.readFileSync(filePath, "utf8"));
    } catch {
      return [];
    }
  }
  const parsedTurns = isV2
    ? (await readKiroCliV2SessionTurns(filePath)).turns
    : await readKiroCliSessionTurns(filePath);
  const sessionId = String(
    meta.id
    || meta.session_id
    || parsedTurns[0]?.session_id
    || path.basename(sessionDir).replace(/^sess_/, "")
    || path.basename(filePath, ".json"),
  ).trim();
  if (!sessionId) return [];
  const byModel = new Map();
  let turns = 0;
  let totalTokens = 0;
  let startedMs = Infinity;
  let endedMs = 0;
  for (const row of parsedTurns) {
    const rawModel = row.model_id || row.session_model_id || meta.modelId || meta.model_id;
    const model = canonicalizeKiroCliModelId(rawModel) || "kiro-cli-agent";
    const input = Math.floor(Math.max(0, finite(row.user_prompt_length)) / 4);
    const output = Math.floor(Math.max(0, finite(row.response_size)) / 4);
    const reasoning = Math.floor(Math.max(0, finite(row.reasoning_size)) / 4);
    const turnTotal = input + output + reasoning;
    const ts = Number(row.request_start_timestamp_ms);
    if (!Number.isFinite(ts) || ts <= 0) continue;
    if (ts < startedMs) startedMs = ts;
    if (ts > endedMs) endedMs = ts;
    turns += 1;
    totalTokens += turnTotal;
    const usage = byModel.get(model) || {
      model,
      input_tokens: 0,
      cached_input_tokens: 0,
      cache_creation_input_tokens: 0,
      output_tokens: 0,
      reasoning_output_tokens: 0,
      total_tokens: 0,
    };
    usage.input_tokens += input;
    usage.output_tokens += output;
    usage.reasoning_output_tokens += reasoning;
    usage.total_tokens += turnTotal;
    byModel.set(model, usage);
  }
  if (!turns || !totalTokens) return [];
  const modelUsage = [...byModel.values()];
  const tokens = {
    input_tokens: modelUsage.reduce((sum, row) => sum + row.input_tokens, 0),
    cached_input_tokens: 0,
    cache_creation_input_tokens: 0,
    output_tokens: modelUsage.reduce((sum, row) => sum + row.output_tokens, 0),
    reasoning_output_tokens: modelUsage.reduce((sum, row) => sum + row.reasoning_output_tokens, 0),
    total_tokens: totalTokens,
  };
  const cwd = typeof meta.cwd === "string" ? meta.cwd
    : typeof meta.workspace === "string" ? meta.workspace
      : typeof meta.projectPath === "string" ? meta.projectPath : null;
  const startedAt = Number.isFinite(startedMs) ? new Date(startedMs).toISOString() : null;
  const endedAt = endedMs > 0 ? new Date(endedMs).toISOString() : null;
  return [finalizeRecord({
    version: SIDECAR_VERSION,
    session_hash: sessionHash("kiro", sessionId),
    session_id: sessionId,
    title: cleanSessionTitle(meta.title || meta.name || meta.session_title),
    source: "kiro",
    ...sessionStorageUsage([filePath, path.join(sessionDir, "session.json")]),
    project_key: projectKey(cwd, filePath),
    project_ref: cwd,
    model: modelUsage[0]?.model || "kiro-cli-agent",
    model_usage: modelUsage,
    started_at: startedAt,
    ended_at: endedAt,
    active_ms: startedAt && endedAt ? Math.max(0, Date.parse(endedAt) - Date.parse(startedAt)) : 0,
    speed_active_ms: 0,
    turns,
    edit_turns: 0,
    retry_turns: 0,
    subagent_calls: 0,
    ...tokens,
    tokens,
    provenance: "local-session-log",
    usage_source: "kiro-cli-transcript",
    usage_precision: "estimated",
    usage_is_incomplete: true,
    usage_events: turns,
    model_calls: turns,
    tool_calls: 0,
    tool_failures: 0,
    error_count: 0,
    context_tokens_used: 0,
  })];
}

async function scanKiroSessions(files) {
  const selected = new Map();
  for (const file of files) {
    const sessionId = path.basename(file) === "messages.jsonl"
      ? path.basename(path.dirname(file)).replace(/^sess_/, "")
      : path.basename(file, ".json");
    const previous = selected.get(sessionId);
    if (!previous || path.basename(file) === "messages.jsonl") selected.set(sessionId, file);
  }
  const rows = await Promise.all([...selected.values()]
    .map((file) => scanKiroSessionFile(file).catch(() => [])));
  return rows.flat();
}

function fileStillReadable(filePaths) {
  const list = (Array.isArray(filePaths) ? filePaths : [filePaths]).filter(Boolean);
  return Promise.all(list.map((filePath) => new Promise((resolve) => {
    let settled = false;
    const settle = (value) => { if (!settled) { settled = true; resolve(value); } };
    let stream;
    try {
      stream = fs.createReadStream(filePath, { start: 0, end: 0 });
    } catch {
      settle(false);
      return;
    }
    stream.on("error", () => settle(false));
    stream.on("open", () => { stream.destroy(); settle(true); });
  }))).then((results) => results.length > 0 && results.every(Boolean));
}

// A SQLite lock is invisible to a filesystem probe, so database-backed sources
// do not reuse rows on a forced refresh — there are only a handful of these
// files, and their scan is what detects a held lock.
function isDatabaseBackedSessionSource(source) {
  return source === "zcode" || source === "devin" || isOpencodeFamilySource(source)
    || source === "antigravity" || source === "trae" || source === "trae-cn";
}

// ── incomplete-scan retry markers (KI-033) ──
//
// A source that could not be read completely (held SQLite lock, permission
// error, half-written file) drops a `<meta>.json.<source>-incomplete` marker so
// the next build retries it instead of trusting a cache that predates the
// failure. The marker used to be a bare "1" with no expiry and no ceiling, and
// its mere presence disabled BOTH cache fast paths for every source — so a
// database that is locked whenever its app is open (ZCode) pinned every build
// onto the full-scan path. Measured 2026-10-27 on this machine: 745ms with the
// fast path, 36,504ms without it, on identical data.
//
// The marker now carries an attempt count and timestamps:
//   - the first retries after a failure still bypass the cache (a transient
//     lock must not leave a source stale for long), and
//   - once INCOMPLETE_RETRY_LIMIT attempts have been spent, a build runs a
//     one-row readability probe instead of a full re-read. A recovered database
//     is therefore detected on the very next build while a permanently locked
//     one stops costing a full re-parse per request.
// A marker written by an older build is a bare "1"; it reads as attempt 1.
const INCOMPLETE_RETRY_LIMIT = 3;

function readIncompleteMarker(markerPath) {
  let raw;
  try {
    raw = fs.readFileSync(markerPath, "utf8");
  } catch {
    return null;
  }
  const now = Date.now();
  let parsed = null;
  try {
    parsed = JSON.parse(raw);
  } catch { /* truncated or hand-written marker */ }
  // Anything that is not the current shape is a legacy marker. Note "1\n" parses
  // as the JSON number 1, so a bare truthiness check is not enough — the old
  // format spent exactly one attempt and carries no timestamps.
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    let since = now;
    try { since = fs.statSync(markerPath).mtimeMs || now; } catch { since = now; }
    return { attempts: 1, since, lastAttemptAt: since };
  }
  const attempts = Number.isFinite(parsed.attempts) ? Math.max(1, Math.trunc(parsed.attempts)) : 1;
  const parsedSince = Date.parse(parsed.since || "");
  const since = Number.isFinite(parsedSince) ? parsedSince : now;
  const parsedLast = Date.parse(parsed.last_attempt_at || "");
  const lastAttemptAt = Number.isFinite(parsedLast) ? parsedLast : since;
  return { attempts, since, lastAttemptAt };
}

// Should this source be re-read in full right now? True while the marker still
// has retry budget. Once spent, the caller probes readability instead, so a
// recovered database heals immediately and a broken one stops costing a full
// re-read on every request (no blind cooldown — that would delay recovery).
function incompleteRetryDue(marker) {
  if (!marker) return false;
  return marker.attempts < INCOMPLETE_RETRY_LIMIT;
}

// Cheap "is it readable again?" probe: one row through the same reader the scan
// uses, so it fails exactly when a full scan would, at syscall cost.
function databaseSourceReadable(dbPaths) {
  const list = (Array.isArray(dbPaths) ? dbPaths : [dbPaths]).filter(Boolean);
  return list.every((dbPath) => {
    try {
      readSqliteJsonRows(dbPath, "SELECT 1 AS probe", {
        label: "session source", timeout: 5_000, maxBuffer: 1024 * 1024, readOnly: true,
      });
      return true;
    } catch {
      return false;
    }
  });
}

function readAntigravityIncompleteKeys(markerPath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(markerPath, "utf8"));
    return Array.isArray(parsed?.failed_keys)
      ? new Set(parsed.failed_keys.filter((k) => typeof k === "string" && k))
      : new Set();
  } catch {
    return new Set();
  }
}

async function writeIncompleteMarker(markerPath, previous, nowMs = Date.now(), extra = null) {
  const attempts = (previous?.attempts || 0) + 1;
  const since = previous?.since || nowMs;
  const body = {
    attempts,
    since: new Date(since).toISOString(),
    last_attempt_at: new Date(nowMs).toISOString(),
    ...(extra && typeof extra === "object" ? extra : {}),
  };
  await writeAtomic(markerPath, `${JSON.stringify(body)}\n`);
}

// A ZCode cache produced under the old unbounded gateway matcher has no
// reliable per-credit identity. Validate only this source's cache revision;
// other providers keep their existing stat-based cache and archives.
async function readZcodeGatewayPolicy({ home = os.homedir(), trackerDir } = {}) {
  let cursors = null;
  let proof;
  try {
    const state = await readCursorStateSummary({ trackerDir: trackerDir || resolveGatewayTrackerPaths({ home }).trackerDir, strictCurrentGeneration: true });
    cursors = state?.cursors;
    proof = state?.legacyDrift ? { status: "unavailable", bound: 0 } :
      legacyGatewaySessionProof(cursors, process.env);
  } catch {
    proof = { status: "unavailable", bound: 0 };
  }
  const key = "zcode-gateway-v3:" + crypto.createHash("sha256").update(JSON.stringify(proof)).digest("hex");
  return { key, proof, cursors };
}

function projectZcodeGatewayRow(row, policy) {
  if (row?.source !== "zcode") return row;
  // Native-only rows remain safe across gateway changes. Verified legacy
  // credits remain usable only with the exact proof that booked them.
  if (row.gateway_usage_policy?.native_only === true ||
      (policy.proof.status === "verified" && row.gateway_usage_policy?.key === policy.key)) return row;
  // R3 mixed rows retain their exact native projection below. Older mixed
  // caches lack that separation: preserve independently measured output,
  // reasoning and cache creation without claiming their ambiguous input.
  const lowerBound = (totals) => {
    const total = finite(totals?.output_tokens) + finite(totals?.reasoning_output_tokens) + finite(totals?.cache_creation_input_tokens);
    const out = { ...totals, input_tokens: 0, cached_input_tokens: 0,
      total_tokens: total, billable_total_tokens: total };
    for (const field of Object.keys(out)) {
      if (field.endsWith("_input_tokens") && !field.endsWith("cache_creation_input_tokens")) out[field] = 0;
    }
    return out;
  };
  const tokenEvidence = row.tokens || (Array.isArray(row.model_usage) && row.model_usage.length
    ? row.model_usage.reduce((totals, model) => {
      for (const field of ["output_tokens", "reasoning_output_tokens", "cache_creation_input_tokens"]) {
        totals[field] = (totals[field] || 0) + finite(model[field]);
      }
      return totals;
    }, {}) : row);
  const native = row.gateway_usage_policy?.native;
  const fields = ["input_tokens", "cached_input_tokens", "cache_creation_input_tokens", "output_tokens", "reasoning_output_tokens", "total_tokens"];
  const validTotals = (totals) => totals && fields.every(field => Number.isSafeInteger(totals[field] ?? 0) && (totals[field] ?? 0) >= 0) &&
    fields.slice(0, -1).reduce((sum, field) => sum + finite(totals[field]), 0) === totals.total_tokens;
  const hasNativeProof = typeof row.gateway_usage_policy?.key === "string" && row.gateway_usage_policy.key.startsWith("zcode-gateway-v3:") &&
    validTotals(native?.tokens) && Array.isArray(native?.model_usage) && native.model_usage.every(validTotals) &&
    Array.isArray(native?.usage_buckets) && native.usage_buckets.every(validTotals) &&
    native.model_usage.reduce((sum, model) => sum + model.total_tokens, 0) === native.tokens.total_tokens;
  const tokens = hasNativeProof ? { ...native.tokens, billable_total_tokens: native.tokens.total_tokens } : lowerBound(tokenEvidence);
  const nativeModelRows = hasNativeProof ? native.model_usage.map(model => ({
    ...model, ...(row.model_usage?.find(old => old.model === model.model)?.performance ? { performance: row.model_usage.find(old => old.model === model.model).performance } : {}),
  })) : null;
  const projected = {
    ...row, tokens, total_tokens: tokens.total_tokens,
    ...(hasNativeProof ? { model_usage: nativeModelRows, usage_buckets: native.usage_buckets.map(bucket => ({ ...bucket })) } : {
      ...(Array.isArray(row.model_usage) ? { model_usage: row.model_usage.map(lowerBound) } : {}),
      ...(Array.isArray(row.usage_buckets) ? { usage_buckets: row.usage_buckets.map(lowerBound) } : {}),
    }),
    usage_precision: "reported_incomplete", usage_is_incomplete: true, cost_is_partial: true,
    usage_precision_by_component: { input: hasNativeProof ? "reported_incomplete" : "unavailable", cache_read: hasNativeProof ? "reported_incomplete" : "unavailable",
      output: "reported", cache_write: "reported", reasoning: "reported", cost: "estimated" },
    usage_source: "zcode-native-lower-bound-gateway-unverified",
    cost_source: "model_pricing", provider_cost_usd: null,
    gateway_usage_status: "unverified_cached_input",
  };
  // TM's prior finalizeRecord replacement can also leave these components as
  // flat properties. summarizeSessions(includeSessions:true) exports those
  // properties alongside tokens, so project them from the same native totals.
  for (const field of fields) projected[field] = finite(tokens[field]);
  projected.billable_total_tokens = finite(tokens.billable_total_tokens ?? tokens.total_tokens);
  projected.tokens_per_edit = finite(projected.edit_turns) > 0 ? projected.total_tokens / finite(projected.edit_turns) : null;
  // Avoid previously cached price and derived totals leaking into exports.
  projected.cost_usd = 0;
  projected.combined_total_tokens = projected.total_tokens;
  projected.subagent_total_tokens = 0;
  projected.combined_cost_usd = 0;
  projected.subagent_cost_usd = 0;
  repriceSessionRecord(projected);
  return projected;
}

function projectZcodeGatewayRows(rows, policy) {
  // Preserve the nonenumerable build diagnostics attached to session lists.
  const result = rows.map(row => projectZcodeGatewayRow(row, policy));
  for (const key of ["skippedFiles", "incompleteDirs"]) {
    if (Object.prototype.hasOwnProperty.call(rows, key)) {
      Object.defineProperty(result, key, { value: rows[key], enumerable: false });
    }
  }
  return result;
}

async function buildSessionAnalyticsInternal({ home = os.homedir(), force = false, cacheTtlMs = 5 * 60_000 } = {}) {
  const sidecarPath = resolveSessionSidecarPath(home);
  const metaPath = `${sidecarPath}.meta.json`;
  // A lock/permission failure need not alter the database's stat signature.
  // Keep a separate durable invalidation marker while preserving the complete
  // sidecar and metadata. TTL, signature and per-file reuse must all retry it.
  //
  // Whole-build fast paths (TTL, signature) are blocked whenever a marker
  // exists: that costs one discovery + stat pass (~1.3s measured on real data)
  // and it is what keeps a source that failed to read from being reported as
  // current. The expensive part — re-parsing every file of that source — is
  // throttled separately by incompleteRetryDue (KI-033).
  const incompleteZcodePath = `${metaPath}.zcode-incomplete`;
  const incompleteZcodeMarker = readIncompleteMarker(incompleteZcodePath);
  const retryZcodeScan = Boolean(incompleteZcodeMarker);
  const incompleteOpencodePath = `${metaPath}.opencode-incomplete`;
  const incompleteOpencodeMarker = readIncompleteMarker(incompleteOpencodePath);
  const retryOpencodeScan = Boolean(incompleteOpencodeMarker);
  const incompleteKimiPath = `${metaPath}.kimi-incomplete`;
  const incompleteKimiMarker = readIncompleteMarker(incompleteKimiPath);
  const retryKimiScan = Boolean(incompleteKimiMarker);
  // The meta and its cached rows also drive the forced path: a refresh still
  // re-walks and re-stats every file (no TTL or whole-signature shortcut), but
  // a per-file stat_key match (plus a readability probe for file sources)
  // reuses the cached row — what made ?refresh=1 a full re-parse was re-reading
  // thousands of unchanged transcripts, not a lack of thoroughness. A parser
  // change that must rebuild cached rows bumps SIDECAR_VERSION, which empties
  // both maps for every caller.
  const incompleteOmpPath = `${metaPath}.omp-incomplete`;
  const incompleteOmpMarker = readIncompleteMarker(incompleteOmpPath);
  const retryOmpScan = Boolean(incompleteOmpMarker);
  const incompleteAstudioPath = `${metaPath}.astudio-incomplete`;
  const incompleteAstudioMarker = readIncompleteMarker(incompleteAstudioPath);
  const retryAstudioScan = Boolean(incompleteAstudioMarker);
  const incompleteAntigravityPath = `${metaPath}.antigravity-incomplete`;
  const incompleteAntigravityMarker = readIncompleteMarker(incompleteAntigravityPath);
  const retryAntigravityScan = Boolean(incompleteAntigravityMarker);
  const observed = await Promise.all([metaPath, sidecarPath, sessionArchivePath(home)].map(fileDigest));
  const [metaHash, sidecarDigest, archiveDigest] = observed;
  let previousMeta = null;
  if (metaHash) {
    const raw = await fsp.readFile(metaPath);
    if (digest(raw) !== metaHash) throw new Error("Concurrent session metadata change");
    try { previousMeta = JSON.parse(raw); } catch { /* rebuild */ }
  }
  let rollbackHashes;
  if (!previousMeta || previousMeta.hashes?.archive !== archiveDigest) {
    try {
      rollbackHashes = JSON.parse(await fsp.readFile(metaPath + ".previous", "utf8"))?.hashes;
    } catch (error) {
      if (error.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
    }
  }
  const hashes = previousMeta?.hashes;
  const sidecarOk = !hashes || hashes.sidecar === sidecarDigest;
  const archiveOk = !hashes || hashes.archive === archiveDigest;
  const gatewayPolicy = await readZcodeGatewayPolicy({ home });
  const gatewayCacheMatches = previousMeta?.zcode_gateway_policy === gatewayPolicy.key;
  const hasPreviousSnapshot = previousMeta?.version === SIDECAR_VERSION || Boolean(metaHash && sidecarDigest) || Boolean(rollbackHashes);
  if (!sidecarOk || !archiveOk) {
    console.warn("[sessions] Snapshot integrity check failed, rebuilding");
    previousMeta = null;
  }
  if (!force) {
    const checkedAt = Date.parse(previousMeta?.checked_at || previousMeta?.generated_at || "");
    if (
      gatewayCacheMatches && !retryZcodeScan && !retryOpencodeScan && !retryKimiScan && !retryOmpScan && !retryAstudioScan && !retryAntigravityScan && previousMeta?.version === SIDECAR_VERSION &&
      Number.isFinite(checkedAt) &&
      Date.now() - checkedAt < Math.max(0, Number(cacheTtlMs) || 0)
    ) {
      return projectZcodeGatewayRows(await readSidecarAsync(sidecarPath), gatewayPolicy);
    }
  }
  const discovered = await discoverSessionFiles(home);
  // Incomplete discovery (an unreadable projects/ or sessions/ dir): never let
  // a partial inventory replace a complete snapshot. Serve the last complete
  // sidecar when there is one; otherwise build from what is readable but do
  // not persist it, so the next refresh tries again.
  const incompleteDirs = Array.isArray(discovered.incomplete) ? discovered.incomplete : [];
  if (incompleteDirs.length > 0) {
    warnIncompleteDiscovery(incompleteDirs);
    if (!force && previousMeta?.version === SIDECAR_VERSION) {
      const cached = await readSidecarAsync(sidecarPath);
      Object.defineProperty(cached, "incompleteDirs", { value: incompleteDirs, enumerable: false });
      return projectZcodeGatewayRows(cached, gatewayPolicy);
    }
  }
  // Codex thread titles are stored separately from rollout files. Include the
  // index in the overall signature so an index-only rename reaches the
  // per-file dependency check below on the next refresh. Grok titles/metadata
  // live in sibling summary.json / signals.json next to updates.jsonl.
  // OpenCode's newest commits live in the write-ahead log, so both files belong
  // in the signature; otherwise a fresh conversation would never be noticed.
  const opencodeDbPath = resolveOpencodeDatabase(home);
  const { stateDbPath: composerDb } = require("./cursor-config").resolveCursorPaths({ home });
  const signature = `${filesSignature([
    composerDb, composerDb + "-wal",
    opencodeDbPath,
    opencodeDbPath + "-wal",
    ...discovered.claude.flat(),
    ...discovered.codex.flat(),
    ...discovered.codex.flat().map(codexTitleIndexPathFor).filter(Boolean),
    ...discovered.kimi,
    ...(discovered.kiro || []).flatMap((filePath) => [
      filePath,
      path.join(path.dirname(filePath), "session.json"),
    ]),
    ...kimiSessionDependencies(discovered.kimi),
    ...discovered.omp,
    ...ompSessionDependencies(discovered.omp),
    ...discovered.grok,
    ...(discovered.workbuddy || []).flat(),
    ...discovered.grok.map(grokSummaryPathFor),
    ...discovered.grok.map(grokSignalsPathFor),
    // db + WAL: non-empty WAL frames are part of the logical file; -shm and
    // 0-byte WAL sidecars are filtered inside filesSignature so read-only
    // SQLite scans cannot invalidate the whole-build signature by themselves.
    ...[
      ...(discovered.zcode || []),
      ...(discovered.opencode || []),
      ...(discovered.loomy || []),
      ...(discovered.teleagent || []),
      ...(discovered.codearts || []),
      ...discoverT3Databases({ home, env: process.env }),
      ...(discovered.devin || []),
      ...(discovered.trae || []),
      ...(discovered.traeCn || []),
    ].flatMap((dbPath) => [dbPath, `${dbPath}-wal`]),
    ...(discovered.antigravity || []).flatMap((dbPath) => [
      dbPath,
      `${dbPath}-wal`,
      `${dbPath}-journal`,
      ...antigravityTranscriptPathsFor(dbPath),
    ]),
    ...[...new Set((discovered.antigravity || []).map((dbPath) =>
      path.join(path.dirname(path.dirname(dbPath)), "conversation_summaries.db")))].flatMap((summaryDb) => [
      summaryDb,
      `${summaryDb}-wal`,
    ]),
    ...(discovered.qoder || []),
    ...(discovered.qoderCn || []),
  ])}|ag:${ANTIGRAVITY_EXTRACTOR_REVISION}|ct:1|zg:${gatewayPolicy.key}`;
  if (!force && gatewayCacheMatches && !retryZcodeScan && !retryOpencodeScan && !retryKimiScan && !retryOmpScan && !retryAstudioScan && !retryAntigravityScan && previousMeta?.version === SIDECAR_VERSION && previousMeta.signature === signature) {
    await writeAtomic(metaPath, `${JSON.stringify({ ...previousMeta, checked_at: new Date().toISOString() })}\n`, metaHash);
    return projectZcodeGatewayRows(await readSidecarAsync(sidecarPath), gatewayPolicy);
  }

  const previousRows = previousMeta?.version === SIDECAR_VERSION
    ? await readSidecarAsync(sidecarPath)
    : [];
  const previousRowsByFile = new Map(previousRows
    .filter((row) => typeof row?._cache_key === "string")
    .map((row) => [row._cache_key, row]));
  const previousFiles = previousMeta?.version === SIDECAR_VERSION && previousMeta.files
    ? previousMeta.files
    : {};
  let archive = [];
  let protectArchive = false;
  try {
    if (!archiveOk && sidecarOk && hashes?.sidecar) {
      // The validated current sidecar is newer than the rollback generation.
      archive = await readSidecarAsync(sidecarPath);
    } else if (!archiveOk) {
      const priorDigest = await fileDigest(sessionArchivePath(home) + ".previous");
      // A power loss before the metadata swap leaves the *current* manifest
      // describing the two .previous files. After the swap use its predecessor.
      if (priorDigest && [hashes?.archive, rollbackHashes?.archive].includes(priorDigest)) {
        archive = await readSessionArchiveAsync(home, { previousOnly: true, rollbackHash: priorDigest });
      } else {
        protectArchive = true;
        console.warn("[sessions] No verified rollback archive, preserving snapshot");
      }
    } else {
      archive = await readSessionArchiveAsync(home, { fallback: true, rollbackHash: rollbackHashes?.archive });
    }
  } catch (error) {
    if (!(error instanceof SyntaxError || ["Z_DATA_ERROR", "Z_BUF_ERROR"].includes(error.code))) throw error;
    // No readable backup. Serve the remaining sources without overwriting evidence.
    protectArchive = true;
    console.warn("[sessions] Archive damaged, preserving original and serving local data");
  }
  let fallbackRows = [];
  if (!archive.length) {
    if (sidecarOk) fallbackRows = await readSidecarAsync(sidecarPath);
    if (!fallbackRows.length && (!sidecarOk || !previousMeta)) {
      const priorDigest = await fileDigest(sidecarPath + ".previous");
      if (priorDigest && [hashes?.sidecar, rollbackHashes?.sidecar].includes(priorDigest)) {
        fallbackRows = await readSidecarAsync(sidecarPath + ".previous");
      }
    }
  }
  const archiveSeed = archive.length ? archive : fallbackRows.map((row, index) => ({
    ...row, _cache_key: row._cache_key || `legacy:${row.session_hash}:${index}`,
  }));
  const seenClaudeMessages = new Set();
  const seenClaudeRecords = new Set();
  const nextFiles = {};
  const sessions = [];
  const entries = [
    ...discovered.claude.map((filePaths) => ({ source: "claude", filePath: filePaths, scan: scanClaudeSession })),
    ...discovered.codex.map((filePaths) => ({ source: "codex", filePath: filePaths, scan: scanCodexSession })),
    ...discovered.grok.map((filePath) => ({ source: "grok", filePath, scan: scanGrokSession })),
    ...(discovered.zcode.length ? [{
      source: "zcode",
      filePath: discovered.zcode,
      // Read the gateway once for the whole scan and let both installs
      // reconcile against it (see reconcileGatewaySessionCredits).
      scan: async (paths) => {
        let gatewayRows = [];
        let failed = gatewayPolicy.proof.status === "unavailable";
        try {
          if (!failed) gatewayRows = legacyGatewaySessionRows(gatewayPolicy.cursors, "zcode", process.env, gatewayPolicy.proof);
        } catch { failed = true; }
        const rows = await scanZcodeSessions(paths, { gatewayRows, gatewayPolicy });
        for (const row of rows) {
          const incomplete = row.gateway_usage_policy.native_input_incomplete;
          row.gateway_usage_status = incomplete ? (failed ? "unavailable" : "unverified") :
            row.gateway_usage_policy.native_only ? "native_only" : gatewayPolicy.proof.status;
          if (incomplete) {
            row.usage_is_incomplete = true;
            row.usage_precision = "reported_incomplete";
            row.cost_is_partial = true;
            row.usage_precision_by_component = { input: "reported_incomplete", cache_read: "reported_incomplete",
              output: "reported", cache_write: "reported", reasoning: "reported", cost: "estimated" };
          }
        }
        if (failed) Object.defineProperty(rows, "gatewayUnavailable", { value: true });
        return rows;
      },
    }] : []),
    ...(discovered.opencode.length ? [{ source: "opencode", filePath: discovered.opencode, scan: scanOpencodeSessions }] : []),
    ...((discovered.loomy || []).length ? [{ source: "loomy", filePath: discovered.loomy, scan: (paths) => scanOpencodeSessions(paths, { source: "loomy" }) }] : []),
    ...((discovered.teleagent || []).length ? [{ source: "teleagent", filePath: discovered.teleagent, scan: (paths) => scanOpencodeSessions(paths, { source: "teleagent" }) }] : []),
    ...((discovered.codearts || []).length ? [{ source: "codearts", filePath: discovered.codearts, scan: (paths) => scanOpencodeSessions(paths, { source: "codearts" }) }] : []),
    ...((discovered.trae || []).length ? [{ source: "trae", filePath: discovered.trae, scan: (paths) => scanTraeSessions(paths, { source: "trae" }) }] : []),
    ...((discovered.traeCn || []).length ? [{ source: "trae-cn", filePath: discovered.traeCn, scan: scanTraeCnSessions }] : []),
    ...((discovered.autoclaw || []).length ? [{ source: "autoclaw", filePath: discovered.autoclaw, scan: scanAutoClawSession }] : []),
    ...((discovered.cola || []).length ? [{ source: "cola", filePath: discovered.cola, scan: scanColaSession }] : []),
    ...((discovered.cowork || []).length ? [{ source: "tuanjie-cowork", filePath: discovered.cowork, scan: scanCoworkChat }] : []),
    ...((discovered.junie || []).length ? [{ source: "junie", filePath: discovered.junie, scan: scanJunieSession }] : []),
    ...((discovered.opencodereview || []).length ? [{ source: "opencodereview", filePath: discovered.opencodereview, scan: scanOpenCodeReviewSession }] : []),
    ...((discovered.amp || []).length ? [{ source: "amp", filePath: discovered.amp, scan: scanAmpSession }] : []),
    ...((discovered.raccoon || []).map((filePath) => ({ source: "raccoon", filePath, scan: scanRaccoonSession }))),
    ...(discovered.antigravity || []).map((filePath) => ({ source: "antigravity", filePath, scan: scanAntigravitySession })),
    ...(discovered.workbuddy || []).map((filePaths) => ({
      // The domestic and the international edition are two products with two
      // ledgers, so each conversation keeps the source of the home it came from.
      source: workbuddySourceForPath(filePaths[0]),
      filePath: filePaths,
      scan: scanWorkbuddySession,
    })),
    ...(discovered.kimi.length ? [{ source: "kimi", filePath: discovered.kimi, scan: scanKimiSessions }] : []),
    ...(discovered.kiro?.length ? [{
      source: "kiro",
      filePath: discovered.kiro,
      scan: scanKiroSessions,
    }] : []),
    ...(discovered.qoder || []).map((filePath) => ({
      source: "qoder",
      filePath,
      scan: (file) => scanQoderSession(file, "qoder"),
    })),
    ...(discovered.qoderCn || []).map((filePath) => ({
      source: "qoder-cn",
      filePath,
      scan: (file) => scanQoderSession(file, "qoder-cn"),
    })),
    ...(discovered.omp?.length ? [{ source: "omp", filePath: discovered.omp, scan: scanOmpSessions }] : []),
    ...((discovered.minimaxCode || []).map((filePath) => ({
      source: "minimax-code",
      filePath,
      scan: scanMinimaxCodeSession,
    }))),
    ...(discovered.devin?.length ? [{ source: "devin", filePath: discovered.devin, scan: scanDevinSessions }] : []),
  ];
  // Files we could not turn into a row (permission denied, half-written line,
  // vanished mid-scan). Swallowing these silently made sessions disappear with
  // no signal at all; count them so the API can say so.
  let skippedFiles = 0;
  let incompleteZcodeScan = false;
  let incompleteOpencodeScan = false;
  let incompleteKimiScan = false;
  let incompleteOmpScan = false;
  let incompleteAstudioScan = false;
  let incompleteAntigravityScan = false;
  const pendingAntigravityFailedKeys = readAntigravityIncompleteKeys(incompleteAntigravityPath);
  const nextAntigravityFailedKeys = new Set();
  // A retry is a per-source decision. Gating every entry on every marker meant
  // one locked database (ZCode, held open by its app) also invalidated the
  // per-file cache for Codex's 266 rollouts and Claude's transcripts — measured
  // 17.3s of the 28.9s per-build cost on 2026-10-27 (KI-033). Only the source
  // whose own marker is set re-reads itself; everything else keeps its row.
  //
  // Re-reading is not free either, so it is capped: after the marker's retry
  // budget is spent, a one-row readability probe decides — a recovered database
  // heals on the very next build, a permanently locked one stops costing a full
  // re-read per request. The probe runs at most once per build.
  // After a marker's retry budget is spent, a one-row readability probe decides
  // (see the sourceRetryDue comment above). Give every database source the same
  // self-heal zcode got: once the db is readable again, it rescans on the very
  // next build instead of staying frozen until an unrelated stat change. Each
  // source probes its own db paths (opencode and loomy are distinct databases).
  const buildRescanDue = (marker, pathsForSource) => {
    let probed; // memoized: at most one probe per source per build
    return () => {
      if (!marker) return false;
      if (incompleteRetryDue(marker)) return true;
      if (probed === undefined) probed = !!databaseSourceReadable(pathsForSource);
      return probed;
    };
  };
  const rescanDueBySource = {
    zcode: buildRescanDue(incompleteZcodeMarker, discovered.zcode),
    opencode: buildRescanDue(incompleteOpencodeMarker, discovered.opencode),
    loomy: buildRescanDue(incompleteOpencodeMarker, discovered.loomy),
    teleagent: buildRescanDue(incompleteOpencodeMarker, discovered.teleagent),
    kimi: buildRescanDue(incompleteKimiMarker, discovered.kimi),
    omp: buildRescanDue(incompleteOmpMarker, discovered.omp),
  };
  const sourceRetryDue = (source) => {
    const due = rescanDueBySource[source];
    return due ? due() : false;
  };
  // Which sources were actually re-read from disk in THIS build. A marker may
  // only be cleared by a source that really re-scanned successfully: clearing
  // it from a cache-served build would discard the retry the marker exists for
  // (a throttled source would silently lose its pending rescan).
  const rescannedSources = new Set();
  for (const entry of entries) {
    const cacheKey = sessionFileCacheKey(entry.source, entry.filePath);
    const rawStatKey = analyticsEntryStatKey(entry.source, entry.filePath);
    const statKey = rawStatKey && entry.source === "zcode" ? rawStatKey + "|" + gatewayPolicy.key : rawStatKey;
    if (!statKey) {
      skippedFiles += 1;
      if (entry.source === "zcode") incompleteZcodeScan = true;
      if (isOpencodeFamilySource(entry.source)) incompleteOpencodeScan = true;
      if (entry.source === "kimi") incompleteKimiScan = true;
      if (entry.source === "omp") incompleteOmpScan = true;
      if (entry.source === "antigravity") {
        incompleteAntigravityScan = true;
        nextAntigravityFailedKeys.add(cacheKey);
        const retained = previousRowsByFile.get(cacheKey);
        if (retained && retained.version === SIDECAR_VERSION) sessions.push(retained);
      }
      continue;
    }
    const forceAntigravityRetry = entry.source === "antigravity" && pendingAntigravityFailedKeys.has(cacheKey);
    let rows = null;
    if (!forceAntigravityRetry && !sourceRetryDue(entry.source) && previousFiles[cacheKey]?.stat_key === statKey &&
        (!force || (!isDatabaseBackedSessionSource(entry.source) && await fileStillReadable(entry.filePath)))) {
      if (entry.source === "zcode" || entry.source === "devin" || isOpencodeFamilySource(entry.source)
          || entry.source === "trae" || entry.source === "trae-cn"
          || entry.source === "kimi" || entry.source === "omp") {
        // One db scans to many cached rows; recover them all from the previous
        // pass. An empty recovery means the sidecar lost its rows — rescan.
        const cached = previousRows.filter((row) => row?.source === entry.source && !row.archived);
        rows = cached.length ? cached : null;
      } else {
        const row = previousRowsByFile.get(cacheKey) || null;
        if (row && entry.source === "codex") applyCodexTitleOverlay(row, entry.filePath);
        if (row && entry.source === "antigravity") applyAntigravityMetadataOverlay(row, entry.filePath);
        rows = row ? [row] : null;
      }
    }
    let entryFailed = false;
    if (!rows) {
      try {
        const scanned = entry.source === "claude"
          ? await scanClaudeSession(entry.filePath, { seenMessages: seenClaudeMessages, seenRecordHashes: seenClaudeRecords })
          : await entry.scan(entry.filePath);
        rows = Array.isArray(scanned) ? scanned.filter(Boolean) : (scanned ? [scanned] : []);
        if (entry.source === "zcode" && scanned?.gatewayUnavailable) {
          entryFailed = true;
          incompleteZcodeScan = true;
          skippedFiles += 1;
        } else if (entry.source === "antigravity" && rows.some((row) => row?._antigravity_db_read_failed)) {
          entryFailed = true;
          incompleteAntigravityScan = true;
          nextAntigravityFailedKeys.add(cacheKey);
          skippedFiles += 1;
          const retained = previousRowsByFile.get(cacheKey);
          rows = retained && retained.version === SIDECAR_VERSION ? [retained] : [];
        } else {
          rescannedSources.add(entry.source);
        }
      } catch (error) {
        // One active/partial session must not poison the sidecar, but do not
        // pretend it never existed either.
        entryFailed = true;
        skippedFiles += 1;
        if (entry.source === "zcode") incompleteZcodeScan = true;
        if (isOpencodeFamilySource(entry.source)) incompleteOpencodeScan = true;
        if (entry.source === "opencode") incompleteOpencodeScan = true;
        if (entry.source === "kimi") incompleteKimiScan = true;
        if (entry.source === "omp") incompleteOmpScan = true;
        if (entry.source === "antigravity") {
          incompleteAntigravityScan = true;
          nextAntigravityFailedKeys.add(cacheKey);
          const retained = previousRowsByFile.get(cacheKey);
          rows = retained && retained.version === SIDECAR_VERSION ? [retained] : [];
        } else {
          rows = [];
        }
        if (!process.env.NODE_TEST_CONTEXT) {
          console.warn(`[session-analytics] skipped ${entry.source} session file: ${error?.message || error}`);
        }
      }
    }
    for (const row of rows) {
      if (!row.session_id && !row.total_tokens && !row.turns && !row.credits) continue;
      if (entry.source === "claude") {
        for (const event of row._archive_usage_events || []) seenClaudeMessages.add(event.hash);
      }
      repriceSessionRecord(row);
      // A one-way file hash enables incremental reuse without persisting or
      // exposing the user's local session path. ZCode's rows all share one db,
      // so key each by the db path plus its session id; a bare session id as a
      // separate path element would be path.resolve()d against the process cwd
      // and never match across runs.
      row._cache_key = (entry.source === "zcode" || entry.source === "devin" || isOpencodeFamilySource(entry.source)
        || entry.source === "trae" || entry.source === "trae-cn"
        || entry.source === "kimi" || entry.source === "omp") && (row.session_id || row.session_hash)
        ? `${cacheKey}#${sessionHash(entry.source, row.session_id || row.session_hash)}`
        : cacheKey;
      sessions.push(row);
    }
    if (rows.length > 0 && !entryFailed) nextFiles[cacheKey] = { stat_key: statKey };
  }
  if (incompleteZcodeScan) {
    await writeIncompleteMarker(incompleteZcodePath, incompleteZcodeMarker);
    // ZCode databases form one deduplicated inventory. If any read fails, retain its last
    // complete rows even on a forced refresh; skippedFiles still reports that
    // these rows could not be refreshed. Older cache schemas must be rebuilt.
    const scannedZcode = new Set(sessions.filter(row => row.source === "zcode").map(row => row.session_hash));
    sessions.push(...(await readSidecarAsync(sidecarPath)).filter((row) =>
      row.source === "zcode" && row.version === SIDECAR_VERSION && !scannedZcode.has(row.session_hash)));
  }
  if (incompleteOpencodeScan) {
    await writeIncompleteMarker(incompleteOpencodePath, incompleteOpencodeMarker);
    sessions.push(...(await readSidecarAsync(sidecarPath)).filter((row) =>
      isOpencodeFamilySource(row.source) && row.version === SIDECAR_VERSION));
  }
  // dsh (DeepSeek Harness) stores one compressed transcript per conversation,
  // so like OpenCode it is read after the file sources and cached by its own
  // stat key rather than a file stat.
  for (const sourceName of [DSH_SOURCE, QUWORK_SOURCE]) {
    for (const { row, statKey } of await readDshSessions({ home, verifyRead: force, source: sourceName })) {
      const cacheKey = sourceName + "|" + (row.session_id || row.session_hash);
      if (!force && previousFiles[cacheKey]?.stat_key === statKey) {
        const cached = previousRowsByFile.get(cacheKey);
        if (cached) {
          sessions.push(cached);
          nextFiles[cacheKey] = previousFiles[cacheKey];
          continue;
        }
      }
      row._cache_key = cacheKey;
      repriceSessionRecord(row);
      sessions.push(row);
      nextFiles[cacheKey] = { stat_key: statKey };
    }
  }

  // AStudio keeps its conversation inventory in one SQLite db
  // (userdata/state.sqlite): projection_threads carries title/model/timestamps
  // and provider_runtime_events carries cumulative per-thread token counters.
  // Like dsh it is a database rather than a file list, so it hangs off the
  // main loop with its own stat key; only threads that actually produced
  // token usage become rows. A locked or unreadable db keeps the last
  // complete snapshot (the marker below re-reads it on the next build).
  let astudioRows = [];
  try {
    astudioRows = await readAstudioSessions({ home, verifyRead: force });
  } catch (error) {
    incompleteAstudioScan = true;
    if (!process.env.NODE_TEST_CONTEXT) {
      console.warn(`[session-analytics] skipped astudio session db: ${error?.message || error}`);
    }
  }
  for (const { row, statKey } of astudioRows) {
    if (!row.session_hash) row.session_hash = sessionHash("astudio", row.session_id || row.model);
    const cacheKey = "astudio|" + (row.session_id || row.session_hash);
    if (!force && previousFiles[cacheKey]?.stat_key === statKey) {
      const cached = previousRowsByFile.get(cacheKey);
      if (cached) {
        sessions.push(cached);
        nextFiles[cacheKey] = previousFiles[cacheKey];
        continue;
      }
    }
    row._cache_key = cacheKey;
    repriceSessionRecord(row);
    sessions.push(row);
    nextFiles[cacheKey] = { stat_key: statKey };
  }



  if (incompleteKimiScan) {
    await writeIncompleteMarker(incompleteKimiPath, incompleteKimiMarker);
    sessions.push(...(await readSidecarAsync(sidecarPath)).filter((row) => row.source === "kimi" && row.version === SIDECAR_VERSION));
  }
  if (incompleteOmpScan) {
    await writeIncompleteMarker(incompleteOmpPath, incompleteOmpMarker);
    sessions.push(...(await readSidecarAsync(sidecarPath)).filter((row) => row.source === "omp" && row.version === SIDECAR_VERSION));
  }
  if (incompleteAstudioScan) {
    await writeIncompleteMarker(incompleteAstudioPath, incompleteAstudioMarker);
    sessions.push(...(await readSidecarAsync(sidecarPath)).filter((row) => row.source === "astudio" && row.version === SIDECAR_VERSION));
  }
  if (incompleteAntigravityScan) {
    await writeIncompleteMarker(incompleteAntigravityPath, incompleteAntigravityMarker, Date.now(), {
      failed_keys: [...nextAntigravityFailedKeys],
    });
  }
  // Composer metadata is local evidence of activity, never a second input
  // to the official Cursor usage queue. Do not persist titles or bubble IDs.
  if (fs.existsSync(composerDb)) {
    try {
      const { parseComposerSessions } = require("./cursor-composer-sessions");
      for (const item of parseComposerSessions({ dbPath: composerDb, activityOnly: true }).sessions) {
        const start = item.createdAtMs || item.firstBubbleAtMs;
        const end = item.lastUpdatedAtMs || item.lastBubbleAtMs || start;
        if (!item.composerId || !item.turns.user || !start || !Number.isFinite(new Date(end).getTime()) ||
            !Number.isFinite(new Date(start).getTime())) continue;
        const hash = sessionHash("cursor", item.composerId);
        sessions.push({
          version: SIDECAR_VERSION, source: "cursor", session_hash: hash,
          _cache_key: "cursor:" + hash, turns: item.turns.user,
          started_at: new Date(start).toISOString(), ended_at: new Date(end).toISOString(),
          duration_ms: Math.max(0, end - start), model: "unknown",
          usage_source: "cursor-composer-activity", usage_is_incomplete: true,
          cost_is_partial: true, tokens: emptyTotals(), total_tokens: 0,
        });
      }
    } catch {
      console.warn("[sessions] Cursor Composer unavailable, retaining archived activity");
    }
  }
  const archived = reconcileSessionArchive(sessions, archiveSeed);
  for (const row of archived.retained) {
    if (!row.model_usage?.length && Number.isFinite(row.cost_usd)) row.cost_source = "archive_saved";
    repriceSessionRecord(row);
  }
  sessions.push(...archived.retained);
  const t3SessionIds = sessions
    .filter((row) => (row.source === "antigravity" || row.source === "kiro") && row.session_id)
    .map((row) => row.session_id);
  const t3Metadata = readT3NativeMetadata(t3SessionIds, { home, env: process.env });
  if (t3Metadata.size) {
    for (const row of sessions) {
      if (row.source !== "antigravity" && row.source !== "kiro") continue;
      const metadata = t3Metadata.get(`${row.source}\0${row.session_id}`);
      if (!metadata) continue;
      if (metadata.title) row.title = metadata.title;
      if (!row.parent_session_id && metadata.parentSessionId) {
        row.parent_session_id = metadata.parentSessionId;
      } else if (row.parent_session_id && metadata.parentSessionId
        && row.parent_session_id !== metadata.parentSessionId) {
        row.parent_session_id = null;
        row.parent_link_conflict = true;
      }
      if (metadata.title || metadata.parentSessionId) row.status_source = "t3-code-session-metadata";
    }
  }
  sessions.sort((a, b) => String(b.ended_at || "").localeCompare(String(a.ended_at || "")));
  // A failed file or database scan used to block ALL persistence, which had a
  // catastrophic cold-start mode: if the very first build already hit an
  // unreadable database (ZCode is locked while its app is open), no cache was
  // ever written, so every later build re-parsed every source — 28.9s vs 1.3s
  // on real data (KI-033).
  //
  // Never let a partial build overwrite a complete one, but let a partial build
  // write the first snapshot: healthy sources are keyed in nextFiles and reused,
  // and the source that failed never reaches nextFiles[cacheKey], so its rows
  // are re-read next build regardless of TTL. Its last complete rows are served
  // meanwhile (pushed above) and its marker keeps the retry state.
  //
  // Unreadable discovery directories stay a hard stop even on a first build:
  // there the inventory itself is unknown, so a snapshot could silently drop
  // whole providers.
  const completeScan = !skippedFiles && !incompleteZcodeScan && !incompleteOpencodeScan && !incompleteKimiScan && !incompleteOmpScan && !incompleteAstudioScan && !incompleteAntigravityScan;
  if (!protectArchive && incompleteDirs.length === 0 && (completeScan || !hasPreviousSnapshot)) {
    const archiveHash = await publish(sessionArchivePath(home), await serializeSessionArchiveAsync(archived.snapshots), hashes?.archive, archiveDigest);
    const content = sessions.map(serializeSessionRecord).join("\n") + (sessions.length ? "\n" : "");
    const sidecarHash = await publish(sidecarPath, content, hashes?.sidecar, sidecarDigest);
    const generatedAt = new Date().toISOString();
    await publish(metaPath, `${JSON.stringify({
      version: SIDECAR_VERSION,
      hashes: { sidecar: sidecarHash, archive: archiveHash },
      signature,
      zcode_gateway_policy: gatewayPolicy.key,
      generated_at: generatedAt,
      checked_at: generatedAt,
      files: nextFiles,
    })}\n`, previousMeta && metaHash, metaHash);
    // Only a source that actually re-read itself in this build may clear its
    // marker. A throttled source serves cached rows and leaves its marker in
    // place, so the pending rescan is not silently dropped.
    if (rescannedSources.has("zcode")) await fsp.rm(incompleteZcodePath, { force: true });
    if (rescannedSources.has("opencode") || rescannedSources.has("loomy")) await fsp.rm(incompleteOpencodePath, { force: true });
    if (rescannedSources.has("kimi")) await fsp.rm(incompleteKimiPath, { force: true });
    if (rescannedSources.has("omp")) await fsp.rm(incompleteOmpPath, { force: true });
    if (!incompleteAntigravityScan && incompleteAntigravityMarker && nextAntigravityFailedKeys.size === 0) {
      await fsp.rm(incompleteAntigravityPath, { force: true });
    }
  }
  // Non-enumerable so the array still behaves exactly like a plain row list
  // for every existing caller (map/filter/JSON of the rows is unaffected).
  Object.defineProperty(sessions, "skippedFiles", { value: skippedFiles, enumerable: false });
  Object.defineProperty(sessions, "incompleteDirs", { value: incompleteDirs, enumerable: false });
  return projectZcodeGatewayRows(sessions, gatewayPolicy);
}

// A cold scan walks every local Claude/Codex/Grok session file. Period switches
// can issue overlapping requests while that scan is still running; share the
// promise per home so those requests wait for one scan instead of multiplying
// the disk work and racing the atomic sidecar write.
const sessionAnalyticsBuilds = new Map();

function buildSessionAnalytics(options = {}) {
  const normalizedOptions = options && typeof options === "object" ? options : {};
  const home = path.resolve(String(normalizedOptions.home || os.homedir()));
  const force = Boolean(normalizedOptions.force);
  const existing = sessionAnalyticsBuilds.get(home);
  // Joining an in-flight build is only correct when that build is at least as
  // thorough as what this caller asked for. A refresh that landed while a plain
  // build was running used to be handed the un-refreshed result: the spinner
  // stopped and nothing had actually been re-scanned. Chain instead of joining
  // — never run two scans at once, they race the atomic sidecar write.
  if (existing && (!force || existing.force)) return existing.promise;

  const run = () => buildSessionAnalyticsInternal({ ...normalizedOptions, home, force });
  const promise = existing ? existing.promise.then(run, run) : run();
  const entry = { promise, force: force || Boolean(existing?.force) };
  sessionAnalyticsBuilds.set(home, entry);
  const clear = () => {
    if (sessionAnalyticsBuilds.get(home) === entry) sessionAnalyticsBuilds.delete(home);
  };
  promise.then(clear, clear);
  return promise;
}

// Does a session overlap the [from, to] day window? Testing started_at alone
// dropped every session that began before the window and ended inside it —
// exactly the long/resumed ones, which also sort to the top because the sort
// key is ended_at. On real data a 7-day window lost 6 sessions, the largest
// 224M tokens. Treat the window as an interval intersection instead.
function sessionDayContext({ timeZone, offsetMinutes } = {}) {
  let formatter = null;
  if (timeZone) {
    try {
      formatter = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" });
    } catch { /* invalid zone uses the caller's offset or UTC */ }
  }
  return { formatter, offsetMinutes };
}

function sessionUsageDay(timestamp, { formatter, offsetMinutes } = {}) {
  const date = new Date(timestamp);
  if (!Number.isFinite(date.getTime())) return "";
  if (formatter) {
    try {
      const parts = formatter.formatToParts(date);
      const part = (name) => parts.find((p) => p.type === name)?.value;
      return `${part("year")}-${part("month")}-${part("day")}`;
    } catch { /* fall back to the caller's offset or UTC */ }
  }
  return new Date(date.getTime() + (Number.isFinite(offsetMinutes) ? offsetMinutes * 60_000 : 0)).toISOString().slice(0, 10);
}

function withinDayRange(row, from, to, context) {
  if (!from && !to) return true;
  const startDay = sessionUsageDay(row?.started_at || row?.ended_at || "", context);
  const endDay = sessionUsageDay(row?.ended_at || row?.started_at || "", context);
  if (from && (!endDay || endDay < from)) return false;
  if (to && (!startDay || startDay > to)) return false;
  return true;
}

function scopeSessionUsage(row, from, to, context, { includeCost = true } = {}) {
  if ((!from && !to) || !Array.isArray(row.usage_buckets)) return { ...row };
  const buckets = row.usage_buckets.filter((bucket) => {
    const day = sessionUsageDay(bucket.timestamp, context);
    return (!from || day >= from) && (!to || day <= to);
  });
  const tokens = emptyTotals();
  const byModel = new Map();
  for (const bucket of buckets) {
    addTotals(tokens, bucket);
    const model = byModel.get(bucket.model) || { model: bucket.model, ...emptyTotals(), usage_events: 0 };
    addTotals(model, bucket);
    mergeUsageMetadata(model, bucket);
    if (!bucket.usage_events) model.usage_events += 1;
    byModel.set(bucket.model, model);
  }
  const scoped = { ...row, tokens, total_tokens: tokens.total_tokens,
    model_usage: [...byModel.values()], usage_buckets: buckets, cost_usd: 0,
    lifetime_total_tokens: row.total_tokens, lifetime_cost_usd: row.cost_usd };
  return includeCost ? repriceSessionRecord(scoped) : scoped;
}

function summarizeSessions(sessions, { from = "", to = "", includeSessions = true, timeZone, offsetMinutes } = {}) {
  const context = sessionDayContext({ timeZone, offsetMinutes });
  const filtered = annotateThreadUsage((sessions || [])
    .filter((row) => withinDayRange(row, from, to, context))
    // Efficiency is a session-lifetime metric: both tokens and edit turns
    // must describe that same population. The browser scopes consumption
    // separately; do not divide in-range tokens by lifetime edit counts here.
    .map((row) => ({ ...row })));
  const byModel = new Map();
  const subagents = new Map();
  const totals = {
    sessions: 0,
    productive_sessions: 0,
    one_shot_sessions: 0,
    edit_turns: 0,
    retries: 0,
    total_tokens: 0,
    cost_usd: 0,
    performance: normalizePerformance(),
    edit_tokens: 0,
    edit_cost_usd: 0,
  };
  for (const row of filtered) {
    totals.sessions += 1;
    if (row.productive) totals.productive_sessions += 1;
    if (row.first_pass ?? row.one_shot) totals.one_shot_sessions += 1;
    totals.edit_turns += finite(row.edit_turns);
    totals.retries += finite(row.retry_turns);
    totals.total_tokens += finite(row.total_tokens);
    totals.cost_usd += finite(row.cost_usd);
    totals.performance = mergePerformance(totals.performance, row.performance);
    if (row.productive) {
      totals.edit_tokens += finite(row.total_tokens);
      totals.edit_cost_usd += finite(row.cost_usd);
    }

    // One session contributes a row to EVERY model it used, so per-model
    // `sessions` counts "sessions that touched this model" and the column does
    // NOT sum to summary.sessions (a session that switched models mid-thread
    // is counted once per model). Token, cost, edit_turn and edit_token columns
    // DO sum exactly - only the session headcount overlaps. Read the session
    // total from summary.sessions / session_count, never by summing this column;
    // test/session-analytics.test.js locks both halves of that contract.
    const usageRows = modelUsageForAggregation(row);
    const primaryModel = usageRows[0]?.model || "unknown";
    for (const usage of usageRows) {
      const key = usage.model || "unknown";
      const agg = byModel.get(key) || {
        model: key,
        sessions: 0,
        productive_sessions: 0,
        one_shot_sessions: 0,
        edit_turns: 0,
        retries: 0,
        total_tokens: 0,
        cost_usd: 0,
        performance: normalizePerformance(),
        edit_tokens: 0,
        edit_cost_usd: 0,
        usage_events: 0,
        rerouted_usage_events: 0,
        long_context_usage_events: 0,
        model_attribution: "selected",
      };
      agg.sessions += 1;
      if (row.productive) agg.productive_sessions += 1;
      if (row.first_pass ?? row.one_shot) agg.one_shot_sessions += 1;
      agg.total_tokens += finite(usage.total_tokens);
      agg.cost_usd += finite(usage.cost_usd);
      agg.performance = mergePerformance(agg.performance, usage.performance);
      agg.usage_events += finite(usage.usage_events);
      agg.rerouted_usage_events += finite(usage.rerouted_usage_events);
      agg.long_context_usage_events += finite(usage.long_context_usage_events);
      if (usage.model_attribution === "effective") agg.model_attribution = "effective";
      // Numerator and denominator of tokens_per_edit / cost_per_edit must come
      // from the same population, so both are per model: an edit turn is a
      // turn, and turn_context names the model that owns it. Giving one model
      // the whole session's edit_turns but only its own slice of the tokens
      // understated the ratio and broke sum(edit_tokens) == summary.edit_tokens.
      agg.edit_turns += finite(usage.edit_turns);
      if (row.productive) {
        agg.edit_tokens += finite(usage.total_tokens);
        agg.edit_cost_usd += finite(usage.cost_usd);
      }
      // Retries are deliberately NOT split. A retry is detected from the user
      // prompt, and user_message / turn_context ordering is not stable in Codex
      // rollouts (1332 one way vs 1139 the other across 400 local files), so a
      // per-model retry would name the wrong turn about as often as the right
      // one. Attributing them to the busiest model keeps the column summing to
      // summary.retries without claiming a precision the log cannot support.
      if (key === primaryModel) agg.retries += finite(row.retry_turns);
      byModel.set(key, agg);
    }
    if ((row.source === "codex" || row.source === "zcode" || isOpencodeFamilySource(row.source)) && row.parent_session_hash) {
      const name = row.agent_role || row.agent_nickname || "subagent";
      const sub = subagents.get(name) || {
        name,
        calls: 0,
        sessions: 0,
        total_tokens: 0,
        cost_usd: 0,
        attribution: "observed-child-session",
      };
      sub.calls += 1;
      sub.sessions += 1;
      sub.total_tokens += finite(row.total_tokens);
      sub.cost_usd += finite(row.cost_usd);
      subagents.set(name, sub);
      continue;
    }
    // Codex and ZCode children are first-class rows. A spawn call in the parent is
    // a control-plane event, not token usage, so do not mix in an estimate.
    if (row.source === "codex" || row.source === "zcode" || isOpencodeFamilySource(row.source)) continue;
    for (const [name, calls] of Object.entries(row.subagent_types || {})) {
      const sub = subagents.get(name) || { name, calls: 0, sessions: 0, total_tokens: 0, cost_usd: 0 };
      sub.calls += finite(calls);
      sub.sessions += 1;
      // Token allocation is an explicit estimate because vendor logs do not
      // consistently expose child usage separately.
      const share = Math.min(1, finite(calls) / Math.max(1, finite(row.turns)));
      sub.total_tokens += finite(row.total_tokens) * share;
      sub.cost_usd += finite(row.cost_usd) * share;
      subagents.set(name, sub);
    }
  }
  const by_model = [...byModel.values()].map((row) => ({
    ...row,
    productive_rate: row.sessions ? row.productive_sessions / row.sessions : null,
    one_shot_rate: row.productive_sessions ? row.one_shot_sessions / row.productive_sessions : null,
    edit_sessions: row.productive_sessions,
    first_pass_sessions: row.one_shot_sessions,
    edit_session_rate: row.sessions ? row.productive_sessions / row.sessions : null,
    first_pass_rate: row.productive_sessions ? row.one_shot_sessions / row.productive_sessions : null,
    tokens_per_edit: row.edit_turns ? row.edit_tokens / row.edit_turns : null,
    cost_per_edit: row.edit_turns ? row.edit_cost_usd / row.edit_turns : null,
  })).sort((a, b) => b.edit_turns - a.edit_turns || b.productive_sessions - a.productive_sessions || b.sessions - a.sessions);
  return {
    available: filtered.length > 0,
    // Local filesystem paths and raw session ids are required internally for
    // Git attribution and the local-only session browser, but never leave the
    // Node process through API/CSV payloads.
    sessions: includeSessions
      ? filtered.map(({
        project_ref: _projectRef,
        session_id: _sessionId,
        parent_session_id: _parentSessionId,
        forked_from_id: _forkedFromId,
        parent_session_hash: _parentSessionHash,
        root_session_hash: _rootSessionHash,
        agent_nickname: _agentNickname,
        agent_role: _agentRole,
        thread_source: _threadSource,
        parent_link_conflict: _parentLinkConflict,
        orphaned_subagent: _orphanedSubagent,
        title: _title,
        _cache_key: _cacheKey,
        ...row
      }) => row)
      : [],
    session_count: filtered.length,
    summary: {
      ...totals,
      productive_rate: totals.sessions ? totals.productive_sessions / totals.sessions : null,
      one_shot_rate: totals.productive_sessions ? totals.one_shot_sessions / totals.productive_sessions : null,
      edit_sessions: totals.productive_sessions,
      first_pass_sessions: totals.one_shot_sessions,
      edit_session_rate: totals.sessions ? totals.productive_sessions / totals.sessions : null,
      first_pass_rate: totals.productive_sessions ? totals.one_shot_sessions / totals.productive_sessions : null,
      tokens_per_edit: totals.edit_turns ? totals.edit_tokens / totals.edit_turns : null,
      cost_per_edit: totals.edit_turns ? totals.edit_cost_usd / totals.edit_turns : null,
    },
    by_model,
    subagents: [...subagents.values()].sort((a, b) => b.calls - a.calls),
    provenance: {
      source: "local-session-log",
      confidence: "observed",
      privacy: "metadata-only",
      methodology: "edit-turn-v2",
      edit_turn: "user turn containing an observed edit tool",
      first_pass: "exactly one edit turn and no repeated user request",
    },
  };
}

// Build the resume command a user can run to continue a past session. The
// session id is a vendor-generated UUID and never contains user prose.
function resumeCommandFor(source, sessionId) {
  const id = typeof sessionId === "string" ? sessionId.trim() : "";
  // Session ids come from local log files, which can be edited by other local
  // processes. Only emit an unquoted shell token so copying the suggested
  // command can never smuggle whitespace, flags, or shell metacharacters into
  // the user's terminal. Claude also has a small set of legacy non-UUID ids,
  // so keep the accepted alphabet broader than UUID while still shell-safe.
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(id)) return null;
  if (source === "claude") return `claude --resume ${id}`;
  if (source === "codex") return `codex resume ${id}`;
  if (source === "opencode") return `opencode --session ${id}`;
  if (source === "loomy") return `loomy --session ${id}`;
  if (source === "teleagent") return `teleagent --session ${id}`;
  if (source === "kimi") return `kimi --session ${id}`;
  // Grok Build: `grok --resume <session-id>` (also accepts a title). The
  // command must still be run from the session's project_ref cwd.
  if (source === "grok") return `grok --resume ${id}`;
  if (source === "omp") return `omp --resume ${id}`;
  return null;
}

function toSessionBrowserRow(row) {
  const tokens = row.tokens && typeof row.tokens === "object" ? row.tokens : {};
  return {
    session_hash: row.session_hash,
    archived: Boolean(row.archived),
    session_id: row.session_id || null,
    parent_session_id: row.parent_session_id || null,
    parent_session_hash: row.parent_session_hash || null,
    root_session_hash: row.root_session_hash || row.session_hash,
    thread_kind: row.parent_session_id ? "subagent" : "root",
    agent_nickname: row.agent_nickname || null,
    agent_role: row.agent_role || null,
    orphaned_subagent: Boolean(row.orphaned_subagent),
    parent_link_conflict: Boolean(row.parent_link_conflict),
    title: row.title || null,
    source: row.source,
    live_status: row.live_status || null,
    turn_ended: typeof row.turn_ended === "boolean" ? row.turn_ended : null,
    last_used_at: row.last_used_at || null,
    status_source: row.status_source || null,
    ...(Number.isFinite(row.session_store_bytes) ? {
      session_store_bytes: row.session_store_bytes,
      session_store_metric: row.session_store_metric,
      bytes_per_1k_tokens: (row.lifetime_total_tokens ?? row.total_tokens) > 0
        ? row.session_store_bytes * 1000 / (row.lifetime_total_tokens ?? row.total_tokens) : null,
    } : {}),
    project_key: row.project_key,
    // project_ref (the local cwd) only ever travels over the local API so the
    // browser can show where a session ran and compose a resume command.
    project_ref: row.project_ref || null,
    model: row.model,
    model_usage: modelUsageForAggregation(row),
    ...(Array.isArray(row.usage_buckets) ? { usage_buckets: row.usage_buckets } : {}),
    performance: normalizePerformance(row.performance),
    started_at: row.started_at || null,
    ended_at: row.ended_at || null,
    duration_ms: finite(row.duration_ms),
    turns: finite(row.turns),
    edit_turns: finite(row.edit_turns),
    retry_turns: finite(row.retry_turns),
    subagent_calls: finite(row.subagent_calls),
    input_tokens: finite(tokens.input_tokens),
    cached_input_tokens: finite(tokens.cached_input_tokens),
    cache_creation_input_tokens: finite(tokens.cache_creation_input_tokens),
    output_tokens: finite(tokens.output_tokens),
    reasoning_output_tokens: finite(tokens.reasoning_output_tokens),
    direct_subagent_count: finite(row.direct_subagent_count),
    descendant_subagent_count: finite(row.descendant_subagent_count),
    own_total_tokens: finite(row.total_tokens),
    subagent_total_tokens: finite(row.subagent_total_tokens),
    combined_total_tokens: finite(row.combined_total_tokens || row.total_tokens),
    total_tokens: finite(row.total_tokens),
    // Credits are a fractional per-request figure, so a conversation's total is a
    // sum of floats: 0.1 + 0.1 + 0.1 arrives as 0.30000000000000004 and the row
    // would print that. Round at the boundary instead of in every consumer.
    credits: Math.round(finite(row.credits) * 100) / 100,
    own_cost_usd: finite(row.cost_usd),
    subagent_cost_usd: finite(row.subagent_cost_usd),
    combined_cost_usd: finite(row.combined_cost_usd || row.cost_usd),
    cost_usd: finite(row.cost_usd),
    cost_source: row.cost_source || null,
    usage_source: row.usage_source || null,
    performance_source: row.performance_source || null,
    usage_precision: row.usage_precision || null,
    gateway_usage_status: row.gateway_usage_status || null,
    usage_is_incomplete: Boolean(row.usage_is_incomplete),
    cost_is_partial: Boolean(row.cost_is_partial),
    usage_events: finite(row.usage_events),
    model_calls: finite(row.model_calls),
    api_duration_ms: finite(row.api_duration_ms),
    context_tokens_used: finite(row.context_tokens_used),
    context_window_tokens: finite(row.context_window_tokens),
    context_usage_percent: finite(row.context_usage_percent),
    tool_calls: finite(row.tool_calls),
    tool_failures: finite(row.tool_failures),
    error_count: finite(row.error_count),
    compaction_count: finite(row.compaction_count),
    productive: Boolean(row.productive),
    first_pass: Boolean(row.first_pass ?? row.one_shot),
    resume_command: row.archived ? null : resumeCommandFor(row.source, row.session_id),
  };
}

// Claude writes several on-disk files for one logical session (resumes and
// sub-agent sidechains) that all carry the same session id, so scanning yields
// multiple rows sharing an identical session_hash. Merge those fragments into
// one resumable session for the browser: sum the (non-overlapping) per-file
// token/turn counts, span the timestamps, and keep the agent-authored title.
// This also gives the UI a stable, unique key per row.
function mergeSessionFragments(rows, { includeCost = true } = {}) {
  const byHash = new Map();
  for (const row of rows || []) {
    const key = row.session_hash;
    const cur = byHash.get(key);
    if (!cur) {
      byHash.set(key, {
        ...row,
        tokens: row.tokens && typeof row.tokens === "object" ? { ...row.tokens } : emptyTotals(),
        model_usage: normalizeModelUsageRows(row.model_usage),
        performance: normalizePerformance(row.performance),
        _repr_tokens: finite(row.total_tokens),
      });
      continue;
    }
    cur.turns = finite(cur.turns) + finite(row.turns);
    cur.edit_turns = finite(cur.edit_turns) + finite(row.edit_turns);
    cur.retry_turns = finite(cur.retry_turns) + finite(row.retry_turns);
    cur.performance = mergePerformance(cur.performance, row.performance);
    cur.subagent_calls = finite(cur.subagent_calls) + finite(row.subagent_calls);
    addTotals(cur.tokens, row.tokens);
    if (Array.isArray(row.usage_buckets)) {
      cur.usage_buckets = [...(cur.usage_buckets || []), ...row.usage_buckets];
    }
    cur.model_usage = normalizeModelUsageRows([
      ...(cur.model_usage || []),
      ...(row.model_usage || []),
    ]);
    // P06-A: capture both sides' token weight *before* the totals are summed, so
    // a legacy untagged row with real usage keeps its unknown provenance instead
    // of being relabelled by a precise sibling.
    const curTokensBefore = finite(cur.total_tokens);
    const rowTokens = finite(row.total_tokens);
    cur.total_tokens = finite(cur.total_tokens) + finite(row.total_tokens);
    if (Number.isFinite(row.session_store_bytes)) cur.session_store_bytes = finite(cur.session_store_bytes) + row.session_store_bytes;
    cur.cost_usd = finite(cur.cost_usd) + finite(row.cost_usd);
    cur.provider_cost_usd = finite(cur.provider_cost_usd) + finite(row.provider_cost_usd);
    cur.usage_events = finite(cur.usage_events) + finite(row.usage_events);
    cur.model_calls = finite(cur.model_calls) + finite(row.model_calls);
    cur.api_duration_ms = finite(cur.api_duration_ms) + finite(row.api_duration_ms);
    cur.tool_calls = finite(cur.tool_calls) + finite(row.tool_calls);
    cur.tool_failures = finite(cur.tool_failures) + finite(row.tool_failures);
    cur.error_count = finite(cur.error_count) + finite(row.error_count);
    cur.compaction_count = finite(cur.compaction_count) + finite(row.compaction_count);
    cur.context_tokens_used = Math.max(finite(cur.context_tokens_used), finite(row.context_tokens_used));
    cur.context_window_tokens = Math.max(finite(cur.context_window_tokens), finite(row.context_window_tokens));
    cur.context_usage_percent = Math.max(finite(cur.context_usage_percent), finite(row.context_usage_percent));
    cur.usage_is_incomplete = Boolean(cur.usage_is_incomplete) || Boolean(row.usage_is_incomplete);
    cur.cost_is_partial = Boolean(cur.cost_is_partial) || Boolean(row.cost_is_partial);
    // TT-PRECISION-V1 P02: merge through the frozen contract so a legacy `null`
    // sibling can neither be promoted to `exact` nor misread as `reported`.
    // P06-A: the merge is token-aware — an untagged side that already carries
    // usage is unknown provenance, not an empty initialiser.
    const mergedPrecision = mergeUsagePrecisionWithTokens(
      cur.usage_precision,
      row.usage_precision,
      { currentTokens: curTokensBefore, nextTokens: rowTokens },
    );
    if (mergedPrecision) cur.usage_precision = mergedPrecision;
    const mergedComponents = mergeComponentPrecision(
      cur.usage_precision_by_component,
      row.usage_precision_by_component,
    );
    if (mergedComponents) cur.usage_precision_by_component = mergedComponents;
    if (cur.cost_source !== row.cost_source) cur.cost_source = "mixed";
    cur.productive = Boolean(cur.productive) || Boolean(row.productive);
    cur.active_ms = finite(cur.active_ms) + finite(row.active_ms);
    if (!cur.title && row.title) cur.title = row.title;
    const rowUsedAt = Date.parse(row.last_used_at || "");
    const curUsedAt = Date.parse(cur.last_used_at || "");
    if (Number.isFinite(rowUsedAt) && (!Number.isFinite(curUsedAt) || rowUsedAt >= curUsedAt)) {
      cur.last_used_at = row.last_used_at || null;
      cur.live_status = row.live_status || null;
      cur.turn_ended = typeof row.turn_ended === "boolean" ? row.turn_ended : null;
      if (row.status_source) cur.status_source = row.status_source;
    }
    if (!cur.parent_session_id && row.parent_session_id) cur.parent_session_id = row.parent_session_id;
    if (cur.parent_session_id && row.parent_session_id && cur.parent_session_id !== row.parent_session_id) {
      cur.parent_session_id = null;
      cur.parent_link_conflict = true;
    }
    if (!cur.forked_from_id && row.forked_from_id) cur.forked_from_id = row.forked_from_id;
    if (!cur.agent_nickname && row.agent_nickname) cur.agent_nickname = row.agent_nickname;
    if (!cur.agent_role && row.agent_role) cur.agent_role = row.agent_role;
    // Legacy records (including Claude) have no per-model usage, so retain
    // their busiest-fragment model as a display label. Codex model_usage is
    // merged independently and overrides this representative during repricing.
    if (finite(row.total_tokens) > finite(cur._repr_tokens)) {
      cur._repr_tokens = finite(row.total_tokens);
      if (row.model && row.model !== "unknown") cur.model = row.model;
      // Project needs its own guard: a subagent running in a git worktree has
      // that throwaway directory as its cwd, so the busiest fragment can label
      // the whole session with a temp name like "agent-a3cb8089a11d3471a" and
      // point project_ref at a directory that no longer exists. Only let a
      // worktree fragment name the session when nothing better is available.
      if (!isWorktreeRef(row.project_ref) || isWorktreeRef(cur.project_ref)) {
        cur.project_key = row.project_key;
        cur.project_ref = row.project_ref;
      }
    }
    if (row.started_at && (!cur.started_at || row.started_at < cur.started_at)) cur.started_at = row.started_at;
    if (row.ended_at && (!cur.ended_at || row.ended_at > cur.ended_at)) cur.ended_at = row.ended_at;
  }
  const merged = [];
  for (const row of byHash.values()) {
    delete row._repr_tokens;
    // Active time is additive across fragments (see IDLE_GAP_MS); the
    // wall-clock span between first and last line is not.
    row.duration_ms = finite(row.active_ms);
    row.first_pass = finite(row.edit_turns) === 1 && finite(row.retry_turns) === 0;
    row.one_shot = row.first_pass;
    // Only a complete per-model breakdown can reprice merged usage safely.
    // Claude fragments may use different models: their summed cost is exact,
    // while charging all tokens at the representative model changes that sum.
    if (includeCost && row.model_usage.length > 0) repriceSessionRecord(row);
    else row.cost_per_edit = row.edit_turns > 0 ? finite(row.cost_usd) / row.edit_turns : null;
    merged.push(row);
  }
  return merged;
}

// Attach exact Codex/ZCode parent→child usage without changing the
// authoritative per-session total_tokens field. Combined fields are derived
// views only, so summing total_tokens across all rows still equals the global
// usage ledger. ZCode joins the same lineage pass: its subagent/workflow
// children carry parent_session_id from the session table, so the browser can
// nest them under their parent and count them as its subagents.
function annotateThreadUsage(rows) {
  const byId = new Map();
  const childrenById = new Map();
  const linkedParentById = new Map();
  const identity = (row, id = row.session_id) => `${row.source}\u0000${id}`;

  for (const row of rows || []) {
    if (!["codex", "zcode", "kiro", "antigravity"].includes(row?.source)
      && !isOpencodeFamilySource(row?.source)) continue;
    if (typeof row.session_id !== "string" || !row.session_id) continue;
    const existing = byId.get(identity(row));
    if (existing && existing !== row) {
      existing.parent_link_conflict = true;
      row.parent_link_conflict = true;
      continue;
    }
    byId.set(identity(row), row);
  }

  function hasParentCycle(start) {
    const seen = new Set();
    let current = start;
    while (current?.parent_session_id && byId.has(identity(current, current.parent_session_id))) {
      if (seen.has(identity(current)) || current.parent_session_id === current.session_id) return true;
      seen.add(identity(current));
      current = byId.get(identity(current, current.parent_session_id));
    }
    return false;
  }

  for (const row of byId.values()) {
    const parentId = typeof row.parent_session_id === "string" ? row.parent_session_id.trim() : "";
    if (!parentId) continue;
    const parentKey = identity(row, parentId);
    if (row.parent_link_conflict || hasParentCycle(row)) {
      row.parent_link_conflict = true;
      continue;
    }
    if (!byId.has(parentKey)) {
      row.orphaned_subagent = true;
      continue;
    }
    const children = childrenById.get(parentKey) || [];
    children.push(row);
    childrenById.set(parentKey, children);
    linkedParentById.set(identity(row), parentKey);
  }

  const memo = new Map();
  function aggregate(row, visiting = new Set()) {
    if (memo.has(identity(row))) return memo.get(identity(row));
    if (visiting.has(identity(row))) {
      row.parent_link_conflict = true;
      return { count: 0, tokens: 0, cost: 0 };
    }
    const nextVisiting = new Set(visiting);
    nextVisiting.add(identity(row));
    let count = 0;
    let tokens = 0;
    let cost = 0;
    for (const child of childrenById.get(identity(row)) || []) {
      const nested = aggregate(child, nextVisiting);
      count += 1 + nested.count;
      tokens += finite(child.total_tokens) + nested.tokens;
      cost += finite(child.cost_usd) + nested.cost;
    }
    const result = { count, tokens, cost };
    memo.set(identity(row), result);
    return result;
  }

  function rootFor(row) {
    const seen = new Set([identity(row)]);
    let current = row;
    while (current && linkedParentById.has(identity(current))) {
      const linkedParentId = linkedParentById.get(identity(current));
      if (seen.has(linkedParentId)) {
        row.parent_link_conflict = true;
        break;
      }
      seen.add(linkedParentId);
      current = byId.get(linkedParentId);
    }
    return current || row;
  }

  for (const row of rows || []) {
    const threadAware = (["codex", "zcode", "kiro", "antigravity"].includes(row.source)
      || isOpencodeFamilySource(row.source))
      && typeof row.session_id === "string" && row.session_id;
    row.own_total_tokens = finite(row.total_tokens);
    row.own_cost_usd = finite(row.cost_usd);
    row.direct_subagent_count = threadAware
      ? (childrenById.get(identity(row)) || []).length
      : 0;
    const nested = threadAware
      ? aggregate(row)
      : { count: 0, tokens: 0, cost: 0 };
    row.descendant_subagent_count = nested.count;
    row.subagent_total_tokens = nested.tokens;
    row.subagent_cost_usd = nested.cost;
    row.combined_total_tokens = finite(row.total_tokens) + nested.tokens;
    row.combined_cost_usd = finite(row.cost_usd) + nested.cost;
    if (threadAware) {
      const parent = byId.get(linkedParentById.get(identity(row)));
      row.parent_session_hash = parent?.session_hash || null;
      row.root_session_hash = rootFor(row).session_hash || row.session_hash;
    }
  }
  return rows;
}

// Local-only session list for the dashboard session browser. Unlike
// summarizeSessions (cloud/CSV safe), this retains session_id + project_ref so
// the UI can offer one-click resume. Callers must only expose it over the
// local API.
// Qoder bills in credits and its transcripts report all-zero token counters,
// so the "spent tokens" rule below would hide every real conversation. These
// editions stay listed with an explicit 0 — no synthetic tokens are invented.
const CREDIT_BILLED_SESSION_SOURCES = new Set(["qoder", "qoder-cn"]);

function isRunningAntigravitySession(row) {
  return row.source === "antigravity" && row.live_status === "running";
}

function isCursorActivity(row) {
  return row.source === "cursor" && row.usage_source === "cursor-composer-activity" && row.turns > 0;
}

function hasSessionBrowserUsage(row) {
  return finite(row.total_tokens) > 0 ||
    isCursorActivity(row) ||
    CREDIT_BILLED_SESSION_SOURCES.has(row.source) ||
    isRunningAntigravitySession(row);
}

function hasScopedSessionBrowserUsage(row) {
  return !Array.isArray(row.usage_buckets) || finite(row.total_tokens) > 0 ||
    isCursorActivity(row) ||
    isRunningAntigravitySession(row);
}

function buildMergedSessionIndex(sessions) {
  return mergeSessionFragments(sessions)
    // Only sessions that actually spent tokens are worth listing. This drops
    // two kinds of noise: non-session logs under ~/.claude/projects
    // (skill-injections.jsonl, journal.jsonl, …), and sessions abandoned before
    // the model replied. Both render as "unknown · 0 tokens · $0.00" rows with
    // no model, no cost and nothing to analyze. Credit-billed sources are
    // exempt: their zero is the honest number, not noise.
    .filter(hasSessionBrowserUsage);
}

function projectMergedSessionIndex(mergedSessions, { from = "", to = "", limit = 0, timeZone, offsetMinutes } = {}) {
  const context = sessionDayContext({ timeZone, offsetMinutes });
  const filtered = annotateThreadUsage((mergedSessions || [])
    .filter((row) => withinDayRange(row, from, to, context))
    .map((row) => scopeSessionUsage(row, from, to, context))
    .filter(hasScopedSessionBrowserUsage));
  filtered.sort((a, b) => String(b.ended_at || "").localeCompare(String(a.ended_at || "")));
  const cap = Number(limit) > 0 ? Number(limit) : 0;
  const limited = cap > 0 ? filtered.slice(0, cap) : filtered;
  return {
    available: filtered.length > 0,
    session_count: filtered.length,
    returned_count: limited.length,
    sessions: limited.map(toSessionBrowserRow),
  };
}

function listSessionsForBrowser(sessions, options = {}) {
  const { from = "", to = "", limit = 0, timeZone, offsetMinutes } = options;
  const projected = projectMergedSessionIndex(buildMergedSessionIndex(sessions), {
    from, to, limit, timeZone, offsetMinutes,
  });
  return {
    ...projected,
    skipped_files: finite(sessions?.skippedFiles),
    provenance: {
      source: "local-session-log",
      confidence: "observed",
      privacy: "metadata-only",
      scope: "local-only",
    },
  };
}

// Speed uses the browser's fragment merge and date scope. It does not need to
// reprice every usage bucket or construct browser rows and thread totals.
function createSessionSpeedProjection({ from = "", to = "", timeZone, offsetMinutes } = {}) {
  const context = sessionDayContext({ timeZone, offsetMinutes });
  return (fragments) => {
    const normalized = fragments.map((row) => {
      const modelUsage = normalizeModelUsageRows(row.model_usage);
      return {
        ...row,
        model: modelUsage.length > 1 ? "mixed" : modelUsage[0]?.model || row.model,
        model_usage: modelUsage,
      };
    });
    const [session] = mergeSessionFragments(normalized, { includeCost: false });
    if (!session || !hasSessionBrowserUsage(session) || !withinDayRange(session, from, to, context)) return null;
    const scoped = scopeSessionUsage(session, from, to, context, { includeCost: false });
    if (!hasScopedSessionBrowserUsage(scoped)) return null;
    const performance = normalizePerformance(scoped.performance);
    const usage = normalizeModelUsageRows(scoped.model_usage);
    const modelUsage = usage.length > 0 ? usage : [{
      model: normalizeSessionModel(scoped.model) || "unknown",
      output_tokens: scoped.tokens?.output_tokens,
      performance,
    }];
    return { modelUsage, performance };
  };
}

function sessionsToCsv(rows, options = {}) {
  // Keep the original CSV columns/order for existing importers. Callers that
  // need to distinguish incomplete measured usage can explicitly opt in; both
  // forms serialize exactly the same already-projected authoritative totals.
  const columns = ["session_hash", "source", "project_key", "model", "model_usage_json", "started_at", "ended_at", "duration_ms", "turns", "edit_turns", "retry_turns", "subagent_calls", "total_tokens", "cost_usd", "productive", "first_pass", "one_shot"];
  if (options?.includePrecision === true) columns.push("usage_precision", "gateway_usage_status");
  const escape = (value) => `"${String(value ?? "").replaceAll('"', '""')}"`;
  const valueFor = (row, key) => key === "model_usage_json"
    ? JSON.stringify(row.model_usage || [])
    : row[key];
  return [columns.join(","), ...(rows || []).map((row) => columns.map((key) => escape(valueFor(row, key))).join(","))].join("\n") + "\n";
}

module.exports = {
  SIDECAR_VERSION,
  resolveSessionSidecarPath,
  readSessionSidecar: readSidecar,
  repriceSessionRecord,
  readZcodeGatewayPolicy,
  projectZcodeGatewayRow,
  sessionHash,
  antigravityBlobTitleFromBuffer,
  scanClaudeSession,
  scanQoderSession,
  scanWorkbuddySession,
  readDshSessions,
  buildDshSessionRow,
  resolveOpencodeDatabase,
  groupWorkbuddyConversationFiles,
  scanCodexSession,
  scanGrokSession,
  scanZcodeSessions,
  reconcileGatewaySessionCredits,
  scanTraeSessions,
  scanTraeCnSessions,
  scanOpencodeSessions,
  scanKimiSessions,
  scanKiroSessions,
  scanKiroSessionFile,
  scanOmpSessions,
  scanOmpSession,
  scanMinimaxCodeSession,
  scanDevinSessions,
  scanRaccoonSession,
  buildSessionAnalytics,
  summarizeSessions,
  listSessionsForBrowser,
  buildMergedSessionIndex,
  projectMergedSessionIndex,
  createSessionSpeedProjection,
  resumeCommandFor,
  sessionsToCsv,
  providerRoots,
  discoverSessionFiles,
  dedupeClaudeFilesAcrossRoots,
  analyticsEntryStatKey,
  resetOpencodeInputCacheForTests,
  getOpencodeInputCacheStatsForTests,
  resetDshIncrementalCacheForTests,
  getDshIncrementalStatsForTests,
  readAntigravityTranscriptChunks,
  applyWallClockSpeed,
  applyQoderSessionUsageEstimates,
};
