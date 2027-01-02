const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const crypto = require("node:crypto");
const readline = require("node:readline");
const { setImmediate: yieldToRequests } = require("node:timers/promises");
const { createAsyncQueueReader } = require("./async-queue-reader");
const { iterateQueueLines, UPLOAD_INFLIGHT_FILE } = require("./upload-queue");
const { applyAccountViewPendingOverlay } = require("./account-pending-overlay");
// TT-OAI-V5 R3 W01-A: the TRAE double-count guard now lives in one module so
// the upload chain (sync → loadCostEvidenceRows) and this panel chain execute
// the exact same rule instead of drifting copies.
const { applyTraeDoubleCountGuard } = require("./cost-evidence");
const { DEFAULT_BASE_URL, resolveRuntimeConfig, assertInsforgeRuntime, normalizeInstanceBaseUrl, clearDeviceIdentity, resetInstanceState } = require("./runtime-config");
const {
  filterRowsByUsageScope,
  getSourceScope,
  isOfficialSupplementRow,
  listExcludedSources,
  normalizeUsageScope,
} = require("./source-metadata");
const { accountSlugFor, fetchAccountUsage, fetchAccountFunction, mintAccessToken, waitForAccountAuth, seedAccessTokenCache, decodeJwtExpMs, invalidateCloudAccountPayloadCache, getCloudAccountSessionGeneration, accountViewUpstreamTimeoutMs } = require("./cloud-account");
const { resetCloudDeviceUsage, readCloudUsageReset } = require("./cloud-usage-reset");
const { isTerminalSource } = require("./terminal-sources");
// TT-PRECISION-V1 P03: precision is aggregated next to the token totals, never
// folded into them.
const {
  emptyPrecisionBuckets,
  addPrecisionTokens,
  describeAggregatePrecision,
  deriveCostView,
  resolveRowUsagePrecision,
  normalizeUsagePrecision,
  hasPrecisionValue,
  TOKEN_PRECISION_COMPONENTS,
} = require("./precision-contract");
const { isLoopbackHostname } = require("./loopback-host");
const { instanceFetch } = require("./instance-ca");
const { getOrCreateMachineId, computeStableMachineId } = require("./machine-id");
const { functionUrlFor, fetchFunctionResponse } = require("./function-url");
const { createCloudDeviceTokenStore } = require("./cloud-device-token");
const { parseBearerToken } = require("./bearer-token");
const { t3QuotaSourceConfig, isT3QuotaAuthorized, buildT3QuotaResponse } = require("./t3-quota-source");
const { writeJsonAtomicSync } = require("./atomic-json");
const { derivedCachePath, readDerivedJson, writeDerivedJson, invalidateDerivedJson } = require("./derived-cache");
const { SCHEMA: ACHIEVEMENTS_DISK_SCHEMA, MAX_BYTES: ACHIEVEMENTS_DISK_MAX_BYTES, projectAchievementsDiskCache } = require("./achievements-disk-cache");
const { astudioUsageRowsFromSessions } = require("./astudio-derived-rows");
const { inspectLock } = require("./fs");
const { captureBadgeEarnedValues } = require("./badge-earned-values");
const { fetchProviderServiceStatus } = require("./provider-status");
const { getTrackerRootDir, resolveTrackerPathsSync } = require("./tracker-paths");
const { readTraeEvidencePools } = require("./trae-fold-evidence");
const { formatUploadError } = require("./upload-throttle");
const {
  DAY_MS,
  LEADERBOARD_PROVIDER_COLUMNS,
  getSystemDeviceName,
  utcDayKey,
  isoWeekStartMs,
  tierForValue,
  leaderboardProviderColumn,
  leaderboardWindow,
  boundedCacheSet,
  timeZoneContextKey,
  trimOutput,
  normalizeRemoteHttpBaseUrl,
  parseCookieHeader,
  parseHostPort,
  originPortOf,
  hasAllowedLoopbackOrigin,
  json,
  buildProxyHeaders,
  isLegacyInclusiveCodexRow,
  normalizeQueueRow,
  resolveQueueRow,
  queueRowFoldKey,
} = require("./local-api/helpers");
const { handleMachineId, handleProviderStatus } = require("./local-api/routes");
const { handleLocalLeaderboard } = require("./local-api/leaderboard");
const { handleDaily, handleHourly, handleMonthly } = require("./local-api/trends");
const { buildLocalStatisticsDataContract } = require("./official-account/data-contract");
const { sumSupplementForRange } = require("./official-account/supplement");
const {
  buildSupplementScope,
  supplementTotalInRange,
  supplementDaysInRange,
  applyDailySupplement,
  applyMonthlySupplement,
  applySupplementToSources,
  officialSupplementRowsForWrapped,
} = require("./official-account/supplement-scope");
// TT-OAI-V4 W11 (P0 口径纠偏): the supplement is ordinary Codex consumption, so
// it has to carry a value as well as a token count. The estimator derives one
// blended $/token from this machine's own local Codex cost evidence.
const {
  buildCodexDailyCostIndex,
  estimateSupplementCost,
  supplementCostInRange,
  supplementCostByDay,
  summarizeSupplementCost,
} = require("./official-account/supplement-cost");
const settlementRules = require("./official-account/settlement-rules");
const { buildLocalModelIndex } = require("./official-account/settlement-cost");

// Opt-in additive contract for existing stats endpoints. Default responses stay
// byte-for-byte compatible with the frozen E3-D behavioral parity baseline;
// callers that need the unified contract request `?include_data_contract=1`.
function withOptionalStatisticsContract(url, payload, includeContract) {
  if (includeContract === true || url.searchParams.get("include_data_contract") === "1") {
    payload.data_contract = buildLocalStatisticsDataContract();
  }
  return payload;
}
const { handleProjectSummary, handleProjectDetail } = require("./local-api/projects");
const { handleSessionInsights } = require("./local-api/sessions");
const { createCheckinHandler, defaultRegistry: checkinRegistry } = require("./nectarlet/checkin");
const { createWelfareHandler } = require("./nectarlet/welfare/http");
const { createFundingHandler } = require("./nectarlet/funding-http");
const { readConfirmations } = require("./nectarlet/funding-store");
const { handleOverview } = require("./nectarlet/route");
const { handleSkillQuery } = require("./local-api/skills");
const { sendPetCatalog, sendPetPreferences } = require("./local-api/pets");
const { handleGithubStars, sendQueueRevision, sendTelemetryPreference } = require("./local-api/diagnostics");

const instanceFetchFor = (baseUrl) => (url, init) => instanceFetch(url, init, { baseUrl });

const SYNC_TIMEOUT_MS = 120_000;
// A failed account-view request should not stall every dashboard refresh
// while an expired session or unreachable backend keeps timing out. The first
// request still falls back normally; subsequent fan-out requests reuse that
// decision for a short cooldown and return local data immediately.
// Startup hiccups (backend cold start, one 502) used to trigger the full
// two-minute window and keep the "cloud summary unreachable" note on screen
// long after the cloud had recovered (owner report 2026-11-20). Give a first
// transient failure only a short breathing space; escalate to the long window
// when the same session keeps failing.
const ACCOUNT_VIEW_FIRST_FAILURE_BACKOFF_MS = 10_000;
const ACCOUNT_VIEW_FAILURE_BACKOFF_MS = 2 * 60_000;
// A failure after a healthy stretch is a fresh hiccup, not part of the last
// outage, so it starts from the short window again.
const ACCOUNT_VIEW_FAILURE_RETRY_WINDOW_MS = 60_000;
const TRACKER_BIN = path.resolve(__dirname, "../../bin/tracker.js");


// Avatar proxy (see /api/avatar-proxy below). In-memory LRU; survives the
// CLI server lifetime, which is good enough — the dashboard reloads cheaply.
const AVATAR_PROXY_TTL_MS = 60 * 60 * 1000; // 1h
const AVATAR_PROXY_MAX_BYTES = 512 * 1024; // 512 KiB per image
const AVATAR_PROXY_MAX_ENTRIES = 64;
const avatarProxyCache = new Map();

// ---------------------------------------------------------------------------
// Per-model pricing — delegated to src/lib/pricing/
//   - CURATED overrides (kiro-*, hy3-*, composer-*, kimi-for-coding, etc.)
//   - LiteLLM live data (mainstream claude / gpt-5 / gemini), 24h disk-cached
//   - Bundled seed snapshot for first-install / offline fallback
// ---------------------------------------------------------------------------

const {
  MODEL_PRICING,
  getModelPricing,
  computeRowSpeedTierSplit,


  computeRowCost,
  hasAuthoritativeRowCost,
  ensurePricingLoaded,
  getPricingRevision,
  getModelPricingInfo,
} = require("./pricing");

const {
  computeClaudeCategoryBreakdown,
  unsupportedSourcePayload: unsupportedCategoryPayload,
} = require("./claude-categorizer");

const { computeCodexContextBreakdown } = require("./codex-context-breakdown");
const { computeGrokContextBreakdown } = require("./grok-context-breakdown");
const { qoderCnEstimatedRows } = require("./qoder-cn-estimate");
const { joycodeTaskRows } = require("./joycode-usage");
const { raccoonOfficeUsageRows } = require("./raccoon-office-usage");
const { qoderIntlCreditRows, qoderIntlDisplayModel } = require("./qoder-intl-credits");
const { applyAccountViewQoderMerge } = require("./qoder-cn-account-merge");
const { applyAccountViewQoderIntlMerge } = require("./qoder-intl-account-merge");
const { repriceAccountModelCosts } = require("./reprice-account-costs");

const {
  deriveProjectKeyFromRef,
  resolveQoderProjectsDir,
  resolveAgent2ApiDbPath,
  CLAUDE_MEM_OBSERVER_PROJECT_REF,
} = require("./rollout");
const { readSqliteJsonRowsAsync } = require("./sqlite-reader");

// ---------------------------------------------------------------------------
// Queue data helpers
// ---------------------------------------------------------------------------

function resolveQueuePath() {
  return path.join(resolveTrackerPathsSync().trackerDir, "queue.jsonl");
}

// serve.js rebuilds the cold session sidecar in a CHILD process. While that
// runs, an in-process build here would duplicate the same ~100s scan and block
// this server's event loop — exactly the restart-window stall the child was
// created to avoid. These paths fall back to the stored sidecar (a plain file
// read) instead; the child writes the same file, so the next request after it
// exits sees the fresh snapshot.
function sessionsWarmupInFlight() {
  return process.env.TOKENTRACKER_SESSIONS_WARMING === "1";
}

// 57MB+ 会话侧车若在请求路径上同步 fs.readFileSync + 全量 JSON.parse，会连续把
// 单线程 HTTP 服务事件循环锁死 5 秒以上——导致 Windows 宿主的 3 秒 /healthz 探针
// 连续超时并强杀重启服务，正在加载的「用量」页直接断流。改为异步分片流式读取并每批
// yield，让 /healthz 与并发用量端点得以即时响应。
async function streamSessionSidecarLines(sidecarPath, onRow, { yieldEvery = 100 } = {}) {
  let stream;
  try {
    await fs.promises.access(sidecarPath, fs.constants.R_OK);
    stream = fs.createReadStream(sidecarPath, { encoding: "utf8", highWaterMark: 256 * 1024 });
  } catch {
    return;
  }
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  let processed = 0;
  let zcodePolicy;
  try {
    for await (const line of rl) {
      if (!line) continue;
      let session;
      try { session = JSON.parse(line); } catch { continue; }
      if (!session || typeof session !== "object") continue;
      if (session.source === "zcode") {
        const { readZcodeGatewayPolicy, projectZcodeGatewayRow } = require("./session-analytics");
        zcodePolicy ||= await readZcodeGatewayPolicy({ trackerDir: path.dirname(sidecarPath) });
        session = projectZcodeGatewayRow(session, zcodePolicy);
      }
      onRow(session);
      if (++processed % yieldEvery === 0) await yieldToRequests();
    }
  } catch {
    /* 侧车不可读/截断时降级为空，不影响主接口 */
  } finally {
    rl.close();
    stream.destroy();
  }
}

async function readSidecarGapRows(sidecarPath) {
  const rows = [];
  await streamSessionSidecarLines(sidecarPath, (session) => {
    if (typeof session.source === "string" && session.source && session.ended_at != null) {
      rows.push({ source: session.source, ended_at: session.ended_at });
    }
  });
  return rows;
}

// The whole session list, read the same streaming way. The warm-up window
// needs a FULL list (not just the gap columns), but reading it synchronously
// is exactly the stall this module exists to avoid: readSessionSidecar() does
// one fs.readFileSync of the whole ~55MB file plus a JSON.parse per line, and
// that measured 4.3s of blocked event loop on this machine — longer than the
// host's 3s health-check threshold, so the server got killed mid-request and
// every concurrent account read aborted in the same millisecond.
//
// The rows are repriced exactly like the synchronous reader does, so a warm
// fallback and a cold build produce byte-identical session records.
async function readSessionSidecarRows(sidecarPath) {
  const { repriceSessionRecord } = require("./session-analytics");
  const rows = [];
  await streamSessionSidecarLines(sidecarPath, (session) => {
    rows.push(repriceSessionRecord(session));
  });
  return rows;
}

// AStudio conversation sessions live in the session sidecar, not the queue —
// the queue is the billing ledger and AStudio bills points inside its own app,
// so its conversations never reach queue.jsonl. Like raccoon/joycode, derive
// its usage rows at read time so its usage-page card shares one aggregation
// path with the queue-backed cards (summary, daily, model breakdown, heatmap).
//
// New AStudio sessions carry per-model/per-time usage buckets: gateway
// settlements supply real model ids and timestamps, while the un-attributed
// cumulative remainder is an explicit "unknown" bucket. Older/unbucketed
// sidecar rows are still readable, but their legacy current-model attribution
// is not trusted: they are emitted as unknown model with canonical tokens
// (raw input minus cache reads) and unknown request counts. Never claim a
// session's current model for its whole historical usage.
async function astudioSidecarUsageRows(sidecarPath) {
  const sessions = [];
  await streamSessionSidecarLines(sidecarPath, (session) => {
    if (String(session?.source || "") === "astudio") sessions.push(session);
  });
  return astudioUsageRowsFromSessions(sessions);
}


// Pseudo-project written by the pre-fix claude-mem observer attribution;
// mirrored Claude Code sessions, not a real repository. Excluded at read
// time so historical rows never surface on the Project Usage panel. Derived
// from rollout.js's ref so a rename there cannot silently desync the filter.
const CLAUDE_MEM_OBSERVER_PROJECT_KEY = deriveProjectKeyFromRef(
  CLAUDE_MEM_OBSERVER_PROJECT_REF,
);
const PROJECT_USAGE_MAX_ENTRIES = 10;
const MAX_TIME_ZONE_CACHE_ENTRIES = 16;
const AGGREGATION_BATCH_ROWS = 256;

// One dashboard refresh fans out ~6 concurrent aggregate requests over the
// same queue generation. The queue reader already shares one parsed rows
// array per file signature, but everything DOWNSTREAM of it used to be
// recomputed per request: the derived-row merge (Qoder estimates/credits,
// JoyCode, 浣熊) and each endpoint's full O(rows) aggregation. Memoize those
// per (rows identity, params) so the fan-out shares one computation.
//
// The TTL is load-bearing for correctness, not just hygiene: the derived
// sources read their OWN files (JoyCode task history, Qoder spend/cookies,
// Raccoon) which can change while queue.jsonl stands still, so caching purely
// on queue identity could serve stale derived rows indefinitely. 10s bounds
// that staleness far below the dashboard's own 30s auto-refresh cadence, and
// any queue append changes the rows identity and invalidates immediately.
const READ_MEMO_TTL_MS = 10_000;
const READ_MEMO_MAX_KEYS = 16;

// Shared entry lifecycle for both memo flavors below. An entry is shareable
// while IN FLIGHT regardless of age (a slow machine's multi-second aggregation
// must not fork into duplicate computations), and its freshness clock starts
// when the compute SETTLES. Settled entries past the TTL are swept on the next
// insertion into the same bucket, so expired results don't pin their (large)
// row-array shells until an eviction cap happens to fire.
function memoRead(byKey, innerKey, compute) {
  const memo = byKey.get(innerKey);
  if (memo && (!memo.settled || Date.now() - memo.at < READ_MEMO_TTL_MS)) return memo.value;
  const now = Date.now();
  for (const [key, entry] of byKey) {
    if (entry.settled && now - entry.at >= READ_MEMO_TTL_MS) byKey.delete(key);
  }
  const entry = { at: now, settled: false, value: null };
  const pending = Promise.resolve()
    .then(compute)
    .then((value) => {
      entry.at = Date.now();
      entry.settled = true;
      return value;
    });
  entry.value = pending;
  byKey.set(innerKey, entry);
  // A failed computation must not poison the key for the TTL window: drop it
  // so the next request retries, while concurrent awaiters still share this
  // attempt's result (the rejected promise).
  pending.catch(() => {
    if (byKey.get(innerKey)?.value === pending) byKey.delete(innerKey);
  });
  return pending;
}

function createReadMemo() {
  const outer = new WeakMap();
  return function readMemo(outerKey, innerKey, compute) {
    let byKey = outer.get(outerKey);
    if (!byKey) {
      byKey = new Map();
      outer.set(outerKey, byKey);
    }
    return memoRead(byKey, innerKey, compute);
  };
}

// Same contract as createReadMemo, but the outer key is a queue-file signature
// STRING (dev:ino:size:mtimeNs:ctimeNs — the same fields the queue reader
// validates). Keying on the signature lets the memoized compute own the
// readQueueData call itself: a memo hit costs one lstat instead of a full
// 276MB/710MB SHA-256 re-validation, while any append/rewrite/replacement
// changes the signature and recomputes immediately.
function createSignatureReadMemo({ maxOuterKeys = 8 } = {}) {
  const outer = new Map();
  return function readMemo(outerKey, innerKey, compute) {
    let byKey = outer.get(outerKey);
    if (!byKey) {
      if (outer.size >= maxOuterKeys) outer.delete(outer.keys().next().value);
      byKey = new Map();
      outer.set(outerKey, byKey);
    }
    return memoRead(byKey, innerKey, compute);
  };
}

const scopedRowsReadMemo = createSignatureReadMemo();
const projectRowsReadMemo = createSignatureReadMemo();
const speedSessionTierReadMemo = createSignatureReadMemo();
// Retain the short TTL even though cold reads now yield. A sidecar that is
// actively receiving sessions can change on every visible-tab refresh.
const SPEED_TIER_TTL_MS = 60_000;
let speedTierTtl = { key: "", at: 0, value: null };
async function readSpeedTierWithTtl(cacheKey, signature, innerKey, compute) {
  const now = Date.now();
  if (speedTierTtl.value !== null && speedTierTtl.key === cacheKey && now - speedTierTtl.at < SPEED_TIER_TTL_MS) {
    return speedTierTtl.value;
  }
  const value = await speedSessionTierReadMemo(signature, innerKey, compute);
  speedTierTtl = { key: cacheKey, at: Date.now(), value };
  return value;
}
const modelBreakdownReadMemo = createReadMemo();
const projectSummaryReadMemo = createReadMemo();

// One lstat, not a read: the same signature fields createAsyncQueueReader
// validates, used purely as a memo key. "missing" for a not-yet-created queue
// (an empty read result keys identically, which is correct — no data).
function queueFileSignature(queuePath) {
  try {
    const stat = fs.statSync(queuePath, { bigint: true });
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
  } catch {
    return "missing";
  }
}

// Sentinel thrown by the memoized aggregates when the pricing catalog reloads
// mid-computation. The read-memo drops the throwing entry, so the endpoint's
// retry (handleLocalApi re-entry) recomputes against the new revision instead
// of serving a mix of two pricing catalogs.
const PRICING_REVISION_CHANGED = Symbol("pricing_revision_changed");

function cursorsMtimeMs(qp) {
  // AGENTS.md rule 36: once cursor-store-v2 is active the legacy cursors.json
  // is a frozen compat copy — its mtime stops moving and this memo key would
  // never invalidate, serving stale aggregates forever. The v2 manifest's
  // mtime moves on every committed generation, so prefer it and keep the
  // legacy stat as the fallback for installs that never adopted v2.
  const dir = path.dirname(qp);
  for (const signal of [
    path.join(dir, "cursor-store-v2", "manifest.json"),
    path.join(dir, "cursors.json"),
  ]) {
    try {
      return fs.statSync(signal).mtimeMs;
    } catch {}
  }
  return 0;
}

/**
 * Full per-row source/model aggregation behind /usage-model-breakdown.
 * Extracted verbatim from the endpoint so the read-memo can reuse its result
 * across the dashboard's request fan-out. Throws PRICING_REVISION_CHANGED
 * when the pricing catalog reloads mid-loop (the endpoint then retries).
 */
async function computeUsageModelBreakdownSources({ scopedRows, timeZoneContext, from, to, qp, allTime = false }) {
  const pricingRevision = getPricingRevision();
  const bySource = new Map();
  let processed = 0;
  for (const row of scopedRows) {
    if (++processed % AGGREGATION_BATCH_ROWS === 0) await yieldToRequests();
    const isUndated = !row.hour_start && row.date_unknown === true;
    if (!row.hour_start && !(allTime && isUndated)) continue;
    if (row.hour_start) {
      const day = rowDayKey(row, timeZoneContext);
      if (day < from || day > to) continue;
    }
    const src = row.source || "unknown";
    // Qoder's transcripts name their router, not a model ("gfmodel" for
    // GLM-5.3-Flash). The row keeps that id so the cloud ingest key stays
    // stable; the card shows the model Qoder's own client texts name.
    const mdl = (src === "qoder" || src === "qoder-cn") ? qoderIntlDisplayModel(row.model) : (row.model || "unknown");
    // Undated history gets its own model bucket so a dated unknown-model row
    // and the date-unconfirmed total are never merged into one misleading line.
    const mdlKey = isUndated ? `date-unknown:${mdl}` : mdl;
    if (!bySource.has(src))
      bySource.set(src, { source: src, source_scope: getSourceScope(src), totals: { total_tokens: 0, billable_total_tokens: 0, input_tokens: 0, output_tokens: 0, cached_input_tokens: 0, cache_creation_input_tokens: 0, reasoning_output_tokens: 0, conversation_count: 0, total_cost_usd: "0", cache_observed_input_tokens: 0 }, models: new Map() });
    const sa = bySource.get(src);
    sa.totals.total_tokens += row.total_tokens || 0;
    sa.totals.billable_total_tokens += row.billable_total_tokens ?? row.total_tokens ?? 0;
    sa.totals.input_tokens += row.input_tokens || 0;
    sa.totals.output_tokens += row.output_tokens || 0;
    sa.totals.cached_input_tokens += row.cached_input_tokens || 0;
    sa.totals.cache_creation_input_tokens += row.cache_creation_input_tokens || 0;
    sa.totals.reasoning_output_tokens += row.reasoning_output_tokens || 0;
    if (isUndated) {
      sa.totals.date_unknown_tokens = (sa.totals.date_unknown_tokens || 0) + (row.total_tokens || 0);
    }
    // TRAE CN bill money (credits/¥, parser-captured from the official bill):
    // display metrics for the dashboard's credits card — they ride alongside
    // the token columns and never enter total_cost_usd (owner ruling: the
    // ceiling-fold accounting stays untouched). Assigned only when the row
    // carries credits, so sources without bill money keep the exact payload
    // shape they always had.
    if (Number(row.credits) > 0) {
      sa.totals.credits = Math.round(((sa.totals.credits || 0) + Number(row.credits)) * 1e6) / 1e6;
    }
    if (Number(row.cost_cny) > 0) {
      sa.totals.cost_cny = Math.round(((sa.totals.cost_cny || 0) + Number(row.cost_cny)) * 1e6) / 1e6;
    }
    // Cache-coverage signal (TRAE CN request ledger only): input-side
    // volume from rows actually carrying the client's exact_* fields.
    // Undefined on every other source's rows, so the sum stays 0 there.
    if (row.cache_observed_input_tokens != null) {
      sa.totals.cache_observed_input_tokens = (sa.totals.cache_observed_input_tokens || 0) +
        (Number(row.cache_observed_input_tokens) || 0);
    }
    // Request-only sources (#948: credit-billed transcripts that report no
    // tokens) carry their activity solely as conversation_count — thread it
    // through so the dashboard can surface "0 tokens / N requests".
    sa.totals.conversation_count += row.conversation_count || 0;
    if (row.conversation_count_unknown) sa.totals.conversation_count_unknown = true;
    if (row.cost_is_partial) sa.totals.cost_is_partial = true;
    if (!sa.models.has(mdlKey))
      sa.models.set(mdlKey, { model: mdl, model_id: mdlKey, pricing: getModelPricingInfo(mdl, { source: src }), totals: { total_tokens: 0, billable_total_tokens: 0, input_tokens: 0, output_tokens: 0, cached_input_tokens: 0, cache_creation_input_tokens: 0, reasoning_output_tokens: 0, conversation_count: 0, total_cost_usd: "0", cache_observed_input_tokens: 0 }, speed_tiers: { priority: emptySpeedTierAccumulator(), ultrafast: emptySpeedTierAccumulator() } });
    const ma = sa.models.get(mdlKey);
    // #975: Codex Fast/Ultrafast subsets ride queue rows only when nonzero
    // (other sources never carry them). Aggregate tokens per tier; the
    // per-tier cost comes from differencing computeRowCost on synthetic
    // rows, so the premium math stays single-sourced in the pricing module.
    accumulateSpeedTiers(ma.speed_tiers, row);
    // Same source list computeRowCost prices from, so a credits-derived
    // source (qoder) is labelled as tool-reported instead of being called
    // an estimate from model pricing it never had.
    const reportedCost = hasAuthoritativeRowCost(src, row.model) && Number(row.total_cost_usd) > 0;
    const costSource = reportedCost ? "provider_reported" : "model_pricing";
    ma.cost_source = ma.cost_source && ma.cost_source !== costSource ? "mixed" : costSource;
    ma.totals.total_tokens += row.total_tokens || 0;
    ma.totals.billable_total_tokens += row.billable_total_tokens ?? row.total_tokens ?? 0;
    ma.totals.input_tokens += row.input_tokens || 0;
    ma.totals.output_tokens += row.output_tokens || 0;
    ma.totals.cached_input_tokens += row.cached_input_tokens || 0;
    ma.totals.cache_creation_input_tokens += row.cache_creation_input_tokens || 0;
    ma.totals.reasoning_output_tokens += row.reasoning_output_tokens || 0;
    if (isUndated) {
      ma.date_unknown = true;
      ma.totals.date_unknown_tokens = (ma.totals.date_unknown_tokens || 0) + (row.total_tokens || 0);
    }
    ma.totals.conversation_count += row.conversation_count || 0;
    if (row.conversation_count_unknown) ma.totals.conversation_count_unknown = true;
    if (row.cost_is_partial) ma.totals.cost_is_partial = true;
    if (Number(row.credits) > 0) {
      ma.totals.credits = Math.round(((ma.totals.credits || 0) + Number(row.credits)) * 1e6) / 1e6;
    }
    if (Number(row.cost_cny) > 0) {
      ma.totals.cost_cny = Math.round(((ma.totals.cost_cny || 0) + Number(row.cost_cny)) * 1e6) / 1e6;
    }
    if (row.cache_observed_input_tokens != null) {
      ma.totals.cache_observed_input_tokens = (ma.totals.cache_observed_input_tokens || 0) +
        (Number(row.cache_observed_input_tokens) || 0);
    }
    // Price each row, exactly as aggregateByDay does for the hero (#653).
    // computeRowCost is not linear for models with a Fast tier or
    // long-context rates: priority_* / long_context_* mark a subset of the
    // base columns rather than adding volume, so they survive only while the
    // row is intact. Summing the base columns first and pricing once silently
    // dropped every premium — same tokens, fewer dollars than the hero.
    ma.totals.total_cost_usd = Number(ma.totals.total_cost_usd || 0) + foldTraeRowCost(row, computeRowCost(row));
    if (ma.pricing?.status === "unpriced" && (Number(row.total_tokens) > 0 || Number(ma.totals.total_tokens) > 0)) {
      ma.totals.cost_is_partial = true;
      sa.totals.cost_is_partial = true;
    }
  }
  if (pricingRevision !== getPricingRevision()) throw PRICING_REVISION_CHANGED;

  // All-time self-observed hit rate for TRAE-family models, measured from the
  // BOOKED buckets in the CURRENT cursor generation (authoritative, one row
  // per bucket, no queue append duplicates). Measured buckets only: those
  // whose totals carry the client's exact_* coverage signal. A day view's own
  // fielded rows are too few to be evidence — the model's fielded history is
  // the evidence (owner ruling 2026-11-07).
  //
  // This used to re-read the legacy cursors.json on every memo miss — a
  // frozen compat copy once cursor-store-v2 is active (AGENTS.md rule 36),
  // so the evidence could never age past the day v2 shipped. It now shares
  // traeFoldMap's 5-minute snapshot: same bucket accumulation, same edition
  // scoping (the trae-cn pool), one loader instead of two.
  const foldState = traeFoldMap();
  const observedHitOf = (source, modelId) => {
    const sourceLower = String(source || "").toLowerCase();
    const byModel = foldState?.[sourceLower]?.byModel;
    if (!byModel) return null;
    const model = String(modelId || "");
    const modelKey = model.toLowerCase().replace(/_/g, "-");
    const acc = byModel[model]
      || byModel[modelKey]
      || Object.entries(byModel).find(([k]) => k.toLowerCase().replace(/_/g, "-") === modelKey)?.[1];
    return acc && acc.volume > 0 && acc.hits > 0
      ? Math.round((acc.hits / acc.volume) * 1000) / 10
      : null;
  };

  const sources = Array.from(bySource.values()).map((s) => {
    s.models = Array.from(s.models.values())
      .map((m) => {
        if (m.pricing?.status === "unpriced" && Number(m.totals.total_tokens) > 0) {
          m.totals.cost_is_partial = true;
          s.totals.cost_is_partial = true;
        }
        const sourceLower = String(s.source || "").toLowerCase();
        const isTraeFamily = sourceLower === "trae" || sourceLower === "trae-cn";
        const observedHitRate = isTraeFamily ? observedHitOf(sourceLower, m.model_id) : null;
        const inputSide = (Number(m.totals.input_tokens) || 0)
          + (Number(m.totals.cached_input_tokens) || 0)
          + (Number(m.totals.cache_creation_input_tokens) || 0);
        const observedVol = Number(m.totals.cache_observed_input_tokens) || 0;
        const cachedVol = Number(m.totals.cached_input_tokens) || 0;
        const hasCachePricing = Number(m.pricing?.input) > 0
          && Number.isFinite(Number(m.pricing?.cache_read))
          && Number(m.pricing?.cache_read) >= 0;
        let cacheStatus = "measured";
        if (cachedVol > 0) {
          cacheStatus = "measured";
        } else if (observedVol > 0) {
          cacheStatus = "measured_zero";
        } else if (isTraeFamily && inputSide > 0) {
          cacheStatus = (observedHitRate != null || hasCachePricing) ? "estimated" : "unknown";
        } else if (inputSide > 0 && cachedVol === 0) {
          cacheStatus = "measured_zero";
        }
        let costBasis = "equivalent_list";
        if (m.cost_source === "provider_reported") {
          costBasis = "reported";
        } else if (m.pricing?.status === "unpriced") {
          costBasis = "unpriced";
        } else if (cacheStatus === "estimated") {
          costBasis = "equivalent_folded";
        } else if (cacheStatus === "unknown") {
          costBasis = "equivalent_ceiling_cache_unknown";
          if (Number(m.totals.total_tokens) > 0) {
            m.totals.cost_is_partial = true;
            s.totals.cost_is_partial = true;
          }
        }
        return {
          ...m,
          speed_tiers: hasObservedSpeedTiers(m.speed_tiers) ? m.speed_tiers : null,
          cache_observed_hit_rate: observedHitRate,
          cache_status: cacheStatus,
          cost_basis: costBasis,
          totals: { ...m.totals, total_cost_usd: Number(m.totals.total_cost_usd || 0).toFixed(6) },
        };
      })
      .sort((a, b) => b.totals.total_tokens - a.totals.total_tokens);
    const sourceCost = s.models.reduce((sum, m) => sum + Number(m.totals.total_cost_usd), 0);
    s.totals.total_cost_usd = sourceCost.toFixed(6);
    return s;
  });
  return { sources };
}

/**
 * Per-project token aggregation behind /project-usage-summary. Extracted
 * verbatim from the endpoint so the read-memo can reuse its result across the
 * dashboard's request fan-out and repeat period switches.
 */
async function computeProjectUsageEntries({ projectRows, timeZoneContext, from, to, limit, qp }) {
  const hasRange = Boolean(from || to);
  const dayInRange = (day) => {
    if (!hasRange) return true;
    if (!day) return false;
    return (!from || day >= from) && (!to || day <= to);
  };

  const aggregateEntries = async (rows, keyOf, refOf) => {
    const byKey = new Map();
    let processed = 0;
    for (const row of rows) {
      if (++processed % AGGREGATION_BATCH_ROWS === 0) await yieldToRequests();
      if (hasRange && !dayInRange(rowDayKey(row, timeZoneContext))) continue;
      const key = keyOf(row);
      if (!byKey.has(key)) {
        byKey.set(key, {
          project_key: key,
          project_ref: refOf(row),
          total_tokens: 0,
          billable_total_tokens: 0,
          input_tokens: 0,
          output_tokens: 0,
          cached_input_tokens: 0,
          cache_creation_input_tokens: 0,
          reasoning_output_tokens: 0,
          conversation_count: 0,
          sourceTotals: new Map(),
        });
      }
      const agg = byKey.get(key);
      agg.total_tokens += Number(row.total_tokens || 0);
      agg.billable_total_tokens += Number(
        row.billable_total_tokens ?? row.total_tokens ?? 0,
      );
      agg.input_tokens += Number(row.input_tokens || 0);
      agg.output_tokens += Number(row.output_tokens || 0);
      agg.cached_input_tokens += Number(row.cached_input_tokens || 0);
      agg.cache_creation_input_tokens += Number(row.cache_creation_input_tokens || 0);
      agg.reasoning_output_tokens += Number(row.reasoning_output_tokens || 0);
      agg.conversation_count += Number(row.conversation_count || 0);
      if (!agg.project_ref) agg.project_ref = refOf(row);
      const src = row.source || "unknown";
      agg.sourceTotals.set(
        src,
        (agg.sourceTotals.get(src) || 0) + Number(row.total_tokens || 0),
      );
    }
    return Array.from(byKey.values())
      .sort((a, b) => b.billable_total_tokens - a.billable_total_tokens)
      .slice(0, limit)
      .map(({ sourceTotals, ...entry }) => ({
        ...entry,
        total_tokens: String(entry.total_tokens),
        billable_total_tokens: String(entry.billable_total_tokens),
        sources: Array.from(sourceTotals.entries())
          .sort((a, b) => b[1] - a[1])
          .map(([source, totalTokens]) => ({ source, total_tokens: totalTokens })),
      }));
  };

  let entries = await aggregateEntries(
    projectRows,
    (row) => row.project_key || "unknown",
    (row) => row.project_ref || "",
  );

  // If no project-attributed rows exist yet (user hasn't synced project
  // attribution, or never used a project-capable CLI), fall back to
  // per-source aggregation over the main queue so the panel isn't
  // totally empty. This path used to also exist for the non-empty case
  // and produce wrong numbers; keep it only as the empty fallback.
  if (entries.length === 0 && projectRows.length === 0) {
    // Same P0 rule as scopedQueueRows: the OpenAI supplement upload projection
    // is account-level official data, never a local project's usage.
    entries = await aggregateEntries(
      (await readQueueData(qp)).filter((row) => !isOfficialSupplementRow(row)),
      (row) => row.source || "unknown",
      // Synthetic source-only row: leave project_ref empty rather than
      // fabricating `https://${src}.ai`, which resolves to unrelated
      // domains (e.g. codex.ai, cursor.ai) and was sent to the
      // dashboard as a clickable href before v0.11.1 / this commit.
      () => "",
    );
  }
  return entries;
}

/**
 * Per-model wall-clock speed rows behind /agent2api-speed's session tier.
 *
 * A multi-model session carries ONE wall-clock measurement for the whole
 * session (the collector fills every model row with the session-level
 * performance), so its duration is counted once per model row rather than
 * summed per row — three rows each claiming the same 1.29s would triple the
 * time and read as a third of the real speed. Output splits by each row's own
 * share; requests take the model row's own event count.
 */
async function computeSpeedSessionTier({ qp, from, to, timeZoneContext }) {
  const { createSessionSpeedProjection } = require("./session-analytics");
  const sidecarPath = path.join(path.dirname(qp), "session.queue.jsonl");
  const groups = new Map();
  await streamSessionSidecarLines(sidecarPath, (fragment) => {
    let session = groups.get(fragment.session_hash);
    if (!session) {
      session = { fragments: [], endedAt: "" };
      groups.set(fragment.session_hash, session);
    }
    session.fragments.push(fragment);
    if (fragment.ended_at && fragment.ended_at > session.endedAt) session.endedAt = fragment.ended_at;
  });
  const projectSpeed = createSessionSpeedProjection({ from, to, ...timeZoneContext });
  // Preserve the sessions browser's newest-first order, including model order
  // in the response when no gateway ledger is present.
  const ordered = [...groups.values()].sort((a, b) => String(b.endedAt).localeCompare(String(a.endedAt)));
  const bySessionModel = new Map();
  let batchStart = performance.now();
  for (const group of ordered) {
    if (performance.now() - batchStart >= 16) {
      await yieldToRequests();
      batchStart = performance.now();
    }
    const session = projectSpeed(group.fragments);
    if (!session) continue;
    const { modelUsage: usage, performance: sessionPerf } = session;
    const rows = [];
    for (const mu of usage) {
      const model = String(mu.model).trim();
      if (!model) continue;
      rows.push({ model, output: Number(mu?.output_tokens) || 0, requests: Math.max(0, Number(mu?.usage_events) || 0) });
    }
    if (!rows.length) continue;
    // Duration source, in priority order: the session-level measurement
    // (counted once), else the single model row's own performance when the
    // session carries only one model, else nothing.
    let durationMs = Number(sessionPerf?.estimated_duration_ms) || 0;
    if (durationMs <= 0 && rows.length === 1) {
      durationMs = Number(usage[0]?.performance?.estimated_duration_ms) || 0;
    }
    if (durationMs <= 0) continue;
    for (const { model, output, requests } of rows) {
      if (output <= 0) continue;
      let agg = bySessionModel.get(model);
      if (!agg) {
        agg = { requests: 0, output_tokens: 0, duration_ms: 0 };
        bySessionModel.set(model, agg);
      }
      agg.requests += requests || 1;
      agg.output_tokens += output;
      agg.duration_ms += durationMs;
    }
  }
  return [...bySessionModel.entries()].map(([model, agg]) => ({
    model,
    requests: agg.requests,
    output_tokens: agg.output_tokens,
    duration_ms: agg.duration_ms,
    tokens_per_second: agg.duration_ms > 0
      ? Math.round((agg.output_tokens * 1000 / agg.duration_ms) * 10) / 10
      : null,
    avg_first_response_ms: null,
    speed_source: "session",
  }));
}

// The native dashboard fans one refresh out across several local endpoints.
// Keep one immutable, deduped view of the current queue so those endpoints do
// not all read and JSON.parse the same append-only file. A file identity +
// nanosecond timestamp signature invalidates the cache immediately on append,
// in-place rewrite, or atomic replacement.
const dailyAggregationCache = new WeakMap();
const zonedPartsFormatters = new Map();
// Half-hour buckets: 65536 keys cover 3.7 years, so one full scan stays warm.
const MAX_ZONED_TIMESTAMP_CACHE_ENTRIES = 65536;
const zonedTimestampCache = new Map();

function compareCodeUnits(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}



// Shared by project-usage-summary and project-usage-detail: reads the
// deduped project bucket log, drops the claude-mem pseudo project, and
// builds the from/to day-range predicate. Callers compute each row's day
// key ONCE (rowDayKey constructs an Intl.DateTimeFormat per call — the
// dominant per-row cost) and reuse it for both the range check and any
// day bucketing.
async function readProjectUsageContext(qp, url) {
  const from = url.searchParams.get("from") || "";
  const to = url.searchParams.get("to") || "";
  const timeZoneContext = getTimeZoneContext(url);
  const hasRange = Boolean(from || to);
  const dayInRange = (day) => {
    if (!hasRange) return true;
    if (!day) return false;
    return (!from || day >= from) && (!to || day <= to);
  };
  const projectQueuePath = path.join(path.dirname(qp), "project.queue.jsonl");
  // Same signature-memo pattern as scopedQueueRows: the 710MB project queue
  // read lives inside the memo, so the project fan-out pays one validation.
  const projectRows = await projectRowsReadMemo(
    queueFileSignature(projectQueuePath),
    "claude-mem-filtered",
    async () => {
      const rawProjectRows = await readProjectQueueData(projectQueuePath);
      return rawProjectRows.filter((row) => row.project_key !== CLAUDE_MEM_OBSERVER_PROJECT_KEY);
    },
  );
  return { from, to, timeZoneContext, hasRange, dayInRange, projectRows };
}

// Same signature-based caching as readQueueData: the project-usage endpoints
// all fan out from one dashboard refresh, so without this every request
// re-read and re-parsed the whole append-only project queue.
const readProjectQueueData = createAsyncQueueReader({
  label: "readProjectQueueData",
  parseRow(row) {
    return {
      key: `${row.project_key || ""}|${row.source || ""}|${row.hour_start || ""}`,
      row: normalizeQueueRow(row),
    };
  },
});

// ── TRAE cache-estimate fold (owner ruling 2026-11-07) ─────────────────────
// The client's 2026-11 regime stopped reporting cache-read fields, so rows
// priced by computeRowCost bill the whole input at the uncached rate. Every
// cost surface (hero, heatmap, trend, daily, model breakdown, floating
// island) folds TRAE-family rows with the model's own fielded-history hit
// rate (the ledger's coverage signal), halving nothing when no evidence
// exists. Dashboard-side folding is skipped via the payload flag below.
const TRAE_FOLD_REFRESH_MS = 5 * 60 * 1000;
// Evidence pools are EDITION-SCOPED (owner ruling 2026-11-10): trae-cn rows
// draw on the trae-cn fielded history, trae (intl) rows on their own. The two
// editions run different model fleets with different cache behavior, so one
// edition's measured rate must never price the other's dry spell. An edition
// with no fielded history folds nothing (rows stay at the uncached rate) —
// evidence is never borrowed across editions, never fabricated.
const TRAE_EDITIONS = ["trae-cn", "trae"];
function emptyTraeEditionState() {
  return { byModel: {}, recognizedRate: 0 };
}
let traeFoldByEdition = null;
let traeFoldLoadedAt = 0;
let traeFoldLoading = false;
async function loadTraeFoldState() {
  // The pool reader lives in trae-fold-evidence.js — the SAME reader sync.js
  // uploads to the self-host backend, so the account view prices TRAE rows
  // with exactly the evidence this fold used (owner report 2026-11-15: the
  // account hero billed TRAE CN at the ceiling because the cloud had no
  // evidence and no coverage signal).
  const state = await readTraeEvidencePools();
  return state;
}

// CLI shadow/report processes exit before the stale-while-revalidate background
// load finishes. Await the same evidence reader explicitly so their TRAE cost
// parity check does not silently fold at the unprimed/ceiling value.
async function primeTraeFoldState({ force = false, readEvidence = loadTraeFoldState } = {}) {
  const now = Date.now();
  if (!force && traeFoldByEdition && now - traeFoldLoadedAt < TRAE_FOLD_REFRESH_MS) {
    return traeFoldByEdition;
  }
  const state = await readEvidence();
  traeFoldByEdition = state;
  traeFoldLoadedAt = Date.now();
  return state;
}
function traeFoldMap() {
  const now = Date.now();
  if (traeFoldByEdition && now - traeFoldLoadedAt < TRAE_FOLD_REFRESH_MS) return traeFoldByEdition;
  // Stale-while-revalidate: readCursorStateSummary is async (v2 generation
  // read) while every fold call site is sync. Serve the previous snapshot for
  // this refresh window and replace it in the background; the first window
  // after startup folds at the ceiling, which is the honest no-evidence side.
  if (!traeFoldLoading) {
    traeFoldLoading = true;
    loadTraeFoldState()
      .then((state) => {
        traeFoldByEdition = state;
        traeFoldLoadedAt = Date.now();
        traeFoldLoading = false;
      })
      .catch(() => {
        // Throttle the retry to one per refresh window. A snapshot from an
        // earlier successful load keeps serving (stale evidence beats no
        // evidence — transient EBUSY/EPERM on the store must not wipe it);
        // only a never-loaded state installs an EMPTY pool instead of null,
        // because null would re-trigger a load on every fold call while the
        // failure persists. Both ways rows fold nothing until a real load
        // lands.
        if (!traeFoldByEdition) {
          traeFoldByEdition = {};
          for (const edition of TRAE_EDITIONS) traeFoldByEdition[edition] = emptyTraeEditionState();
        }
        traeFoldLoadedAt = Date.now();
        traeFoldLoading = false;
      });
  }
  return traeFoldByEdition;
}

// Startup warm-up: the cold-start ceiling window (the first fold window, up
// to TRAE_FOLD_REFRESH_MS, before the async evidence load lands) showed the
// owner a ~4x TRAE cost spike on a fresh app start — 2026-11-14, right after
// an app restart, Kimi-K2.7-Code priced ¥23,799.82 at the ceiling and
// self-healed to ¥5,768.76 within one refresh window. Kick the background
// load shortly after module load so a human opening the dashboard never
// races it; a failed warm-up leaves the empty pool and the next fold window
// retries exactly as before. Skipped under the test runner (the probe must
// never touch the real tracker home) and unref'd so short-lived CLI
// processes exit without waiting on it.
if (!process.env.NODE_TEST_CONTEXT) {
  setTimeout(() => {
    try { traeFoldMap(); } catch { /* warm-up is best-effort */ }
  }, 5_000).unref();
}
function foldTraeRowCost(row, cost) {
  const source = String(row?.source || "").toLowerCase();
  if (source !== "trae" && source !== "trae-cn") return cost;
  const model = String(row?.model || "");
  // Row-level measured-coverage gate (owner review 2026-11-07): computeRowCost
  // already bills the row's MEASURED cache at the cache rate, so a row whose
  // cache read was reported must never be folded again — the old whole-row
  // factor double-discounted exactly the best-covered months and folded
  // output/reasoning, which are not cacheable.
  const inputSide = (Number(row?.input_tokens) || 0) +
    (Number(row?.cached_input_tokens) || 0) +
    (Number(row?.cache_creation_input_tokens) || 0);
  if (!(inputSide > 0)) return cost;
  // undefined (pre-signal row) counts as unmeasured: its cache fields were
  // never reported, so the whole input side rides the estimate.
  const observed = row?.cache_observed_input_tokens == null
    ? 0
    : Math.max(0, Number(row.cache_observed_input_tokens) || 0);
  const coverage = Math.min(observed / inputSide, 1);
  if (coverage >= 0.5) return cost; // measured truth — priced by computeRowCost already
  // Clamp to the fresh input column: cache-creation volume (legacy/chat_turn
  // buckets) is part of the input side but not of the fresh column, and an
  // unclamped unmeasured could exceed it — the proportional fold would then
  // over-draw the input leg and go negative (owner data: deepseek-v4-flash
  // -43.22). Under-folding by the creation share is the conservative side.
  const unmeasured = Math.min(inputSide - observed, Number(row?.input_tokens) || 0);
  if (!(unmeasured > 0)) return cost;
  // Evidence priority, scoped to the row's OWN edition: the model's own
  // fielded history; without it, the edition's recognized rate (median across
  // that edition's fielded models). Never the other edition's pool.
  const editionState = traeFoldMap()?.[source];
  const modelKey = model.toLowerCase().replace(/_/g, "-");
  const acc = editionState?.byModel?.[model]
    || editionState?.byModel?.[modelKey]
    || Object.entries(editionState?.byModel || {}).find(([k]) => k.toLowerCase().replace(/_/g, "-") === modelKey)?.[1];
  // 无证据兜底（站主裁定 2026-12-22，替换「无证据=顶格牌价」）：TRAE 是积分制
  // 来源，绝大多数行不上报缓存，按 0 缓存顶格计价会把包月额度算成天价账单。
  // 优先级（站主裁定 2026-12-22，两级）：本用户本模型实测 → 无证据用社区常态中位数 90%
  // （coding agent trace 加权 prefix 命中 95.7%，68 组 agent×model 中 61 组 ≥90%；
  // Copilot 生产 trace 90%）。官方 cache_read/input 只是价格比，不当命中率用。
  // 常量写在函数体内：本文件、其他副本与 parity 测试抽出的函数体逻辑必须逐字一致。
  const COMMUNITY_CACHE_HIT_RATE_FALLBACK = 0.9;
  const measuredRate = acc && acc.volume > 0
    ? Math.min(Math.max(acc.hits / acc.volume, 0), 1)
    : 0;
  const h = measuredRate > 0 ? measuredRate : COMMUNITY_CACHE_HIT_RATE_FALLBACK;
  if (!(h > 0)) return cost;
  const pricing = getModelPricingInfo(model, { source: row.source });
  const inputRate = Number(pricing?.input);
  const cacheRate = Number(pricing?.cache_read);
  if (!(inputRate > 0) || !Number.isFinite(cacheRate) || cacheRate < 0) return cost;
  const discount = Math.min(cacheRate / inputRate, 1);
  // Fold ONLY the unmeasured input-side volume, at the row's OWN effective
  // input price: derive it from the row (cost minus the cost of everything
  // but input) so time-of-use and other row-level rate adjustments are
  // inherited — repricing at the naive list rate produced negative folds on
  // off-peak DeepSeek rows (owner-reported 2026-11-07).
  const fresh = Number(row?.input_tokens) || 0;
  if (!(fresh > 0)) return cost;
  const costWithoutInput = computeRowCost({ ...row, input_tokens: 0 });
  const inputLegCost = cost - costWithoutInput;
  if (!(inputLegCost > 0)) return cost;
  const unmeasuredCost = inputLegCost * (unmeasured / fresh);
  const foldFactor = (1 - h) + h * discount;
  return cost - unmeasuredCost + unmeasuredCost * foldFactor;
}
// ─────────────────────────────────────────────────────────────────────────────



// Ignore empty telemetry from estimate sources, but accept explicit native
// ledger retractions. Qoder's deliberate placeholder zeroes remain untouched.


// Fold key + skip list extracted so the compaction tool folds with the exact
// same key semantics (normalize can merge model aliases — the RAW key must
// never drift from the reader's, or compaction changes row counts).

const readQueueData = createAsyncQueueReader({
  label: "readQueueData",
  parseRow(row) {
    const key = queueRowFoldKey(row);
    if (key === null) return null;
    return { key, row: normalizeQueueRow(row) };
  },
  // A later append can carry the same hour with no token data at all (the
  // Antigravity estimate is the live case: every one of its hour keys ended on a
  // 0 row, which made 425M used tokens invisible everywhere). Superseding still
  // wins whenever the new row actually reports usage.
  resolve: resolveQueueRow,
});

// The cross-device account view can only know what this device has uploaded, so
// everything after queue.state.json's upload offset is missing from it: a device
// whose upload window is spent shows a stale Today = 0 all day (upstream TT
// #1132). This reads the two folds the pending overlay subtracts -
//
//   now      = every row, folded with the live reader's own key + supersede rules
//   atUpload = the same fold limited to rows the cloud already holds
//
// One pass, because a key that no row after the watermark touched cancels out and
// drops out of the delta anyway. The result is memoised per queue signature: the
// account view fans out to several endpoints per refresh and only one should pay
// for the parse.
const overlayRowCache = new Map();

async function readQueueOverlayRows(queuePath, baselineOffset) {
  if (!Number.isSafeInteger(baselineOffset) || baselineOffset < 0) return null;
  let handle = null;
  let memoKey = "";
  try {
    const stat = fs.statSync(queuePath);
    if (!stat.isFile()) return null;
    memoKey = `${stat.size}:${stat.mtimeMs}:${baselineOffset}`;
    const cached = overlayRowCache.get(queuePath);
    if (cached?.key === memoKey) return cached.value;
    handle = await fs.promises.open(queuePath, "r");
    const size = Number((await handle.stat()).size);
    const now = new Map();
    const atUpload = new Map();
    let position = 0;
    for await (const line of iterateQueueLines(handle, 0, size)) {
      // Leave a half-written tail to the next read, like every other queue reader.
      if (!line.complete) break;
      position += line.bytes.length;
      const text = line.bytes.toString("utf8").trim();
      if (!text) continue;
      let raw;
      try { raw = JSON.parse(text); } catch { continue; }
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
      const key = queueRowFoldKey(raw);
      if (key === null) continue;
      const normalized = normalizeQueueRow(raw);
      now.set(key, resolveQueueRow(now.get(key), normalized));
      if (position <= baselineOffset) atUpload.set(key, resolveQueueRow(atUpload.get(key), normalized));
    }
    const value = { now, atUpload };
    overlayRowCache.set(queuePath, { key: memoKey, value });
    if (overlayRowCache.size > 4) overlayRowCache.delete(overlayRowCache.keys().next().value);
    return value;
  } catch {
    // A queue mid-compaction or an unreadable path leaves the overlay off; the
    // cloud payload is still a correct (if unpadded) account aggregate.
    return null;
  } finally {
    await handle?.close();
  }
}

function rowDayKey(row, timeZoneContext) {
  const hs = row.hour_start;
  if (!hs) return "";
  if (
    timeZoneContext &&
    (timeZoneContext.timeZone || Number.isFinite(timeZoneContext.offsetMinutes))
  ) {
    const key = getZonedDayKey(hs, timeZoneContext);
    if (key) return key;
  }
  return hs.slice(0, 10);
}

function aggregateByDay(rows, timeZoneContext = null) {
  const normalizedRows = Array.isArray(rows) ? rows : [];
  const cacheKey = timeZoneContextKey(timeZoneContext || {});
  let cachedByTimeZone = dailyAggregationCache.get(normalizedRows);
  if (cachedByTimeZone?.has(cacheKey)) {
    const cached = cachedByTimeZone.get(cacheKey);
    // Touch the entry so the small per-queue map behaves as an LRU.
    cachedByTimeZone.delete(cacheKey);
    cachedByTimeZone.set(cacheKey, cached);
    return cached;
  }

  if (!cachedByTimeZone) {
    cachedByTimeZone = new Map();
    dailyAggregationCache.set(normalizedRows, cachedByTimeZone);
  }
  const pending = buildDailyAggregates(normalizedRows, timeZoneContext).then((daily) => {
    // Pricing can refresh while a large aggregation yields. Rebuild consistently
    // with the current catalog instead of publishing a mix of two revisions.
    if (cacheKey !== timeZoneContextKey(timeZoneContext || {})) {
      cachedByTimeZone.delete(cacheKey);
      return aggregateByDay(normalizedRows, timeZoneContext);
    }
    return daily;
  }).catch((error) => {
    if (cachedByTimeZone.get(cacheKey) === pending) cachedByTimeZone.delete(cacheKey);
    throw error;
  });
  // Share both completed and in-flight aggregates across summary/daily/heatmap.
  boundedCacheSet(cachedByTimeZone, cacheKey, pending, MAX_TIME_ZONE_CACHE_ENTRIES);
  return pending;
}

async function buildDailyAggregates(normalizedRows, timeZoneContext) {
  const byDay = new Map();
  let processed = 0;
  for (const row of normalizedRows) {
    if (++processed % AGGREGATION_BATCH_ROWS === 0) await yieldToRequests();
    if (!row.hour_start) continue;
    const day = rowDayKey(row, timeZoneContext);
    if (!day) continue;
    if (!byDay.has(day)) {
      byDay.set(day, {
        day,
        total_tokens: 0,
        billable_total_tokens: 0,
        total_cost_usd: 0,
        input_tokens: 0,
        output_tokens: 0,
        cached_input_tokens: 0,
        cache_creation_input_tokens: 0,
        reasoning_output_tokens: 0,
        conversation_count: 0,
      });
    }
    const a = byDay.get(day);
    a.total_tokens += row.total_tokens || 0;
    a.billable_total_tokens += row.billable_total_tokens ?? row.total_tokens ?? 0;
    a.total_cost_usd += foldTraeRowCost(row, computeRowCost(row));
    a.input_tokens += row.input_tokens || 0;
    a.output_tokens += row.output_tokens || 0;
    a.cached_input_tokens += row.cached_input_tokens || 0;
    a.cache_creation_input_tokens += row.cache_creation_input_tokens || 0;
    a.reasoning_output_tokens += row.reasoning_output_tokens || 0;
    a.conversation_count += row.conversation_count || 0;

    if (!a.models) {
      a.models = {};
    }
    const model = row.model || "unknown";
    a.models[model] = (a.models[model] || 0) + (row.total_tokens || 0);
  }
  const daily = Array.from(byDay.values()).sort((a, b) => compareCodeUnits(a.day, b.day));
  return daily;
}

function buildCodexCategoryFallbackFromQueue(queueRows, { from, to, timeZoneContext }) {
  const totals = {
    input_tokens: 0,
    cached_input_tokens: 0,
    cache_creation_input_tokens: 0,
    output_tokens: 0,
    reasoning_output_tokens: 0,
    total_tokens: 0,
  };
  let conversationCount = 0;

  for (const row of queueRows || []) {
    if ((row?.source || "") !== "codex") continue;
    if (!row.hour_start) continue;
    const day = rowDayKey(row, timeZoneContext);
    if (from && day < from) continue;
    if (to && day > to) continue;
    totals.input_tokens += Number(row.input_tokens || 0);
    totals.cached_input_tokens += Number(row.cached_input_tokens || 0);
    totals.cache_creation_input_tokens += Number(row.cache_creation_input_tokens || 0);
    totals.output_tokens += Number(row.output_tokens || 0);
    totals.reasoning_output_tokens += Number(row.reasoning_output_tokens || 0);
    totals.total_tokens += Number(row.total_tokens || 0);
    conversationCount += Number(row.conversation_count || 0);
  }

  return {
    source: "codex",
    scope: "supported",
    breakdown_status: "queue_fallback",
    totals,
    session_count: 0,
    message_count: conversationCount,
    fallback: "queue_totals",
    message_breakdown: {
      categories: [
        {
          key: "user_input",
          name: "User input",
          totals: {
            input_tokens: totals.input_tokens,
            cached_input_tokens: 0,
            cache_creation_input_tokens: 0,
            output_tokens: 0,
            reasoning_output_tokens: 0,
            total_tokens: totals.input_tokens,
          },
        },
        {
          key: "conversation_history",
          name: "Conversation history",
          totals: {
            input_tokens: 0,
            cached_input_tokens: totals.cached_input_tokens,
            cache_creation_input_tokens: totals.cache_creation_input_tokens,
            output_tokens: 0,
            reasoning_output_tokens: 0,
            total_tokens: totals.cached_input_tokens + totals.cache_creation_input_tokens,
          },
        },
        {
          key: "assistant_response",
          name: "Assistant response",
          totals: {
            input_tokens: 0,
            cached_input_tokens: 0,
            cache_creation_input_tokens: 0,
            output_tokens: Math.max(0, totals.output_tokens - totals.reasoning_output_tokens),
            reasoning_output_tokens: 0,
            total_tokens: Math.max(0, totals.output_tokens - totals.reasoning_output_tokens),
          },
        },
      ].sort((a, b) => Number(b.totals.total_tokens || 0) - Number(a.totals.total_tokens || 0)),
      privacy: {
        includes_content: false,
        note: "Queue fallback includes aggregated token categories only; message text is never returned.",
      },
    },
    tool_calls_breakdown: {
      total_calls: 0,
      tools: [],
      categories: [],
      tools_total: 0,
      privacy: {
        includes_inputs: false,
        note: "Codex rollout sessions were unavailable; totals come from TokenTracker queue rows.",
      },
    },
    exec_command_breakdown: {
      by_type: [],
      by_exit: [],
    },
  };
}

function getRequestedUsageScope(url) {
  if (url.searchParams.get("include_account_level") === "1") return "all";
  return normalizeUsageScope(url.searchParams.get("scope"));
}

// #975: Codex Fast/Ultrafast speed-tier aggregation for the model breakdown.
// Queue rows carry priority_*/ultrafast_* subsets only when nonzero; Standard
// is derived on the client as totals minus the observed subsets, which keeps
// the three lines summing to the row the hero prices.
const SPEED_TIER_KEYS = ["priority", "ultrafast"];
const SPEED_TIER_BASE_COLUMNS = [
  "input_tokens",
  "cached_input_tokens",
  "cache_creation_input_tokens",
  "output_tokens",
  "reasoning_output_tokens",
];

function emptySpeedTierAccumulator() {
  return {
    input_tokens: 0,
    cached_input_tokens: 0,
    cache_creation_input_tokens: 0,
    output_tokens: 0,
    reasoning_output_tokens: 0,
    cost_usd: 0,
  };
}

function hasObservedSpeedTiers(speedTiers) {
  if (!speedTiers) return false;
  return SPEED_TIER_KEYS.some((key) =>
    SPEED_TIER_BASE_COLUMNS.some((column) => Number(speedTiers[key]?.[column]) > 0)
      || Number(speedTiers[key]?.cost_usd) !== 0,
  );
}

function accumulateSpeedTiers(speedTiers, row) {
  if (!row) return;
  for (const key of SPEED_TIER_KEYS) {
    for (const column of SPEED_TIER_BASE_COLUMNS) {
      speedTiers[key][column] += Number(row[`${key}_${column}`]) || 0;
    }
  }
  const split = computeRowSpeedTierSplit(row);
  if (split) {
    speedTiers.priority.cost_usd += split.priority_cost_usd;
    speedTiers.ultrafast.cost_usd += split.ultrafast_cost_usd;
  }
}

async function scopedQueueRows(queuePath, url, { includeJoycode = true, strict = false } = {}) {
  const scope = getRequestedUsageScope(url);
  // Memoized per (queue-file signature, scope, includeJoycode) — the READ
  // itself lives inside the memo, so a fan-out pays one queue validation
  // instead of one per endpoint. See the signature-memo note above.
  const readScoped = async () => {
    // P0 OpenAI double-count (2026-12-21): `source='openai'` rows in the queue
    // are the cloud upload projection of the official-account supplement, not
    // usage collected on this device. Every local endpoint already adds the
    // same supplement from the official ledger overlay; leaving these rows in
    // the local aggregation counted the whole supplement twice (2026-12-18
    // Windows heatmap: 59.7亿 with two identical OpenAI 26.8亿 entries).
    // Drop them here so the ledger overlay is the ONE local path; the rows
    // stay in queue.jsonl untouched for the uploader to drain to the cloud.
    const allRows = (await readQueueData(queuePath, { strict })).filter((row) => !isOfficialSupplementRow(row));
    // Qoder CN stopped storing token counts locally in 2026-07; its estimated
    // per-day rows (see qoder-cn-estimate.js) are merged here so every usage
    // endpoint — summary, daily, hourly, heatmap, model breakdown — counts the
    // same spend. Estimated rows only fill the shortfall against local rows,
    // so no day is ever double-counted. Like JoyCode, the estimate sidecars
    // live in the real home directory, so an isolated data dir must not merge
    // them into its fixture rows.
    const estimatedRows = includeJoycode ? qoderCnEstimatedRows(allRows) : [];
    // Qoder international charges in credits and writes no token counts, so its
    // usage would otherwise never appear at all. The rows carry money only.
    const intlCreditRows = qoderIntlCreditRows(allRows, {
      projectsDir: resolveQoderProjectsDir({ home: os.homedir(), env: process.env }),
    });
    // TRAE 双计守卫（站主裁定 2026-11-20，方案 B）：同一台机器上旧版 Trae
    // （Work CN）本地库与 Trae CN 官方 API/本地库覆盖同一段会话，`trae` 与
    // `trae-cn` 行会把同一份用量各计一次（J2900 实测 1,765 对重叠桶、900 对
    // 逐位相同、≈45 亿 tokens 重复，已清库并存档备份表；旧库不报缓存拆分，
    // kimi-k2.7-code 3.7B tokens 仅 0.07% cached=按 0 缓存计价）。守卫=跨
    // 区间+大小写不敏感覆盖判定：trae 行在其小时跨度 [H, H+1h) 内同模型有
    // trae-cn 记录时视为同一份用量的副本排除（CN API=官方账本）；trae 独有
    // 的小时保留。J2900 聚合 SQL 的同名守卫见
    // migrations/20261120200000_self-host-trae-span-guard.sql（canonical
    // aggregation.sql 按 681be413 冻结在 step 04 字节，守卫只进迁移 step）。
    const dedupedRows = applyTraeDoubleCountGuard(allRows);
    // Antigravity's native generation ledger is authoritative at every time
    // granularity. External daily caches must not replace its measured buckets.
    // JoyCode keeps provider-reported task totals outside the queue; derive them
    // at read time so usage, sessions and the 京东 badge share one source.
    const joycodeRows = includeJoycode ? joycodeTaskRows() : [];
    // 商汤小浣熊's own agent trace (not gateway traffic): once `tracker sync`
    // incrementally queues `raccoon` into queue.jsonl, read from queue rows
    // cleanly without double-counting or re-scanning multi-hundred-MB logs;
    // keep the read-time scanner as fallback before the first sync runs.
    const hasQueuedRaccoon = allRows.some(
      (row) => String(row?.source || "").toLowerCase() === "raccoon",
    );
    const raccoonRows = includeJoycode && !hasQueuedRaccoon ? raccoonOfficeUsageRows() : [];
    // AStudio's conversation sessions live in the sidecar, not the queue —
    // derived at read time so its card shares the same aggregation path.
    // Once cloud sync persists canonical AStudio queue rows, prefer the fresh
    // sidecar-derived rows locally (filtering the queued mirror) so local
    // totals never double-count and never lag behind newly settled buckets.
    const astudioRows = await astudioSidecarUsageRows(
      path.join(path.dirname(queuePath), "session.queue.jsonl"),
    );
    const localBaseRows = astudioRows.length
      ? dedupedRows.filter((row) => String(row?.source || "").toLowerCase() !== "astudio")
      : dedupedRows;
    const mergedRows = estimatedRows.length || intlCreditRows.length || joycodeRows.length || raccoonRows.length || astudioRows.length
      ? localBaseRows.concat(estimatedRows, intlCreditRows, joycodeRows, raccoonRows, astudioRows)
      : localBaseRows;
    return {
      scope,
      allRows: mergedRows,
      rows: filterRowsByUsageScope(mergedRows, scope),
      excludedSources: listExcludedSources(mergedRows, scope),
    };
  };
  if (strict) return readScoped();
  return scopedRowsReadMemo(queueFileSignature(queuePath), `${scope}|${includeJoycode}`, readScoped);
}

// A source counts toward terminal_purist only when the tokens were burned in a
// terminal window (CLI or TUI) - the badge name and its description say exactly
// that. The classification lives in ./terminal-sources with per-source evidence,
// so it can be audited instead of guessed: an IDE, a desktop app, or a product
// whose GUI writes the same log is NOT a terminal. Unknown ids are treated as
// non-terminal (under-count rather than mis-count) and logged once.
// See src/lib/terminal-sources.js for the table and the local evidence per entry.

// ── Local achievements ───────────────────────────────────────────────────────
// Thresholds are ordered bronze → silver → gold → diamond. This module is the
// single server-side home for LOCAL thresholds (values live in ./badge-thresholds.js); the dashboard renders whatever
// the payload says and embeds none of these numbers. Every badge that can be
// judged from this machine's queue/profile is computed here, with no account
// or network call; only trendsetter and podium stay cross-user facts.
const {
  LOCAL_BADGE_THRESHOLDS,
  CLOUD_PARITY_BADGE_THRESHOLDS,
  ALL_LOCAL_BADGE_THRESHOLDS,
} = require("./badge-thresholds");

// The cloud nine (see scripts/ops/user-badges.sql) are normally computed
// server-side from the uploaded leaderboard rollup. That copy goes stale the
// moment uploads or the cloud cron lag behind, so the same metrics are replayed
// straight from the local queue here and the dashboard prefers the local row
// whenever both carry the same badge id. Thresholds intentionally mirror the
// SQL catalog; day grain is UTC because the SQL buckets
// (hour_start AT TIME ZONE 'UTC')::date the same way.
// trendsetter and podium use local proxies rather than staying locked:
// trendsetter counts models first used inside the debut window of their
// vendor's public release (pricing/debut-catalog.js; codenames and models the
// catalog cannot judge still count, and the split ships in `meta`), while
// podium is rank 1 on the single-profile local leaderboard — one machine has
// one profile, so "climbing the leaderboard" is not a competitive act here.
// The badge page copies must say so; both keep the cloud thresholds.
// CLOUD_PARITY_BADGE_THRESHOLDS imported from ./badge-thresholds

// deep_diver's per-model lifetime floor — same constant as the SQL CTE and
// the self-hosted writer's HAVING clause.
const DEEP_DIVER_MODEL_FLOOR = 1000000000;

// ALL_LOCAL_BADGE_THRESHOLDS imported from ./badge-thresholds

// Prior week must clear this before a growth ratio counts — same floor as the
// SQL momentum CTE, so a first-week spike cannot inflate the multiplier.
const MOMENTUM_PREV_WEEK_FLOOR = 10000000;



const LOCAL_TIER_KEYS = ["bronze", "silver", "gold", "diamond"];

const { identityKeyFor, classifyKey } = require("./pricing/debut-catalog");
const LOWER_IS_BETTER_BADGES = new Set(["podium"]);


// One vote per Chinese model family, not per alias. A provider can expose ten
// spellings of the same model; "龙的传人" rewards breadth across families.
// MIT/Apache-licensed families with no revenue gate — the definition the
// commons badge uses. Deliberately excludes Kimi (custom licence, >$20M/read
// revenue clause), Gemma/Llama (vendor AUP), Codestral (Mistral's non-production
// licence) and the Hunyuan/Seed flagships, which stay in their own vendor
// badges. Nemotron counts: NVIDIA's own licence allows commercial use with no
// user cap, unlike the AUP families.
const OPEN_WEIGHT_LICENSE_PATTERNS = [
  /deepseek/, /qwen|tongyi|qianwen/, /glm|chatglm|codegeex|zhipu/,
  /minimax|abab|hailuo|m3\.|m3-|space-bunny/, /step-|stepfun/,
  /longcat|meituan/, /joycode|joycoder|joyai|yanxi|言犀/,
  /sensenova/, /internlm/, /mimo/, /(^|[-_/ ])yi-/,
  /mistral|devstral|magistral|pixtral/, /(^|[-_/ ])phi-\d/,
  /nemotron/, /olmo/, /gpt-oss/, /qwq/,
];

// Match the actual model ID, allowing provider namespaces and SKU suffixes.
const NEW_VENDOR_BADGES = [
  // Hosted platforms also offer third-party models. Inspect the model slug,
  // rather than attributing everything under a provider's namespace to it.
  ["china_mobile", "jiutian_cloud_catcher", /(?:^|[/\s])(?:jiutian[-_.]?(?:v?\d|shanzhi(?=[-_.:\s]|$))|jt[-_](?:coder|math|da)[-_.]\d)(?=[^/\s]*(?:\s|$))/],
  ["china_unicom", "yuanjing_network", /(?:^|[/\s])yuanjing[-_.](?:v?\d|c\d|math[-_.]\d)(?=[^/\s]*(?:\s|$))/],
  ["huawei", "pangu_dawn", /(?:^|[/\s])(?:open)?pangu(?=[-_.]?\d|[-_](?:coder|pro|ultra|embedded)(?:[-_.:]|$))/],
  ["china_telecom", "tianyi_stargazer", /(?:^|[/\s])(?:xing|telechat)[-_.]?\d/],
  ["ant", "ant_songbird", /(?:^|[/\s])(?:ling|ring|ming)(?:[-_.]?\d|[-_](?:flash|mini|plus|lite|omni)(?:[-_.:]|$))/],
  ["baidu", "ernie_ink", /(?:^|[/\s])(?:ernie|wenxin)(?:[-_.]?(?:\d|x\d)|[-_](?:speed|lite|tiny|turbo)(?:[-_.:]|$))/],
];

const DOMESTIC_FAMILY_MATCHERS = [
  ["deepseek", (m, s) => m.includes("deepseek") || s.includes("deepseek")],
  ["qwen", (m, s) => m.includes("qwen") || m.includes("tongyi") || m.includes("qianwen")
    || s.includes("qwen") || s.includes("bailian") || s.includes("dashscope") || s.includes("aliyun")],
  ["zhipu", (m, s) => m.includes("glm") || m.includes("chatglm") || m.includes("codegeex") || m.includes("zhipu")
    || s.includes("zhipu") || s.includes("glm")],
  ["moonshot", (m, s) => m.includes("kimi") || m.includes("moonshot") || s.includes("kimi") || s.includes("moonshot")],
  ["minimax", (m, s) => m.includes("minimax") || m.includes("abab") || m.includes("hailuo")
    || m.includes("m3.") || m.includes("m3-") || s.includes("minimax") || s.includes("hailuo")],
  ["hunyuan", (m, s) => m.includes("hunyuan") || m.includes("tencent") || m.includes("混元")
    || /(^|[-_/])hy\d/.test(m) || s.includes("hunyuan") || s.includes("tencent")],
  ["stepfun", (m, s) => m.startsWith("step-") || m.includes("stepfun") || m.includes("跃问")
    || m.includes("阶跃") || s.includes("stepfun") || s.includes("阶跃")],
  ["meituan", (m, s) => m.includes("longcat") || m.includes("meituan") || s.includes("meituan") || s.includes("longcat")],
  ["jd", (m, s) => m.includes("joycode") || m.includes("joycoder") || m.includes("chatrhino")
    || m.includes("yanxi") || m.includes("言犀") || m.startsWith("jd-") || m.includes("jd_")
    || m.includes("jingdong") || s.includes("jd") || s.includes("joycoder") || s.includes("joycode") || s.includes("yanxi")],
  ["bytedance", (m, s) => m.includes("doubao") || m.includes("seedance") || m.includes("seed-")
    || m.includes("skylark") || m.includes("volcengine") || s.includes("doubao") || s.includes("volcengine") || s.includes("bytedance")],
  ["baidu", (m) => m.includes("ernie") || m.includes("wenxin") || m.includes("文心")],
  ["iflytek", (m) => m.includes("spark") || m.includes("讯飞") || m.includes("星火")],
  ["sensetime", (m) => m.includes("sensenova") || m.includes("商量")],
  ["01ai", (m) => m.startsWith("yi-") || m.includes("零一")],
  ["internlm", (m) => m.includes("internlm") || m.includes("书生")],
  ["xiaomi", (m) => m.includes("mimo")],
];

function domesticFamilyFor(modelLower, sourceKey) {
  for (const [family, match] of DOMESTIC_FAMILY_MATCHERS) {
    if (match(modelLower, sourceKey)) return family;
  }
  return null;
}

/**
 * Compute the local badge set from deduped queue rows (plus the device's
 * session rows for the session marathon). Rows are replayed in hour_start
 * order so each tier's `achieved` timestamp is the hour at which the running
 * metric first crossed that threshold. Local time (night_owl / early_bird /
 * around_the_clock) follows the caller's tz query params like every other
 * usage endpoint.
 */
function computeLocalAchievements(queueRows, projectRows, { timeZoneContext, sessions = [], editSessions = sessions, skills = [], officialSupplementTokens = 0, officialSupplementDays = null, officialSupplementCostUsd = 0, officialSupplementCostDay = null } = {}) {
  const sortByHour = (rows) =>
    rows
      .filter((row) => row && row.hour_start)
      .slice()
      .sort((a, b) => compareCodeUnits(String(a.hour_start), String(b.hour_start)));

  const trackers = {};
  for (const badgeId of Object.keys(ALL_LOCAL_BADGE_THRESHOLDS)) {
    trackers[badgeId] = {
      value: LOWER_IS_BETTER_BADGES.has(badgeId) ? Number.POSITIVE_INFINITY : 0,
      achieved: {},
      meta: {},
    };
  }

  const bump = (badgeId, newValue, atIso, meta) => {
    const tracker = trackers[badgeId];
    if (!tracker || newValue <= tracker.value) return;
    tracker.value = newValue;
    if (meta) tracker.meta = meta;
    const thresholds = ALL_LOCAL_BADGE_THRESHOLDS[badgeId];
    for (let i = 0; i < thresholds.length; i += 1) {
      const tierKey = LOCAL_TIER_KEYS[i];
      if (newValue >= thresholds[i] && !tracker.achieved[tierKey]) {
        tracker.achieved[tierKey] = atIso || null;
      }
    }
  };

  const bumpLower = (badgeId, newValue, atIso, meta) => {
    const tracker = trackers[badgeId];
    if (!tracker || newValue >= tracker.value) return;
    tracker.value = newValue;
    if (meta) tracker.meta = meta;
    const thresholds = ALL_LOCAL_BADGE_THRESHOLDS[badgeId];
    for (let i = 0; i < thresholds.length; i += 1) {
      const tierKey = LOCAL_TIER_KEYS[i];
      if (newValue <= thresholds[i] && !tracker.achieved[tierKey]) {
        tracker.achieved[tierKey] = atIso || null;
      }
    }
  };

  const seenProjects = new Set();
  const perProjectTokens = new Map();
  const perProjectWeeks = new Map();
  let maxProjectWeeks = 0;
  for (const row of sortByHour(projectRows || [])) {
    const projectKey = row.project_key;
    const tokens = Number(row.total_tokens || 0);
    if (!projectKey || tokens <= 0) continue;
    if (!seenProjects.has(projectKey)) {
      seenProjects.add(projectKey);
      bump("project_hopper", seenProjects.size, row.hour_start);
    }
    const running = (perProjectTokens.get(projectKey) || 0) + tokens;
    perProjectTokens.set(projectKey, running);
    if (running > trackers.project_devotion.value) {
      bump("project_devotion", running, row.hour_start, { project_key: projectKey });
    }
    const pDay = utcDayKey(row.hour_start);
    if (pDay) {
      const pDayMs = Date.parse(`${pDay}T00:00:00Z`);
      const pWeekStart = isoWeekStartMs(pDayMs);
      let pWeeks = perProjectWeeks.get(projectKey);
      if (!pWeeks) {
        pWeeks = new Set();
        perProjectWeeks.set(projectKey, pWeeks);
      }
      pWeeks.add(pWeekStart);
      if (pWeeks.size > maxProjectWeeks) {
        maxProjectWeeks = pWeeks.size;
        bump("refactor_titan", maxProjectWeeks, row.hour_start, { project_key: projectKey });
      }
    }
  }

  const nightHours = new Set();
  const earlyHours = new Set();
  const dayHourBuckets = new Set();
  let cachedTotal = 0;
  let reasoningTotal = 0;
  let costTotal = 0;
  let frugalTokens = 0;
  let openaiTokens = 0;
  let offgridTokens = 0;
  let megacontextPeak = 0;
  let codeCannonPeak = 0;
  let cacheMiserCount = 0;
  let buzzerCount = 0;
  const hourSources = new Map();
  let multiSourceHours = 0;
  // Wave-2 cloud-parity accumulators (deep_diver / heart_model input,
  // claude_survivor / wishing_well). Family prefixes match the SQL
  // `model LIKE 'claude%'` / `'deepseek%'` semantics.
  let claudeTokens = 0;
  let deepseekTokens = 0;
  let localTotalTokens = 0;
  let lastLocalHour = null;
  const domesticFamilies = new Set();
  let zhipuTokens = 0;
  let moonshotTokens = 0;
  let minimaxTokens = 0;
  let geminiTokens = 0;
  let grokTokens = 0;
  let qwenTokens = 0;
  let flashTokens = 0;
  let seedanceTokens = 0;
  let meituanTokens = 0;
  let jdTokens = 0;
  let hunyuanTokens = 0;
  let stepfunTokens = 0;
  let mistralTokens = 0;
  let nemotronTokens = 0;
  let phiTokens = 0;
  let metaTokens = 0;
  let openWeightTokens = 0;
  let iflytekTokens = 0;
  let sensenovaTokens = 0;
  let xiaomiTokens = 0;
  const arbitragePlatforms = new Set();
  const modelTokens = new Map();
  const bigModels = new Set();
  for (const row of sortByHour(queueRows || [])) {
    const tokens = Number(row.total_tokens || 0);
    if (tokens <= 0) continue;
    localTotalTokens += tokens;
    lastLocalHour = row.hour_start;
    // Token-category sums accrue across every active row regardless of hour.
    cachedTotal += Number(row.cached_input_tokens || 0) + Number(row.cache_creation_input_tokens || 0);
    reasoningTotal += Number(row.reasoning_output_tokens || 0);
    // Same cost semantics as the usage summary (the corner ¥ number):
    // authoritative provider-reported cost wins, everything else prices from
    // the model tables at read time. Rows rarely carry a stored cost.
    const rowCost = foldTraeRowCost(row, computeRowCost(row));
    costTotal += rowCost;
    const modelLower = String(row.model || "").toLowerCase();
    const sourceLower = String(row.source || "").toLowerCase();
    const isFree =
      rowCost === 0 ||
      modelLower.includes("free") ||
      sourceLower.includes("free") ||
      Boolean(row.is_free) ||
      Boolean(row.is_zero_cost);
    if (isFree) {
      frugalTokens += tokens;
      bump("frugal_architect", frugalTokens, row.hour_start);
    }
    bump("cache_alchemist", cachedTotal, row.hour_start);
    bump("deep_thinker", reasoningTotal, row.hour_start);
    bump("real_money", costTotal, row.hour_start);

    const inputVolume = Number(row.input_tokens || 0) + Number(row.cached_input_tokens || 0);
    if (inputVolume > megacontextPeak) {
      megacontextPeak = inputVolume;
      bump("megacontext_voyager", megacontextPeak, row.hour_start);
    }

    const outTokens = Number(row.output_tokens || 0);
    if (outTokens > codeCannonPeak) {
      codeCannonPeak = outTokens;
      bump("code_cannon", codeCannonPeak, row.hour_start);
    }

    const cachedIn = Number(row.cached_input_tokens || 0);
    const totalIn = Number(row.input_tokens || 0) + cachedIn;
    if (totalIn >= 50000 && cachedIn / totalIn >= 0.8) {
      cacheMiserCount += 1;
      bump("cache_miser", cacheMiserCount, row.hour_start);
    }

    if (row.source && row.hour_start) {
      let srcSet = hourSources.get(row.hour_start);
      if (!srcSet) {
        srcSet = new Set();
        hourSources.set(row.hour_start, srcSet);
      }
      const beforeSize = srcSet.size;
      srcSet.add(row.source);
      if (beforeSize < 2 && srcSet.size >= 2) {
        multiSourceHours += 1;
        bump("swarm_commander", multiSourceHours, row.hour_start);
      }
    }
    if (row.model) {
      const modelKey = String(row.model);
      const rawLowerModel = modelKey.toLowerCase();
      const sourceKey = String(row.source || "").toLowerCase();
      // Family badges must read the model the user actually picked, not the
      // router id the ledger keeps. Qoder stores `kmodel_latest` for
      // Kimi-K3.1-Pro and `qfmodel` for Qwen3.8-Flash; stealth codenames such
      // as `x-preview-f-free` only resolve through the pricing catalog.
      const displayModel = (sourceKey === "qoder" || sourceKey === "qoder-cn") ? qoderIntlDisplayModel(modelKey) : modelKey;
      const aliasLowerModel = String(identityKeyFor(displayModel) || displayModel).toLowerCase();
      // Both spellings share one probe string: every family predicate below is
      // an `includes`/regex check, and a row may carry either the router id
      // (`kmodel_latest`) or the catalog-resolved model (`kimi-k-3-1-pro`).
      const lowerModel = aliasLowerModel === rawLowerModel
        ? rawLowerModel
        : `${rawLowerModel} ${aliasLowerModel}`;
      const modelRunning = (modelTokens.get(modelKey) || 0) + tokens;
      modelTokens.set(modelKey, modelRunning);
      if (modelRunning >= DEEP_DIVER_MODEL_FLOOR && !bigModels.has(modelKey)) {
        bigModels.add(modelKey);
        bump("deep_diver", bigModels.size, row.hour_start, { models: [...bigModels] });
      }
      if (lowerModel.startsWith("claude")) {
        claudeTokens += tokens;
        bump("claude_survivor", claudeTokens, row.hour_start);
      }
      if (lowerModel.includes("deepseek") || sourceKey.includes("deepseek")) {
        deepseekTokens += tokens;
        bump("wishing_well", deepseekTokens, row.hour_start);
      }
      const vendorBadge = NEW_VENDOR_BADGES.find(([, , pattern]) => pattern.test(lowerModel));
      if (vendorBadge) {
        const [, badgeId] = vendorBadge;
        bump(badgeId, trackers[badgeId].value + tokens, row.hour_start);
      }
      const domesticFamily = vendorBadge?.[0] || domesticFamilyFor(lowerModel, sourceKey);
      if (domesticFamily && !domesticFamilies.has(domesticFamily)) {
        domesticFamilies.add(domesticFamily);
        bump("dragon_heir", domesticFamilies.size, row.hour_start, { families: [...domesticFamilies] });
      }
      if (
        lowerModel.startsWith("gpt") ||
        lowerModel.startsWith("o1") ||
        lowerModel.startsWith("o3") ||
        lowerModel.startsWith("o4") ||
        lowerModel.startsWith("chatgpt") ||
        lowerModel.startsWith("text-davinci") ||
        lowerModel.includes("openai")
      ) {
        openaiTokens += tokens;
        bump("closed_source_loyalist", openaiTokens, row.hour_start);
      }
      if (
        sourceKey === "ollama" ||
        sourceKey === "lmstudio" ||
        sourceKey === "vllm" ||
        sourceKey === "local" ||
        sourceKey.includes("localhost") ||
        rawLowerModel.startsWith("ollama/") ||
        rawLowerModel.includes(":local")
      ) {
        offgridTokens += tokens;
        bump("offgrid_sovereign", offgridTokens, row.hour_start);
      }
      if (
        lowerModel.includes("glm") ||
        lowerModel.includes("chatglm") ||
        lowerModel.includes("codegeex") ||
        lowerModel.includes("zhipu") ||
        sourceKey.includes("zhipu") ||
        sourceKey.includes("glm")
      ) {
        zhipuTokens += tokens;
        bump("zhipu_sage", zhipuTokens, row.hour_start);
      }
      if (
        lowerModel.includes("moonshot") ||
        lowerModel.includes("kimi") ||
        sourceKey.includes("kimi") ||
        sourceKey.includes("moonshot")
      ) {
        moonshotTokens += tokens;
        bump("moonshot_voyager", moonshotTokens, row.hour_start);
      }
      if (
        lowerModel.includes("minimax") ||
        lowerModel.includes("abab") ||
        lowerModel.includes("hailuo") ||
        lowerModel.includes("m3.") ||
        lowerModel.includes("m3-") ||
        sourceKey.includes("minimax") ||
        sourceKey.includes("hailuo")
      ) {
        minimaxTokens += tokens;
        bump("minimax_abyss", minimaxTokens, row.hour_start);
      }
      if (
        lowerModel.includes("gemini") ||
        lowerModel.includes("gemma") ||
        lowerModel.includes("google") ||
        sourceKey.includes("gemini") ||
        sourceKey.includes("google")
      ) {
        geminiTokens += tokens;
        bump("gemini_gemma", geminiTokens, row.hour_start);
      }
      if (
        lowerModel.includes("grok") ||
        lowerModel.includes("xai") ||
        sourceKey.includes("grok") ||
        sourceKey.includes("xai") ||
        (sourceKey === "cursor" && (lowerModel.includes("grok") || lowerModel === "auto"))
      ) {
        grokTokens += tokens;
        bump("hyperspeed_grok", grokTokens, row.hour_start);
      }
      if (
        lowerModel.includes("qwen") ||
        lowerModel.includes("tongyi") ||
        lowerModel.includes("qianwen") ||
        sourceKey.includes("qwen") ||
        sourceKey.includes("bailian") ||
        sourceKey.includes("aliyun") ||
        sourceKey.includes("dashscope")
      ) {
        qwenTokens += tokens;
        bump("qwen_dynasty", qwenTokens, row.hour_start);
      }
      if (lowerModel.includes("flash")) {
        flashTokens += tokens;
        bump("flash_immortal", flashTokens, row.hour_start);
      }
      if (
        lowerModel.includes("seed") ||
        lowerModel.includes("doubao") ||
        lowerModel.includes("skylark") ||
        lowerModel.startsWith("ep-") ||
        sourceKey.includes("doubao") ||
        sourceKey.includes("volcengine") ||
        sourceKey.includes("bytedance")
      ) {
        seedanceTokens += tokens;
        bump("seedance_master", seedanceTokens, row.hour_start);
      }
      if (
        lowerModel.includes("longcat") ||
        lowerModel.includes("meituan") ||
        sourceKey.includes("meituan") ||
        sourceKey.includes("longcat")
      ) {
        meituanTokens += tokens;
        bump("meituan_longcat", meituanTokens, row.hour_start);
      }
      if (
        lowerModel.includes("chatrhino") ||
        lowerModel.includes("joycoder") ||
        lowerModel.includes("joycode") ||
        lowerModel.includes("joy-code") ||
        lowerModel.includes("joy_code") ||
        lowerModel.includes("yanxi") ||
        lowerModel.includes("言犀") ||
        lowerModel.startsWith("jd-") ||
        lowerModel.includes("jd_") ||
        lowerModel.includes("jingdong") ||
        sourceKey.includes("jd") ||
        sourceKey.includes("joycoder") ||
        sourceKey.includes("joycode") ||
        sourceKey.includes("yanxi")
      ) {
        jdTokens += tokens;
        bump("jd_joy_brother", jdTokens, row.hour_start);
      }
      if (
        lowerModel.includes("hunyuan") ||
        lowerModel.includes("tencent") ||
        lowerModel.includes("混元") ||
        /(^|[-_/])hy\d/.test(lowerModel) ||
        sourceKey.includes("hunyuan") ||
        sourceKey.includes("tencent")
      ) {
        hunyuanTokens += tokens;
        bump("hunyuan_master", hunyuanTokens, row.hour_start);
      }
      if (
        lowerModel.startsWith("step-") ||
        lowerModel.includes("stepfun") ||
        lowerModel.includes("跃问") ||
        lowerModel.includes("阶跃") ||
        sourceKey.includes("stepfun") ||
        sourceKey.includes("step")
      ) {
        stepfunTokens += tokens;
        bump("stepfun_voyager", stepfunTokens, row.hour_start);
      }
      if (lowerModel.includes("mistral") || lowerModel.includes("devstral")
        || lowerModel.includes("magistral") || lowerModel.includes("pixtral")
        || lowerModel.includes("codestral")) {
        mistralTokens += tokens;
        bump("mistral_westwind", mistralTokens, row.hour_start);
      }
      if (lowerModel.includes("nemotron")) {
        nemotronTokens += tokens;
        bump("nemotron_spiral", nemotronTokens, row.hour_start);
      }
      if (/(^|[-_/ ])phi-\d/.test(lowerModel)) {
        phiTokens += tokens;
        bump("phi_disciple", phiTokens, row.hour_start);
      }
      if (lowerModel.includes("llama") || lowerModel.includes("muse-spark")) {
        metaTokens += tokens;
        bump("spark_alpaca", metaTokens, row.hour_start);
      }
      if (OPEN_WEIGHT_LICENSE_PATTERNS.some((re) => re.test(lowerModel))) {
        openWeightTokens += tokens;
        bump("open_commons", openWeightTokens, row.hour_start);
      }
      // iFlytek: Spark model ids only. "Muse Spark" is Meta's, so the bare
      // `spark` token must not swallow it.
      if (
        (!lowerModel.includes("muse-spark") && /(^|[-_/ ])spark/.test(lowerModel)) ||
        lowerModel.includes("iflytek") ||
        lowerModel.includes("iflycode") ||
        sourceKey.includes("iflytek")
      ) {
        iflytekTokens += tokens;
        bump("iflytek_spark", iflytekTokens, row.hour_start);
      }
      if (lowerModel.includes("sensenova")) {
        sensenovaTokens += tokens;
        bump("sensenova_daily", sensenovaTokens, row.hour_start);
      }
      if (lowerModel.includes("mimo")) {
        xiaomiTokens += tokens;
        bump("xiaomi_mimo", xiaomiTokens, row.hour_start);
      }
      const ARBITRAGE_PATTERNS = [
        "apigoto", "agentrouter", "opencode", "openrouter", "codearts",
        "copilot", "cloudflare", "nvidia", "kilo", "mistral",
        "groq", "sensenova", "siliconflow", "volcengine", "supercomputing",
        "bailian", "trae", "workbuddy", "qoder", "minimax",
        "tuanjie", "loomy", "agent2api", "autoclaw", "cline",
        "deepseek", "ark", "zcode", "cola", "kimi"
      ];
      for (const pattern of ARBITRAGE_PATTERNS) {
        if (sourceKey.includes(pattern) || lowerModel.includes(pattern)) {
          arbitragePlatforms.add(pattern);
        }
      }
      bump("token_arbitrageur", arbitragePlatforms.size, row.hour_start, { platforms: [...arbitragePlatforms] });
    }
    const d = new Date(row.hour_start);
    const mins = d.getUTCMinutes();
    const parts = getZonedParts(row.hour_start, timeZoneContext || {});
    if (mins >= 50 || (parts && parts.hour === 23)) {
      buzzerCount += 1;
      bump("buzzer_beater", buzzerCount, row.hour_start);
    }
    if (!parts) continue;
    // Hour-of-day footprints for around_the_clock: one point per local hour
    // 0–23, across the whole history.
    if (!dayHourBuckets.has(parts.hour)) {
      dayHourBuckets.add(parts.hour);
      bump("around_the_clock", dayHourBuckets.size, row.hour_start);
    }
    // night_owl / early_bird: one point per active half-hour bucket inside
    // 00:00–03:59 / 05:00–08:59 local time.
    if (parts.hour < 4 && !nightHours.has(row.hour_start)) {
      nightHours.add(row.hour_start);
      bump("night_owl", nightHours.size, row.hour_start);
    }
    if (parts.hour >= 5 && parts.hour < 9 && !earlyHours.has(row.hour_start)) {
      earlyHours.add(row.hour_start);
      bump("early_bird", earlyHours.size, row.hour_start);
    }
  }

  // 斩杀线 is a whole-history ratio, not a per-hour peak: replay the final
  // DeepSeek share after the queue is consumed. The engine is monotonic, so
  // crossing the line once keeps the tier if later usage dilutes the share.
  if (localTotalTokens > 0) {
    bump("kill_line", (deepseekTokens * 100) / localTotalTokens, lastLocalHour);
  }

  // ── Cloud-parity replay, straight from the local queue ─────────────────────
  // day -> { tokens, output, models:Set, sources:Set } keyed by UTC day.
  const days = new Map();
  for (const row of queueRows || []) {
    if (!row || !row.hour_start) continue;
    const tokens = Number(row.total_tokens || 0);
    if (!(tokens > 0)) continue;
    const day = utcDayKey(row.hour_start);
    if (!day) continue;
    let entry = days.get(day);
    if (!entry) {
      entry = { tokens: 0, output: 0, cliTokens: 0, models: new Set(), sources: new Set() };
      days.set(day, entry);
    }
    const src = String(row.source || "").toLowerCase();
    if (isTerminalSource(src)) {
      entry.cliTokens += tokens;
    }
    entry.tokens += tokens;
    entry.output += Number(row.output_tokens || 0);
    if (row.model) entry.models.add(String(row.model));
    if (row.source) entry.sources.add(String(row.source));
  }

  const dayKeys = [...days.keys()].sort();
  const seenModels = new Set();
  const seenSources = new Set();
  const firstModelDay = new Map();
  const weekTokens = new Map();
  const monthActiveDays = new Map();
  const firstDayMs = dayKeys.length ? Date.parse(`${dayKeys[0]}T00:00:00Z`) : null;
  let totalTokens = 0;
  let totalOutput = 0;
  let bestDay = 0;
  let activeDays = 0;
  let weekendDays = 0;
  let runLength = 0;
  let longestRun = 0;
  let prevDayMs = null;
  let terminalDays = 0;
  const isoWeeksTracking = new Map();

  for (const day of dayKeys) {
    const entry = days.get(day);
    const atIso = `${day}T00:00:00.000Z`;
    const dayMs = Date.parse(`${day}T00:00:00Z`);
    totalTokens += entry.tokens;
    totalOutput += entry.output;
    if (entry.tokens > bestDay) bestDay = entry.tokens;
    activeDays += 1;
    const dow = new Date(dayMs).getUTCDay();
    if (dow === 0 || dow === 6) weekendDays += 1;
    for (const model of entry.models) {
      seenModels.add(model);
      if (!firstModelDay.has(model)) firstModelDay.set(model, day);
    }
    for (const source of entry.sources) seenSources.add(source);
    // phoenix: a skipped stretch counts on the day the user returns — the
    // gap spans both endpoints, same as the SQL CTE (Fri → Mon gaps 3).
    if (prevDayMs !== null && dayMs - prevDayMs > DAY_MS) {
      bump("phoenix", Math.round((dayMs - prevDayMs) / DAY_MS), atIso, {
        gap_start: new Date(prevDayMs).toISOString().slice(0, 10),
        return_day: day,
      });
    }
    runLength = prevDayMs !== null && dayMs - prevDayMs === DAY_MS ? runLength + 1 : 1;
    prevDayMs = dayMs;
    if (runLength > longestRun) longestRun = runLength;
    const weekStart = isoWeekStartMs(dayMs);
    weekTokens.set(weekStart, (weekTokens.get(weekStart) || 0) + entry.tokens);
    // iron_month / multitool_day / full_blast: per-month active-day count,
    // per-day tool breadth, and the running ISO-week total. bump() keeps
    // only the running maximum, so partial weeks/months never downgrade.
    const monthKey = day.slice(0, 7);
    const monthCount = (monthActiveDays.get(monthKey) || 0) + 1;
    monthActiveDays.set(monthKey, monthCount);
    bump("iron_month", monthCount, atIso, { month: monthKey });
    bump("multitool_day", entry.sources.size, atIso, { day, tools: [...entry.sources] });
    bump("full_blast", weekTokens.get(weekStart), atIso, {
      week: new Date(weekStart).toISOString().slice(0, 10),
    });

    bump("token_titan", totalTokens, atIso);
    bump("big_day", entry.tokens, atIso);
    bump("wordsmith", totalOutput, atIso);
    bump("marathoner", activeDays, atIso);
    bump("streak", runLength, atIso);
    bump("weekend_warrior", weekendDays, atIso);
    bump("polyglot", seenModels.size, atIso);
    bump("multitool", seenSources.size, atIso);
    // Veteran marches with the calendar (days since the first record), not with
    // the set of active days — same definition as the SQL base CTE.
    if (firstDayMs !== null) {
      bump("veteran", Math.max(0, Math.round((dayMs - firstDayMs) / DAY_MS)), atIso);
    }

    if (entry.tokens > 0 && entry.cliTokens / entry.tokens >= 0.9) {
      terminalDays += 1;
      bump("terminal_purist", terminalDays, atIso);
    }

    let wInfo = isoWeeksTracking.get(weekStart);
    if (!wInfo) {
      wInfo = { weekdays: 0, weekendTokens: 0 };
      isoWeeksTracking.set(weekStart, wInfo);
    }
    if (dow >= 1 && dow <= 5) wInfo.weekdays += 1;
    if (dow === 0 || dow === 6) wInfo.weekendTokens += entry.tokens;
  }

  // TT-OAI-V4 W08: the official supplement is real usage and already carries a
  // per-day amount (the official daily bucket), so token-amount badges use the
  // same merged per-day figures as the daily table:
  //   - token_titan: cumulative tokens;
  //   - big_day: a single day's tokens (official bucket day = the same UTC day
  //     basis this badge already uses);
  //   - full_blast / momentum: ISO-week totals.
  // Badges that need an event, a model, a session, a cost or a device are left
  // untouched: the official ledger cannot prove any of those.
  const supplementByDay = new Map();
  if (officialSupplementDays && typeof officialSupplementDays.forEach === 'function') {
    for (const [day, amount] of officialSupplementDays) {
      if (!utcDayKey(day)) continue;
      const tokens = Number(amount);
      if (!Number.isFinite(tokens) || tokens <= 0) continue;
      supplementByDay.set(day, (supplementByDay.get(day) || 0) + tokens);
    }
  }
  let supplementTokens = 0;
  for (const amount of supplementByDay.values()) supplementTokens += amount;
  if (!(supplementTokens > 0)) supplementTokens = Number(officialSupplementTokens) || 0;

  if (supplementTokens > 0 && dayKeys.length > 0) {
    bump("token_titan", totalTokens + supplementTokens, `${dayKeys[dayKeys.length - 1]}T00:00:00.000Z`);
  }

  if (supplementByDay.size > 0) {
    for (const [day, amount] of supplementByDay) {
      const atIso = `${day}T00:00:00.000Z`;
      const localDayTokens = days.has(day) ? days.get(day).tokens : 0;
      bump("big_day", localDayTokens + amount, atIso, { day });
      const dayMs = Date.parse(`${day}T00:00:00Z`);
      if (!Number.isFinite(dayMs)) continue;
      const weekStart = isoWeekStartMs(dayMs);
      weekTokens.set(weekStart, (weekTokens.get(weekStart) || 0) + amount);
      bump("full_blast", weekTokens.get(weekStart), atIso, {
        week: new Date(weekStart).toISOString().slice(0, 10),
      });
    }
  }

  // TT-OAI-V4 W11 (P0 口径纠偏): lifetime spend badges count the estimated
  // value of official-only usage as well. Without this the money badge would
  // describe a strictly smaller bill than the card and the site total show.
  const supplementCostUsd = Number(officialSupplementCostUsd) || 0;
  if (supplementCostUsd > 0) {
    const atIso = officialSupplementCostDay
      ? `${officialSupplementCostDay}T00:00:00.000Z`
      : (dayKeys.length > 0 ? `${dayKeys[dayKeys.length - 1]}T00:00:00.000Z` : null);
    bump("real_money", costTotal + supplementCostUsd, atIso);
  }

  let zenWeeksCount = 0;
  for (const [wStart, wInfo] of isoWeeksTracking) {
    if (wInfo.weekdays > 0 && wInfo.weekendTokens === 0) {
      zenWeeksCount += 1;
      bump("zen_balancer", zenWeeksCount, new Date(wStart).toISOString());
    }
  }
  void longestRun;

  // LOCAL trendsetter, original semantics: a model counts when this machine used
  // it inside the debut window of the vendor's public release. Ledger strings are
  // aliases of one model, so they collapse to the earliest day seen before the
  // catalog judges them. A model with no catalogued date gets no verdict either
  // way — an unfinished catalog must not cost a tier — so it still counts, and
  // the split ships in `meta` rather than hiding inside the total.
  if (dayKeys.length > 0) {
    const earliestUse = new Map();
    for (const [model, firstDay] of firstModelDay) {
      const identity = identityKeyFor(model);
      if (!identity) continue;
      const prior = earliestUse.get(identity);
      if (!prior || firstDay < prior) earliestUse.set(identity, firstDay);
    }
    let debutWeekModels = 0;
    let betaModels = 0;
    let lateModels = 0;
    let codenameModels = 0;
    let unjudgedModels = 0;
    for (const [identity, firstDay] of earliestUse) {
      const verdict = classifyKey(identity, firstDay);
      if (verdict.status === "early") {
        debutWeekModels += 1;
        // Used before the announcement, i.e. during a beta or staged rollout.
        // Counted, but shown separately so the split is never hidden in the total.
        if (verdict.pre_beta) betaModels += 1;
      } else if (verdict.status === "late") lateModels += 1;
      else if (verdict.status === "codename") codenameModels += 1;
      else if (verdict.status === "unverified") unjudgedModels += 1;
    }
    const earlyModels = debutWeekModels + codenameModels + unjudgedModels;
    if (earlyModels > 0) {
      bump("trendsetter", earlyModels, `${dayKeys[dayKeys.length - 1]}T00:00:00.000Z`, {
        first_day: dayKeys[0],
        debut_week: debutWeekModels,
        beta: betaModels,
        codename: codenameModels,
        unjudged: unjudgedModels,
        late: lateModels,
      });
    }
    // LOCAL podium: one machine has one profile, so its local rank is 1.
    // Cloud mode still uses the shared leaderboard rank and thresholds.
    bumpLower("podium", 1, `${dayKeys[dayKeys.length - 1]}T00:00:00.000Z`, {
      scope: "local",
    });
  }

  // Best adjacent-week growth. The previous week must sit exactly 7 days earlier
  // and clear the floor, mirroring the SQL momentum CTE.
  let bestMomentum = 0;
  let momentumCrossedMs = null;
  for (const weekStart of [...weekTokens.keys()].sort((a, b) => a - b)) {
    const prev = weekTokens.get(weekStart - 7 * DAY_MS);
    if (!(prev >= MOMENTUM_PREV_WEEK_FLOOR)) continue;
    const ratio = weekTokens.get(weekStart) / prev;
    if (ratio > bestMomentum) {
      bestMomentum = ratio;
      momentumCrossedMs = weekStart;
    }
  }
  if (momentumCrossedMs !== null) {
    bump("momentum", bestMomentum, new Date(momentumCrossedMs + 7 * DAY_MS).toISOString());
  }

  // heart_model: the favorite model's share of lifetime tokens, in percent.
  // Needs >= 5 distinct models — a one-model history is 100% by definition,
  // not devotion. Achieved timestamp lands on the last active day (the
  // share is a whole-history ratio, replayed once the queue is consumed).
  if (seenModels.size >= 5 && totalTokens > 0) {
    let topModel = null;
    let topTokens = 0;
    for (const [model, t] of modelTokens) {
      if (t > topTokens) {
        topTokens = t;
        topModel = model;
      }
    }
    if (topModel) {
      bump(
        "heart_model",
        (topTokens * 100) / totalTokens,
        dayKeys.length ? `${dayKeys[dayKeys.length - 1]}T00:00:00.000Z` : null,
        { model: topModel },
      );
    }
  }

  // session_marathon: longest single session that actually spent tokens.
  // Session rows may arrive as fragments; taking the max row duration is
  // conservative (never overstates a session's length).
  let longestSessionMs = 0;
  let longestSession = null;
  for (const session of sessions || []) {
    if (!session || Number(session.total_tokens || 0) <= 0) continue;
    if (Number(session.duration_ms || 0) > longestSessionMs) {
      longestSessionMs = Number(session.duration_ms || 0);
      longestSession = session;
    }
  }
  if (longestSession) {
    bump(
      "session_marathon",
      longestSessionMs,
      longestSession.ended_at || longestSession.started_at || null,
      { session_hash: longestSession.session_hash || null },
    );
  }

  // sprinter: the fastest output rate ever sustained inside a SINGLE
  // conversation task. The queue has no task id (its key is
  // source|model|hour_start), so only the session sidecar can answer this.
  // Rows under five seconds are ignored — 40 tokens in 0.3s divides out to a
  // flattering 133 tok/s that no model actually held.
  let fastestRate = 0;
  let fastestSession = null;
  for (const session of sessions || []) {
    const perf = session?.performance;
    const rate = Number(perf?.estimated_tokens_per_second || 0);
    if (!Number.isFinite(rate) || rate <= fastestRate) continue;
    if (Number(perf.estimated_duration_ms || 0) < 5000) continue;
    if (Number(perf.estimated_output_tokens || 0) < 200) continue;
    fastestRate = rate;
    fastestSession = session;
  }
  if (fastestSession) {
    bump(
      "sprinter",
      fastestRate,
      fastestSession.ended_at || fastestSession.started_at || null,
      { session_hash: fastestSession.session_hash || null },
    );
  }

  // Apply the sessions page's edit/retry rule after combining fragments.
  const editCounts = new Map();
  for (const session of editSessions) {
    if (!session?.session_hash) continue;
    const current = editCounts.get(session.session_hash) || { edits: 0, retries: 0, at: "" };
    current.edits += Number(session.edit_turns) || 0;
    current.retries += Number(session.retry_turns) || 0;
    const at = session.ended_at || session.started_at;
    if (typeof at === "string" && Number.isFinite(Date.parse(at)) && at > current.at) current.at = at;
    editCounts.set(session.session_hash, current);
  }
  const firstPassDates = new Set();
  const eligible = [...editCounts.values()].filter(({ edits, retries, at }) => edits === 1 && retries === 0 && at);
  eligible.sort((a, b) => a.at.localeCompare(b.at));
  for (const { at } of eligible) {
    firstPassDates.add(rowDayKey({ hour_start: at }, timeZoneContext));
    bump("first_pass_days", firstPassDates.size, at);
  }

  const practicedSkills = new Map();
  for (const row of skills) {
    if (typeof row?.skill !== "string" || !Number.isInteger(row.invocations) || row.invocations < 2) continue;
    const name = row.skill.trim();
    if (!name) continue;
    const qualifiedAt = typeof row.qualifiedAt === "string" && Number.isFinite(Date.parse(row.qualifiedAt))
      ? row.qualifiedAt : null;
    const previous = practicedSkills.get(name);
    if (!previous || (qualifiedAt && qualifiedAt < previous)) practicedSkills.set(name, qualifiedAt);
  }
  const skillDates = [...practicedSkills.values()].filter(Boolean).sort();
  for (const [index, at] of skillDates.entries()) bump("skill_toolbox", index + 1, at);
  // Legacy snapshots still prove the count before their logs are replayed.
  bump("skill_toolbox", practicedSkills.size, null);

  // grand_slam reads the other badges' final tiers, so it is computed after
  // every tracker has consumed the queue. The badge excludes itself, exactly
  // like the SQL catalog's diamonds CTE. online-only cross-user badges are not
  // in this map, so the local count is the honest local diamond count.
  let diamondBadges = 0;
  let latestDiamondAt = null;
  for (const [badgeId, thresholds] of Object.entries(ALL_LOCAL_BADGE_THRESHOLDS)) {
    if (badgeId === "grand_slam") continue;
    const tracker = trackers[badgeId];
    if (tierForValue(tracker.value, thresholds, LOWER_IS_BETTER_BADGES.has(badgeId)) !== 4) continue;
    diamondBadges += 1;
    const at = tracker.achieved.diamond;
    if (at && (!latestDiamondAt || at > latestDiamondAt)) latestDiamondAt = at;
  }
  if (diamondBadges > 0) bump("grand_slam", diamondBadges, latestDiamondAt);

  return Object.entries(ALL_LOCAL_BADGE_THRESHOLDS).map(([badgeId, thresholds]) => {
    const tracker = trackers[badgeId];
    const lowerIsBetter = LOWER_IS_BETTER_BADGES.has(badgeId);
    const hasValue = Number.isFinite(tracker.value);
    const value = hasValue ? tracker.value : 0;
    // Infinity is the "no rank observed yet" sentinel for lower-is-better
    // badges; converting it to 0 would incorrectly look like rank #0.
    const tier = hasValue ? tierForValue(value, thresholds, lowerIsBetter) : 0;
    return {
      id: badgeId,
      tier,
      metric_value: value,
      thresholds: thresholds.slice(),
      lower_is_better: lowerIsBetter,
      next_threshold: tier >= 4 ? null : thresholds[tier],
      achieved: {
        bronze: tracker.achieved.bronze || null,
        silver: tracker.achieved.silver || null,
        gold: tracker.achieved.gold || null,
        diamond: tracker.achieved.diamond || null,
      },
      meta: tracker.meta,
    };
  });
}

// ── Local leaderboard (history on this machine) ─────────────────────────────
// The shipped leaderboard used to require the cloud/self-host account. The
// open-source default must not leave that page blank, so the local CLI serves
// a one-profile history from the same deduped queue the dashboard already
// uses. It is deliberately NOT a fake multi-user ranking: one machine is one
// row, ranked #1, with its real period totals and provider split.




function computeLocalLeaderboard(queueRows, projectRows, {
  period = "week",
  nowMs = Date.now(),
  displayName = null,
  machineId = null,
  timeZoneContext = null,
  supplementScope = null,
} = {}) {
  const window = leaderboardWindow(period, nowMs);
  // TT-OAI-V4 W07: a period total that omits the official supplement would
  // contradict the home hero and the CODEX card. The supplement joins the
  // window total and the CODEX column only — no input/output split, no model,
  // no conversation count.
  const supplementTokens = Number(supplementTotalInRange(supplementScope, window.from || "", window.to || ""));
  const inWindow = (row) => {
    const day = String(row?.hour_start || "").slice(0, 10);
    if (!day) return false;
    if (window.from && day < window.from) return false;
    return day <= window.to;
  };
  const rows = (Array.isArray(queueRows) ? queueRows : []).filter(inWindow);

  const providerTotals = Object.fromEntries(
    LEADERBOARD_PROVIDER_COLUMNS.map(([column]) => [column, 0]).concat([["other_tokens", 0]]),
  );
  const totals = {
    total_tokens: 0,
    input_tokens: 0,
    output_tokens: 0,
    cached_input_tokens: 0,
    conversation_count: 0,
    estimated_cost_usd: 0,
  };
  const models = {};
  for (const row of rows) {
    const tokens = Number(row.total_tokens || 0);
    totals.total_tokens += tokens;
    totals.input_tokens += Number(row.input_tokens || 0);
    totals.output_tokens += Number(row.output_tokens || 0);
    totals.cached_input_tokens += Number(row.cached_input_tokens || 0);
    totals.conversation_count += Number(row.conversation_count || 0);
    totals.estimated_cost_usd += foldTraeRowCost(row, computeRowCost(row));
    providerTotals[leaderboardProviderColumn(row.source)] += tokens;
    if (row.model) models[row.model] = (models[row.model] || 0) + tokens;
  }
  if (supplementTokens > 0) {
    totals.total_tokens += supplementTokens;
    providerTotals[leaderboardProviderColumn("codex")] += supplementTokens;
  }

  const from = window.from || String(
    (Array.isArray(queueRows) ? queueRows : [])
      .map((row) => String(row?.hour_start || "").slice(0, 10))
      .filter(Boolean)
      .sort()[0] || window.to,
  );
  const generatedAt = new Date(nowMs).toISOString();
  const earned = computeLocalAchievements(queueRows, projectRows, {
    timeZoneContext,
    officialSupplementTokens: supplementTokens,
    officialSupplementDays: supplementTokens > 0
      ? supplementDaysInRange(supplementScope, window.from || "", window.to || "")
      : null,
  })
    .filter((badge) => (badge.tier || 0) >= 1)
    .sort((a, b) => (b.tier || 0) - (a.tier || 0) || String(a.id).localeCompare(String(b.id)));
  const badges = earned.slice(0, 3).map((badge) => ({ id: badge.id, tier: badge.tier }));

  if (totals.total_tokens <= 0) {
    return {
      entries: [],
      me: null,
      total_entries: 0,
      total_pages: 0,
      page: 1,
      from,
      to: window.to,
      generated_at: generatedAt,
      source: "local",
    };
  }

  const entry = {
    rank: 1,
    user_id: null,
    display_name: displayName || "Local device",
    avatar_url: null,
    github_url: null,
    is_public: false,
    is_me: true,
    machine_id: machineId || null,
    ...totals,
    ...providerTotals,
    total_tokens: totals.total_tokens,
    estimated_cost_usd: totals.estimated_cost_usd,
    models,
    badges,
    badge_count: earned.length,
    generated_at: generatedAt,
  };
  return {
    entries: [entry],
    me: entry,
    total_entries: 1,
    total_pages: 1,
    page: 1,
    from,
    to: window.to,
    generated_at: generatedAt,
    source: "local",
  };
}

function getTimeZoneContext(url) {
  const tz = String(url.searchParams.get("tz") || "").trim();
  const rawOffset = Number(url.searchParams.get("tz_offset_minutes"));
  return {
    timeZone: tz || null,
    offsetMinutes: Number.isFinite(rawOffset) ? Math.trunc(rawOffset) : null,
  };
}

function resolveZonedEntry(date, { timeZone, offsetMinutes } = {}) {
  const isStringKey = typeof date === "string" && date.length > 0;
  const hasExplicitZone = Boolean(timeZone) || Number.isFinite(offsetMinutes);
  const zoneKey = isStringKey && hasExplicitZone
    ? `${timeZone || ""}|${Number.isFinite(offsetMinutes) ? Math.trunc(offsetMinutes) : ""}`
    : null;
  let zoneEntries = zoneKey ? zonedTimestampCache.get(zoneKey) : null;
  if (zoneEntries && zoneEntries.has(date)) {
    const hit = zoneEntries.get(date);
    zoneEntries.delete(date);
    zoneEntries.set(date, hit);
    zonedTimestampCache.delete(zoneKey);
    zonedTimestampCache.set(zoneKey, zoneEntries);
    return hit;
  }

  const dt = date instanceof Date ? date : new Date(date);
  if (!Number.isFinite(dt.getTime())) return null;

  let resolvedParts = null;
  let cacheable = false;
  if (timeZone && typeof Intl !== "undefined" && Intl.DateTimeFormat) {
    try {
      let formatter;
      if (zonedPartsFormatters.has(timeZone)) {
        formatter = zonedPartsFormatters.get(timeZone);
      } else {
        try {
          formatter = new Intl.DateTimeFormat("en-CA", {
            timeZone,
            year: "numeric",
            month: "2-digit",
            day: "2-digit",
            hour: "2-digit",
            minute: "2-digit",
            second: "2-digit",
            hourCycle: "h23",
          });
        } catch {
          // Cache invalid zone ids too; otherwise a bad local query would
          // throw once per queue row before falling back to its fixed offset.
          formatter = null;
        }
        boundedCacheSet(
          zonedPartsFormatters,
          timeZone,
          formatter,
          MAX_TIME_ZONE_CACHE_ENTRIES,
        );
      }
      if (formatter) {
        const parts = formatter.formatToParts(dt);
        let year = NaN;
        let month = NaN;
        let day = NaN;
        let hour = NaN;
        let minute = NaN;
        let second = NaN;
        for (let i = 0; i < parts.length; i += 1) {
          const part = parts[i];
          if (!part || !part.value) continue;
          if (part.type === "year") year = Number(part.value);
          else if (part.type === "month") month = Number(part.value);
          else if (part.type === "day") day = Number(part.value);
          else if (part.type === "hour") hour = Number(part.value);
          else if (part.type === "minute") minute = Number(part.value);
          else if (part.type === "second") second = Number(part.value);
        }
        if ([year, month, day, hour, minute, second].every(Number.isFinite)) {
          resolvedParts = { year, month, day, hour, minute, second };
          cacheable = true;
        }
      }
    } catch (_e) {
      // fall through
    }
  }

  if (!resolvedParts && Number.isFinite(offsetMinutes)) {
    const shifted = new Date(dt.getTime() + Math.trunc(offsetMinutes) * 60 * 1000);
    resolvedParts = {
      year: shifted.getUTCFullYear(),
      month: shifted.getUTCMonth() + 1,
      day: shifted.getUTCDate(),
      hour: shifted.getUTCHours(),
      minute: shifted.getUTCMinutes(),
      second: shifted.getUTCSeconds(),
    };
    cacheable = true;
  }

  if (!resolvedParts) {
    resolvedParts = {
      year: dt.getFullYear(),
      month: dt.getMonth() + 1,
      day: dt.getDate(),
      hour: dt.getHours(),
      minute: dt.getMinutes(),
      second: dt.getSeconds(),
    };
  }

  const entry = {
    parts: resolvedParts,
    dayKey: `${resolvedParts.year}-${String(resolvedParts.month).padStart(2, "0")}-${String(resolvedParts.day).padStart(2, "0")}`,
  };
  if (zoneKey && cacheable) {
    if (!zoneEntries) {
      zoneEntries = new Map();
      boundedCacheSet(zonedTimestampCache, zoneKey, zoneEntries, MAX_TIME_ZONE_CACHE_ENTRIES);
    }
    boundedCacheSet(zoneEntries, date, entry, MAX_ZONED_TIMESTAMP_CACHE_ENTRIES);
  }
  return entry;
}

function getZonedParts(date, timeZoneContext = {}) {
  const entry = resolveZonedEntry(date, timeZoneContext);
  return entry ? { ...entry.parts } : null;
}

function getZonedDayKey(date, timeZoneContext = {}) {
  const entry = resolveZonedEntry(date, timeZoneContext);
  return entry ? entry.dayKey : "";
}

function formatPartsDayKey(parts) {
  if (!parts) return "";
  return `${parts.year}-${String(parts.month).padStart(2, "0")}-${String(parts.day).padStart(2, "0")}`;
}

async function aggregateHourlyByDay(rows, dayKey, timeZoneContext) {
  const byHour = new Map();
  let processed = 0;
  for (const row of rows) {
    if (++processed % AGGREGATION_BATCH_ROWS === 0) await yieldToRequests();
    if (!row.hour_start) continue;
    const entry = resolveZonedEntry(row.hour_start, timeZoneContext || {});
    if (!entry || entry.dayKey !== dayKey) continue;
    const hourKey = `${dayKey}T${String(entry.parts.hour).padStart(2, "0")}:00:00`;
    if (!byHour.has(hourKey)) {
      byHour.set(hourKey, {
        hour: hourKey,
        total_tokens: 0,
        billable_total_tokens: 0,
        total_cost_usd: 0,
        input_tokens: 0,
        output_tokens: 0,
        cached_input_tokens: 0,
        cache_creation_input_tokens: 0,
        reasoning_output_tokens: 0,
        conversation_count: 0,
      });
    }
    const bucket = byHour.get(hourKey);
    bucket.total_tokens += row.total_tokens || 0;
    bucket.billable_total_tokens += row.billable_total_tokens ?? row.total_tokens ?? 0;
    bucket.input_tokens += row.input_tokens || 0;
    bucket.output_tokens += row.output_tokens || 0;
    bucket.cached_input_tokens += row.cached_input_tokens || 0;
    bucket.cache_creation_input_tokens += row.cache_creation_input_tokens || 0;
    bucket.reasoning_output_tokens += row.reasoning_output_tokens || 0;
    bucket.conversation_count += row.conversation_count || 0;
    bucket.total_cost_usd = (bucket.total_cost_usd || 0) + foldTraeRowCost(row, computeRowCost(row));

    if (!bucket.models) {
      bucket.models = {};
    }
    const model = row.model || "unknown";
    bucket.models[model] = (bucket.models[model] || 0) + (row.total_tokens || 0);
  }
  const hours = Array.from(byHour.values()).sort((a, b) => compareCodeUnits(a.hour, b.hour));
  return hours;
}

// TT-PRECISION-V1 P03 — precision coverage report, served from its own
// endpoint.
//
// Why a separate endpoint instead of extra fields on /usage-summary and
// /usage-daily: those responses are pinned byte-for-byte by the frozen E3-D
// behavioral-parity baseline (test/local-api-e3d-behavioral-parity.test.js).
// Adding keys there would break a real gate rather than document a change, so
// the precision split travels on its own route and the existing payloads stay
// exactly as they were.
//
// P06 rewrites the classification only: no token number, cost amount, bucket
// key or de-duplication rule moves. What changes is which class each row lands
// in and how much the report admits it does not know.
const PRECISION_COMPONENT_TOKEN_FIELDS = Object.freeze({
  input: "input_tokens",
  output: "output_tokens",
  cache_read: "cached_input_tokens",
  cache_write: "cache_creation_input_tokens",
  reasoning: "reasoning_output_tokens",
});

/**
 * Cost class of one row (P06-C). `cost > 0` is never used as proof of pricing:
 * the price catalogue already answers whether a model is priced, and it can
 * answer "free" (a proven $0) separately from "unpriced" (no price known).
 */
function classifyRowCost(row, { source, model } = {}) {
  const rowSource = source || row?.source || "unknown";
  const rowModel = model || row?.model || "unknown";
  const pricing = getModelPricingInfo(rowModel, { source: rowSource });
  const pricingStatus = pricing?.status === "priced" || pricing?.status === "free"
    ? pricing.status
    : "unpriced";
  const providerReported = hasAuthoritativeRowCost(rowSource, rowModel)
    && Number(row?.total_cost_usd) > 0;
  const amount = Number(foldTraeRowCost(row, computeRowCost(row))) || 0;
  if (providerReported) return { kind: "provider", pricingStatus, amount };
  if (pricingStatus === "free") return { kind: "free", pricingStatus, amount };
  if (pricingStatus === "priced") {
    // A priced model can still bill zero in a window (only zero-rate
    // components). That is "priced, zero amount" — not "free".
    return { kind: amount > 0 ? "estimated" : "priced_zero", pricingStatus, amount };
  }
  return { kind: "unpriced", pricingStatus, amount };
}

function computeUsagePrecisionReport(
  rows,
  { from, to, timeZoneContext, allTime = false } = {},
) {
  const totals = emptyPrecisionBuckets();
  const byDay = new Map();
  const bySource = new Map();
  const byModel = new Map();
  // Per-component accumulators (P06-D). Only components with real tokens are
  // reported; a component nobody measured stays out instead of reading as 0.
  const componentState = new Map(
    TOKEN_PRECISION_COMPONENTS.map((component) => [
      component,
      { buckets: emptyPrecisionBuckets(), tokens: 0, taggedRows: 0, incompleteRows: 0 },
    ]),
  );
  const costState = {
    providerCost: 0,
    estimatedCost: 0,
    costPartial: false,
    freeTokens: 0,
    pricedTokens: 0,
    unpricedTokens: 0,
    unknownPriceRows: 0,
  };
  let incompleteRows = 0;
  let observedFrom = null;
  let observedTo = null;
  const measureDay = (day) => {
    if (!day) return;
    if (!observedFrom || day < observedFrom) observedFrom = day;
    if (!observedTo || day > observedTo) observedTo = day;
  };

  const bucketFor = (map, key, seed) => {
    if (!map.has(key)) {
      map.set(key, {
        ...seed,
        precision: emptyPrecisionBuckets(),
        incomplete_rows: 0,
        cost: {
          providerCost: 0,
          estimatedCost: 0,
          costPartial: false,
          freeTokens: 0,
          pricedTokens: 0,
          unpricedTokens: 0,
        },
      });
    }
    return map.get(key);
  };

  const account = (row, tokens) => {
    const precision = resolveRowUsagePrecision(row);
    const incomplete = row?.usage_is_incomplete === true;
    const day = rowDayKey(row, timeZoneContext);
    const source = row.source || "unknown";
    const model = row.model || "unknown";

    addPrecisionTokens(totals, precision, tokens);
    const dayEntry = day ? bucketFor(byDay, day, { day }) : null;
    const sourceEntry = bucketFor(bySource, source, { source, source_scope: getSourceScope(source) });
    const modelEntry = bucketFor(byModel, `${source}\0${model}`, { source, model });
    for (const entry of [dayEntry, sourceEntry, modelEntry]) {
      if (!entry) continue;
      addPrecisionTokens(entry.precision, precision, tokens);
      if (incomplete) entry.incomplete_rows += 1;
    }
    if (incomplete) incompleteRows += 1;

    // Component loop (P06-D): a component's precision comes from its own tag
    // when present, otherwise from the row-level token provenance. Cost is not
    // part of this loop — a token tag never speaks for money.
    const rowComponents = row?.usage_precision_by_component;
    for (const component of TOKEN_PRECISION_COMPONENTS) {
      const amount = Number(row?.[PRECISION_COMPONENT_TOKEN_FIELDS[component]]) || 0;
      if (amount === 0) continue;
      const state = componentState.get(component);
      state.tokens += amount;
      if (incomplete) state.incompleteRows += 1;
      const tag = rowComponents && typeof rowComponents === "object"
        ? rowComponents[component]
        : null;
      const componentPrecision = hasPrecisionValue(tag)
        ? normalizeUsagePrecision(tag)
        : precision;
      if (hasPrecisionValue(tag)) state.taggedRows += 1;
      addPrecisionTokens(state.buckets, componentPrecision, amount);
    }

    if (tokens > 0) {
      const cost = classifyRowCost(row, { source, model });
      const entry = modelEntry;
      if (cost.kind === "provider") {
        costState.providerCost += cost.amount;
        entry.cost.providerCost += cost.amount;
      } else if (cost.kind === "estimated") {
        costState.estimatedCost += cost.amount;
        entry.cost.estimatedCost += cost.amount;
      }
      if (cost.kind === "free") {
        costState.freeTokens += tokens;
        entry.cost.freeTokens += tokens;
      } else if (cost.kind === "unpriced") {
        costState.unpricedTokens += tokens;
        entry.cost.unpricedTokens += tokens;
        costState.unknownPriceRows += 1;
      } else {
        costState.pricedTokens += tokens;
        entry.cost.pricedTokens += tokens;
      }
      if (row.cost_is_partial) {
        costState.costPartial = true;
        entry.cost.costPartial = true;
      }
      entry.cost.pricingStatus = cost.pricingStatus;
    }

    return { day, incomplete, precision, tokens };
  };

  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row) continue;
    if (!row.hour_start) {
      // Undated history has no day to bucket into. The summary only counts it
      // in an explicit all-time request, so mirror that exactly — otherwise the
      // two endpoints would disagree on the total and the UI could not tell a
      // mismatched split from a real one.
      if (allTime && row.date_unknown === true) {
        account(row, Number(row.total_tokens) || 0);
      }
      continue;
    }
    const day = rowDayKey(row, timeZoneContext);
    if (!day) continue;
    measureDay(day);
    if (from && day < from) continue;
    if (to && day > to) continue;
    account(row, Number(row.total_tokens) || 0);
  }

  const range = { requestedFrom: from, requestedTo: to, observedFrom, observedTo };
  const describe = (entry, { withRange = false, cost = null } = {}) => {
    const view = describeAggregatePrecision(entry.precision, {
      incompleteRows: entry.incomplete_rows,
      ...(withRange ? { range } : {}),
    });
    if (cost) {
      const costView = deriveCostView({
        providerReportedCost: cost.providerCost,
        estimatedCost: cost.estimatedCost,
        costIsPartial: cost.costPartial,
        freeTokens: cost.freeTokens,
        pricedTokens: cost.pricedTokens,
        unpricedTokens: cost.unpricedTokens,
      });
      view.cost_precision = costView.cost_precision;
      view.pricing_status = costView.pricing_status;
      view.cost_source = costView.cost_source;
      view.cost_is_partial = costView.cost_is_partial;
      view.priced_tokens = costView.priced_tokens;
      view.unpriced_tokens = costView.unpriced_tokens;
      view.free_tokens = costView.free_tokens;
    }
    return view;
  };

  const totalView = describe(
    { precision: totals, incomplete_rows: incompleteRows },
    {
      withRange: true,
      cost: {
        providerCost: costState.providerCost,
        estimatedCost: costState.estimatedCost,
        costPartial: costState.costPartial,
        freeTokens: costState.freeTokens,
        pricedTokens: costState.pricedTokens,
        unpricedTokens: costState.unpricedTokens,
      },
    },
  );
  totalView.scope = "local";
  totalView.unknown_price_rows = costState.unknownPriceRows;

  const components = {};
  for (const component of TOKEN_PRECISION_COMPONENTS) {
    const state = componentState.get(component);
    components[component] = {
      tokens: state.tokens,
      tagged_rows: state.taggedRows,
      ...describeAggregatePrecision(state.buckets, { incompleteRows: state.incompleteRows }),
    };
  }

  return {
    totals: totalView,
    components,
    by_day: Array.from(byDay.values())
      .map((entry) => ({ day: entry.day, ...describe(entry) }))
      .sort((a, b) => compareCodeUnits(a.day, b.day)),
    by_source: Array.from(bySource.values())
      .map((entry) => ({
        source: entry.source,
        source_scope: entry.source_scope,
        ...describe(entry),
      }))
      .sort((a, b) => b.measured_tokens - a.measured_tokens),
    by_model: Array.from(byModel.values())
      .map((entry) => ({
        source: entry.source,
        model: entry.model,
        ...describe(entry, { cost: entry.cost }),
      }))
      .sort((a, b) => b.measured_tokens - a.measured_tokens),
  };
}

// ---------------------------------------------------------------------------
// Sync helper
// ---------------------------------------------------------------------------



function resolveAllowedInsforgeBaseUrl(value, runtime = resolveRuntimeConfig()) {
  const requested = normalizeRemoteHttpBaseUrl(value);
  if (!requested) return null;

  return requested === normalizeRemoteHttpBaseUrl(runtime.baseUrl) ? requested : null;
}





function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf8");
        if (!raw.trim()) return resolve({});
        resolve(JSON.parse(raw));
      } catch (e) {
        reject(e);
      }
    });
    req.on("error", reject);
  });
}

function readBodyLimited(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let failed = false;
    req.on("data", (chunk) => {
      if (failed) return;
      total += chunk.length;
      if (total > maxBytes) {
        failed = true;
        reject(new Error(`Request body exceeds ${Math.ceil(maxBytes / 1024 / 1024)} MB`));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => { if (!failed) resolve(Buffer.concat(chunks)); });
    req.on("error", (error) => { if (!failed) reject(error); });
  });
}

function runSyncCommand(extraEnv = {}, opts = {}) {
  return new Promise((resolve, reject) => {
    const args = opts.trackerDataDir
      ? ["-e", `require(${JSON.stringify(path.resolve(__dirname, "../commands/sync.js"))}).cmdSync(process.argv.slice(1), ${JSON.stringify({ trackerDataDir: opts.trackerDataDir, home: path.dirname(opts.trackerDataDir), ...(opts.syncContext || {}) })}).catch(e => { console.error(e.message); process.exitCode = 1; })`, "--"]
      : [TRACKER_BIN, "sync"];
    if (opts.auto === true) args.push("--auto");
    if (opts.background === true) args.push("--background");
    if (opts.publishAccount === true) args.push("--publish-account");
    if (opts.allLocalSources === true) args.push("--all-local-sources");
    if (opts.drain === true) args.push("--drain");
    if (opts.waitForLock === true) args.push("--wait-for-lock");
    if (opts.signal?.aborted) { reject(Object.assign(new Error("Account session changed"), { code: "auth_session_changed", status: 409 })); return; }
    const child = spawn(process.execPath, args, {
      env: {
        ...process.env, ...extraEnv,
        ...(extraEnv.TOKENTRACKER_DEVICE_TOKEN ? {
          TOKENTRACKER_INSFORGE_BASE_URL: extraEnv.TOKENTRACKER_INSFORGE_BASE_URL,
          TOKENTRACKER_INSFORGE_ANON_KEY: extraEnv.TOKENTRACKER_INSFORGE_ANON_KEY || "",
        } : {}),
        TOKENTRACKER_LOCAL_SYNC_DEVICE_TOKEN: extraEnv.TOKENTRACKER_DEVICE_TOKEN || "",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const cancel = () => child.kill("SIGTERM");
    opts.signal?.addEventListener("abort", cancel, { once: true });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (fn, v) => {
      if (settled) return;
      settled = true;
      clearTimeout(tid);
      opts.signal?.removeEventListener("abort", cancel);
      fn(v);
    };
    let timedOut = false;
    const tid = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
    }, SYNC_TIMEOUT_MS);
    child.stdout?.on("data", (c) => {
      stdout += c;
    });
    child.stderr?.on("data", (c) => {
      stderr += c;
    });
    child.on("error", (e) => {
      finish(reject, Object.assign(e, { stdout: trimOutput(stdout), stderr: trimOutput(stderr) }));
    });
    child.on("close", (code) => {
      if (timedOut) { finish(reject, Object.assign(new Error("Sync timed out"), { code: "SYNC_TIMEOUT", status: 503, stdout: trimOutput(stdout), stderr: trimOutput(stderr) })); return; }
      if (opts.signal?.aborted) { finish(reject, Object.assign(new Error("Account session changed"), { code: "auth_session_changed", status: 409 })); return; }
      const exitCode = code ?? 1;
      const r = { code: exitCode, stdout: trimOutput(stdout), stderr: trimOutput(stderr) };
      if (code === 0) {
        finish(resolve, r);
        return;
      }
      const error = Object.assign(
        new Error(r.stderr || r.stdout || `exit ${exitCode}`),
        r,
        {
          exitCode,
          // Keep `error.code` as a string code so callers never inspect numeric
          // process exit codes as API error codes.
          code: /\bSYNC_BUSY\b/.test(`${r.stderr}\n${r.stdout}`) ? "SYNC_BUSY" : "SYNC_FAILED",
        },
      );
      finish(reject, error);
    });
  });
}

// ---------------------------------------------------------------------------
// JSON response helper
// ---------------------------------------------------------------------------


// ---------------------------------------------------------------------------
// IP check API proxy: dashboard/src/pages/IpCheckPage.jsx is a native React
// page that calls ip.net.coffee's data endpoints (/api/iprisk, /api/geoip,
// /api/dns/result, /favicons, /claude/status.json). Browser-side fetch can't
// hit them cross-origin from the dashboard, so we reverse-proxy /proxy/ipcheck/*
// to https://ip.net.coffee/* and strip embedding-hostile headers.
// (Previously this proxy also served the upstream HTML page for an iframe;
// the iframe and its HTML-rewrite path have been removed.)
// ---------------------------------------------------------------------------

const IP_CHECK_PROXY_PREFIX = "/proxy/ipcheck";
const IP_CHECK_TARGET = "https://ip.net.coffee";

// HTTP hop-by-hop headers (RFC 7230 §6.1) plus headers undici/fetch manages
// internally. Forwarding any of these to `fetch(...)` either silently breaks
// the request (host being wrong) or, on stricter undici versions like the
// 6.24.1 shipped with Node 22.22.2, throws UND_ERR_INVALID_ARG and turns
// every proxied POST into a 502. Keep this set authoritative for every
// reverse-proxy site in this module.

// Strip forbidden + hop-by-hop headers when forwarding an inbound request to
// fetch(). Honours the Connection header's named-headers list (RFC 7230 §6.1)
// so values like `Connection: keep-alive, x-custom` also drop x-custom.

// ---------------------------------------------------------------------------
// Main handler factory
// ---------------------------------------------------------------------------

function createLocalApiHandler({
  queuePath,
  serverVersion = null,
  trackerDataDir: isolatedTrackerDataDir = null,
  syncContext = null,
  officialAccountService = null,
  dailyCheckin = null,
  welfare = null,
  funding = null,
  achievementsCacheTtlMs = 15000,
  achievementsRebuildGraceMs = 4000,
  achievementsRebuildMinIntervalMs = 60_000,
}) {
  const defaultQueuePath = resolveQueuePath();
  const qp = queuePath || defaultQueuePath;
  // The queue location is fixed by local startup, not by HTTP parameters.
  const achievementsDiskPath = derivedCachePath(path.dirname(qp), "achievements-cache.json");
  // Isolated tests and custom queue paths must not pick up the real JoyCode
  // workspace / Qoder CN estimate sidecars (that turned a 120-token fixture
  // into 681,980 tokens, and later 36M Qoder CN tokens once the host cache warmed).
  const includeJoycodeRows = !isolatedTrackerDataDir && qp === defaultQueuePath;
  // Welfare claims run on Nectarlet's own adapters; an isolated data dir has no
  // accounts, so the surface stays disabled instead of reaching for anything on
  // the host.
  const handleDailyCheckin = dailyCheckin
    || createCheckinHandler({ disabled: Boolean(isolatedTrackerDataDir || qp !== defaultQueuePath) });
  // Unified welfare service: the isolated data dir hosts its own account book
  // and event ledger, so tests and isolated profiles never touch host state.
  const welfareTrackerDir = isolatedTrackerDataDir || path.dirname(qp);
  const handleWelfare = welfare || createWelfareHandler({
    trackerDir: welfareTrackerDir,
    registry: checkinRegistry,
  });
  const handleFunding = funding || createFundingHandler({ trackerDir: welfareTrackerDir });
  const scopedRowsForUrl = (url) => scopedQueueRows(qp, url, { includeJoycode: includeJoycodeRows });

  // TT-OAI-V4 W02: the official-only supplement is the ONLY derived amount the
  // home total may add. It is derived from the same local rows the fusion
  // preview reads, counted only for local (never account-aggregate) views, and
  // only when the request's source scope still contains Codex — otherwise the
  // supplement would be added to a total that deliberately excludes Codex.
  function readOfficialSupplementViewForScope(scope) {
    if (!officialAccountService || typeof officialAccountService.getSupplementView !== "function") return null;
    const codexInScope = filterRowsByUsageScope([{ source: "codex", total_tokens: 1 }], scope).length > 0;
    if (!codexInScope) return null;
    try {
      return officialAccountService.getSupplementView() || null;
    } catch {
      return null;
    }
  }

  function officialSupplementForRequest(url, scope, from, to, preloadedSupplement) {
    const supplement = preloadedSupplement !== undefined
      ? preloadedSupplement
      : readOfficialSupplementViewForScope(scope);
    if (!supplement) return null;
    if (supplement.status !== "computed") {
      return {
        available: false,
        included: false,
        status: supplement.status,
        reasons: Array.isArray(supplement.reasons) ? supplement.reasons : [],
      };
    }
    const rangeTokens = sumSupplementForRange(supplement, from || null, to || null);
    if (rangeTokens === null) return null;
    return {
      available: true,
      included: true,
      status: supplement.status,
      tokens: rangeTokens,
      official_total_tokens: supplement.official_total_tokens,
      local_overlap_tokens: supplement.local_overlap_tokens,
      workspace_scope_key: supplement.workspace_scope_key,
      window: supplement.official_window,
      precision: supplement.precision,
      dedupe_rule: supplement.dedupe_rule,
      formula: supplement.formula,
      days_with_official: supplement.days_with_official,
      days_local_exceeds_official: supplement.days_local_exceeds_official,
      other_workspaces: supplement.other_workspaces || [],
      reasons: Array.isArray(supplement.reasons) ? supplement.reasons : [],
    };
  }

  // TT-OAI-V4 W07 (P0 统一口径): every aggregate that reports a token total has
  // to consume the same per-day supplement, or the page contradicts itself
  // (hero includes it, the day tab does not). This returns that one derived
  // scope; callers must treat `null` as "no supplement, behave exactly as
  // before" rather than "zero supplement".
  function officialSupplementScopeFor(scope, preloadedSupplement) {
    const supplement = preloadedSupplement !== undefined
      ? preloadedSupplement
      : readOfficialSupplementViewForScope(scope);
    if (!supplement) return null;
    return buildSupplementScope(supplement);
  }

  // TT-OAI-V4 W11 (P0 口径纠偏): the supplement is normal Codex consumption, so
  // it carries a value, not just a token count. The plan prices it from this
  // machine's own local Codex cost evidence (same day -> same window -> all
  // history). Null when there is nothing supplementable or no price evidence at
  // all; callers must treat null as "cannot price yet", never as "zero".
  function officialSupplementCostPlan({ supplementScope, rows, timeZoneContext }) {
    if (!supplementScope || !(supplementScope.days instanceof Map) || supplementScope.days.size === 0) return null;
    const codexDaily = buildCodexDailyCostIndex(rows, {
      rowDayKey: (row) => rowDayKey(row, timeZoneContext),
      priceRow: (row) => foldTraeRowCost(row, computeRowCost(row)),
    });
    // W12: an explicit settlement model (per workspace, effective-dated) is
    // priced from that model's own component prices instead of the blended
    // local rate. Auto mode has no rules and keeps the existing behaviour.
    const scopeKey = supplementScope.workspace_scope_key || null;
    const rules = scopeKey ? settlementRules.listRules(scopeKey) : [];
    let settlement = null;
    if (rules.length) {
      settlement = {
        rules,
        priceFor: (model) => {
          const pricing = getModelPricing(model) || {};
          if (!pricing || !(Number(pricing.input) > 0 || Number(pricing.output) > 0)) return null;
          return {
            input: Number(pricing.input) || 0,
            output: Number(pricing.output) || 0,
            cache_read: Number(pricing.cache_read) || 0,
            cache_write: Number(pricing.cache_write) || 0,
            priority_multiplier: Number(pricing.priority_multiplier) || 1,
            source: 'pricing_engine',
          };
        },
        sampleIndex: buildLocalModelIndex(rows, {
          rowDayKey: (row) => rowDayKey(row, timeZoneContext),
          rowModel: (row) => row.model || row.model_id || null,
        }),
        // Observed service tier per day across this workspace's own Codex rows:
        // what the day actually cost vs what it would have cost at standard
        // rates for each row's own model. Used only when the named model has no
        // local sample on that day.
        workspaceTierIndex: (() => {
          const byDay = new Map();
          for (const row of Array.isArray(rows) ? rows : []) {
            if (!row || String(row.source || '').toLowerCase() !== 'codex') continue;
            const total = Number(row.total_tokens) || 0;
            if (!(total > 0)) continue;
            const day = rowDayKey(row, timeZoneContext);
            if (!day) continue;
            const model = row.model || row.model_id || null;
            const pricing = model ? getModelPricing(model) : null;
            if (!pricing) continue;
            const cost = Number(foldTraeRowCost(row, computeRowCost(row)));
            if (!(cost > 0)) continue;
            const input = Number(row.input_tokens) || 0;
            const cached = Number(row.cached_input_tokens) || 0;
            const output = Number(row.output_tokens) || 0;
            const cacheRate = input + cached > 0 ? cached / (input + cached) : 0;
            const outputShare = output / total;
            const unit = Number(pricing.input) / 1e6 * (1 - outputShare) * (1 - cacheRate)
              + Number(pricing.cache_read) / 1e6 * (1 - outputShare) * cacheRate
              + Number(pricing.output) / 1e6 * outputShare;
            if (!(unit > 0)) continue;
            const entry = byDay.get(day) || { observed: 0, standard: 0 };
            entry.observed += cost;
            entry.standard += unit * total;
            byDay.set(day, entry);
          }
          const out = new Map();
          for (const [day, entry] of byDay) {
            if (entry.standard > 0) out.set(day, { ratio: entry.observed / entry.standard });
          }
          return out;
        })(),
        // Last-resort ratios: this workspace's own Codex mix across all models.
        // Used only when the named model has no local sample, and always
        // labelled `workspace_blend` on the way out.
        workspaceRatios: (() => {
          let input = 0;
          let cached = 0;
          let output = 0;
          let tokens = 0;
          for (const row of Array.isArray(rows) ? rows : []) {
            if (!row || String(row.source || '').toLowerCase() !== 'codex') continue;
            const total = Number(row.total_tokens) || 0;
            if (!(total > 0)) continue;
            input += Number(row.input_tokens) || 0;
            cached += Number(row.cached_input_tokens) || 0;
            output += Number(row.output_tokens) || 0;
            tokens += total;
          }
          return tokens > 0 && input + cached > 0
            ? { cache_rate: cached / (input + cached), output_share: output / tokens }
            : null;
        })(),
      };
    }
    return estimateSupplementCost({
      days: supplementScope.days,
      codexDaily,
      window: { from: supplementScope.from, to: supplementScope.to },
      settlement,
    });
  }

  // Session views need the same Qoder credit estimates the usage cards use.
  // The session scanner itself only sees zero-usage transcripts; allocate the
  // queue's Qoder pool at render time so both views tell one story.
  async function loadSessionQueueRows() {
    try {
      const { allRows } = await scopedRowsForUrl(new URL("http://127.0.0.1/"));
      return allRows;
    } catch {
      return [];
    }
  }

  let _achievementsCache = null;
  let _achievementsDiskSignature = "";
  let _achievementsRecomputeTimer = null;
  const invalidateAchievementsCache = () => {
    _achievementsCache = null;
    _achievementsDiskSignature = "";
    if (_achievementsRecomputeTimer) {
      clearTimeout(_achievementsRecomputeTimer);
      _achievementsRecomputeTimer = null;
    }
    invalidateDerivedJson(achievementsDiskPath);
  };
  const achievementsColdReads = new Map();
  const ACHIEVEMENTS_CACHE_TTL_MS = achievementsCacheTtlMs;
  // 冷启动/满页进入成就页时，重算要重放整条队列（本机 224MB/1.5s 解析）+ 同步读
  // 54MB 会话侧车（~2.8s）。这段后台计算会把事件循环占住，而成就页紧接着要拉
  // 66 张徽章图（同源静态文件）——图片排在计算后面，用户看到的就是一片金色圆片。
  // 两层收敛：①载荷落盘，冷启动直接出数据；②后台重算延后到页面资源加载之后，
  // 且 60 秒内最多算一次（成就本来就是累计值，分钟级延迟可接受）。
  // Schema 4 (TT-OAI-V4 W07): the cumulative-token badge now counts the official
  // supplement, so a schema-3 file would keep serving a lower tier.
  // 冷启动后首屏要拉 HTML/JS/66 张徽章图；本机实测页面安静下来约 2-3 秒，
  // 留 4 秒让路，避免重算把刚发起的静态请求压在 CPU 后面。
  const ACHIEVEMENTS_REBUILD_GRACE_MS = achievementsRebuildGraceMs;
  const ACHIEVEMENTS_REBUILD_MIN_INTERVAL_MS = achievementsRebuildMinIntervalMs;
  // 这些状态必须挂在 handler 实例作用域（而非每次请求的 if 分支里）：否则每次请求
  // 都会把 _achievementsLastComputeAt 重置成 Date.now()，导致 15s 缓存过期后的延后
  // 重算永远撞上 `< 60s` 早退，且侧车冠军缓存与磁盘签名也无法跨请求复用。
  let _sessionHighlightsCache = { stamp: null, sessions: [] };
  let _achievementsRecomputeInFlight = false;
  let _achievementSkillScan = null;
  let _achievementSkillScanAt = 0;
  let _achievementsLastComputeAt = 0;
  let _achievementsRecomputeTzKey = null;
  // usage_gaps（三态用量门禁）的输入是本机 session sidecar，实测 54.5MB：同步读 +
  // JSON.parse 3.2s、聚合 0.4s。这段原本每次请求都重算，而它挂在
  // /functions/tokentracker-usage-limits 的请求路径上——单线程服务被整段同步占住，
  // 同一时刻的其它端点（用量日结、模型明细、用户状态）全都跟着卡住，用量页于是
  // 一直停在「加载中」。这里按 sidecar 版本（mtime+size）+ TTL 缓存这份小结果：
  // 只有 sidecar 真的变了才重读，门禁口径不变（它本来就是分钟级信号）。
  let _usageGapsCache = { key: null, atMs: 0, value: null };
  const _usageGapsInFlight = new Map();
  const USAGE_GAPS_CACHE_TTL_MS = 5 * 60 * 1000;
  let _lastSidecarWarmupSpawnAt = 0;
  const SIDECAR_WARMUP_COOLDOWN_MS = 15 * 60 * 1000;
  function spawnSessionsWarmupChild() {
    if (sessionsWarmupInFlight()) return;
    const nowMs = Date.now();
    if (nowMs - _lastSidecarWarmupSpawnAt < SIDECAR_WARMUP_COOLDOWN_MS) return;
    _lastSidecarWarmupSpawnAt = nowMs;
    let cleared = false;
    const clearWarmupFlag = () => {
      if (cleared) return;
      cleared = true;
      if (process.env.TOKENTRACKER_SESSIONS_WARMING === "1") {
        delete process.env.TOKENTRACKER_SESSIONS_WARMING;
      }
    };
    try {
      process.env.TOKENTRACKER_SESSIONS_WARMING = "1";
      const child = spawn(
        process.execPath,
        [path.join(__dirname, "..", "..", "bin", "tracker.js"), "sessions", "--warm"],
        {
          stdio: "ignore",
          windowsHide: true,
          env: { ...process.env, TOKENTRACKER_SESSIONS_WARMING: "0" },
        },
      );
      child.once("error", clearWarmupFlag);
      child.once("exit", clearWarmupFlag);
      const guard = setTimeout(clearWarmupFlag, 10 * 60_000);
      guard.unref?.();
      child.unref();
    } catch {
      clearWarmupFlag();
    }
  }
  // 返回值里的 sidecarMtimeMs 供调用方判断「索引是否滞后」，0 表示没有 sidecar。
  async function readUsageGapsCached({ sidecarPath, timeZone, offsetMinutes, readSidecar, computeGaps, loadQueueRows }) {
    let stamp = "missing";
    let sidecarMtimeMs = 0;
    try {
      const stat = fs.statSync(sidecarPath);
      stamp = `${Math.round(stat.mtimeMs)}:${stat.size}`;
      sidecarMtimeMs = stat.mtimeMs;
    } catch {
      /* 无 sidecar：仍然走一次空读，结果按 "missing" 缓存，避免每次请求都重试 */
    }
    const key = `${stamp}|${timeZone}|${offsetMinutes}`;
    const nowMs = Date.now();
    if (_usageGapsCache.key === key && nowMs - _usageGapsCache.atMs < USAGE_GAPS_CACHE_TTL_MS) {
      return { gaps: _usageGapsCache.value, sidecarMtimeMs };
    }
    const pending = _usageGapsInFlight.get(key);
    if (pending) return pending;
    const run = (async () => {
      const [sessions, queueRows] = await Promise.all([
        Promise.resolve(readSidecar(sidecarPath)),
        loadQueueRows(),
      ]);
      const gaps = computeGaps({
        sessions,
        queueRows,
        timeZone,
        offsetMinutes,
      });
      _usageGapsCache = { key, atMs: Date.now(), value: gaps };
      return { gaps, sidecarMtimeMs };
    })();
    _usageGapsInFlight.set(key, run);
    try {
      return await run;
    } finally {
      if (_usageGapsInFlight.get(key) === run) _usageGapsInFlight.delete(key);
    }
  }
  // ── account badge sync (成就跨设备并集, 站主 2026-11-13) ──────────────────
  // Achievements stay computed from THIS device's queue (sessions, projects,
  // JoyCode / raccoon ledgers only exist locally). The instance holds the
  // union across devices: each poll uploads the local unlock set (only when
  // it changed) and refreshes the merged set. Serve-time merge reads the
  // cache only, so a slow or failing instance never delays a response.
  let _badgeRemoteCache = null;
  let _badgeSyncInFlight = null;
  let _badgeUploadSignature = null;
  let _badgeSyncNextAttemptAt = 0;
  const BADGE_REMOTE_TTL_MS = 5 * 60 * 1000;
  const BADGE_SYNC_BACKOFF_MS = 10 * 60 * 1000;
  const BADGE_TIER_KEYS = ["bronze", "silver", "gold", "diamond"];

  let _sessionsCache = null;
  let _sessionsStaleCache = null;
  const SESSIONS_CACHE_TTL_MS = 30000;
  // 会话浏览的磁盘二级缓存：buildSessionAnalytics 冷侧最坏 ~60s（1413 会话实测），
  // 热侧 ~3.3s，但 L1 只活 30s——每次进页面都可能白等。L2 落盘后任何缓存未命中
  // 都先秒回上一次的完整集合（标 stale），后台重建完成后 L1/L2 一起翻新。
  let _sessionsRebuildPromise = null;
  const sessionsDiskCachePath = () => path.join(trackerDataDir, "sessions-browser-cache.json");
  let sessionsDiskCache;
  const getSessionsDiskCache = () => sessionsDiskCache ||= require("./sessions-disk-cache").createSessionsDiskCache(sessionsDiskCachePath());
  const persistSessionsDiskCache = (sessions) => {
    void getSessionsDiskCache().save(sessions).catch(() => {
      console.warn("[local-api] sessions disk cache write failed");
    });
  };
  const normalizedServerVersion = typeof serverVersion === "string" ? serverVersion.trim() : "";
  // Opt-in HTTP quota source for external clients (T3 Code). Null unless an
  // operator provisioned TOKENTRACKER_T3_QUOTA_TOKEN; see docs/t3-quota-source.md.
  const t3QuotaSource = t3QuotaSourceConfig(process.env);

  // Server-side cookie relay: captures auth cookies from InsForge cloud responses
  // so that both browser and WKWebView share the same login session via the proxy.
  // Persisted to disk so cookies survive server restarts.
  const csrfRelayCookieName = "insforge_csrf_token";
  let relayCookies = new Map();
  const localAuthToken = crypto.randomBytes(24).toString("hex");
  const trackerDataDir = isolatedTrackerDataDir || path.dirname(qp);
  const cookiePath = path.join(trackerDataDir, "relay-cookies.json");
  const localSyncDeviceTokenStore = createCloudDeviceTokenStore(path.join(trackerDataDir, "cloud-device-token.json"));
  const localSyncDeviceTokenCache = new Map();
  const localSyncDeviceTokenInflight = new Map();
  let localSyncDeviceTokenUserId = "";
  let localCloudSession = null;
  let localCloudGeneration = 0;
  const activeCloudSyncs = new Set();
  const localSyncDeviceMetadata = new Map();
  function invalidateLocalCloudSession() {
    localCloudGeneration += 1;
    localCloudSession = null;
    for (const controller of activeCloudSyncs) controller.abort();
  }
  function clearLocalSyncDeviceTokenCache() {
    invalidateLocalCloudSession();
    localSyncDeviceMetadata.clear();
    localSyncDeviceTokenCache.clear();
    localSyncDeviceTokenInflight.clear();
    localSyncDeviceTokenStore.clear();
    localSyncDeviceTokenUserId = "";
  }
  function invalidateLocalSyncDeviceToken(token) {
    if (!token) return;
    for (const [key, value] of localSyncDeviceTokenCache) {
      if (value === token) localSyncDeviceTokenCache.delete(key);
    }
    localSyncDeviceTokenStore.invalidate(token);
  }
  function currentCloudUploadFailure(syncStartedAt, { backoff = false, deviceToken, attemptId } = {}) {
    try {
      const state = JSON.parse(fs.readFileSync(path.join(path.dirname(qp), "upload.throttle.json"), "utf8"));
      const rawStatus = Number(state.lastErrorStatus);
      const errorStatus = Number.isFinite(rawStatus) && rawStatus >= 0 ? rawStatus : 0;
      const hasCurrentAttemptFailure = Boolean(
        attemptId &&
        state.lastErrorAttemptId === attemptId &&
        Date.parse(state.lastErrorAt || "") >= syncStartedAt &&
        (errorStatus > 0 || state.lastError != null || state.lastErrorCode != null),
      );
      if (hasCurrentAttemptFailure) {
        if (state.lastErrorCode === "CLOUD_DEVICE_TOKEN_REJECTED") invalidateLocalSyncDeviceToken(deviceToken);
        return {
          code: state.lastErrorCode || (errorStatus === 0 ? "CLOUD_UPLOAD_NETWORK_ERROR" : "CLOUD_UPLOAD_FAILED"),
          status: errorStatus > 0 ? errorStatus : 502,
          retryAfterMs: Math.max(0, Math.max(Number(state.backoffUntilMs || 0), Number(state.nextAllowedAtMs || 0)) - Date.now()),
          nextAllowedAt: state.nextAllowedAtMs ? new Date(state.nextAllowedAtMs).toISOString() : null,
        };
      }
      if (backoff && Math.max(Number(state.backoffUntilMs || 0), Number(state.nextAllowedAtMs || 0)) > syncStartedAt) {
        return { code: "SYNC_UPLOAD_BACKOFF", status: 429, retryAfterMs: Math.max(0, Math.max(Number(state.backoffUntilMs || 0), Number(state.nextAllowedAtMs || 0)) - Date.now()), nextAllowedAt: state.nextAllowedAtMs ? new Date(state.nextAllowedAtMs).toISOString() : null };
      }
    } catch { /* no upload failure was recorded */ }
    return null;
  }
  // A dashboard refresh fans out to several account-view endpoints. Keep the
  // circuit-breaker state per session instead of one global slot (a successful
  // request for one account must not clear another account's failure), and
  // suppress the duplicate fan-out while the first cloud probe is pending.
  const accountViewFailures = new Map();
  const accountViewInFlight = new Map();
  let accountUploadState = readAccountUploadState();
  let supabaseRefreshChain = Promise.resolve();
  let latestSupabaseSession = null;
  function withSupabaseRefreshLock(task) {
    const run = supabaseRefreshChain.then(() => task(), () => task());
    supabaseRefreshChain = run.catch(() => {});
    return run;
  }
  function clearSupabaseSessionState() {
    latestSupabaseSession = null;
  }
  function recordSupabaseSessionPayload(parsed, runtime, { isNewSignIn = false } = {}) {
    if (!parsed || typeof parsed !== "object") return;
    const rt = typeof parsed.refresh_token === "string" ? parsed.refresh_token.trim() : "";
    if (!rt) return;
    if (isNewSignIn) {
      clearLocalSyncDeviceTokenCache();
      invalidateCloudAccountPayloadCache({ sessionChanged: true });
      clearSupabaseSessionState();
    }
    setRelayRefreshToken(rt);
    const tok = typeof parsed.access_token === "string" ? parsed.access_token.trim() : "";
    if (tok && runtime?.baseUrl) {
      issuedAccessTokenInstances.set(
        crypto.createHash("sha256").update(tok).digest("hex"),
        fingerprintFor(runtime),
      );
      seedAccessTokenCache({ baseUrl: runtime.baseUrl, refreshToken: rt, accessToken: tok });
      const decodedExp = decodeJwtExpMs(tok);
      const expiresIn = Number(parsed.expires_in);
      const expiresAtMs = decodedExp || (Number.isFinite(expiresIn) && expiresIn > 0 ? Date.now() + expiresIn * 1000 : Date.now() + 300_000);
      latestSupabaseSession = {
        fingerprint: fingerprintFor(runtime),
        refreshToken: rt,
        accessToken: tok,
        expiresAtMs,
        payload: parsed,
      };
    }
  }
  async function mintAccessTokenCoordinated(options = {}) {
    const runtime = getRuntime();
    if (runtime?.cloudProvider !== "supabase") {
      return mintAccessToken(options);
    }
    const generation = getCloudAccountSessionGeneration();
    let stoppedWaiting = false;
    const refresh = withSupabaseRefreshLock(() => {
      const activeRuntime = getRuntime();
      if (stoppedWaiting || generation !== getCloudAccountSessionGeneration()) return null;
      const currentRt = getRefreshTokenForCloud() || options.refreshToken;
      if (!currentRt) return mintAccessToken(options);
      if (
        latestSupabaseSession &&
        latestSupabaseSession.fingerprint === fingerprintFor(activeRuntime) &&
        latestSupabaseSession.refreshToken === currentRt &&
        latestSupabaseSession.accessToken &&
        latestSupabaseSession.expiresAtMs - 60_000 > Date.now()
      ) {
        seedAccessTokenCache({
          baseUrl: options.baseUrl || activeRuntime.baseUrl,
          refreshToken: currentRt,
          accessToken: latestSupabaseSession.accessToken,
        });
      }
      return mintAccessToken({
        ...options,
        refreshToken: currentRt,
        // The lock owns refresh-token rotation even if this request stops waiting.
        timeoutMs: activeRuntime.httpTimeoutMs,
        onAuthPayload: async (data) => {
          const currentRuntime = getRuntime();
          if (generation !== getCloudAccountSessionGeneration()) return;
          recordSupabaseSessionPayload(data, currentRuntime, { isNewSignIn: false });
          if (typeof options.onAuthPayload === "function") await options.onAuthPayload(data);
        },
      });
    });
    try {
      return await waitForAccountAuth(refresh, options.timeoutMs);
    } catch (error) {
      if (options.throwOnFailure) throw error;
      return null;
    } finally {
      stoppedWaiting = true;
    }
  }
  const runtimeConfigPath = path.join(path.dirname(qp), "config.json");
  const instancePath = path.join(trackerDataDir, "runtime-instance.json");
  const issuedAccessTokenInstances = new Map();
  let instanceFingerprint = "";
  try { instanceFingerprint = JSON.parse(fs.readFileSync(instancePath, "utf8")).fingerprint || ""; } catch { /* first start */ }

  function fingerprintFor(runtime) {
    return crypto.createHash("sha256").update(`${runtime.baseUrl}\0${runtime.anonKey || ""}`).digest("hex");
  }

  function getRuntime() {
    let config = {};
    let invalid = false;
    try { config = JSON.parse(fs.readFileSync(runtimeConfigPath, "utf8")); }
    catch (error) { invalid = error.code !== "ENOENT"; }
    if (!config || typeof config !== "object" || Array.isArray(config)) { config = {}; invalid = true; }
    const runtime = resolveRuntimeConfig({ config: config || {}, env: process.env });
    if (invalid) runtime.configurationError = "invalid_local_config";
    if (runtime.configurationError || (!fs.existsSync(runtimeConfigPath) && !fs.existsSync(qp))) return runtime;
    const fingerprint = fingerprintFor(runtime);
    if (fingerprint !== instanceFingerprint) {
      // Local-first: clear relayed state only when a previously known instance
      // (persisted in runtime-instance.json or seen earlier in this process)
      // no longer matches. There is no bundled default instance anymore, so a
      // true first start must adopt the fingerprint WITHOUT wiping cookies —
      // the old `baseUrl !== DEFAULT_BASE_URL` arm would sign out every
      // explicitly configured instance on each fresh start.
      if (instanceFingerprint) {
        clearRelayCookies("backend instance changed");
        _nativeAuthPending = false; _nativeAuthExpiry = 0;
        resetInstanceState(path.dirname(qp));
        if (trackerDataDir !== path.dirname(qp)) resetInstanceState(trackerDataDir);
        accountViewFailures.clear(); accountViewInFlight.clear();
        if (["deviceToken", "deviceId", "user_id"].some(key => config?.[key]) &&
            normalizeInstanceBaseUrl(config.deviceTokenBaseUrl) !== runtime.baseUrl) {
          config = clearDeviceIdentity(config);
          writeJsonAtomicSync(runtimeConfigPath, config);
          runtime.deviceToken = null;
        }
      }
      fs.mkdirSync(trackerDataDir, { recursive: true });
      fs.writeFileSync(instancePath, JSON.stringify({ fingerprint }), { mode: 0o600 });
      instanceFingerprint = fingerprint;
    }
    return runtime;
  }

  function readAccountUploadState() {
    try {
      const state = JSON.parse(fs.readFileSync(path.join(path.dirname(qp), "queue.state.json"), "utf8"));
      return JSON.stringify([Number(state.offset) || 0, state.updatedAt || ""]);
    } catch {
      return "";
    }
  }

  // queue.state.json as the pending overlay must see it: the byte offset the
  // cloud holds this device's rows up to, the watermark proving that offset IS
  // the cloud's own contents, and the in-flight marker a drain raises around
  // each upload request. `cloudBaselineOffset` is written by drainQueueToCloud
  // alone and always carries the offset that drain committed, so
  // `offset === baseline` is the statement "the cloud holds exactly [0, offset)".
  // Any other cursor writer (replay, repair, owner reset) leaves the watermark
  // behind - which is exactly the case where an overlay would count our rows
  // twice - and a missing watermark (legacy state) reads as "no overlay".
  function readAccountOverlayState() {
    let state = {};
    try {
      state = JSON.parse(fs.readFileSync(path.join(path.dirname(qp), "queue.state.json"), "utf8")) || {};
    } catch {
      state = {};
    }
    const offset = Number(state.offset);
    const baseline = Number(state.cloudBaselineOffset);
    // The in-flight marker is its own file, not a queue.state.json field, so a
    // drain can raise it without rewriting the upload checkpoint mid-request.
    // Any read error counts as "in flight": the overlay then stands down, which
    // only ever loses credit, never correctness.
    let uploading = true;
    try {
      uploading = fs.existsSync(path.join(path.dirname(qp), UPLOAD_INFLIGHT_FILE));
    } catch {
      uploading = true;
    }
    return {
      offset: Number.isSafeInteger(offset) && offset >= 0 ? offset : 0,
      baseline: Number.isSafeInteger(baseline) && baseline >= 0 ? baseline : null,
      uploading,
    };
  }
  const overlayStateKey = (state) => `${state.offset}:${state.baseline ?? "none"}:${state.uploading ? 1 : 0}`;

  function invalidateAfterAccountUpload() {
    const state = readAccountUploadState();
    if (state !== accountUploadState) {
      accountUploadState = state;
      invalidateCloudAccountPayloadCache();
    }
  }

  function accountViewFailureUntil(failureKey) {
    const entry = accountViewFailures.get(failureKey);
    if (!entry) return 0;
    if (entry.until > Date.now()) return entry.until;
    return 0;
  }

  function rememberAccountViewFailure(failureKey) {
    const now = Date.now();
    const previous = accountViewFailures.get(failureKey);
    const consecutive = previous && now - previous.lastAt <= ACCOUNT_VIEW_FAILURE_RETRY_WINDOW_MS
      ? previous.count + 1
      : 1;
    const until = now + (consecutive >= 2 ? ACCOUNT_VIEW_FAILURE_BACKOFF_MS : ACCOUNT_VIEW_FIRST_FAILURE_BACKOFF_MS);
    accountViewFailures.set(failureKey, { until, count: consecutive, lastAt: now });
    // Refresh-token rotation, endpoint fan-out, and account switching produce
    // many keys over a long-lived tray session. Bound the map without affecting
    // the active key; if the oldest entry is active, prune the next-oldest.
    while (accountViewFailures.size > 64) {
      let pruned = false;
      for (const key of accountViewFailures.keys()) {
        if (key === failureKey) continue;
        accountViewFailures.delete(key);
        pruned = true;
        break;
      }
      if (!pruned) break;
    }
  }

  // Load persisted cookies on startup
  try {
    if (!fs.existsSync(trackerDataDir)) fs.mkdirSync(trackerDataDir, { recursive: true });
    if (fs.existsSync(cookiePath)) {
      const content = fs.readFileSync(cookiePath, "utf8");
      const saved = JSON.parse(content);
      if (saved && typeof saved === "object") {
        let count = 0;
        for (const [k, v] of Object.entries(saved)) {
          relayCookies.set(k, v);
          count++;
        }
        if (count > 0) console.log(`[LocalAPI] Loaded ${count} relay cookies from ${cookiePath}`);
      }
    }
  } catch (e) {
    console.error("[LocalAPI] Failed to load relay cookies:", e.message);
  }

  function persistRelayCookies() {
    try {
      // Sticky semantics: never replace an existing on-disk session with an empty cookie map.
      if (relayCookies.size === 0) return;

      const json = JSON.stringify(Object.fromEntries(relayCookies));
      fs.writeFileSync(cookiePath, json, { encoding: "utf8", mode: 0o600 });
    } catch (e) {
      console.error("[LocalAPI] Failed to persist relay cookies:", e.message);
    }
  }

  function clearRelayCookies(reason) {
    clearLocalSyncDeviceTokenCache();
    invalidateCloudAccountPayloadCache({ sessionChanged: true });
    clearSupabaseSessionState();
    if (relayCookies.size === 0) return;
    relayCookies.clear();
    try {
      if (fs.existsSync(cookiePath)) fs.unlinkSync(cookiePath);
    } catch (e) {
      console.error("[LocalAPI] Failed to clear relay cookies:", e.message);
      return;
    }
    if (reason) console.warn(`[LocalAPI] Cleared relay cookies: ${reason}`);
  }

  function captureSetCookies(headerValue, { sessionChanged = true } = {}) {
    if (!headerValue) return;
    const parts = headerValue.split(/,(?=\s*\w+=)/);
    let changed = false;
    for (const raw of parts) {
      const eqIdx = raw.indexOf("=");
      if (eqIdx < 1) continue;
      const name = raw.substring(0, eqIdx).trim();
      if (!name) continue;

      // Basic sticky logic: if it's a deletion cookie (Max-Age=0 or past date),
      // we only remove it if we have it.
      const lower = raw.toLowerCase();
      const isDeletion = lower.includes("max-age=0") || lower.includes("expires=thu, 01 jan 1970");
      
      if (isDeletion) {
        if (relayCookies.has(name)) {
          if (name === "insforge_refresh_token") invalidateCloudAccountPayloadCache({ sessionChanged });
          relayCookies.delete(name);
          changed = true;
          console.log(`[LocalAPI] Cookie deleted: ${name}`);
        }
      } else {
        const oldVal = relayCookies.get(name);
        if (oldVal !== raw.trim()) {
          if (name === "insforge_refresh_token") invalidateCloudAccountPayloadCache({ sessionChanged });
          relayCookies.set(name, raw.trim());
          changed = true;
          console.log(`[LocalAPI] Cookie captured: ${name}`);
        }
      }
    }
    if (changed) persistRelayCookies();
  }

  function getRelayCookieValue(name, { decode = false } = {}) {
    const raw = relayCookies.get(name);
    if (!raw || typeof raw !== "string") return "";
    const pair = raw.split(";")[0] || "";
    const eqIdx = pair.indexOf("=");
    if (eqIdx < 1) return "";
    const value = pair.substring(eqIdx + 1).trim();
    if (!decode) return value;
    try {
      return decodeURIComponent(value);
    } catch {
      return value;
    }
  }

  function captureAuthTokensFromBody(bodyBuffer, contentType, { newLogin = false, sourceFingerprint } = {}) {
    if (!bodyBuffer || !String(contentType || "").toLowerCase().includes("application/json")) return;
    let parsed = null;
    try {
      parsed = JSON.parse(bodyBuffer.toString("utf8"));
    } catch {
      return;
    }
    if (sourceFingerprint && typeof parsed?.accessToken === "string" && parsed.accessToken.length <= 8192) {
      const hash = crypto.createHash("sha256").update(parsed.accessToken).digest("hex");
      if (!issuedAccessTokenInstances.has(hash)) issuedAccessTokenInstances.set(hash, sourceFingerprint);
      while (issuedAccessTokenInstances.size > 64) issuedAccessTokenInstances.delete(issuedAccessTokenInstances.keys().next().value);
    }
    let changed = false;
    const token = typeof parsed?.csrfToken === "string" ? parsed.csrfToken.trim() : "";
    if (token) {
      const cookie = `${csrfRelayCookieName}=${encodeURIComponent(token)}; Path=/; SameSite=Lax`;
      if (relayCookies.get(csrfRelayCookieName) !== cookie) {
        relayCookies.set(csrfRelayCookieName, cookie);
        changed = true;
      }
    }
    const refreshToken = typeof parsed?.refreshToken === "string" ? parsed.refreshToken.trim() : "";
    if (refreshToken) {
      if (newLogin) clearLocalSyncDeviceTokenCache();
      const cookie = `insforge_refresh_token=${encodeURIComponent(refreshToken)}; Path=/; HttpOnly; SameSite=Lax`;
      if (relayCookies.get("insforge_refresh_token") !== cookie) {
        invalidateCloudAccountPayloadCache({ sessionChanged: newLogin });
        relayCookies.set("insforge_refresh_token", cookie);
        changed = true;
      }
    }
    if (changed) persistRelayCookies();
  }

  // --- Account (cross-device) view for the native popover ---------------
  // The popover follows the dashboard: it shows aggregated cross-device data
  // only when the user is signed in (a relayed refresh token exists) AND cloud
  // sync is on. Cloud sync is a dashboard (WebView) preference persisted in
  // localStorage; the dashboard mirrors it here via POST
  // /functions/tokentracker-cloud-sync-pref so the auth-unaware popover can key
  // off the same flag. Defaults OFF, exactly like the dashboard toggle;
  // existing saved choices are preserved.
  const cloudSyncPrefPath = path.join(trackerDataDir, "cloud-sync-pref.json");
  let cloudSyncPrefCache;
  let cloudSyncPrefGeneration = 0;
  function getCloudSyncPref() {
    if (cloudSyncPrefCache === undefined) {
      cloudSyncPrefCache = require("./cloud-sync-prefs").readCloudSyncEnabled(trackerDataDir);
    }
    return cloudSyncPrefCache;
  }
  function setCloudSyncPref(enabled, changedAtMs = Date.now()) {
    // Multiple dashboard windows can deliver mirrors out of order. Keep the
    // newest saved choice; old files without an ordering marker remain valid.
    try {
      const saved = JSON.parse(fs.readFileSync(cloudSyncPrefPath, "utf8"));
      if (Number(saved?.changedAtMs || 0) > changedAtMs ||
          (changedAtMs > 0 && saved?.changedAtMs === changedAtMs && saved?.enabled === false && enabled)) return;
    } catch { /* first choice or an unreadable preference */ }
    if (getCloudSyncPref() !== Boolean(enabled)) {
      cloudSyncPrefGeneration += 1;
      clearLocalSyncDeviceTokenCache();
      invalidateCloudAccountPayloadCache();
    }
    cloudSyncPrefCache = Boolean(enabled);
    try {
      if (!fs.existsSync(trackerDataDir)) fs.mkdirSync(trackerDataDir, { recursive: true });
      fs.writeFileSync(
        cloudSyncPrefPath,
        JSON.stringify({ enabled: cloudSyncPrefCache, changedAtMs, updatedAt: new Date().toISOString() }),
        { encoding: "utf8", mode: 0o600 },
      );
    } catch (e) {
      console.error("[LocalAPI] Failed to persist cloud sync pref:", e.message);
    }
  }

  function getRefreshTokenForCloud() {
    return getRelayCookieValue("insforge_refresh_token", { decode: true });
  }
  function setRelayRefreshToken(token) {
    if (!token || typeof token !== "string") return;
    const cookie = `insforge_refresh_token=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax`;
    if (relayCookies.get("insforge_refresh_token") !== cookie) {
      relayCookies.set("insforge_refresh_token", cookie);
      persistRelayCookies();
    }
  }
  function setRelayCsrfToken(token) {
    if (!token || typeof token !== "string") return;
    const cookie = `${csrfRelayCookieName}=${encodeURIComponent(token)}; Path=/; SameSite=Lax`;
    if (relayCookies.get(csrfRelayCookieName) !== cookie) {
      relayCookies.set(csrfRelayCookieName, cookie);
      persistRelayCookies();
    }
  }

  function localSyncDeviceTokenCacheKey(userId, machineId, baseUrl) {
    return `${baseUrl}\0${userId}\0${machineId}`;
  }

  async function issueDeviceTokenForLocalSync(queuePathForMachineId, options = {}) {
    if (!getCloudSyncPref()) return null;
    const refreshToken = getRefreshTokenForCloud();
    if (!options.accessToken && !refreshToken) return null;
    const machineId = getOrCreateMachineId(queuePathForMachineId);
    if (!machineId) return null;
    const runtime = assertInsforgeRuntime(getRuntime());
    const baseUrl = normalizeRemoteHttpBaseUrl(options.baseUrl) ||
      normalizeRemoteHttpBaseUrl(runtime.baseUrl);
    const sessionAtStart = getCloudAccountSessionGeneration();
    const cloudPrefAtStart = cloudSyncPrefGeneration;
    const generationAtStart = localCloudGeneration;
    const minted = options.accessToken ? { accessToken: options.accessToken } : await mintAccessTokenCoordinated({
      baseUrl, anonKey: runtime.anonKey, refreshToken, fetchImpl: instanceFetchFor(baseUrl), timeoutMs: runtime.httpTimeoutMs, throwOnFailure: true,
    }).catch((error) => {
      if (error.code === "auth_session_expired" && sessionAtStart === getCloudAccountSessionGeneration()) {
        clearRelayCookies("cloud refresh token expired");
      }
      if (error.status === 401 && sessionAtStart === getCloudAccountSessionGeneration()) clearLocalSyncDeviceTokenCache();
      throw error;
    });
    if (!minted?.accessToken || sessionAtStart !== getCloudAccountSessionGeneration()) return null;
    const rotatedRefreshToken =
      typeof minted.refreshToken === "string" && minted.refreshToken.trim()
        ? minted.refreshToken.trim()
        : "";
    if (rotatedRefreshToken) setRelayRefreshToken(rotatedRefreshToken);
    if (minted.csrfToken) setRelayCsrfToken(minted.csrfToken);
    if (!getCloudSyncPref() || cloudPrefAtStart !== cloudSyncPrefGeneration) return null;
    // Refresh validates native ownership. A browser JWT must additionally pass
    // token issuance upstream before the mirror receives an upload binding.
    let userId = "";
    try {
      const payload = JSON.parse(Buffer.from(minted.accessToken.split(".")[1], "base64url").toString("utf8"));
      userId = typeof payload.sub === "string" ? payload.sub : "";
    } catch { /* legacy opaque access tokens retain their isolated refresh key */ }
    if (options.expectedOwnerId && userId !== options.expectedOwnerId) {
      throw Object.assign(new Error("Account owner mismatch"), { status: 409, code: "auth_owner_mismatch" });
    }
    if (userId && localSyncDeviceTokenUserId && userId !== localSyncDeviceTokenUserId) {
      clearLocalSyncDeviceTokenCache();
    }
    if (userId) localSyncDeviceTokenUserId = userId;
    const identity = userId || `refresh:${rotatedRefreshToken || refreshToken}`;
    const cacheKey = localSyncDeviceTokenCacheKey(identity, machineId, baseUrl);
    const binding = { userId, baseUrl, machineId };
    const cachedToken = !options.accessToken && (localSyncDeviceTokenCache.get(cacheKey) ||
      (userId ? localSyncDeviceTokenStore.get(binding) : null));
    if (cachedToken) {
      const cachedDeviceId = localSyncDeviceMetadata.get(cachedToken)?.deviceId ||
        (userId ? localSyncDeviceTokenStore.getDeviceId(binding, cachedToken) : null);
      // Old disk credentials lack a device ID. Windows needs it in the
      // verified upload receipt; reissue once through normal account access.
      if (!options.requireDeviceId || cachedDeviceId) {
        localSyncDeviceTokenCache.set(cacheKey, cachedToken);
        if (userId) localSyncDeviceTokenStore.set(binding, cachedToken, cachedDeviceId);
        if (cachedDeviceId && !localSyncDeviceMetadata.has(cachedToken)) {
          localSyncDeviceMetadata.set(cachedToken, { token: cachedToken, deviceId: cachedDeviceId });
        }
        return options.returnSession ? localSyncDeviceMetadata.get(cachedToken) || null : cachedToken;
      }
    }
    const inflightToken = localSyncDeviceTokenInflight.get(cacheKey);
    if (inflightToken?.sessionGeneration === sessionAtStart && inflightToken.generation === generationAtStart) {
      const token = await inflightToken.promise;
      return options.returnSession ? localSyncDeviceMetadata.get(token) || null : token;
    }

    const issuePromise = (async () => {
      const root = String(baseUrl || "").replace(/\/$/, "");
      if (!root) {
        throw Object.assign(new Error("no InsForge instance configured"), { code: "cloud_not_configured" });
      }
      const headers = {
        "Content-Type": "application/json",
        Accept: "application/json",
        Authorization: `Bearer ${minted.accessToken}`,
      };
      if (runtime.anonKey) headers.apikey = runtime.anonKey;

      let timeoutId;
      const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
      if (controller && runtime.httpTimeoutMs > 0) {
        timeoutId = setTimeout(() => controller.abort(), runtime.httpTimeoutMs);
      }

      const dashboardPlatform =
        process.platform === "darwin" ? "MacIntel" :
          process.platform === "win32" ? "Win32" :
            process.platform === "linux" ? "Linux x86_64" :
              "web";

      const res = await fetchFunctionResponse(
        functionUrlFor(root, "tokentracker-device-token-issue", { anonKey: runtime.anonKey, cloudProvider: runtime.cloudProvider }),
        {
        method: "POST",
        headers,
        signal: controller ? controller.signal : undefined,
        body: JSON.stringify({
          // 必须和 dashboard/src/lib/cloud-sync.ts 使用同一个设备身份。
          // 旧云端设备按 (platform, device_name) 认领；如果这里发明
          // local-sync 身份，会多出一个 active device，账户视图会把历史求和两次。
          device_name: getSystemDeviceName() || `Token Tracker (dashboard) #${machineId.slice(0, 8)}`,
          platform: dashboardPlatform,
          machine_id: machineId,
        }),
      }).finally(() => {
        if (timeoutId) clearTimeout(timeoutId);
      });
      getRuntime();
      if (sessionAtStart !== getCloudAccountSessionGeneration() || !getCloudSyncPref() || cloudPrefAtStart !== cloudSyncPrefGeneration || generationAtStart !== localCloudGeneration) return null;
      if (!res.ok) {
        if (res.status === 401 && sessionAtStart === getCloudAccountSessionGeneration()) {
          localSyncDeviceTokenCache.delete(cacheKey);
          localSyncDeviceTokenStore.clear(binding);
        }
        const denied = await res.json().catch(() => ({}));
        if (typeof denied?.code === "string" && denied.code.startsWith("cloud_")) {
          throw Object.assign(new Error(denied.code), { code: denied.code, status: res.status,
            recoveryUrl: denied.recovery_url });
        }
        return null;
      }
      const data = await res.json().catch(() => null);
      const token = typeof data?.token === "string" ? data.token.trim() : "";
      if (sessionAtStart !== getCloudAccountSessionGeneration() || !getCloudSyncPref() || cloudPrefAtStart !== cloudSyncPrefGeneration || generationAtStart !== localCloudGeneration) return null;
      if (token) {
        localSyncDeviceMetadata.set(token, { token, deviceId: data.device_id, issuedAt: data.created_at || new Date().toISOString() });
        localSyncDeviceTokenCache.set(cacheKey, token);
        if (userId) localSyncDeviceTokenStore.set(binding, token, data.device_id);
      }
      return token || null;
    })();
    localSyncDeviceTokenInflight.set(cacheKey, { promise: issuePromise, sessionGeneration: sessionAtStart, generation: generationAtStart });
    try {
      const token = await issuePromise;
      return options.returnSession ? localSyncDeviceMetadata.get(token) || null : token;
    } finally {
      if (localSyncDeviceTokenInflight.get(cacheKey)?.promise === issuePromise) localSyncDeviceTokenInflight.delete(cacheKey);
    }
  }

  // Why a *classified* fallback: the native popover keeps the last successful
  // account (cross-device) snapshot on screen when a cloud read fails
  // transiently, but must switch to this-machine data the moment the user signs
  // out or turns cloud sync off. Both used to look identical from the outside
  // (HTTP 200 + local payload + `X-TokenTracker-Account-View: 0`), so a single
  // timed-out read silently shrank Activity to one device until the next
  // manual sync. See ACCOUNT_FALLBACK_* below for the vocabulary.
  const ACCOUNT_FALLBACK_CLOUD_SYNC_OFF = "cloud-sync-off";
  const ACCOUNT_FALLBACK_SIGNED_OUT = "signed-out";
  const ACCOUNT_FALLBACK_SESSION_EXPIRED = "session-expired";
  // A device-usage reset (cloud rebuild) can move mid-read, so the account read
  // re-checks its marker before serving (upstream TT #1120). Transient-prefixed
  // like the rest: the client only branches on the prefix.
  const ACCOUNT_FALLBACK_REBUILD = "transient-cloud-rebuild";

  // Every transient reason is prefixed "transient-"; clients only need the
  // prefix, so new reasons can be added without a client change.
  function classifyAccountFallback(err) {
    if (!err) return "transient-error";
    if (err.name === "AbortError" || err.name === "TimeoutError" || err.code === "auth_timeout") {
      return "transient-timeout";
    }
    if (typeof err.code === "string" && err.code.startsWith("cloud_")) return err.code.replaceAll("_", "-");
    if (err.code === "auth_session_expired") return ACCOUNT_FALLBACK_SESSION_EXPIRED;
    if (err.code === "auth_rejected" || err.code === "auth_invalid" || err.status === 401 || err.status === 403) {
      return "transient-auth";
    }
    if (err.code === "auth_network") return "transient-network";
    if (Number.isFinite(err.status) && err.status > 0) return "transient-upstream";
    return "transient-network";
  }

  // A comparable snapshot of the device-usage-reset marker. `null` = no reset
  // in flight; the operation id + phase make any move during the read visible
  // without depending on file mtime. A malformed marker collapses to "invalid"
  // so callers still get a stable value to compare against.
  function cloudRebuildMarkerKey() {
    try {
      const marker = readCloudUsageReset(trackerDataDir);
      return marker ? `${marker.operationId}:${marker.phase}` : null;
    } catch {
      return "invalid";
    }
  }

  // Returns "served" when the cross-device aggregate was written to `res`,
  // otherwise a fallback reason (see above) telling the caller — and, through
  // the `X-TokenTracker-Account-Fallback` header, the popover — why the local
  // single-machine data is being served instead.
  async function tryServeAccountView(usageSlug, url, res) {
    if (!getCloudSyncPref()) return ACCOUNT_FALLBACK_CLOUD_SYNC_OFF;
    const refreshToken = getRefreshTokenForCloud();
    if (!refreshToken) return ACCOUNT_FALLBACK_SIGNED_OUT;
    invalidateAfterAccountUpload();
    const runtime = getRuntime();
    if (runtime.configurationError) return ACCOUNT_FALLBACK_SIGNED_OUT;
    // Cooldowns are per endpoint: a slow model breakdown must not suppress a
    // healthy summary/daily read for the same signed-in session. Session-wide
    // suppression made one 4s timeout look like a whole-cloud outage.
    const failureKey = `${runtime.baseUrl}\0${refreshToken}\0${usageSlug}`;
    const sessionAtStart = getCloudAccountSessionGeneration();
    const cloudPrefAtStart = cloudSyncPrefGeneration;
    const resetMarkerAtStart = cloudRebuildMarkerKey();
    const overlayStateAtStart = readAccountOverlayState();
    const params = new URLSearchParams(url.searchParams);
    params.sort();
    const requestKey = `${failureKey}\0${sessionAtStart}\0${cloudPrefAtStart}\0${accountUploadState}\0${usageSlug}\0${params}`;
    if (url.searchParams.get("refresh") !== "1" && accountViewFailureUntil(failureKey) > Date.now()) {
      return "transient-backoff";
    }
    // Heavy slugs (the cross-device model breakdown re-prices every uploaded
    // row across all devices) get a larger budget than ordinary summaries.
    // See accountViewUpstreamTimeoutMs in cloud-account.js; an explicit
    // TOKENTRACKER_HTTP_TIMEOUT_MS override still wins.
    const envTimeout = process.env.TOKENTRACKER_HTTP_TIMEOUT_MS
      ? parseInt(process.env.TOKENTRACKER_HTTP_TIMEOUT_MS, 10)
      : 0;
    const timeoutMs = accountViewUpstreamTimeoutMs(usageSlug, envTimeout);
    try {
      // An identical overlapping read shares the entire probe, including its
      // token mint. A healthy pending read must not look like a cloud outage
      // and trigger the native client's account recovery loop.
      let pending = accountViewInFlight.get(requestKey);
      if (!pending) {
        pending = fetchAccountUsage({
          usageSlug,
          searchParams: url.searchParams,
          baseUrl: runtime.baseUrl,
          anonKey: runtime.anonKey,
          refreshToken,
          mintAccessTokenImpl: mintAccessTokenCoordinated,
          // Account reads must boot the private-instance CA just like the auth
          // proxy. Desktop shortcuts normally inherit NODE_EXTRA_CA_CERTS, but
          // script-launched/hot-updated apps do not; global fetch then fails
          // every cloud read with UNABLE_TO_VERIFY_LEAF_SIGNATURE.
          fetchImpl: instanceFetchFor(runtime.baseUrl),
          timeoutMs,
          onSessionRefreshed: (session) => {
            getRuntime();
            if (sessionAtStart !== getCloudAccountSessionGeneration()) {
              throw Object.assign(new Error("Account session changed"), { code: "auth_session_changed" });
            }
            if (session.refreshToken) setRelayRefreshToken(session.refreshToken);
            if (session.csrfToken) setRelayCsrfToken(session.csrfToken);
          },
        });
        accountViewInFlight.set(requestKey, pending);
        const cleanup = () => {
          if (accountViewInFlight.get(requestKey) === pending) accountViewInFlight.delete(requestKey);
        };
        pending.then(cleanup, cleanup);
      }
      const out = await pending;
      getRuntime();
      // `null` here means the slug has no cloud equivalent, or the session
      // vanished mid-request — a routing/session fact, not an outage.
      if (!out) return ACCOUNT_FALLBACK_SIGNED_OUT;
      if (sessionAtStart !== getCloudAccountSessionGeneration()) {
        throw Object.assign(new Error("Account session changed"), { code: "auth_session_changed" });
      }
      if (out.data == null) {
        console.warn(`[LocalAPI] account view fallback (transient-upstream) for ${usageSlug}: empty cloud payload`);
        rememberAccountViewFailure(failureKey);
        return "transient-upstream";
      }
      if (!getCloudSyncPref()) return ACCOUNT_FALLBACK_CLOUD_SYNC_OFF;
      if (cloudPrefAtStart !== cloudSyncPrefGeneration) {
        json(res, { error: "Cloud sync preference changed", code: "CLOUD_SYNC_CHANGED" }, 409);
        return "served";
      }
      // The read began before a device-usage reset could apply, so the payload
      // may straddle the rebuild (upstream TT #1120). If the marker moved while
      // the request was in flight, don't serve the mixed aggregate; the next
      // load reads clean cloud state.
      if (cloudRebuildMarkerKey() !== resetMarkerAtStart) return ACCOUNT_FALLBACK_REBUILD;
      accountViewFailures.delete(failureKey);
      // Read the local queue once for both merges below; neither mutates the rows.
      const accountQueueRows = await readQueueData(qp);
      // The cloud aggregate can never know about Qoder CN — that client stopped
      // writing token counts to disk, so nothing of it is synced. Fold the
      // local estimate into the response on its way out; nothing is uploaded.
      applyAccountViewQoderMerge(usageSlug, out.data, {
        queueRows: accountQueueRows,
        searchParams: url.searchParams,
        offsetMinutes: Number(url.searchParams.get("tz_offset_minutes")) || 480,
      });
      // Same argument for the other Qoder edition: the cloud aggregate can only
      // ever hold Qoder rows with zero cost, so the credit spend has to be added
      // here or the cross-device view shows no international card at all.
applyAccountViewQoderIntlMerge(usageSlug, out.data, {
        queueRows: accountQueueRows,
        projectsDir: resolveQoderProjectsDir({ home: os.homedir(), env: process.env }),
        searchParams: url.searchParams,
        offsetMinutes: Number(url.searchParams.get("tz_offset_minutes")) || 480,
      });
      // Everything the queue holds past the upload watermark is on disk but not
      // in the cloud yet, so the aggregate understates this device until the
      // next drain (upstream TT #1132/#1164). Fold the difference in on the way
      // out. Guarded three ways: the watermark must still be exactly the offset
      // (proving the cloud holds this device's rows up to it), no upload may be
      // in flight (its batches would land in the cloud mid-request), and the
      // state must not have moved since the read began (a drain that committed
      // while we waited already uploaded part of the delta).
      const overlayNow = readAccountOverlayState();
      if (overlayStateKey(overlayNow) === overlayStateKey(overlayStateAtStart) &&
          overlayNow.baseline !== null && overlayNow.baseline === overlayNow.offset &&
          !overlayNow.uploading) {
        const overlayRows = await readQueueOverlayRows(qp, overlayNow.baseline);
        if (overlayRows) {
          applyAccountViewPendingOverlay(usageSlug, out.data, {
            now: overlayRows.now,
            atUpload: overlayRows.atUpload,
            searchParams: url.searchParams,
            offsetMinutes: Number(url.searchParams.get("tz_offset_minutes")) || 480,
          });
        }
      }
      // The cloud priced every row with whatever table it held at upload time
      // and returns those figures untouched, so a model this machine can price
      // arrives as zero money. Reprice per-model rows here, with the local
      // table, so the cross-device view shows the same money the local view does.
      // Provider-reported spend is skipped inside the helper.
      repriceAccountModelCosts(usageSlug, out.data);
      // Stale-while-revalidate: the payload came from the cloud, but the last
      // read failed, so it is older than the freshness window. It is still the
      // account aggregate — the right scope for an account view — so it is
      // served with an explicit marker instead of silently dropping the panel
      // to this machine's own data.
      // TT-PRECISION-V1 P04: the cloud aggregate is built from uploaded rows and
      // carries no precision metadata (no cloud module references
      // usage_precision). A cross-device total must therefore never be served
      // as if this device had measured it — the precision endpoint reports that
      // scope explicitly instead of annotating the shared payloads.
      const stale = Boolean(out.stale);
      const payload = stale && out.data && typeof out.data === "object" && !Array.isArray(out.data)
        ? { ...out.data, account_view_stale: out.staleReason || "transient-upstream" }
        : out.data;
      res.writeHead(200, {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
        "X-TokenTracker-Account-View": "1",
        ...(stale ? { "X-TokenTracker-Account-Stale": "1" } : {}),
      });
      res.end(JSON.stringify(payload));
      return "served";
    } catch (e) {
      const currentSession = getCloudAccountSessionGeneration();
      if (e.code === "auth_session_changed" ||
          (sessionAtStart !== currentSession && e.invalidatedSessionGeneration !== currentSession)) {
        json(res, { error: "Account session changed", code: "auth_session_changed" }, 409);
        return "served";
      }
      if (e.code === "auth_session_expired") {
        clearRelayCookies("cloud refresh token expired");
        accountViewFailures.clear();
        return ACCOUNT_FALLBACK_SESSION_EXPIRED;
      }
      if (!getCloudSyncPref()) return ACCOUNT_FALLBACK_CLOUD_SYNC_OFF;
      if (cloudPrefAtStart !== cloudSyncPrefGeneration) {
        json(res, { error: "Cloud sync preference changed", code: "CLOUD_SYNC_CHANGED" }, 409);
        return "served";
      }
      // Signed in + cloud sync on, but the cloud read failed (offline, token
      // rejected, edge error, or timeout). Serve local data rather than
      // erroring, but say so: this is a *temporary* downgrade and the client
      // must not treat it as the user's real data scope.
      const reason = classifyAccountFallback(e);
      // Keep this unconditional so the next "cloud summary unreachable"
      // report is diagnosable without asking the owner to flip a debug flag.
      // The cooldown is per slug, so sibling endpoints can still serve cloud
      // data while this one retries later.
      console.warn(`[LocalAPI] account view fallback (${reason}) for ${usageSlug}:`, e?.message || e);
      rememberAccountViewFailure(failureKey);
      return reason;
    }
  }

  function normalizeCookieHeader(value) {
    if (Array.isArray(value)) return value.filter(Boolean).join("; ");
    return typeof value === "string" ? value : "";
  }

  function buildRelayCookieHeader(clientCookieHeader, { relayPrecedenceNames = [] } = {}) {
    const normalizedClientCookieHeader = normalizeCookieHeader(clientCookieHeader);
    if (relayCookies.size === 0) return normalizedClientCookieHeader;
    const relayPrecedence = new Set(relayPrecedenceNames);
    const clientPairs = new Map();
    if (normalizedClientCookieHeader) {
      for (const part of normalizedClientCookieHeader.split(";")) {
        const eqIdx = part.indexOf("=");
        if (eqIdx < 1) continue;
        const n = part.substring(0, eqIdx).trim();
        if (n) clientPairs.set(n, part.trim());
      }
    }
    // Merge relay cookies. Normal requests keep client precedence; refresh
    // recovery can opt relay cookies into precedence over stale WebView cookies.
    for (const [name, raw] of relayCookies) {
      if (clientPairs.has(name) && !relayPrecedence.has(name)) continue;
      const scIdx = raw.indexOf(";");
      const pair = scIdx > 0 ? raw.substring(0, scIdx).trim() : raw;
      clientPairs.set(name, pair);
    }
    return [...clientPairs.values()].join("; ");
  }

  // Ephemeral auth bridge: WebView sets a "native" flag before opening system browser
  // for OAuth. The callback page (in browser) checks this flag to decide whether to
  // relay the code back to the app or handle it as a normal web flow.
  let _nativeAuthPending = false;
  let _nativeAuthExpiry = 0;

  function isAuthorizedLocalMutation(req) {
    const headerToken = req?.headers?.["x-tokentracker-local-auth"];
    const cookieToken = parseCookieHeader(req?.headers?.cookie).get("tokentracker_local_auth");
    const token = typeof headerToken === "string" && headerToken.trim()
      ? headerToken.trim()
      : cookieToken || "";
    if (!token || token !== localAuthToken) return false;
    return hasAllowedLoopbackOrigin(req?.headers || {});
  }

  return async function handleLocalApi(req, res, url) {
    const p = url.pathname;
    // status.deepseek.com has no public JSON API or CORS, so the dashboard
    // cannot probe it like the other providers. Relay it through the local app:
    // fetchProviderServiceStatus("deepseek") fetches + parses the server-rendered
    // page (with a 5-minute cache and 6s timeout in provider-status.js) and we
    // return a Statuspage.io-shaped payload the existing dashboard parser reads.
    if (p === "/api/github-stars") {
      return handleGithubStars({ req, res, json });
    }
    if (p === "/api/deepseek-status") {
      return handleProviderStatus({ req, res, provider: "deepseek", label: "DeepSeek", json, fetchProviderServiceStatus });
    }
    // status.opencode.ai/api/status ships no CORS headers either — same relay
    // treatment as DeepSeek (#973 absorption, upstream PR 973).
    if (p === "/api/opencode-status") {
      return handleProviderStatus({ req, res, provider: "opencode", label: "OpenCode", json, fetchProviderServiceStatus });
    }
    // Session recovery and the one-time native callback marker belong to local
    // clients. Reject foreign requests before consuming either, including preflights.
    const nativeMarkerRead = p === "/api/auth-bridge/verifier" && String(req.method).toUpperCase() === "GET";
    if (p.startsWith("/api/auth/") || nativeMarkerRead) {
      if (!hasAllowedLoopbackOrigin(req.headers || {}) || req.headers?.["sec-fetch-site"] === "cross-site") {
        json(res, { code: "untrusted_auth_origin", error: "Authentication requests must come from the local dashboard." }, 403);
        return true;
      }
      if (String(req.method).toUpperCase() === "OPTIONS") {
        res.writeHead(204, {
          "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type, Authorization",
        });
        res.end();
        return true;
      }
    }
    const selectedRuntime = getRuntime();
    const callerInstance = req.headers?.["x-tokentracker-instance"];
    if (callerInstance && normalizeInstanceBaseUrl(callerInstance) !== selectedRuntime.baseUrl) {
      // Instance changed: serve the fresh runtime config so the dashboard
      // re-fetches and sends the correct header on subsequent requests.
      if (p === "/api/runtime-config.js") {
        const descriptor = { baseUrl: normalizeInstanceBaseUrl(selectedRuntime.baseUrl) || "",
          anonKey: selectedRuntime.configurationError ? null : selectedRuntime.anonKey,
          ...(selectedRuntime.cloudProvider ? { cloudProvider: selectedRuntime.cloudProvider } : {}),
          dashboardUrl: normalizeInstanceBaseUrl(selectedRuntime.dashboardUrl) || "", configurationError: selectedRuntime.configurationError,
          localHistory: !normalizeInstanceBaseUrl(selectedRuntime.baseUrl),
          localOnly: !normalizeInstanceBaseUrl(selectedRuntime.baseUrl) };
        res.writeHead(200, { "Content-Type": "application/javascript", "Cache-Control": "no-store" });
        res.end("window.__TOKENTRACKER_RUNTIME_CONFIG__=" + JSON.stringify(descriptor) + ";");
        return true;
      }
      json(res, { code: "instance_changed", error: "The configured backend instance changed. Reload and sign in again." }, 409);
      return true;
    }
    const bearer = parseBearerToken(req.headers?.authorization);
    const issuedFor = bearer && issuedAccessTokenInstances.get(crypto.createHash("sha256").update(bearer).digest("hex"));
    if (issuedFor && issuedFor !== fingerprintFor(selectedRuntime)) {
      json(res, { code: "instance_changed", error: "This session belongs to another backend instance. Sign in again." }, 409);
      return true;
    }
    if (p === "/api/runtime-config.js") {
      if (String(req.method).toUpperCase() !== "GET") { json(res, { error: "Method Not Allowed" }, 405); return true; }
      const descriptor = { baseUrl: normalizeInstanceBaseUrl(selectedRuntime.baseUrl) || "",
        anonKey: selectedRuntime.configurationError ? null : selectedRuntime.anonKey,
        ...(selectedRuntime.cloudProvider ? { cloudProvider: selectedRuntime.cloudProvider } : {}),
        dashboardUrl: normalizeInstanceBaseUrl(selectedRuntime.dashboardUrl) || "", configurationError: selectedRuntime.configurationError,
        // Capability flags follow the configuration. Unconfigured = the
        // 2026-11-01 local-first flip: social surfaces read local history and
        // cloud-only chrome stays hidden. A CONFIGURED instance (self-host) is
        // the whole point of configuring one — the dashboard must flip to it
        // (account sign-in, the instance leaderboard) instead of staying
        // pinned to 本机历史 forever.
        localHistory: !normalizeInstanceBaseUrl(selectedRuntime.baseUrl),
        localOnly: !normalizeInstanceBaseUrl(selectedRuntime.baseUrl) };
      const value = JSON.stringify(descriptor).replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
      res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
      res.end(`window.__TOKENTRACKER_RUNTIME_CONFIG__=${value};`);
      return true;
    }

    if (p === "/api/local-auth") {
      if (String(req.method || "GET").toUpperCase() !== "GET") {
        json(res, { error: "Method Not Allowed" }, 405);
        return true;
      }
      // 审计 2026-10-25 S1：这里发的是突变令牌，绝不能应答跨站页面。C# 壳不带
      // Origin / Sec-Fetch-Site 头调用本端点，「缺失即放行」的语义保持不变。
      if (req.headers?.["sec-fetch-site"] === "cross-site" || !hasAllowedLoopbackOrigin(req.headers || {})) {
        json(res, { error: "Unauthorized" }, 401);
        return true;
      }
      res.writeHead(200, {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
      });
      res.end(JSON.stringify({
        token: localAuthToken,
        ...(normalizedServerVersion ? { serverVersion: normalizedServerVersion } : {}),
      }));
      return true;
    }

    // Official OpenAI account activity is an isolated feature: its ledger lives
    // in a dedicated directory and never contributes to the existing Codex tool
    // card, total usage, rankings, achievements, costs or device distribution.
    if (p === "/functions/tokentracker-official-account") {
      if (!officialAccountService) {
        json(res, { ok: false, error: "official_account_unavailable" }, 501);
        return true;
      }
      const method = String(req.method || "GET").toUpperCase();
      if (method === "GET" || method === "HEAD") {
        if (req.headers?.["sec-fetch-site"] === "cross-site" || !hasAllowedLoopbackOrigin(req.headers || {})) {
          json(res, { ok: false, error: "Unauthorized" }, 401);
          return true;
        }
        const officialPayload = officialAccountService.getDashboardPayload({ probeDiscovery: true });
        // TT-OAI-V4 W11 (P0): the panel used to pair a lifetime supplement with
        // a day-scoped total, so "today" appeared to be 6 B tokens. When the
        // page states its window, answer in that window and leave the lifetime
        // number explicitly labelled as such.
        const requestUrl = new URL(req.url || "/", "http://127.0.0.1");
        const dayParam = (value) => {
          const raw = String(value || "").trim();
          return /^\d{4}-\d{2}-\d{2}$/.test(raw) ? raw : "";
        };
        const rangeFrom = dayParam(requestUrl.searchParams.get("from"));
        const rangeTo = dayParam(requestUrl.searchParams.get("to"));
        const hasInlineSupplement = Boolean(
          officialPayload
          && typeof officialPayload === "object"
          && Object.prototype.hasOwnProperty.call(officialPayload, "supplement")
        );
        let loadedSupplementView = hasInlineSupplement;
        let cachedSupplementView = hasInlineSupplement ? (officialPayload.supplement || null) : null;
        const readHandlerSupplementView = () => {
          if (!loadedSupplementView) {
            loadedSupplementView = true;
            try {
              cachedSupplementView = officialAccountService.getSupplementView();
            } catch {
              cachedSupplementView = null;
            }
          }
          return cachedSupplementView;
        };
        let supplementRange = null;
        if (rangeFrom || rangeTo) {
          const inRange = (day) => Boolean(day)
            && (!rangeFrom || day >= rangeFrom) && (!rangeTo || day <= rangeTo);
          const timeZoneContext = getTimeZoneContext(requestUrl);
          const localRows = await readQueueData(qp);
          let localCodexTokens = 0n;
          for (const row of localRows) {
            if (row.source === "codex" && /^\d+$/.test(String(row.total_tokens))
                && inRange(rowDayKey(row, timeZoneContext))) {
              localCodexTokens += BigInt(row.total_tokens);
            }
          }
          let officialTokens = 0n;
          let officialObservedDays = 0;
          for (const bucket of officialPayload.current?.daily || []) {
            if (!inRange(bucket.date)) continue;
            officialTokens += BigInt(bucket.tokens);
            officialObservedDays += 1;
          }
          officialPayload.comparison_range = {
            local_codex_tokens: String(localCodexTokens),
            official_tokens: officialObservedDays > 0 ? String(officialTokens) : null,
            official_observed_days: officialObservedDays,
          };
          const supplementView = readHandlerSupplementView();
          const supplementScope = supplementView ? buildSupplementScope(supplementView) : null;
          if (supplementScope && supplementScope.days instanceof Map) {
            let tokens = 0n;
            let days = 0;
            for (const [day, entry] of supplementScope.days) {
              if (!inRange(day)) continue;
              tokens += entry;
              days += 1;
            }
            const hasObservation = days > 0 || [...supplementScope.officialDays.keys()].some(inRange);
            let costSummary = null;
            if (tokens > 0n) {
              const { allRows } = await scopedRowsForUrl(requestUrl);
              const costPlan = officialSupplementCostPlan({
                supplementScope,
                rows: allRows,
                timeZoneContext,
              });
              costSummary = summarizeSupplementCost(costPlan, rangeFrom, rangeTo);
            }
            supplementRange = {
              from: rangeFrom,
              to: rangeTo,
              tokens: hasObservation ? String(tokens) : null,
              days,
              cost_usd: costSummary ? costSummary.cost_usd : null,
              cost_state: costSummary && costSummary.unpriced_days && costSummary.unpriced_days.length
                ? "partial"
                : (costSummary ? "estimated" : "unavailable"),
              cost_method: costSummary ? costSummary.method : null,
              rate_per_million_usd: costSummary ? costSummary.rate_per_million_usd : null,
              settlement: costSummary ? (costSummary.settlement || null) : null,
              unpriced_days: costSummary ? (costSummary.unpriced_days || []) : [],
            };
          }
          officialPayload.supplement_range = supplementRange;
          officialPayload.query_window = { from: rangeFrom, to: rangeTo };
        }
        // W12: which settlement model priced this workspace, and the editable
        // rule list. This is configuration *and* explanation: the panel shows
        // the model, ratios and price basis that produced the money column.
        try {
          const supplementView = readHandlerSupplementView();
          const settlementScopeKey = supplementView?.workspace_scope_key || null;
          const rules = settlementScopeKey ? settlementRules.listRules(settlementScopeKey) : [];
          officialPayload.settlement = {
            schema_version: "official-account-settlement/v1",
            workspace_scope_key: settlementScopeKey,
            mode: rules.length ? "rules" : "auto",
            rules,
            service_tiers: ["auto", "standard", "priority"],
          };
        } catch {
          officialPayload.settlement = null;
        }
        json(res, officialPayload);
        return true;
      }
      if (method === "POST") {
        if (!isAuthorizedLocalMutation(req)) {
          json(res, { ok: false, error: "Unauthorized" }, 401);
          return true;
        }
        let body = {};
        try {
          body = await readJsonBody(req);
        } catch {
          json(res, { ok: false, error: "Invalid JSON body" }, 400);
          return true;
        }
        const action = typeof body?.action === "string" ? body.action : "";
        const scopeKey = typeof body?.workspaceScopeKey === "string" ? body.workspaceScopeKey.trim() : "";
        const scopeKeyIsSafe = /^[A-Za-z0-9_-]{1,128}$/.test(scopeKey)
          && !["__proto__", "constructor", "prototype"].includes(scopeKey);
        try {
          if (action === "enable") {
            officialAccountService.enable({ scheduleDelayMs: body?.sync === true ? 0 : undefined });
            let syncResult = null;
            if (body?.sync === true) {
              syncResult = await officialAccountService.syncNow({ reason: "manual", forceDiscovery: true });
              invalidateAchievementsCache();
            }
            json(res, {
              ok: true,
              action,
              result: syncResult,
              payload: officialAccountService.getDashboardPayload({ probeDiscovery: true }),
            });
            return true;
          }
          if (action === "disable") {
            officialAccountService.disable();
            json(res, { ok: true, action, payload: officialAccountService.getDashboardPayload({ probeDiscovery: false }) });
            return true;
          }
          if (action === "sync") {
            const result = await officialAccountService.syncNow({
              reason: "manual",
              forceDiscovery: body?.forceDiscovery !== false,
            });
            invalidateAchievementsCache();
            json(res, {
              ok: true,
              action,
              result,
              payload: officialAccountService.getDashboardPayload({ probeDiscovery: true }),
            });
            return true;
          }
          if (action === "unbind") {
            if (!scopeKeyIsSafe) {
              json(res, { ok: false, error: "workspaceScopeKey required" }, 400);
              return true;
            }
            const result = officialAccountService.unbindWorkspace(scopeKey);
            invalidateAchievementsCache();
            json(res, { ok: true, action, result, payload: officialAccountService.getDashboardPayload({ probeDiscovery: false }) });
            return true;
          }
          if (action === "rebind") {
            if (!scopeKeyIsSafe) {
              json(res, { ok: false, error: "workspaceScopeKey required" }, 400);
              return true;
            }
            const result = officialAccountService.rebindWorkspace(scopeKey);
            invalidateAchievementsCache();
            json(res, { ok: true, action, result, payload: officialAccountService.getDashboardPayload({ probeDiscovery: false }) });
            return true;
          }
          if (action === "select") {
            if (!scopeKeyIsSafe) {
              json(res, { ok: false, error: "workspaceScopeKey required" }, 400);
              return true;
            }
            const result = officialAccountService.selectWorkspace(scopeKey);
            invalidateAchievementsCache();
            json(res, { ok: true, action, result, payload: officialAccountService.getDashboardPayload({ probeDiscovery: false }) });
            return true;
          }
          if (action === "bind") {
            if (!scopeKeyIsSafe) {
              json(res, { ok: false, error: "workspaceScopeKey required" }, 400);
              return true;
            }
            const result = officialAccountService.bindWorkspace(scopeKey, { source: "api" });
            invalidateAchievementsCache();
            json(res, { ok: true, action, result, payload: officialAccountService.getDashboardPayload({ probeDiscovery: false }) });
            return true;
          }
          if (action === "unbindBinding") {
            const result = officialAccountService.unbindLedgerBinding();
            invalidateAchievementsCache();
            json(res, { ok: true, action, result, payload: officialAccountService.getDashboardPayload({ probeDiscovery: false }) });
            return true;
          }
          if (action === "settlementSave" || action === "settlementDelete" || action === "settlementReset") {
            // Settlement rules only change how the supplement is priced. They
            // never touch the official ledger, the local rows or the dedupe.
            let payloadForScope = null;
            try {
              payloadForScope = officialAccountService.getDashboardPayload({ probeDiscovery: false });
            } catch {
              payloadForScope = null;
            }
            const activeScopeKey = payloadForScope?.supplement?.workspace_scope_key
              || payloadForScope?.binding?.workspace_scope_key
              || "";
            const targetScopeKey = body?.workspaceScopeKey || activeScopeKey;
            if (!targetScopeKey || !/^[A-Za-z0-9_-]{1,128}$/.test(targetScopeKey)) {
              json(res, { ok: false, error: "workspaceScopeKey required" }, 400);
              return true;
            }
            if (activeScopeKey && targetScopeKey !== activeScopeKey) {
              json(res, { ok: false, error: "workspace_mismatch" }, 400);
              return true;
            }
            if (action === "settlementSave") {
              const result = settlementRules.saveRule(targetScopeKey, body?.rule || {});
              if (!result.ok) {
                json(res, { ok: false, error: "invalid_rule", errors: result.errors }, 400);
                return true;
              }
              invalidateAchievementsCache();
              json(res, { ok: true, action, rules: result.rules });
              return true;
            }
            if (action === "settlementDelete") {
              const id = typeof body?.id === "string" ? body.id : "";
              const result = settlementRules.deleteRule(targetScopeKey, id);
              invalidateAchievementsCache();
              json(res, { ok: true, action, rules: result.rules });
              return true;
            }
            const result = settlementRules.resetRules(targetScopeKey);
            invalidateAchievementsCache();
            json(res, { ok: true, action, rules: result.rules });
            return true;
          }
          if (action === "setBinaryPreference") {
            const result = officialAccountService.setBinaryPreference(body?.binaryPreference);
            json(res, { ok: true, action, result, payload: officialAccountService.getDashboardPayload({ probeDiscovery: true }) });
            return true;
          }
          json(res, { ok: false, error: "Unsupported action" }, 400);
          return true;
        } catch (error) {
          const category = error && typeof error.category === "string" ? error.category : "unknown";
          json(res, { ok: false, error: category, category }, 400);
          return true;
        }
      }
      json(res, { error: "Method Not Allowed" }, 405);
      return true;
    }

    if (p === "/api/queue-revision") {
      if (String(req.method || "GET").toUpperCase() !== "GET") {
        json(res, { error: "Method Not Allowed" }, 405);
        return true;
      }
      if (req.headers?.["sec-fetch-site"] === "cross-site" || !hasAllowedLoopbackOrigin(req.headers || {})) {
        json(res, { error: "Unauthorized" }, 401);
        return true;
      }
      if (String(req.headers?.["x-tokentracker-local-auth"] || "") !== localAuthToken) {
        json(res, { error: "Unauthorized" }, 401);
        return true;
      }
      return sendQueueRevision({ res, json, qp, readAccountUploadState });
    }

    // --- local Codex-compatible pet assets and package import ---
    const localPetAssetMatch = p.match(/^\/api\/pets\/local\/([a-z0-9-]+)\/spritesheet\.webp$/);
    if (localPetAssetMatch) {
      const method = String(req.method || "GET").toUpperCase();
      if (method !== "GET" && method !== "HEAD") {
        json(res, { error: "Method Not Allowed" }, 405);
        return true;
      }
      const pet = require("./pet-packages").resolvePetAsset(localPetAssetMatch[1]);
      if (!pet) {
        json(res, { error: "Pet not found" }, 404);
        return true;
      }
      // resolvePetAsset() only proves the path exists; the file can disappear
      // before this stat. A bare throw here rejects the async handler and
      // kills the process (Node's default unhandled-rejection behaviour).
      let stat;
      try {
        stat = fs.statSync(pet.spritesheetPath);
      } catch {
        json(res, { error: "Pet asset unavailable" }, 404);
        return true;
      }
      res.writeHead(200, {
        "Content-Type": "image/webp",
        "Content-Length": stat.size,
        "Cache-Control": "no-cache",
        "X-Content-Type-Options": "nosniff",
      });
      if (method === "HEAD") res.end();
      else {
        // An unhandled "error" event on the source stream would crash the process.
        const stream = fs.createReadStream(pet.spritesheetPath);
        stream.on("error", (error) => res.destroy(error));
        stream.pipe(res);
      }
      return true;
    }

    // Preview asset for a Codex pet that hasn't been imported yet (served from
    // ~/.codex/pets or straight out of the Codex.app bundle).
    const codexPetAssetMatch = p.match(/^\/api\/pets\/codex\/([a-z0-9-]+)\/spritesheet\.webp$/);
    if (codexPetAssetMatch) {
      const method = String(req.method || "GET").toUpperCase();
      if (method !== "GET" && method !== "HEAD") {
        json(res, { error: "Method Not Allowed" }, 405);
        return true;
      }
      const asset = require("./pet-packages").readCodexImportableAsset(codexPetAssetMatch[1]);
      if (!asset) {
        json(res, { error: "Pet not found" }, 404);
        return true;
      }
      res.writeHead(200, {
        "Content-Type": "image/webp",
        "Content-Length": asset.buffer.length,
        "Cache-Control": "no-cache",
        "X-Content-Type-Options": "nosniff",
      });
      if (method === "HEAD") res.end();
      else res.end(asset.buffer);
      return true;
    }

    if (p === "/api/pets/import") {
      if (String(req.method || "GET").toUpperCase() !== "POST") {
        json(res, { ok: false, error: "Method Not Allowed" }, 405);
        return true;
      }
      if (!isAuthorizedLocalMutation(req)) {
        json(res, { ok: false, error: "Unauthorized" }, 401);
        return true;
      }
      const pets = require("./pet-packages");
      try {
        const body = await readBodyLimited(req, pets.MAX_PACKAGE_BYTES);
        json(res, { ok: true, pet: await pets.importPetZip(body) });
      } catch (error) {
        if (!res.headersSent) json(res, { ok: false, error: error?.message || "Pet import failed" }, 400);
      }
      return true;
    }

    // --- Auth bridge: native OAuth flag (WebView ↔ system browser) ---
    if (p === "/api/auth-bridge/verifier") {
      const method = String(req.method || "GET").toUpperCase();
      if (method === "PUT" || method === "POST") {
        if (!isAuthorizedLocalMutation(req)) {
          json(res, { error: "Unauthorized" }, 401);
          return true;
        }
        const body = await readJsonBody(req);
        _nativeAuthPending = Boolean(body?.native);
        _nativeAuthExpiry = Date.now() + 5 * 60 * 1000; // 5 min TTL
        json(res, { ok: true });
        return true;
      }
      if (method === "GET") {
        const isNative = _nativeAuthPending && Date.now() < _nativeAuthExpiry;
        _nativeAuthPending = false; // one-time read
        _nativeAuthExpiry = 0;
        json(res, { native: isNative });
        return true;
      }
      json(res, { error: "Method Not Allowed" }, 405);
      return true;
    }

    // --- cloud function proxy: /api/cloud/functions/<slug> -> instance /functions/<slug> ---
    // The dashboard runs inside a WebView whose TLS store does not trust a
    // self-hosted instance's private CA, so browser -> instance function
    // calls fail outright ("Load failed": leaderboard, account views, avatar).
    // function-url.ts routes cloud functions here when an instance is
    // configured; instanceFetch bootstraps the private CA even when the
    // process was launched without NODE_EXTRA_CA_CERTS.
    if (p.startsWith("/api/cloud/functions/")) {
      if (!hasAllowedLoopbackOrigin(req.headers || {}) || req.headers?.["sec-fetch-site"] === "cross-site") {
        json(res, { code: "untrusted_cloud_origin", error: "Cloud proxy requests must come from the local dashboard." }, 403);
        return true;
      }
      const runtime = getRuntime();
      try { assertInsforgeRuntime(runtime); } catch (error) { json(res, { code: error.code, error: error.message }, 503); return true; }
      if (!runtime.baseUrl) {
        json(res, { code: "cloud_not_configured", error: "No cloud instance configured." }, 409);
        return true;
      }
      const slug = p.slice("/api/cloud/functions/".length);
      if (!/^[a-z0-9][a-z0-9-]{0,80}$/i.test(slug)) {
        json(res, { error: "invalid_function_slug" }, 400);
        return true;
      }
      const targetUrl = `${functionUrlFor(runtime.baseUrl, slug, { anonKey: runtime.anonKey, cloudProvider: runtime.cloudProvider })}${url.search || ""}`;
      const headers = buildProxyHeaders(req.headers);
      // The browser's cookies belong to the loopback server; never forward them.
      delete headers.cookie;
      headers.apikey = runtime.anonKey;
      try {
        const bodyChunks = [];
        for await (const chunk of req) bodyChunks.push(chunk);
        const proxyBody = bodyChunks.length > 0 ? Buffer.concat(bodyChunks) : undefined;
        const upstream = await instanceFetch(targetUrl, {
          method: req.method || "GET",
          headers,
          body: proxyBody,
          redirect: "manual",
        }, { baseUrl: runtime.baseUrl });
        const resBody = Buffer.from(await upstream.arrayBuffer());
        res.writeHead(upstream.status, {
          "Content-Type": upstream.headers.get("content-type") || "application/json",
          "Cache-Control": "no-store",
          "X-TT-Cloud-Proxy": "1",
        });
        res.end(resBody);
      } catch (error) {
        json(res, { code: "cloud_proxy_failed", error: error?.message || "instance request failed" }, 502);
      }
      return true;
    }

    // --- Supabase proxy: /api/cloud/supabase/auth/v1/* -> instance /auth/v1/* ---
    if (p.startsWith("/api/cloud/supabase/")) {
      if (!hasAllowedLoopbackOrigin(req.headers || {}) || req.headers?.["sec-fetch-site"] === "cross-site") {
        json(res, { code: "untrusted_cloud_origin", error: "Cloud proxy requests must come from the local dashboard." }, 403);
        return true;
      }
      if (String(req.method || "GET").toUpperCase() === "OPTIONS") {
        res.writeHead(204, {
          "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type, Authorization, apikey, x-client-info, x-tokentracker-instance",
        });
        res.end();
        return true;
      }
      const runtime = getRuntime();
      try { assertInsforgeRuntime(runtime); } catch (error) { json(res, { code: error.code, error: error.message }, 503); return true; }
      if (!runtime.baseUrl) {
        json(res, { code: "cloud_not_configured", error: "No cloud instance configured." }, 409);
        return true;
      }
      const upstreamPath = p.slice("/api/cloud/supabase".length);
      if (!upstreamPath.startsWith("/auth/v1/") && !upstreamPath.startsWith("/functions/v1/")) {
        json(res, { error: "unsupported_supabase_proxy_path" }, 404);
        return true;
      }
      const targetUrl = `${runtime.baseUrl.replace(/\/$/, "")}${upstreamPath}${url.search || ""}`;
      const headers = buildProxyHeaders(req.headers);
      delete headers.cookie;
      headers.apikey = runtime.anonKey;
      try {
        const bodyChunks = [];
        for await (const chunk of req) bodyChunks.push(chunk);
        const rawProxyBody = bodyChunks.length > 0 ? Buffer.concat(bodyChunks) : undefined;
        const isSupabaseTokenRefresh =
          String(req.method || "GET").toUpperCase() === "POST" &&
          upstreamPath === "/auth/v1/token" &&
          url.searchParams.get("grant_type") === "refresh_token";
        const forwardSupabaseProxy = async () => {
          let effectiveBody = rawProxyBody;
          if (isSupabaseTokenRefresh) {
            let parsedReq = null;
            try {
              parsedReq = rawProxyBody ? JSON.parse(rawProxyBody.toString("utf8")) : {};
            } catch {
              parsedReq = null;
            }
            const relayRt = getRefreshTokenForCloud();
            const reqRt = typeof parsedReq?.refresh_token === "string" ? parsedReq.refresh_token.trim() : "";
            const wantsRelay = Boolean(parsedReq?.use_relay);
            const activeRuntime = getRuntime();
            const activeFp = fingerprintFor(activeRuntime);
            if (wantsRelay && !relayRt) {
              return {
                status: 401,
                contentType: "application/json",
                body: Buffer.from(JSON.stringify({ code: 401, error_code: "session_not_found", msg: "No active relay session" })),
                location: null,
              };
            }
            // Prefer the relayed refresh token when the browser holds an older rotated one
            // so single-use refresh token reuse never revokes the active session family.
            const effectiveRt = relayRt || reqRt;
            if (
              effectiveRt &&
              latestSupabaseSession &&
              latestSupabaseSession.fingerprint === activeFp &&
              latestSupabaseSession.refreshToken === effectiveRt &&
              latestSupabaseSession.expiresAtMs - 120_000 > Date.now()
            ) {
              return {
                status: 200,
                contentType: "application/json",
                body: Buffer.from(JSON.stringify(latestSupabaseSession.payload), "utf8"),
                location: null,
              };
            }
            if (parsedReq && typeof parsedReq === "object" && (wantsRelay || (effectiveRt && effectiveRt !== reqRt))) {
              const nextReq = { ...parsedReq, refresh_token: effectiveRt };
              delete nextReq.use_relay;
              effectiveBody = Buffer.from(JSON.stringify(nextReq), "utf8");
              headers["content-type"] = "application/json";
              delete headers["content-length"];
            }
          }
          const upstream = await instanceFetch(targetUrl, {
            method: req.method || "GET",
            headers,
            body: effectiveBody,
            redirect: "manual",
          }, { baseUrl: runtime.baseUrl });
          const resBody = Buffer.from(await upstream.arrayBuffer());
          const activeRuntime = getRuntime();
          if (upstreamPath.startsWith("/auth/v1/")) {
            if (upstreamPath.startsWith("/auth/v1/logout")) {
              clearLocalSyncDeviceTokenCache();
              invalidateCloudAccountPayloadCache({ sessionChanged: true });
              clearSupabaseSessionState();
              relayCookies.delete("insforge_refresh_token");
              persistRelayCookies();
            } else if (upstream.ok) {
              try {
                const parsed = JSON.parse(resBody.toString("utf8"));
                const isNewSignIn = !isSupabaseTokenRefresh;
                recordSupabaseSessionPayload(parsed, activeRuntime, { isNewSignIn });
              } catch { /* non-JSON auth response */ }
            } else if (isSupabaseTokenRefresh && (upstream.status === 400 || upstream.status === 401)) {
              try {
                const errPayload = JSON.parse(resBody.toString("utf8"));
                const msg = `${errPayload?.msg || errPayload?.error || errPayload?.message || ""} ${errPayload?.error_code || ""}`;
                if (/invalid_refresh_token|refresh_token_already_used|refresh_token_not_found|session_expired|refresh token is not valid|refresh token.*(?:invalid|expired|already used)/i.test(msg)) {
                  clearRelayCookies("supabase refresh token rejected");
                }
              } catch { /* non-JSON error */ }
            }
          }
          return {
            status: upstream.status,
            contentType: upstream.headers.get("content-type") || "application/json",
            body: resBody,
            location: upstream.headers.get("location"),
          };
        };
        const out = isSupabaseTokenRefresh ? await withSupabaseRefreshLock(forwardSupabaseProxy) : await forwardSupabaseProxy();
        res.writeHead(out.status, {
          "Content-Type": out.contentType,
          "Cache-Control": "no-store",
          "X-TT-Cloud-Proxy": "1",
          // OAuth authorize answers 302 to the provider. Without Location the
          // browser stays on the proxy URL and renders the bare redirect body
          // ("<a href=...>Found</a>.") instead of continuing the login.
          ...(out.location ? { Location: out.location } : {}),
        });
        res.end(out.body);
      } catch (error) {
        json(res, { code: "cloud_proxy_failed", error: error?.message || "instance request failed" }, 502);
      }
      return true;
    }

    // --- auth proxy: forward /api/auth/* to InsForge cloud ---
    if (p.startsWith("/api/auth/")) {
      if (String(req.method).toUpperCase() === "POST" && /^\/api\/auth\/(?:logout|sessions|sign-in|oauth\/exchange)$/.test(p)) {
        clearLocalSyncDeviceTokenCache();
        invalidateCloudAccountPayloadCache({ sessionChanged: true });
      }
      const authSessionAtStart = getCloudAccountSessionGeneration();
      const runtime = getRuntime();
      try { assertInsforgeRuntime(runtime); } catch (error) { json(res, { code: error.code, error: error.message }, 503); return true; }
      // Local-first: with no cloud instance configured there is no auth
      // backend to proxy to; local sessions are handled entirely in-process.
      if (!runtime.baseUrl) {
        json(res, { code: "cloud_not_configured", error: "No cloud instance configured. Set --base-url or TOKENTRACKER_INSFORGE_BASE_URL to enable cloud features." }, 409);
        return true;
      }
      const insforgeBase = runtime.baseUrl;
      if (req.headers.apikey && req.headers.apikey !== runtime.anonKey) {
        json(res, { code: "instance_changed", error: "The public client key belongs to another backend instance." }, 409);
        return true;
      }
      try {
        const targetUrl = `${insforgeBase.replace(/\/$/, "")}${p}${url.search || ""}`;
        const proxyHeaders = buildProxyHeaders(req.headers);
        // Browser cookies survive changes to the loopback server's backend.
        // Only this instance's captured cookies can be relayed, including when
        // switching from a custom instance back to the official service.
        const hadBrowserCookies = Boolean(normalizeCookieHeader(proxyHeaders.cookie).trim());
        proxyHeaders.cookie = hadBrowserCookies ? buildRelayCookieHeader("") : "";
        if (proxyHeaders["x-csrf-token"] !== getRelayCookieValue(csrfRelayCookieName)) delete proxyHeaders["x-csrf-token"];
        if (insforgeBase !== DEFAULT_BASE_URL && proxyHeaders.authorization && !callerInstance) {
          json(res, { code: "instance_changed", error: "Reload the local dashboard before using a custom backend session." }, 409);
          return true;
        }
        proxyHeaders.apikey = runtime.anonKey;
        const hasClientCookie = normalizeCookieHeader(proxyHeaders["cookie"]).trim().length > 0;
        const hasCsrfHeader = typeof proxyHeaders["x-csrf-token"] === "string" && proxyHeaders["x-csrf-token"].trim().length > 0;
        const relayCsrfToken = getRelayCookieValue(csrfRelayCookieName);
        const relayRefreshToken = getRelayCookieValue("insforge_refresh_token", { decode: true });
        // A cookie-less client (fresh WebView after an app update/restart) has no
        // browser session to pair a CSRF token with — the persisted refresh token
        // replayed through the mobile flow is the only viable recovery. The relay
        // csrf token must NOT force the cookie/csrf path here: background mobile
        // rotations (cloud-account.js) can leave it stale, and a stale csrf turns
        // recovery into 403 Invalid CSRF and signs the user out.
        const shouldUseRelayRefreshFallback =
          p === "/api/auth/refresh" && !hasClientCookie && relayRefreshToken;
        if (p === "/api/auth/refresh" && relayCsrfToken && !shouldUseRelayRefreshFallback) {
          proxyHeaders["x-csrf-token"] = relayCsrfToken;
        }
        const hasEffectiveCsrfHeader =
          hasCsrfHeader ||
          (typeof proxyHeaders["x-csrf-token"] === "string" && proxyHeaders["x-csrf-token"].trim().length > 0);
        let shouldInjectRelayCookies =
          p !== "/api/auth/refresh" || hasClientCookie || hasEffectiveCsrfHeader;
        if (shouldUseRelayRefreshFallback) {
          shouldInjectRelayCookies = false;
        }

        // Inject relay cookies so WebView benefits from browser's login session.
        // Refresh requests need either a browser cookie or an explicit CSRF token;
        // otherwise replaying a stale persisted refresh cookie just manufactures
        // Invalid CSRF errors on startup.
        const originalCookieHeader = normalizeCookieHeader(proxyHeaders["cookie"]);
        const mergedCookie = shouldInjectRelayCookies
          ? buildRelayCookieHeader(originalCookieHeader, {
              relayPrecedenceNames: p === "/api/auth/refresh"
                ? [csrfRelayCookieName, "insforge_refresh_token"]
                : [],
            })
          : originalCookieHeader;
        const injectedRelayCookies =
          shouldInjectRelayCookies && relayCookies.size > 0 && mergedCookie !== originalCookieHeader;
        if (mergedCookie) proxyHeaders["cookie"] = mergedCookie;
        else delete proxyHeaders["cookie"];

        const bodyChunks = [];
        for await (const chunk of req) bodyChunks.push(chunk);
        let proxyBody = bodyChunks.length > 0 ? Buffer.concat(bodyChunks) : undefined;
        let effectiveTargetUrl = targetUrl;
        if (shouldUseRelayRefreshFallback) {
          effectiveTargetUrl = `${insforgeBase.replace(/\/$/, "")}/api/auth/refresh?client_type=mobile`;
          proxyHeaders["content-type"] = "application/json";
          delete proxyHeaders["content-length"];
          proxyBody = Buffer.from(JSON.stringify({ refresh_token: relayRefreshToken }), "utf8");
        }
        // instanceFetch：实例用自签 CA 时自动从 /ca.crt 引导并缓存，不再依赖
        // 进程启动环境里的 NODE_EXTRA_CA_CERTS（2026-11-13 登录事故）。
        let proxyRes = await instanceFetch(effectiveTargetUrl, {
          method: req.method || "GET",
          headers: proxyHeaders,
          body: proxyBody,
          credentials: "include",
          redirect: "manual",
        }, { baseUrl: insforgeBase });
        let resBody = Buffer.from(await proxyRes.arrayBuffer());

        // Stale-CSRF rescue: 403 Invalid CSRF on refresh does NOT mean the
        // session is dead — background mobile rotations (cloud-account.js) can
        // desync the relayed csrf from a still-valid refresh token. Replay the
        // persisted refresh token through the csrf-free mobile flow before
        // letting the client sign out.
        const isStaleCsrf403 =
          p === "/api/auth/refresh"
          && proxyRes.status === 403
          && /invalid csrf token/i.test(resBody.toString("utf8"));
        if (isStaleCsrf403 && relayRefreshToken && !shouldUseRelayRefreshFallback) {
          const rescueHeaders = { ...proxyHeaders, "content-type": "application/json" };
          delete rescueHeaders["cookie"];
          delete rescueHeaders["x-csrf-token"];
          delete rescueHeaders["content-length"];
          const rescueRes = await instanceFetch(
            `${insforgeBase.replace(/\/$/, "")}/api/auth/refresh?client_type=mobile`,
            {
              method: "POST",
              headers: rescueHeaders,
              body: JSON.stringify({ refresh_token: relayRefreshToken }),
              credentials: "include",
              redirect: "manual",
            },
            { baseUrl: insforgeBase },
          );
          if (rescueRes.ok) {
            proxyRes = rescueRes;
            resBody = Buffer.from(await rescueRes.arrayBuffer());
          }
        }

        const latestRuntime = getRuntime();
        if (latestRuntime.configurationError || latestRuntime.baseUrl !== runtime.baseUrl || latestRuntime.anonKey !== runtime.anonKey) {
          json(res, { code: "instance_changed", error: "The configured backend changed during authentication. Reload and sign in again." }, 409);
          return true;
        }
        // Error responses must not mutate relay state: a 403's deletion
        // set-cookie (insforge_refresh_token=; Expires=1970) would otherwise
        // destroy a still-valid persisted session.
        if ((p === "/api/auth/refresh" || p === "/api/auth/logout") &&
            authSessionAtStart !== getCloudAccountSessionGeneration()) {
          json(res, { error: "Account session changed", code: "auth_session_changed" }, 409);
          return true;
        }
        const allowRelayCapture = proxyRes.status < 400;
        const responseHeaders = [...proxyRes.headers.entries()]
          .filter(([k]) => !["transfer-encoding", "connection"].includes(k.toLowerCase()))
          .map(([k, v]) => {
            if (k.toLowerCase() === "set-cookie") {
              const rewritten = v.replace(/;\s*[Dd]omain=[^;]*/g, "; Domain=localhost");
              if (allowRelayCapture) {
                captureSetCookies(rewritten, { sessionChanged: p !== "/api/auth/refresh" });
              }
              return [k, rewritten];
            }
            return [k, v];
          });
        res.writeHead(proxyRes.status, Object.fromEntries(responseHeaders));
        if (proxyRes.status >= 200 && proxyRes.status < 300) {
          if (p === "/api/auth/logout") {
            clearRelayCookies("sign out");
          } else {
            captureAuthTokensFromBody(resBody, proxyRes.headers.get("content-type"), {
              newLogin: p !== "/api/auth/refresh", sourceFingerprint: fingerprintFor(runtime),
            });
          }
        }
        if (
          isStaleCsrf403
          && proxyRes.status === 403
          && injectedRelayCookies
          && !hasClientCookie
        ) {
          clearRelayCookies("stale refresh cookie without local CSRF context");
        }
        res.end(resBody);
      } catch (e) {
        // 把底层原因（TLS/连接/代理）带出来：只显示 "fetch failed" 时无法定位，
        // 2026-11-13 的登录事故就是被这一行掩盖的。
        const cause = e && e.cause ? e.cause.code || e.cause.message || String(e.cause) : "";
        json(res, { code: "auth_proxy_failed", error: `Auth proxy error: ${e?.message || e}${cause ? ` (${cause})` : ""}` }, 502);
      }
      return true;
    }

    // --- ip-check proxy: reverse-proxy ip.net.coffee (issue #81) ---
    // Lock-down: GET/HEAD only, restricted path prefixes, do not forward
    // browser credentials or fingerprintable headers. Without these limits
    // /proxy/ipcheck is an open reverse-proxy any local process can abuse
    // (exfiltrate dashboard cookies, anonymously POST through user IP).
    if (p.startsWith(`${IP_CHECK_PROXY_PREFIX}/`) || p === IP_CHECK_PROXY_PREFIX) {
      const method = String(req.method || "GET").toUpperCase();
      if (method !== "GET" && method !== "HEAD") {
        json(res, { error: "Method Not Allowed" }, 405);
        return true;
      }
      const targetPath = p === IP_CHECK_PROXY_PREFIX
        ? "/"
        : p.slice(IP_CHECK_PROXY_PREFIX.length) || "/";
      const ALLOWED_PREFIXES = [
        "/api/geoip/",
        "/api/geoip-batch",
        "/api/iprisk/",
        "/api/dns/result/",
        "/claude/status.json",
        "/favicons/",
        "/ip/",
      ];
      if (!ALLOWED_PREFIXES.some((prefix) => targetPath.startsWith(prefix))) {
        json(res, { error: "Path not allowed" }, 403);
        return true;
      }
      const targetUrl = `${IP_CHECK_TARGET}${targetPath}${url.search || ""}`;
      try {
        // Whitelist forwarded headers — no cookies, no auth, no fingerprintable
        // identity. Only what the upstream needs to negotiate content. Do not
        // set `host` explicitly: undici derives it from the URL, and some
        // versions reject a manual host header on fetch() (same forbidden-
        // header family that broke /api/auth/* in 5/13).
        const proxyHeaders = {
          accept: req.headers["accept"] || "*/*",
          "accept-language": req.headers["accept-language"] || "en",
          "accept-encoding": req.headers["accept-encoding"] || "gzip",
          "user-agent": "TokenTracker/IPCheck (local-first fork)",
          referer: `${IP_CHECK_TARGET}${targetPath}`,
        };

        const proxyRes = await fetch(targetUrl, {
          method,
          headers: proxyHeaders,
          redirect: "manual",
        });

        const stripped = new Set([
          "transfer-encoding",
          "connection",
          "content-length",
          "content-encoding",
          "x-frame-options",
          "content-security-policy",
          "cross-origin-opener-policy",
          "cross-origin-embedder-policy",
          "cross-origin-resource-policy",
        ]);
        const responseHeaders = [...proxyRes.headers.entries()].filter(
          ([k]) => !stripped.has(k.toLowerCase()),
        );

        const resBody = Buffer.from(await proxyRes.arrayBuffer());
        res.writeHead(proxyRes.status, Object.fromEntries(responseHeaders));
        res.end(resBody);
      } catch (e) {
        json(res, { error: `IP check proxy error: ${e?.message || e}` }, 502);
      }
      return true;
    }

    // --- avatar proxy: fetch third-party avatars server-side ---
    // Why: WKWebView in TokenTrackerBar fails to load some users' Google /
    // GitHub avatars directly (network-stack / proxy / TLS quirks vary by
    // environment), even when the same URL renders fine in Safari. Proxying
    // through Node's fetch — which honors system proxy + cookies-of-none —
    // produces a same-origin <img> the WKWebView always accepts.
    // Lock-down: GET only; host allowlist of well-known avatar CDNs (no open
    // proxy); strip cookies/auth; small in-memory cache.
    if (p === "/api/avatar-proxy") {
      const method = String(req.method || "GET").toUpperCase();
      if (method !== "GET" && method !== "HEAD") {
        json(res, { error: "Method Not Allowed" }, 405);
        return true;
      }
      const target = url.searchParams.get("url");
      if (!target) {
        json(res, { error: "Missing url" }, 400);
        return true;
      }
      let parsed;
      try {
        parsed = new URL(target);
      } catch {
        json(res, { error: "Invalid url" }, 400);
        return true;
      }
      if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
        json(res, { error: "Only http(s) allowed" }, 400);
        return true;
      }
      const AVATAR_HOST_ALLOWLIST = [
        "lh3.googleusercontent.com",
        "lh4.googleusercontent.com",
        "lh5.googleusercontent.com",
        "lh6.googleusercontent.com",
        "avatars.githubusercontent.com",
        "secure.gravatar.com",
        "www.gravatar.com",
        "gravatar.com",
        "cdn.discordapp.com",
        "pbs.twimg.com",
        "abs.twimg.com",
        "api.dicebear.com",
      ];
      const hostOk = AVATAR_HOST_ALLOWLIST.some(
        (h) => parsed.hostname === h || parsed.hostname.endsWith(`.${h}`),
      );
      if (!hostOk) {
        json(res, { error: "Host not allowed" }, 403);
        return true;
      }

      const cacheKey = parsed.toString();
      const now = Date.now();
      const cached = avatarProxyCache.get(cacheKey);
      if (cached && now - cached.fetchedAt < AVATAR_PROXY_TTL_MS) {
        res.writeHead(200, {
          "Content-Type": cached.contentType,
          "Cache-Control": "public, max-age=3600",
          "X-Avatar-Cache": "HIT",
        });
        res.end(method === "HEAD" ? undefined : cached.body);
        return true;
      }

      try {
        const upstream = await fetch(cacheKey, {
          method,
          redirect: "follow",
          headers: {
            accept: req.headers["accept"] || "image/*",
            "accept-language": req.headers["accept-language"] || "en",
            "user-agent": "TokenTracker/AvatarProxy (local-first fork)",
          },
        });
        if (!upstream.ok) {
          json(res, { error: `Upstream ${upstream.status}` }, upstream.status);
          return true;
        }
        const contentType = upstream.headers.get("content-type") || "image/png";
        if (!contentType.toLowerCase().startsWith("image/")) {
          json(res, { error: "Not an image" }, 415);
          return true;
        }
        const body = Buffer.from(await upstream.arrayBuffer());
        if (body.length <= AVATAR_PROXY_MAX_BYTES) {
          // Simple LRU: drop oldest if over capacity.
          if (avatarProxyCache.size >= AVATAR_PROXY_MAX_ENTRIES) {
            const oldestKey = avatarProxyCache.keys().next().value;
            if (oldestKey) avatarProxyCache.delete(oldestKey);
          }
          avatarProxyCache.set(cacheKey, { body, contentType, fetchedAt: now });
        }
        res.writeHead(200, {
          "Content-Type": contentType,
          "Cache-Control": "public, max-age=3600",
          "X-Avatar-Cache": "MISS",
        });
        res.end(method === "HEAD" ? undefined : body);
      } catch (e) {
        json(res, { error: `Avatar proxy error: ${e?.message || e}` }, 502);
      }
      return true;
    }

    // The browser supplies its current JWT only to prove ownership upstream.
    // Uploads use this server-held binding, never a caller's opaque device token.
    if (p === "/functions/tokentracker-cloud-session") {
      if (String(req.method).toUpperCase() !== "POST") { json(res, { error: "Method Not Allowed" }, 405); return true; }
      if (!isAuthorizedLocalMutation(req)) { json(res, { error: "Unauthorized" }, 401); return true; }
      try {
        const body = await readJsonBody(req);
        assertInsforgeRuntime(getRuntime());
        if (body.clear === true) {
          if (body.session_id && body.session_id === localCloudSession?.id) clearLocalSyncDeviceTokenCache();
          json(res, { ok: true }); return true;
        }
        if (!getCloudSyncPref()) { json(res, { code: "CLOUD_SYNC_DISABLED" }, 409); return true; }
        const accessToken = String(req.headers.authorization || "").replace(/^Bearer /i, "").trim();
        const ownerId = typeof body.expectedOwnerId === "string" ? body.expectedOwnerId.trim() : "";
        if (!accessToken || !ownerId) { json(res, { code: "auth_required" }, 401); return true; }
        const baseUrl = resolveAllowedInsforgeBaseUrl(body.insforgeBaseUrl || getRuntime().baseUrl, getRuntime());
        if (!baseUrl) { json(res, { error: "Unsupported insforgeBaseUrl override" }, 400); return true; }
        const sameCloudBinding = localCloudSession?.ownerId === ownerId &&
          normalizeInstanceBaseUrl(localCloudSession.baseUrl) === normalizeInstanceBaseUrl(baseUrl);
        if ((localCloudSession && !sameCloudBinding) ||
            (localSyncDeviceTokenUserId && localSyncDeviceTokenUserId !== ownerId)) {
          clearLocalSyncDeviceTokenCache();
        }
        const generation = localCloudGeneration;
        await Promise.all([...activeCloudSyncs].map(controller => controller.done).filter(Boolean));
        const issued = await issueDeviceTokenForLocalSync(qp, { baseUrl, accessToken, expectedOwnerId: ownerId, returnSession: true });
        if (generation !== localCloudGeneration) { json(res, { code: "auth_session_changed" }, 409); return true; }
        if (!issued?.token || !issued.deviceId) { json(res, { code: "auth_rejected" }, 401); return true; }
        localCloudSession = { id: crypto.randomUUID(), ownerId, baseUrl, generation, token: issued.token };
        json(res, { session_id: localCloudSession.id, device_id: issued.deviceId, created_at: issued.issuedAt });
      } catch (error) { json(res, { error: error.message, code: error.code || null, recovery_url: error.recoveryUrl || null }, error.status || 502); }
      return true;
    }

    if (p === "/functions/tokentracker-cloud-usage-reset") {
      if (!isAuthorizedLocalMutation(req) || req.headers["sec-fetch-site"] === "cross-site") { json(res, { error: "Unauthorized" }, 401); return true; }
      try {
        if (String(req.method).toUpperCase() === "GET") {
          json(res, { pending: Boolean(readCloudUsageReset(trackerDataDir)) }); return true;
        }
        if (String(req.method).toUpperCase() !== "POST") { json(res, { error: "Method Not Allowed" }, 405); return true; }
        const body = await readJsonBody(req);
        const session = localCloudSession;
        if (!getCloudSyncPref() || !session || body.cloudSessionId !== session.id || body.expectedOwnerId !== session.ownerId) {
          json(res, { code: "auth_session_changed" }, 409); return true;
        }
        const metadata = localSyncDeviceMetadata.get(session.token);
        const accessToken = String(req.headers.authorization || "").replace(/^Bearer /i, "").trim();
        const runtime = assertInsforgeRuntime(getRuntime());
        let claims;
        try { claims = JSON.parse(Buffer.from(accessToken.split(".")[1], "base64url").toString("utf8")); } catch { /* rejected below */ }
        if (claims?.sub !== session.ownerId || !Number.isFinite(claims?.exp) || claims.exp * 1000 <= Date.now()) {
          json(res, { code: "auth_required" }, 401); return true;
        }
        const isCurrent = () => getCloudSyncPref() && localCloudSession === session && session.generation === localCloudGeneration &&
          claims.exp * 1000 > Date.now() && getRuntime().baseUrl === session.baseUrl;
        const result = await resetCloudDeviceUsage({ trackerDir: trackerDataDir, ownerId: session.ownerId,
          deviceId: metadata?.deviceId, baseUrl: session.baseUrl, anonKey: runtime.anonKey, accessToken, isCurrent });
        if (!isCurrent()) { json(res, { code: "auth_session_changed" }, 409); return true; }
        clearLocalSyncDeviceTokenCache();
        invalidateAfterAccountUpload();
        invalidateCloudAccountPayloadCache();
        json(res, { ...result, pending: true });
      } catch (error) { json(res, { error: error.code || "cloud_usage_reset_failed", code: error.code || null }, error.status || 502); }
      return true;
    }

    // --- local-sync (POST) ---
    if (p === "/functions/tokentracker-local-sync") {
      if (String(req.method || "GET").toUpperCase() !== "POST") {
        json(res, { ok: false, error: "Method Not Allowed" }, 405);
        return true;
      }
      if (!isAuthorizedLocalMutation(req)) {
        json(res, { ok: false, error: "Unauthorized" }, 401);
        return true;
      }
      try {
        let body = {};
        try {
          body = await readJsonBody(req);
        } catch {
          body = {};
        }
        const currentRuntime = getRuntime();
        if (body.drain === true || body.cloudSessionId || body.insforgeBaseUrl || body.expectedOwnerId) assertInsforgeRuntime(currentRuntime);
        const extraEnv = { TOKENTRACKER_CLOUD_RECHECK: "0", TOKENTRACKER_INSFORGE_BASE_URL: currentRuntime.baseUrl, TOKENTRACKER_INSFORGE_ANON_KEY: currentRuntime.anonKey || "" };
        const drain = body.drain === true;
        // A user action after membership/resume may probe the server again.
        // The server still enforces membership, paused slots and its deadline.
        if (drain && body.recheckCloudAccess === true && body.auto !== true) {
          extraEnv.TOKENTRACKER_CLOUD_RECHECK = "1";
        }
        // Native Sync Now combines an incremental background scan with a full
        // cloud drain. A plain {drain:true} request remains an exhaustive sync.
        const auto = body.auto === true;
        const background =
          auto && (body.background === true || body.lightweight === true);
        // The local server is the trust boundary for cloud-sync preferences.
        // A persisted device token must not let a native background request
        // upload after the user has explicitly disabled cloud sync.
        const publishAccount =
          background && body.publishAccount === true && getCloudSyncPref();
        const reportCloudReceipt = publishAccount && body.reportCloudReceipt === true;
        const allLocalSources = background && body.allLocalSources === true;
        if (background) {
          const holder = await inspectLock(path.join(path.dirname(qp), "sync.lock"));
          if (holder.exists && holder.alive) {
            json(res, {
              ok: true,
              deferred: true,
              pending: true,
              code: "SYNC_BUSY",
              error: "another sync is already running; this request will be covered by it",
            }, 202);
            return true;
          }
        }
        if (background && body.nativeOnlyWsl === true) {
          extraEnv.TOKENTRACKER_WSL_MODE = "native-only";
        }
        if (body.deviceToken != null && !background) {
          json(res, { ok: false, error: "Use the current cloud session", code: getCloudSyncPref() ? "auth_session_required" : "CLOUD_SYNC_DISABLED" }, 409);
          return true;
        }
        const browserSession = body.cloudSessionId ? localCloudSession : null;
        if (body.cloudSessionId === "" || (body.expectedOwnerId && !body.cloudSessionId)) { json(res, { ok: false, code: "auth_session_required" }, 409); return true; }
        if (body.cloudSessionId && (!browserSession || body.cloudSessionId !== browserSession.id ||
            body.expectedOwnerId !== browserSession.ownerId || browserSession.generation !== localCloudGeneration || !getCloudSyncPref())) {
          json(res, { ok: false, code: "auth_session_changed" }, 409); return true;
        }
        if (browserSession) extraEnv.TOKENTRACKER_DEVICE_TOKEN = browserSession.token;
        let localSyncBaseUrl = null;
        if (body.insforgeBaseUrl != null) {
          const allowedBaseUrl = resolveAllowedInsforgeBaseUrl(body.insforgeBaseUrl, getRuntime());
          if (!allowedBaseUrl) {
            json(res, { ok: false, error: "Unsupported insforgeBaseUrl override" }, 400);
            return true;
          }
          extraEnv.TOKENTRACKER_INSFORGE_BASE_URL = allowedBaseUrl;
          localSyncBaseUrl = allowedBaseUrl;
        }
        if (browserSession) {
          extraEnv.TOKENTRACKER_INSFORGE_BASE_URL = browserSession.baseUrl;
          localSyncBaseUrl = browserSession.baseUrl;
        }
        const uploadGeneration = localCloudGeneration;
        if ((!background || publishAccount) &&
            !extraEnv.TOKENTRACKER_DEVICE_TOKEN &&
            getCloudSyncPref() &&
            getRefreshTokenForCloud()) {
          let issuedToken = null;
          const issuerSessionAtStart = getCloudAccountSessionGeneration();
          const issuerCloudPrefAtStart = cloudSyncPrefGeneration;
          try {
            issuedToken = await issueDeviceTokenForLocalSync(qp, {
              baseUrl: localSyncBaseUrl,
              expectedOwnerId: localCloudSession?.ownerId,
              requireDeviceId: reportCloudReceipt,
            });
          } catch (e) {
            if (e?.code?.startsWith("cloud_") || e?.code === "auth_owner_mismatch") throw e;
            if (getRuntime().debug) {
              console.warn("[LocalAPI] local sync device token issue failed:", formatUploadError(e));
            }
          }
          if (issuerSessionAtStart !== getCloudAccountSessionGeneration()) {
            json(res, { ok: false, error: "Account session changed", code: "auth_session_changed" }, 409);
            return true;
          }
          if (!getCloudSyncPref() || issuerCloudPrefAtStart !== cloudSyncPrefGeneration) {
            json(res, { ok: false, error: "Cloud sync preference changed", code: "CLOUD_SYNC_CHANGED" }, 409);
            return true;
          }
          if (!issuedToken) {
            if (drain) {
              json(res, { ok: false, error: "Unable to issue cloud device token for local sync" }, 502);
              return true;
            }
          } else {
            extraEnv.TOKENTRACKER_DEVICE_TOKEN = issuedToken;
          }
        }
        if (extraEnv.TOKENTRACKER_DEVICE_TOKEN && uploadGeneration !== localCloudGeneration) {
          json(res, { ok: false, code: "auth_session_changed" }, 409); return true;
        }
        if (extraEnv.TOKENTRACKER_DEVICE_TOKEN) {
          const metadata = localSyncDeviceMetadata.get(extraEnv.TOKENTRACKER_DEVICE_TOKEN);
          if (metadata?.deviceId) extraEnv.TOKENTRACKER_CLOUD_DEVICE_ID = metadata.deviceId;
        }
        await Promise.all([...activeCloudSyncs].filter(controller => controller.signal.aborted).map(controller => controller.done).filter(Boolean));
        if (extraEnv.TOKENTRACKER_DEVICE_TOKEN && uploadGeneration !== localCloudGeneration) throw Object.assign(new Error("Account session changed"), { code: "auth_session_changed", status: 409 });
        if (extraEnv.TOKENTRACKER_DEVICE_TOKEN && localSyncDeviceTokenUserId) {
          const uploadBaseUrl = localSyncBaseUrl || getRuntime().baseUrl;
          const reset = readCloudUsageReset(trackerDataDir);
          if (reset && (reset.ownerId !== localSyncDeviceTokenUserId || reset.baseUrl.replace(/\/$/, "") !== uploadBaseUrl.replace(/\/$/, "") ||
              (extraEnv.TOKENTRACKER_CLOUD_DEVICE_ID && reset.deviceId !== extraEnv.TOKENTRACKER_CLOUD_DEVICE_ID))) {
            json(res, { ok: false, code: "cloud_usage_reset_owner_changed" }, 409); return true;
          }
          const binding = JSON.stringify({ ownerId: localSyncDeviceTokenUserId, baseUrl: uploadBaseUrl });
          const ownerPath = path.join(path.dirname(qp), "cloud-upload-owner.json");
          let previous = "";
          try { previous = fs.readFileSync(ownerPath, "utf8"); } catch { /* an unbound legacy cursor cannot prove its previous owner */ }
          if (previous !== binding) {
            fs.writeFileSync(path.join(path.dirname(qp), "queue.state.json"), JSON.stringify({ offset: 0, updatedAt: new Date().toISOString() }), { mode: 0o600 });
            try { fs.unlinkSync(path.join(path.dirname(qp), "upload.throttle.json")); } catch { /* no cooldown yet */ }
          }
          fs.writeFileSync(ownerPath, binding, { mode: 0o600 });
        }
        const controller = new AbortController();
        if (extraEnv.TOKENTRACKER_DEVICE_TOKEN) activeCloudSyncs.add(controller);
        const syncStartedAt = Date.now();
        if (localSyncDeviceTokenUserId) extraEnv.TOKENTRACKER_CLOUD_OWNER_ID = localSyncDeviceTokenUserId;
        const nativeUpload = reportCloudReceipt && !browserSession && extraEnv.TOKENTRACKER_DEVICE_TOKEN &&
          extraEnv.TOKENTRACKER_CLOUD_OWNER_ID && extraEnv.TOKENTRACKER_CLOUD_DEVICE_ID ? {
            ownerId: extraEnv.TOKENTRACKER_CLOUD_OWNER_ID,
            baseUrl: extraEnv.TOKENTRACKER_INSFORGE_BASE_URL.replace(/\/+$/, ""),
            deviceId: extraEnv.TOKENTRACKER_CLOUD_DEVICE_ID,
            startedAtMs: syncStartedAt,
          } : null;
        extraEnv.TOKENTRACKER_LOCAL_SYNC_ATTEMPT_ID = crypto.randomUUID();
        const syncPromise = runSyncCommand(extraEnv, {
          signal: controller.signal,
          trackerDataDir: isolatedTrackerDataDir,
          syncContext,
          drain,
          auto,
          background,
          publishAccount,
          allLocalSources,
          waitForLock:
            !drain && !background && Boolean(extraEnv.TOKENTRACKER_DEVICE_TOKEN),
        });
        controller.done = syncPromise.catch(() => {});
        const result = await syncPromise.catch((error) => {
          if (uploadGeneration !== localCloudGeneration) throw Object.assign(new Error("Account session changed"), { code: "auth_session_changed", status: 409 });
          const failure = currentCloudUploadFailure(syncStartedAt, { backoff: auto && drain, deviceToken: extraEnv.TOKENTRACKER_DEVICE_TOKEN, attemptId: extraEnv.TOKENTRACKER_LOCAL_SYNC_ATTEMPT_ID });
          if (failure) Object.assign(error, failure);
          throw error;
        }).finally(() => activeCloudSyncs.delete(controller));
        if (extraEnv.TOKENTRACKER_DEVICE_TOKEN && uploadGeneration !== localCloudGeneration) throw Object.assign(new Error("Account session changed"), { code: "auth_session_changed", status: 409 });
        const failure = currentCloudUploadFailure(syncStartedAt, { deviceToken: extraEnv.TOKENTRACKER_DEVICE_TOKEN, attemptId: extraEnv.TOKENTRACKER_LOCAL_SYNC_ATTEMPT_ID });
        if (failure) throw Object.assign(new Error("Cloud upload failed"), failure);
        invalidateAfterAccountUpload();
        if (drain) invalidateCloudAccountPayloadCache();
        try {
          const { resetUsageLimitsCache } = require("./usage-limits");
          resetUsageLimitsCache();
        } catch (_e) {
          // ignore if module load fails
        }
        let cloudAccess = { uploaded: false, pending: true };
        try {
          const state = JSON.parse(fs.readFileSync(path.join(path.dirname(qp), "upload.throttle.json"), "utf8"));
          if (state.nextAllowedAtMs) cloudAccess.next_allowed_at = new Date(state.nextAllowedAtMs).toISOString();
          cloudAccess.uploaded = state.lastSuccessAttemptId === extraEnv.TOKENTRACKER_LOCAL_SYNC_ATTEMPT_ID &&
            Number(state.lastSuccessMs || 0) >= syncStartedAt;
          const queueState = JSON.parse(fs.readFileSync(path.join(path.dirname(qp), "queue.state.json"), "utf8"));
          cloudAccess.pending = fs.statSync(qp).size > Number(queueState.offset || 0);
        } catch { /* no upload has been attempted yet */ }
        const cloudReceipt = nativeUpload && cloudAccess.uploaded && !cloudAccess.pending ? nativeUpload : null;
        json(res, { ok: true, ...result, ...cloudAccess, ...(cloudReceipt ? { cloud_receipt: cloudReceipt } : {}) });
      } catch (e) {
        if (e?.code === "SYNC_BUSY") {
          json(res, {
            ok: true,
            deferred: true,
            pending: true,
            code: "SYNC_BUSY",
            error: "another sync is already running; this request will be covered by it",
            stdout: e?.stdout || "",
            stderr: e?.stderr || "",
          }, 202);
          return true;
        }
        json(res, { ok: false, error: e?.message, code: e?.code ?? null, recovery_url: e?.recoveryUrl ?? null, next_allowed_at: e?.nextAllowedAt ?? null, retry_after_seconds: e?.retryAfterMs ? Math.ceil(e.retryAfterMs / 1000) : null, stdout: e?.stdout || "", stderr: e?.stderr || "" }, e?.status || 500);
      }
      return true;
    }

    // --- wrapped (year-end summary, à la Spotify Wrapped) ---
    if (p === "/functions/tokentracker-wrapped") {
      const yearParam = url.searchParams.get("year");
      const year = yearParam ? Number(yearParam) : null;
      const { rows, scope, excludedSources } = await scopedRowsForUrl(url);
      const { aggregateWrapped } = require("./wrapped-aggregator");
      // W03-D: the official supplement is normal CODEX consumption and belongs
      // in Wrapped exactly once; local `openai` projection rows are excluded by
      // scopedRowsForUrl, so append the ledger-derived supplement rows here.
      const wrappedSupplementScope = officialSupplementScopeFor(scope);
      let wrappedRows = rows;
      let wrappedSupplementMeta = null;
      if (wrappedSupplementScope && wrappedSupplementScope.days instanceof Map && wrappedSupplementScope.days.size > 0) {
        const timeZoneContext = getTimeZoneContext(url);
        wrappedSupplementScope.costPlan = officialSupplementCostPlan({ supplementScope: wrappedSupplementScope, rows, timeZoneContext });
        const supplementRows = officialSupplementRowsForWrapped(wrappedSupplementScope);
        wrappedRows = rows.concat(supplementRows);
        wrappedSupplementMeta = {
          tokens: supplementRows.reduce((sum, r) => sum + (Number(r.total_tokens) || 0), 0),
          days: supplementRows.length,
          included_in: "codex",
        };
      }
      const summary = aggregateWrapped(wrappedRows, year ? { year } : {});
      json(res, { scope, excluded_sources: excludedSources, trae_estimate_applied: true, ...(wrappedSupplementMeta ? { official_supplement: wrappedSupplementMeta } : {}), ...summary });
      return true;
    }

    if (p === "/functions/tokentracker-perks-checkin") {
      if (req.method === "POST" && !isAuthorizedLocalMutation(req)) {
        json(res, { error: "Local authorization required" }, 403);
        return true;
      }
      return handleDailyCheckin(req, res, url);
    }

    if (p === "/functions/tokentracker-welfare") {
      if (req.method === "POST" && !isAuthorizedLocalMutation(req)) {
        json(res, { error: "Local authorization required" }, 403);
        return true;
      }
      return handleWelfare(req, res, url);
    }

    if (p === "/functions/tokentracker-funding") {
      if (req.method === "POST" && !isAuthorizedLocalMutation(req)) {
        json(res, { error: "Local authorization required" }, 403);
        return true;
      }
      return handleFunding(req, res, url);
    }

    if (p === "/functions/tokentracker-nectarlet") {
      return handleOverview({
        req, res, url, json, hasAllowedLoopbackOrigin, getTimeZoneContext, rowDayKey,
        rowHour: (row, context) => resolveZonedEntry(row.hour_start, context)?.parts.hour ?? null,
        signature: () => queueFileSignature(qp),
        readRows: (query) => scopedQueueRows(qp, query, { includeJoycode: includeJoycodeRows, strict: true }),
        revision: getPricingRevision,
        priceInfo: getModelPricingInfo,
        reportsCost: hasAuthoritativeRowCost,
        priceRow: (row) => foldTraeRowCost(row, computeRowCost(row)),
        displayModel: (source, model) => source === "qoder" || source === "qoder-cn"
          ? qoderIntlDisplayModel(model) : model,
        readSupplement: ({ scope, rows, timeZoneContext, from, to }) => {
          const supplementScope = officialSupplementScopeFor(scope);
          const supplements = supplementDaysInRange(supplementScope, from, to);
          const plan = supplements.size ? officialSupplementCostPlan({ supplementScope, rows, timeZoneContext }) : null;
          return { supplements, supplementCosts: supplementCostByDay(plan) };
        },
        readConfirmations: () => {
          try { return readConfirmations({ trackerDir: welfareTrackerDir }); } catch { return null; }
        },
      });
    }

    // --- account (cross-device) view proxy for the native popover ---
    // When ?account=1 and the user is signed in with cloud sync on, serve the
    // same cross-device aggregate the dashboard shows; otherwise tag the
    // response (X-TokenTracker-Account-View: 0 plus an
    // X-TokenTracker-Account-Fallback reason) so the popover knows it got local
    // single-machine data and whether that is permanent (signed out / cloud
    // sync off) or transient, and fall through to the local handler below.
    if (url.searchParams.get("account") === "1") {
      const usageSlug = p.startsWith("/functions/") ? p.slice("/functions/".length) : "";
      if (accountSlugFor(usageSlug)) {
        const result = await tryServeAccountView(usageSlug, url, res);
        if (result === "served") return true;
        res.setHeader("X-TokenTracker-Account-View", "0");
        res.setHeader("X-TokenTracker-Account-Fallback", result);
        // Body-level mirror of the fallback headers (see json()): the local
        // handlers below run with this flag set, so their payload says
        // "this is this machine's data, not the account aggregate".
        res.accountViewFallback = result;
      }
    }

    // Gateway evidence is local and non-additive. Never project it through
    // scopedQueueRows, account views, cloud upload or leaderboard statistics.
    if (p === "/functions/tokentracker-gateway-observations") {
      if (!["GET", "HEAD"].includes(String(req.method || "GET").toUpperCase()) ||
          url.searchParams.get("account") === "1") {
        json(res, { available: false, included_in_totals: false }, 405);
        return true;
      }
      try {
        const { readCursorStateSummary } = require("./cursor-store");
        const { gatewayObservationView } = require("./gateway-observations");
        const state = await readCursorStateSummary({ trackerDir: trackerDataDir, strictCurrentGeneration: true });
        if (state?.legacyDrift) throw new Error("Gateway observation snapshot unavailable");
        const tz = getTimeZoneContext(url);
        const from = url.searchParams.get("from") || "";
        const to = url.searchParams.get("to") || "";
        json(res, gatewayObservationView(state?.cursors, (start) => {
          const date = new Date(start);
          if (!Number.isFinite(date.getTime())) return false;
          const day = formatPartsDayKey(getZonedParts(date, tz));
          return (!from || day >= from) && (!to || day <= to);
        }));
      } catch {
        json(res, { available: false, included_in_totals: false, gateways: [] }, 503);
      }
      return true;
    }

    // --- usage-summary ---
    if (p === "/functions/tokentracker-usage-summary") {
      const from = url.searchParams.get("from") || "";
      const to = url.searchParams.get("to") || "";
      const allTime = url.searchParams.get("all_time") === "1";
      const timeZoneContext = getTimeZoneContext(url);
      const { rows, scope, excludedSources } = await scopedRowsForUrl(url);
      const allDaily = await aggregateByDay(rows, timeZoneContext);
      const daily = allDaily.filter((d) => d.day >= from && d.day <= to);
      const totals = daily.reduce(
        (acc, r) => {
          acc.total_tokens += r.total_tokens;
          acc.billable_total_tokens += r.billable_total_tokens;
          acc.total_cost_usd += r.total_cost_usd || 0;
          acc.input_tokens += r.input_tokens;
          acc.output_tokens += r.output_tokens;
          acc.cached_input_tokens += r.cached_input_tokens;
          acc.cache_creation_input_tokens += r.cache_creation_input_tokens;
          acc.reasoning_output_tokens += r.reasoning_output_tokens;
          acc.conversation_count += r.conversation_count;
          return acc;
        },
        { total_tokens: 0, billable_total_tokens: 0, total_cost_usd: 0, input_tokens: 0, output_tokens: 0, cached_input_tokens: 0, cache_creation_input_tokens: 0, reasoning_output_tokens: 0, conversation_count: 0 },
      );
      // Undated history is not part of any day range. Only the explicit
      // all-time total opts into it, and only for the lifetime total below —
      // rolling windows and date rows remain dated evidence only.
      const undatedRows = allTime
        ? rows.filter((row) => row && !row.hour_start && row.date_unknown === true)
        : [];
      const undated = undatedRows.reduce(
        (acc, row) => {
          acc.total_tokens += row.total_tokens || 0;
          acc.billable_total_tokens += row.billable_total_tokens ?? row.total_tokens ?? 0;
          acc.total_cost_usd += computeRowCost(row);
          acc.input_tokens += row.input_tokens || 0;
          acc.output_tokens += row.output_tokens || 0;
          acc.cached_input_tokens += row.cached_input_tokens || 0;
          acc.cache_creation_input_tokens += row.cache_creation_input_tokens || 0;
          acc.reasoning_output_tokens += row.reasoning_output_tokens || 0;
          return acc;
        },
        { total_tokens: 0, billable_total_tokens: 0, total_cost_usd: 0, input_tokens: 0, output_tokens: 0, cached_input_tokens: 0, cache_creation_input_tokens: 0, reasoning_output_tokens: 0, conversation_count_unknown: true },
      );
      if (undated.total_tokens > 0) {
        for (const key of ["total_tokens", "billable_total_tokens", "total_cost_usd", "input_tokens", "output_tokens", "cached_input_tokens", "cache_creation_input_tokens", "reasoning_output_tokens"]) {
          totals[key] += undated[key];
        }
        totals.date_unknown_tokens = undated.total_tokens;
        totals.cost_is_partial = true;
        totals.conversation_count_unknown = true;
      }
      // TT-OAI-V4 W02/W03: add the official-only supplement — usage the local
      // scanner can never see (cloud tasks, other devices, clients such as Dot
      // that draw on the same ChatGPT allowance) — to the cumulative token
      // total. The dashboard hero reads `billable_total_tokens`, so the
      // supplement has to move both counters or the number on screen would
      // stay local-only. It is deliberately NOT added to cost, conversation
      // counts, session rows or model breakdowns: those stay pure local
      // evidence, and the supplement itself never fabricates an event.
      const summarySupplementSnapshot = readOfficialSupplementViewForScope(scope);
      const summarySupplementScope = officialSupplementScopeFor(scope, summarySupplementSnapshot);
      const officialSupplement = officialSupplementForRequest(url, scope, from, to, summarySupplementSnapshot);
      if (officialSupplement && officialSupplement.included && Number(officialSupplement.tokens) > 0) {
        const supplementTokens = Number(officialSupplement.tokens);
        totals.local_total_tokens = totals.total_tokens;
        totals.official_supplement_tokens = supplementTokens;
        totals.total_tokens += supplementTokens;
        totals.billable_total_tokens = Number(totals.billable_total_tokens || 0) + supplementTokens;
        // TT-OAI-V4 W11 (P0 口径纠偏): the supplement is ordinary Codex usage,
        // so its estimated model value has to reach the money column too. Zero
        // is not an acceptable answer; when the estimator has no price evidence
        // the field says so explicitly instead of pretending zero.
        const costPlan = officialSupplementCostPlan({ supplementScope: summarySupplementScope, rows, timeZoneContext });
        const costSummary = summarizeSupplementCost(costPlan, from, to);
        const supplementCost = costSummary ? costSummary.cost_usd : 0;
        if (costSummary && supplementCost > 0) {
          totals.total_cost_usd = Number(totals.total_cost_usd || 0) + supplementCost;
          totals.official_supplement_cost_usd = supplementCost;
          totals.cost_is_estimated = true;
          totals.official_supplement_cost_method = costSummary.method;
          totals.official_supplement_cost_rate_per_million_usd = costSummary.rate_per_million_usd;
        } else {
          totals.official_supplement_cost_state = 'unavailable';
          totals.official_supplement_cost_reason = costPlan?.reason || 'no_cost_plan';
        }
      }
      const totalCost = totals.total_cost_usd;

      const todayParts = getZonedParts(new Date(), timeZoneContext);
      const todayStr = formatPartsDayKey(todayParts) || new Date().toISOString().slice(0, 10);

      const shiftDay = (dayStr, delta) => {
        const d = new Date(`${dayStr}T00:00:00Z`);
        d.setUTCDate(d.getUTCDate() + delta);
        return d.toISOString().slice(0, 10);
      };
      const collectDays = (n) => {
        const out = [];
        for (let i = n - 1; i >= 0; i--) {
          const ds = shiftDay(todayStr, -i);
          const dd = allDaily.find((x) => x.day === ds);
          if (dd) out.push(dd);
        }
        return out;
      };
      const sumDays = (days) =>
        days.reduce((a, r) => {
          a.billable_total_tokens += r.billable_total_tokens;
          a.conversation_count += r.conversation_count;
          return a;
        }, { billable_total_tokens: 0, conversation_count: 0 });

      const l7 = collectDays(7);
      const l30 = collectDays(30);
      const l7t = sumDays(l7);
      const l30t = sumDays(l30);
      const l7fromStr = shiftDay(todayStr, -6);
      const l30fromStr = shiftDay(todayStr, -29);

      // TT-OAI-V4 W07: the 7-day / 30-day tiles used to report local-only
      // usage, which is exactly the contradiction the 整改令 forbids (hero with
      // supplement, rolling window without). Same per-day map, same day basis.
      const supplementScope = summarySupplementScope;
      const l7Supplement = supplementTotalInRange(supplementScope, l7fromStr, todayStr);
      const l30Supplement = supplementTotalInRange(supplementScope, l30fromStr, todayStr);
      const applyRollingSupplement = (bucket, amount) => {
        if (!(amount > 0n)) return;
        bucket.billable_total_tokens += Number(amount);
        bucket.official_supplement_tokens = Number(amount);
      };
      applyRollingSupplement(l7t, l7Supplement);
      applyRollingSupplement(l30t, l30Supplement);
      // Days only the official ledger knows about still count as active usage;
      // leaving them out of the denominator would inflate the daily average.
      const l30OfficialOnlyDays = Array.from(supplementDaysInRange(supplementScope, l30fromStr, todayStr).keys())
        .filter((day) => !allDaily.some((x) => x.day === day)).length;
      const l30ActiveDays = l30.length + l30OfficialOnlyDays;

      json(res, withOptionalStatisticsContract(url, {
        from, to, days: daily.length, scope, excluded_sources: excludedSources,
        totals: { ...totals, total_cost_usd: totalCost.toFixed(6) },
        // Only surfaced when the supplement actually changed the total: a
        // missing/unavailable supplement must leave the payload byte-identical
        // to the pre-V4 response (see official-account-w06-isolation).
        ...(officialSupplement && officialSupplement.included && BigInt(officialSupplement.tokens) > 0n
          ? { official_supplement: officialSupplement }
          : {}),
        ...(undated.total_tokens > 0 ? { undated: { ...undated, total_cost_usd: undated.total_cost_usd.toFixed(6) } } : {}),
        rolling: {
          last_7d: { from: l7fromStr, to: todayStr, active_days: l7.length, totals: l7t },
          last_30d: { from: l30fromStr, to: todayStr, active_days: l30ActiveDays, totals: l30t, avg_per_active_day: l30ActiveDays > 0 ? Math.round(l30t.billable_total_tokens / l30ActiveDays) : 0 },
        },
      }));
      return true;
    }

    // --- usage-daily ---
    if (p === "/functions/tokentracker-usage-daily") {
      return handleDaily({ url, res, json, getTimeZoneContext, scopedRowsForUrl, aggregateByDay, officialSupplementScopeFor, supplementCostPlanFor: officialSupplementCostPlan });
    }

    // --- usage-precision (TT-PRECISION-V1 P03, local only) ---
    // Separate route on purpose: /usage-summary, /usage-daily and the model
    // breakdown are pinned by the frozen E3-D behavioral-parity baseline, so the
    // precision split must not be welded onto those payloads. The numbers here
    // come from the same scoped rows as the summary, so the two always agree on
    // totals; this endpoint only classifies those tokens.
    if (p === "/functions/tokentracker-usage-precision") {
      const from = url.searchParams.get("from") || "";
      const to = url.searchParams.get("to") || "";
      const allTime = url.searchParams.get("all_time") === "1";
      res.setHeader("Cache-Control", "no-store");
      if (url.searchParams.get("account") === "1") {
        // Cloud aggregate: no precision metadata exists upstream (verified), so
        // report the scope instead of inventing a split.
        json(res, {
          available: false,
          from,
          to,
          scope: "cloud",
          cloud_verified: false,
          reason: "cloud_precision_unavailable",
          totals: describeAggregatePrecision({}),
        });
        return true;
      }
      try {
        const timeZoneContext = getTimeZoneContext(url);
        const { rows, scope, excludedSources } = await scopedRowsForUrl(url);
        const report = computeUsagePrecisionReport(rows, {
          from,
          to,
          timeZoneContext,
          allTime,
        });
        json(res, {
          available: true,
          from,
          to,
          all_time: allTime,
          scope,
          excluded_sources: excludedSources,
          ...report,
        });
      } catch (error) {
        console.warn("[local-api] usage precision failed:", error?.message || error);
        json(res, { available: false, error: "Precision report failed" }, 500);
      }
      return true;
    }

    // --- outcomes (opt-in quality-per-dollar / Effective Tokens; sidecar) ---
    // Reads the optional ~/.tokentracker/tracker/outcomes.jsonl sidecar and
    // joins it to the existing token/$ rows at READ time. Returns
    // available:false with empty arrays when the user hasn't opted in, so the
    // dashboard renders exactly as before. This path NEVER reads or writes
    // queue.jsonl's schema or the sync path (see GitHub #229).
    if (p === "/functions/tokentracker-outcomes") {
      const from = url.searchParams.get("from") || "";
      const to = url.searchParams.get("to") || "";
      const {
        readAllOutcomesData,
        computeQualityPerDollar,
      } = require("./outcomes-engine");
      // Refresh the independent metadata-only sidecars before joining. Any
      // scanner failure degrades to the existing manual outcomes file.
      try {
        const { buildSessionAnalytics } = require("./session-analytics");
        const { buildGitOutcomes } = require("./git-outcomes");
        const warming = sessionsWarmupInFlight();
        // Streamed, never readSessionSidecar(): the synchronous whole-file read
        // blocks the event loop for ~4s on a 55MB sidecar, which kills the
        // server mid-fan-out and aborts every concurrent account read.
        const sessions = warming
          ? await readSessionSidecarRows(path.join(path.dirname(qp), "session.queue.jsonl"))
          : await buildSessionAnalytics();
        if (!warming) await buildGitOutcomes(sessions);
      } catch (error) {
        console.error("[outcomes] automatic Git attribution failed:", error?.message || error);
      }
      const outcomes = readAllOutcomesData();
      if (!outcomes.length) {
        json(res, { available: false, from, to, by_model: [], by_tool: [], totals: null });
        return true;
      }
      const { rows, scope, excludedSources } = await scopedRowsForUrl(url);
      const result = computeQualityPerDollar(rows, outcomes, { from, to });
      json(res, { from, to, scope, excluded_sources: excludedSources, trae_estimate_applied: true, ...result });
      return true;
    }

    // --- metadata-only Claude/Codex session efficiency ---
    if (p === "/functions/tokentracker-session-insights") {
      return handleSessionInsights({
          url,
          res,
          json,
          qp,
          sessionsWarmupInFlight,
          readSessionSidecarRows,
          loadSessionQueueRows,
          getTimeZoneContext,
        });
    }

    // --- metadata-only session browser (LOCAL ONLY) ---
    // Unlike session-insights this returns per-session rows that retain the
    // raw session_id + local project path so the dashboard can offer one-click
    // resume. It is intentionally served only from the local API and never
    // proxied to the cloud account view.
    if (p === "/functions/tokentracker-sessions") {
      const from = url.searchParams.get("from") || "";
      const to = url.searchParams.get("to") || "";
      const refresh = ["1", "true"].includes(url.searchParams.get("refresh"));
      const limitParam = parseInt(url.searchParams.get("limit") || "0", 10);
      const limit = Number.isFinite(limitParam) && limitParam > 0 ? Math.min(limitParam, 2000) : 0;
      // This payload contains local paths and resumable session identifiers.
      // The server is loopback-only; additionally prevent browser/proxy caches
      // from retaining the response after the page is closed.
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("X-Content-Type-Options", "nosniff");
      const tzCtx = getTimeZoneContext(url);
      const cacheKey = `${from}|${to}|${limit}|${tzCtx.timeZone || ""}|${tzCtx.offsetMinutes || 0}`;
      const now = Date.now();
      if (
        !refresh &&
        _sessionsCache &&
        now - _sessionsCache.timestamp < SESSIONS_CACHE_TTL_MS &&
        _sessionsCache.key === cacheKey
      ) {
        await require("./sessions-response").writeSessionsResponse(req, res, _sessionsCache.payload);
        return true;
      }

      const buildSessions = async () => {
        const { buildSessionAnalytics, applyQoderSessionUsageEstimates, applyWallClockSpeed } = require("./session-analytics");
        // Streamed during the warm-up window — see readSessionSidecarRows().
        const sessions = sessionsWarmupInFlight()
          ? await readSessionSidecarRows(path.join(path.dirname(qp), "session.queue.jsonl"))
          : await buildSessionAnalytics({ force: refresh });
        applyQoderSessionUsageEstimates(sessions, await loadSessionQueueRows());
        for (const session of sessions) applyWallClockSpeed(session);
        return sessions;
      };
      const { listSessionsForBrowser } = require("./session-analytics");

      // Stale-while-revalidate：缓存未命中时先秒回磁盘上的上一次完整集合
      // （标 stale），后台重建完成后 L1/L2 一起翻新。冷启动（无磁盘缓存）
      // 与显式 refresh=1 保持原同步构建路径。
      const stale = !refresh ? await getSessionsDiskCache().load() : null;
      // Another request can populate L1 while this one awaits the disk read.
      if (!refresh && _sessionsCache?.key === cacheKey && Date.now() - _sessionsCache.timestamp < SESSIONS_CACHE_TTL_MS) {
        await require("./sessions-response").writeSessionsResponse(req, res, _sessionsCache.payload);
        return true;
      }
      if (stale) {
        const rebuildActive = Boolean(_sessionsRebuildPromise) || sessionsWarmupInFlight();
        let payload;
        if (rebuildActive && _sessionsStaleCache?.key === cacheKey) {
          payload = _sessionsStaleCache.payload;
        } else {
          const result = listSessionsForBrowser(stale.sessions, { from, to, limit, ...tzCtx });
          payload = { from, to, stale: true, asOf: stale.savedAt, ...result };
          _sessionsStaleCache = { key: cacheKey, payload };
        }
        // Start the single-flight rebuild BEFORE awaiting writeSessionsResponse so
        // concurrent requests arriving during the response write coalesce onto the
        // same rebuild and reuse `_sessionsStaleCache` instead of re-listing.
        if (!_sessionsRebuildPromise && !sessionsWarmupInFlight()) {
          _sessionsRebuildPromise = (async () => {
            try {
              await yieldToRequests();
              const sessions = await buildSessions();
              persistSessionsDiskCache(sessions);
              _sessionsCache = {
                key: cacheKey,
                timestamp: Date.now(),
                payload: { from, to, ...listSessionsForBrowser(sessions, { from, to, limit, ...tzCtx }) },
              };
            } catch (error) {
              console.warn("[local-api] session background rebuild failed:", error?.message || error);
            } finally {
              _sessionsStaleCache = null;
              _sessionsRebuildPromise = null;
            }
          })();
        }
        await require("./sessions-response").writeSessionsResponse(req, res, payload);
        return true;
      }

      try {
        // Explicit refresh waits for the older scan before forcing a new one.
        if (_sessionsRebuildPromise) await _sessionsRebuildPromise;
        const sessions = await buildSessions();
        persistSessionsDiskCache(sessions);
        const result = listSessionsForBrowser(sessions, { from, to, limit, ...tzCtx });
        const payload = { from, to, ...result };
        _sessionsStaleCache = null;
        _sessionsCache = {
          key: cacheKey,
          timestamp: Date.now(),
          payload,
        };
        await require("./sessions-response").writeSessionsResponse(req, res, payload);
      } catch (error) {
        // Node fs errors embed the absolute path ("EACCES ... open '/Users/…'").
        // Keep that out of the HTTP body and log it locally instead.
        console.warn("[local-api] session browser failed:", error?.message || error);
        json(res, { available: false, error: "Session browser failed" }, 500);
      }
      return true;
    }

    // --- local usage snapshot transfer (single-machine export/import) ---
    if (p === "/functions/tokentracker-local-usage") {
      // 审计 2026-10-25 P0-2：export 搬运整份队列快照、import 直写队列，是 13 个
      // 写端点里唯一没设防的——补齐与其他突变端点同门槛（令牌 + loopback origin，
      // 跨站一律拒）。dashboard 的备份 UI 本就随请求带令牌，不受影响。
      if (!isAuthorizedLocalMutation(req) || req.headers["sec-fetch-site"] === "cross-site") {
        json(res, { error: "Unauthorized" }, 401);
        return true;
      }
      const transfer = require("./local-usage-transfer");
      res.setHeader("Cache-Control", "no-store");
      try {
        // All transfer calls stream the queue — it outgrew one-shot reads
        // (540MB > Node max string length); see local-usage-transfer.js.
        if (req.method === "GET") {
          json(res, await transfer.describeLocalUsage());
          return true;
        }
        if (req.method !== "POST") {
          json(res, { code: "method_not_allowed", error: "POST required" }, 405);
          return true;
        }
        // Full-backup uploads arrive as application/gzip (whole-queue move);
        // JSON actions keep the small body cap. The action for gzip uploads
        // rides a header because the body is binary, not JSON.
        const isGzipBody = String(req.headers["content-type"] || "").includes("application/gzip");
        const raw = await readBodyLimited(req, isGzipBody ? transfer.FULL_BACKUP_BODY_LIMIT : 6 * 1024 * 1024);
        let action;
        if (isGzipBody) {
          action = String(req.headers["x-tokentracker-backup-action"] || "");
        } else {
          let body = {};
          try {
            body = raw.length ? JSON.parse(raw.toString("utf8")) : {};
          } catch {
            json(res, { code: "invalid_snapshot", error: "Malformed JSON body" }, 400);
            return true;
          }
          action = body?.action;
          if (action === "export") {
            const before = typeof body.before === "string" && body.before ? body.before : undefined;
            json(res, await transfer.buildSnapshot({ before }));
            return true;
          }
          if (action === "preview") {
            json(res, await transfer.previewSnapshot(body.snapshot));
            return true;
          }
          if (action === "import") {
            json(res, await transfer.importSnapshot(body.snapshot, body.token));
            return true;
          }
        }
        if (action === "export_full") {
          // Streams the whole queue as one gzipped backup; response headers go
          // out inside streamFullBackup.
          await transfer.streamFullBackup(res);
          return true;
        }
        if (action === "preview_full") {
          json(res, await transfer.previewFullBackup(raw));
          return true;
        }
        if (action === "import_full") {
          json(res, await transfer.importFullBackup(raw, req.headers["x-tokentracker-import-token"]));
          return true;
        }
        json(res, { code: "unknown_action", error: "Unknown action" }, 400);
      } catch (error) {
        json(res, { code: error?.code || "transfer_failed", error: error?.message || "transfer failed" }, 400);
      }
      return true;
    }

    // --- fixed context overhead audit (counts and estimates only) ---
    if (p === "/functions/tokentracker-context-health") {
      const { computeContextHealth } = require("./context-health");
      json(res, computeContextHealth({ home: os.homedir(), cwd: process.cwd(), env: process.env }));
      return true;
    }

    // --- usage-heatmap ---
    if (p === "/functions/tokentracker-usage-heatmap") {
      const weeks = parseInt(url.searchParams.get("weeks") || "52", 10);
      const timeZoneContext = getTimeZoneContext(url);
      const { rows, scope, excludedSources } = await scopedRowsForUrl(url);
      const daily = await aggregateByDay(rows, timeZoneContext);
      const todayParts = getZonedParts(new Date(), timeZoneContext);
      const todayStr = formatPartsDayKey(todayParts) || new Date().toISOString().slice(0, 10);
      const end = new Date(`${todayStr}T00:00:00Z`);
      const start = new Date(end);
      start.setUTCDate(start.getUTCDate() - weeks * 7 + 1);
      const from = start.toISOString().slice(0, 10);
      const to = end.toISOString().slice(0, 10);
      const byDay = new Map(daily.map((d) => [d.day, d]));
      // TT-OAI-V4 W07: the heatmap is a per-day usage view, so a day whose
      // tokens came from the official ledger has to show up as usage instead of
      // an empty square. The supplement is added on top of the local bucket —
      // it is never written back into `daily`.
      const heatmapSupplementScope = officialSupplementScopeFor(scope);
      const heatmapSupplementByDay = supplementDaysInRange(heatmapSupplementScope, from, to);
      // TT-OAI-V4 W11: a day the official ledger paid for has a value too, so
      // the tooltip and the headline spend include the estimate instead of
      // showing a populated square worth $0.
      const heatmapCostPlan = officialSupplementCostPlan({ supplementScope: heatmapSupplementScope, rows, timeZoneContext });
      const heatmapSupplementCostByDay = supplementCostByDay(heatmapCostPlan);
      const effectiveBillable = (day) => (byDay.get(day)?.billable_total_tokens || 0) + Number(heatmapSupplementByDay.get(day) || 0n);

      const allValues = daily.map((d) => effectiveBillable(d.day)).filter((v) => v > 0);
      for (const [day, amount] of heatmapSupplementByDay) {
        if (!byDay.has(day) && Number(amount) > 0) allValues.push(Number(amount));
      }
      const maxValue = allValues.length > 0 ? Math.max(...allValues) : 0;
      const calcLevel = (v) => {
        if (v <= 0) return 0;
        if (v >= 3_000_000_000) return 7; // Lv7 宇宙奇点 · Singularity
        if (maxValue === 0) return 1;
        const r = v / maxValue;
        if (r <= 0.15) return 1;
        if (r <= 0.35) return 2;
        if (r <= 0.55) return 3;
        if (r <= 0.75) return 4;
        if (r <= 0.90) return 5;
        if (r <= 0.98) return 6;
        return 7;
      };

      // Build cells and group into weeks (array of 7-cell arrays) for the dashboard
      const cells = [];
      const cursor = new Date(start);
      while (cursor <= end) {
        const day = cursor.toISOString().slice(0, 10);
        const data = byDay.get(day);
        const daySupplement = Number(heatmapSupplementByDay.get(day) || 0n);
        const daySupplementCost = Number(heatmapSupplementCostByDay.get(day) || 0);
        const billable = (data?.billable_total_tokens || 0) + daySupplement;
        // The tooltip lists this day's models. Official supplement has no model
        // rows of its own, so it rides in as one labelled attribution entry —
        // otherwise a day paid for by the official ledger reads as "no models".
        const dayModels = data?.models && typeof data.models === 'object' ? { ...data.models } : {};
        if (daySupplement > 0) {
          dayModels.official_supplement = (Number(dayModels.official_supplement) || 0) + daySupplement;
        }
        cells.push({ day, total_tokens: (data?.total_tokens || 0) + daySupplement, billable_total_tokens: billable,
          // Per-day spend rides along so the heatmap tooltip can show it without
          // a second round trip; the day rows already priced this bucket.
          total_cost_usd: (data?.total_cost_usd || 0) + daySupplementCost,
          level: calcLevel(billable),
          models: Object.keys(dayModels).length > 0 ? dayModels : null,
          ...(daySupplement > 0 ? { official_supplement_tokens: daySupplement, derived: data ? "merged" : "official_only" } : {}),
          ...(daySupplementCost > 0 ? { official_supplement_cost_usd: daySupplementCost, cost_is_estimated: true } : {}) });
        cursor.setUTCDate(cursor.getUTCDate() + 1);
      }
      const weeksArr = [];
      for (let i = 0; i < cells.length; i += 7) {
        weeksArr.push(cells.slice(i, i + 7));
      }

      let totalCostUsd = 0;
      for (const d of daily) {
        if (d.day >= from && d.day <= to) {
          totalCostUsd += d.total_cost_usd || 0;
        }
      }
      for (const [day, usd] of heatmapSupplementCostByDay) {
        if (day >= from && day <= to) totalCostUsd += usd;
      }

      json(res, withOptionalStatisticsContract(url, { 
        from, 
        to, 
        scope, 
        excluded_sources: excludedSources, 
        week_starts_on: "sun", 
        active_days: cells.filter((c) => c.billable_total_tokens > 0).length, 
        streak_days: 0, 
        weeks: weeksArr,
        total_cost_usd: totalCostUsd,
      }));
      return true;
    }

    // --- usage-model-breakdown ---
    if (p === "/functions/tokentracker-usage-model-breakdown") {
      const from = url.searchParams.get("from") || "";
      const to = url.searchParams.get("to") || "";
      const allTime = url.searchParams.get("all_time") === "1";
      const timeZoneContext = getTimeZoneContext(url);
      const { rows: scopedRows, scope, excludedSources } = await scopedRowsForUrl(url);
      // The full O(rows) re-price is the heaviest aggregate on the dashboard
      // (measured 2.4s+ even for a 7-day window, because the loop walks every
      // row regardless of from/to). Memoized per (queue generation, params) —
      // see the read-memo note near AGGREGATION_BATCH_ROWS. cursors.json's
      // mtime joins the key: the TRAE self-evidence below is read from it, not
      // from the queue.
      let result;
      try {
        result = await modelBreakdownReadMemo(
          scopedRows,
          `${timeZoneContextKey(timeZoneContext)}|${from}|${to}|${allTime ? "all" : "dated"}|${cursorsMtimeMs(qp)}`,
          () => computeUsageModelBreakdownSources({ scopedRows, timeZoneContext, from, to, qp, allTime }),
        );
      } catch (error) {
        if (error === PRICING_REVISION_CHANGED) return handleLocalApi(req, res, url);
        throw error;
      }
      // TT-OAI-V4 W07: the tool-share cards and the coloured composition bar are
      // computed from these source totals, so the CODEX bucket must carry the
      // supplement or the shares would keep dividing local-only numbers. Models
      // are deliberately left untouched — the official ledger reports one daily
      // total for the account, not which model produced it. `applySupplementTo-
      // Sources` returns a fresh array; the memoized payload is never mutated.
      const breakdownSupplementScope = officialSupplementScopeFor(scope);
      const breakdownCostPlan = officialSupplementCostPlan({ supplementScope: breakdownSupplementScope, rows: scopedRows, timeZoneContext });
      const breakdownCostSummary = summarizeSupplementCost(breakdownCostPlan, from, to);
      const breakdownSupplementCost = breakdownCostSummary ? breakdownCostSummary.cost_usd : 0;
      const breakdownSources = applySupplementToSources(result.sources, breakdownSupplementScope, { from, to }, {
        costUsd: breakdownCostPlan && breakdownCostPlan.available ? breakdownSupplementCost : null,
      });
      const breakdownSupplementTokens = Number(supplementTotalInRange(breakdownSupplementScope, from, to));
      json(res, withOptionalStatisticsContract(url, {
        from, to, days: 0, scope, excluded_sources: excludedSources, sources: breakdownSources, trae_estimate_applied: true,
        ...(breakdownSupplementTokens > 0
          ? { official_supplement: {
              tokens: breakdownSupplementTokens,
              tool: "codex",
              day_basis: breakdownSupplementScope?.day_basis || "official_utc_day",
              precision: breakdownSupplementScope?.precision || null,
              source: "official_ledger",
              ...(breakdownCostPlan && breakdownCostPlan.available
                ? {
                    cost_usd: breakdownSupplementCost,
                    cost_state: "estimated",
                    cost_method: breakdownCostSummary.method,
                    rate_per_million_usd: breakdownCostSummary.rate_per_million_usd,
                  }
                : { cost_state: "unavailable", cost_reason: breakdownCostPlan?.reason || "no_cost_plan" }),
            } }
          : {}),
        // Model totals carry conversation_count (this aggregate always has) —
        // the marker lets the dashboard's localStorage cache gate trust the
        // payload's per-model request counts instead of treating it as a
        // pre-2026-12-13 stale entry (whose counts were zeroed server-side).
        model_conversations: true,
        pricing: { model: "per-model", pricing_mode: "per_token_type", source: "litellm", effective_from: new Date().toISOString().slice(0, 10) },
      }));
      return true;
    }

    // --- usage-category-breakdown (Claude + Codex + Grok) ---
    // Claude: splits historical Claude usage into seven semantic categories
    // mirroring Claude Code's /context view (approx).
    // Codex/Grok: tool-oriented breakdown, attributing per-turn token
    // totals to observed tool calls (heuristic).
    if (p === "/functions/tokentracker-usage-category-breakdown") {
      const from = url.searchParams.get("from") || "";
      const to = url.searchParams.get("to") || "";
      const requestedSource = (url.searchParams.get("source") || "claude").trim().toLowerCase();
      if (requestedSource === "claude") {
        try {
          const result = await computeClaudeCategoryBreakdown({ from, to, projectDir: process.cwd() });
          json(res, { from, to, ...result });
        } catch (e) {
          console.error("[LocalAPI] usage-category-breakdown:", e?.message || e);
          json(res, { from, to, ...unsupportedCategoryPayload("claude"), error: "compute_failed" }, 500);
        }
        return true;
      }

      if (requestedSource === "codex") {
        try {
          const timeZoneContext = getTimeZoneContext(url);
          const result = await computeCodexContextBreakdown({
            from,
            to,
            top: 50,
            timeZoneContext,
          });
          if (!Number(result?.totals?.total_tokens || 0)) {
            const fallback = buildCodexCategoryFallbackFromQueue(await readQueueData(qp), {
              from,
              to,
              timeZoneContext,
            });
            json(res, { from, to, ...fallback });
            return true;
          }
          json(res, { from, to, ...result });
        } catch (e) {
          console.error("[LocalAPI] usage-category-breakdown(codex):", e?.message || e);
          json(res, { from, to, ...unsupportedCategoryPayload("codex"), error: "compute_failed" }, 500);
        }
        return true;
      }

      if (requestedSource === "grok") {
        try {
          const timeZoneContext = getTimeZoneContext(url);
          const result = await computeGrokContextBreakdown({
            from,
            to,
            top: 50,
            timeZoneContext,
          });
          json(res, { from, to, ...result });
        } catch (e) {
          console.error("[LocalAPI] usage-category-breakdown(grok):", e?.message || e);
          json(res, { from, to, ...unsupportedCategoryPayload("grok"), error: "compute_failed" }, 500);
        }
        return true;
      }

      json(res, { from, to, ...unsupportedCategoryPayload(requestedSource) });
      return true;
    }

    // --- agent2api-speed ---
    // Per-model token speed from the gateway's own request ledger. Every 200
    // request carries duration_ms and (for streamed replies) first_response_ms
    // natively, so these are measured values — not timestamp-delta estimates.
    // The gateway only sees requests routed through Agent2API, so models used
    // directly by other CLIs never appear here; the session sidecar's
    // wall-clock performance (the same numbers the sessions page shows) is
    // folded in as a second evidence tier, clearly labelled. Gateway rows win
    // for a model they both cover: gateway duration is a per-request measured
    // value, the sidecar's is an active-time estimate.
    // Local-only by nature: both databases live on this machine.
    if (p === "/functions/tokentracker-agent2api-speed") {
      const timeZoneContext = getTimeZoneContext(url);
      const from = url.searchParams.get("from") || "";
      const to = url.searchParams.get("to") || "";
      const hasRange = Boolean(from || to);
      const dayInRange = (day) => {
        if (!hasRange) return true;
        if (!day) return false;
        return (!from || day >= from) && (!to || day <= to);
      };
      // The session tier is computed FIRST so it can also answer when the
      // gateway database is missing or locked — a user with no Agent2API
      // gateway at all still gets the sessions page's numbers here instead of
      // a bare "unavailable". Gateway rows keep priority in the merge below.
      //
      // Reuse results by sidecar signature, period, and time zone, with a
      // short TTL to absorb writes while the speed tab is being refreshed.
      let sessionModels = [];
      try {
        const sidecarPath = path.join(path.dirname(qp), "session.queue.jsonl");
        sessionModels = await readSpeedTierWithTtl(
          // TTL 缓存键必须带侧车路径：不同数据目录（测试/多实例）不能互相命中。
          `${sidecarPath}|${timeZoneContextKey(timeZoneContext)}|${from}|${to}`,
          queueFileSignature(sidecarPath),
          `${timeZoneContextKey(timeZoneContext)}|${from}|${to}`,
          () => computeSpeedSessionTier({ qp, from, to, timeZoneContext }),
        );
      } catch (error) {
        // A malformed sidecar only shrinks the payload back to gateway rows.
        console.warn("[local-api] agent2api-speed session tier unavailable:", error?.message || error);
      }

      const dbPath = resolveAgent2ApiDbPath(process.env);
      if (!dbPath || !fs.existsSync(dbPath)) {
        json(res, {
          generated_at: new Date().toISOString(),
          available: sessionModels.length > 0,
          models: sessionModels,
        });
        return true;
      }
      let rows = [];
      try {
        rows = await readSqliteJsonRowsAsync(
          dbPath,
          "SELECT model, ts, duration_ms, first_response_ms, completion_tokens FROM requests "
            + "WHERE status = 200 AND duration_ms > 0 AND completion_tokens > 0",
          { label: "Agent2API speed", maxBuffer: 32 * 1024 * 1024, timeout: 30_000, readOnly: true },
        );
      } catch (err) {
        // A writer lock on the gateway database must not 500 the dashboard;
        // the session tier still answers.
        json(res, {
          generated_at: new Date().toISOString(),
          available: sessionModels.length > 0,
          models: sessionModels,
          error: String(err?.message || err),
        });
        return true;
      }
      const byModel = new Map();
      let matched = 0;
      for (const raw of rows) {
        const row = { hour_start: new Date(Number(raw.ts)).toISOString() };
        if (hasRange && !dayInRange(rowDayKey(row, timeZoneContext))) continue;
        matched += 1;
        const model = String(raw.model || "").trim() || "unknown";
        let entry = byModel.get(model);
        if (!entry) {
          entry = { model, requests: 0, output_tokens: 0, duration_ms: 0, first_response_total_ms: 0, first_response_samples: 0 };
          byModel.set(model, entry);
        }
        entry.requests += 1;
        entry.output_tokens += Number(raw.completion_tokens) || 0;
        entry.duration_ms += Number(raw.duration_ms) || 0;
        const ttft = Number(raw.first_response_ms) || 0;
        if (ttft > 0) {
          entry.first_response_total_ms += ttft;
          entry.first_response_samples += 1;
        }
      }
      // Gateway rows keep priority over the pre-computed session tier: a
      // model the gateway measured shows per-request numbers, and the
      // session tier only fills the models the gateway never saw.
      const models = [...byModel.values()].map((entry) => ({
        model: entry.model,
        requests: entry.requests,
        output_tokens: entry.output_tokens,
        duration_ms: entry.duration_ms,
        tokens_per_second: entry.duration_ms > 0
          ? Math.round((entry.output_tokens * 1000 / entry.duration_ms) * 10) / 10
          : null,
        avg_first_response_ms: entry.first_response_samples > 0
          ? Math.round(entry.first_response_total_ms / entry.first_response_samples)
          : null,
        speed_source: "gateway",
      // Gateway rows keep priority: the session tier only fills models the
      // gateway never saw, so a model measured by both keeps its measured
      // per-request numbers instead of a wall-clock estimate.
      })).concat(sessionModels.filter((m) => !byModel.has(m.model))).sort((a, b) => b.output_tokens - a.output_tokens);
      json(res, {
        generated_at: new Date().toISOString(),
        available: true,
        from,
        to,
        matched_requests: matched,
        models,
      });
      return true;
    }

    // --- project-usage-summary ---
    if (p === "/functions/tokentracker-project-usage-summary") {
      return handleProjectSummary({
          url,
          res,
          json,
          qp,
          PROJECT_USAGE_MAX_ENTRIES,
          readProjectUsageContext,
          projectSummaryReadMemo,
          timeZoneContextKey,
          computeProjectUsageEntries,
        });
    }

    // --- project-usage-detail ---
    // Per-project drill-down for the Project Usage modal: daily series,
    // per-source breakdown, and aggregate stats. Everything comes from the
    // local project bucket log — no external requests, no git access.
    if (p === "/functions/tokentracker-project-usage-detail") {
      return handleProjectDetail({
          url,
          res,
          json,
          qp,
          readProjectUsageContext,
          AGGREGATION_BATCH_ROWS,
          yieldToRequests,
          rowDayKey,
        });
    }

    // --- user-status (stub) ---
    if (p === "/functions/tokentracker-user-status") {
      json(res, {
        user_id: "local-user", email: "local@localhost", name: "Local User", is_public: false,
        created_at: new Date().toISOString(),
        pro: { active: true, sources: ["local"], expires_at: null, partial: false, as_of: new Date().toISOString() },
        // Cross-device popover state: whether account aggregation can be served
        // (signed in) and whether the dashboard's cloud-sync toggle is on.
        account: {
          available: Boolean(getRefreshTokenForCloud()),
          cloud_sync_enabled: getCloudSyncPref(),
          account_view: Boolean(getRefreshTokenForCloud()) && getCloudSyncPref(),
        },
      });
      return true;
    }

    // --- cloud-sync preference mirror ---
    // The dashboard's Settings → Account → Cloud sync toggle (a WebView
    // localStorage flag) is mirrored here so the auth-unaware native popover can
    // gate its account (cross-device) view on the same preference.
    if (p === "/functions/tokentracker-cloud-sync-pref") {
      const method = String(req.method || "GET").toUpperCase();
      if (method === "GET") {
        json(res, {
          enabled: getCloudSyncPref(),
          account_available: Boolean(getRefreshTokenForCloud()),
        });
        return true;
      }
      if (method === "POST" || method === "PUT") {
        if (!isAuthorizedLocalMutation(req)) {
          json(res, { ok: false, error: "Unauthorized" }, 401);
          return true;
        }
        let body = {};
        try {
          body = await readJsonBody(req);
        } catch {
          body = {};
        }
        // Reject malformed payloads rather than silently coercing them to a
        // persisted `false` — this file is the shared cloud-sync preference, so
        // a bad write would desync the popover from the dashboard.
        if (typeof body?.enabled !== "boolean") {
          json(res, { ok: false, error: "enabled must be a boolean" }, 400);
          return true;
        }
        if (body.changedAtMs != null && (!Number.isSafeInteger(body.changedAtMs) || body.changedAtMs < 0)) {
          json(res, { ok: false, error: "changedAtMs must be a nonnegative safe integer" }, 400);
          return true;
        }
        setCloudSyncPref(body.enabled, body.changedAtMs ?? Date.now());
        json(res, { ok: true, enabled: getCloudSyncPref() });
        return true;
      }
      json(res, { error: "Method Not Allowed" }, 405);
      return true;
    }

    // --- outbound proxy preference (manual / system / off) ---
    // Persisted on config.json next to the queue. GET is unauthenticated so the
    // settings page can probe availability; POST requires local-auth.
    if (p === "/functions/tokentracker-proxy-config") {
      const {
        normalizeProxyConfig,
        parseProxyPayload,
      } = require("./proxy-settings");
      const {
        applyUndiciProxyIfNeeded,
        getLastProxyApplyError,
        resolveEffectiveProxySource,
        invalidateSystemProxyCache,
      } = require("./proxy-env");
      const { writeFileAtomic, chmod600IfPossible } = require("./fs");
      const configPath = path.join(path.dirname(qp), "config.json");
      const readConfig = () => {
        try {
          const parsed = JSON.parse(fs.readFileSync(configPath, "utf8"));
          return parsed && typeof parsed === "object" ? parsed : {};
        } catch {
          return {};
        }
      };
      const writeConfig = async (next) => {
        await writeFileAtomic(configPath, JSON.stringify(next, null, 2));
        await chmod600IfPossible(configPath);
      };
      const toResponse = (configObj) => {
        const normalized = normalizeProxyConfig(configObj?.proxy);
        const effective = resolveEffectiveProxySource({
          env: process.env,
          proxyConfig: configObj?.proxy,
        });
        return {
          mode: normalized.mode,
          protocol: normalized.protocol,
          host: normalized.host,
          port: normalized.port,
          effective: effective.source,
          applyError: getLastProxyApplyError(),
        };
      };
      const method = String(req.method || "GET").toUpperCase();
      if (method === "GET") {
        json(res, toResponse(readConfig()));
        return true;
      }
      if (method === "POST" || method === "PUT") {
        if (!isAuthorizedLocalMutation(req)) {
          json(res, { ok: false, error: "Unauthorized" }, 401);
          return true;
        }
        let body = {};
        try {
          body = await readJsonBody(req);
        } catch {
          json(res, { ok: false, error: "invalid JSON" }, 400);
          return true;
        }
        const parsed = parseProxyPayload(body);
        if (!parsed.ok) {
          json(res, { ok: false, error: parsed.error }, 400);
          return true;
        }
        const current = readConfig();
        const prevProxy = current.proxy && typeof current.proxy === "object" && !Array.isArray(current.proxy)
          ? current.proxy
          : {};
        current.proxy = {
          ...prevProxy,
          mode: parsed.value.mode,
          protocol: parsed.value.protocol,
          host: parsed.value.host,
          port: parsed.value.port,
        };
        try {
          await writeConfig(current);
        } catch (error) {
          json(res, { ok: false, error: error?.message || "failed to save proxy config" }, 500);
          return true;
        }
        invalidateSystemProxyCache();
        const applyResult = applyUndiciProxyIfNeeded({ proxyConfig: current.proxy });
        json(res, {
          ok: applyResult?.ok !== false,
          unprotected: applyResult?.unprotected === true,
          ...toResponse(current),
        });
        return true;
      }
      json(res, { error: "Method Not Allowed" }, 405);
      return true;
    }

    if (p === "/functions/tokentracker-proxy-test") {
      const { parseProxyPayload, buildProxyUrl } = require("./proxy-settings");
      const { runProxyConnectivityTest } = require("./proxy-env");
      if (String(req.method || "GET").toUpperCase() !== "POST") {
        json(res, { error: "Method Not Allowed" }, 405);
        return true;
      }
      if (!isAuthorizedLocalMutation(req)) {
        json(res, { ok: false, error: "Unauthorized" }, 401);
        return true;
      }
      let body = {};
      try {
        body = await readJsonBody(req);
      } catch {
        json(res, { ok: false, error: "invalid JSON" }, 400);
        return true;
      }
      const parsed = parseProxyPayload({ ...body, mode: "manual" });
      if (!parsed.ok) {
        json(res, { ok: false, error: parsed.error }, 400);
        return true;
      }
      const proxyUrl = buildProxyUrl({ ...parsed.value, mode: "manual" });
      const configPath = path.join(path.dirname(qp), "config.json");
      let config = {};
      try {
        config = JSON.parse(fs.readFileSync(configPath, "utf8")) || {};
      } catch {
        config = {};
      }
      const runtime = resolveRuntimeConfig({ config, env: process.env });
      const targetUrl = runtime.dashboardUrl || runtime.baseUrl;
      const result = await runProxyConnectivityTest({
        proxyUrl,
        targetUrl,
        timeoutMs: 5000,
      });
      json(res, result);
      return true;
    }

    // --- telemetry preference (anonymous analytics opt-out mirror) ---
    // The dashboard's analytics init on localhost / native-app surfaces asks
    // this before sending anything, so TOKENTRACKER_NO_TELEMETRY /
    // DO_NOT_TRACK / config.json `"telemetry": false` turn off dashboard
    // analytics together with the daily heartbeat (src/lib/telemetry.js).
    if (p === "/functions/tokentracker-telemetry-pref") {
      return sendTelemetryPreference({ res, json, qp });
    }

    // --- machine-id (stable per-machine device identity for cloud sync) ---
    // The dashboard reads this before issuing a cloud device token so the
    // device_name keys on the MACHINE, not the browser — see
    // getOrCreateMachineId above and dashboard/src/lib/cloud-sync.ts.
    if (p === "/functions/tokentracker-machine-id") {
      return handleMachineId({ res, qp, json, getOrCreateMachineId, getSystemDeviceName });
    }

    // --- usage-hourly (stub for day-view) ---
    if (p === "/functions/tokentracker-usage-hourly") {
      return handleHourly({ url, res, json, getTimeZoneContext, scopedRowsForUrl, aggregateHourlyByDay });
    }

    // --- usage-monthly (stub for trend view) ---
    if (p === "/functions/tokentracker-usage-monthly") {
      return handleMonthly({
          url,
          res,
          json,
          getTimeZoneContext,
          scopedRowsForUrl,
          AGGREGATION_BATCH_ROWS,
          yieldToRequests,
          rowDayKey,
          foldTraeRowCost,
          computeRowCost,
          officialSupplementScopeFor,
          supplementCostPlanFor: officialSupplementCostPlan,
        });
    }

    // --- Codex-compatible pet manager ---
    if (p === "/functions/tokentracker-pets") {
      const method = String(req.method || "GET").toUpperCase();
      const pets = require("./pet-packages");
      try {
        if (method === "GET") {
          return sendPetCatalog({ url, res, json, pets });
        }
        if (method === "POST") {
          if (!isAuthorizedLocalMutation(req)) {
            json(res, { ok: false, error: "Unauthorized" }, 401);
            return true;
          }
          const body = await readJsonBody(req);
          if (body?.action === "install_url") {
            json(res, { ok: true, pet: await pets.installFromCodexPets(body.url || body.id) });
            return true;
          }
          if (body?.action === "remove") {
            json(res, { ok: true, ...pets.removeInstalledPet(body.id) });
            return true;
          }
          if (body?.action === "import_codex") {
            json(res, { ok: true, ...pets.importFromCodex(body.ids) });
            return true;
          }
          json(res, { ok: false, error: "Unknown pets action" }, 400);
          return true;
        }
        json(res, { ok: false, error: "Method Not Allowed" }, 405);
      } catch (error) {
        json(res, { ok: false, error: error?.message || "Pet operation failed" }, 400);
      }
      return true;
    }

    // --- skills manager ---
    if (p === "/functions/tokentracker-skills") {
      const method = String(req.method || "GET").toUpperCase();
      const skills = require("./skills-manager");
      try {
        if (method === "GET") {
          return await handleSkillQuery({ url, res, json, skills, ensurePricingLoaded, computeRowCost });
        }

        if (method === "POST") {
          if (!isAuthorizedLocalMutation(req)) {
            json(res, { ok: false, error: "Unauthorized" }, 401);
            return true;
          }
          const body = await readJsonBody(req);
          const action = String(body?.action || "");
          if (action === "install") {
            json(res, { ok: true, skill: await skills.installSkill(body.skill, body.targets || ["claude", "codex"]) });
            return true;
          }
          if (action === "update_all") {
            // Partial success is normal, so this reports per-skill rather than failing.
            json(res, { ok: true, ...(await skills.updateSkills(Array.isArray(body.ids) ? body.ids : [])) });
            return true;
          }
          if (action === "uninstall") {
            json(res, { ok: true, ...(skills.uninstallSkill(body.id) || {}) });
            return true;
          }
          if (action === "restore") {
            json(res, { ok: true, skill: skills.restoreSkill(body.id) });
            return true;
          }
          if (action === "set_targets") {
            json(res, { ok: true, skill: skills.setSkillTargets(body.id, body.targets || []) });
            return true;
          }
          if (action === "import_local") {
            json(res, { ok: true, skill: skills.importLocalSkill(body.directory, body.targets || []) });
            return true;
          }
          if (action === "delete_local") {
            json(res, { ok: true, ...(skills.deleteLocalSkill(body.directory, body.targets || []) || {}) });
            return true;
          }
          if (action === "add_repo") {
            json(res, { ok: true, repo: skills.addRepo(body.repo) });
            return true;
          }
          if (action === "remove_repo") {
            json(res, { ok: true, ...(skills.removeRepo(body.owner, body.name) || {}) });
            return true;
          }
          json(res, { ok: false, error: "Unknown skills action" }, 400);
          return true;
        }

        json(res, { ok: false, error: "Method Not Allowed" }, 405);
      } catch (e) {
        json(res, { ok: false, error: e?.message || "Unknown skills error" }, 500);
      }
      return true;
    }

// --- achievements (local badges) ---
    if (p === "/functions/tokentracker-achievements") {
      // 远端并集合并（读缓存，不阻塞）+ 异步上报本机解锁集。
      const serveAchievements = (payload) => {
        // ?view=local（成就页「本机」页签）：吐合并前的纯本机墙——不碰云端
        // 并集、不触发上报。上报节奏归默认视图的 60s 轮询管，本机页签不该
        // 搅动它。参数名刻意用 view 而非 scope：同一个 url 还会流进用量口径
        // 读取器（getRequestedUsageScope 读 scope），"local" 在那边会被规整成
        // "personal" 而悄悄丢源。
        if (url.searchParams?.get("view") === "local") {
          json(res, payload);
          return payload;
        }
        const { achievements, raised } = mergeRemoteBadgeTiers(payload.achievements, _badgeRemoteCache?.badges, _achievementsCache?.earnedValues);
        const merged = raised > 0
          ? { ...payload, achievements, badges_merged_from_account: raised }
          : payload;
        json(res, merged);
        if (_achievementsCache?.localAchievements && isAuthorizedLocalMutation(req)) {
          void syncAccountBadges(_achievementsCache.localAchievements);
        }
        return merged;
      };

      // 跨设备并集：本机各等级时间戳与远端合并（更早者胜）；远端更高的等级
      // 原样上屏并标记 remote_raised（dashboard 对它只抬水位、不发弹窗——
      // 解锁弹窗只属于真正挣到它的那台设备）。挣到值（KI-084）跟随时间戳
      // 走：某档解锁时间戳的胜者的挣到值就是该档展示值，胜者没带值就空缺
      // （弹窗回落到门槛值），绝不拿别的设备的读数冒充。
      const mergeRemoteBadgeTiers = (localAchievements, remoteBadges, localEarnedValues = {}) => {
        if (!Array.isArray(remoteBadges) || remoteBadges.length === 0) {
          return { achievements: localAchievements, raised: 0 };
        }
        const remoteById = new Map();
        for (const row of remoteBadges) {
          if (row && typeof row.id === "string" && row.achieved && typeof row.achieved === "object") {
            remoteById.set(row.id, row);
          }
        }
        if (remoteById.size === 0) return { achievements: localAchievements, raised: 0 };
        let raised = 0;
        const merged = localAchievements.map((badge) => {
          const remote = remoteById.get(badge?.id);
          if (!remote) return badge;
          // 挣到值取「合并前」的本机时间戳判定胜负——合并循环会把本机时间戳
          // 覆写成远端的更早值，用合并后的表就分不清「远端严格更早」和「平局」。
          const localOriginal = badge.achieved || {};
          const achieved = { ...badge.achieved };
          let changed = false;
          for (const tierKey of BADGE_TIER_KEYS) {
            const remoteAt = remote.achieved?.[tierKey];
            if (!remoteAt) continue;
            const localAt = achieved[tierKey];
            if (!localAt || Date.parse(remoteAt) < Date.parse(localAt)) {
              achieved[tierKey] = remoteAt;
              changed = true;
            }
          }
          // 挣到值（KI-084）：每档取「该档时间戳胜者设备」的实测读数。胜者没
          // 带值就空缺（弹窗回落到门槛值），绝不拿另一台设备的读数冒充——
          // 与边缘函数 mergeEarnedValues 同一不变式（对抗审查 F1）。
          const earnedValues = {};
          let hasEarnedValues = false;
          const localValues = localEarnedValues?.[badge.id];
          for (const tierKey of BADGE_TIER_KEYS) {
            const remoteAt = remote.achieved?.[tierKey] || null;
            const localAt = localOriginal[tierKey] || null;
            const remoteValue = remote.earned_values?.[tierKey];
            const localValue = localValues?.[tierKey];
            let value;
            if (remoteAt && localAt) {
              const order = Date.parse(remoteAt) - Date.parse(localAt);
              value = order < 0 ? remoteValue : order > 0 ? localValue : (remoteValue ?? localValue);
            } else {
              value = remoteAt ? remoteValue : localValue;
            }
            if (Number.isFinite(value)) {
              earnedValues[tierKey] = value;
              hasEarnedValues = true;
            }
          }
          const values = hasEarnedValues ? earnedValues : undefined;
          if (!changed) return values ? { ...badge, values } : badge;
          const thresholds = Array.isArray(badge.thresholds) ? badge.thresholds : [];
          let tier = 0;
          for (let index = BADGE_TIER_KEYS.length - 1; index >= 0; index -= 1) {
            if (achieved[BADGE_TIER_KEYS[index]]) { tier = index + 1; break; }
          }
          if (tier <= (badge.tier || 0)) {
            // Same tier: fill the earlier unlock dates, nothing else moves.
            return values ? { ...badge, achieved, values } : { ...badge, achieved };
          }
          raised += 1;
          return {
            ...badge,
            tier,
            achieved,
            next_threshold: tier >= thresholds.length ? null : thresholds[tier],
            remote_raised: true,
            local_tier: badge.tier || 0,
            ...(values ? { values } : {}),
          };
        });
        return { achievements: merged, raised };
      };

      const badgeSyncContext = () => {
        if (!getCloudSyncPref()) return null;
        let runtime;
        try { runtime = assertInsforgeRuntime(getRuntime()); } catch { return null; }
        if (!runtime?.baseUrl) return null;
        const refreshToken = getRefreshTokenForCloud();
        if (!refreshToken) return null;
        return { runtime, refreshToken };
      };

      const syncAccountBadges = (localAchievements) => {
        if (_badgeSyncInFlight || Date.now() < _badgeSyncNextAttemptAt) return;
        const context = badgeSyncContext();
        if (!context) return;
        // 挣到值（KI-084）：上次重算时捕获的本机读数表，随解锁集一起上传。
        const earnedValues = _achievementsCache?.earnedValues || {};
        // The upload only carries unlocked badges, so the signature is the
        // unlock set itself (挣到值也在内：首捕值入表即触发一次上传):
        // identical set + fresh remote cache = no network.
        const signature = JSON.stringify(localAchievements.map((badge) => [
          badge.id,
          badge.achieved?.bronze ?? null,
          badge.achieved?.silver ?? null,
          badge.achieved?.gold ?? null,
          badge.achieved?.diamond ?? null,
          earnedValues[badge.id] || null,
        ]));
        const cacheFresh = _badgeRemoteCache && Date.now() - _badgeRemoteCache.fetchedAt < BADGE_REMOTE_TTL_MS;
        if (cacheFresh && signature === _badgeUploadSignature) return;
        _badgeSyncInFlight = (async () => {
          try {
            const { runtime, refreshToken } = context;
            const cloudFetch = instanceFetchFor(runtime.baseUrl);
            const minted = await mintAccessTokenCoordinated({
              baseUrl: runtime.baseUrl, anonKey: runtime.anonKey, refreshToken,
              fetchImpl: cloudFetch,
              timeoutMs: runtime.httpTimeoutMs,
              throwOnFailure: true,
            });
            if (!minted?.accessToken) return;
            if (typeof minted.refreshToken === "string" && minted.refreshToken.trim()) {
              setRelayRefreshToken(minted.refreshToken.trim());
            }
            if (minted.csrfToken) setRelayCsrfToken(minted.csrfToken);
            const unlocked = localAchievements
              .filter((badge) => (badge?.tier || 0) > 0 && badge.achieved)
              .map((badge) => {
                const earned = earnedValues[badge.id] || {};
                // HOMOGENEOUS rows: every entry carries the full values map
                // (nulls for unrecorded tiers). The self-host PostgREST surface
                // builds its column set from the payload — heterogeneous rows
                // dropped the column entirely when the first row lacked it
                // (the upsert itself now unions keys, but stay explicit).
                const values = BADGE_TIER_KEYS.reduce((map, key) => {
                  map[key] = Number.isFinite(earned[key]) ? earned[key] : null;
                  return map;
                }, {});
                return {
                  id: badge.id,
                  achieved: BADGE_TIER_KEYS.reduce((map, key) => { map[key] = badge.achieved[key] || null; return map; }, {}),
                  values,
                };
              });
            if (unlocked.length > 0) {
              await fetchAccountFunction({
                baseUrl: runtime.baseUrl, anonKey: runtime.anonKey, accessToken: minted.accessToken,
                slug: "tokentracker-badge-sync", method: "POST",
                body: { badges: unlocked, device_id: getSystemDeviceName() },
                fetchImpl: cloudFetch,
                timeoutMs: runtime.httpTimeoutMs,
              });
            }
            const merged = await fetchAccountFunction({
              baseUrl: runtime.baseUrl, anonKey: runtime.anonKey, accessToken: minted.accessToken,
              slug: "tokentracker-badge-sync", fetchImpl: cloudFetch, timeoutMs: runtime.httpTimeoutMs,
            });
            if (merged && Array.isArray(merged.badges)) {
              _badgeRemoteCache = { badges: merged.badges, fetchedAt: Date.now() };
              _badgeUploadSignature = signature;
            }
          } catch (error) {
            _badgeSyncNextAttemptAt = Date.now() + BADGE_SYNC_BACKOFF_MS;
            if (error?.code === "auth_session_expired") {
              clearRelayCookies("cloud refresh token expired");
              return;
            }
            console.warn("[local-api] account badge sync failed:", formatUploadError(error));
          } finally {
            _badgeSyncInFlight = null;
          }
        })();
      };

      const timeZoneContext = getTimeZoneContext(url);
      const tzKey = `${timeZoneContext?.timeZone || ""}:${timeZoneContext?.tzOffsetMinutes || 0}`;
      const now = Date.now();
      const forceRefresh = url.searchParams?.get("force") === "1" || url.searchParams?.get("refresh") === "1";

      // A cold compute replays the whole queue (~3s), so once a payload exists
      // it is served immediately even when stale, and the recompute runs in the
      // background (stale-while-revalidate). Blocking every 60s poll on a 3s
      // replay is what made the achievements page feel slow to load.
      //
      // Keep the two peak sessions and compact edit fragments for first-pass days.
      const readStoredSessionHighlights = async () => {
        const sidecarPath = path.join(path.dirname(qp), "session.queue.jsonl");
        let stamp;
        try {
          const stat = fs.statSync(sidecarPath);
          stamp = `${Math.round(stat.mtimeMs)}:${stat.size}`;
        } catch {
          return { sessions: [], editSessions: [] };
        }
        if (_sessionHighlightsCache.stamp === stamp) return _sessionHighlightsCache;
        let longest = null;
        let longestMs = 0;
        let fastest = null;
        let fastestRate = 0;
        const editSessions = [];
        try {
          await streamSessionSidecarLines(sidecarPath, (session) => {
            if (session.session_hash) {
              const { session_hash, edit_turns, retry_turns, started_at, ended_at } = session;
              editSessions.push({ session_hash, edit_turns, retry_turns, started_at, ended_at });
            }
            // 与 computeLocalAchievements 的两个循环同一口径（严格大于先到先得）。
            if (Number(session.total_tokens || 0) > 0) {
              const duration = Number(session.duration_ms || 0);
              if (duration > longestMs) { longestMs = duration; longest = session; }
            }
            const perf = session.performance;
            const rate = Number(perf?.estimated_tokens_per_second || 0);
            if (Number.isFinite(rate) && rate > fastestRate
              && Number(perf.estimated_duration_ms || 0) >= 5000
              && Number(perf.estimated_output_tokens || 0) >= 200) {
              fastestRate = rate;
              fastest = session;
            }
          });
        } catch (error) {
          console.warn("[local-api] stored session rows unavailable:", error?.message || error);
          return { sessions: [], editSessions: [] };
        }
        const sessions = [longest, fastest].filter(Boolean);
        _sessionHighlightsCache = { stamp, sessions, editSessions };
        return _sessionHighlightsCache;
      };

      const refreshAchievementSkills = ({ force = false } = {}) => {
        if (_achievementSkillScan) return _achievementSkillScan;
        if (!force && Date.now() - _achievementSkillScanAt < 5 * 60_000) return null;
        const { scanSkillUsage } = require("./skill-usage");
        _achievementSkillScanAt = Date.now();
        _achievementSkillScan = scanSkillUsage({ home: achievementsScanHome(), force })
          .catch((error) => {
            console.warn("[local-api] achievement Skill refresh failed:", error?.message || error);
          })
          .finally(() => { _achievementSkillScan = null; });
        return _achievementSkillScan;
      };

      const recomputeAchievements = async ({ sessionsPending = false } = {}) => {
        void refreshAchievementSkills();
        // These snapshots come from different files. Fold in the stored session
        // values without waiting for the background rescan.
        const [{ allRows: queueRows, scope: achievementScope }, { projectRows }, highlights] = await Promise.all([
          scopedRowsForUrl(url),
          readProjectUsageContext(qp, url),
          readStoredSessionHighlights(),
        ]);
        const { readCachedSkillUsage } = require("./skill-usage");
        const skills = readCachedSkillUsage(achievementsScanHome())?.skills || [];
        // TT-OAI-V4 W08: token-amount badges consume the per-day supplement, so
        // big_day / full_blast / momentum use the same day figures as the daily
        // table. Badges that need a model, session, cost, device or event stay
        // on the local ledger only — the official ledger cannot prove those.
        const achievementSupplementScope = officialSupplementScopeFor(achievementScope);
        const achievementSupplementTokens = Number(supplementTotalInRange(achievementSupplementScope, "", "")) || 0;
        const achievementSupplementDays = achievementSupplementTokens > 0
          ? supplementDaysInRange(achievementSupplementScope, "", "")
          : new Map();
        // TT-OAI-V4 W11: the same per-day supplement now carries an estimated
        // value, and the spend badge has to see it or the money badge would
        // contradict the card. Latest estimated day is the badge timestamp.
        const achievementCostPlan = officialSupplementCostPlan({
          supplementScope: achievementSupplementScope,
          rows: queueRows,
          timeZoneContext,
        });
        const achievementSupplementCost = achievementCostPlan && achievementCostPlan.available
          ? supplementCostInRange(achievementCostPlan, "", "")
          : 0;
        let achievementSupplementCostDay = null;
        if (achievementSupplementCost > 0 && achievementCostPlan.by_day instanceof Map) {
          for (const [day, entry] of achievementCostPlan.by_day) {
            if (Number(entry?.usd) > 0 && (!achievementSupplementCostDay || day > achievementSupplementCostDay)) {
              achievementSupplementCostDay = day;
            }
          }
        }
        const achievements = computeLocalAchievements(queueRows, projectRows, {
          timeZoneContext,
          ...highlights,
          skills,
          officialSupplementTokens: achievementSupplementTokens,
          officialSupplementDays: achievementSupplementDays,
          officialSupplementCostUsd: achievementSupplementCost,
          officialSupplementCostDay: achievementSupplementCostDay,
        });
        // 挣到值捕获（KI-084）：首观察的实时读数落盘，随 badge-sync 上传。
        // 放在重算路径上（缓存直答不重捕），文件只在学到新值时改写。
        const earnedValues = captureBadgeEarnedValues(path.dirname(qp), achievements);
        const payload = {
          generated_at: new Date().toISOString(),
          achievements,
          // True while the sidecar is being rebuilt in the background; the
          // values above are already the stored ones, so nothing is withheld.
          sessions_pending: sessionsPending,
        };
        _achievementsCache = {
          timestamp: Date.now(),
          tzKey,
          payload,
          // The LOCAL (pre-merge) set: the uploader must post what this device
          // earned, never the union it received back.
          localAchievements: achievements,
          // 挣到值表（本地捕获）：并集合并按时间戳胜者取值 + 上传体携带。
          earnedValues,
          // Kept so the background session refresh can re-derive the badges
          // without replaying the queue a second time.
          queueRows,
          projectRows,
          // Part of the badge arithmetic (token_titan / big_day / full_blast /
          // momentum), so the background session refresh must replay the same
          // day figures or the badges would lose the supplement on the next scan.
          officialSupplementTokens: achievementSupplementTokens,
          officialSupplementDays: achievementSupplementDays,
          officialSupplementCostUsd: achievementSupplementCost,
          officialSupplementCostDay: achievementSupplementCostDay,
          recomputing: false,
        };
        return payload;
      };

      // 后台会话重建扫描哪里的 home：生产就是真实 home；测试用隔离 trackerDataDir
      // 时退回它所在的 home（<home>/.tokentracker/tracker 的上两级），避免测试进程去扫
      // 整台机器（曾让 cold-path 用例在全量里慢到几分钟）。
      const achievementsScanHome = () => (isolatedTrackerDataDir
        ? path.dirname(path.dirname(trackerDataDir))
        : os.homedir());

      // Rebuild the session sidecar off the response path, then fold the fresh
      // rows into the cached payload once it lands.
      const refreshSessionsInBackground = () => {
        if (sessionsWarmupInFlight()) return;
        if (!_achievementsCache || _achievementsCache.recomputing) return;
        _achievementsCache.recomputing = true;
        const cache = _achievementsCache;
        const { buildSessionAnalytics } = require("./session-analytics");
        const { readCachedSkillUsage } = require("./skill-usage");
        const home = achievementsScanHome();
        buildSessionAnalytics({ force: false, home })
          .then((sessions) => {
            if (_achievementsCache !== cache) return;
            const achievements = computeLocalAchievements(cache.queueRows, cache.projectRows, {
              timeZoneContext, sessions, skills: readCachedSkillUsage(home)?.skills || [],
              officialSupplementTokens: cache.officialSupplementTokens || 0,
              officialSupplementDays: cache.officialSupplementDays || null,
              officialSupplementCostUsd: cache.officialSupplementCostUsd || 0,
              officialSupplementCostDay: cache.officialSupplementCostDay || null,
            });
            cache.payload = {
              generated_at: new Date().toISOString(),
              achievements,
              sessions_pending: false,
            };
            cache.localAchievements = achievements;
            cache.earnedValues = captureBadgeEarnedValues(path.dirname(qp), achievements);
            cache.recomputing = false;
            persistAchievementsDiskCache();
          })
          .catch((error) => {
            console.warn("[local-api] achievements session refresh failed:", error?.message || error);
            if (_achievementsCache === cache) cache.recomputing = false;
          });
      };

      // 落盘的只是同一份本机载荷（约 20KB），随队列/侧车一起放在 tracker 目录；
      // schema 不符或时区变化就忽略旧文件，不会把旧形状硬塞给前端。
      const readAchievementsDiskCache = () => projectAchievementsDiskCache(
        readDerivedJson(achievementsDiskPath, ACHIEVEMENTS_DISK_MAX_BYTES), tzKey,
      );
      const persistAchievementsDiskCache = () => {
        const cache = _achievementsCache;
        if (!cache) return;
        const snapshot = projectAchievementsDiskCache({
          schema: ACHIEVEMENTS_DISK_SCHEMA,
          tzKey: cache.tzKey,
          savedAt: Date.now(),
          payload: cache.payload,
          earnedValues: cache.earnedValues || {},
        }, cache.tzKey);
        if (!snapshot) return;
        const signature = JSON.stringify(snapshot);
        if (signature === _achievementsDiskSignature) return;
        if (writeDerivedJson(achievementsDiskPath, snapshot, ACHIEVEMENTS_DISK_MAX_BYTES)) {
          _achievementsDiskSignature = signature;
        }
      };

      // 延后的后台重算：先让页面把徽章图/首屏资源取完，再吃队列重放；
      // 同一时刻只跑一份，60 秒内不重复。
      const scheduleAchievementsRecompute = ({ sessions = false } = {}) => {
        if (_achievementsRecomputeInFlight) return;
        if (_achievementsRecomputeTimer) {
          if (_achievementsRecomputeTzKey === tzKey) return;
          clearTimeout(_achievementsRecomputeTimer);
          _achievementsRecomputeTimer = null;
        }
        _achievementsRecomputeTzKey = tzKey;
        _achievementsRecomputeTimer = setTimeout(() => {
          _achievementsRecomputeTimer = null;
          if (_achievementsRecomputeInFlight || _achievementsRecomputeTzKey !== tzKey) return;
          if (!sessions && Date.now() - _achievementsLastComputeAt < ACHIEVEMENTS_REBUILD_MIN_INTERVAL_MS) return;
          _achievementsRecomputeInFlight = true;
          recomputeAchievements({ sessionsPending: sessions })
            .then(() => {
              if (_achievementsRecomputeTzKey !== tzKey) return;
              _achievementsLastComputeAt = Date.now();
              persistAchievementsDiskCache();
              if (sessions) refreshSessionsInBackground();
            })
            .catch((error) => {
              console.warn("[local-api] achievements background refresh failed:", error?.message || error);
            })
            .finally(() => {
              _achievementsRecomputeInFlight = false;
            });
        }, ACHIEVEMENTS_REBUILD_GRACE_MS);
        _achievementsRecomputeTimer.unref?.();
      };

      if (
        !forceRefresh &&
        _achievementsCache &&
        _achievementsCache.tzKey === tzKey
      ) {
        if (now - _achievementsCache.timestamp < ACHIEVEMENTS_CACHE_TTL_MS) {
          serveAchievements(_achievementsCache.payload);
          return true;
        }
        // 先出旧数据，重算延后到页面资源加载之后（见 scheduleAchievementsRecompute）。
        scheduleAchievementsRecompute();
        serveAchievements(_achievementsCache.payload);
        return true;
      }

      // 冷启动（进程刚起/首次进成就页）：磁盘上有上一轮的载荷就直接出，
      // 不用为了一次首屏去重放 224MB 队列 + 读 54MB 侧车。
      if (!forceRefresh) {
        const disk = readAchievementsDiskCache();
        if (disk) {
          _achievementsCache = {
            timestamp: Date.now(),
            tzKey,
            payload: disk.payload,
            // Prior derived snapshot (including older legitimate thresholds)
            // is display-only. Only a current ledger computation establishes
            // the local unlock set for account sync.
            localAchievements: null,
            earnedValues: disk.earnedValues || {},
            queueRows: null,
            projectRows: null,
            recomputing: false,
          };
          serveAchievements(disk.payload);
          scheduleAchievementsRecompute({ sessions: true });
          return true;
        }
      }

      // Cold cache. `?refresh=1` is an explicit user action on the page: it may
      // wait for a fresh sidecar build, since the user asked for fresh data.
      if (forceRefresh) {
        if (_achievementsRecomputeTimer && _achievementsRecomputeTzKey !== tzKey) {
          clearTimeout(_achievementsRecomputeTimer);
          _achievementsRecomputeTimer = null;
        }
        _achievementsRecomputeTzKey = tzKey;
        if (!sessionsWarmupInFlight()) {
          try {
            const { buildSessionAnalytics } = require("./session-analytics");
            await buildSessionAnalytics({ force: false, home: achievementsScanHome() });
          } catch (error) {
            console.warn("[local-api] achievements refresh session build failed:", error?.message || error);
          }
        }
        await refreshAchievementSkills({ force: true });
        const forcedPayload = await recomputeAchievements({ sessionsPending: sessionsWarmupInFlight() });
        _achievementsLastComputeAt = Date.now();
        persistAchievementsDiskCache();
        serveAchievements(forcedPayload);
        return true;
      }

      // Implicit first paint: answer from the stored sidecar (a file read) and
      // rebuild behind the response, so a cold or degraded session cache no
      // longer holds the first request open for the whole rescan (KI-033).
      if (_achievementsRecomputeTimer && _achievementsRecomputeTzKey !== tzKey) {
        clearTimeout(_achievementsRecomputeTimer);
        _achievementsRecomputeTimer = null;
      }
      _achievementsRecomputeTzKey = tzKey;
      const coldKey = JSON.stringify([tzKey, url.searchParams.get("from"), url.searchParams.get("to")]);
      let coldRead = achievementsColdReads.get(coldKey);
      if (!coldRead) {
        coldRead = recomputeAchievements({ sessionsPending: true })
          .then((payload) => {
            _achievementsLastComputeAt = Date.now();
            persistAchievementsDiskCache();
            return payload;
          })
          .finally(() => achievementsColdReads.delete(coldKey));
        achievementsColdReads.set(coldKey, coldRead);
      }
      const coldPayload = await coldRead;
      serveAchievements(coldPayload);
      refreshSessionsInBackground();
      return true;
    }

    // --- leaderboard (local history) ---
    if (p === "/functions/tokentracker-leaderboard") {
      return handleLocalLeaderboard({
          url,
          res,
          json,
          qp,
          ensurePricingLoaded,
          scopedRowsForUrl,
          readProjectUsageContext,
          computeLocalLeaderboard,
          getSystemDeviceName,
          getOrCreateMachineId,
          getTimeZoneContext,
          officialSupplementScopeFor,
        });
    }

    // --- global model leaderboard (Artificial Analysis page, cached locally) ---
    if (p === "/functions/tokentracker-global-models") {
      const { fetchGlobalModels } = require("./global-models");
      json(res, await fetchGlobalModels({
        home: os.homedir(),
        fetchImpl: fetch,
        force: url.searchParams.get("refresh") === "1",
        // 过期快照先发、后台再刷：把上游那 1 秒（被墙时 25 秒）从首屏路径上摘掉。
        serveStaleImmediately: true,
      }));
      return true;
    }

    // --- global model leaderboard, second board (AIHOT page, cached locally) ---
    if (p === "/functions/tokentracker-global-models-aihot") {
      const { fetchAihotModels } = require("./aihot-models");
      json(res, await fetchAihotModels({
        home: os.homedir(),
        category: url.searchParams.get("category") || "overall",
        fetchImpl: fetch,
        force: url.searchParams.get("refresh") === "1",
        serveStaleImmediately: true,
      }));
      return true;
    }

    // --- AIHOT 「Token 羊毛」快照源（福利指南的时效参考信源，6h 缓存 + stale 回退）---
    if (p === "/functions/tokentracker-aihot-free-tokens") {
      const { fetchAihotFreeTokens } = require("./aihot-free-tokens");
      json(res, await fetchAihotFreeTokens({
        home: os.homedir(),
        fetchImpl: fetch,
        force: url.searchParams.get("refresh") === "1",
        serveStaleImmediately: true,
      }));
      return true;
    }

    // --- desktop-pet shared preferences ---
    // The pet window runs in its own WebView2 profile, so localStorage (and the
    // storage event) never cross between it and the dashboard; this endpoint is
    // the meeting point that keeps the floating quota card in sync with the
    // rows picked on the limits page.
    if (p === "/functions/tokentracker-pet-prefs") {
      const prefsFile = path.join(os.homedir(), ".tokentracker", "tracker", "pet-prefs.json");
      if (String(req.method || "GET").toUpperCase() === "POST") {
        // Shared preferences are a mutation: require the same loopback token as
        // the other write routes. The dashboard obtains it from /api/local-auth.
        if (!isAuthorizedLocalMutation(req)) {
          json(res, { error: "Unauthorized" }, 401);
          return true;
        }
        try {
          const raw = (await readBodyLimited(req, 64 * 1024)).toString("utf8");
          const body = raw.trim() ? JSON.parse(raw) : {};
          const rows = Array.isArray(body?.limitRows) ? body.limitRows : [];
          const clean = [];
          for (const item of rows) {
            if (typeof item === "string" && item.includes("::") && item.length <= 120 && !clean.includes(item)) {
              clean.push(item);
            }
            if (clean.length >= 6) break;
          }
          fs.mkdirSync(path.dirname(prefsFile), { recursive: true });
          const tmpFile = `${prefsFile}.tmp`;
          fs.writeFileSync(tmpFile, JSON.stringify({ limitRows: clean, updated_at: new Date().toISOString() }));
          fs.renameSync(tmpFile, prefsFile);
          json(res, { ok: true, limitRows: clean });
        } catch (error) {
          json(res, { error: error?.message || "invalid pet prefs body" }, 400);
        }
        return true;
      }
      return sendPetPreferences({ res, json, prefsFile });
    }

    // --- TeleAgent routed-model pricing override ---
    // TeleAgent anonymizes its gateway modelID to `routed-model`, so priced
    // rows need the owner to name the SKU the gateway actually serves. This
    // endpoint reads/writes that one-field mapping; the file lives alongside
    // pet-prefs.json in the tracker data dir. Writes are mutations and need
    // the loopback token like every other write route.
    if (p === "/functions/tokentracker-routed-model-pricing") {
      if (String(req.method || "GET").toUpperCase() === "POST") {
        if (!isAuthorizedLocalMutation(req)) {
          json(res, { error: "Unauthorized" }, 401);
          return true;
        }
        try {
          const raw = (await readBodyLimited(req, 64 * 1024)).toString("utf8");
          const body = raw.trim() ? JSON.parse(raw) : {};
          const model = typeof body?.model === "string" ? body.model.trim() : "";
          const { writeRoutedModelOverride } = require("./routed-model-pricing");
          writeRoutedModelOverride(model, { home: os.homedir() });
          json(res, { ok: true, model: model || null });
        } catch (error) {
          json(res, { error: error?.message || "invalid pricing override body" }, 400);
        }
        return true;
      }
      const { readRoutedModelOverride } = require("./routed-model-pricing");
      json(res, { model: readRoutedModelOverride({ home: os.homedir() }) });
      return true;
    }

    // --- T3 Code quota source (opt-in HTTP surface for external clients) ---
    // Read-only: relays the freshly-read Kimi coding-plan windows in the T3
    // Code v1 quota schema. Disabled (404) until TOKENTRACKER_T3_QUOTA_TOKEN is
    // provisioned; every other caller is rejected with 401. See
    // docs/t3-quota-source.md.
    if (p === "/functions/tokentracker-t3-quota") {
      if (!t3QuotaSource) {
        json(res, { error: "Quota source is disabled" }, 404);
      } else if (String(req.method).toUpperCase() !== "GET") {
        res.setHeader("Allow", "GET");
        json(res, { error: "Method Not Allowed" }, 405);
      } else if (!isT3QuotaAuthorized(req.headers?.authorization, t3QuotaSource)) {
        json(res, { error: "Unauthorized" }, 401);
      } else {
        try {
          const { getUsageLimits, USAGE_LIMITS_PROVIDER_IDS } = require("./usage-limits");
          const snapshot = await getUsageLimits({
            home: os.homedir(),
            trackerDir: trackerDataDir,
            env: process.env,
            platform: process.platform,
            // Only Kimi is needed here; skip every other provider probe so the
            // external request never reads unrelated credentials.
            hiddenProviders: USAGE_LIMITS_PROVIDER_IDS.filter((id) => id !== "kimi"),
            providerTimeoutMs: 6500,
          });
          const report = buildT3QuotaResponse(snapshot.kimi, t3QuotaSource.providerInstanceId);
          if (report) json(res, report);
          else json(res, { error: "Fresh Kimi quota unavailable" }, 503);
        } catch {
          json(res, { error: "Fresh Kimi quota unavailable" }, 503);
        }
      }
      return true;
    }

    // --- usage-limits ---
    if (p === "/functions/tokentracker-usage-limits") {
      const { getUsageLimits, resetUsageLimitsCache, normalizeHiddenProviders } = require("./usage-limits");
      try {
        // Devin quota is opt-in (Settings > Usage & Limits > Providers). An
        // explicit devin=1 without local authentication is rejected before any
        // cache reset or provider work — silently downgrading it to a disabled
        // response would misreport an enabled client as a disabled provider.
        // Authorization is evaluated unconditionally so the check never depends
        // on the user-controlled opt-in flag itself.
        const localAuthorized = isAuthorizedLocalMutation(req);
        const devinParam = url.searchParams.get("devin");
        const devinEnabled = devinParam === "1" || devinParam === "true";
        // Provider visibility gate (#956): hidden=<csv> names provider rows to
        // skip entirely — no upstream call, no credential read. Like devin=1,
        // an explicit list is honored only together with the loopback auth
        // header (letting an unauthenticated caller scope the fetch would let
        // it pick exactly which credentials to leave alone). Unknown ids are
        // dropped by the normalizer, so the gate only ever narrows.
        const hiddenProviders = normalizeHiddenProviders(url.searchParams.get("hidden"));
        const refreshParam = url.searchParams.get("refresh");
        const forceRefresh = refreshParam === "1" || refreshParam === "true";
        if ((devinEnabled || hiddenProviders || forceRefresh) && !localAuthorized) {
          json(res, { error: "Unauthorized" }, 401);
          return true;
        }
        if (forceRefresh) {
          resetUsageLimitsCache();
        }
        const data = await getUsageLimits({
          home: os.homedir(),
          env: process.env,
          platform: process.platform,
          // Punches through the Claude disk fresh-cache (but not the 429
          // cooldown) — an explicit user refresh should hit upstream.
          forceRefresh,
          devinEnabled,
          hiddenProviders,
        });
        // 三态用量门禁（2026-11-22，案例=Qoder CN 11-02 断供）：只做加法——
        // usage_gaps 是纯增量字段，判定只读会话索引（session.queue.jsonl 旁路
        // 直读，冷侧 ~60s 的完整扫描不进请求路径）与本机用量队列；会话索引
        // 滞后 >15min 时后台补一次构建（TTL 内自动去重），下次取数自愈。
        // 门禁任何异常都不得拖垮限额载荷。
        let usageGaps = null;
        try {
          const tzCtx = getTimeZoneContext(url);
          const { computeSourceUsageGaps } = require("./source-usage-gap");
          const sidecarPath = path.join(path.dirname(qp), "session.queue.jsonl");
          const { gaps, sidecarMtimeMs } = await readUsageGapsCached({
            sidecarPath,
            timeZone: tzCtx.timeZone,
            offsetMinutes: tzCtx.offsetMinutes,
            readSidecar: readSidecarGapRows,
            computeGaps: computeSourceUsageGaps,
            loadQueueRows: () => loadSessionQueueRows(),
          });
          usageGaps = gaps;
          const sidecarStale = !sidecarMtimeMs || Date.now() - sidecarMtimeMs > 15 * 60_000;
          if (sidecarStale && !isolatedTrackerDataDir && qp === defaultQueuePath) {
            spawnSessionsWarmupChild();
          }
        } catch (gapError) {
          console.warn("[LocalAPI] usage gap gate failed:", gapError?.message || gapError);
        }
        json(res, usageGaps ? { ...data, usage_gaps: usageGaps } : data);
      } catch (e) {
        json(res, { error: e?.message || "Unknown error" }, 500);
      }
      return true;
    }

    // --- gemini-web-cookie (POST) ---
    // The Gemini app usage page has no public OAuth quota API. Persist the
    // user-supplied Cookie header locally; it is never echoed or forwarded to
    // any host except gemini.google.com by the quota reader.
    if (p === "/functions/tokentracker-gemini-web-cookie") {
      if (String(req.method || "GET").toUpperCase() !== "POST") {
        json(res, { error: "Method Not Allowed" }, 405);
        return true;
      }
      if (!isAuthorizedLocalMutation(req)) {
        json(res, { error: "Unauthorized" }, 401);
        return true;
      }
      try {
        const raw = (await readBodyLimited(req, 64 * 1024)).toString("utf8");
        const body = raw.trim() ? JSON.parse(raw) : {};
        const { writeGeminiWebCookie, clearGeminiWebCookie } = require("./gemini-web-quota");
        const result = body?.clear === true
          ? clearGeminiWebCookie({ home: os.homedir(), env: process.env })
          : writeGeminiWebCookie({ home: os.homedir(), cookie: body?.cookie });
        if (result.saved === false) {
          json(res, { error: result.error || "invalid_cookie" }, 400);
          return true;
        }
        try { require("./usage-limits").resetUsageLimitsCache(); } catch {}
        json(res, result);
      } catch (e) {
        json(res, { error: e?.message || "Failed to save cookie" }, 400);
      }
      return true;
    }

    // --- opendesign-cookie (POST) ---
    // Persist a hand-copied open-design.ai Cookie header from the limits
    // page paste box. Same contract as qoder-cookie: loopback auth required,
    // POST only, the value is never echoed back.
    if (p === "/functions/tokentracker-opendesign-cookie") {
      if (String(req.method || "GET").toUpperCase() !== "POST") {
        json(res, { error: "Method Not Allowed" }, 405);
        return true;
      }
      if (!isAuthorizedLocalMutation(req)) {
        json(res, { error: "Unauthorized" }, 401);
        return true;
      }
      try {
        const raw = (await readBodyLimited(req, 64 * 1024)).toString("utf8");
        const body = raw.trim() ? JSON.parse(raw) : {};
        const cookie = typeof body?.cookie === "string" ? body.cookie : "";
        const { writeCookieFile } = require("./opendesign-limits");
        const result = writeCookieFile({ home: os.homedir(), cookie });
        // A normalized-but-rejected cookie must not masquerade as success:
        // the paste box keys its "Saved" state off HTTP status, so an
        // invalid cookie answers 400 like qoder-cookie does.
        if (result.saved === false) {
          json(res, { error: "invalid_cookie" }, 400);
          return true;
        }
        json(res, result);
      } catch (e) {
        json(res, { error: e?.message || "Failed to save cookie" }, 400);
      }
      return true;
    }

    // --- mistral-cookie (POST) ---
    // Persist a hand-copied Mistral Admin Cookie header. Same contract as
    // opendesign-cookie: loopback auth, POST only, never echoed back, and a
    // normalized-but-rejected value answers 400 instead of a fake 200.
    if (p === "/functions/tokentracker-mistral-cookie") {
      if (String(req.method || "GET").toUpperCase() !== "POST") {
        json(res, { error: "Method Not Allowed" }, 405);
        return true;
      }
      if (!isAuthorizedLocalMutation(req)) {
        json(res, { error: "Unauthorized" }, 401);
        return true;
      }
      try {
        const raw = (await readBodyLimited(req, 64 * 1024)).toString("utf8");
        const body = raw.trim() ? JSON.parse(raw) : {};
        const cookie = typeof body?.cookie === "string" ? body.cookie : "";
        const { writeCookieFile } = require("./mistral-limits");
        const result = writeCookieFile({ home: os.homedir(), cookie });
        if (result.saved === false) {
          json(res, { error: "invalid_cookie" }, 400);
          return true;
        }
        json(res, result);
      } catch (e) {
        json(res, { error: e?.message || "Failed to save cookie" }, 400);
      }
      return true;
    }

    // --- openai-credits-credentials (POST) ---
    // Persist the OpenAI Platform session bearer and organization id copied
    // from the billing page's credit_grants request. Both fields are session
    // credentials: loopback auth, POST only, never echoed back.
    if (p === "/functions/tokentracker-openai-credits-credentials") {
      if (String(req.method || "GET").toUpperCase() !== "POST") {
        json(res, { error: "Method Not Allowed" }, 405);
        return true;
      }
      if (!isAuthorizedLocalMutation(req)) {
        json(res, { error: "Unauthorized" }, 401);
        return true;
      }
      try {
        const raw = (await readBodyLimited(req, 64 * 1024)).toString("utf8");
        const body = raw.trim() ? JSON.parse(raw) : {};
        const sessionBearer = typeof body?.sessionBearer === "string" ? body.sessionBearer : "";
        const organization = typeof body?.organization === "string" ? body.organization : "";
        const { writeCredentialsFile } = require("./openai-credits-limits");
        const result = writeCredentialsFile({ home: os.homedir(), sessionBearer, organization });
        if (result.saved === false) {
          json(res, { error: result.error || "invalid_credentials" }, 400);
          return true;
        }
        json(res, result);
      } catch (e) {
        json(res, { error: e?.message || "Failed to save credentials" }, 400);
      }
      return true;
    }

    // --- hark-cookie (POST) ---
    // Persist a hand-copied Hark session token from the limits page paste
    // box. Same contract as opendesign-cookie: loopback auth required, POST
    // only, never echoed back, and a normalized-but-rejected value answers
    // 400 instead of a fake 200.
    if (p === "/functions/tokentracker-hark-cookie") {
      if (String(req.method || "GET").toUpperCase() !== "POST") {
        json(res, { error: "Method Not Allowed" }, 405);
        return true;
      }
      if (!isAuthorizedLocalMutation(req)) {
        json(res, { error: "Unauthorized" }, 401);
        return true;
      }
      try {
        const raw = (await readBodyLimited(req, 64 * 1024)).toString("utf8");
        const body = raw.trim() ? JSON.parse(raw) : {};
        const { writeCookieFile, clearCookieFile } = require("./hark-limits");
        if (body?.clear === true) {
          const cleared = clearCookieFile({ home: os.homedir() });
          json(res, cleared.saved === false ? { error: cleared.error || "clear_failed" } : cleared, cleared.saved === false ? 400 : 200);
          return true;
        }
        const cookie = typeof body?.cookie === "string" ? body.cookie : "";
        const result = writeCookieFile({ home: os.homedir(), cookie });
        if (result.saved === false) {
          // Forward the real cause (invalid value vs. permissions/disk) —
          // a failed write must not masquerade as a bad token.
          json(res, { error: result.error || "invalid_cookie" }, 400);
          return true;
        }
        json(res, result);
      } catch (e) {
        json(res, { error: e?.message || "Failed to save cookie" }, 400);
      }
      return true;
    }

    // --- deepseek-key (POST) ---
    // Persist the DeepSeek credentials pasted into the limits page card: the
    // required open-platform API key plus the optional console web token
    // (TM #1442 fee line). Writes deepseek-credentials.json — the same file
    // the usage fetch reads; loopback auth required, values never echoed.
    if (p === "/functions/tokentracker-deepseek-key") {
      if (String(req.method || "GET").toUpperCase() !== "POST") {
        json(res, { error: "Method Not Allowed" }, 405);
        return true;
      }
      if (!isAuthorizedLocalMutation(req)) {
        json(res, { error: "Unauthorized" }, 401);
        return true;
      }
      try {
        const raw = (await readBodyLimited(req, 64 * 1024)).toString("utf8");
        const body = raw.trim() ? JSON.parse(raw) : {};
        const apiKey = typeof body?.api_key === "string" ? body.api_key.trim() : "";
        if (!apiKey) {
          json(res, { error: "api_key is required" }, 400);
          return true;
        }
        const { normalizeDeepseekWebToken } = require("./deepseek-limits");
        const webToken = normalizeDeepseekWebToken(body?.web_token);
        const file = path.join(getTrackerRootDir({ home: os.homedir() }), "deepseek-credentials.json");
        fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
        fs.writeFileSync(file, JSON.stringify({ api_key: apiKey, ...(webToken ? { web_token: webToken } : {}) }, null, 2), { mode: 0o600 });
        try { fs.chmodSync(file, 0o600); } catch { /* best effort */ }
        json(res, { saved: true });
      } catch (e) {
        json(res, { error: e?.message || "Failed to save credentials" }, 400);
      }
      return true;
    }
    // --- today-cookie (POST) ---
    // Persist a hand-copied Today (todayai.cn) session token from the limits
    // page paste box. Same contract as hark-cookie: loopback auth required,
    // POST only, never echoed back, and a normalized-but-rejected value
    // answers 400 instead of a fake 200.
    if (p === "/functions/tokentracker-today-cookie") {
      if (String(req.method || "GET").toUpperCase() !== "POST") {
        json(res, { error: "Method Not Allowed" }, 405);
        return true;
      }
      if (!isAuthorizedLocalMutation(req)) {
        json(res, { error: "Unauthorized" }, 401);
        return true;
      }
      try {
        const raw = (await readBodyLimited(req, 64 * 1024)).toString("utf8");
        const body = raw.trim() ? JSON.parse(raw) : {};
        const { writeCookieFile, clearCookieFile } = require("./today-limits");
        if (body?.clear === true) {
          const cleared = clearCookieFile({ home: os.homedir() });
          json(res, cleared.saved === false ? { error: cleared.error || "clear_failed" } : cleared, cleared.saved === false ? 400 : 200);
          return true;
        }
        const cookie = typeof body?.cookie === "string" ? body.cookie : "";
        const result = writeCookieFile({ home: os.homedir(), cookie });
        if (result.saved === false) {
          // Forward the real cause (invalid value vs. permissions/disk) —
          // a failed write must not masquerade as a bad token.
          json(res, { error: result.error || "invalid_cookie" }, 400);
          return true;
        }
        json(res, result);
      } catch (e) {
        json(res, { error: e?.message || "Failed to save cookie" }, 400);
      }
      return true;
    }
    // --- opencode-go-key (POST) ---
    // Persist the OpenCode Go credential pasted into the limits page card.
    // Same contract as the cookie paste boxes: loopback auth required, POST
    // only, never echoed back. Two shapes are accepted and share one file
    // (~/.tokentracker/opencode-go-credentials.json):
    //   { apiKey }  — the official usage API key (authoritative)
    //   { cookie }  — the signed-in opencode.ai `auth` cookie (legacy scrape)
    // so a user without an API key can still get the three windows, and saving
    // either one keeps the other. The previous macOS-only `launchctl setenv`
    // hint was unusable on Windows, which is why this route exists.
    if (p === "/functions/tokentracker-opencode-go-key") {
      if (String(req.method || "GET").toUpperCase() !== "POST") {
        json(res, { error: "Method Not Allowed" }, 405);
        return true;
      }
      if (!isAuthorizedLocalMutation(req)) {
        json(res, { error: "Unauthorized" }, 401);
        return true;
      }
      try {
        const raw = (await readBodyLimited(req, 64 * 1024)).toString("utf8");
        const body = raw.trim() ? JSON.parse(raw) : {};
        const {
          writeCredentialsFile,
          clearCredentials,
        } = require("./opencode-go-limits");
        if (body?.clear === true) {
          json(res, clearCredentials({ home: os.homedir() }));
          return true;
        }
        const result = writeCredentialsFile({
          home: os.homedir(),
          apiKey: typeof body?.apiKey === "string" ? body.apiKey : undefined,
          authCookie: typeof body?.cookie === "string" ? body.cookie : undefined,
          workspaceId: typeof body?.workspaceId === "string" ? body.workspaceId : undefined,
        });
        // The paste box keys its "Saved" state off the HTTP status, so a
        // rejected value must answer 400 rather than a fake-success 200.
        if (result.saved === false) {
          json(res, { error: result.error || "invalid_credentials" }, 400);
          return true;
        }
        json(res, result);
      } catch (e) {
        json(res, { error: e?.message || "Failed to save credential" }, 400);
      }
      return true;
    }

    // --- qoder-cookie (POST) ---
    // Persist a hand-copied Qoder website cookie from the limits page paste
    // box. The cookie is a session credential, so this is a local mutation:
    // loopback auth required, POST only, and the value is never echoed back.
    if (p === "/functions/tokentracker-qoder-cookie") {
      if (String(req.method || "GET").toUpperCase() !== "POST") {
        json(res, { error: "Method Not Allowed" }, 405);
        return true;
      }
      if (!isAuthorizedLocalMutation(req)) {
        json(res, { error: "Unauthorized" }, 401);
        return true;
      }
      try {
        const raw = (await readBodyLimited(req, 64 * 1024)).toString("utf8");
        const body = raw.trim() ? JSON.parse(raw) : {};
        const namespace = body?.namespace === "intl" ? undefined : "cn";
        const cookie = typeof body?.cookie === "string" ? body.cookie : "";
        const { writeQoderCookieFile } = require("./qoder-limits");
        const result = writeQoderCookieFile({ home: os.homedir(), namespace, cookie });
        json(res, result);
      } catch (e) {
        json(res, { error: e?.message || "Failed to save cookie" }, 400);
      }
      return true;
    }

    return false;
  };
}

function __setTraeFoldStateForTest({ byModel = null, recognizedRate = 0, edition = "trae-cn" } = {}) {
  traeFoldByEdition = traeFoldByEdition || {
    "trae-cn": emptyTraeEditionState(),
    trae: emptyTraeEditionState(),
  };
  if (!traeFoldByEdition[edition]) traeFoldByEdition[edition] = emptyTraeEditionState();
  traeFoldByEdition[edition] = { byModel: byModel || {}, recognizedRate: Number(recognizedRate) || 0 };
  traeFoldLoadedAt = Date.now();
}

module.exports = {
  createLocalApiHandler,
  // AStudio 会话按「最近活跃日」归属 + 按会话身份去重，测试直接验这两条。
  astudioSidecarUsageRows,
  // Compaction tool reuses the exact reader hooks so a compacted queue is
  // byte-equivalent in semantics to what the live readers fold.
  readQueueData,
  // The pending overlay's own view of the queue (now vs. at-upload folds), kept
  // next to the reader so both fold with identical key + supersede rules.
  readQueueOverlayRows,
  resolveQueueRow,
  normalizeQueueRow,
  queueRowFoldKey,
  __setTraeFoldStateForTest,
  foldTraeRowCost,
  primeTraeFoldState,
  resolveAllowedInsforgeBaseUrl,
  resolveQueuePath,
  // Exported for cross-consumer tests (pricing + native contract lock).
  MODEL_PRICING,
  getModelPricing,
  computeRowCost,
  ensurePricingLoaded,
  // Shared legacy-row correction so every queue reader (main queue, project
  // queue, wrapped aggregator) reports the same numbers for the same data.
  normalizeQueueRow,
  // Machine-stable identity (config.json machineId) — shared with
  // `tracker device-login`; the hostname is only a human-readable label.
  getOrCreateMachineId,
  computeStableMachineId,
  getSystemDeviceName,
  // Local achievement compute — exported for test/local-achievements.test.js.
  computeLocalAchievements,
  resolveQueueRow,
  computeLocalLeaderboard,
  LOCAL_BADGE_THRESHOLDS,
  CLOUD_PARITY_BADGE_THRESHOLDS,
  ALL_LOCAL_BADGE_THRESHOLDS,
};
