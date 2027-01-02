"use strict";

const fssync = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const readline = require("node:readline");
const { ensureDir } = require("../../fs");
const wsl = require("../../wsl-probe");
const {
  addTotals,
  bucketKey,
  expandHomePath,
  getHourlyBucket,
  getProjectBucket,
  normalizeModelInput,
  parseBucketKey,
  projectBucketKey,
  toNonNegativeInt,
  toUtcHalfHourStart,
} = require("../core/shared");
const {
  collectPiStyleSessionFiles,
  decidePiCodingAgentDirOwner,
  pickWin32ProviderPath,
  readPiStyleSessionCwd,
} = require("../core/pi-style");

// ─────────────────────────────────────────────────────────────────────────────
// pi (@mariozechner/pi-coding-agent) — passive JSONL reader
// (~/.pi/agent/sessions/**/*.jsonl)
//
// Same on-disk session format as oh-my-pi (omp): one JSONL file per session,
// first line type:"session" header, then a tree of message/model_change/etc.
// records. Token usage lives on type:"message" entries with role:"assistant"
// under message.usage.
//
// PI_CODING_AGENT_DIR is shared with omp (both upstream tools document it).
// resolvePiAgentDir / resolveOmpAgentDir use decidePiCodingAgentDirOwner to
// route the override to exactly one provider so the same sessions dir is
// never scanned twice.
// ─────────────────────────────────────────────────────────────────────────────

function resolvePiHome(env = process.env) {
  const home = env.HOME || require("node:os").homedir();
  if (process.platform === "win32") {
    return pickWin32ProviderPath({
      env,
      nativeValue: path.join(home, ".pi"),
      wslProviderDir: ".pi",
    });
  }
  return path.join(home, ".pi");
}

function resolvePiAgentDir(env = process.env) {
  if (env.TOKENTRACKER_PI_AGENT_DIR) {
    return expandHomePath(env.TOKENTRACKER_PI_AGENT_DIR, env);
  }
  if (env.PI_CODING_AGENT_DIR && decidePiCodingAgentDirOwner(env) === "pi") {
    return expandHomePath(env.PI_CODING_AGENT_DIR, env);
  }
  const piHome = resolvePiHome(env);
  return piHome ? path.join(piHome, "agent") : null;
}

function resolvePiSessionFiles(env = process.env) {
  const agentDir = resolvePiAgentDir(env);
  if (!agentDir) return [];
  const sessionsDir = path.join(agentDir, "sessions");
  if (!fssync.existsSync(sessionsDir)) return [];
  const files = [];
  const walk = (dir) => {
    let entries;
    try { entries = fssync.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        files.push(full);
      }
    }
  };
  try {
    for (const cwdDir of fssync.readdirSync(sessionsDir)) {
      const cwdPath = path.join(sessionsDir, cwdDir);
      let stat;
      try { stat = fssync.statSync(cwdPath); } catch { continue; }
      if (!stat.isDirectory()) continue;
      walk(cwdPath);
    }
  } catch {
    // ignore — return what we have
  }
  // Multica launches pi headless with a dedicated flat session dir:
  //   ~/.multica/pi-sessions/<session-id>.jsonl
  // Scan it too so orchestrated runs are counted alongside TUI sessions.
  try {
    const seen = new Set(files);
    const multicaSessionsDir = path.join(
      env.HOME || require("node:os").homedir(),
      ".multica",
      "pi-sessions",
    );
    for (const entry of fssync.readdirSync(multicaSessionsDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
      const full = path.join(multicaSessionsDir, entry.name);
      if (!seen.has(full)) {
        seen.add(full);
        files.push(full);
      }
    }
  } catch {
    // ignore — no Multica install
  }
  files.sort((a, b) => a.localeCompare(b));
  return files;
}

function resolvePiDefaultModel() {
  // pi has no global default model; model is per-message.
  return "pi-unknown";
}

// Prime Agent (PrimeIntellect-ai/prime-agent) persists the same metadata-only
// assistant usage envelope as pi, but uses a flat sessions directory:
//   ~/.prime/agent/sessions/<session-id>.jsonl
// Keep its path and cursor namespace independent from pi so installations of
// both tools can never suppress or double-count each other.
function resolvePrimeAgentHome(env = process.env) {
  if (env.TOKENTRACKER_PRIME_AGENT_HOME) {
    return expandHomePath(env.TOKENTRACKER_PRIME_AGENT_HOME, env);
  }
  const home = env.HOME || require("node:os").homedir();
  if (process.platform === "win32") {
    return pickWin32ProviderPath({
      env,
      nativeValue: path.join(home, ".prime"),
      wslProviderDir: ".prime",
    });
  }
  return path.join(home, ".prime");
}

function resolvePrimeAgentDir(env = process.env) {
  if (env.TOKENTRACKER_PRIME_AGENT_DIR) {
    return expandHomePath(env.TOKENTRACKER_PRIME_AGENT_DIR, env);
  }
  const primeHome = resolvePrimeAgentHome(env);
  return primeHome ? path.join(primeHome, "agent") : null;
}

function resolvePrimeAgentSessionFiles(env = process.env) {
  const agentDir = resolvePrimeAgentDir(env);
  if (!agentDir) return [];
  const files = [];
  const walk = (dir) => {
    let entries;
    try { entries = fssync.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.endsWith(".jsonl")) files.push(full);
    }
  };
  // RLM child transcripts live in the sibling session-artifacts tree and are
  // regular Pi sessions: their header carries parentSession/rlmDepth and each
  // child's assistant messages count its own usage. rlm-subagents.jsonl is an
  // index, not a transcript.
  for (const sub of ["sessions", "session-artifacts"]) {
    const dir = path.join(agentDir, sub);
    if (fssync.existsSync(dir)) walk(dir);
  }
  return files
    .filter((filePath) => path.basename(filePath) !== "rlm-subagents.jsonl")
    .sort((a, b) => a.localeCompare(b));
}

function resolvePrimeAgentDefaultModel() {
  return "prime-agent-unknown";
}

// Pi is a router: the same session can send turns to Anthropic, GitHub
// Copilot, or another backend. Keep provider names in the queue source so
// those turns cannot collapse into one bucket (or inherit the wrong pricing).
// Missing providers are deliberately kept on the historical `pi` source for
// compatibility with older session formats and already-synced data.
function piSourceForProvider(provider) {
  if (typeof provider !== "string" || !provider.trim()) return "pi";
  const slug = provider
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return slug ? `pi-${slug}` : "pi";
}

function primeAgentSourceForProvider(provider) {
  if (typeof provider !== "string" || !provider.trim()) return "prime-agent";
  const slug = provider
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return slug ? `prime-agent-${slug}` : "prime-agent";
}

// Maps one parsed JSONL line to { id, message, timestamp } or null. pi-family
// files wrap each record as { type: "message", id, timestamp, message }.
function readPiMessageEntry(entry) {
  if (!entry || entry.type !== "message") return null;
  return {
    id: typeof entry.id === "string" && entry.id ? entry.id : null,
    message: entry.message,
    timestamp: entry.timestamp,
  };
}

// Model calls pi makes outside an assistant message: compaction, branch
// summaries and `usage` entries (cache warming, extensions). Only `usage`
// entries name their own model; the others inherit the session's current
// route. `kind: "subagent"` is excluded because pi-subagents repeats a
// child's tokens in the parent while the child transcript is already counted.
function readPiSideUsage(entry) {
  let side = null;
  if (entry?.type === "compaction" || entry?.type === "branch_summary") {
    side = { usage: entry.usage };
  } else if (entry?.type === "usage" && entry.kind !== "subagent") {
    side = { provider: entry.provider, model: entry.model, usage: entry.usage };
  }
  return side?.usage && typeof side.usage === "object" ? side : null;
}

// The model and provider a pi session is on after this entry, or null when the
// entry does not say. Usage that names no model is attributed to it.
function piRouteFromEntry(entry) {
  const at = entry?.type === "model_change"
    ? { provider: entry.provider, model: entry.modelId || entry.model }
    : entry?.type === "message" && entry.message?.role === "assistant" ? entry.message : null;
  return typeof at?.model === "string" && at.model.trim()
    ? { provider: at.provider, model: at.model }
    : null;
}

// Resume mid-file: find the last model route in the already-consumed prefix so
// a compaction/usage entry at the start of the tail is still attributed to the
// model the session was actually on.
async function readPiRouteBefore(filePath, endOffset) {
  if (!(endOffset > 0)) return null;
  let route = null;
  const stream = fssync.createReadStream(filePath, { encoding: "utf8", start: 0, end: endOffset - 1 });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of rl) {
      if (!line || !line.trim()) continue;
      let entry;
      try { entry = JSON.parse(line); } catch { continue; }
      route = piRouteFromEntry(entry) || route;
    }
  } finally {
    rl.close();
    stream.destroy();
  }
  return route;
}

function parsePiRawLine(line) {
  if (!line || !line.trim()) return null;
  try { return JSON.parse(line); } catch { return null; }
}

async function readPiEntryWithSideUsage(entry, state, filePath, prefixEnd, readEntry) {
  if (!entry) return null;
  const route = piRouteFromEntry(entry);
  if (route) state.route = route;
  const side = readPiSideUsage(entry);
  if (!side) return readEntry(entry);
  const sideModel = typeof side.model === "string" && side.model.trim() ? side.model : "";
  if (!sideModel && state.route === undefined) {
    state.route = await readPiRouteBefore(filePath, prefixEnd);
  }
  const provider = side.provider || state.route?.provider;
  const model = sideModel || state.route?.model;
  return {
    id: typeof entry.id === "string" && entry.id ? entry.id : null,
    message: {
      role: "assistant",
      ...(provider ? { provider } : {}),
      ...(model ? { model } : {}),
      usage: side.usage,
    },
    timestamp: entry.timestamp,
    side: true,
  };
}

// Prime Agent RLM adds standalone usage records ({ type: "usage", provider,
// model, usage, ... }) beside pi's message lines. child_usage_attributed
// metadata is never counted: each child transcript carries its own usage
// under its own session, so counting the attribution rows too would double
// the children's tokens.
function readPrimeAgentEntry(entry) {
  if (!entry || typeof entry !== "object") return null;
  if (entry.type === "message") return readPiMessageEntry(entry);
  if (entry.type === "usage" && entry.usage && typeof entry.usage === "object") {
    return {
      id: typeof entry.id === "string" && entry.id ? entry.id : null,
      message: {
        role: "assistant",
        provider: entry.provider,
        model: entry.model,
        usage: entry.usage,
        timestamp: entry.timestamp,
      },
      timestamp: entry.timestamp,
    };
  }
  return null;
}

// ─────────────────────────────────────────────────────────────────────────────
// DeepAI Code (DeepAI's Electron coding agent, ~/.deepai-code) — passive reader
// (upstream TT #1133, v1.5.25)
//
// DeepAI Code embeds pi and launches it with its own agent directory, so the
// sessions are plain pi JSONL and reuse the pi-family parser verbatim:
//   ~/.deepai-code/userdata/deepai/pi/<scope>/sessions/--<cwd>--/<ts>_<id>.jsonl
//
// Records carry pi-shaped usage (input excludes cacheRead) and every message is
// stamped provider:"deepai" with a DeepAI gateway model id (deepseek-v4.1-flash,
// glm-5.3-flash, deepai-cyber, ...). DeepAI bills these through its own plan and
// the app always reports usage.cost.total = 0, so the cost block is ignored and
// normal pricing applies. The app ships signed-release only, so it lands in a
// userdata dir (`~/.deepai-code/userdata`) rather than a roamed profile.
// ─────────────────────────────────────────────────────────────────────────────

const DEEPAI_CODE_SOURCE = "deepai";

function resolveDeepaiCodeUserdataDir(env = process.env) {
  if (env.TOKENTRACKER_DEEPAI_CODE_USERDATA) {
    return expandHomePath(env.TOKENTRACKER_DEEPAI_CODE_USERDATA.trim(), env);
  }
  const home = env.HOME || require("node:os").homedir();
  if (process.platform === "win32") {
    return pickWin32ProviderPath({
      env,
      nativeValue: path.join(home, ".deepai-code", "userdata"),
      wslProviderDir: ".deepai-code/userdata",
    });
  }
  return path.join(home, ".deepai-code", "userdata");
}

// Each embedded pi runtime keeps its own agent dir at
// <userdata>/deepai/pi/<scope>/ — today only "deepai", but the scope segment
// is app-owned, so discover them instead of hardcoding one.
function resolveDeepaiCodeAgentDirs(env = process.env) {
  if (env.TOKENTRACKER_DEEPAI_CODE_AGENT_DIR) {
    return [expandHomePath(env.TOKENTRACKER_DEEPAI_CODE_AGENT_DIR.trim(), env)];
  }
  const userdataDir = resolveDeepaiCodeUserdataDir(env);
  if (!userdataDir) return [];
  const piRoot = path.join(userdataDir, "deepai", "pi");
  const discovered = [];
  let entries = [];
  try { entries = fssync.readdirSync(piRoot, { withFileTypes: true }); } catch { entries = []; }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const agentDir = path.join(piRoot, entry.name);
    if (fssync.existsSync(path.join(agentDir, "sessions"))) discovered.push(agentDir);
  }
  if (discovered.length > 0) {
    discovered.sort((a, b) => a.localeCompare(b));
    return discovered;
  }
  // No sessions on disk yet — return the canonical path so status can report
  // it consistently with the other passive providers.
  return [path.join(piRoot, "deepai")];
}

function resolveDeepaiCodeSessionsDir(env = process.env) {
  const agentDirs = resolveDeepaiCodeAgentDirs(env);
  return agentDirs.length > 0 ? path.join(agentDirs[0], "sessions") : null;
}

// Same discovery walk as pi/OmO; the agent dirs are DeepAI-owned paths, so the
// shared helper is reused instead of duplicated.
function resolveDeepaiCodeSessionFiles(env = process.env) {
  const files = [];
  for (const agentDir of resolveDeepaiCodeAgentDirs(env)) {
    files.push(...collectPiStyleSessionFiles(agentDir));
  }
  files.sort((a, b) => a.localeCompare(b));
  return files;
}

// ─────────────────────────────────────────────────────────────────────────────
// MiniMax Code (MiniMax's desktop coding agent) — passive JSONL reader
// (~/.minimax/v2/sessions/YYYY/MM/DD/<HH-MM-SS-mmm>-session_<id>/messages.jsonl)
//
// Records carry pi-shaped usage (input excludes cacheRead) and a ms-epoch
// message.timestamp, but have no type:"message" wrapper and dedupe on the
// top-level message_id. MiniMax Code routes to many upstream models and records
// the model per message. Its usage.cost block is always 0, so it is ignored in
// favor of normal pricing. Migrated legacy sessions replay as model
// "historical-transcript" with all-zero usage and are dropped by the engine's
// zero-token guard. There is no cwd header, so no project attribution.
// ─────────────────────────────────────────────────────────────────────────────

const MINIMAX_CODE_SOURCE = "minimax-code";
const MINIMAX_CODE_SESSION_FILE = "messages.jsonl";
// sessions / YYYY / MM / DD / <session dir> / messages.jsonl
const MINIMAX_CODE_MAX_SESSION_DEPTH = 5;

function resolveMinimaxCodeHome(env = process.env) {
  if (env.TOKENTRACKER_MINIMAX_HOME) return expandHomePath(env.TOKENTRACKER_MINIMAX_HOME, env);
  const home = env.HOME || require("node:os").homedir();
  if (process.platform === "win32") {
    return pickWin32ProviderPath({
      env,
      nativeValue: path.join(home, ".minimax"),
      wslProviderDir: ".minimax",
    });
  }
  return path.join(home, ".minimax");
}

function resolveMinimaxCodeSessionsDir(env = process.env) {
  const minimaxHome = resolveMinimaxCodeHome(env);
  return minimaxHome ? path.join(minimaxHome, "v2", "sessions") : null;
}

function resolveMinimaxCodeSessionFiles(env = process.env) {
  const sessionsDir = resolveMinimaxCodeSessionsDir(env);
  if (!sessionsDir) return [];
  const files = [];
  const walk = (dir, depth) => {
    let entries;
    try { entries = fssync.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (depth < MINIMAX_CODE_MAX_SESSION_DEPTH) walk(fullPath, depth + 1);
      } else if (entry.isFile() && entry.name === MINIMAX_CODE_SESSION_FILE && depth > 1) {
        files.push(fullPath);
      }
    }
  };
  walk(sessionsDir, 1);
  files.sort((a, b) => a.localeCompare(b));
  return files;
}

function parseStrictNonNegInt(value) {
  if (value === undefined) return 0;
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!/^\d+$/.test(trimmed)) return null;
    const n = Number(trimmed);
    return Number.isSafeInteger(n) && n >= 0 ? n : null;
  }
  return null;
}

function readMinimaxAdvisorEntry(entry) {
  const msg = entry?.message;
  if (!msg || typeof msg !== "object" || msg.role !== "toolResult" || msg.toolName !== "advisor") {
    return null;
  }
  const details = msg.details;
  if (!details || typeof details !== "object") return null;
  const provider = typeof details.providerId === "string" ? details.providerId.trim() : "";
  const model = typeof details.modelId === "string" ? details.modelId.trim() : "";
  if (!provider || !model) return null;
  const input = parseStrictNonNegInt(details.inputTokens);
  const output = parseStrictNonNegInt(details.outputTokens);
  if (input === null || output === null || !Number.isSafeInteger(input + output) || input + output <= 0) return null;
  return {
    id: typeof entry.message_id === "string" && entry.message_id ? entry.message_id : null,
    isAdvisorResult: true,
    message: {
      role: "assistant",
      provider,
      model,
      timestamp: msg.timestamp,
      usage: {
        input,
        output,
        cacheRead: 0,
        cacheWrite: 0,
        reasoningTokens: 0,
        totalTokens: input + output,
      },
    },
    timestamp: null,
  };
}

function readMinimaxCodeEntry(entry) {
  if (!entry || typeof entry !== "object" || !entry.message) return null;
  const advisor = readMinimaxAdvisorEntry(entry);
  if (advisor) return advisor;
  return {
    id: typeof entry.message_id === "string" && entry.message_id ? entry.message_id : null,
    message: entry.message,
    timestamp: null,
  };
}

function createPiFamilyAdapter({
  normalizeHourlyState,
  normalizeProjectState,
  enqueueTouchedBuckets,
  enqueueTouchedProjectBuckets,
  resolveProjectContextForPath,
}) {
  async function parsePiLikeIncremental({
    sessionFiles,
    cursors,
    queuePath,
    projectQueuePath,
    publicRepoResolver,
    onProgress,
    env,
    defaultModel,
    stateKey,
    resolveSessionFiles,
    resolveDefaultModel,
    sourceForProvider,
    readEntry = readPiMessageEntry,
    sideUsage = false,
    advisorBackfillVersion = null,
  } = {}) {
    await ensureDir(path.dirname(queuePath));
    const projectEnabled = typeof projectQueuePath === "string" && projectQueuePath.length > 0;
    const providerState = cursors[stateKey] && typeof cursors[stateKey] === "object"
      ? cursors[stateKey]
      : {};
    const seenIds = new Set(Array.isArray(providerState.seenIds) ? providerState.seenIds : []);
    const fileOffsets =
      providerState.fileOffsets && typeof providerState.fileOffsets === "object"
        ? { ...providerState.fileOffsets }
        : {};

    const projectSeenIds = new Set(Array.isArray(providerState.projectSeenIds) ? providerState.projectSeenIds : []);
    const projectFileOffsets = { ...(providerState.projectFileOffsets || {}) };

    const files = Array.isArray(sessionFiles)
      ? sessionFiles
      : resolveSessionFiles(env || process.env);
    const fallbackModel = defaultModel || resolveDefaultModel();

    if (files.length === 0) {
      cursors[stateKey] = {
        ...providerState,
        seenIds: Array.from(seenIds),
        fileOffsets,
        updatedAt: new Date().toISOString(),
      };
      return { recordsProcessed: 0, eventsAggregated: 0, bucketsQueued: 0, projectBucketsQueued: 0 };
    }

    const hourlyState = normalizeHourlyState(cursors?.hourly);
    const touchedBuckets = new Set();
    const projectState = projectEnabled ? normalizeProjectState(cursors?.projectHourly) : null;
    const projectTouchedBuckets = projectEnabled ? new Set() : null;
    const projectMetaCache = projectEnabled ? new Map() : null;
    const publicRepoCache = projectEnabled ? new Map() : null;
    // Both queues must publish before cursor progress is acknowledged. Normalized
    // bucket maps still alias their values, so stage this provider's buckets to
    // keep a failed project append from mutating the caller's aggregate state.
    const family = sourceForProvider(null);
    const ownsSource = (source) => source === family || source.startsWith(`${family}-`);
    hourlyState.groupQueued = { ...(hourlyState.groupQueued || {}) };
    for (const [key, bucket] of Object.entries(hourlyState.buckets)) {
      if (ownsSource(parseBucketKey(key).source || "")) {
        hourlyState.buckets[key] = { ...bucket, totals: { ...bucket.totals } };
      }
    }
    if (projectState) {
      for (const [key, bucket] of Object.entries(projectState.buckets)) {
        if (ownsSource(bucket.source || "")) {
          projectState.buckets[key] = { ...bucket, totals: { ...bucket.totals } };
        }
      }
    }
    const cb = typeof onProgress === "function" ? onProgress : null;
    let recordsProcessed = 0;
    let eventsAggregated = 0;

    const applyRecord = (record, fileIdx) => {
      if (!record) return;

      const msg = record.message;
      if (!msg || msg.role !== "assistant") return;

      const usage = msg.usage;
      if (!usage || typeof usage !== "object") return;

      const entryId = record.id;
      if (!entryId) return;
      if (seenIds.has(entryId)) return;

      recordsProcessed++;

      const input = toNonNegativeInt(usage.input);
      const output = toNonNegativeInt(usage.output);
      const cacheRead = toNonNegativeInt(usage.cacheRead);
      const cacheWrite = toNonNegativeInt(usage.cacheWrite);
      const reasoningTokens = toNonNegativeInt(usage.reasoningTokens);

      if (
        input === 0 &&
        output === 0 &&
        cacheRead === 0 &&
        cacheWrite === 0 &&
        reasoningTokens === 0
      ) {
        seenIds.add(entryId);
        return;
      }

      let tsMs = null;
      if (Number.isFinite(Number(msg.timestamp)) && Number(msg.timestamp) > 0) {
        tsMs = Number(msg.timestamp);
      } else if (typeof record.timestamp === "string" && record.timestamp) {
        const parsed = Date.parse(record.timestamp);
        if (Number.isFinite(parsed) && parsed > 0) tsMs = parsed;
      }
      if (tsMs == null) {
        seenIds.add(entryId);
        return;
      }

      const tsIso = new Date(tsMs).toISOString();
      const bucketStart = toUtcHalfHourStart(tsIso);
      if (!bucketStart) return;

      const totalTokens =
        Number.isFinite(Number(usage.totalTokens)) && Number(usage.totalTokens) > 0
          ? toNonNegativeInt(usage.totalTokens)
          : input + output + cacheRead + cacheWrite + reasoningTokens;

      const model = normalizeModelInput(msg.model) || fallbackModel;
      const source = sourceForProvider(msg.provider);

      const delta = {
        input_tokens: input,
        cached_input_tokens: cacheRead,
        cache_creation_input_tokens: cacheWrite,
        output_tokens: output,
        reasoning_output_tokens: reasoningTokens,
        total_tokens: totalTokens,
        conversation_count: record.side ? 0 : 1,
      };

      const bucket = getHourlyBucket(hourlyState, source, model, bucketStart);
      addTotals(bucket.totals, delta);
      touchedBuckets.add(bucketKey(source, model, bucketStart));
      seenIds.add(entryId);
      eventsAggregated++;

      if (cb) {
        cb({
          index: fileIdx + 1,
          total: files.length,
          recordsProcessed,
          eventsAggregated,
          bucketsQueued: touchedBuckets.size,
        });
      }
    };

    const parseLine = (line) => {
      if (!line || !line.trim()) return null;
      let entry;
      try { entry = JSON.parse(line); } catch { return null; }
      return readEntry(entry);
    };

    for (let fileIdx = 0; fileIdx < files.length; fileIdx++) {
      const filePath = files[fileIdx];
      let stat;
      try { stat = fssync.statSync(filePath); } catch { continue; }

      const prevEntry = fileOffsets[filePath] || {};
      const prevSize = Number(prevEntry.size) || 0;
      const prevIno = prevEntry.ino;
      const inodeChanged = typeof prevIno === "number" && prevIno !== stat.ino;
      const startOffset = stat.size < prevSize || inodeChanged ? 0 : prevSize;
      const fileNeedsAdvisorBackfill = advisorBackfillVersion != null
        && prevEntry.advisorBackfillVersion !== advisorBackfillVersion
        && !inodeChanged
        && stat.size >= prevSize
        && prevSize > 0;
      let fileBackfillDone = prevEntry.advisorBackfillVersion === advisorBackfillVersion;

      let tailStat = stat;
      // One-time per-file upgrade backfill: stage advisor toolResult rows
      // across the already-consumed prefix [0, prevSize - 1] and commit ONLY
      // after the entire prefix stream completes cleanly. On any error, fail
      // closed for this file (no staged commits, no offset advance, no version
      // stamp, and no tail scan) so a retry can never double-count tail rows
      // after seenIds evicts past 10,000 entries. Other files proceed normally.
      if (fileNeedsAdvisorBackfill) {
        const stagedAdvisorRecords = [];
        try {
          const backfillStream = fssync.createReadStream(filePath, {
            encoding: "utf8",
            start: 0,
            end: prevSize - 1,
          });
          const backfillRl = readline.createInterface({ input: backfillStream, crlfDelay: Infinity });
          for await (const line of backfillRl) {
            const record = parseLine(line);
            if (record && record.isAdvisorResult === true) {
              stagedAdvisorRecords.push(record);
            }
          }
        } catch {
          continue;
        }
        // Re-stat BEFORE committing staged rows or stamping the backfill
        // version: if the file was concurrently truncated or replaced during
        // the prefix read, discard the unverified rows and defer cleanly to
        // the next sync (which reads from 0 without repeating the prefix).
        try { tailStat = fssync.statSync(filePath); } catch { continue; }
        const tailInodeChanged = typeof prevIno === "number" && prevIno !== tailStat.ino;
        if (tailStat.size < prevSize || tailInodeChanged) continue;

        for (const record of stagedAdvisorRecords) {
          applyRecord(record, fileIdx);
        }
        fileBackfillDone = true;
        fileOffsets[filePath] = { ...prevEntry, advisorBackfillVersion };
      }

      if (tailStat.size <= startOffset) {
        if (advisorBackfillVersion != null && fileBackfillDone && prevEntry.advisorBackfillVersion !== advisorBackfillVersion) {
          fileOffsets[filePath] = { ...prevEntry, advisorBackfillVersion };
        }
        continue;
      }

      let stream;
      let streamedBytes = 0;
      let lastCompleteOffset = startOffset;
      try {
        stream = fssync.createReadStream(filePath, {
          encoding: "utf8",
          start: startOffset,
        });
      } catch {
        if (advisorBackfillVersion != null && fileBackfillDone && prevEntry.advisorBackfillVersion !== advisorBackfillVersion) {
          fileOffsets[filePath] = { ...prevEntry, advisorBackfillVersion };
        }
        continue;
      }
      // readline emits an unterminated final fragment as if it were a line. If
      // the producer is still writing that JSON object, parsing fails; advancing
      // to stat.size here would then lose the completed record forever. Track the
      // last physical newline and commit only through that byte boundary.
      stream.on("data", (chunk) => {
        let searchFrom = 0;
        let newlineIndex;
        while ((newlineIndex = chunk.indexOf("\n", searchFrom)) !== -1) {
          lastCompleteOffset = startOffset
            + streamedBytes
            + Buffer.byteLength(chunk.slice(0, newlineIndex + 1), "utf8");
          searchFrom = newlineIndex + 1;
        }
        streamedBytes += Buffer.byteLength(chunk, "utf8");
      });
      const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });

      if (sideUsage) {
        const routeState = { route: startOffset === 0 ? null : undefined };
        for await (const line of rl) {
          const entry = parsePiRawLine(line);
          if (!entry) continue;
          applyRecord(await readPiEntryWithSideUsage(entry, routeState, filePath, startOffset, readEntry), fileIdx);
        }
      } else {
        for await (const line of rl) {
          applyRecord(parseLine(line), fileIdx);
        }
      }

      let postStat = tailStat;
      try { postStat = fssync.statSync(filePath); } catch {}
      const markBackfill = advisorBackfillVersion != null && (startOffset === 0 || fileBackfillDone);
      fileOffsets[filePath] = {
        size: Math.min(lastCompleteOffset, postStat.size),
        mtimeMs: postStat.mtimeMs,
        ino: postStat.ino,
        ...(markBackfill ? { advisorBackfillVersion } : {}),
      };
    }

    // Project attribution has an independent cursor so upgrading an existing
    // installation can backfill already-consumed Pi sessions without adding
    // those messages to the total-usage buckets a second time. Current Pi
    // session headers persist the real cwd; unlike the encoded session folder,
    // it is lossless even when path components contain dashes.
    if (projectEnabled) {
      for (const filePath of files) {
        let stat;
        try { stat = fssync.statSync(filePath); } catch { continue; }

        const prevEntry = projectFileOffsets[filePath] || {};
        const prevSize = Number(prevEntry.size) || 0;
        const prevIno = prevEntry.ino;
        const inodeChanged = typeof prevIno === "number" && prevIno !== stat.ino;
        const startOffset = stat.size < prevSize || inodeChanged ? 0 : prevSize;
        if (stat.size <= startOffset) continue;

        const cwd = await readPiStyleSessionCwd(filePath);
        const projectContext = cwd
          ? await resolveProjectContextForPath({
              startDir: wsl.mapWslCwdToUnc(cwd, filePath),
              projectMetaCache,
              publicRepoCache,
              publicRepoResolver,
              projectState,
            })
          : null;
        const projectRef = projectContext?.projectRef || null;
        const projectKey = projectContext?.projectKey || null;

        let lastCompleteOffset = startOffset;
        if (projectKey && projectRef) {
          let stream;
          try {
            stream = fssync.createReadStream(filePath, {
              encoding: "utf8",
              start: startOffset,
            });
          } catch {
            continue;
          }
          let streamedBytes = 0;
          stream.on("data", (chunk) => {
            const newlineIndex = chunk.lastIndexOf("\n");
            if (newlineIndex !== -1) {
              lastCompleteOffset = startOffset + streamedBytes
                + Buffer.byteLength(chunk.slice(0, newlineIndex + 1), "utf8");
            }
            streamedBytes += Buffer.byteLength(chunk, "utf8");
          });
          const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
          const projectRouteState = { route: startOffset === 0 ? null : undefined };
          for await (const line of rl) {
            if (!line || !line.trim()) continue;
            let entry;
            try { entry = JSON.parse(line); } catch { continue; }
            const record = sideUsage
              ? await readPiEntryWithSideUsage(entry, projectRouteState, filePath, startOffset, readEntry)
              : readEntry(entry);
            const msg = record ? record.message : null;
            const usage = msg?.role === "assistant" ? msg.usage : null;
            if (!usage || typeof usage !== "object") continue;

            const entryId = record.id;
            if (!entryId || projectSeenIds.has(entryId)) continue;

            const input = toNonNegativeInt(usage.input);
            const output = toNonNegativeInt(usage.output);
            const cacheRead = toNonNegativeInt(usage.cacheRead);
            const cacheWrite = toNonNegativeInt(usage.cacheWrite);
            const reasoningTokens = toNonNegativeInt(usage.reasoningTokens);
            if (
              input === 0 &&
              output === 0 &&
              cacheRead === 0 &&
              cacheWrite === 0 &&
              reasoningTokens === 0
            ) {
              projectSeenIds.add(entryId);
              continue;
            }

            let tsMs = null;
            if (Number.isFinite(Number(msg.timestamp)) && Number(msg.timestamp) > 0) {
              tsMs = Number(msg.timestamp);
            } else if (typeof record.timestamp === "string" && record.timestamp) {
              const parsed = Date.parse(record.timestamp);
              if (Number.isFinite(parsed) && parsed > 0) tsMs = parsed;
            }
            const bucketStart = tsMs == null
              ? null
              : toUtcHalfHourStart(new Date(tsMs).toISOString());
            if (!bucketStart) {
              projectSeenIds.add(entryId);
              continue;
            }

            const totalTokens =
              Number.isFinite(Number(usage.totalTokens)) && Number(usage.totalTokens) > 0
                ? toNonNegativeInt(usage.totalTokens)
                : input + output + cacheRead + cacheWrite + reasoningTokens;
            const delta = {
              input_tokens: input,
              cached_input_tokens: cacheRead,
              cache_creation_input_tokens: cacheWrite,
              output_tokens: output,
              reasoning_output_tokens: reasoningTokens,
              total_tokens: totalTokens,
              conversation_count: record.side ? 0 : 1,
            };
            const projectBucket = getProjectBucket(
              projectState,
              projectKey,
              sourceForProvider(msg.provider),
              bucketStart,
              projectRef,
            );
            addTotals(projectBucket.totals, delta);
            projectTouchedBuckets.add(projectBucketKey(projectKey, sourceForProvider(msg.provider), bucketStart));
            projectSeenIds.add(entryId);
          }
        }

        let postStat = stat;
        try { postStat = fssync.statSync(filePath); } catch {}
        projectFileOffsets[filePath] = {
          size: Math.min(lastCompleteOffset, postStat.size),
          mtimeMs: postStat.mtimeMs,
          ino: postStat.ino,
        };
      }
    }

    const seenArr = Array.from(seenIds);
    const cappedSeen =
      seenArr.length > 10_000 ? seenArr.slice(seenArr.length - 10_000) : seenArr;

    const bucketsQueued = await enqueueTouchedBuckets({
      queuePath,
      hourlyState,
      touchedBuckets,
    });
    const projectBucketsQueued = projectEnabled
      ? await enqueueTouchedProjectBuckets({ projectQueuePath, projectState, projectTouchedBuckets })
      : 0;
    const updatedAt = new Date().toISOString();
    hourlyState.updatedAt = updatedAt;
    cursors.hourly = hourlyState;
    if (projectState) {
      projectState.updatedAt = updatedAt;
      cursors.projectHourly = projectState;
    }
    cursors[stateKey] = {
      ...providerState,
      seenIds: cappedSeen,
      fileOffsets,
      ...(projectEnabled ? {
        projectSeenIds: Array.from(projectSeenIds).slice(-10_000),
        projectFileOffsets,
      } : {}),
      updatedAt,
    };

    return { recordsProcessed, eventsAggregated, bucketsQueued, projectBucketsQueued };
  }

  async function parsePiIncremental(options = {}) {
    return parsePiLikeIncremental({
      ...options,
      stateKey: "pi",
      resolveSessionFiles: resolvePiSessionFiles,
      resolveDefaultModel: resolvePiDefaultModel,
      sourceForProvider: piSourceForProvider,
      sideUsage: true,
    });
  }

  async function parsePrimeAgentIncremental(options = {}) {
    return parsePiLikeIncremental({
      ...options,
      stateKey: "primeAgent",
      resolveSessionFiles: resolvePrimeAgentSessionFiles,
      resolveDefaultModel: resolvePrimeAgentDefaultModel,
      sourceForProvider: primeAgentSourceForProvider,
      readEntry: readPrimeAgentEntry,
    });
  }

  async function parseDeepaiCodeIncremental(options = {}) {
    return parsePiLikeIncremental({
      ...options,
      // Own state key: DeepAI Code must never share pi's seenIds/offsets, or
      // alternating syncs between the two roots would drop or replay messages.
      stateKey: "deepai",
      resolveSessionFiles: resolveDeepaiCodeSessionFiles,
      resolveDefaultModel: () => `${DEEPAI_CODE_SOURCE}-unknown`,
      sourceForProvider: () => DEEPAI_CODE_SOURCE,
    });
  }

  async function parseMinimaxCodeIncremental(options = {}) {
    return parsePiLikeIncremental({
      ...options,
      // Session files have no cwd header, so project attribution is unsupported.
      projectQueuePath: undefined,
      stateKey: "minimaxCode",
      resolveSessionFiles: resolveMinimaxCodeSessionFiles,
      resolveDefaultModel: () => `${MINIMAX_CODE_SOURCE}-unknown`,
      sourceForProvider: () => MINIMAX_CODE_SOURCE,
      readEntry: readMinimaxCodeEntry,
      advisorBackfillVersion: 1,
    });
  }

  return {
    parsePiIncremental,
    parsePrimeAgentIncremental,
    parseDeepaiCodeIncremental,
    parseMinimaxCodeIncremental,
  };
}

module.exports = {
  readPiSideUsage,
  piRouteFromEntry,
  resolvePiHome,
  resolvePiAgentDir,
  resolvePiSessionFiles,
  resolvePiDefaultModel,
  resolvePrimeAgentHome,
  resolvePrimeAgentDir,
  resolvePrimeAgentSessionFiles,
  resolvePrimeAgentDefaultModel,
  DEEPAI_CODE_SOURCE,
  resolveDeepaiCodeUserdataDir,
  resolveDeepaiCodeAgentDirs,
  resolveDeepaiCodeSessionsDir,
  resolveDeepaiCodeSessionFiles,
  resolveMinimaxCodeHome,
  resolveMinimaxCodeSessionsDir,
  resolveMinimaxCodeSessionFiles,
  createPiFamilyAdapter,
};
