"use strict";

const { once } = require("node:events");
const crypto = require("node:crypto");
const { stageGatewayObservation, recordGatewayObservation, observationReason } = require("../../gateway-observations");
const fssync = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const readline = require("node:readline");
const { ensureDir } = require("../../fs");
const { physicalJsonlRecords } = require("../../jsonl-lines");
const { OMP_LIKE_MAX_RECORD_BYTES } = require("../core/jsonl-scan");
const { readSqliteJsonRows, readSqliteJsonRowsAsync } = require("../../sqlite-reader");
const {
  BUCKET_SEPARATOR,
  DEFAULT_MODEL,
  DEFAULT_SOURCE,
  addTotals,
  bucketKey,
  getHourlyBucket,
  normalizeModelInput,
  normalizeSourceInput,
  parseBucketKey,
  toUtcHalfHourStart,
} = require("../core/shared");
const {
  sameSqliteFingerprint,
  sqliteSidecarFingerprint,
} = require("../core/sqlite");

// ─────────────────────────────────────────────────────────────────────────────
// Agent2API — local multi-provider gateway (~/.agent2api/agent2api.db)
//
// Agent2API fronts provider accounts (AutoClaw intl/CN, Loomy, …) behind one
// OpenAI-compatible endpoint. Its `requests` table is append-only and carries
// the authoritative per-request counters (prompt/completion/cache_read) — the
// counts a client-side reader cannot recover when the gateway's streamed
// responses omit usage. Each successful row is one billable round trip, so
// the cursor is a plain lastRowId and totals follow the Devin event shape
// with conversation_count 1.

const AGENT2API_SOURCE = "agent2api";

// A gateway's per-request log and the client's own ledger describe the SAME
// round trip, so crediting both double-counts it. A row whose client this
// tracker parses on its own therefore stays with that client and is dropped
// from the gateway card — unless that client cannot self-certify the input
// side, in which case the row is credited to the client's card instead of
// being lost. Measured on this box:
//   · claude — 483 gateway-model transcript rows, input 0, output normal;
//   · zcode  — model_usage for self-added providers (`new-provider*`) has
//              input 0 and cache 0, only output (6,139 glm rows);
//   · dsh    — bot/usage.sqlite `calls` records full input+cache for
//              provider `agent2api-glm`, so DSH needs no credit.
// Names are matched after lowercasing and stripping spaces/underscores/dashes,
// because gateways derive them from User-Agent ("deepseek-harness" vs
// "DeepSeek Harness"); a name not in this table keeps the gateway card.
const GATEWAY_CLIENT_SOURCES = new Map([
  ["claude", "claude"],
  ["claudecode", "claude"],
  ["codex", "codex"],
  ["codexcli", "codex"],
  ["amp", "amp"],
  ["deepai", "deepai"],
  ["deepaicode", "deepai"],
  ["devin", "devin"],
  ["devinci", "devin"],
  ["devincli", "devin"],
  ["grok", "grok"],
  ["grokbuild", "grok"],
  ["hermes", "hermes"],
  ["hermesagent", "hermes"],
  ["jcode", "jcode"],
  ["opensquilla", "opensquilla"],
  ["vibe", "vibe"],
  ["zcode", "zcode"],
  ["deepseekharness", "dsh"],
  ["dsh", "dsh"],
  // QuWork ships under the desktop/internal spelling "qurwork" as well as the
  // product name "QuWork"; both normalize to the independent quwork source.
  ["quwork", "quwork"],
  ["qurwork", "quwork"],
  ["quworkdesktop", "quwork"],
  ["qurworkdesktop", "quwork"],
  ["antigravity", "antigravity"],
  ["gemini", "gemini"],
  ["geminicli", "gemini"],
  ["opencode", "opencode"],
  ["qoder", "qoder"],
  ["qodercn", "qoder-cn"],
  ["kimi", "kimi"],
  ["kimicode", "kimi-code"],
  ["codebuddy", "codebuddy"],
  ["cursor", "cursor"],
  ["copilot", "copilot"],
  ["githubcopilot", "copilot"],
  ["trae", "trae"],
  ["traecn", "trae-cn"],
  ["cline", "cline"],
  ["roo", "roocode"],
  ["roocode", "roocode"],
  ["kilocode", "kilocode"],
  ["kilocli", "kilo-cli"],
  ["zed", "zed"],
  ["goose", "goose"],
  ["droid", "droid"],
  ["pi", "pi"],
  ["omo", "omo"],
  ["omp", "omp"],
  ["ohmypi", "omp"],
  ["mimo", "mimo"],
  ["xiaomimimo", "mimo"],
  ["acode", "acode"],
  ["astudio", "acode"],
  ["qwencode", "qwen-code"],
  ["minimaxcode", "minimax-code"],
  ["commandcode", "command-code"],
  ["dumate", "dumate"],
  ["workbuddy", "workbuddy"],
  ["workbuddyai", "workbuddy-ai"],
  ["lmstudio", "lmstudio"],
  ["unsloth", "unsloth"],
  ["anythingllm", "anythingllm"],
  ["craft", "craft"],
  ["reasonix", "reasonix"],
  ["muse", "muse"],
  ["dots", "dots"],
  ["primeagent", "prime-agent"],
  ["loomy", "loomy"],
  ["autoclaw", "autoclaw"],
  ["cola", "cola"],
  ["raccoon", "raccoon"],
  ["joycode", "joycode"],
  ["codearts", "codearts"],
  ["kiro", "kiro"],
  ["openclaw", "openclaw"],
  ["everycode", "every-code"],
  ["claudescience", "claude-science"],
  ["teleagent", "teleagent"],
]);

function gatewayClientSource(value) {
  const key = String(value || "").toLowerCase().replace(/[\s_-]+/g, "");
  return key ? GATEWAY_CLIENT_SOURCES.get(key) || null : null;
}

// What a credit adds to the client's card. ZCode already logs completion in
// model_usage (only input/cache are missing), so it gets the input side alone.
// Claude Code logs nothing usable for these turns (its parser emits a 0-token
// `unknown` bucket), so its credit keeps the completion. Neither credit adds a
// conversation: the client's own parser already counted it.
function gatewayCreditTotals(clientSource, { input, cacheRead, cacheWrite, output }) {
  const keepOutput = clientSource !== "zcode";
  const outputTokens = keepOutput ? output : 0;
  const total = input + cacheRead + cacheWrite + outputTokens;
  return {
    keepOutput,
    totals: {
      input_tokens: input,
      cached_input_tokens: cacheRead,
      cache_creation_input_tokens: cacheWrite,
      output_tokens: outputTokens,
      reasoning_output_tokens: 0,
      total_tokens: total,
      billable_total_tokens: total,
      total_cost_usd: 0,
      conversation_count: 0,
    },
  };
}

function resolveAgent2ApiDbPath(env = process.env) {
  const override =
    typeof env.TOKENTRACKER_AGENT2API_DB === "string" && env.TOKENTRACKER_AGENT2API_DB.trim();
  if (override) return path.resolve(env.TOKENTRACKER_AGENT2API_DB.trim());
  const home = env.HOME || env.USERPROFILE || os.homedir();
  return path.join(home, ".agent2api", "agent2api.db");
}

// The per-request rows a gateway client needs to reconcile its own sessions:
// prompt_tokens (INCLUSIVE of cache_read) and completion_tokens per successful
// round trip, under the same source name the credit path uses. model_usage
// rows for ZCode's self-added providers carry the completion alone — these
// rows are the only record of the input side, but they carry no session id,
// so the session scanner matches them back by completion count and start
// time. Degrade to "no rows" on any read failure: this is an enrichment of
// the client's own ledger, never a reason to drop the sessions themselves.
function readAgent2ApiGatewayRowsForClient(clientSource, env = process.env, sqliteOptions = {}, { maxRowId = null, propagateReadFailure = false } = {}) {
  if (maxRowId !== null && (!Number.isSafeInteger(maxRowId) || maxRowId <= 0)) return [];
  const dbPath = resolveAgent2ApiDbPath(env);
  if (!dbPath || !fssync.existsSync(dbPath)) {
    if (propagateReadFailure) throw new Error("Historical gateway observation source unavailable");
    return [];
  }
  let rows;
  try {
    rows = readSqliteJsonRows(
      dbPath,
      "SELECT ts, client, client_model, model AS upstream_model, prompt_tokens, "
        + "completion_tokens, cache_read_tokens, status FROM requests"
        + (maxRowId === null ? "" : " WHERE row_id <= " + String(maxRowId)) + " ORDER BY ts",
      {
        label: "Agent2API",
        maxBuffer: 32 * 1024 * 1024,
        timeout: 30_000,
        readOnly: true,
        ...sqliteOptions,
      },
    );
  } catch (error) {
    if (propagateReadFailure) throw error;
    return [];
  }
  const gatewayRows = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    if (Number(row?.status) !== 200) continue;
    if (gatewayClientSource(row?.client) !== clientSource) continue;
    const ts = Number(row?.ts);
    const prompt = Number(row?.prompt_tokens) || 0;
    const completion = Number(row?.completion_tokens) || 0;
    if (!Number.isFinite(ts) || ts <= 0 || prompt <= 0 || completion <= 0) continue;
    gatewayRows.push({
      ts,
      // Same resolution the credit totals in parseAgent2ApiIncremental use.
      model: String(row?.upstream_model || row?.client_model || "").trim(),
      prompt,
      completion,
      cacheRead: Number(row?.cache_read_tokens) || 0,
    });
  }
  return gatewayRows;
}

function agent2ApiObservationDigest(row) {
  return crypto.createHash("sha256").update(JSON.stringify([
    row.row_id, row.ts, gatewayClientSource(row.client), row.prompt_tokens,
    row.completion_tokens, row.cache_read_tokens, row.status,
  ])).digest("hex");
}

function requiredObservationCount(raw) {
  if (raw === null || raw === undefined || (typeof raw === "string" && !raw.trim())) return NaN;
  return (typeof raw === "number" || typeof raw === "string") ? Number(raw) : NaN;
}

function legacyGatewaySessionProof(cursors, env = process.env) {
  const observationState = cursors?.gatewayObservations;
  const prior = cursors?.agent2api;
  const entry = observationState?.gateways?.agent2api;
  const bound = entry ? entry.legacyBoundary : prior?.lastRowId;
  if (observationState && observationState.version !== 1) return { status: "unverified", bound: 0 };
  if (!Number.isSafeInteger(bound) || bound <= 0) return { status: "none", bound: 0 };
  const expected = entry ? entry.legacyFingerprint : prior?.fingerprint;
  if (!expected?.db || entry?.segments?.some((segment) => segment.overlapUnknown)) {
    return { status: "unverified", bound };
  }
  const fingerprint = agent2ApiSqliteFingerprint(resolveAgent2ApiDbPath(env));
  return fingerprint.db && sameSqliteFingerprint(fingerprint, expected)
    ? { status: "verified", bound, fingerprint }
    : { status: "unverified", bound };
}

function legacyGatewaySessionRows(cursors, clientSource, env = process.env, proof = null) {
  const verified = proof || legacyGatewaySessionProof(cursors, env);
  if (verified.status !== "verified") return [];
  const dbPath = resolveAgent2ApiDbPath(env);
  const historical = readAgent2ApiGatewayRowsForClient(clientSource, env,
    { throwOnReadFailure: true }, { maxRowId: verified.bound, propagateReadFailure: true });
  if (!sameSqliteFingerprint(verified.fingerprint, agent2ApiSqliteFingerprint(dbPath))) {
    throw new Error("Historical gateway observation source changed during read");
  }
  return historical;
}

function agent2ApiSqliteFingerprint(dbPath) {
  const fingerprint = sqliteSidecarFingerprint(dbPath);
  // -shm is reader bookkeeping: opening a WAL database can bump it without any
  // content change, so it must not force a rescan (same convention as Devin).
  delete fingerprint["-shm"];
  return fingerprint;
}

// ─────────────────────────────────────────────────────────────────────────────
// Magpie (yetone/magpie) — local model gateway on 127.0.0.1:3425
//
// Every gateway round trip appends one JSON row to ~/.config/magpie/usage.jsonl
// (Magpie keeps the XDG-style path on Windows too). The counters are disjoint:
// `in` is fresh prompt tokens, `cache_read` / `cache_write` stay separate
// (upstream wording: "neither is in Input"), `out` is the completion.
// Control traffic in the same file carries a `kind` (model_list /
// provider_test / api_detect) and must never become usage; non-2xx rows are
// failures with no billed counters.
//
// Only this gateway ledger is ingested. Magpie's own panel also aggregates the
// agent session logs it manages (internal/usage/ledger.go), which would
// double-count every source this tracker already reads on its own.

function magpieObservationDigest(record) {
  return crypto.createHash("sha256").update(JSON.stringify([
    record.t, gatewayClientSource(record.agent), Boolean(record.kind),
    record.status, record.in, record.out, record.cache_read, record.cache_write,
  ])).digest("hex");
}

function unchangedMagpieBoundaryAnchor(logPath, size) {
  if (!Number.isSafeInteger(size) || size <= 0) return null;
  const start = Math.max(0, size - OMP_LIKE_MAX_RECORD_BYTES);
  let fd;
  try {
    fd = fssync.openSync(logPath, "r");
    const bytes = Buffer.alloc(size - start);
    if (fssync.readSync(fd, bytes, 0, bytes.length, start) !== bytes.length) return null;
    let end = bytes.length;
    while (end > 0 && [10, 13, 32, 9].includes(bytes[end - 1])) end--;
    if (end === 0) return null;
    const separator = bytes.lastIndexOf(10, end - 1);
    if (separator < 0 && start > 0) return null;
    const offset = separator + 1;
    const line = bytes.subarray(offset, end);
    const record = JSON.parse(line.toString("utf8"));
    if (!record || typeof record !== "object" || Array.isArray(record)) return null;
    return { offset: start + offset, length: line.length, digest: magpieObservationDigest(record) };
  } catch { return null; }
  finally { if (fd !== undefined) fssync.closeSync(fd); }
}

function verifyMagpieObservationAnchor(logPath, anchor) {
  if (!anchor) return true; // legacy consumed offsets remain untouched
  const { offset, length, digest } = anchor;
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) ||
      length <= 0 || length > OMP_LIKE_MAX_RECORD_BYTES) return false;
  let fd;
  try {
    fd = fssync.openSync(logPath, "r");
    const bytes = Buffer.alloc(length);
    if (fssync.readSync(fd, bytes, 0, length, offset) !== length) return false;
    return magpieObservationDigest(JSON.parse(bytes.toString("utf8"))) === digest;
  } catch { return false; }
  finally { if (fd !== undefined) fssync.closeSync(fd); }
}


function resolveMagpieUsageLogPath({ home = os.homedir(), env = process.env } = {}) {
  const override =
    typeof env.TOKENTRACKER_MAGPIE_LOG === "string" ? env.TOKENTRACKER_MAGPIE_LOG.trim() : "";
  if (override) return path.resolve(override);
  const candidates = [path.join(home, ".config", "magpie", "usage.jsonl")];
  if (typeof env.APPDATA === "string" && env.APPDATA.trim()) {
    candidates.push(path.join(env.APPDATA.trim(), "magpie", "usage.jsonl"));
  }
  return candidates.find((candidate) => fssync.existsSync(candidate)) || candidates[0];
}

const GATEWAY_ATTRIBUTION_REPAIR_KEY = "gatewayClientAttribution_2026_10";
const AGENT2API_CARD_REBUILD_KEY = "gatewayAgent2ApiCardRebuild_2026_11";

function createGatewayLocalAdapter({
  normalizeHourlyState,
  enqueueTouchedBuckets,
}) {
  async function parseAgent2ApiIncremental({
    dbPath,
    cursors,
    queuePath,
    onProgress,
    env,
    sqliteOptions,
    sourceAllowed,
  } = {}) {
    await ensureDir(path.dirname(queuePath));
    const resolvedDb = dbPath || resolveAgent2ApiDbPath(env || process.env);
    const priorState =
      cursors.agent2api && typeof cursors.agent2api === "object" ? cursors.agent2api : {};
    const legacyRowId = Number.isSafeInteger(priorState.lastRowId) && priorState.lastRowId >= 0
      ? priorState.lastRowId : 0;
    if (!resolvedDb || !fssync.existsSync(resolvedDb)) {
      return { recordsProcessed: 0, eventsAggregated: 0, bucketsQueued: 0 };
    }
    const initialFingerprint = agent2ApiSqliteFingerprint(resolvedDb);
    const previousObservation = cursors.gatewayObservations?.gateways?.agent2api;
    if (previousObservation && !priorState.observationHasMore &&
        sameSqliteFingerprint(initialFingerprint, priorState.fingerprint)) {
      return { recordsProcessed: 0, eventsAggregated: 0, bucketsQueued: 0 };
    }
    const priorDb = priorState.fingerprint?.db;
    const currentDb = initialFingerprint?.db;
    const replaced = Boolean(priorDb && currentDb &&
      (priorDb.dev !== currentDb.dev ||
       String(priorDb.inoExact ?? priorDb.ino) !== String(currentDb.inoExact ?? currentDb.ino)));
    const options = {
      label: "Agent2API", maxBuffer: 32 * 1024 * 1024, timeout: 30_000,
      readOnly: true, throwOnReadFailure: true, ...sqliteOptions,
    };
    const select = "SELECT row_id, ts, client, client_model, model AS upstream_model, prompt_tokens, "
      + "completion_tokens, cache_read_tokens, status FROM requests WHERE row_id ";
    const batchLimit = 5000;
    const readRows = (operator, id) => readSqliteJsonRowsAsync(
      resolvedDb, select + operator + String(id) + " ORDER BY row_id LIMIT " + String(batchLimit + 1), options
    );
    // Before adoption, an old nonzero watermark without an unchanged full
    // fingerprint is not proof that this is the same append-only ledger.
    const unchangedLegacy = Boolean(priorState.fingerprint?.db &&
      sameSqliteFingerprint(initialFingerprint, priorState.fingerprint));
    let rotation = replaced || (legacyRowId > 0 && !priorState.observationAnchor && !unchangedLegacy);
    let rows;
    if (!rotation && legacyRowId > 0 && priorState.observationAnchor) {
      rows = await readRows(">=", legacyRowId);
      if (!rows.length || Number(rows[0].row_id) !== legacyRowId ||
          agent2ApiObservationDigest(rows[0]) !== priorState.observationAnchor) {
        rotation = true;
      } else rows.shift();
    }
    if (!rows || rotation) rows = await readRows(">", rotation ? 0 : legacyRowId);
    const hasMore = rows.length >= batchLimit;
    if (rows.length > batchLimit) rows = rows.slice(0, batchLimit);
    const stage = stageGatewayObservation(cursors, "agent2api", legacyRowId, { newSegment: rotation });
    if (!previousObservation) {
      // Keep the already-known complete physical fingerprint only. Never
      // manufacture a trusted historical anchor from current changed rows.
      stage.entry.legacyFingerprint = unchangedLegacy ? priorState.fingerprint : null;
      stage.entry.legacySessionStatus = legacyRowId > 0
        ? unchangedLegacy ? "verified" : "unverified" : "none";
    }
    let maxRowId = rotation ? 0 : legacyRowId;
    let anchor = rotation ? null : priorState.observationAnchor;
    // Only seed the future observation cursor when the complete old source
    // fingerprint is unchanged. This anchor does not certify historical
    // session credits once the full source fingerprint changes.
    if (!anchor && legacyRowId > 0 && unchangedLegacy && !rotation) {
      const oldBoundary = await readRows("=", legacyRowId);
      if (oldBoundary.length === 1) anchor = agent2ApiObservationDigest(oldBoundary[0]);
    }
    let observationsRecorded = 0;
    for (let index = 0; index < rows.length; index++) {
      const row = rows[index];
      const id = Number(row.row_id);
      if (!Number.isSafeInteger(id) || id <= maxRowId) throw new Error("Invalid Agent2API observation watermark");
      maxRowId = id;
      anchor = agent2ApiObservationDigest(row);
      if (Number(row.status) !== 200) continue;
      const ts = new Date(Number(row.ts));
      const bucketStart = Number.isFinite(ts.getTime()) ? toUtcHalfHourStart(ts.toISOString()) : null;
      const prompt = requiredObservationCount(row.prompt_tokens);
      const cacheRead = requiredObservationCount(row.cache_read_tokens);
      const output = requiredObservationCount(row.completion_tokens);
      if (cacheRead > prompt) {
        stage.segment.invalidRecords += 1;
        continue;
      }
      if (recordGatewayObservation(stage, bucketStart,
        observationReason(gatewayClientSource(row.client), sourceAllowed), {
          input_tokens: prompt - cacheRead, cached_input_tokens: cacheRead,
          cache_creation_input_tokens: 0, output_tokens: output,
        })) observationsRecorded++;
      if (typeof onProgress === "function") onProgress({
        index: index + 1, total: rows.length, recordsProcessed: index + 1,
        eventsAggregated: 0, bucketsQueued: 0,
      });
    }
    const finalFingerprint = agent2ApiSqliteFingerprint(resolvedDb);
    if (currentDb && finalFingerprint.db && (
      currentDb.dev !== finalFingerprint.db.dev ||
      String(currentDb.inoExact ?? currentDb.ino) !== String(finalFingerprint.db.inoExact ?? finalFingerprint.db.ino)
    )) throw new Error("Agent2API observation source changed during read");
    if (stage.entry.legacyFingerprint && !sameSqliteFingerprint(finalFingerprint, stage.entry.legacyFingerprint)) {
      stage.entry.legacySessionStatus = "unverified";
    }
    const updatedAt = new Date().toISOString();
    stage.entry.observedAt = updatedAt;
    stage.entry.status = "observed";
    // No await between publishing observations and their watermark. Both
    // fields live in the same atomic cursor generation (including checkpoints).
    cursors.gatewayObservations = stage.state;
    cursors.agent2api = {
      version: 1, lastRowId: maxRowId, observationAnchor: anchor, observationHasMore: hasMore,
      fingerprint: sameSqliteFingerprint(initialFingerprint, finalFingerprint)
        ? finalFingerprint : initialFingerprint, updatedAt,
    };
    return { recordsProcessed: rows.length, eventsAggregated: 0, bucketsQueued: 0,
      observationsRecorded, observationChanged: true };
  }

  async function parseMagpieIncremental({ logPath, cursors, queuePath, onProgress, sourceAllowed } = {}) {
    await ensureDir(path.dirname(queuePath));
    const resolvedLog = logPath || resolveMagpieUsageLogPath();
    const priorState =
      cursors.magpie && typeof cursors.magpie === "object" ? cursors.magpie : {};
    const touchEmpty = (size, stat, observationAnchor = null) => {
      cursors.magpie = {
        version: 1,
        size,
        ...(stat ? { mtimeMs: stat.mtimeMs, ino: stat.ino } : {}),
        observationAnchor,
        updatedAt: new Date().toISOString(),
      };
    };

    let stat = null;
    try {
      stat = fssync.statSync(resolvedLog);
      if (!stat.isFile()) stat = null;
    } catch {
      stat = null;
    }
    if (!stat) {
      // Do not reset a consumed watermark when the file is temporarily absent.
      return { recordsProcessed: 0, eventsAggregated: 0, bucketsQueued: 0 };
    }

    // usage.jsonl is append-only; resume from the last committed byte and fall
    // back to 0 on truncation or inode change. A tail without its trailing "\n"
    // is a write in progress — leave its bytes unconsumed so the line is re-read
    // once complete instead of being skipped forever.
    const prevSize = Number(priorState.size) || 0;
    const inodeChanged =
      typeof priorState.ino === "number" && priorState.ino !== stat.ino;
    const unchangedLegacy = typeof priorState.ino === "number" && priorState.ino === stat.ino &&
      typeof priorState.mtimeMs === "number" && priorState.mtimeMs === stat.mtimeMs && prevSize === stat.size;
    const rotation = stat.size < prevSize || inodeChanged ||
      (prevSize > 0 && !priorState.observationAnchor && !unchangedLegacy) ||
      !verifyMagpieObservationAnchor(resolvedLog, priorState.observationAnchor);
    let observationAnchor = rotation ? null : priorState.observationAnchor;
    if (!observationAnchor && !rotation && unchangedLegacy) {
      observationAnchor = unchangedMagpieBoundaryAnchor(resolvedLog, prevSize);
    }
    const startOffset = rotation ? 0 : prevSize;
    const stage = stageGatewayObservation(cursors, "magpie", prevSize, { newSegment: rotation });
    const cb = typeof onProgress === "function" ? onProgress : null;
    let recordsProcessed = 0;
    let observationsRecorded = 0;

    if (stat.size > startOffset) {
      let scannedEndOffset = startOffset;
      let committedSize = startOffset;
      const input = fssync.createReadStream(resolvedLog, {
        start: startOffset,
        end: stat.size - 1,
      });
      try {
        // Track exact physical bytes via physicalJsonlRecords so a half-written
        // tail line or truncated multi-byte UTF-8 sequence cannot step the
        // committed offset backward (Buffer.byteLength of U+FFFD is 3 bytes).
        for await (const rec of physicalJsonlRecords(input, {
          invalidUtf8: "record",
          maxRecordBytes: OMP_LIKE_MAX_RECORD_BYTES,
        })) {
          scannedEndOffset += rec.physicalBytes;
          let record;
          if (!rec.terminated) {
            if (rec.oversized || !rec.utf8Valid || !rec.line || !rec.line.trim()) {
              break;
            }
            try {
              record = JSON.parse(rec.line);
            } catch {
              break;
            }
            if (!record || typeof record !== "object") {
              break;
            }
            committedSize = scannedEndOffset;
          } else {
            committedSize = scannedEndOffset;
            if (rec.oversized || !rec.utf8Valid) { stage.segment.invalidRecords++; continue; }
            if (!rec.line || !rec.line.trim()) continue;
            try {
              record = JSON.parse(rec.line);
            } catch {
              stage.segment.invalidRecords++;
              continue;
            }
          }
          recordsProcessed += 1;
          if (!record || typeof record !== "object" || Array.isArray(record)) {
            stage.segment.invalidRecords++;
            continue;
          }
          // Store only a digest of usage metadata, not any log contents. This
          // detects a same-inode rewrite at the last committed record.
          observationAnchor = {
            offset: scannedEndOffset - rec.physicalBytes,
            length: rec.physicalBytes,
            digest: magpieObservationDigest(record),
          };
          // Probe/control rows (model_list, provider_test, api_detect) are not
          // usage, whatever their status code says.
          if (record.kind) continue;
          const status = Number(record.status);
          if (!(status >= 200 && status < 300)) continue;
          const tsMs = Date.parse(String(record.t || ""));
          if (!Number.isFinite(tsMs)) { stage.segment.invalidRecords++; continue; }
          const bucketStart = toUtcHalfHourStart(new Date(tsMs).toISOString());
          if (!bucketStart) { stage.segment.invalidRecords++; continue; }
          const inputTokens = requiredObservationCount(record.in);
          const outputTokens = requiredObservationCount(record.out);
          // Magpie's older entries optionally omit cache fields when unused.
          // Preserve the parser's established disjoint-counter interpretation.
          const cacheRead = record.cache_read === undefined ? 0 : requiredObservationCount(record.cache_read);
          const cacheWrite = record.cache_write === undefined ? 0 : requiredObservationCount(record.cache_write);
          if (recordGatewayObservation(stage, bucketStart,
            observationReason(gatewayClientSource(record.agent), sourceAllowed), {
              input_tokens: inputTokens, cached_input_tokens: cacheRead,
              cache_creation_input_tokens: cacheWrite, output_tokens: outputTokens,
            })) observationsRecorded++;
          if (cb) {
            cb({
              index: recordsProcessed,
              total: recordsProcessed,
              recordsProcessed,
              eventsAggregated: 0,
              bucketsQueued: 0,
            });
          }
        }
      } catch {
        // Stream failure mid-read: drop this pass and keep the previous cursor so
        // the same byte range is retried exactly once next sync.
        return { recordsProcessed: 0, eventsAggregated: 0, bucketsQueued: 0 };
      }
      // Reject a replaced/truncated file between stat and stream completion.
      const finalStat = fssync.statSync(resolvedLog);
      if (finalStat.ino !== stat.ino || finalStat.size < stat.size ||
          !verifyMagpieObservationAnchor(resolvedLog, observationAnchor)) {
        throw new Error("Magpie observation source changed during read");
      }
      stage.entry.observedAt = new Date().toISOString();
      stage.entry.status = "observed";
      cursors.gatewayObservations = stage.state;
      touchEmpty(committedSize, stat, observationAnchor);
      return { recordsProcessed, eventsAggregated: 0, bucketsQueued: 0,
        observationsRecorded, observationChanged: true };
    }

    if (!cursors.gatewayObservations?.gateways?.magpie || rotation) {
      stage.entry.observedAt = new Date().toISOString();
      stage.entry.status = "observed";
      cursors.gatewayObservations = stage.state;
      touchEmpty(startOffset, stat, observationAnchor);
      return { recordsProcessed: 0, eventsAggregated: 0, bucketsQueued: 0,
        observationChanged: true };
    }
    return { recordsProcessed: 0, eventsAggregated: 0, bucketsQueued: 0 };
  }

  async function repairGatewayClientAttribution({ cursors, queuePath, dbPath, maxRowId } = {}) {
    // Only create `cursors.migrations` when there is something to record: sync
    // state snapshots are asserted field-by-field elsewhere.
    const alreadyMarked = () => Boolean(
      cursors.migrations && typeof cursors.migrations === "object"
      && cursors.migrations[GATEWAY_ATTRIBUTION_REPAIR_KEY],
    );
    const markDone = (reason, extra = {}) => {
      if (!cursors.migrations || typeof cursors.migrations !== "object") cursors.migrations = {};
      cursors.migrations[GATEWAY_ATTRIBUTION_REPAIR_KEY] = new Date().toISOString();
      return { skipped: true, reason, ...extra };
    };
    if (alreadyMarked()) {
      return { skipped: true, reason: "already-applied" };
    }
    if (!dbPath || !fssync.existsSync(dbPath)) return { skipped: true, reason: "no-database" };
    // Only rows the OLD rule already consumed may be re-attributed. The live
    // parser handles everything after that point correctly, so re-running the
    // repair over its rows would credit zcode twice and strip real claude
    // conversations. `maxRowId` is the cursor value captured before this sync's
    // parsers ran; 0 means the database is new to this tracker.
    const boundary = cursors.gatewayObservations?.gateways?.agent2api?.legacyBoundary;
    const bound = Number.isSafeInteger(boundary) ? Math.min(Number(maxRowId), boundary) : Number(maxRowId);
    if (!Number.isSafeInteger(bound) || bound <= 0) return markDone("no-legacy-rows");

    const requests = await readSqliteJsonRowsAsync(
      dbPath,
      "SELECT ts, client, client_model, upstream_model, prompt_tokens, completion_tokens, "
        + "cache_read_tokens, status FROM requests WHERE row_id <= " + String(bound) + " ORDER BY row_id",
      {
        label: "Agent2API attribution repair",
        readOnly: true,
        throwOnReadFailure: true,
        maxBuffer: 64 * 1024 * 1024,
        timeout: 60_000,
      },
    );

    // Lazy require: this module requires rollout back for the shared gateway
    // map/credit helpers, so the cycle only resolves at call time.
    const {
      planGatewayAttributionRepair,
      applyGatewayAttributionRepair,
    } = require("../../gateway-attribution-repair");

    const hourlyState = normalizeHourlyState(cursors?.hourly);
    const bucketMap = new Map();
    for (const [key, bucket] of Object.entries(hourlyState.buckets || {})) {
      if (bucket && typeof bucket === "object" && bucket.totals && typeof bucket.totals === "object") {
        bucketMap.set(key, bucket.totals);
      }
    }

    const plan = planGatewayAttributionRepair({ requests, buckets: bucketMap });
    if (!plan.removals.size && !plan.credits.size) return markDone("no-plan");

    // The normalizers alias bucket/totals objects, and the enqueue helper stamps
    // queuedKey — clone every totals object this repair will mutate.
    for (const key of [...plan.removals.keys(), ...plan.credits.keys()]) {
      const bucket = hourlyState.buckets[key];
      if (bucket && typeof bucket === "object" && bucket.totals && typeof bucket.totals === "object") {
        hourlyState.buckets[key] = { ...bucket, totals: { ...bucket.totals } };
        bucketMap.set(key, hourlyState.buckets[key].totals);
      }
    }
    for (const key of plan.credits.keys()) {
      if (!hourlyState.buckets[key]) {
        const parsed = parseBucketKey(key);
        const bucket = getHourlyBucket(hourlyState, parsed.source, parsed.model, parsed.hourStart);
        bucketMap.set(key, bucket.totals);
      }
    }

    const { touched, warnings } = applyGatewayAttributionRepair({ buckets: bucketMap, plan });
    const bucketsQueued = await enqueueTouchedBuckets({ queuePath, hourlyState, touchedBuckets: touched });
    hourlyState.updatedAt = new Date().toISOString();
    cursors.hourly = hourlyState;
    if (!cursors.migrations || typeof cursors.migrations !== "object") cursors.migrations = {};
    cursors.migrations[GATEWAY_ATTRIBUTION_REPAIR_KEY] = new Date().toISOString();

    return {
      skipped: false,
      removals: plan.removals.size,
      credits: plan.credits.size,
      touched: touched.size,
      bucketsQueued,
      warnings: warnings.length,
    };
  }

  async function rebuildAgent2ApiCardFromUnknown({ cursors, queuePath, queueStatePath, dbPath } = {}) {
    const alreadyMarked = () => Boolean(
      cursors.migrations && typeof cursors.migrations === "object"
      && cursors.migrations[AGENT2API_CARD_REBUILD_KEY],
    );
    const markDone = (reason) => {
      if (!cursors.migrations || typeof cursors.migrations !== "object") cursors.migrations = {};
      cursors.migrations[AGENT2API_CARD_REBUILD_KEY] = new Date().toISOString();
      return { skipped: true, reason };
    };
    if (alreadyMarked()) return { skipped: true, reason: "already-applied" };
    // No database → nothing to rebuild, but do NOT record the key: an install
    // that adds Agent2API later must still get the exact rebuild.
    if (!dbPath || !fssync.existsSync(dbPath)) return { skipped: true, reason: "no-database" };
    // Rebuild only from rows the parser has already consumed. Including rows it
    // has not seen yet would count them here and again on the next sync.
    const boundary = cursors.gatewayObservations?.gateways?.agent2api?.legacyBoundary;
    const consumedRowId = Number.isSafeInteger(boundary) ? Math.min(Number(cursors?.agent2api?.lastRowId), boundary) : Number(cursors?.agent2api?.lastRowId);
    if (!Number.isSafeInteger(consumedRowId) || consumedRowId <= 0) return markDone("no-consumed-rows");

    const requests = await readSqliteJsonRowsAsync(
      dbPath,
      "SELECT ts, client, client_model, upstream_model, prompt_tokens, completion_tokens, "
        + "cache_read_tokens, status FROM requests WHERE row_id <= " + String(consumedRowId) + " ORDER BY row_id",
      {
        label: "Agent2API card rebuild",
        readOnly: true,
        throwOnReadFailure: true,
        maxBuffer: 64 * 1024 * 1024,
        timeout: 60_000,
      },
    );

    const desired = new Map();
    let unknownRows = 0;
    for (const row of requests) {
      if (Number(row.status) !== 200) continue;
      if (gatewayClientSource(row.client)) continue;
      unknownRows += 1;
      const hourStart = toUtcHalfHourStart(new Date(Number(row.ts)).toISOString());
      if (!hourStart) continue;
      const prompt = Math.max(0, Number(row.prompt_tokens) || 0);
      const cache = Math.max(0, Number(row.cache_read_tokens) || 0);
      const output = Math.max(0, Number(row.completion_tokens) || 0);
      const input = Math.max(0, prompt - cache);
      const model = normalizeModelInput(row.client_model || row.upstream_model) || DEFAULT_MODEL;
      const key = bucketKey(AGENT2API_SOURCE, model, hourStart);
      const totals = desired.get(key) || {
        input_tokens: 0,
        cached_input_tokens: 0,
        cache_creation_input_tokens: 0,
        output_tokens: 0,
        reasoning_output_tokens: 0,
        total_tokens: 0,
        billable_total_tokens: 0,
        total_cost_usd: 0,
        conversation_count: 0,
      };
      totals.input_tokens += input;
      totals.cached_input_tokens += cache;
      totals.output_tokens += output;
      totals.total_tokens += prompt + output;
      totals.billable_total_tokens += prompt + output;
      totals.conversation_count += 1;
      desired.set(key, totals);
    }

    const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..+$/, "").replace("T", "-");
    const rebuilt = [...desired.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([key, totals]) => {
      const parsed = parseBucketKey(key);
      return JSON.stringify({
        source: AGENT2API_SOURCE,
        model: parsed.model,
        hour_start: parsed.hourStart,
        input_tokens: totals.input_tokens,
        cached_input_tokens: totals.cached_input_tokens,
        cache_creation_input_tokens: totals.cache_creation_input_tokens,
        output_tokens: totals.output_tokens,
        reasoning_output_tokens: totals.reasoning_output_tokens,
        total_tokens: totals.total_tokens,
        billable_total_tokens: totals.billable_total_tokens,
        total_cost_usd: totals.total_cost_usd,
        conversation_count: totals.conversation_count,
      });
    });

    if (fssync.existsSync(queuePath)) {
      fssync.copyFileSync(queuePath, `${queuePath}.bak-agent2api-rebuild-${stamp}`);
    }
    const tmp = `${queuePath}.agent2api-rebuild.${process.pid}.${Date.now()}`;
    const output = fssync.createWriteStream(tmp, { encoding: "utf8" });
    let removed = 0;
    try {
      if (fssync.existsSync(queuePath)) {
        const input = readline.createInterface({
          input: fssync.createReadStream(queuePath, { encoding: "utf8" }),
          crlfDelay: Infinity,
        });
        for await (const line of input) {
          if (!line.trim()) continue;
          let row;
          try {
            row = JSON.parse(line);
          } catch {
            if (!output.write(`${line}\n`)) await once(output, "drain");
            continue;
          }
          if (row && row.source === AGENT2API_SOURCE) {
            removed += 1;
            continue;
          }
          if (!output.write(`${line}\n`)) await once(output, "drain");
        }
      }
      for (const line of rebuilt) {
        if (!output.write(`${line}\n`)) await once(output, "drain");
      }
      const finished = once(output, "finish");
      output.end();
      await finished;
      fssync.renameSync(tmp, queuePath);
    } catch (error) {
      output.destroy();
      try { fssync.unlinkSync(tmp); } catch { /* best effort */ }
      throw error;
    }

    const hourlyState = normalizeHourlyState(cursors?.hourly);
    const buckets = hourlyState.buckets;
    for (const key of Object.keys(buckets)) {
      if (key.startsWith(`${AGENT2API_SOURCE}${BUCKET_SEPARATOR}`)) delete buckets[key];
    }
    for (const [key, totals] of desired) {
      buckets[key] = { totals: { ...totals }, queuedKey: null };
    }
    hourlyState.updatedAt = new Date().toISOString();
    cursors.hourly = hourlyState;

    // The queue was rewritten (new inode), so the uploader's byte offset no
    // longer points at the end of what it consumed.
    if (queueStatePath) {
      let fd;
      try {
        fd = fssync.openSync(queueStatePath, "r+");
        const state = JSON.parse(fssync.readFileSync(fd, "utf8"));
        state.offset = 0;
        state.updatedAt = new Date().toISOString();
        const encoded = Buffer.from(JSON.stringify(state), "utf8");
        fssync.ftruncateSync(fd, 0);
        fssync.writeSync(fd, encoded, 0, encoded.length, 0);
      } catch {
        /* queue state is advisory; the next upload pass re-derives it */
      } finally {
        if (fd !== undefined) {
          try { fssync.closeSync(fd); } catch {}
        }
      }
    }

    if (!cursors.migrations || typeof cursors.migrations !== "object") cursors.migrations = {};
    cursors.migrations[AGENT2API_CARD_REBUILD_KEY] = new Date().toISOString();
    return {
      skipped: false,
      removed,
      rebuilt: rebuilt.length,
      unknownRows,
      models: new Set([...desired.keys()].map((key) => parseBucketKey(key).model)).size,
    };
  }

  return {
    parseAgent2ApiIncremental,
    parseMagpieIncremental,
    repairGatewayClientAttribution,
    rebuildAgent2ApiCardFromUnknown,
  };
}

module.exports = {
  resolveAgent2ApiDbPath,
  readAgent2ApiGatewayRowsForClient,
  legacyGatewaySessionRows,
  legacyGatewaySessionProof,
  resolveMagpieUsageLogPath,
  gatewayClientSource,
  gatewayCreditTotals,
  GATEWAY_ATTRIBUTION_REPAIR_KEY,
  AGENT2API_CARD_REBUILD_KEY,
  createGatewayLocalAdapter,
};
