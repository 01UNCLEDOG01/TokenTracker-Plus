const { claudeUserIdentity, collectClaudeForkAliases } = require("./claude-user-identity");
const { canonicalModelName } = require("./model-canonical");
const fs = require("node:fs/promises");
const fssync = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const readline = require("node:readline");
const { once } = require("node:events");
const { isDeepStrictEqual } = require("node:util");

const crypto = require("node:crypto");
const { ensureDir, writeJson, chmod600IfPossible } = require("./fs");
const { isTccProtectedPath } = require("./git-outcomes");
const { physicalJsonlRecords } = require("./jsonl-lines");
const {
  resolveAutoClawSessionFiles,
  resolveColaSessionFiles,
  toAgentSessionRecord,
  resolveJunieSessionFiles,
  toJunieRecords,
  resolveOpenCodeReviewSessionFiles,
  toOpenCodeReviewRecord,
  resolveAmpThreadFiles,
  parseAmpThreadUsage,
} = require("./agent-jsonl-sessions");
const {
  resolveCoworkChatFiles,
  toCoworkSessionRecord,
} = require("./cowork-sessions");
const { readSqliteJsonRows, readSqliteJsonRowsAsync } = require("./sqlite-reader");
const wsl = require("./wsl-probe");
const { resolveInstallPaths } = require("./install-resolver");
const { expandHome } = require("./scan-roots");
const {
  consumeUsageDelta,
  createUsageDeltaState,
  snapshotUsageBaselines,
} = require("./codex-token-usage");
const {
  applyCodexModelEvent,
  createCodexModelAttributionState,
  currentCodexModel,
  snapshotCodexModelAttributionState,
} = require("./codex-model-attribution");
const {
  CODEX_SERVICE_TIER_MARKER,
  readCodexServiceTier,
  isPriorityServiceTier,
  isUltrafastServiceTier,
} = require("./codex-service-tier");
const {
  awaitsCompactedLine,
  createCompactionResponseIds,
  createUsageRecordState,
  extractTokenUsageRecord,
  isCodexTurnEndEvent,
  isRecordOnly,
  noteLineAfterUsageRecord,
  noteTokenCount,
  noteTurnEnd,
  noteUsageRecord,
  snapshotUsageRecordState,
  takeCompactionOnTokenCount,
} = require("./codex-usage-record");
const {
  DEVIN_TABLE_PROBE_SQL,
  devinUsageSql,
  buildDevinUsageEvents,
} = require("./devin-usage");
const { USD_TICKS_PER_USD, normalizeGrokUsage } = require("./grok-usage");
const { resolveTraeDbPaths, readTraeUsageRows, resolveTraeCnLocalDbPath, readTraeCnUsageRows } = require("./trae-db");
const { normalizeTraeUsage, normalizeTraeModel, traeTimestamp } = require("./trae-usage");

const {
  DEFAULT_SOURCE,
  DEFAULT_MODEL,
  BUCKET_SEPARATOR,
  toNonNegativeInt,
  toNonNegativeNumber,
  firstPresentNonNegativeInt,
  firstPositiveOrPresentNonNegativeInt,
  coerceEpochMs,
  safeReadDir,
  expandHomePath,
  normalizeNonNegativeNumber,
  normalizeSourceInput,
  normalizeModelInput,
  bucketKey,
  projectBucketKey,
  groupBucketKey,
  parseBucketKey,
  toUtcHalfHourStart,
  initTotals,
  PRIORITY_SUBSET_FIELDS,
  ULTRAFAST_SUBSET_FIELDS,
  SPEED_TIER_SUBSET_FIELDS,
  addPriorityUsage,
  addUltrafastUsage,
  prioritySubsetOf,
  addTotals,
  subtractTotals,
  totalsKey,
  cloneTotals,
  getHourlyBucket,
  getProjectBucket,
  findDshJsonProperty,
  parseDshJsonString,
  parseDshJsonNumber,
  parseDshUsageSlice,
} = require("./rollout/core/shared");
const {
  resolveGooseDbPath,
  parseGooseModelName,
  parseGooseCreatedAt,
  readGooseSessionsFromSqlite,
  createGooseAdapter,
} = require("./rollout/adapters/goose");
const {
  reasonixHomeCandidates,
  resolveReasonixHome,
  REASONIX_SCAN_MAX_DEPTH,
  collectReasonixTelemetryFiles,
  resolveReasonixTelemetryFiles,
  readReasonixSnapshot,
  normalizeReasonixTotals,
  diffReasonixTotals,
  reasonixTimestamp,
  normalizeReasonixModel,
  addReasonixDelta,
  createReasonixAdapter,
} = require("./rollout/adapters/reasonix");
const {
  resolveMuseHome,
  collectMuseSessionFiles,
  resolveMuseSessionFiles,
  resolveMuseDefaultModel,
  museRangeFingerprint,
  museHeadFingerprint,
  musePrefixFingerprint,
  museResumeLooksAppendOnly,
  isMuseSubagentSessionFile,
  createMuseAdapter,
} = require("./rollout/adapters/muse");
const {
  COMMAND_CODE_SOURCE,
  COMMAND_CODE_STATE_VERSION,
  COMMAND_CODE_FILE_CACHE_VERSION,
  COMMAND_CODE_HEADER_MAX_BYTES,
  COMMAND_CODE_HOME_DIR,
  COMMAND_CODE_PROJECTS_DIR,
  isCommandCodeSessionLogName,
  resolveCommandCodeHome,
  resolveCommandCodeHomes,
  resolveCommandCodeSessionFiles,
  isCommandCodePathMissing,
  readCommandCodeDirectory,
  normalizeCommandCodeModelName,
  commandCodeUsageToTotals,
  isCompleteCommandCodeRecord,
  extractCommandCodeLine,
  extractCommandCodeSessionUsage,
  compactCommandCodeMessage,
  expandCommandCodeTotals,
  normalizeCommandCodeState,
  readCommandCodeSessionSnapshot,
  createCommandCodeAdapter,
} = require("./rollout/adapters/commandcode");
const {
  resolveDroidSessionsDir,
  resolveDroidSessionsDirs,
  listDroidSettingsFiles,
  normalizeDroidModelName,
  normalizeDroidProvider,
  inferDroidProviderFromModel,
  defaultDroidModelForProvider,
  droidSessionIdFromPath,
  extractDroidModelFromSidecarJsonl,
  applyDroidTotalFallback,
  resolveDroidModel,
  dedupeDroidSettingsFilesBySession,
  createDroidAdapter,
} = require("./rollout/adapters/droid");
const {
  resolveGrokBuildHome,
  resolveGrokBuildSessions,
  mergeGrokUsagePrecision,
  clearSourceHourlyBuckets,
  retractStaleSourceQueueRows,
  createGrokBuildAdapter,
} = require("./rollout/adapters/grok-build");
const {
  resolveDshHome,
  resolveDshHomes,
  resolveDshSessionFiles,
  isDshSessionLogName,
  parseDshVersion,
  readDshSessionText,
  decodeDshZstd,
  inspectDshZstdFrames,
  normalizeDshModelName,
  dshUsageToTotals,
  extractDshSessionUsage,
  createDshAdapter,
} = require("./rollout/adapters/dsh");
const CLAUDE_MEM_OBSERVER_PATH_SEGMENT = "--claude-mem-observer-sessions";
const CLAUDE_MEM_OBSERVER_PROJECT_REF =
  "https://local.tokentracker/claude-mem/observer-sessions";
const PROJECT_ABSENT_CONTEXT_RESCAN_MS = 24 * 60 * 60 * 1000;
const DEFAULT_CODEX_COLD_SKIP_RECENT_DAYS = 2;
// A rollout keeps its creation date in its name, but Codex appends to a session
// for as long as it stays open, so a file dated Monday can still be growing on
// Thursday. Cold files younger than this are stat'ed every sync and re-read when
// they grew past the cursor (#592); older ones stay stat-free and rely on the
// daily cold-scan audit, which bounds the per-sync cost on machines with tens of
// thousands of rollouts.
const DEFAULT_CODEX_COLD_GROWTH_STAT_DAYS = 30;
const FILE_METADATA_CONCURRENCY = 32;

async function mapConcurrent(items, concurrency, mapper) {
  if (!Array.isArray(items) || items.length === 0) return [];
  const results = new Array(items.length);
  let nextIndex = 0;
  const workerCount = Math.min(
    items.length,
    Math.max(1, Math.floor(Number(concurrency) || 1)),
  );
  const workers = Array.from({ length: workerCount }, async () => {
    while (nextIndex < items.length) {
      const index = nextIndex;
      nextIndex += 1;
      results[index] = await mapper(items[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}

async function listRolloutFiles(sessionsDir, options = {}) {
  const out = [];
  const dayInventoryCache =
    options?.dayInventoryCache && typeof options.dayInventoryCache === "object"
      ? options.dayInventoryCache
      : null;
  const stats = options?.stats && typeof options.stats === "object" ? options.stats : null;
  if (dayInventoryCache) {
    // v2: isRolloutFileName also accepts rollout-*.jsonl.zst/.zstd. Old v1
    // day lists omit archives that were already on disk when the directory
    // metadata last matched, so bump to force a one-time rescan.
    if (dayInventoryCache.version !== 2) {
      dayInventoryCache.days = {};
    }
    dayInventoryCache.version = 2;
    if (!dayInventoryCache.days || typeof dayInventoryCache.days !== "object") {
      dayInventoryCache.days = {};
    }
  }
  const years = (await safeReadDir(sessionsDir))
    .filter((entry) => /^[0-9]{4}$/.test(entry.name) && entry.isDirectory());
  const monthGroups = await mapConcurrent(
    years,
    FILE_METADATA_CONCURRENCY,
    async (year) => {
      const yearDir = path.join(sessionsDir, year.name);
      const months = await safeReadDir(yearDir);
      return months
        .filter((entry) => /^[0-9]{2}$/.test(entry.name) && entry.isDirectory())
        .map((entry) => path.join(yearDir, entry.name));
    },
  );
  const monthDirs = monthGroups.flat();
  const dayGroups = await mapConcurrent(
    monthDirs,
    FILE_METADATA_CONCURRENCY,
    async (monthDir) => {
      const days = await safeReadDir(monthDir);
      return days
        .filter((entry) => /^[0-9]{2}$/.test(entry.name) && entry.isDirectory())
        .map((entry) => path.join(monthDir, entry.name));
    },
  );
  const dayDirs = dayGroups.flat();
  const fileGroups = await mapConcurrent(
    dayDirs,
    FILE_METADATA_CONCURRENCY,
    (dayDir) => listRolloutDayFiles(dayDir, { dayInventoryCache, stats }),
  );
  for (const files of fileGroups) out.push(...files);

  out.sort((a, b) => a.localeCompare(b));
  return out;
}

async function listRolloutDayFiles(dayDir, { dayInventoryCache, stats } = {}) {
  const cacheDays = dayInventoryCache?.days;
  const dayStat = dayInventoryCache ? await fs.stat(dayDir).catch(() => null) : null;
  const statKey = dayStat && dayStat.isDirectory() ? directoryInventoryStatKey(dayStat) : null;
  const cached = cacheDays && cacheDays[dayDir];
  if (
    statKey &&
    cached &&
    typeof cached === "object" &&
    cached.statKey === statKey &&
    Array.isArray(cached.files) &&
    cached.files.every(isRolloutFileName)
  ) {
    if (stats) stats.dayInventoryCacheHits = Number(stats.dayInventoryCacheHits || 0) + 1;
    return cached.files.map((name) => path.join(dayDir, name));
  }

  if (stats && cached) stats.dayInventoryCacheMisses = Number(stats.dayInventoryCacheMisses || 0) + 1;
  const entries = await safeReadDir(dayDir);
  const files = [];
  for (const f of entries) {
    if (!f.isFile()) continue;
    if (!isRolloutFileName(f.name)) continue;
    files.push(f.name);
  }
  files.sort((a, b) => a.localeCompare(b));
  if (cacheDays && statKey) {
    cacheDays[dayDir] = {
      statKey,
      files,
      updatedAt: new Date().toISOString(),
    };
  }
  return files.map((name) => path.join(dayDir, name));
}

function isRolloutFileName(name) {
  if (typeof name !== "string") return false;
  if (name.includes("/") || name.includes("\\")) return false;
  if (name !== path.basename(name)) return false;
  if (!name.startsWith("rollout-")) return false;
  return name.endsWith(".jsonl") || isCompressedRolloutFileName(name);
}

// Compressed rollout archives cannot be tailed by byte offset: the cursor
// stores compressed bytes while the parser consumes decompressed text. Treat
// them as content-addressed snapshots — one parse per (inode, size) version —
// reusing the DSH session's zstd machinery (built-in zlib first,
// `@mongodb-js/zstd` fallback) including its multi-frame handling. Returns
// null for a missing/non-file path; an empty archive yields no lines (the
// same outcome as an empty uncompressed rollout).
const CODEX_ROLLOUT_COMPRESSED_PATTERN = /^rollout-.*\.jsonl\.zstd?$/;
const CODEX_ROLLOUT_TEXT_MAX_BYTES = 256 * 1024 * 1024;

function isCompressedRolloutFileName(name) {
  return typeof name === "string" && CODEX_ROLLOUT_COMPRESSED_PATTERN.test(name);
}

function isCompressedRolloutPath(filePath) {
  if (typeof filePath !== "string") return false;
  return isCompressedRolloutFileName(path.basename(filePath));
}

async function readCodexRolloutSnapshot(filePath, { maxOutputBytes = CODEX_ROLLOUT_TEXT_MAX_BYTES } = {}) {
  const handle = await fs.open(filePath, "r").catch(() => null);
  if (!handle) return null;
  try {
    const initialStat = await handle.stat().catch(() => null);
    if (!initialStat || !initialStat.isFile()) return null;
    const outputLimit = Number.isSafeInteger(maxOutputBytes) && maxOutputBytes >= 0
      ? maxOutputBytes
      : CODEX_ROLLOUT_TEXT_MAX_BYTES;
    let data;
    try {
      data = await handle.readFile();
    } catch (_error) {
      // Transient mount/IO failures (e.g. WSL ESTALE) must not abort the rest
      // of sync; treat like a missing archive and keep the prior cursor.
      return null;
    }
    const metadata = {
      size: data.length,
      mtimeMs: Number.isFinite(initialStat.mtimeMs) ? initialStat.mtimeMs : 0,
      inode: initialStat.ino || 0,
    };
    if (data.length === 0) return { ...metadata, unchanged: false, lines: [] };
    let decoded;
    try {
      const inspected = inspectDshZstdFrames(data, outputLimit);
      decoded = await decodeDshZstd(data, { maxOutputBytes: outputLimit, inspected });
    } catch (_error) {
      // Malformed / truncated / oversized archives must not abort the rest of
      // the sync: return null so the caller keeps the prior cursor and retries.
      return null;
    }
    // Fatal UTF-8: uncompressed JSONL parsing rejects invalid bytes under
    // invalidRecordPolicy=throw. toString("utf8") would silently replace them
    // and claim utf8Valid, so a corrupted discriminator could drop usage
    // during repairCodexRescanInflation. Fail the snapshot instead.
    let text;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(decoded);
    } catch (_error) {
      return null;
    }
    return { ...metadata, unchanged: false, lines: text.length > 0 ? text.split("\n") : [] };
  } finally {
    await handle.close().catch(() => {});
  }
}

function directoryInventoryStatKey(st) {
  return [
    Number(st.ino || 0),
    Number(st.size || 0),
    Number(st.mtimeMs || 0),
    Number(st.ctimeMs || 0),
  ].join(":");
}

// Collect rollout-*.jsonl at ANY depth under dir. listRolloutFiles requires the
// strict YYYY/MM/DD/ nesting Codex itself writes, but Codex-Manager archives
// sessions FLAT into ~/.codex/archived_sessions/ (issue #187), so the strict
// scanner misses them. This recursive variant handles both flat and nested
// layouts; safe because the codex event dedup keys on sessionUUID + timestamp,
// so an archived copy of an already-counted session re-reads as a no-op.
async function listRolloutFilesDeep(dir) {
  const out = [];
  async function walk(d) {
    const entries = await safeReadDir(d);
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) {
        await walk(p);
      } else if (e.isFile() && isRolloutFileName(e.name)) {
        out.push(p);
      }
    }
  }
  await walk(dir);
  out.sort((a, b) => a.localeCompare(b));
  return out;
}

async function listClaudeProjectFiles(projectsDir) {
  const out = [];
  await walkClaudeProjects(projectsDir, out);
  out.sort((a, b) => a.localeCompare(b));
  return out;
}

async function listGeminiSessionFiles(tmpDir) {
  const out = [];
  const roots = await safeReadDir(tmpDir);
  for (const root of roots) {
    if (!root.isDirectory()) continue;
    const chatsDir = path.join(tmpDir, root.name, "chats");
    const chats = await safeReadDir(chatsDir);
    for (const entry of chats) {
      if (!entry.isFile()) continue;
      if (!entry.name.startsWith("session-") || !entry.name.endsWith(".json")) continue;
      out.push(path.join(chatsDir, entry.name));
    }
  }
  out.sort((a, b) => a.localeCompare(b));
  return out;
}

async function listOpencodeMessageFiles(storageDir) {
  const out = [];
  const messageDir = path.join(storageDir, "message");
  await walkOpencodeMessages(messageDir, out);
  out.sort((a, b) => a.localeCompare(b));
  return out;
}

async function parseRolloutIncremental({
  rolloutFiles,
  cursors,
  codexEventStore,
  queuePath,
  projectQueuePath,
  onProgress,
  source,
  publicRepoResolver,
  diagnostics,
  invalidRecordPolicy = "skip",
}) {
  if (invalidRecordPolicy !== "skip" && invalidRecordPolicy !== "throw") {
    throw new TypeError(`unsupported invalidRecordPolicy: ${invalidRecordPolicy}`);
  }
  await ensureDir(path.dirname(queuePath));
  let filesProcessed = 0;
  let eventsAggregated = 0;

  const cb = typeof onProgress === "function" ? onProgress : null;
  const totalFiles = Array.isArray(rolloutFiles) ? rolloutFiles.length : 0;
  const hourlyState = normalizeHourlyState(cursors?.hourly);
  const projectEnabled = typeof projectQueuePath === "string" && projectQueuePath.length > 0;
  const projectState = projectEnabled ? normalizeProjectState(cursors?.projectHourly) : null;
  const projectTouchedBuckets = projectEnabled ? new Set() : null;
  const projectMetaCache = projectEnabled ? new Map() : null;
  const publicRepoCache = projectEnabled ? new Map() : null;
  const projectFreshnessCache = projectEnabled ? new Map() : null;
  const projectFreshnessNowMs = Date.now();
  const touchedBuckets = new Set();
  const defaultSource = normalizeSourceInput(source) || DEFAULT_SOURCE;
  preserveCodexModelBuckets(hourlyState, touchedBuckets);
  const syncDiagnostics = diagnostics && typeof diagnostics === "object" ? diagnostics : null;

  if (!cursors.files || typeof cursors.files !== "object") {
    cursors.files = {};
  }
  // Counted Codex compaction calls by response_id (issue #652). Core cursor
  // state, so a fork replay or a copied rollout under any path or day shard
  // sees every compaction counted before.
  const compactionResponseIds = createCompactionResponseIds(cursors);

  // Persisted set of seen Codex event keys (sessionUUID:eventTimestamp). Mirrors
  // the claudeHashes pattern: it makes an inode-changing re-scan idempotent so an
  // external rewrite of a session file (Codex-Manager's atomic provider-patch on
  // account switch, issue #187) cannot re-count already-counted events.
  const externalCodexEventStore =
    codexEventStore &&
    typeof codexEventStore.has === "function" &&
    typeof codexEventStore.add === "function"
      ? codexEventStore
      : null;
  const createRolloutEventDedup = ({ cursorKey, externalEventStore = null }) => {
    const previousHashes = Array.isArray(cursors?.[cursorKey]) ? cursors[cursorKey] : [];
    if (!externalEventStore && !Array.isArray(cursors[cursorKey])) {
      cursors[cursorKey] = previousHashes;
    }
    let seenEvents = null;
    let newEventKeys = null;
    let newEventKeySet = null;
    let appendOnlyEvents = null;
    let historicalEvents = null;

    const ensureNewEventKeys = () => {
      if (!newEventKeys) newEventKeys = [];
      if (!newEventKeySet) newEventKeySet = new Set();
    };
    const recordNewEvent = (key) => {
      ensureNewEventKeys();
      if (newEventKeySet.has(key)) return;
      newEventKeySet.add(key);
      newEventKeys.push(key);
      if (seenEvents) seenEvents.add(key);
      externalEventStore?.add(key);
    };
    const getAppendOnlyEvents = () => {
      if (!appendOnlyEvents) {
        appendOnlyEvents = {
          has(key) {
            return Boolean(newEventKeySet?.has(key) || seenEvents?.has(key));
          },
          add: recordNewEvent,
        };
      }
      return appendOnlyEvents;
    };
    const getHistoricalEvents = () => {
      if (externalEventStore) {
        if (!historicalEvents) {
          historicalEvents = {
            has(key) {
              return Boolean(newEventKeySet?.has(key) || externalEventStore.has(key));
            },
            add: recordNewEvent,
          };
        }
        return historicalEvents;
      }
      if (!seenEvents) {
        seenEvents = new Set(previousHashes);
        for (const key of newEventKeys || []) seenEvents.add(key);
        if (syncDiagnostics && cursorKey === "codexHashes") {
          syncDiagnostics.hash_set_constructions += 1;
        }
      }
      if (!historicalEvents) {
        historicalEvents = {
          has: (key) => seenEvents.has(key),
          add: recordNewEvent,
        };
      }
      return historicalEvents;
    };

    return {
      getAppendOnlyEvents,
      getHistoricalEvents,
      persist() {
        if (!externalEventStore) {
          for (const key of newEventKeys || []) previousHashes.push(key);
        }
      },
      size() {
        return externalEventStore
          ? Number(externalEventStore.size || 0)
          : Array.isArray(cursors[cursorKey])
            ? cursors[cursorKey].length
            : previousHashes.length;
      },
    };
  };
  const codexEventDedup = createRolloutEventDedup({
    cursorKey: "codexHashes",
    externalEventStore: externalCodexEventStore,
  });
  let acodeEventDedup = null;
  const getAcodeEventDedup = () => {
    if (!acodeEventDedup) {
      acodeEventDedup = createRolloutEventDedup({ cursorKey: "acodeHashes" });
    }
    return acodeEventDedup;
  };
  let cursorSessionPaths = null;
  if (syncDiagnostics) {
    const codexParseCandidates = (Array.isArray(rolloutFiles) ? rolloutFiles : []).reduce((count, entry) => {
      const entrySource = typeof entry === "string"
        ? defaultSource
        : normalizeSourceInput(entry?.source) || defaultSource;
      return count + (entrySource === DEFAULT_SOURCE ? 1 : 0);
    }, 0);
    const discoveredRollouts = Number(syncDiagnostics.discovered_rollouts);
    const cursorKeys = Number(syncDiagnostics.cursor_keys);
    const coldSkipped = Number(syncDiagnostics.cold_skipped);
    const parseCandidates = Number(syncDiagnostics.parse_candidates);
    Object.assign(syncDiagnostics, {
      discovered_rollouts: Number.isFinite(discoveredRollouts) ? discoveredRollouts : codexParseCandidates,
      cursor_keys: Number.isFinite(cursorKeys) ? cursorKeys : Object.keys(cursors.files).length,
      parse_candidates: Number.isFinite(parseCandidates) ? parseCandidates : codexParseCandidates,
      stat_candidates: 0,
      cold_skipped: Number.isFinite(coldSkipped) ? coldSkipped : 0,
      content_files_read: 0,
      hash_set_constructions: 0,
      hash_array_materializations: 0,
      hash_array_materialized_items: 0,
      codex_hash_count: codexEventDedup.size(),
    });
  }
  const getCursorSessionPaths = () => {
    if (cursorSessionPaths) return cursorSessionPaths;
    cursorSessionPaths = new Map();
    for (const existingPath of Object.keys(cursors.files)) {
      const sessionId = codexSessionIdFromPath(existingPath);
      if (!sessionId) continue;
      if (!cursorSessionPaths.has(sessionId)) cursorSessionPaths.set(sessionId, new Set());
      cursorSessionPaths.get(sessionId).add(existingPath);
    }
    return cursorSessionPaths;
  };
  const needsHistoricalRolloutDedup = ({
    filePath,
    prev,
    sameInode,
    truncated,
    startOffset,
    rebuildingBaseline,
  }) => {
    if (rebuildingBaseline) return true;
    if (prev && (!sameInode || truncated)) return true;

    // Same session under another cursor path — the two roots of a `union`
    // install (src/lib/install-resolver.js) reaching one file, or a
    // sessions/ -> archived_sessions/ move. This MUST be decided before the
    // steady-state short-circuit below: the append-only tracker only knows keys
    // written during the current run, so when the other path has nothing new to
    // read it contributes none, and a path whose cursor fell behind (a distro
    // that was briefly unreachable, a TOKENTRACKER_WSL_MODE round-trip) replays
    // its gap into the persisted buckets. Only the persisted set can catch that.
    const sessionId = codexSessionIdFromPath(filePath);
    if (!sessionId) return true;
    const knownPaths = getCursorSessionPaths().get(sessionId);
    if (knownPaths) {
      for (const knownPath of knownPaths) {
        if (knownPath !== filePath) return true;
      }
    }

    // Steady state: one path, already read past, not rotated. Everything after
    // our own offset is genuinely new, so skip the persisted-set construction.
    if (sameInode && !truncated && startOffset > 0) return false;
    if (prev?.lastTotal) return true;
    return false;
  };

  // Metadata reads are independent while parsing and bucket mutation are not.
  // Prefetch stats with bounded concurrency, then retain the original stable
  // file order for parsing, deduplication, cursor updates, and queue writes.
  const rolloutStats = await mapConcurrent(
    rolloutFiles,
    FILE_METADATA_CONCURRENCY,
    async (entry) => {
      const filePath = typeof entry === "string" ? entry : entry?.path;
      if (!filePath) return null;
      return fs.stat(filePath).catch(() => null);
    },
  );
  // P0-3（审计 2026-10-25）：游标先缓冲、enqueue 成功后才写回 cursors.files——
  // 循环中途抛错或 appendFile 失败时这批文件下轮从头重读（增量重算幂等），
  // 旧顺序会让已推进的游标越过未落盘的增量，用量永久少计。
  const pendingCursorWrites = [];
  for (let idx = 0; idx < rolloutFiles.length; idx++) {
    const entry = rolloutFiles[idx];
    const filePath = typeof entry === "string" ? entry : entry?.path;
    if (!filePath) continue;
    const fileSource =
      typeof entry === "string"
        ? defaultSource
        : normalizeSourceInput(entry?.source) || defaultSource;
    if (syncDiagnostics && fileSource === DEFAULT_SOURCE) syncDiagnostics.stat_candidates += 1;
    const st = rolloutStats[idx];
    if (!st || !st.isFile()) continue;

    const key = filePath;
    const prev = cursors.files[key] || null;
    const inode = st.ino || 0;
    const sameInode = prev && prev.inode === inode;
    const prevOffset = sameInode ? prev.offset || 0 : 0;
    const truncated = sameInode && prevOffset > st.size;
    const rebuildingCodexBaseline = Boolean(
      (fileSource === DEFAULT_SOURCE || fileSource === "acode") &&
      sameInode &&
      !truncated &&
      prevOffset > 0 &&
      prevOffset < st.size &&
      (!prev.lastTotal || typeof prev.lastTotal !== "object")
    );
    const startOffset = sameInode && !truncated && !rebuildingCodexBaseline ? prevOffset : 0;
    const lastTotal = sameInode && !truncated && !rebuildingCodexBaseline
      ? prev.lastTotal || null
      : null;
    const tokenUsageBaselines = sameInode && !truncated && !rebuildingCodexBaseline
      ? prev.tokenUsageBaselines || null
      : null;
    const lastModel = sameInode && !truncated ? prev.lastModel || null : null;
    const lastServiceTier = sameInode && !truncated ? prev.lastServiceTier || null : null;
    const modelAttributionState = sameInode && !truncated
      ? prev.modelAttributionState || null
      : null;
    // Only valid for the bytes before the resume offset; a rescan from 0
    // rebuilds it. A cursor from before #652 with a lastTotal has seen a
    // token_count already.
    const usageRecordState = startOffset > 0
      ? prev?.codexUsageRecord || (prev?.lastTotal ? { sawTokenCount: true } : null)
      : null;

    // Compressed archives are whole-file snapshots. If the compressed bytes
    // changed under the same inode, force historical dedup; parseRolloutFile
    // ignores retained baselines for the parse itself. Do NOT clear cursor
    // fields here — a soft decode failure must leave the prior cursor intact.
    const compressedSnapshotRescan = isCompressedRolloutPath(filePath)
      && sameInode
      && !truncated
      && prevOffset > 0
      && prevOffset !== st.size;

    const codexProjectFastPath =
      projectEnabled && (fileSource === DEFAULT_SOURCE || fileSource === "acode");
    const projectOffset = sameInode && !truncated ? Number(prev.projectOffset || 0) : 0;
    const projectUpToDate =
      codexProjectFastPath &&
      typeof publicRepoResolver !== "function" &&
      projectOffset >= st.size &&
      (await isProjectFileContextFresh(prev?.projectFileContext, {
        freshnessCache: projectFreshnessCache,
        nowMs: projectFreshnessNowMs,
      }));
    const projectContextOnlyScan =
      codexProjectFastPath &&
      typeof publicRepoResolver !== "function" &&
      sameInode &&
      !truncated &&
      startOffset >= st.size &&
      !projectUpToDate;
    if (
      sameInode &&
      !truncated &&
      startOffset >= st.size &&
      (!projectEnabled || projectUpToDate)
    ) {
      if (cb) {
        cb({
          index: idx + 1,
          total: totalFiles,
          filePath,
          filesProcessed,
          eventsAggregated,
          bucketsQueued: touchedBuckets.size,
        });
      }
      continue;
    }

    const projectContext = projectEnabled
      ? await resolveProjectContextForFile({
          filePath,
          projectMetaCache,
          publicRepoCache,
          publicRepoResolver,
          projectState,
        })
      : null;
    const projectRef = projectContext?.projectRef || null;
    const projectKey = projectContext?.projectKey || null;

    if (syncDiagnostics && !projectContextOnlyScan && fileSource === DEFAULT_SOURCE) {
      syncDiagnostics.content_files_read += 1;
    }
    const rolloutEventDedup = fileSource === DEFAULT_SOURCE
      ? codexEventDedup
      : fileSource === "acode"
        ? getAcodeEventDedup()
        : null;
    const codexEventTracker = rolloutEventDedup
      ? (compressedSnapshotRescan
          || needsHistoricalRolloutDedup({
          filePath,
          prev,
          sameInode,
          truncated,
          startOffset,
          rebuildingBaseline: rebuildingCodexBaseline,
        })
          ? rolloutEventDedup.getHistoricalEvents
          : rolloutEventDedup.getAppendOnlyEvents)
      : null;
    const result = projectContextOnlyScan
      ? await scanRolloutProjectFileContexts({
          filePath,
          fileStat: st,
          lastTotal,
          tokenUsageBaselines,
          lastModel,
          lastServiceTier,
          modelAttributionState,
          projectState,
          projectMetaCache,
          publicRepoCache,
          publicRepoResolver,
          projectContext,
          invalidRecordPolicy,
        })
      : await parseRolloutFile({
          filePath,
          fileStat: st,
          startOffset,
          lastTotal,
          tokenUsageBaselines,
          lastModel,
          lastServiceTier,
          modelAttributionState,
          usageRecordState,
          compactionResponseIds,
          hourlyState,
          touchedBuckets,
          source: fileSource,
          projectState,
          projectTouchedBuckets,
          projectRef,
          projectKey,
          projectMetaCache,
          publicRepoCache,
          publicRepoResolver,
          projectContext,
          seenCodexEvents: codexEventTracker,
          sessionId: codexSessionIdFromPath(filePath),
          invalidRecordPolicy,
        });

    if (result.snapshotUnavailable) {
      // Leave cursors.files[key] untouched so the next readable snapshot is
      // compared against the prior (inode, offset, baselines).
      if (cb) {
        cb({
          index: idx + 1,
          total: totalFiles,
          filePath,
          filesProcessed,
          eventsAggregated,
          bucketsQueued: touchedBuckets.size,
        });
      }
      continue;
    }

    const nextCursor = {
      inode,
      offset: result.endOffset,
      lastTotal: result.lastTotal,
      tokenUsageBaselines: result.tokenUsageBaselines,
      lastModel: result.lastModel,
      lastServiceTier: result.lastServiceTier || null,
      modelAttributionState: result.modelAttributionState,
      updatedAt: new Date().toISOString(),
    };
    const nextUsageRecordState = projectContextOnlyScan
      ? usageRecordState
      : result.usageRecordState;
    if (nextUsageRecordState) nextCursor.codexUsageRecord = nextUsageRecordState;
    // Files whose usage only exists as token_usage_record rows are not
    // counted (issue #652); keep them in core cursor state so sync and status
    // can warn without loading per-file cursor shards.
    if (fileSource === DEFAULT_SOURCE) {
      if (isRecordOnly(nextUsageRecordState)) {
        (cursors.codexUsageRecordOnlyFiles ||= {})[key] = true;
      } else if (cursors.codexUsageRecordOnlyFiles?.[key]) {
        delete cursors.codexUsageRecordOnlyFiles[key];
      }
    }
    if (codexProjectFastPath) {
      nextCursor.projectOffset = result.endOffset;
      nextCursor.projectFileContext = buildProjectFileContext(
        result.projectFileContexts,
        projectFreshnessNowMs,
      );
    } else if (Number.isFinite(prev?.projectOffset)) {
      nextCursor.projectOffset = prev.projectOffset;
      if (prev?.projectFileContext) nextCursor.projectFileContext = prev.projectFileContext;
    }
    pendingCursorWrites.push([key, nextCursor]);

    filesProcessed += 1;
    eventsAggregated += result.eventsAggregated;

    if (cb) {
      cb({
        index: idx + 1,
        total: totalFiles,
        filePath,
        filesProcessed,
        eventsAggregated,
        bucketsQueued: touchedBuckets.size,
      });
    }
  }

  const bucketsQueued = await enqueueTouchedBuckets({ queuePath, hourlyState, touchedBuckets });
  const projectBucketsQueued = projectEnabled
    ? await enqueueTouchedProjectBuckets({ projectQueuePath, projectState, projectTouchedBuckets })
    : 0;
  for (const [cursorKey, cursorValue] of pendingCursorWrites) cursors.files[cursorKey] = cursorValue;
  codexEventDedup.persist();
  acodeEventDedup?.persist();
  if (syncDiagnostics) {
    syncDiagnostics.codex_hash_count = codexEventDedup.size();
  }
  hourlyState.updatedAt = new Date().toISOString();
  cursors.hourly = hourlyState;
  if (projectState) {
    projectState.updatedAt = new Date().toISOString();
    cursors.projectHourly = projectState;
  }
  compactionResponseIds.persist();
  // A deleted rollout no longer needs a warning. The map is empty unless a
  // record-only writer exists, so this is normally free.
  for (const flaggedPath of Object.keys(cursors.codexUsageRecordOnlyFiles || {})) {
    if (!fssync.existsSync(flaggedPath)) delete cursors.codexUsageRecordOnlyFiles[flaggedPath];
  }

  return { filesProcessed, eventsAggregated, bucketsQueued, projectBucketsQueued };
}

async function filterColdCodexRolloutFiles({
  rolloutFiles,
  cursors,
  codexCursorStore = null,
  projectEnabled = false,
  auditDue = false,
  nowMs = Date.now(),
  recentDays = DEFAULT_CODEX_COLD_SKIP_RECENT_DAYS,
  growthStatDays = DEFAULT_CODEX_COLD_GROWTH_STAT_DAYS,
  diagnostics = null,
} = {}) {
  const files = Array.isArray(rolloutFiles) ? rolloutFiles : [];
  const syncDiagnostics = diagnostics && typeof diagnostics === "object" ? diagnostics : null;
  const isCodexEntry = (entry) => (
    typeof entry === "string" || (normalizeSourceInput(entry?.source) || DEFAULT_SOURCE) === DEFAULT_SOURCE
  );
  if (syncDiagnostics) {
    const discoveredRollouts = files.reduce(
      (count, entry) => count + (isCodexEntry(entry) ? 1 : 0),
      0,
    );
    syncDiagnostics.discovered_rollouts = discoveredRollouts;
    syncDiagnostics.cursor_keys = Number.isFinite(codexCursorStore?.fileCount)
      ? codexCursorStore.fileCount
      : Object.keys(cursors?.files || {}).length;
    syncDiagnostics.cold_skipped = 0;
    syncDiagnostics.parse_candidates = discoveredRollouts;
  }
  if (
    !codexCursorStore &&
    (auditDue || !cursors?.files || typeof cursors.files !== "object")
  ) {
    return { rolloutFiles: files, skipped: 0 };
  }

  const activeDates = activeCodexRolloutDates(files, { nowMs, recentDays });
  const freshnessCache = new Map();
  const cursorLoadDirectories = new Set();
  const coldDaySkipDecisions = new Map();
  const out = [];
  let skipped = 0;
  let cursorStoreRestarted = false;

  const loadCodexCursorDirectory = async (filePath) => {
    if (!codexCursorStore) return;
    const directory = path.dirname(filePath);
    if (cursorLoadDirectories.has(directory)) return;
    cursorLoadDirectories.add(directory);
    const result = await codexCursorStore.loadCodexFilesForPaths([filePath], cursors);
    if (result?.restarted) cursorStoreRestarted = true;
  };

  const canSkipCodexDirectory = async (filePath) => {
    if (!codexCursorStore) return false;
    const directory = path.dirname(filePath);
    if (coldDaySkipDecisions.has(directory)) {
      return coldDaySkipDecisions.get(directory);
    }
    const decision = await codexCursorStore.canSkipCodexDay({
      filePath,
      dayInventoryCache: cursors?.codexDayInventoryCache,
      nowMs,
    });
    coldDaySkipDecisions.set(directory, decision);
    return decision;
  };

  for (const entry of files) {
    const filePath = typeof entry === "string" ? entry : entry?.path;
    const source =
      typeof entry === "string"
        ? DEFAULT_SOURCE
        : normalizeSourceInput(entry?.source) || DEFAULT_SOURCE;
    if (!filePath || source !== DEFAULT_SOURCE) {
      out.push(entry);
      continue;
    }

    const rolloutDate = rolloutDateFromPath(filePath);
    if (!rolloutDate || activeDates.has(rolloutDate)) {
      await loadCodexCursorDirectory(filePath);
      if (cursorStoreRestarted) break;
      out.push(entry);
      continue;
    }

    if (auditDue) {
      await loadCodexCursorDirectory(filePath);
      if (cursorStoreRestarted) break;
      out.push(entry);
      continue;
    }

    // Neither check below notices an append: the day-level skip keys off the
    // directory stat, which only changes when a file is added or removed, and
    // the cursor offset records how far we read, not how big the file is. A
    // still-open session whose name-date fell out of the active window was
    // therefore skipped without ever being looked at, and its later days only
    // surfaced at the daily audit (#592). Stat recent cold files and keep any
    // that grew past the cursor; the parse resumes from the offset.
    if (isRecentColdRollout(rolloutDate, { nowMs, growthStatDays })) {
      await loadCodexCursorDirectory(filePath);
      if (cursorStoreRestarted) break;
      const readOffset = Number(cursors.files[filePath]?.offset);
      if (Number.isFinite(readOffset) && readOffset > 0) {
        const stat = await fs.stat(filePath).catch(() => null);
        if (syncDiagnostics) {
          syncDiagnostics.cold_growth_stats = Number(syncDiagnostics.cold_growth_stats || 0) + 1;
        }
        if (stat && stat.size > readOffset) {
          out.push(entry);
          continue;
        }
      }
    }

    if (await canSkipCodexDirectory(filePath)) {
      skipped += 1;
      continue;
    }

    await loadCodexCursorDirectory(filePath);
    if (cursorStoreRestarted) break;

    const prev = cursors.files[filePath];
    const cachedSize = Number(prev?.offset);
    if (!Number.isFinite(cachedSize) || cachedSize <= 0) {
      out.push(entry);
      continue;
    }

    if (projectEnabled) {
      const projectOffset = Number(prev?.projectOffset);
      if (!Number.isFinite(projectOffset) || projectOffset < cachedSize) {
        out.push(entry);
        continue;
      }
      if (
        !(await isProjectFileContextFresh(prev?.projectFileContext, {
          freshnessCache,
          nowMs,
        }))
      ) {
        out.push(entry);
        continue;
      }
    }

    skipped += 1;
  }

  if (cursorStoreRestarted) {
    await codexCursorStore.loadCodexFilesForPaths(files, cursors);
    if (syncDiagnostics) {
      syncDiagnostics.cold_skipped = 0;
      syncDiagnostics.parse_candidates = files.reduce(
        (count, entry) => count + (isCodexEntry(entry) ? 1 : 0),
        0,
      );
    }
    return { rolloutFiles: files, skipped: 0, restarted: true };
  }

  if (syncDiagnostics) {
    syncDiagnostics.cold_skipped = skipped;
    syncDiagnostics.parse_candidates = out.reduce(
      (count, entry) => count + (isCodexEntry(entry) ? 1 : 0),
      0,
    );
  }
  return { rolloutFiles: out, skipped, restarted: false };
}

// True when the rollout's name-date (local calendar day) is within
// `growthStatDays` of now. The date in the name is the session's creation day.
function isRecentColdRollout(rolloutDate, { nowMs = Date.now(), growthStatDays } = {}) {
  const days = Number(growthStatDays);
  if (!Number.isFinite(days) || days <= 0) return false;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(rolloutDate || ""));
  if (!match) return false;
  const created = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3])).getTime();
  if (!Number.isFinite(created)) return false;
  return nowMs - created <= days * 24 * 60 * 60 * 1000;
}

function activeCodexRolloutDates(
  rolloutFiles,
  { nowMs = Date.now(), recentDays = DEFAULT_CODEX_COLD_SKIP_RECENT_DAYS } = {},
) {
  const active = new Set();
  const days = Math.max(1, Math.floor(Number(recentDays) || 1));
  const now = new Date(nowMs);
  if (Number.isFinite(now.getTime())) {
    for (let i = 0; i < days; i += 1) {
      const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i);
      active.add(formatLocalDate(d));
    }
  }

  let latest = null;
  for (const entry of Array.isArray(rolloutFiles) ? rolloutFiles : []) {
    const filePath = typeof entry === "string" ? entry : entry?.path;
    const source =
      typeof entry === "string"
        ? DEFAULT_SOURCE
        : normalizeSourceInput(entry?.source) || DEFAULT_SOURCE;
    if (source !== DEFAULT_SOURCE) continue;
    const rolloutDate = rolloutDateFromPath(filePath);
    if (rolloutDate && (!latest || rolloutDate > latest)) latest = rolloutDate;
  }
  if (latest) active.add(latest);

  return active;
}

function formatLocalDate(value) {
  const year = value.getFullYear();
  const month = String(value.getMonth() + 1).padStart(2, "0");
  const day = String(value.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

// Identity hash for cross-environment duplicate session files (native and
// \\wsl$ views of a synced ~/.claude). sha256 of the first 64KB plus the
// file size: Claude session headers carry sessionId/cwd so the prefix is
// discriminating, and folding in the size keeps a grown file distinct from
// a stale copy. Deliberately excludes inode (unstable across the 9p bridge)
// and mtime (rewritten by sync tools).
const CLAUDE_FILE_ID_PREFIX_BYTES = 64 * 1024;
async function claudeFileIdentityHash(filePath, st) {
  const length = Math.min(CLAUDE_FILE_ID_PREFIX_BYTES, st.size);
  if (length <= 0) return null;
  let fh = null;
  try {
    fh = await fs.open(filePath, "r");
    const buf = Buffer.alloc(length);
    const { bytesRead } = await fh.read(buf, 0, length, 0);
    const hash = crypto.createHash("sha256").update(buf.subarray(0, bytesRead)).digest("hex");
    return `${hash}:${st.size}`;
  } catch (_e) {
    return null;
  } finally {
    if (fh) await fh.close().catch(() => { });
  }
}

async function parseClaudeIncremental({
  projectFiles,
  cursors,
  queuePath,
  projectQueuePath,
  onProgress,
  source,
  publicRepoResolver,
}) {
  await ensureDir(path.dirname(queuePath));
  let filesProcessed = 0;
  let eventsAggregated = 0;

  const cb = typeof onProgress === "function" ? onProgress : null;
  const files = Array.isArray(projectFiles) ? projectFiles : [];
  const totalFiles = files.length;
  const hourlyState = normalizeHourlyState(cursors?.hourly);
  const projectEnabled = typeof projectQueuePath === "string" && projectQueuePath.length > 0;
  const projectState = projectEnabled ? normalizeProjectState(cursors?.projectHourly) : null;
  const projectTouchedBuckets = projectEnabled ? new Set() : null;
  const projectMetaCache = projectEnabled ? new Map() : null;
  const publicRepoCache = projectEnabled ? new Map() : null;
  // Sessions cluster into few repos, so the per-file freshness checks below
  // keep stat-ing the same handful of .git/config paths. Share one stat per
  // config per run, as the Codex path does — it matters most for WSL installs,
  // where every stat crosses the \\wsl$ bridge (#374).
  const projectFreshnessCache = projectEnabled ? new Map() : null;
  const touchedBuckets = new Set();
  // Persist seenMessageHashes across syncs to prevent cross-file duplicates
  // (e.g. subagent file created after main session was already parsed).
  const prevHashes = Array.isArray(cursors.claudeHashes) ? cursors.claudeHashes : [];
  const seenMessageHashes = new Set(prevHashes);
  for (const hash of prevHashes) {
    const bare = claudeBareMessageId(hash);
    if (bare) seenMessageHashes.add(bare);
  }
  const defaultSource = normalizeSourceInput(source) || "claude";
  // Resolve all changed-file lineage before counting: fork files may sort first.
  const forkTimes = new Map();
  const forkAliases = await collectClaudeForkAliases(files, cursors,
    (obj) => { if (typeof obj.timestamp === "string") forkTimes.set(obj.uuid, obj.timestamp); });
  {
    // Correct only copies whose old UUID identities prove they were counted.
    // Preserve all token totals and history whose source files were removed.
    const families = new Map();
    const familyTimes = new Map();
    for (const [uuid, ts] of forkTimes) familyTimes.set(claudeUserIdentity({ uuid }, forkAliases), ts);
    for (const hash of prevHashes) {
      if (typeof hash !== "string" || !hash.startsWith("u:")) continue;
      const canonical = claudeUserIdentity({ uuid: hash.slice(2) }, forkAliases);
      families.set(canonical, (families.get(canonical) || 0) + 1);
      seenMessageHashes.delete(hash);
      seenMessageHashes.add(canonical);
    }
    for (const [canonical, count] of families) {
      if (count < 2) continue;
      const ts = familyTimes.get(canonical);
      const hour = ts ? toUtcHalfHourStart(ts) : null;
      if (!hour) continue;
      const key = bucketKey(defaultSource, DEFAULT_MODEL, hour);
      const bucket = hourlyState.buckets[key];
      if (!bucket || bucket.totals.conversation_count < count - 1) continue;
      bucket.totals.conversation_count -= count - 1;
      touchedBuckets.add(key);
    }
  }

  if (!cursors.files || typeof cursors.files !== "object") {
    cursors.files = {};
  }

  // Cross-environment file dedup (#307): when the scan list mixes native and
  // \\wsl$ paths, a session file synced between the environments shows up
  // twice under different paths. Identify never-parsed files by content hash
  // and skip the duplicate wholesale — the message-hash layer alone is capped
  // at 100k entries, and eviction would let bulk history double count.
  let sawUncFile = false;
  let sawLocalFile = false;
  // P0-3：同 parseRolloutIncremental——游标缓冲到 enqueue 成功后才写回。
  const pendingCursorWrites = [];
  for (const entry of files) {
    const p = typeof entry === "string" ? entry : entry?.path;
    if (typeof p !== "string" || !p) continue;
    if (isUncPath(p)) sawUncFile = true;
    else sawLocalFile = true;
    if (sawUncFile && sawLocalFile) break;
  }
  const seenFileIds = sawUncFile && sawLocalFile ? new Map() : null;

  for (let idx = 0; idx < files.length; idx++) {
    const entry = files[idx];
    const filePath = typeof entry === "string" ? entry : entry?.path;
    if (!filePath) continue;
    const fileSource =
      typeof entry === "string"
        ? defaultSource
        : normalizeSourceInput(entry?.source) || defaultSource;
    const st = await fs.stat(filePath).catch(() => null);
    if (!st || !st.isFile()) continue;

    const key = filePath;
    const prev = cursors.files[key] || null;
    const inode = st.ino || 0;
    const sameInode = prev && prev.inode === inode;
    const prevOffset = sameInode ? prev.offset || 0 : 0;
    const truncated = sameInode && prevOffset > st.size;
    const startOffset = sameInode && !truncated ? prevOffset : 0;

    let fileId = null;
    if (seenFileIds) {
      const cachedFileId =
        sameInode && typeof prev?.fileId === "string" && prev?.fileIdSize === st.size
          ? prev.fileId
          : null;
      fileId = cachedFileId || (await claudeFileIdentityHash(filePath, st));
      if (fileId) {
        // Cache on the live cursor object so idle files don't re-hash on
        // every sync (the idle short-circuit below never rewrites cursors).
        if (prev && (prev.fileId !== fileId || prev.fileIdSize !== st.size)) {
          prev.fileId = fileId;
          prev.fileIdSize = st.size;
        }
        const primary = seenFileIds.get(fileId);
        if (primary === undefined) {
          seenFileIds.set(fileId, filePath);
        } else if (!prev && primary !== filePath) {
          // Never-parsed duplicate of a file already accounted this run (the
          // native copy sorts first). Mark it caught-up so future syncs only
          // look at genuinely new tail bytes — message hashes still guard the
          // tail if the copies diverge later.
          pendingCursorWrites.push([key, {
            inode,
            offset: st.size,
            updatedAt: new Date().toISOString(),
            fileId,
            fileIdSize: st.size,
            duplicateOf: primary,
            ...(projectEnabled
              ? {
                  claudeCwd: null,
                  projectFileContext: buildProjectFileContext(null),
                  projectRef: null,
                  projectKey: null,
                }
              : {}),
          }]);
          if (cb) {
            cb({
              index: idx + 1,
              total: totalFiles,
              filePath,
              filesProcessed,
              eventsAggregated,
              bucketsQueued: touchedBuckets.size,
            });
          }
          continue;
        }
      }
    }

    // Claude's launch cwd is fixed for a session file's lifetime, so once
    // resolved (found, or confirmed absent) from content it never needs
    // re-extracting. Cache it — and the resolved project's git-config
    // freshness fingerprint — on the cursor so idle files with project
    // tracking enabled don't re-walk the filesystem on every sync.
    //
    // "No cwd found" / "cwd not inside a git checkout" only count as settled
    // for genuinely idle files (no new bytes) — there's nothing new to
    // attribute either way. A file that's still growing gets retried: an
    // early sync can catch a session file before its cwd-bearing line lands,
    // and treating that as permanent would silently drop the rest of the
    // session's usage from the project queue.
    const idle = sameInode && !truncated && startOffset >= st.size;
    const cachedCwd = sameInode && !truncated ? prev?.claudeCwd : undefined;
    const cachedProjectFileContext =
      sameInode && !truncated ? prev?.projectFileContext || null : null;
    const cachedContextAbsent = cachedProjectFileContext?.absent === true;
    const projectContextFresh =
      projectEnabled && cachedProjectFileContext && !cachedContextAbsent
        ? await isProjectFileContextFresh(cachedProjectFileContext, {
            freshnessCache: projectFreshnessCache,
          })
        : false;
    const projectKnownAbsent = cachedCwd === null || cachedContextAbsent;
    const projectSettled =
      !projectEnabled || (idle && projectKnownAbsent) || projectContextFresh;

    if (idle && projectSettled) {
      if (cb) {
        cb({
          index: idx + 1,
          total: totalFiles,
          filePath,
          filesProcessed,
          eventsAggregated,
          bucketsQueued: touchedBuckets.size,
        });
      }
      continue;
    }

    let projectRef = sameInode && !truncated ? prev?.projectRef || null : null;
    let projectKey = sameInode && !truncated ? prev?.projectKey || null : null;
    let nextCwd = cachedCwd;
    let nextProjectFileContext = cachedProjectFileContext;

    if (projectEnabled && !projectSettled) {
      if (nextCwd === undefined || nextCwd === null) {
        nextCwd = await resolveClaudeFileCwd(filePath);
      }
      if (nextCwd) {
        const projectContext = await resolveProjectContextForPath({
          startDir: wsl.mapWslCwdToUnc(nextCwd, filePath),
          projectMetaCache,
          publicRepoCache,
          publicRepoResolver,
          projectState,
        });
        projectRef = projectContext?.projectRef || null;
        projectKey = projectContext?.projectKey || null;
        nextProjectFileContext = buildProjectFileContext(projectContext);
      } else {
        projectRef = null;
        projectKey = null;
        nextProjectFileContext = buildProjectFileContext(null);
      }
    }

    const result = await parseClaudeFile({
      filePath,
      fileStat: st,
      startOffset,
      hourlyState,
      touchedBuckets,
      source: fileSource,
      projectState,
      projectTouchedBuckets,
      projectRef,
      projectKey,
      seenMessageHashes,
      forkAliases,
    });

    pendingCursorWrites.push([key, {
      inode,
      offset: result.endOffset,
      claudeForkIndexed: true,
      updatedAt: new Date().toISOString(),
      ...(fileId ? { fileId, fileIdSize: st.size } : {}),
      ...(projectEnabled
        ? {
            claudeCwd: nextCwd === undefined ? null : nextCwd,
            projectFileContext: nextProjectFileContext,
            projectRef,
            projectKey,
          }
        : {}),
    }]);

    filesProcessed += 1;
    eventsAggregated += result.eventsAggregated;

    if (cb) {
      cb({
        index: idx + 1,
        total: totalFiles,
        filePath,
        filesProcessed,
        eventsAggregated,
        bucketsQueued: touchedBuckets.size,
      });
    }
  }

  const bucketsQueued = await enqueueTouchedBuckets({ queuePath, hourlyState, touchedBuckets });
  const projectBucketsQueued = projectEnabled
    ? await enqueueTouchedProjectBuckets({ projectQueuePath, projectState, projectTouchedBuckets })
    : 0;
  for (const [cursorKey, cursorValue] of pendingCursorWrites) cursors.files[cursorKey] = cursorValue;
  hourlyState.updatedAt = new Date().toISOString();
  cursors.hourly = hourlyState;
  if (projectState) {
    projectState.updatedAt = new Date().toISOString();
    cursors.projectHourly = projectState;
  }
  // Persist message hashes for cross-sync dedup; cap at 100k entries to bound size.
  cursors.claudeForkAliases = forkAliases;
  const allHashes = Array.from(seenMessageHashes);
  cursors.claudeHashes =
    allHashes.length > 100_000 ? allHashes.slice(allHashes.length - 100_000) : allHashes;

  return { filesProcessed, eventsAggregated, bucketsQueued, projectBucketsQueued };
}

async function parseGeminiIncremental({
  sessionFiles,
  cursors,
  queuePath,
  projectQueuePath,
  onProgress,
  source,
  publicRepoResolver,
}) {
  await ensureDir(path.dirname(queuePath));
  let filesProcessed = 0;
  let eventsAggregated = 0;

  const cb = typeof onProgress === "function" ? onProgress : null;
  const files = Array.isArray(sessionFiles) ? sessionFiles : [];
  const totalFiles = files.length;
  const hourlyState = normalizeHourlyState(cursors?.hourly);
  const projectEnabled = typeof projectQueuePath === "string" && projectQueuePath.length > 0;
  const projectState = projectEnabled ? normalizeProjectState(cursors?.projectHourly) : null;
  const projectTouchedBuckets = projectEnabled ? new Set() : null;
  const projectMetaCache = projectEnabled ? new Map() : null;
  const publicRepoCache = projectEnabled ? new Map() : null;
  const touchedBuckets = new Set();
  const defaultSource = normalizeSourceInput(source) || "gemini";

  if (!cursors.files || typeof cursors.files !== "object") {
    cursors.files = {};
  }

  // P0-3：同 parseRolloutIncremental——游标缓冲到 enqueue 成功后才写回。
  const pendingCursorWrites = [];

  for (let idx = 0; idx < files.length; idx++) {
    const entry = files[idx];
    const filePath = typeof entry === "string" ? entry : entry?.path;
    if (!filePath) continue;
    const fileSource =
      typeof entry === "string"
        ? defaultSource
        : normalizeSourceInput(entry?.source) || defaultSource;
    const st = await fs.stat(filePath).catch(() => null);
    if (!st || !st.isFile()) continue;

    const key = filePath;
    const prev = cursors.files[key] || null;
    const inode = st.ino || 0;
    const size = Number.isFinite(st.size) ? st.size : 0;
    const mtimeMs = Number.isFinite(st.mtimeMs) ? st.mtimeMs : 0;
    const sameFileMetadata =
      prev &&
      prev.inode === inode &&
      prev.size === size &&
      prev.mtimeMs === mtimeMs;
    if (!projectEnabled && sameFileMetadata) {
      if (cb) {
        cb({
          index: idx + 1,
          total: totalFiles,
          filePath,
          filesProcessed,
          eventsAggregated,
          bucketsQueued: touchedBuckets.size,
        });
      }
      continue;
    }
    let startIndex = prev && prev.inode === inode ? Number(prev.lastIndex || -1) : -1;
    let lastTotals = prev && prev.inode === inode ? prev.lastTotals || null : null;
    let lastModel = prev && prev.inode === inode ? prev.lastModel || null : null;

    const projectContext = projectEnabled
      ? await resolveProjectContextForFile({
          filePath,
          projectMetaCache,
          publicRepoCache,
          publicRepoResolver,
          projectState,
        })
      : null;
    const projectRef = projectContext?.projectRef || null;
    const projectKey = projectContext?.projectKey || null;
    const projectCursor =
      projectKey &&
      prev?.project &&
      prev.project.projectKey === projectKey &&
      prev.project.projectRef === projectRef
        ? prev.project
        : null;
    const projectUpToDate =
      projectKey &&
      sameFileMetadata &&
      projectCursor &&
      Number(projectCursor.lastIndex ?? -1) >= Number(prev?.lastIndex ?? -1);
    if (projectUpToDate) {
      if (cb) {
        cb({
          index: idx + 1,
          total: totalFiles,
          filePath,
          filesProcessed,
          eventsAggregated,
          bucketsQueued: touchedBuckets.size,
        });
      }
      continue;
    }

    const result = await parseGeminiFile({
      filePath,
      startIndex,
      lastTotals,
      lastModel,
      projectCursor,
      hourlyState,
      touchedBuckets,
      source: fileSource,
      projectState,
      projectTouchedBuckets,
      projectRef,
      projectKey,
    });

    const nextGeminiCursor = {
      inode,
      size,
      mtimeMs,
      lastIndex: result.lastIndex,
      lastTotals: result.lastTotals,
      lastModel: result.lastModel,
      updatedAt: new Date().toISOString(),
    };
    if (projectKey) {
      nextGeminiCursor.project = {
        projectKey,
        projectRef,
        lastIndex: result.projectLastIndex,
        lastTotals: result.projectLastTotals,
        lastModel: result.projectLastModel,
        updatedAt: new Date().toISOString(),
      };
    } else if (prev?.project) {
      nextGeminiCursor.project = prev.project;
    }
    pendingCursorWrites.push([key, nextGeminiCursor]);

    filesProcessed += 1;
    eventsAggregated += result.eventsAggregated;

    if (cb) {
      cb({
        index: idx + 1,
        total: totalFiles,
        filePath,
        filesProcessed,
        eventsAggregated,
        bucketsQueued: touchedBuckets.size,
      });
    }
  }

  const bucketsQueued = await enqueueTouchedBuckets({ queuePath, hourlyState, touchedBuckets });
  const projectBucketsQueued = projectEnabled
    ? await enqueueTouchedProjectBuckets({ projectQueuePath, projectState, projectTouchedBuckets })
    : 0;
  for (const [cursorKey, cursorValue] of pendingCursorWrites) cursors.files[cursorKey] = cursorValue;
  hourlyState.updatedAt = new Date().toISOString();
  cursors.hourly = hourlyState;
  if (projectState) {
    projectState.updatedAt = new Date().toISOString();
    cursors.projectHourly = projectState;
  }

  return { filesProcessed, eventsAggregated, bucketsQueued, projectBucketsQueued };
}

async function parseOpencodeIncremental({
  messageFiles,
  cursors,
  queuePath,
  projectQueuePath,
  onProgress,
  source,
  publicRepoResolver,
}) {
  await ensureDir(path.dirname(queuePath));
  let filesProcessed = 0;
  let eventsAggregated = 0;

  const cb = typeof onProgress === "function" ? onProgress : null;
  const files = Array.isArray(messageFiles) ? messageFiles : [];
  const totalFiles = files.length;
  const hourlyState = normalizeHourlyState(cursors?.hourly);
  const projectEnabled = typeof projectQueuePath === "string" && projectQueuePath.length > 0;
  const projectState = projectEnabled ? normalizeProjectState(cursors?.projectHourly) : null;
  const projectTouchedBuckets = projectEnabled ? new Set() : null;
  const projectMetaCache = projectEnabled ? new Map() : null;
  const publicRepoCache = projectEnabled ? new Map() : null;
  const opencodeState = normalizeOpencodeState(cursors?.opencode);
  const messageIndex = opencodeState.messages;
  const fingerprintIndex = buildOpencodeFingerprintIndex(messageIndex);
  const touchedBuckets = new Set();
  const defaultSource = normalizeSourceInput(source) || "opencode";

  if (!cursors.files || typeof cursors.files !== "object") {
    cursors.files = {};
  }

  // P0-3：同 parseRolloutIncremental——游标缓冲到 enqueue 成功后才写回。
  const pendingCursorWrites = [];

  for (let idx = 0; idx < files.length; idx++) {
    const entry = files[idx];
    const filePath = typeof entry === "string" ? entry : entry?.path;
    if (!filePath) continue;
    const fileSource =
      typeof entry === "string"
        ? defaultSource
        : normalizeSourceInput(entry?.source) || defaultSource;
    const st = await fs.stat(filePath).catch(() => null);
    if (!st || !st.isFile()) continue;

    const key = filePath;
    const prev = cursors.files[key] || null;
    const inode = st.ino || 0;
    const size = Number.isFinite(st.size) ? st.size : 0;
    const mtimeMs = Number.isFinite(st.mtimeMs) ? st.mtimeMs : 0;
    const unchanged =
      prev &&
      prev.inode === inode &&
      prev.size === size &&
      prev.mtimeMs === mtimeMs &&
      prev.opencodeForkRepairVersion === 1;
    if (unchanged) {
      filesProcessed += 1;
      if (cb) {
        cb({
          index: idx + 1,
          total: totalFiles,
          filePath,
          filesProcessed,
          eventsAggregated,
          bucketsQueued: touchedBuckets.size,
        });
      }
      continue;
    }

    const fallbackTotals = prev && typeof prev.lastTotals === "object" ? prev.lastTotals : null;
    const fallbackMessageKey =
      prev && typeof prev.messageKey === "string" && prev.messageKey.trim()
        ? prev.messageKey.trim()
        : null;
    const projectContext = projectEnabled
      ? await resolveProjectContextForFile({
          filePath,
          projectMetaCache,
          publicRepoCache,
          publicRepoResolver,
          projectState,
        })
      : null;
    const projectRef = projectContext?.projectRef || null;
    const projectKey = projectContext?.projectKey || null;

    const result = await parseOpencodeMessageFile({
      filePath,
      messageIndex,
      fingerprintIndex,
      fallbackTotals,
      fallbackMessageKey,
      hourlyState,
      touchedBuckets,
      source: fileSource,
      projectState,
      projectTouchedBuckets,
      projectRef,
      projectKey,
    });

    pendingCursorWrites.push([key, {
      inode,
      size,
      mtimeMs,
      lastTotals: result.lastTotals,
      messageKey: result.messageKey || null,
      opencodeForkRepairVersion: 1,
      updatedAt: new Date().toISOString(),
    }]);

    filesProcessed += 1;
    eventsAggregated += result.eventsAggregated;

    if (result.messageKey && result.shouldUpdate) {
      recordOpencodeMessage({
        messageIndex,
        fingerprintIndex,
        messageKey: result.messageKey,
        totals: result.lastTotals,
        fingerprint: result.fingerprint || null,
        dedupedForkCopy: result.dedupedForkCopy === true,
      });
    }

    if (cb) {
      cb({
        index: idx + 1,
        total: totalFiles,
        filePath,
        filesProcessed,
        eventsAggregated,
        bucketsQueued: touchedBuckets.size,
      });
    }
  }

  const bucketsQueued = await enqueueTouchedBuckets({ queuePath, hourlyState, touchedBuckets });
  const projectBucketsQueued = projectEnabled
    ? await enqueueTouchedProjectBuckets({ projectQueuePath, projectState, projectTouchedBuckets })
    : 0;
  for (const [cursorKey, cursorValue] of pendingCursorWrites) cursors.files[cursorKey] = cursorValue;
  hourlyState.updatedAt = new Date().toISOString();
  cursors.hourly = hourlyState;
  opencodeState.updatedAt = new Date().toISOString();
  cursors.opencode = opencodeState;
  if (projectState) {
    projectState.updatedAt = new Date().toISOString();
    cursors.projectHourly = projectState;
  }

  return { filesProcessed, eventsAggregated, bucketsQueued, projectBucketsQueued };
}

// Passive discovery of OpenClaw session transcripts (issue #264). OpenClaw was
// previously counted ONLY when its session plugin fired an `agent_end` hook and
// pointed sync at one specific <sessionId>.jsonl. That hook silently fails for a
// whole class of real usage — messages arriving through a channel (e.g. the
// WeChat ClawBot) whose sessionKey the plugin can't map back to a sessions.json
// entry, gateways where the plugin never loaded, or newer installs that keep
// runtime rows in SQLite and only leave archived transcripts on disk. In all of
// those cases usage exists but shows as 0. Scanning the on-disk transcripts on
// every full sync (like every other passive provider) closes that gap; the
// event-identity dedup in parseOpenclawSessionFile makes a plugin trigger and a
// passive scan of the same file idempotent, so the two paths never double-count.
// Mirrors OpenClaw's own precedence (OPENCLAW_HOME > state dir override), but
// deliberately keeps os.homedir() — NOT env.HOME — as the base. OpenClaw itself
// prefers env.HOME, yet every OpenClaw cursor we have ever written was keyed off
// an os.homedir()-derived path; switching the base would make Git Bash / MSYS
// (HOME=/c/Users/x vs C:\Users\x) miss its own cursor and re-count the whole
// transcript history.
function resolveOpenclawHome(env = process.env) {
  const override =
    (typeof env.TOKENTRACKER_OPENCLAW_HOME === "string" && env.TOKENTRACKER_OPENCLAW_HOME.trim()) ||
    (typeof env.OPENCLAW_HOME === "string" && env.OPENCLAW_HOME.trim()) ||
    (typeof env.OPENCLAW_STATE_DIR === "string" && env.OPENCLAW_STATE_DIR.trim()) ||
    "";
  return override || path.join(os.homedir(), ".openclaw");
}

// On Windows the recommended OpenClaw install provisions an app-owned WSL
// distro and runs the gateway inside it, so %USERPROFILE%\.openclaw is empty
// while the real state dir sits on the distro's ext4 home (issue #264).
function resolveOpenclawHomes(env = process.env, deps = {}) {
  const roots = [resolveOpenclawHome(env)];
  const platform = deps.platform || process.platform;
  const overridden =
    env.TOKENTRACKER_OPENCLAW_HOME || env.OPENCLAW_HOME || env.OPENCLAW_STATE_DIR;
  if (platform === "win32" && !overridden) {
    const discoverWslHome = deps.discoverWslHome || wsl.discoverWslHome;
    const wslRoot = wsl.shouldProbeWsl(env) ? discoverWslHome(".openclaw", { ...deps, env }) : null;
    if (wslRoot) roots.push(wslRoot);
  }
  return roots;
}

// Transcript artifacts are not always a bare `<sessionId>.jsonl`: resets and
// deletes leave `<sessionId>.jsonl.reset.<iso>` / `.deleted.<ts>` siblings, and
// the SQLite migration moves still-hot transcripts into
// `session-sqlite-import-archive/`. Match the same `*.jsonl*` shape other
// OpenClaw readers use so those are not silently dropped.
const OPENCLAW_TRANSCRIPT_SUBDIRS = ["sessions", "session-sqlite-import-archive"];

function isOpenclawTranscriptName(name) {
  return typeof name === "string" && name.includes(".jsonl") && !name.endsWith(".json");
}

async function resolveOpenclawSessionFiles(env = process.env, deps = {}) {
  const out = [];
  const seen = new Set();
  for (const openclawHome of resolveOpenclawHomes(env, deps)) {
    const agentsDir = path.join(openclawHome, "agents");
    const agents = await safeReadDir(agentsDir);
    for (const agent of agents) {
      if (!agent.isDirectory()) continue;
      for (const subdir of OPENCLAW_TRANSCRIPT_SUBDIRS) {
        const dir = path.join(agentsDir, agent.name, subdir);
        const entries = await safeReadDir(dir);
        for (const entry of entries) {
          if (!entry.isFile() || !isOpenclawTranscriptName(entry.name)) continue;
          const full = path.join(dir, entry.name);
          const key = openclawCursorKey(full);
          if (seen.has(key)) continue;
          seen.add(key);
          out.push(full);
        }
      }
      for (const dbPath of [
        path.join(agentsDir, agent.name, "agent", "openclaw-agent.sqlite"),
        path.join(agentsDir, agent.name, "openclaw-agent.sqlite"),
      ]) {
        if ((await fs.stat(dbPath).catch(() => null))?.isFile()) {
          out.push(dbPath);
          break; // alternate layouts of one agent database, not two sources
        }
      }
    }
  }
  // Import archives must seed dedup before the corresponding SQLite history.
  out.sort((a, b) => Number(a.endsWith(".sqlite")) - Number(b.endsWith(".sqlite")) || a.localeCompare(b));
  return out;
}

// ── OpenClaw SQLite transcript archives (upstream tokscale 4.23 / TM #1508) ──
// Deleted and reset sessions remain in the agent store's
// `session_transcript_archives` table as identity or zstd JSONL blobs,
// including before their transcript file is published. Payloads are
// JSONL-ish: one JSON value per record, but pretty-printed records may span
// physical lines, so values are split by a scanner instead of by newline.
// Blob and decoded sizes are capped at the same 32 MB bound the Zed reader
// uses (both mirror tokscale's safety net).
const MAX_OPENCLAW_ARCHIVE_BLOB_BYTES = 32 * 1024 * 1024;

// Split a decoded archive payload into JSON values. Strings and escapes are
// tracked, so braces inside message content never split a record; a trailing
// truncated value is ignored rather than half-parsed.
function splitOpenclawArchiveJsonValues(text) {
  const values = [];
  let start = -1;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') {
        inString = false;
        if (depth === 0 && start >= 0) {
          values.push(text.slice(start, i + 1));
          start = -1;
        }
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      if (depth === 0) start = i;
      continue;
    }
    if (ch === "{" || ch === "[") {
      if (depth === 0) start = i;
      depth += 1;
      continue;
    }
    if (ch === "}" || ch === "]") {
      if (depth > 0) {
        depth -= 1;
        if (depth === 0 && start >= 0) {
          values.push(text.slice(start, i + 1));
          start = -1;
        }
      }
    }
  }
  return values;
}

// One agent DB's archive rows, hex-transported so both the sqlite3 CLI JSON
// path and the node:sqlite fallback carry the blob intact. The probe and the
// row query both read softly: a missing table, a legacy schema without the
// expected columns, or a transient lock all read as "no archives this round".
// Identity dedup in parseOpenclawSessionFile keeps the next sync from
// double-counting, and the live transcript_events query already gates locks
// with throwOnReadFailure.
async function readOpenclawTranscriptArchives(dbPath) {
  const probe = await readSqliteJsonRowsAsync(dbPath, `
    SELECT 1 AS present FROM sqlite_master
    WHERE type = 'table' AND name = 'session_transcript_archives'
  `, { readOnly: true, label: "OpenClaw archive probe" });
  if (!Array.isArray(probe) || probe.length === 0) return [];
  return await readSqliteJsonRowsAsync(dbPath, `
    SELECT session_id, generation, encoding, archive_sha256, created_at,
           hex(archive_blob) AS archive_hex
    FROM session_transcript_archives
    WHERE length(archive_blob) <= ${MAX_OPENCLAW_ARCHIVE_BLOB_BYTES}
    ORDER BY session_id, generation
  `, { readOnly: true, label: "OpenClaw transcript archive", maxBuffer: 160 * 1024 * 1024 });
}

// SQLite imports retain transcript identities. Carry forward the counts this
// session's legacy JSONL transcripts already queued (published sessions/ and
// session-sqlite-import-archive files), including reset archives, so the same
// event is never counted twice across the store, its published file and its
// archive generations.
function openclawLegacyTranscriptPrior(stagedFiles, agentPrefix, sessionId, prior) {
  for (const [legacyPath, cursor] of Object.entries(stagedFiles)) {
    const basename = path.basename(legacyPath);
    if (cursor.provider !== "openclaw" || !openclawCursorKey(legacyPath).startsWith(agentPrefix)) continue;
    if (!basename.startsWith(`${sessionId}.jsonl`) &&
        !(basename.startsWith(`${sessionId}-topic-`) && basename.includes(".jsonl"))) continue;
    for (const [identity, count] of Object.entries(cursor.usageEvents || {})) {
      prior[identity] = Math.max(prior[identity] || 0, count);
    }
  }
  return prior;
}

async function parseOpenclawIncremental({
  sessionFiles,
  cursors,
  queuePath,
  projectQueuePath,
  onProgress,
  source,
}) {
  await ensureDir(path.dirname(queuePath));
  let filesProcessed = 0;
  let eventsAggregated = 0;

  const cb = typeof onProgress === "function" ? onProgress : null;
  const files = Array.isArray(sessionFiles) ? sessionFiles : [];
  const totalFiles = files.length;
  const hourlyState = normalizeHourlyState(
    cursors?.hourly ? structuredClone(cursors.hourly) : null,
  );
  const projectEnabled = typeof projectQueuePath === "string" && projectQueuePath.length > 0;
  const projectState = projectEnabled
    ? normalizeProjectState(
        cursors?.projectHourly ? structuredClone(cursors.projectHourly) : null,
      )
    : null;
  const projectTouchedBuckets = projectEnabled ? new Set() : null;
  const touchedBuckets = new Set();
  const defaultSource = normalizeSourceInput(source) || "openclaw";

  const stagedFiles =
    cursors.files && typeof cursors.files === "object"
      ? { ...cursors.files }
      : {};
  const cursorKeys = new Map();
  for (const existingKey of Object.keys(stagedFiles)) {
    cursorKeys.set(openclawCursorKey(existingKey), existingKey);
  }

  for (let idx = 0; idx < files.length; idx++) {
    const entry = files[idx];
    const filePath = typeof entry === "string" ? entry : entry?.path;
    if (!filePath) continue;
    const fileSource =
      typeof entry === "string"
        ? defaultSource
        : normalizeSourceInput(entry?.source) || defaultSource;
    const key = openclawCursorKey(filePath);
    const previousKey = cursorKeys.get(key);
    const prev = previousKey ? stagedFiles[previousKey] : null;
    const prevUsageEvents =
      prev?.usageEvents && typeof prev.usageEvents === "object" ? prev.usageEvents : {};
    const hasUsageEventCursor =
      prev &&
      Object.prototype.hasOwnProperty.call(prev, "usageEvents") &&
      prev.usageEvents &&
      typeof prev.usageEvents === "object";
    const legacyCursor = prev && !hasUsageEventCursor;
    const previousOffset = Number(prev?.offset || 0);
    let accepted = null;
    let openedRegularFile = false;
    if (filePath.endsWith(".sqlite")) {
      const sessionFilter = typeof entry?.sessionId === "string"
        ? ` AND e.session_id = '${entry.sessionId.replace(/'/g, "''")}'` : "";
      const rows = await readSqliteJsonRowsAsync(filePath, `
        SELECT e.session_id, json_object(
          'type', json_extract(e.event_json, '$.type'),
          'id', json_extract(e.event_json, '$.id'),
          'timestamp', json_extract(e.event_json, '$.timestamp'),
          'message', json_object(
            'role', json_extract(e.event_json, '$.message.role'),
            'model', json_extract(e.event_json, '$.message.model'),
            'provider', json_extract(e.event_json, '$.message.provider'),
            'api', json_extract(e.event_json, '$.message.api'),
            'timestamp', json_extract(e.event_json, '$.message.timestamp'),
            'responseId', json_extract(e.event_json, '$.message.responseId'),
            'usage', json_extract(e.event_json, '$.message.usage')
          )) AS event
        FROM transcript_events e JOIN session_windows w ON w.session_id = e.session_id
        WHERE json_valid(e.event_json) AND COALESCE(w.reason, '') != 'compaction'
          AND json_extract(e.event_json, '$.message.role') = 'assistant'
          AND json_extract(e.event_json, '$.message.usage') IS NOT NULL
          ${sessionFilter}
        ORDER BY e.session_id, e.seq
      `, { readOnly: true, throwOnReadFailure: true, label: "OpenClaw" });
      const sessions = new Map();
      for (const row of rows) {
        if (!sessions.has(row.session_id)) sessions.set(row.session_id, []);
        sessions.get(row.session_id).push(row.event);
      }
      const dbDir = path.dirname(filePath);
      const agentDir = path.basename(dbDir) === "agent" && path.basename(path.dirname(path.dirname(dbDir))) === "agents"
        ? path.dirname(dbDir) : dbDir;
      const agentPrefix = openclawCursorKey(`${agentDir}${path.sep}`);
      for (const [sessionId, lines] of sessions) {
        const sessionCursorKey = `${key}#${sessionId}`;
        const prior = openclawLegacyTranscriptPrior(stagedFiles, agentPrefix, sessionId,
          { ...(stagedFiles[sessionCursorKey]?.usageEvents || {}) });
        const result = await parseOpenclawSessionFile({
          lines, previousUsageEvents: prior, appendOnly: false,
          hourlyState, touchedBuckets, source: fileSource,
        });
        stagedFiles[sessionCursorKey] = {
          provider: "openclaw", usageEvents: result.usageEvents,
          hasRealUsage: Object.keys(result.usageEvents).length > 0,
          updatedAt: new Date().toISOString(),
        };
        eventsAggregated += result.eventsAggregated;
      }

      // Deleted/reset sessions persist in session_transcript_archives
      // (TM #1508, upstream tokscale 4.23): identity or zstd JSONL blobs that
      // may predate their published transcript file. Parse them per session
      // through the same identity-dedup chain as the live store — each
      // generation seeds from the live-merged counts plus the agent's legacy
      // JSONL transcripts, so an event kept in both the store, its published
      // file and an archive generation still counts exactly once.
      const archiveRows = await readOpenclawTranscriptArchives(filePath);
      if (archiveRows.length) {
        const archivesBySession = new Map();
        let archivesWarned = false;
        const warnArchive = (detail) => {
          if (archivesWarned) return;
          archivesWarned = true;
          console.warn(`[openclaw] ${detail} (${filePath}); skipping the row — identity dedup keeps later syncs safe`);
        };
        for (const row of archiveRows) {
          if (!row || typeof row.archive_hex !== "string" || typeof row.session_id !== "string") continue;
          const blob = Buffer.from(row.archive_hex, "hex");
          const digest = String(row.archive_sha256 || "").trim().toLowerCase();
          if (!digest || crypto.createHash("sha256").update(blob).digest("hex") !== digest) {
            warnArchive("transcript archive size/digest mismatch");
            continue;
          }
          const encoding = String(row.encoding || "").trim().toLowerCase();
          let text;
          try {
            // decodeZedThreadBlob caps identity blobs and decoded zstd at the
            // same 32 MB bound; "identity" maps onto its "json" branch.
            text = await decodeZedThreadBlob({
              dataType: encoding === "identity" ? "json" : encoding,
              data: blob,
            });
          } catch (_err) {
            warnArchive(`unreadable transcript archive (encoding ${row.encoding || "unknown"})`);
            continue;
          }
          const lines = splitOpenclawArchiveJsonValues(text);
          // Upstream falls back to the archive row's created_at for entries
          // that never carried their own timestamp; inject it the same way so
          // reset history does not vanish (scale-aware: secs vs ms).
          const createdMs = Number(row.created_at);
          const fallbackTimestamp = Number.isFinite(createdMs) && createdMs > 0
            ? new Date(createdMs > 1e12 ? createdMs : createdMs * 1000).toISOString()
            : null;
          const prepared = [];
          for (const line of lines) {
            if (!line.includes('"usage"') || !line.includes("totalTokens")) { prepared.push(line); continue; }
            if (line.includes('"timestamp"') || !fallbackTimestamp) { prepared.push(line); continue; }
            try {
              const obj = JSON.parse(line);
              if (obj && !obj.timestamp) {
                obj.timestamp = fallbackTimestamp;
                prepared.push(JSON.stringify(obj));
                continue;
              }
            } catch (_e) { /* the parser skips what it cannot read */ }
            prepared.push(line);
          }
          if (!prepared.length) continue;
          if (!archivesBySession.has(row.session_id)) archivesBySession.set(row.session_id, []);
          archivesBySession.get(row.session_id).push(prepared);
        }
        for (const [sessionId, generations] of archivesBySession) {
          const sessionCursorKey = `${key}#${sessionId}`;
          let prior = openclawLegacyTranscriptPrior(stagedFiles, agentPrefix, sessionId,
            { ...(stagedFiles[sessionCursorKey]?.usageEvents || {}) });
          let merged = null;
          let newEvents = 0;
          for (const lines of generations) {
            const result = await parseOpenclawSessionFile({
              lines, previousUsageEvents: prior, appendOnly: false,
              hourlyState, touchedBuckets, source: fileSource,
            });
            prior = result.usageEvents;
            merged = result.usageEvents;
            newEvents += result.eventsAggregated;
          }
          if (merged) {
            stagedFiles[sessionCursorKey] = {
              provider: "openclaw", usageEvents: merged,
              hasRealUsage: Object.keys(merged).length > 0,
              updatedAt: new Date().toISOString(),
            };
          }
          eventsAggregated += newEvents;
        }
      }
      filesProcessed += 1;
      continue;
    }
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const fileHandle = await fs.open(filePath, "r").catch(() => null);
      if (!fileHandle) break;
      try {
        const openedStat = await fileHandle.stat();
        if (!openedStat.isFile()) break;
        openedRegularFile = true;
        const fileEndOffset = openedStat.size;
        let prefixFingerprint = null;
        let prefixFingerprintState = null;
        const offsetBoundaryMatches =
          hasUsageEventCursor &&
          previousOffset <= fileEndOffset &&
          await openclawOffsetEndsAtLineBoundary(fileHandle, previousOffset);
        const parsedLegacyUpdatedAt = Date.parse(String(prev?.updatedAt || ""));
        const legacyAggregateAfterMs =
          legacyCursor
            ? Number.isFinite(parsedLegacyUpdatedAt)
              ? parsedLegacyUpdatedAt
              : Number.POSITIVE_INFINITY
            : null;
        if (
          hasUsageEventCursor &&
          offsetBoundaryMatches &&
          prev?.usageFingerprint
        ) {
          const prefix = await parseOpenclawSessionFile({
            filePath,
            fileHandle,
            startOffset: 0,
            endOffsetLimit: previousOffset,
            previousUsageEvents: {},
            appendOnly: false,
            collectOnly: true,
          });
          prefixFingerprint = prefix.usageFingerprint;
          prefixFingerprintState = prefix.usageFingerprintState;
        }
        const appendOnly =
          hasUsageEventCursor &&
          previousOffset <= fileEndOffset &&
          offsetBoundaryMatches &&
          sameOpenclawUsageFingerprint(
            prefixFingerprint,
            prev.usageFingerprint,
          );
        const startOffset = appendOnly ? previousOffset : 0;
        const attemptHourly = { version: 3, buckets: {}, groupQueued: {} };
        const attemptTouched = new Set();
        const result = await parseOpenclawSessionFile({
          filePath,
          fileHandle,
          startOffset,
          endOffsetLimit: fileEndOffset,
          previousUsageEvents: prevUsageEvents,
          appendOnly,
          aggregateAfterMs: legacyAggregateAfterMs,
          usageFingerprintState: appendOnly ? prefixFingerprintState : null,
          hourlyState: attemptHourly,
          touchedBuckets: attemptTouched,
          source: fileSource,
          projectState: null,
          projectTouchedBuckets: null,
        });
        const closedStat = await fileHandle.stat();
        const pathStat = await fs.stat(filePath).catch(() => null);
        if (
          !sameOpenclawFileGeneration(openedStat, closedStat) ||
          !sameOpenclawFileGeneration(closedStat, pathStat)
        ) {
          continue;
        }
        accepted = {
          inode: closedStat.ino || 0,
          result,
          hourly: attemptHourly,
          touched: attemptTouched,
          usageEvents: result.usageEvents,
          usageFingerprint: result.usageFingerprint,
        };
        break;
      } finally {
        await fileHandle.close().catch(() => {});
      }
    }
    if (!accepted) {
      if (!openedRegularFile) continue;
      throw new Error(`OpenClaw session changed repeatedly while parsing: ${filePath}`);
    }

    mergeOpenclawAttemptBuckets(
      hourlyState,
      touchedBuckets,
      accepted.hourly,
      accepted.touched,
    );
    if (previousKey && previousKey !== key) delete stagedFiles[previousKey];
    stagedFiles[key] = {
      provider: "openclaw",
      inode: accepted.inode,
      offset: accepted.result.endOffset,
      usageFingerprint: accepted.usageFingerprint,
      updatedAt: new Date().toISOString(),
      usageEvents: accepted.usageEvents,
      // Sticky: once a transcript has yielded real per-event usage, the
      // sessions.json totals fallback must defer to it to avoid double
      // counting the same tokens twice (see applyOpenclawTotalsFallback).
      //
      // The usageEvents check is what makes this work for EXISTING installs:
      // cursors written before this flag existed carry no `hasRealUsage`, and a
      // steady-state sync of an unchanged transcript aggregates 0 new events —
      // so keying off eventsAggregated alone would leave the flag false forever
      // and let the fallback keep double counting for exactly the users who
      // already have OpenClaw history.
      hasRealUsage:
        Boolean(prev?.hasRealUsage) ||
        accepted.result.eventsAggregated > 0 ||
        Object.keys(accepted.usageEvents || {}).length > 0,
    };
    cursorKeys.set(key, key);

    filesProcessed += 1;
    eventsAggregated += accepted.result.eventsAggregated;

    if (cb) {
      cb({
        index: idx + 1,
        total: totalFiles,
        filePath,
        filesProcessed,
        eventsAggregated,
        bucketsQueued: touchedBuckets.size,
      });
    }
  }

  const bucketsQueued = await enqueueTouchedBuckets({ queuePath, hourlyState, touchedBuckets });
  const projectBucketsQueued = projectEnabled
    ? await enqueueTouchedProjectBuckets({ projectQueuePath, projectState, projectTouchedBuckets })
    : 0;
  cursors.files = stagedFiles;
  hourlyState.updatedAt = new Date().toISOString();
  cursors.hourly = hourlyState;
  if (projectState) {
    projectState.updatedAt = new Date().toISOString();
    cursors.projectHourly = projectState;
  }

  return { filesProcessed, eventsAggregated, bucketsQueued, projectBucketsQueued };
}

function openclawCursorKey(filePath) {
  if (typeof filePath !== "string") return "";
  const normalized = filePath.replace(/\\/g, "/");
  const isWindowsPath =
    /^[a-zA-Z]:\//.test(normalized) || normalized.startsWith("//");
  return isWindowsPath ? normalized.toLowerCase() : filePath;
}

function sameOpenclawFileGeneration(left, right) {
  if (!left || !right || !left.isFile?.() || !right.isFile?.()) return false;
  const leftInode = Number(left.ino || 0);
  const rightInode = Number(right.ino || 0);
  if (leftInode > 0 && rightInode > 0) {
    if (leftInode !== rightInode || Number(left.dev || 0) !== Number(right.dev || 0)) {
      return false;
    }
  }
  return (
    Number(left.size || 0) === Number(right.size || 0) &&
    Number(left.mtimeMs || 0) === Number(right.mtimeMs || 0) &&
    Number(left.ctimeMs || 0) === Number(right.ctimeMs || 0)
  );
}

async function openclawOffsetEndsAtLineBoundary(fileHandle, offset) {
  const byteOffset = Math.max(0, Number(offset) || 0);
  if (byteOffset === 0) return true;
  const buffer = Buffer.allocUnsafe(1);
  const { bytesRead } = await fileHandle.read(buffer, 0, 1, byteOffset - 1);
  return bytesRead === 1 && (buffer[0] === 0x0a || buffer[0] === 0x0d);
}

function sameOpenclawUsageFingerprint(left, right) {
  return (
    left?.version === 1 &&
    right?.version === 1 &&
    left.eventCount === right.eventCount &&
    left.digest === right.digest
  );
}

function mergeOpenclawAttemptBuckets(
  hourlyState,
  touchedBuckets,
  attemptHourly,
  attemptTouched,
) {
  for (const key of attemptTouched) {
    const parsed = parseBucketKey(key);
    const attemptBucket = attemptHourly.buckets[key];
    if (!parsed || !attemptBucket) continue;
    const bucket = getHourlyBucket(
      hourlyState,
      parsed.source,
      parsed.model,
      parsed.hourStart,
    );
    addTotals(bucket.totals, attemptBucket.totals);
    touchedBuckets.add(key);
  }
}

async function parseOpenclawSessionFile({
  lines,
  filePath,
  fileHandle,
  startOffset,
  endOffsetLimit,
  previousUsageEvents,
  appendOnly,
  aggregateAfterMs,
  usageFingerprintState,
  collectOnly = false,
  hourlyState,
  touchedBuckets,
  source,
  projectState,
  projectTouchedBuckets,
}) {
  const st = lines ? { size: lines.length } : fileHandle ? await fileHandle.stat() : await fs.stat(filePath);
  startOffset = startOffset || 0;
  const endOffset =
    Number.isFinite(endOffsetLimit) && endOffsetLimit >= 0
      ? Math.min(st.size, endOffsetLimit)
      : st.size;
  const priorCounts =
    previousUsageEvents && typeof previousUsageEvents === "object"
      ? previousUsageEvents
      : {};
  let fingerprintEventCount =
    Number.isInteger(usageFingerprintState?.eventCount) &&
    usageFingerprintState.eventCount >= 0
      ? usageFingerprintState.eventCount
      : 0;
  const fingerprintHash =
    typeof usageFingerprintState?.hash?.copy === "function"
      ? usageFingerprintState.hash.copy()
      : crypto.createHash("sha256");
  if (startOffset >= endOffset) {
    return {
      endOffset,
      eventsAggregated: 0,
      usageEvents: { ...priorCounts },
      usageFingerprint: {
        version: 1,
        eventCount: fingerprintEventCount,
        digest: fingerprintHash.copy().digest("hex"),
      },
      usageFingerprintState: {
        eventCount: fingerprintEventCount,
        hash: fingerprintHash,
      },
    };
  }

  const stream = lines ? null : fssync.createReadStream(filePath, {
    fd: fileHandle?.fd,
    autoClose: !fileHandle,
    encoding: "utf8",
    start: startOffset,
    end: endOffset - 1,
  });
  const rl = lines || readline.createInterface({ input: stream, crlfDelay: Infinity });

  let eventsAggregated = 0;
  const scanCounts = appendOnly ? { ...priorCounts } : {};
  const usageEvents = { ...priorCounts };
  for await (const line of rl) {
    if (!line) continue;
    // Fast-path filter: OpenClaw assistant messages include message.usage.totalTokens.
    if (!line.includes('"usage"') || !line.includes("totalTokens")) continue;

    let obj;
    try {
      obj = JSON.parse(line);
    } catch (_e) {
      continue;
    }

    if (obj?.type !== "message") continue;
    const msg = obj?.message;
    if (!msg || typeof msg !== "object") continue;

    const usage = normalizeOpenclawUsage(msg.usage);
    if (!usage) continue;

    const tokenTimestamp = typeof obj?.timestamp === "string" ? obj.timestamp : null;
    if (!tokenTimestamp) continue;

    const model = normalizeModelInput(msg.model) || DEFAULT_MODEL;
    const eventIdentity = openclawUsageEventIdentity(obj, msg, usage, model);
    fingerprintHash.update(
      `${JSON.stringify(
        openclawUsageFingerprintMetadata(
          obj,
          msg,
          usage,
          model,
          eventIdentity.key,
        ),
      )}\n`,
    );
    fingerprintEventCount += 1;

    // OpenClaw wraps Codex, so it follows the same OpenAI convention where
    // `input` INCLUDES cached reads. Normalize by subtracting cached from
    // input so `input_tokens` is pure non-cached (matches CLAUDE.md spec
    // and prevents downstream double-counting at the cache_read rate on top
    // of the full input rate — ~6–7x cost inflation on cache-heavy sessions).
    const openclawRawInput = Number(usage.input || 0);
    const openclawCached = Number(usage.cacheRead || 0);
    const openclawCacheWrite = Number(usage.cacheWrite || 0);
    const openclawOutput = Number(usage.output || 0);
    const openclawInput = Math.max(0, openclawRawInput - openclawCached);
    const delta = {
      input_tokens: openclawInput,
      cached_input_tokens: openclawCached,
      cache_creation_input_tokens: openclawCacheWrite,
      output_tokens: openclawOutput,
      reasoning_output_tokens: 0,
      total_tokens: openclawInput + openclawCached + openclawCacheWrite + openclawOutput,
      conversation_count: 1,
    };

    if (isAllZeroUsage(delta)) continue;

    const bucketStart = toUtcHalfHourStart(tokenTimestamp);
    if (!bucketStart) continue;

    const priorCount = Number(priorCounts[eventIdentity.key] || 0);
    const nextCount = Number(scanCounts[eventIdentity.key] || 0) + 1;
    scanCounts[eventIdentity.key] = nextCount;
    usageEvents[eventIdentity.key] = eventIdentity.unique
      ? 1
      : Math.max(Number(usageEvents[eventIdentity.key] || 0), nextCount);
    if (
      eventIdentity.unique
        ? priorCount > 0 || nextCount > 1
        : nextCount <= priorCount
    ) {
      continue;
    }

    if (
      aggregateAfterMs != null &&
      Date.parse(tokenTimestamp) <= aggregateAfterMs
    ) {
      continue;
    }

    if (!collectOnly) {
      const bucket = getHourlyBucket(hourlyState, source, model, bucketStart);
      addTotals(bucket.totals, delta);
      touchedBuckets.add(bucketKey(source, model, bucketStart));
    }

    // Project-level OpenClaw attribution is not supported yet (no stable cwd info).
    // If OpenClaw later records cwd per event, we can mirror rollout's project logic.
    if (!collectOnly) eventsAggregated += 1;
  }

  if (!lines) rl.close();
  if (!fileHandle) stream?.close?.();
  return {
    endOffset,
    eventsAggregated,
    usageEvents,
    usageFingerprint: {
      version: 1,
      eventCount: fingerprintEventCount,
      digest: fingerprintHash.copy().digest("hex"),
    },
    usageFingerprintState: {
      eventCount: fingerprintEventCount,
      hash: fingerprintHash,
    },
  };
}

function normalizeOpenclawUsage(usage) {
  if (!usage || typeof usage !== "object") return null;
  const normalized = {};
  for (const field of [
    "input",
    "cacheRead",
    "cacheWrite",
    "output",
    "totalTokens",
  ]) {
    const rawValue = usage[field];
    if (rawValue === undefined) {
      normalized[field] = 0;
      continue;
    }
    if (
      typeof rawValue !== "number" ||
      !Number.isSafeInteger(rawValue) ||
      rawValue < 0
    ) {
      return null;
    }
    normalized[field] = rawValue;
  }
  return normalized;
}

function openclawUsageFingerprintMetadata(
  obj,
  msg,
  usage,
  model,
  identityKey,
) {
  return {
    identityKey,
    timestamp: typeof obj?.timestamp === "string" ? obj.timestamp : null,
    messageTimestamp:
      typeof msg?.timestamp === "number" || typeof msg?.timestamp === "string"
        ? msg.timestamp
        : null,
    responseId: typeof msg?.responseId === "string" ? msg.responseId : null,
    model,
    provider: typeof msg?.provider === "string" ? msg.provider : null,
    api: typeof msg?.api === "string" ? msg.api : null,
    input: Number(usage?.input || 0),
    cacheRead: Number(usage?.cacheRead || 0),
    cacheWrite: Number(usage?.cacheWrite || 0),
    output: Number(usage?.output || 0),
    totalTokens: Number(usage?.totalTokens || 0),
  };
}

function openclawUsageEventIdentity(obj, msg, usage, model) {
  const stableId =
    typeof obj?.id === "string" && obj.id.trim() ? obj.id.trim() : null;
  if (stableId) {
    return {
      key: `id:${crypto.createHash("sha256").update(stableId).digest("hex")}`,
      unique: true,
    };
  }

  const metadata = {
    timestamp: typeof obj?.timestamp === "string" ? obj.timestamp : null,
    messageTimestamp: typeof msg?.timestamp === "number" || typeof msg?.timestamp === "string"
      ? msg.timestamp
      : null,
    responseId: typeof msg?.responseId === "string" ? msg.responseId : null,
    model,
    provider: typeof msg?.provider === "string" ? msg.provider : null,
    api: typeof msg?.api === "string" ? msg.api : null,
    input: Number(usage?.input || 0),
    cacheRead: Number(usage?.cacheRead || 0),
    cacheWrite: Number(usage?.cacheWrite || 0),
    output: Number(usage?.output || 0),
    totalTokens: Number(usage?.totalTokens || 0),
  };
  return {
    key: `meta:${crypto.createHash("sha256").update(JSON.stringify(metadata)).digest("hex")}`,
    unique: false,
  };
}

/**
 * Extract the session UUID from a Codex rollout file path
 * (`rollout-<datetime>-<uuid>.jsonl`). Used as the stable per-session scope for
 * event dedup: it survives both an inode-changing rewrite (Codex-Manager
 * atomically rewrites session files to patch the provider on account switch,
 * issue #187) and a sessions/ -> archived_sessions/ move. Returns null when the
 * name has no UUID, in which case the caller falls back to the full path.
 */
function codexSessionIdFromPath(filePath) {
  if (typeof filePath !== "string") return null;
  const m = filePath.match(
    /([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})\.jsonl(?:\.zstd?)?$/,
  );
  return m ? m[1] : null;
}

async function parseRolloutFile({
  filePath,
  fileStat,
  startOffset,
  lastTotal,
  tokenUsageBaselines,
  lastModel,
  lastServiceTier,
  modelAttributionState: previousModelAttributionState,
  usageRecordState: previousUsageRecordState = null,
  compactionResponseIds = null,
  hourlyState,
  touchedBuckets,
  source,
  projectState,
  projectTouchedBuckets,
  projectRef,
  projectKey,
  projectMetaCache,
  publicRepoCache,
  publicRepoResolver,
  projectContext,
  seenCodexEvents,
  sessionId,
  invalidRecordPolicy,
}) {
  const st = fileStat || (await fs.stat(filePath));
  const endOffset = st.size;
  const projectFileContexts = [];
  addProjectFileContext(projectFileContexts, projectContext);
  // Compressed archives are immutable snapshots, not append-only logs: a byte
  // range of the compressed file is not a prefix of the decompressed text, so
  // resume-in-the-middle is impossible. Parse the whole snapshot whenever its
  // (inode, size) identity is new; unchanged snapshots are skipped by the
  // caller before reaching this function.
  if (isCompressedRolloutPath(filePath)) {
    // Mirror the uncompressed exhausted-cursor guard. When a custom
    // publicRepoResolver disables the outer skip, an unchanged archive must
    // not be re-parsed with retained baselines (that inflates totals).
    if (startOffset >= endOffset) {
      return {
        endOffset,
        lastTotal,
        tokenUsageBaselines,
        lastModel,
        lastServiceTier: typeof lastServiceTier === "string" ? lastServiceTier : null,
        modelAttributionState: previousModelAttributionState,
        usageRecordState: previousUsageRecordState,
        eventsAggregated: 0,
        projectFileContexts,
      };
    }
    const snapshot = await readCodexRolloutSnapshot(filePath);
    if (!snapshot) {
      // Soft sync skips a bad archive and keeps the prior cursor so later
      // files still count. Strict rebuilds (invalidRecordPolicy=throw), used
      // by repairCodexRescanInflation, must fail closed: a silent skip here
      // would let another readable session satisfy the non-empty-bucket
      // safeguard and permanently delete this archive's prior usage.
      if (invalidRecordPolicy === "throw") {
        throw new Error(`unreadable Codex compressed archive: ${filePath}`);
      }
      return {
        endOffset: startOffset,
        lastTotal,
        tokenUsageBaselines,
        lastModel,
        lastServiceTier: typeof lastServiceTier === "string" ? lastServiceTier : null,
        modelAttributionState: previousModelAttributionState,
        usageRecordState: previousUsageRecordState,
        eventsAggregated: 0,
        projectFileContexts,
        // Tell the incremental caller not to rewrite cursors.files[key]. If the
        // archive inode changed under a transient decode miss, overwriting the
        // prior cursor would drop historical-dedup baselines and double-count.
        snapshotUnavailable: true,
      };
    }
    // Decompressed lines have no meaningful compressed-byte offsets; the
    // shared parser only needs their content plus termination flags. Byte
    // counters stay at the snapshot's compressed size so the cursor records
    // (inode, size) identity, not decompressed progress.
    const records = (async function* snapshotRecords() {
      for (let index = 0; index < snapshot.lines.length; index += 1) {
        const raw = snapshot.lines[index];
        const terminated = index + 1 < snapshot.lines.length || raw.endsWith("\n");
        yield {
          line: terminated ? raw : `${raw}`,
          physicalBytes: 0,
          terminated,
          utf8Valid: true,
        };
      }
    })();
    // Size changed under the same inode: drop retained baselines for THIS
    // parse only. Soft-fail above still returns the caller-supplied baselines
    // so the prior cursor is preserved when decode fails.
    const rescanBaselines = startOffset > 0 && startOffset < endOffset;
    const parsed = await parseRolloutRecords({
      records,
      startOffset: 0,
      endOffset: 0,
      lastTotal: rescanBaselines ? null : lastTotal,
      tokenUsageBaselines: rescanBaselines ? null : tokenUsageBaselines,
      lastModel: rescanBaselines ? null : lastModel,
      lastServiceTier: rescanBaselines ? null : lastServiceTier,
      modelAttributionState: rescanBaselines ? null : previousModelAttributionState,
      usageRecordState: rescanBaselines ? null : previousUsageRecordState,
      compactionResponseIds,
      hourlyState,
      touchedBuckets,
      source,
      projectState,
      projectTouchedBuckets,
      projectRef,
      projectKey,
      projectMetaCache,
      publicRepoCache,
      publicRepoResolver,
      projectContext,
      projectFileContexts,
      seenCodexEvents,
      sessionId,
      filePath,
      invalidRecordPolicy,
    });
    // parseRolloutRecords counts streamed bytes; snapshots have none, so pin
    // the cursor to the compressed size — the (inode, size) identity that
    // makes an unchanged archive skip on the next sync.
    parsed.endOffset = snapshot.size;
    return parsed;
  }
  if (startOffset >= endOffset) {
    return {
      endOffset,
      lastTotal,
      tokenUsageBaselines,
      lastModel,
      lastServiceTier: typeof lastServiceTier === "string" ? lastServiceTier : null,
      modelAttributionState: previousModelAttributionState,
      usageRecordState: previousUsageRecordState,
      eventsAggregated: 0,
      projectFileContexts,
    };
  }

  const stream = fssync.createReadStream(filePath, {
    start: startOffset,
    end: endOffset - 1,
  });
  // Compressed snapshots never reach this branch (parseRolloutFile routes them
  // to parseRolloutRecords directly); the byte-counting stream below is only
  // meaningful for append-only uncompressed logs.
  const records = (async function* streamRecords() {
    const invalidUtf8 = invalidRecordPolicy === "throw" ? "throw" : "record";
    for await (const record of physicalJsonlRecords(stream, { invalidUtf8 })) {
      yield record;
    }
  })();

  return parseRolloutRecords({
    records,
    startOffset,
    endOffset,
    lastTotal,
    tokenUsageBaselines,
    lastModel,
    lastServiceTier,
    modelAttributionState: previousModelAttributionState,
    usageRecordState: previousUsageRecordState,
    compactionResponseIds,
    hourlyState,
    touchedBuckets,
    source,
    projectState,
    projectTouchedBuckets,
    projectRef,
    projectKey,
    projectMetaCache,
    publicRepoCache,
    publicRepoResolver,
    projectContext,
    projectFileContexts,
    seenCodexEvents,
    sessionId,
    filePath,
    invalidRecordPolicy,
  });
}

async function parseRolloutRecords({
  records,
  startOffset,
  endOffset,
  lastTotal,
  tokenUsageBaselines,
  lastModel,
  lastServiceTier,
  modelAttributionState: previousModelAttributionState,
  usageRecordState: previousUsageRecordState = null,
  compactionResponseIds = null,
  hourlyState,
  touchedBuckets,
  source,
  projectState,
  projectTouchedBuckets,
  projectRef,
  projectKey,
  projectMetaCache,
  publicRepoCache,
  publicRepoResolver,
  projectContext,
  projectFileContexts: existingProjectFileContexts,
  seenCodexEvents,
  sessionId,
  filePath,
  invalidRecordPolicy,
}) {
  const projectFileContexts = Array.isArray(existingProjectFileContexts)
    ? existingProjectFileContexts
    : [];
  addProjectFileContext(projectFileContexts, projectContext);
  let model = typeof lastModel === "string" ? lastModel : null;
  // Codex writes thread_settings_applied before the turn_context of the turn it
  // takes effect on, and token_count rows carry no turn id, so a row's tier is
  // whatever the last such record said. A session's first turn has none, and
  // most CLI sessions have none at all — that stays null, and null is billed at
  // Standard rather than guessed from the current config.
  let serviceTier = typeof lastServiceTier === "string" ? lastServiceTier : null;
  const modelAttributionState = createCodexModelAttributionState(
    previousModelAttributionState || { model },
  );
  const usageDeltaState = createUsageDeltaState({
    lastTotal,
    baselines: tokenUsageBaselines,
  });
  let latestTotal = lastTotal && typeof lastTotal === "object" ? lastTotal : null;
  let currentCwd = null;
  let currentDate = null;
  let isForkedRollout = false;
  // The replay prefix only ever exists at the head of a freshly-forked file. A
  // resumed scan (startOffset > 0) can never see it — and never re-reads the
  // session_meta line, so isForkedRollout stays false there anyway — but gate
  // on the offset explicitly so correctness does not hinge on that distant
  // invariant. Known accepted limitation: if a sync's read races the fork's
  // single-flush write and persists a cursor INSIDE the burst, the resumed
  // scan counts the remaining burst tail (bounded over-count, ms-wide window;
  // self-heals on any inode-changing rescan and never drops genuine usage).
  let replayPrefixActive = startOffset === 0;
  let prevForkedTokenMs = null;
  const rolloutDate = rolloutDateFromPath(filePath);
  let currentProjectRef = projectRef || null;
  let currentProjectKey = projectKey || null;
  let eventsAggregated = 0;
  let scannedEndOffset = startOffset;
  let committedEndOffset = startOffset;
  // Compaction records (issue #652, rules in codex-usage-record.js). Codex only.
  const usageRecordState = source === DEFAULT_SOURCE && compactionResponseIds
    ? createUsageRecordState(previousUsageRecordState)
    : null;

  // What a record adds if it turns out to be a compaction call: model, tier
  // and project are those in effect when the record was written. A record
  // without a response_id cannot be deduplicated and is never counted.
  function buildCompactionEvent(record) {
    if (!record.responseId) return null;
    const delta = normalizeUsage(record.usage);
    if (isAllZeroUsage(delta)) return null;
    delta.conversation_count = 1;
    const bucketStart = toUtcHalfHourStart(record.timestamp);
    if (!bucketStart) return null;
    return {
      responseId: record.responseId,
      bucketStart,
      model,
      serviceTier,
      projectKey: currentProjectKey,
      projectRef: currentProjectRef,
      delta,
    };
  }

  // Counted once per response_id across every rollout: a fork replays its
  // parent's records and a copied rollout repeats them, both with the same id.
  function addCompactionEvent(event) {
    if (compactionResponseIds.has(event.responseId)) return;
    compactionResponseIds.add(event.responseId);
    const bucket = getHourlyBucket(hourlyState, source, event.model, event.bucketStart);
    addTotals(bucket.totals, event.delta);
    if (isPriorityServiceTier(event.serviceTier)) addPriorityUsage(bucket.totals, event.delta);
    if (isUltrafastServiceTier(event.serviceTier)) addUltrafastUsage(bucket.totals, event.delta);
    touchedBuckets.add(bucketKey(source, event.model, event.bucketStart));
    if (event.projectKey && projectState && projectTouchedBuckets) {
      const projectBucket = getProjectBucket(
        projectState,
        event.projectKey,
        source,
        event.bucketStart,
        event.projectRef,
      );
      addTotals(projectBucket.totals, event.delta);
      projectTouchedBuckets.add(projectBucketKey(event.projectKey, source, event.bucketStart));
    }
    eventsAggregated += 1;
  }

  for await (const record of records) {
    scannedEndOffset += record.physicalBytes;
    if (record.terminated) committedEndOffset = scannedEndOffset;
    if (!record.utf8Valid) {
      if (!record.terminated) break;
      continue;
    }

    const { line } = record;
    if (!line) continue;
    // Only a `compacted` line directly after a record keeps it as a
    // compaction candidate. A line that is not complete yet decides nothing:
    // the read stops before it and the next sync sees it whole.
    if (awaitsCompactedLine(usageRecordState)) {
      let next;
      if (!record.terminated || line.includes('"compacted"')) {
        try {
          next = JSON.parse(line);
        } catch {
          next = undefined;
        }
      }
      if (next !== undefined || record.terminated) {
        noteLineAfterUsageRecord(usageRecordState, next?.type === "compacted");
      }
      if (next?.type === "compacted") {
        committedEndOffset = scannedEndOffset;
        continue;
      }
    }
    const maybeTokenCount = line.includes('"token_count"');
    const maybeModelReroute =
      !maybeTokenCount &&
      (line.includes('"model/rerouted"') || line.includes('"model_rerouted"'));
    const maybeTurnContext =
      !maybeTokenCount && !maybeModelReroute &&
      (line.includes('"turn_context"') || line.includes('"session_meta"')) &&
      (line.includes('"model"') ||
        line.includes('"cwd"') ||
        line.includes('"current_date"') ||
        line.includes('"forked_from_id"'));
    const maybeServiceTier =
      !maybeTokenCount && !maybeModelReroute && !maybeTurnContext &&
      line.includes(CODEX_SERVICE_TIER_MARKER);
    const maybeUsageRecord =
      !maybeTokenCount &&
      Boolean(usageRecordState) &&
      (line.includes('"token_usage_record"') ||
        (usageRecordState.unmatchedRecord &&
          (line.includes('"task_complete"') || line.includes('"turn_aborted"'))));
    if (
      !maybeTokenCount &&
      !maybeTurnContext &&
      !maybeModelReroute &&
      !maybeServiceTier &&
      !maybeUsageRecord
    ) {
      if (invalidRecordPolicy === "throw" || !record.terminated) {
        try {
          JSON.parse(line);
          committedEndOffset = scannedEndOffset;
        } catch (error) {
          if (invalidRecordPolicy === "throw") throw error;
          break;
        }
      }
      continue;
    }

    let obj;
    try {
      obj = JSON.parse(line);
    } catch (error) {
      if (invalidRecordPolicy === "throw") throw error;
      if (!record.terminated) break;
      continue;
    }
    if (!record.terminated) committedEndOffset = scannedEndOffset;

    applyCodexModelEvent(modelAttributionState, obj);
    model = currentCodexModel(modelAttributionState) || model;

    const appliedServiceTier = readCodexServiceTier(obj);
    if (appliedServiceTier) {
      serviceTier = appliedServiceTier;
      continue;
    }

    if (
      (obj?.type === "turn_context" || obj?.type === "session_meta") &&
      obj?.payload &&
      typeof obj.payload === "object"
    ) {
      if (obj.type === "session_meta" && typeof obj.payload.forked_from_id === "string") {
        isForkedRollout = obj.payload.forked_from_id.trim().length > 0;
      }
      if (obj.type === "turn_context" && typeof obj.payload.current_date === "string") {
        currentDate = normalizeIsoDate(obj.payload.current_date);
      }
      if (projectState && typeof obj.payload.cwd === "string") {
        const nextCwd = obj.payload.cwd.trim();
        if (nextCwd && nextCwd !== currentCwd) {
          const context = await resolveProjectContextForPath({
            startDir: wsl.mapWslCwdToUnc(nextCwd, filePath),
            projectMetaCache,
            publicRepoCache,
            publicRepoResolver,
            projectState,
          });
          currentCwd = nextCwd;
          currentProjectRef = context?.projectRef || null;
          currentProjectKey = context?.projectKey || null;
          addProjectFileContext(projectFileContexts, context);
        }
      }
      continue;
    }

    if (usageRecordState) {
      const usageRecord = extractTokenUsageRecord(obj);
      if (usageRecord) {
        noteUsageRecord(usageRecordState, buildCompactionEvent(usageRecord));
        continue;
      }
      if (isCodexTurnEndEvent(obj)) {
        noteTurnEnd(usageRecordState);
        continue;
      }
    }

    const token = extractTokenCount(obj);
    if (!token) continue;

    const info = token.info;
    if (!info || typeof info !== "object") continue;
    if (usageRecordState) {
      noteTokenCount(usageRecordState);
      const compaction = takeCompactionOnTokenCount(
        usageRecordState,
        usageDeltaState.lastTotal,
        info.total_token_usage,
      );
      if (compaction) addCompactionEvent(compaction);
    }

    const tokenTimestamp = typeof token.timestamp === "string" ? token.timestamp : null;
    if (!tokenTimestamp) continue;

    const lastUsage = info.last_token_usage;
    const totalUsage = info.total_token_usage;
    if (totalUsage && typeof totalUsage === "object") latestTotal = totalUsage;

    const rawDelta = consumeUsageDelta(usageDeltaState, lastUsage, totalUsage);
    const totalOnlyResetSentinel = source === DEFAULT_SOURCE
      && isCodexTotalOnlyResetSentinel(lastUsage, totalUsage);
    const delta = rawDelta && !totalOnlyResetSentinel ? normalizeUsage(rawDelta) : null;
    if (!delta || isAllZeroUsage(delta)) continue;
    delta.conversation_count = 1;

    // Forked Codex and Acode rollouts replay the parent session's entire token history
    // into the child file the moment the fork is created. The date guard below
    // (current_date < rolloutDate) catches cross-day forks, but same-day forks
    // share the parent's current_date and slip through it. The replay is written
    // in a single flush, so its rows carry near-identical timestamps (sub-ms to a
    // few ms apart across observed 0.129–0.137 samples), while the first genuine
    // live turn lands seconds later (≥11s in every sampled fork). We therefore
    // skip the *leading* run of densely-spaced token_count rows and latch off
    // permanently at the first multi-second gap: a lone fast turn (always
    // preceded by a large gap) is never dropped, and an arbitrarily large replay
    // is fully skipped regardless of length. The threshold sits far above the
    // flush spacing and well below genuine turn cadence (≥~4.6s observed). The
    // first replayed row cannot be identified without lookahead, so it is still
    // counted (a bounded, <1% residual over-count); dropping real usage is the
    // worse failure, so we bias against it. `usageDeltaState` is already advanced above,
    // keeping the cumulative lineage correct for the live turns we keep.
    // Scoped to forked Codex/Acode rollouts. (issue #169 follow-up.)
    let forkedReplaySkip = false;
    if (
      isForkedRollout &&
      (source === DEFAULT_SOURCE || source === "acode") &&
      replayPrefixActive
    ) {
      const tokenMs = Date.parse(tokenTimestamp);
      // Fail open on anything the burst heuristic was not measured against:
      // an unparseable timestamp or a backwards clock step permanently ends
      // the prefix, so no later row can be skipped off a stale baseline.
      // Replay flushes are monotonic in every sampled rollout (2,116 gaps,
      // min 0ms), so this never fires on genuine replays.
      if (!Number.isFinite(tokenMs) || (prevForkedTokenMs !== null && tokenMs < prevForkedTokenMs)) {
        replayPrefixActive = false;
      } else {
        if (prevForkedTokenMs !== null && tokenMs - prevForkedTokenMs >= FORK_REPLAY_GAP_MS) {
          replayPrefixActive = false;
        }
        forkedReplaySkip =
          replayPrefixActive &&
          prevForkedTokenMs !== null &&
          tokenMs - prevForkedTokenMs < FORK_REPLAY_GAP_MS;
        prevForkedTokenMs = tokenMs;
      }
    }

    // date matching is conservative; same-day fork replays are caught by the
    // burst detector above rather than this cross-day date guard.
    if (forkedReplaySkip || isForkedReplayToken({ isForkedRollout, rolloutDate, currentDate })) {
      continue;
    }

    const bucketStart = toUtcHalfHourStart(tokenTimestamp);
    if (!bucketStart) continue;

    // Idempotent re-scan dedup (issue #187). Codex usage is parsed incrementally
    // by (inode, offset): when the inode changes the file is re-scanned from
    // offset 0 and every event's delta is re-added to the PERSISTENT hourly
    // buckets. External tools rewrite session files without changing the token
    // data — Codex-Manager atomically rewrites them (new inode) to patch the
    // provider on every account/channel switch — so without dedup each switch
    // double-counts the rewritten sessions. `usageDeltaState` is already advanced above,
    // so skipping an already-seen event keeps the cumulative lineage intact
    // while preventing the re-add; genuinely new turns carry new timestamps and
    // are still counted. Key = sessionUUID:eventTimestamp (both stable across the
    // rewrite and across a sessions/ -> archived_sessions/ move).
    //
    // Apply event deduplication only to Codex and Acode. Every Code and other sources
    // reread events to realign models.
    const codexEvents = typeof seenCodexEvents === "function"
      ? seenCodexEvents()
      : seenCodexEvents;
    if (codexEvents && (source === "codex" || source === "acode")) {
      const dedupKey = `${sessionId || filePath}:${tokenTimestamp}`;
      if (codexEvents.has(dedupKey)) continue;
      codexEvents.add(dedupKey);
    }

    const bucket = getHourlyBucket(hourlyState, source, model, bucketStart);
    addTotals(bucket.totals, delta);
    // Only the model bucket gets the subset: the project bucket below carries
    // no model, so no per-model rate can be applied to it anyway.
    if (isPriorityServiceTier(serviceTier)) addPriorityUsage(bucket.totals, delta);
    if (isUltrafastServiceTier(serviceTier)) addUltrafastUsage(bucket.totals, delta);
    touchedBuckets.add(bucketKey(source, model, bucketStart));
    if (currentProjectKey && projectState && projectTouchedBuckets) {
      const projectBucket = getProjectBucket(
        projectState,
        currentProjectKey,
        source,
        bucketStart,
        currentProjectRef,
      );
      addTotals(projectBucket.totals, delta);
      projectTouchedBuckets.add(projectBucketKey(currentProjectKey, source, bucketStart));
    }
    eventsAggregated += 1;
  }

  return {
    endOffset: committedEndOffset,
    lastTotal: latestTotal,
    tokenUsageBaselines: snapshotUsageBaselines(usageDeltaState),
    lastModel: model,
    lastServiceTier: serviceTier,
    modelAttributionState: snapshotCodexModelAttributionState(modelAttributionState),
    usageRecordState: usageRecordState
      ? snapshotUsageRecordState(usageRecordState)
      : previousUsageRecordState,
    eventsAggregated,
    projectFileContexts,
  };
}

async function scanRolloutProjectFileContexts({
  filePath,
  fileStat,
  lastTotal,
  tokenUsageBaselines,
  lastModel,
  lastServiceTier,
  modelAttributionState,
  projectState,
  projectMetaCache,
  publicRepoCache,
  publicRepoResolver,
  projectContext,
  invalidRecordPolicy,
}) {
  const st = fileStat || (await fs.stat(filePath));
  const endOffset = st.size;
  const projectFileContexts = [];
  addProjectFileContext(projectFileContexts, projectContext);
  if (!projectState || endOffset <= 0) {
    return {
      endOffset,
      lastTotal,
      tokenUsageBaselines,
      lastModel,
      lastServiceTier: lastServiceTier || null,
      modelAttributionState,
      eventsAggregated: 0,
      projectFileContexts,
    };
  }

  // Compressed archives cannot be scanned as byte streams: JSONL newlines in
  // the compressed payload are not record boundaries. Decode the snapshot,
  // then walk decompressed lines for cwd changes. Pin the cursor to the
  // compressed size so the next sync's unchanged check keeps working.
  if (isCompressedRolloutPath(filePath)) {
    const snapshot = await readCodexRolloutSnapshot(filePath);
    if (!snapshot) {
      if (invalidRecordPolicy === "throw") {
        throw new Error(`unreadable Codex compressed archive: ${filePath}`);
      }
      return {
        endOffset,
        lastTotal,
        tokenUsageBaselines,
        lastModel,
        lastServiceTier: lastServiceTier || null,
        modelAttributionState,
        eventsAggregated: 0,
        projectFileContexts,
        snapshotUnavailable: true,
      };
    }
    let currentCwd = null;
    for (const raw of snapshot.lines) {
      const line = typeof raw === "string" ? raw : "";
      if (
        !line ||
        !(
          line.includes('"turn_context"') ||
          line.includes('"session_meta"')
        ) ||
        !line.includes('"cwd"')
      ) {
        continue;
      }
      let obj;
      try {
        obj = JSON.parse(line);
      } catch (error) {
        if (invalidRecordPolicy === "throw") throw error;
        continue;
      }
      if (
        (obj?.type !== "turn_context" && obj?.type !== "session_meta") ||
        !obj?.payload ||
        typeof obj.payload !== "object" ||
        typeof obj.payload.cwd !== "string"
      ) {
        continue;
      }
      const nextCwd = obj.payload.cwd.trim();
      if (!nextCwd || nextCwd === currentCwd) continue;
      const context = await resolveProjectContextForPath({
        startDir: wsl.mapWslCwdToUnc(nextCwd, filePath),
        projectMetaCache,
        publicRepoCache,
        publicRepoResolver,
        projectState,
      });
      currentCwd = nextCwd;
      addProjectFileContext(projectFileContexts, context);
    }
    return {
      endOffset: snapshot.size,
      lastTotal,
      tokenUsageBaselines,
      lastModel,
      lastServiceTier: lastServiceTier || null,
      modelAttributionState,
      eventsAggregated: 0,
      projectFileContexts,
    };
  }

  const stream = fssync.createReadStream(filePath, { start: 0, end: endOffset - 1 });
  let currentCwd = null;
  let scannedEndOffset = 0;
  let committedEndOffset = 0;

  const invalidUtf8 = invalidRecordPolicy === "throw" ? "throw" : "record";
  for await (const record of physicalJsonlRecords(stream, { invalidUtf8 })) {
    scannedEndOffset += record.physicalBytes;
    if (record.terminated) committedEndOffset = scannedEndOffset;
    if (!record.utf8Valid) {
      if (!record.terminated) break;
      continue;
    }

    const { line } = record;
    if (
      !line ||
      !(
        line.includes('"turn_context"') ||
        line.includes('"session_meta"')
      ) ||
      !line.includes('"cwd"')
    ) {
      if (line && (invalidRecordPolicy === "throw" || !record.terminated)) {
        try {
          JSON.parse(line);
          committedEndOffset = scannedEndOffset;
        } catch (error) {
          if (invalidRecordPolicy === "throw") throw error;
          break;
        }
      }
      continue;
    }

    let obj;
    try {
      obj = JSON.parse(line);
    } catch (error) {
      if (invalidRecordPolicy === "throw") throw error;
      if (!record.terminated) break;
      continue;
    }
    if (!record.terminated) committedEndOffset = scannedEndOffset;
    if (
      (obj?.type !== "turn_context" && obj?.type !== "session_meta") ||
      !obj?.payload ||
      typeof obj.payload !== "object" ||
      typeof obj.payload.cwd !== "string"
    ) {
      continue;
    }

    const nextCwd = obj.payload.cwd.trim();
    if (!nextCwd || nextCwd === currentCwd) continue;
    const context = await resolveProjectContextForPath({
      startDir: wsl.mapWslCwdToUnc(nextCwd, filePath),
      projectMetaCache,
      publicRepoCache,
      publicRepoResolver,
      projectState,
    });
    currentCwd = nextCwd;
    addProjectFileContext(projectFileContexts, context);
  }

  return {
    endOffset: committedEndOffset,
    lastTotal,
    tokenUsageBaselines,
    lastModel,
    lastServiceTier: lastServiceTier || null,
    modelAttributionState,
    eventsAggregated: 0,
    projectFileContexts,
  };
}

async function parseClaudeFile({
  filePath,
  fileStat,
  startOffset,
  hourlyState,
  touchedBuckets,
  source,
  projectState,
  projectTouchedBuckets,
  projectRef,
  projectKey,
  seenMessageHashes,
  forkAliases,
}) {
  const st = fileStat || (await fs.stat(filePath).catch(() => null));
  if (!st || !st.isFile()) return { endOffset: startOffset, eventsAggregated: 0 };

  const endOffset = st.size;
  if (startOffset >= endOffset) return { endOffset, eventsAggregated: 0 };

  const stream = fssync.createReadStream(filePath, { encoding: "utf8", start: startOffset });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });

  let eventsAggregated = 0;
  // Separator-agnostic: WSL installs are scanned over \\wsl$ UNC paths where
  // path.join produces backslashes, and a forward-slash-only check would
  // misclassify subagent transcripts as main sessions (#307).
  const isMainSession = !/[\\/]subagents[\\/]/.test(filePath);
  for await (const line of rl) {
    if (!line) continue;

    // Count user-typed messages as conversations (main sessions only).
    // Exclude tool_result messages — those are auto-generated by tool calls,
    // not manually typed by the user. Only count messages with a "text" block.
    if (isMainSession && line.includes('"type":"user"')) {
      let userObj;
      try {
        userObj = JSON.parse(line);
      } catch (_e) {
        /* skip */
      }
      if (userObj?.type === "user") {
        const content = userObj?.message?.content;
        const hasText =
          typeof content === "string" ||
          (Array.isArray(content) && content.some((b) => b?.type === "text"));
        if (hasText) {
          // Copied user rows share their original identity through the full
          // fork lineage. Token dedup remains independent.
          const userKey = seenMessageHashes ? claudeUserIdentity(userObj, forkAliases) : null;
          if (!userKey || !seenMessageHashes.has(userKey)) {
            if (userKey) seenMessageHashes.add(userKey);
            const userTs = typeof userObj?.timestamp === "string" ? userObj.timestamp : null;
            const userBucketStart = userTs ? toUtcHalfHourStart(userTs) : null;
            if (userBucketStart) {
              const userModel = DEFAULT_MODEL;
              const userBucket = getHourlyBucket(hourlyState, source, userModel, userBucketStart);
              userBucket.totals.conversation_count += 1;
              touchedBuckets.add(bucketKey(source, userModel, userBucketStart));
            }
          }
        }
      }
    }

    if (!line.includes('"usage"')) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch (_e) {
      continue;
    }

    if (isOmOClaudeSdkMirror(obj)) continue;

    const usage = obj?.message?.usage || obj?.usage;
    if (!usage || typeof usage !== "object") continue;

    const dedupKeys = seenMessageHashes ? claudeMessageDedupKeys(obj) : [];
    if (claudeMessageAlreadySeen(seenMessageHashes, dedupKeys)) continue;

    const model = normalizeModelInput(obj?.message?.model || obj?.model) || DEFAULT_MODEL;
    const tokenTimestamp = typeof obj?.timestamp === "string" ? obj.timestamp : null;
    if (!tokenTimestamp) continue;

    const delta = normalizeClaudeUsage(usage);
    if (!delta || isAllZeroUsage(delta)) continue;
    // DeepSeek's Anthropic-compatible endpoint reports output-only usage (the
    // input and cache fields are always 0), so such transcripts carry no input
    // metering at all. When the session rides the local Agent2API gateway, the
    // gateway's own rows carry the full metering under the claude source —
    // counting the output-only delta here would double it. Genuine Anthropic
    // sessions always report a non-zero input side. (2026-10-16)
    if (delta.input_tokens === 0 && delta.cached_input_tokens === 0
        && delta.cache_creation_input_tokens === 0) continue;

    rememberClaudeMessage(seenMessageHashes, dedupKeys);
    delta.conversation_count = 0;

    const bucketStart = toUtcHalfHourStart(tokenTimestamp);
    if (!bucketStart) continue;

    const bucket = getHourlyBucket(hourlyState, source, model, bucketStart);
    addTotals(bucket.totals, delta);
    touchedBuckets.add(bucketKey(source, model, bucketStart));
    if (projectKey && projectState && projectTouchedBuckets) {
      const projectBucket = getProjectBucket(
        projectState,
        projectKey,
        source,
        bucketStart,
        projectRef,
      );
      addTotals(projectBucket.totals, delta);
      projectTouchedBuckets.add(projectBucketKey(projectKey, source, bucketStart));
    }
    eventsAggregated += 1;
  }

  rl.close();
  stream.close?.();
  return { endOffset, eventsAggregated };
}

async function parseGeminiFile({
  filePath,
  startIndex,
  lastTotals,
  lastModel,
  projectCursor,
  hourlyState,
  touchedBuckets,
  source,
  projectState,
  projectTouchedBuckets,
  projectRef,
  projectKey,
}) {
  const raw = await fs.readFile(filePath, "utf8").catch(() => "");
  if (!raw.trim()) return { lastIndex: startIndex, lastTotals, lastModel, eventsAggregated: 0 };

  let session;
  try {
    session = JSON.parse(raw);
  } catch (_e) {
    return { lastIndex: startIndex, lastTotals, lastModel, eventsAggregated: 0 };
  }

  const messages = Array.isArray(session?.messages) ? session.messages : [];
  if (startIndex >= messages.length) {
    startIndex = -1;
    lastTotals = null;
    lastModel = null;
  }

  let eventsAggregated = 0;
  let model = typeof lastModel === "string" ? lastModel : null;
  let totals = lastTotals && typeof lastTotals === "object" ? lastTotals : null;
  const projectActive = Boolean(projectKey && projectState && projectTouchedBuckets);
  let projectStartIndex =
    projectActive && Number.isFinite(projectCursor?.lastIndex)
      ? Number(projectCursor.lastIndex)
      : -1;
  let projectModel =
    projectActive && typeof projectCursor?.lastModel === "string"
      ? projectCursor.lastModel
      : null;
  let projectTotals =
    projectActive && projectCursor?.lastTotals && typeof projectCursor.lastTotals === "object"
      ? projectCursor.lastTotals
      : null;
  if (projectActive && projectStartIndex >= messages.length) {
    projectStartIndex = -1;
    projectTotals = null;
    projectModel = null;
  }
  const hourlyBegin = Number.isFinite(startIndex) ? startIndex + 1 : 0;
  const projectBegin = projectActive ? projectStartIndex + 1 : Number.POSITIVE_INFINITY;
  const begin = Math.min(hourlyBegin, projectBegin);

  for (let idx = begin; idx < messages.length; idx++) {
    const msg = messages[idx];
    if (!msg || typeof msg !== "object") continue;

    const normalizedModel = normalizeModelInput(msg.model);
    if (normalizedModel && idx >= hourlyBegin) model = normalizedModel;
    if (normalizedModel && idx >= projectBegin) projectModel = normalizedModel;

    const timestamp = typeof msg.timestamp === "string" ? msg.timestamp : null;
    const currentTotals = normalizeGeminiTokens(msg.tokens);
    if (idx >= hourlyBegin && (!timestamp || !currentTotals)) {
      totals = currentTotals || totals;
    }
    if (idx >= projectBegin && (!timestamp || !currentTotals)) {
      projectTotals = currentTotals || projectTotals;
    }
    if (!timestamp || !currentTotals) {
      continue;
    }

    let bucketStart = null;
    if (idx >= hourlyBegin) {
      const delta = diffGeminiTotals(currentTotals, totals);
      if (!delta || isAllZeroUsage(delta)) {
        totals = currentTotals;
      } else {
        delta.conversation_count = 1;
        bucketStart = toUtcHalfHourStart(timestamp);
        if (bucketStart) {
          const bucket = getHourlyBucket(hourlyState, source, model, bucketStart);
          addTotals(bucket.totals, delta);
          touchedBuckets.add(bucketKey(source, model, bucketStart));
          eventsAggregated += 1;
        }
        totals = currentTotals;
      }
    }

    if (idx >= projectBegin) {
      const projectDelta = diffGeminiTotals(currentTotals, projectTotals);
      if (!projectDelta || isAllZeroUsage(projectDelta)) {
        projectTotals = currentTotals;
        continue;
      }
      projectDelta.conversation_count = 1;
      bucketStart = bucketStart || toUtcHalfHourStart(timestamp);
      if (bucketStart) {
        const projectBucket = getProjectBucket(
          projectState,
          projectKey,
          source,
          bucketStart,
          projectRef,
        );
        addTotals(projectBucket.totals, projectDelta);
        projectTouchedBuckets.add(projectBucketKey(projectKey, source, bucketStart));
      }
      projectTotals = currentTotals;
    }
  }

  return {
    lastIndex: messages.length - 1,
    lastTotals: totals,
    lastModel: model,
    projectLastIndex: projectActive ? messages.length - 1 : null,
    projectLastTotals: projectTotals,
    projectLastModel: projectModel,
    eventsAggregated,
  };
}

async function parseOpencodeMessageFile({
  filePath,
  messageIndex,
  fingerprintIndex,
  fallbackTotals,
  fallbackMessageKey,
  hourlyState,
  touchedBuckets,
  source,
  projectState,
  projectTouchedBuckets,
  projectRef,
  projectKey,
}) {
  const fallbackKey =
    typeof fallbackMessageKey === "string" && fallbackMessageKey.trim()
      ? fallbackMessageKey.trim()
      : null;
  const legacyTotals = fallbackTotals && typeof fallbackTotals === "object" ? fallbackTotals : null;
  const fallbackEntry = messageIndex && fallbackKey ? messageIndex[fallbackKey] : null;
  const fallbackLastTotals =
    fallbackEntry && typeof fallbackEntry.lastTotals === "object"
      ? fallbackEntry.lastTotals
      : legacyTotals;

  const raw = await fs.readFile(filePath, "utf8").catch(() => "");
  if (!raw.trim()) {
    return {
      messageKey: fallbackKey,
      lastTotals: fallbackLastTotals,
      eventsAggregated: 0,
      shouldUpdate: false,
    };
  }

  let msg;
  try {
    msg = JSON.parse(raw);
  } catch (_e) {
    return {
      messageKey: fallbackKey,
      lastTotals: fallbackLastTotals,
      eventsAggregated: 0,
      shouldUpdate: false,
    };
  }

  const messageKey = deriveOpencodeMessageKey(msg, filePath);
  const prev = messageIndex && messageKey ? messageIndex[messageKey] : null;
  const indexTotals = prev && typeof prev.lastTotals === "object" ? prev.lastTotals : null;
  const fallbackMatch = !fallbackKey || fallbackKey === messageKey;
  const lastTotals = indexTotals || (fallbackMatch ? fallbackLastTotals : null);

  const currentTotals = normalizeOpencodeTokens(msg?.tokens);
  if (!currentTotals) {
    return { messageKey, lastTotals, eventsAggregated: 0, shouldUpdate: false };
  }

  // `Session.fork` re-materialises the parent's prefix under new message ids in
  // a new session — count it once (issue #426, see deriveOpencodeMessageFingerprint).
  const fingerprint = deriveOpencodeMessageFingerprint({ msg, totals: currentTotals, source });
  if (isOpencodeForkCopy(fingerprintIndex, fingerprint, messageKey)) {
    if (lastTotals && prev?.dedupedForkCopy !== true) {
      repairCountedOpencodeForkCopy({
        msg,
        totals: lastTotals,
        source,
        hourlyState,
        touchedBuckets,
        projectState,
        projectTouchedBuckets,
        projectRef,
        projectKey,
      });
    }
    return {
      messageKey,
      lastTotals: currentTotals,
      fingerprint,
      dedupedForkCopy: true,
      eventsAggregated: 0,
      shouldUpdate: prev?.dedupedForkCopy !== true || !lastTotals,
    };
  }

  // A formerly deduped copy can become a genuinely distinct in-place update.
  // Its prior totals were removed from the buckets, so re-add the full current
  // snapshot instead of only the delta from the suppressed value.
  const effectiveLastTotals = prev?.dedupedForkCopy === true ? null : lastTotals;
  const delta = diffGeminiTotals(currentTotals, effectiveLastTotals);
  if (!delta || isAllZeroUsage(delta)) {
    return {
      messageKey,
      lastTotals: currentTotals,
      fingerprint,
      dedupedForkCopy: false,
      eventsAggregated: 0,
      shouldUpdate: true,
    };
  }
  delta.conversation_count = 1;

  const timestampMs = coerceEpochMs(msg?.time?.completed) || coerceEpochMs(msg?.time?.created);
  if (!timestampMs) {
    return {
      messageKey,
      lastTotals,
      eventsAggregated: 0,
      shouldUpdate: Boolean(lastTotals),
    };
  }

  const tsIso = new Date(timestampMs).toISOString();
  const bucketStart = toUtcHalfHourStart(tsIso);
  if (!bucketStart) {
    return {
      messageKey,
      lastTotals,
      eventsAggregated: 0,
      shouldUpdate: Boolean(lastTotals),
    };
  }

  const { modelId: fileModelId } = normalizeOpencodeModelFields(msg);
  const model = fileModelId || DEFAULT_MODEL;
  const bucket = getHourlyBucket(hourlyState, source, model, bucketStart);
  addTotals(bucket.totals, delta);
  touchedBuckets.add(bucketKey(source, model, bucketStart));
  if (projectKey && projectState && projectTouchedBuckets) {
    const projectBucket = getProjectBucket(
      projectState,
      projectKey,
      source,
      bucketStart,
      projectRef,
    );
    addTotals(projectBucket.totals, delta);
    projectTouchedBuckets.add(projectBucketKey(projectKey, source, bucketStart));
  }
  return {
    messageKey,
    lastTotals: currentTotals,
    fingerprint,
    dedupedForkCopy: false,
    eventsAggregated: 1,
    shouldUpdate: true,
  };
}

// Codex models are observed per rollout/turn. A busier sibling agent in the
// same half-hour is not evidence for the model of an unnamed request (#927).
// Re-emit stored buckets once on upgrade, including idle historical groups:
// their totals still retain the original attribution, so no log replay is
// needed. Queue readers replace rows by (source, model, hour_start).
function preserveCodexModelBuckets(hourlyState, touchedBuckets) {
  const upgrading = hourlyState.modelAttributionPolicy?.codex !== "observed";
  hourlyState.groupQueued ||= {};
  if (!upgrading && !Object.keys(hourlyState.groupQueued).some(
    key => key.startsWith(`${DEFAULT_SOURCE}${BUCKET_SEPARATOR}`),
  )) return;
  const legacyGroups = new Set();
  for (const [key, bucket] of Object.entries(hourlyState.buckets || {})) {
    const parsed = parseBucketKey(key);
    if (parsed.source !== DEFAULT_SOURCE || !bucket?.totals) continue;
    const groupKey = groupBucketKey(parsed.source, parsed.hourStart);
    const legacy = Object.prototype.hasOwnProperty.call(hourlyState.groupQueued, groupKey);
    if (legacy) legacyGroups.add(groupKey);
    if (!upgrading && !legacy) continue;
    bucket.queuedKey = null;
    bucket.retractedUnknownKey = null;
    touchedBuckets.add(key);
  }
  for (const groupKey of legacyGroups) {
    const hourStart = groupKey.slice(DEFAULT_SOURCE.length + BUCKET_SEPARATOR.length);
    // Legacy groups emitted a combined unknown row for multiple named models.
    // Replace it with the actual unknown total (or zero) before splitting.
    const unknown = getHourlyBucket(hourlyState, DEFAULT_SOURCE, DEFAULT_MODEL, hourStart);
    unknown.queuedKey = null;
    touchedBuckets.add(bucketKey(DEFAULT_SOURCE, DEFAULT_MODEL, hourStart));
    delete hourlyState.groupQueued[groupKey];
  }
  for (const groupKey of Object.keys(hourlyState.groupQueued)) {
    if (groupKey.startsWith(`${DEFAULT_SOURCE}${BUCKET_SEPARATOR}`)) {
      delete hourlyState.groupQueued[groupKey];
    }
  }
  hourlyState.modelAttributionPolicy = { ...hourlyState.modelAttributionPolicy, codex: "observed" };
}

async function enqueueTouchedBuckets({ queuePath, hourlyState, touchedBuckets }) {
  if (!touchedBuckets || touchedBuckets.size === 0) return 0;

  const touchedGroups = new Set();
  for (const bucketStart of touchedBuckets) {
    const parsed = parseBucketKey(bucketStart);
    const hourStart = parsed.hourStart;
    if (!hourStart) continue;
    touchedGroups.add(groupBucketKey(parsed.source, hourStart));
  }
  if (touchedGroups.size === 0) return 0;

  const groupQueued =
    hourlyState.groupQueued && typeof hourlyState.groupQueued === "object"
      ? hourlyState.groupQueued
      : {};
  let codexTouched = false;
  const legacyGroups = new Set();
  for (const groupKey of touchedGroups) {
    if (Object.prototype.hasOwnProperty.call(groupQueued, groupKey)) {
      legacyGroups.add(groupKey);
    }
    if (!codexTouched && groupKey.startsWith(`${DEFAULT_SOURCE}${BUCKET_SEPARATOR}`)) {
      codexTouched = true;
    }
  }

  const groupedBuckets = new Map();
  for (const [key, bucket] of Object.entries(hourlyState.buckets || {})) {
    if (!bucket || !bucket.totals) continue;
    const parsed = parseBucketKey(key);
    const hourStart = parsed.hourStart;
    if (!hourStart) continue;
    const groupKey = groupBucketKey(parsed.source, hourStart);
    if (!touchedGroups.has(groupKey) || legacyGroups.has(groupKey)) continue;

    const source = normalizeSourceInput(parsed.source) || DEFAULT_SOURCE;
    const model = normalizeModelInput(parsed.model) || DEFAULT_MODEL;
    let group = groupedBuckets.get(groupKey);
    if (!group) {
      group = { source, hourStart, buckets: new Map() };
      groupedBuckets.set(groupKey, group);
    }

    if (bucket.queuedKey != null && typeof bucket.queuedKey !== "string") {
      bucket.queuedKey = null;
    }
    group.buckets.set(model, bucket);
  }

  if (codexTouched) {
    const recomputeGroups = new Set();
    for (const [key, bucket] of Object.entries(hourlyState.buckets || {})) {
      if (!bucket || !bucket.totals) continue;
      const parsed = parseBucketKey(key);
      const hourStart = parsed.hourStart;
      if (!hourStart) continue;
      const source = normalizeSourceInput(parsed.source) || DEFAULT_SOURCE;
      if (source !== "every-code") continue;
      const groupKey = groupBucketKey(source, hourStart);
      if (legacyGroups.has(groupKey) || groupedBuckets.has(groupKey)) continue;
      const model = normalizeModelInput(parsed.model) || DEFAULT_MODEL;
      if (model !== DEFAULT_MODEL) continue;
      recomputeGroups.add(groupKey);
    }

    if (recomputeGroups.size > 0) {
      for (const [key, bucket] of Object.entries(hourlyState.buckets || {})) {
        if (!bucket || !bucket.totals) continue;
        const parsed = parseBucketKey(key);
        const hourStart = parsed.hourStart;
        if (!hourStart) continue;
        const source = normalizeSourceInput(parsed.source) || DEFAULT_SOURCE;
        const groupKey = groupBucketKey(source, hourStart);
        if (!recomputeGroups.has(groupKey)) continue;
        let group = groupedBuckets.get(groupKey);
        if (!group) {
          group = { source, hourStart, buckets: new Map() };
          groupedBuckets.set(groupKey, group);
        }
        if (bucket.queuedKey != null && typeof bucket.queuedKey !== "string") {
          bucket.queuedKey = null;
        }
        const model = normalizeModelInput(parsed.model) || DEFAULT_MODEL;
        group.buckets.set(model, bucket);
      }
    }
  }

  const codexDominants = collectCodexDominantModels(hourlyState);

  const toAppend = [];
  // P0-3（审计 2026-10-25）：queuedKey / alignedModel / retractedUnknownKey 都在
  // appendFile 成功后才允许写回（见函数尾部），失败即保持旧值、整段重发。
  const pendingStamps = [];
  for (const group of groupedBuckets.values()) {
    // Codex defaults to observed-only attribution; reconstructions can opt
    // other sources in. Preserve every model bucket, including unknown,
    // instead of guessing from the busiest model in the same half-hour.
    // Persist the policy so hooks, desktop refreshes and restarts agree.
    if (hourlyState.modelAttributionPolicy?.[group.source] === "observed") {
      // A group last aligned under the default policy must not keep the stale
      // dominant attribution downstream. Mirror the default path's alignment
      // correction — one zero row for the old model — then observed mode
      // re-emits every bucket, unknown included, and the alignment state is
      // dropped so the correction fires at most once per group.
      const alignedModelBucket = group.buckets.get(DEFAULT_MODEL) || null;
      const staleAlignedModel = (() => {
        if (!alignedModelBucket?.alignedModel) return null;
        const normalized = normalizeModelInput(alignedModelBucket.alignedModel);
        return normalized && normalized !== DEFAULT_MODEL && !group.buckets.has(normalized)
          ? normalized
          : null;
      })();
      if (staleAlignedModel) {
        const zeroTotals = initTotals();
        toAppend.push(JSON.stringify({
          source: group.source,
          model: staleAlignedModel,
          hour_start: group.hourStart,
          input_tokens: zeroTotals.input_tokens,
          cached_input_tokens: zeroTotals.cached_input_tokens,
          cache_creation_input_tokens: zeroTotals.cache_creation_input_tokens,
          output_tokens: zeroTotals.output_tokens,
          reasoning_output_tokens: zeroTotals.reasoning_output_tokens,
          total_tokens: zeroTotals.total_tokens,
          billable_total_tokens: zeroTotals.billable_total_tokens,
          total_cost_usd: zeroTotals.total_cost_usd,
          conversation_count: zeroTotals.conversation_count,
          cache_observed_input_tokens: zeroTotals.cache_observed_input_tokens || undefined,
        }));
      }
      for (const bucket of group.buckets.values()) {
        pendingStamps.push([bucket, "alignedModel", null]);
      }
      for (const [model, bucket] of group.buckets.entries()) {
        const totals = bucket.totals;
        const usagePrecision = bucket.usage_precision || null;
        const metadata = antigravityQueueMetadata(group.source, bucket);
        const precisionKey = usagePrecision ? `${totalsKey(totals)}|${usagePrecision}` : totalsKey(totals);
        const key = metadata.usage_retracted ? `${precisionKey}|retracted` : precisionKey;
        if (bucket.queuedKey === key) continue;
        toAppend.push(JSON.stringify({
          source: group.source,
          model,
          hour_start: group.hourStart,
          input_tokens: totals.input_tokens,
          cached_input_tokens: totals.cached_input_tokens,
          cache_creation_input_tokens: totals.cache_creation_input_tokens,
          output_tokens: totals.output_tokens,
          reasoning_output_tokens: totals.reasoning_output_tokens,
          total_tokens: totals.total_tokens,
          billable_total_tokens: totals.billable_total_tokens ?? totals.total_tokens,
          total_cost_usd: totals.total_cost_usd || 0,
          cache_observed_input_tokens: totals.cache_observed_input_tokens || undefined,
          credits: totals.credits || undefined,
          cost_cny: totals.cost_cny || undefined,
          usage_precision: usagePrecision || undefined,
          ...metadata,
          ...prioritySubsetOf(totals),
          conversation_count: totals.conversation_count,
        }));
        pendingStamps.push([bucket, "queuedKey", key]);
      }
      continue;
    }
    const unknownBucket = group.buckets.get(DEFAULT_MODEL) || null;
    const dominantModel = pickDominantModel(group.buckets);
    let alignedModel = null;
    if (unknownBucket?.alignedModel) {
      const normalized = normalizeModelInput(unknownBucket.alignedModel);
      alignedModel = normalized && normalized !== DEFAULT_MODEL ? normalized : null;
    }
    const zeroTotals = initTotals();
    const zeroKey = totalsKey(zeroTotals);

    if (dominantModel) {
      if (alignedModel && !group.buckets.has(alignedModel)) {
        toAppend.push(
          JSON.stringify({
            source: group.source,
            model: alignedModel,
            hour_start: group.hourStart,
            input_tokens: zeroTotals.input_tokens,
            cached_input_tokens: zeroTotals.cached_input_tokens,
            cache_creation_input_tokens: zeroTotals.cache_creation_input_tokens,
            output_tokens: zeroTotals.output_tokens,
            reasoning_output_tokens: zeroTotals.reasoning_output_tokens,
            total_tokens: zeroTotals.total_tokens,
            billable_total_tokens: zeroTotals.billable_total_tokens,
            total_cost_usd: zeroTotals.total_cost_usd,
            conversation_count: zeroTotals.conversation_count,
          }),
        );
      }
      if (
        unknownBucket &&
        !alignedModel &&
        unknownBucket.queuedKey &&
        unknownBucket.queuedKey !== zeroKey
      ) {
        if (unknownBucket.retractedUnknownKey !== zeroKey) {
          toAppend.push(
            JSON.stringify({
              source: group.source,
              model: DEFAULT_MODEL,
              hour_start: group.hourStart,
              input_tokens: zeroTotals.input_tokens,
              cached_input_tokens: zeroTotals.cached_input_tokens,
              cache_creation_input_tokens: zeroTotals.cache_creation_input_tokens,
              output_tokens: zeroTotals.output_tokens,
              reasoning_output_tokens: zeroTotals.reasoning_output_tokens,
              total_tokens: zeroTotals.total_tokens,
              billable_total_tokens: zeroTotals.billable_total_tokens,
              total_cost_usd: zeroTotals.total_cost_usd,
              conversation_count: zeroTotals.conversation_count,
            }),
          );
          pendingStamps.push([unknownBucket, "retractedUnknownKey", zeroKey]);
        }
      }
      pendingStamps.push([unknownBucket, "alignedModel", null]);
      for (const [model, bucket] of group.buckets.entries()) {
        if (model === DEFAULT_MODEL) continue;
        let totals = bucket.totals;
        if (model === dominantModel && unknownBucket?.totals) {
          totals = cloneTotals(bucket.totals);
          addTotals(totals, unknownBucket.totals);
        }
        const usagePrecision = bucket.usage_precision || null;
        const metadata = antigravityQueueMetadata(group.source, bucket);
        const precisionKey = usagePrecision ? `${totalsKey(totals)}|${usagePrecision}` : totalsKey(totals);
        const key = metadata.usage_retracted ? `${precisionKey}|retracted` : precisionKey;
        if (bucket.queuedKey === key) continue;
        toAppend.push(
          JSON.stringify({
            source: group.source,
            model,
            hour_start: group.hourStart,
            input_tokens: totals.input_tokens,
            cached_input_tokens: totals.cached_input_tokens,
            cache_creation_input_tokens: totals.cache_creation_input_tokens,
            output_tokens: totals.output_tokens,
            reasoning_output_tokens: totals.reasoning_output_tokens,
            total_tokens: totals.total_tokens,
            billable_total_tokens: totals.billable_total_tokens ?? totals.total_tokens,
            total_cost_usd: totals.total_cost_usd || 0,
            cache_observed_input_tokens: totals.cache_observed_input_tokens || undefined,
            credits: totals.credits || undefined,
            cost_cny: totals.cost_cny || undefined,
            usage_precision: usagePrecision || undefined,
            ...metadata,
            ...prioritySubsetOf(totals),
            conversation_count: totals.conversation_count,
          }),
        );
        pendingStamps.push([bucket, "queuedKey", key]);
      }
      continue;
    }

    if (!unknownBucket?.totals) continue;
    let outputModel = DEFAULT_MODEL;
    if (group.source === "every-code") {
      const aligned = findNearestCodexModel(group.hourStart, codexDominants);
      if (aligned) outputModel = aligned;
    }
    const nextAligned = outputModel !== DEFAULT_MODEL ? outputModel : null;
    if (alignedModel && alignedModel !== nextAligned) {
      toAppend.push(
        JSON.stringify({
          source: group.source,
          model: alignedModel,
          hour_start: group.hourStart,
          input_tokens: zeroTotals.input_tokens,
          cached_input_tokens: zeroTotals.cached_input_tokens,
          cache_creation_input_tokens: zeroTotals.cache_creation_input_tokens,
          output_tokens: zeroTotals.output_tokens,
          reasoning_output_tokens: zeroTotals.reasoning_output_tokens,
          total_tokens: zeroTotals.total_tokens,
          billable_total_tokens: zeroTotals.billable_total_tokens,
          total_cost_usd: zeroTotals.total_cost_usd,
          conversation_count: zeroTotals.conversation_count,
        }),
      );
    }
    if (
      !alignedModel &&
      nextAligned &&
      unknownBucket.queuedKey &&
      unknownBucket.queuedKey !== zeroKey
    ) {
      if (unknownBucket.retractedUnknownKey !== zeroKey) {
        toAppend.push(
          JSON.stringify({
            source: group.source,
            model: DEFAULT_MODEL,
            hour_start: group.hourStart,
            input_tokens: zeroTotals.input_tokens,
            cached_input_tokens: zeroTotals.cached_input_tokens,
            cache_creation_input_tokens: zeroTotals.cache_creation_input_tokens,
            output_tokens: zeroTotals.output_tokens,
            reasoning_output_tokens: zeroTotals.reasoning_output_tokens,
            total_tokens: zeroTotals.total_tokens,
            billable_total_tokens: zeroTotals.billable_total_tokens,
            total_cost_usd: zeroTotals.total_cost_usd,
            conversation_count: zeroTotals.conversation_count,
          }),
        );
        pendingStamps.push([unknownBucket, "retractedUnknownKey", zeroKey]);
      }
    }
    pendingStamps.push([unknownBucket, "alignedModel", nextAligned]);
    const usagePrecision = unknownBucket.usage_precision || null;
    const metadata = antigravityQueueMetadata(group.source, unknownBucket);
    const precisionKey = usagePrecision
      ? `${totalsKey(unknownBucket.totals)}|${usagePrecision}`
      : totalsKey(unknownBucket.totals);
    const key = metadata.usage_retracted ? `${precisionKey}|retracted` : precisionKey;
    const outputKey = outputModel === DEFAULT_MODEL ? key : `${key}|${outputModel}`;
    if (unknownBucket.queuedKey === outputKey) continue;
    toAppend.push(
      JSON.stringify({
        source: group.source,
        model: outputModel,
        hour_start: group.hourStart,
        input_tokens: unknownBucket.totals.input_tokens,
        cached_input_tokens: unknownBucket.totals.cached_input_tokens,
        cache_creation_input_tokens: unknownBucket.totals.cache_creation_input_tokens,
        output_tokens: unknownBucket.totals.output_tokens,
        reasoning_output_tokens: unknownBucket.totals.reasoning_output_tokens,
        total_tokens: unknownBucket.totals.total_tokens,
        billable_total_tokens: unknownBucket.totals.billable_total_tokens ?? unknownBucket.totals.total_tokens,
        total_cost_usd: unknownBucket.totals.total_cost_usd || 0,
        usage_precision: usagePrecision || undefined,
        ...metadata,
        ...prioritySubsetOf(unknownBucket.totals),
        conversation_count: unknownBucket.totals.conversation_count,
      }),
    );
    pendingStamps.push([unknownBucket, "queuedKey", outputKey]);
  }

  if (legacyGroups.size > 0) {
    const grouped = new Map();
    for (const [key, bucket] of Object.entries(hourlyState.buckets || {})) {
      if (!bucket || !bucket.totals) continue;
      const parsed = parseBucketKey(key);
      const hourStart = parsed.hourStart;
      if (!hourStart) continue;
      const groupKey = groupBucketKey(parsed.source, hourStart);
      if (!legacyGroups.has(groupKey)) continue;

      let group = grouped.get(groupKey);
      if (!group) {
        group = {
          source: normalizeSourceInput(parsed.source) || DEFAULT_SOURCE,
          hourStart,
          models: new Set(),
          totals: initTotals(),
        };
        grouped.set(groupKey, group);
      }
      group.models.add(parsed.model || DEFAULT_MODEL);
      addTotals(group.totals, bucket.totals);
    }

    for (const group of grouped.values()) {
      const model = group.models.size === 1 ? [...group.models][0] : DEFAULT_MODEL;
      const key = totalsKey(group.totals);
      const groupKey = groupBucketKey(group.source, group.hourStart);
      if (groupQueued[groupKey] === key) continue;
      toAppend.push(
        JSON.stringify({
          source: group.source,
          model,
          hour_start: group.hourStart,
          input_tokens: group.totals.input_tokens,
          cached_input_tokens: group.totals.cached_input_tokens,
          cache_creation_input_tokens: group.totals.cache_creation_input_tokens,
          output_tokens: group.totals.output_tokens,
          reasoning_output_tokens: group.totals.reasoning_output_tokens,
          total_tokens: group.totals.total_tokens,
          billable_total_tokens: group.totals.billable_total_tokens ?? group.totals.total_tokens,
          total_cost_usd: group.totals.total_cost_usd || 0,
          ...prioritySubsetOf(group.totals),
          conversation_count: group.totals.conversation_count,
        }),
      );
      pendingStamps.push([groupQueued, groupKey, key]);
    }
  }

  if (toAppend.length > 0) {
    await fs.appendFile(queuePath, toAppend.join("\n") + "\n", "utf8");
  }

  // P0-3（审计 2026-10-25）：行已 appendFile 成功才把 queuedKey 等状态写回——
  // 失败时保持旧值，下一轮重发同一批行（读取侧按 key 幂等去重，重发无害）；
  // 旧顺序「先打戳后落盘」会让这批行在下次 sync 因 queuedKey 相同被永久跳过。
  for (const [target, prop, value] of pendingStamps) {
    if (target) target[prop] = value;
  }
  hourlyState.groupQueued = groupQueued;

  return toAppend.length;
}

async function enqueueTouchedProjectBuckets({
  projectQueuePath,
  projectState,
  projectTouchedBuckets,
}) {
  if (
    !projectQueuePath ||
    !projectState ||
    !projectTouchedBuckets ||
    projectTouchedBuckets.size === 0
  )
    return 0;

  await ensureDir(path.dirname(projectQueuePath));

  const toAppend = [];
  const pendingStamps = [];
  for (const key of projectTouchedBuckets) {
    const bucket = projectState.buckets[key];
    if (!bucket || !bucket.totals) continue;
    const totals = bucket.totals;
    const queuedKey = totalsKey(totals);
    if (bucket.queuedKey === queuedKey) continue;
    const projectRef = typeof bucket.project_ref === "string" ? bucket.project_ref : null;
    const projectKey = typeof bucket.project_key === "string" ? bucket.project_key : null;
    if (!projectRef || !projectKey) continue;

    toAppend.push(
      JSON.stringify({
        project_ref: projectRef,
        project_key: projectKey,
        source: bucket.source,
        hour_start: bucket.hour_start,
        input_tokens: totals.input_tokens,
        cached_input_tokens: totals.cached_input_tokens,
        cache_creation_input_tokens: totals.cache_creation_input_tokens,
        output_tokens: totals.output_tokens,
        reasoning_output_tokens: totals.reasoning_output_tokens,
        total_tokens: totals.total_tokens,
        billable_total_tokens: totals.billable_total_tokens ?? totals.total_tokens,
        total_cost_usd: totals.total_cost_usd || 0,
        conversation_count: totals.conversation_count,
      }),
    );
    pendingStamps.push([bucket, "queuedKey", queuedKey]);
  }

  if (toAppend.length > 0) {
    await fs.appendFile(projectQueuePath, toAppend.join("\n") + "\n", "utf8");
  }

  // P0-3：同主队列——append 成功后才打 queuedKey，失败整段重发。
  for (const [target, prop, value] of pendingStamps) {
    if (target) target[prop] = value;
  }

  return toAppend.length;
}

function pickDominantModel(buckets) {
  let dominantModel = null;
  let dominantTotal = -1;
  for (const [model, bucket] of buckets.entries()) {
    if (model === DEFAULT_MODEL) continue;
    const total = Number(bucket?.totals?.total_tokens || 0);
    if (
      dominantModel == null ||
      total > dominantTotal ||
      (total === dominantTotal && model < dominantModel)
    ) {
      dominantModel = model;
      dominantTotal = total;
    }
  }
  return dominantModel;
}

function collectCodexDominantModels(hourlyState) {
  const grouped = new Map();
  for (const [key, bucket] of Object.entries(hourlyState.buckets || {})) {
    if (!bucket || !bucket.totals) continue;
    const parsed = parseBucketKey(key);
    const hourStart = parsed.hourStart;
    if (!hourStart) continue;
    const source = normalizeSourceInput(parsed.source) || DEFAULT_SOURCE;
    if (source !== DEFAULT_SOURCE) continue;
    const model = normalizeModelInput(parsed.model) || DEFAULT_MODEL;
    if (model === DEFAULT_MODEL) continue;

    let models = grouped.get(hourStart);
    if (!models) {
      models = new Map();
      grouped.set(hourStart, models);
    }
    const total = Number(bucket.totals.total_tokens || 0);
    models.set(model, (models.get(model) || 0) + total);
  }

  const dominants = [];
  for (const [hourStart, models] of grouped.entries()) {
    let dominantModel = null;
    let dominantTotal = -1;
    for (const [model, total] of models.entries()) {
      if (
        dominantModel == null ||
        total > dominantTotal ||
        (total === dominantTotal && model < dominantModel)
      ) {
        dominantModel = model;
        dominantTotal = total;
      }
    }
    if (dominantModel) {
      dominants.push({ hourStart, model: dominantModel });
    }
  }

  return dominants;
}

function findNearestCodexModel(hourStart, dominants) {
  if (!hourStart || !dominants || dominants.length === 0) return null;
  const target = Date.parse(hourStart);
  if (!Number.isFinite(target)) return null;

  let best = null;
  for (const entry of dominants) {
    const candidate = Date.parse(entry.hourStart);
    if (!Number.isFinite(candidate)) continue;
    const diff = Math.abs(candidate - target);
    if (!best || diff < best.diff || (diff === best.diff && candidate < best.time)) {
      best = { diff, time: candidate, model: entry.model };
    }
  }

  return best ? best.model : null;
}

function normalizeHourlyState(raw) {
  const state = raw && typeof raw === "object" ? raw : {};
  const version = Number(state.version || 1);
  const rawBuckets = state.buckets && typeof state.buckets === "object" ? state.buckets : {};
  const buckets = {};
  const existingGroupQueued =
    state.groupQueued && typeof state.groupQueued === "object" ? state.groupQueued : {};
  const modelAttributionPolicy = Object.fromEntries(
    Object.entries(state.modelAttributionPolicy || {})
      .filter(([, policy]) => policy === "observed"),
  );

  if (!Number.isFinite(version) || version < 2) {
    const groupQueued = { ...existingGroupQueued };
    for (const [key, value] of Object.entries(rawBuckets)) {
      const parsed = parseBucketKey(key);
      const hourStart = parsed.hourStart;
      if (!hourStart) continue;
      const source = normalizeSourceInput(parsed.source) || DEFAULT_SOURCE;
      // Older repairs persisted model-aware keys without a schema version.
      // Preserve them before v1 normalization can collapse sibling models into
      // unknown; preserveCodexModelBuckets needs the original attribution (#927).
      const firstSeparator = key.indexOf(BUCKET_SEPARATOR);
      const hasModel = firstSeparator > 0 && key.indexOf(BUCKET_SEPARATOR, firstSeparator + 1) > 0;
      if (hasModel) {
        buckets[bucketKey(source, parsed.model, hourStart)] = value;
        continue;
      }
      const normalizedKey = bucketKey(source, DEFAULT_MODEL, hourStart);
      buckets[normalizedKey] = value;
      if (value?.queuedKey) {
        groupQueued[groupBucketKey(source, hourStart)] = value.queuedKey;
      }
    }
    return {
      version: 3,
      buckets,
      groupQueued,
      modelAttributionPolicy,
      updatedAt: typeof state.updatedAt === "string" ? state.updatedAt : null,
    };
  }

  for (const [key, value] of Object.entries(rawBuckets)) {
    const parsed = parseBucketKey(key);
    const hourStart = parsed.hourStart;
    if (!hourStart) continue;
    const normalizedKey = bucketKey(parsed.source, parsed.model, hourStart);
    buckets[normalizedKey] = value;
  }

  return {
    version: 3,
    buckets,
    groupQueued: version >= 3 ? existingGroupQueued : {},
    modelAttributionPolicy,
    updatedAt: typeof state.updatedAt === "string" ? state.updatedAt : null,
  };
}

function normalizeProjectState(raw) {
  const state = raw && typeof raw === "object" ? raw : {};
  const rawBuckets = state.buckets && typeof state.buckets === "object" ? state.buckets : {};
  const buckets = {};
  const rawProjects = state.projects && typeof state.projects === "object" ? state.projects : {};
  const projects = {};

  for (const [key, value] of Object.entries(rawBuckets)) {
    if (!key) continue;
    buckets[key] = value;
  }

  for (const [key, value] of Object.entries(rawProjects)) {
    if (!key || !value || typeof value !== "object") continue;
    projects[key] = { ...value };
  }

  return {
    version: 2,
    buckets,
    projects,
    updatedAt: typeof state.updatedAt === "string" ? state.updatedAt : null,
  };
}

function normalizeOpencodeState(raw) {
  const state = raw && typeof raw === "object" ? raw : {};
  const messages = state.messages && typeof state.messages === "object" ? state.messages : {};
  return {
    messages,
    dbCursor: state.dbCursor && typeof state.dbCursor === "object" ? state.dbCursor : null,
    updatedAt: typeof state.updatedAt === "string" ? state.updatedAt : null,
  };
}

function normalizeQoderState(raw) {
  const state = raw && typeof raw === "object" ? raw : {};
  const messages = state.messages && typeof state.messages === "object" ? state.messages : {};
  return {
    messages,
    updatedAt: typeof state.updatedAt === "string" ? state.updatedAt : null,
  };
}

function normalizeMessageKeyPart(value) {
  if (typeof value !== "string") return "";
  return value.trim();
}

function deriveOpencodeMessageKey(msg, fallback) {
  const sessionId = normalizeMessageKeyPart(msg?.sessionID || msg?.sessionId || msg?.session_id);
  const messageId = normalizeMessageKeyPart(msg?.id || msg?.messageID || msg?.messageId);
  if (sessionId && messageId) return `${sessionId}|${messageId}`;
  return fallback;
}

// ── OpenCode fork-copy dedup (issue #426) ──────────────────────────────────
//
// `Session.fork` copies every parent message up to the fork point into a BRAND
// NEW session. Verified against the shipped opencode binary: the copy is
// `{ ...parentMessage.info, sessionID: newSession.id, id: newMessageId }` — so
// `time.created`, `time.completed`, `modelID`, `providerID` and the entire
// `tokens` payload survive verbatim and only the two identity fields change.
// The forked session is created WITHOUT a parentID (confirmed empirically:
// POST /session/:id/fork returns parentID=null), so the copies cannot be linked
// to their origin by ancestry — content is the only available discriminator.
// Because our dedup key is `sessionID|messageID`, every copied prefix used to be
// counted a second time (a real fork of a 170-message session re-added 20.3M
// tokens; the reporter measured ~2.0B across ~20 forks).
//
// The fingerprint is deliberately narrow — issue #187 is the standing reminder
// that a loose dedup predicate deletes real usage. A collision requires the SAME
// millisecond for BOTH created and completed, byte-equal values in all five
// token columns, the same model, the same provider AND the same source. On top
// of that we only ever drop a match that lives in a DIFFERENT session, since
// forking always mints a new one — two turns inside one session are never
// treated as copies of each other.
function deriveOpencodeMessageFingerprint({ msg, totals, source }) {
  if (!totals || isAllZeroUsage(totals)) return null;
  const created = coerceEpochMs(msg?.time?.created) || 0;
  const completed = coerceEpochMs(msg?.time?.completed) || 0;
  if (!created && !completed) return null;
  // v1 keeps flat modelID/providerID strings; v2 nests them in
  // `model: { id, providerID }` — normalize both (see normalizeOpencodeModelFields).
  const { modelId, providerId } = normalizeOpencodeModelFields(msg);
  const model = modelId || DEFAULT_MODEL;
  const provider = providerId;
  const raw = [
    normalizeSourceInput(source) || "opencode",
    created,
    completed,
    totals.input_tokens,
    totals.output_tokens,
    totals.cached_input_tokens,
    totals.cache_creation_input_tokens,
    totals.reasoning_output_tokens,
    model,
    provider,
  ].join("\u0000");
  // Hashed rather than stored raw: the fingerprint is persisted per message in
  // cursors.json, and heavy OpenCode users carry tens of thousands of entries.
  return crypto.createHash("sha256").update(raw).digest("base64url").slice(0, 22);
}

// `fingerprint -> Set<messageKey>` for counted messages in this cursor namespace.
// Same-session duplicates are all retained as owners; the first session remains
// canonical for cross-session fork copies. Tombstoned copies never claim ownership.
function buildOpencodeFingerprintIndex(messageIndex, wantedFingerprints = null) {
  const byFingerprint = new Map();
  if (!messageIndex || typeof messageIndex !== "object") return byFingerprint;
  for (const key in messageIndex) {
    const entry = messageIndex[key];
    if (entry?.dedupedForkCopy === true) continue;
    const fingerprint = entry && typeof entry.fingerprint === "string" ? entry.fingerprint : null;
    if (fingerprint && (!wantedFingerprints || wantedFingerprints.has(fingerprint))) {
      if (!byFingerprint.has(fingerprint)) byFingerprint.set(fingerprint, new Set());
      byFingerprint.get(fingerprint).add(key);
    }
  }
  return byFingerprint;
}

function opencodeMessageKeySession(messageKey) {
  if (typeof messageKey !== "string") return null;
  const idx = messageKey.indexOf("|");
  return idx > 0 ? messageKey.slice(0, idx) : null;
}

// True only when an already-counted message in ANOTHER session carries the exact
// same fingerprint — i.e. this row is a fork copy. Keys without a resolvable
// session (the JSON reader's file-path fallback) never dedup: unproven identity
// must not delete usage.
function isOpencodeForkCopy(fingerprintIndex, fingerprint, messageKey) {
  if (!fingerprint || !fingerprintIndex) return false;
  const owners = fingerprintIndex.get(fingerprint);
  if (!owners) return false;
  const session = opencodeMessageKeySession(messageKey);
  if (!session) return false;
  let hasCrossSessionOwner = false;
  for (const owner of owners instanceof Set ? owners : [owners]) {
    const ownerSession = opencodeMessageKeySession(owner);
    if (!ownerSession) continue;
    if (owner === messageKey) return false;
    if (ownerSession !== session) hasCrossSessionOwner = true;
  }
  return hasCrossSessionOwner;
}

function normalizeOpencodeAttribution(raw) {
  if (typeof raw === "string") {
    const [bucketStart = "", model = "", projectKey = "", projectRef = ""] = raw.split("\t");
    if (!bucketStart || !model) return null;
    return {
      bucketStart,
      model,
      projectKey: projectKey || null,
      projectRef: projectRef || null,
    };
  }
  if (!raw || typeof raw !== "object") return null;
  const bucketStart = typeof raw.bucketStart === "string" ? raw.bucketStart : "";
  const model = typeof raw.model === "string" ? raw.model : "";
  if (!bucketStart || !model) return null;
  return {
    bucketStart,
    model,
    projectKey: typeof raw.projectKey === "string" ? raw.projectKey : null,
    projectRef: typeof raw.projectRef === "string" ? raw.projectRef : null,
  };
}

function encodeOpencodeAttribution(raw) {
  const attribution = normalizeOpencodeAttribution(raw);
  if (!attribution) return null;
  return [
    attribution.bucketStart,
    attribution.model,
    attribution.projectKey || "",
    attribution.projectRef || "",
  ].join("\t");
}

function sameOpencodeAttribution(a, b) {
  const left = normalizeOpencodeAttribution(a);
  const right = normalizeOpencodeAttribution(b);
  if (!left || !right) return left === right;
  return (
    left.bucketStart === right.bucketStart &&
    left.model === right.model &&
    left.projectKey === right.projectKey &&
    left.projectRef === right.projectRef
  );
}

// Persist a message's snapshot + fingerprint and claim the fingerprint for it.
// Writes only when something actually changed so a steady-state sync leaves the
// cursor untouched. A falsy `fingerprint` means "unknown" and preserves whatever
// the entry already carried; a new one releases the old claim so a stale
// mid-stream snapshot cannot shadow an unrelated message later.
function recordOpencodeMessage({
  messageIndex,
  fingerprintIndex,
  messageKey,
  totals,
  fingerprint,
  attribution,
  dedupedForkCopy = false,
}) {
  if (!messageIndex || !messageKey) return;
  const prev = messageIndex[messageKey];
  const prevTotals = prev && typeof prev.lastTotals === "object" ? prev.lastTotals : null;
  const prevFingerprint = prev && typeof prev.fingerprint === "string" ? prev.fingerprint : null;
  const nextFingerprint = fingerprint || prevFingerprint;
  const prevAttribution = normalizeOpencodeAttribution(prev?.attribution);
  const nextAttribution = normalizeOpencodeAttribution(attribution) || prevAttribution;
  const prevDeduped = prev?.dedupedForkCopy === true;
  if (
    sameGeminiTotals(totals, prevTotals) &&
    prevFingerprint === nextFingerprint &&
    sameOpencodeAttribution(prevAttribution, nextAttribution) &&
    prevDeduped === Boolean(dedupedForkCopy)
  ) return;

  if (
    fingerprintIndex &&
    prevFingerprint &&
    (prevFingerprint !== nextFingerprint || dedupedForkCopy)
  ) {
    const owners = fingerprintIndex.get(prevFingerprint);
    if (owners instanceof Set) {
      owners.delete(messageKey);
      if (owners.size === 0) fingerprintIndex.delete(prevFingerprint);
    } else if (owners === messageKey) {
      fingerprintIndex.delete(prevFingerprint);
    }
  }
  const entry = { lastTotals: totals, updatedAt: new Date().toISOString() };
  if (nextFingerprint) entry.fingerprint = nextFingerprint;
  if (nextAttribution) entry.attribution = encodeOpencodeAttribution(nextAttribution);
  if (dedupedForkCopy) entry.dedupedForkCopy = true;
  messageIndex[messageKey] = entry;
  if (fingerprintIndex && nextFingerprint && !dedupedForkCopy) {
    if (!fingerprintIndex.has(nextFingerprint)) {
      fingerprintIndex.set(nextFingerprint, new Set());
    }
    const owners = fingerprintIndex.get(nextFingerprint);
    if (owners instanceof Set) owners.add(messageKey);
  }
}

function subtractCountedOpencodeMessage({
  attribution,
  totals,
  source,
  hourlyState,
  touchedBuckets,
  projectState,
  projectTouchedBuckets,
}) {
  const countedAt = normalizeOpencodeAttribution(attribution);
  if (!countedAt) return false;
  const counted = { ...totals, conversation_count: 1 };
  const bucket = getHourlyBucket(
    hourlyState,
    source,
    countedAt.model,
    countedAt.bucketStart,
  );
  subtractTotals(bucket.totals, counted);
  touchedBuckets.add(bucketKey(source, countedAt.model, countedAt.bucketStart));
  if (countedAt.projectKey && projectState && projectTouchedBuckets) {
    const projectBucket = getProjectBucket(
      projectState,
      countedAt.projectKey,
      source,
      countedAt.bucketStart,
      countedAt.projectRef,
    );
    subtractTotals(projectBucket.totals, counted);
    projectTouchedBuckets.add(
      projectBucketKey(countedAt.projectKey, source, countedAt.bucketStart),
    );
  }
  return true;
}

function repairCountedOpencodeForkCopy({
  msg,
  attribution,
  totals,
  source,
  hourlyState,
  touchedBuckets,
  projectState,
  projectTouchedBuckets,
  projectRef,
  projectKey,
}) {
  let countedAt = normalizeOpencodeAttribution(attribution);
  if (!countedAt) {
    const timestampMs = coerceEpochMs(msg?.time?.completed) || coerceEpochMs(msg?.time?.created);
    if (!timestampMs) return false;
    const bucketStart = toUtcHalfHourStart(new Date(timestampMs).toISOString());
    if (!bucketStart) return false;
    const { modelId: repairModelId } = normalizeOpencodeModelFields(msg);
    countedAt = {
      bucketStart,
      model: repairModelId || DEFAULT_MODEL,
      projectKey,
      projectRef,
    };
  }
  return subtractCountedOpencodeMessage({
    attribution: countedAt,
    totals,
    source,
    hourlyState,
    touchedBuckets,
    projectState,
    projectTouchedBuckets,
  });
}

function rolloutDateFromPath(filePath) {
  const match = path.basename(String(filePath || "")).match(/^rollout-(\d{4}-\d{2}-\d{2})T/);
  return match ? match[1] : null;
}

function normalizeIsoDate(value) {
  const raw = typeof value === "string" ? value.trim() : "";
  const match = raw.match(/^(\d{4}-\d{2}-\d{2})/);
  return match ? match[1] : null;
}

// Max inter-row gap (ms) still treated as part of a forked rollout's replay
// burst. Empirically the replay flush spaces rows sub-ms to a few ms apart while
// genuine live turns arrive ≥~4.6s apart and the replay→live break is ≥11s, so
// any value in the ~0.25–2s band separates them with a wide margin; 500ms biases
// toward the low end because merging a real fast turn (under-count) is worse than
// leaving a slow replay counted (bounded over-count). See the skip site in
// parseRolloutFile. (issue #169 follow-up.)
const FORK_REPLAY_GAP_MS = 500;

function isForkedReplayToken({ isForkedRollout, rolloutDate, currentDate }) {
  return Boolean(isForkedRollout && rolloutDate && currentDate && currentDate < rolloutDate);
}

// OpenCode v1 stores the model as flat strings on every assistant message
// (`modelID`, `providerID`), while OpenCode v2 (the `opencode2` beta, which
// moved messages into the `session_message` table) nests them inside a single
// object: `model: { id, providerID, variant }`. Some forks also wrote a plain
// string into `model`. Resolve both shapes to { modelId, providerId } so
// bucket keys and fork fingerprints stay identical across versions.
function normalizeOpencodeModelFields(msg) {
  const directModel =
    normalizeModelInput(msg?.modelID) ||
    normalizeModelInput(typeof msg?.model === "string" ? msg.model : null) ||
    normalizeModelInput(msg?.modelId);
  if (directModel) {
    return {
      modelId: directModel,
      providerId: normalizeMessageKeyPart(msg?.providerID || msg?.provider || msg?.providerId),
    };
  }
  const nested = msg?.model;
  if (nested && typeof nested === "object") {
    return {
      modelId: normalizeModelInput(nested.id),
      providerId: normalizeMessageKeyPart(nested.providerID),
    };
  }
  return { modelId: null, providerId: "" };
}

async function resolveProjectMetaForPath(startDir, cache) {
  if (!startDir || typeof startDir !== "string") return null;
  if (cache && cache.has(startDir)) return cache.get(startDir);

  if (startDir.includes(CLAUDE_MEM_OBSERVER_PATH_SEGMENT)) {
    const meta = { projectRef: CLAUDE_MEM_OBSERVER_PROJECT_REF, repoRoot: startDir };
    if (cache) cache.set(startDir, meta);
    return meta;
  }

  const visited = [];
  let current = startDir;
  const root = path.parse(startDir).root;
  while (current) {
    // macOS TCC guard — the scanner-side twin lives in git-outcomes.js. The
    // first filesystem touch inside ~/Documents et al. raises a consent
    // dialog, and ad-hoc signing resets that consent on every update, so the
    // project-discovery walk must refuse these directories outright instead
    // of stat-ing for .git/config on the way up (owner report 2026-11-25:
    // "TokenTracker-plus.app 想访问「文稿」文件夹中的文件" fired right after
    // every reinstall, because recorded sessions pointed into ~/Documents).
    // Pure string check — zero filesystem access. The same
    // TOKENTRACKER_GIT_ATTRIBUTION_PROTECTED_DIRS flag opts back in.
    if (isTccProtectedPath(current)) return null;
    if (cache && cache.has(current)) {
      const cached = cache.get(current);
      for (const entry of visited) cache.set(entry, cached);
      return cached;
    }
    visited.push(current);

    const configPath = await resolveGitConfigPath(current);
    if (configPath) {
      const configStat = await fs.stat(configPath).catch(() => null);
      const remoteUrl = await readGitRemoteUrl(configPath);
      const projectRef = canonicalizeProjectRef(remoteUrl);
      const meta = {
        projectRef: projectRef || null,
        repoRoot: current,
        configPath,
        configMtimeMs:
          configStat && Number.isFinite(configStat.mtimeMs) ? configStat.mtimeMs : null,
        configSize: configStat && Number.isFinite(configStat.size) ? configStat.size : null,
      };
      if (cache) {
        for (const entry of visited) cache.set(entry, meta);
      }
      return meta;
    }

    if (current === root) break;
    const parent = path.dirname(current);
    if (!parent || parent === current) break;
    current = parent;
  }

  if (cache) {
    for (const entry of visited) cache.set(entry, null);
  }
  return null;
}

function addProjectFileContext(contexts, projectContext) {
  if (!Array.isArray(contexts) || !projectContext || typeof projectContext !== "object") return;
  const configPath =
    typeof projectContext.configPath === "string" && projectContext.configPath
      ? projectContext.configPath
      : null;
  if (!configPath) return;
  contexts.push(projectContext);
}

function buildProjectFileContext(projectContexts, checkedAtMs = Date.now()) {
  const contexts = Array.isArray(projectContexts)
    ? projectContexts
    : projectContexts && typeof projectContexts === "object"
      ? [projectContexts]
      : [];
  const seen = new Set();
  const configs = [];
  for (const context of contexts) {
    const configPath =
      typeof context?.configPath === "string" && context.configPath ? context.configPath : null;
    if (!configPath || seen.has(configPath)) continue;
    seen.add(configPath);
    configs.push({
      configPath,
      configMtimeMs: Number.isFinite(context.configMtimeMs) ? context.configMtimeMs : null,
      configSize: Number.isFinite(context.configSize) ? context.configSize : null,
    });
  }
  if (configs.length === 0) return { absent: true, checkedAtMs };
  if (configs.length > 1) return { configs };
  const [config] = configs;
  return {
    ...config,
    configs,
  };
}

async function isProjectFileContextFresh(projectFileContext, options = {}) {
  if (!projectFileContext || typeof projectFileContext !== "object") return false;
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const absentTtlMs = Number.isFinite(options.absentTtlMs)
    ? options.absentTtlMs
    : PROJECT_ABSENT_CONTEXT_RESCAN_MS;
  const freshnessCache =
    options.freshnessCache && typeof options.freshnessCache === "object"
      ? options.freshnessCache
      : null;
  if (projectFileContext.absent === true) {
    const checkedAtMs = Number(projectFileContext.checkedAtMs);
    return Number.isFinite(checkedAtMs) && checkedAtMs > 0 && nowMs - checkedAtMs < absentTtlMs;
  }
  if (Array.isArray(projectFileContext.configs)) {
    if (projectFileContext.configs.length === 0) return false;
    for (const config of projectFileContext.configs) {
      if (!(await isSingleProjectConfigFresh(config, freshnessCache))) return false;
    }
    return true;
  }
  return isSingleProjectConfigFresh(projectFileContext, freshnessCache);
}

async function isSingleProjectConfigFresh(projectFileContext, freshnessCache = null) {
  const configPath =
    typeof projectFileContext.configPath === "string" ? projectFileContext.configPath : null;
  if (!configPath) return false;
  // Same TCC guard: configPaths persisted before the guard existed (cursors.json
  // still carries ~/Documents entries on machines whose sessions ran there)
  // must never be stat'd again — report the context stale so discovery
  // re-derives it, and the walk in resolveProjectMetaForPath now refuses
  // protected directories, so the re-derivation touches nothing protected.
  if (isTccProtectedPath(configPath)) return false;
  let st;
  if (freshnessCache && freshnessCache.has(configPath)) {
    st = freshnessCache.get(configPath);
  } else {
    st = await fs.stat(configPath).catch(() => null);
    if (freshnessCache) freshnessCache.set(configPath, st);
  }
  if (!st || !st.isFile()) return false;
  return (
    st.mtimeMs === projectFileContext.configMtimeMs &&
    st.size === projectFileContext.configSize
  );
}

function hashRepoRoot(repoRoot) {
  return crypto.createHash("sha256").update(String(repoRoot)).digest("hex");
}

function deriveProjectKeyFromRef(projectRef) {
  if (typeof projectRef !== "string") return null;
  try {
    const parsed = new URL(projectRef);
    const segments = parsed.pathname.split("/").filter(Boolean);
    if (segments.length < 2) return null;
    // GitHub paths are always owner/repo, but GitLab supports nested groups
    // (group/subgroup/.../repo). Preserve the full path so nested-group repos
    // don't collapse to the first two segments.
    return segments.join("/");
  } catch (_e) {
    return null;
  }
}

async function defaultPublicRepoResolver({ projectRef, repoRoot }) {
  const repoRootHash = repoRoot ? hashRepoRoot(repoRoot) : null;
  const projectKey = deriveProjectKeyFromRef(projectRef);
  if (!projectKey) {
    return {
      status: "blocked",
      projectKey: null,
      projectRef: projectRef || null,
      repoRootHash,
      reason: projectRef ? "unparseable_ref" : "missing_ref",
    };
  }
  return {
    status: "public_verified",
    projectKey,
    projectRef,
    repoRootHash,
  };
}

function recordProjectMeta(projectState, meta) {
  if (!projectState || !meta || typeof meta !== "object") return;
  const repoRootHash = typeof meta.repoRootHash === "string" ? meta.repoRootHash : null;
  let projectKey = typeof meta.projectKey === "string" ? meta.projectKey : null;
  if (
    !projectKey &&
    repoRootHash &&
    projectState.projects &&
    typeof projectState.projects === "object"
  ) {
    for (const [key, entry] of Object.entries(projectState.projects)) {
      if (entry && entry.repo_root_hash === repoRootHash) {
        projectKey = key;
        break;
      }
    }
  }
  if (!projectKey) return;
  if (!projectState.projects || typeof projectState.projects !== "object") {
    projectState.projects = {};
  }
  const prev = projectState.projects[projectKey] || {};
  const status = typeof meta.status === "string" ? meta.status : null;
  const projectRef = typeof meta.projectRef === "string" ? meta.projectRef : null;
  const next = {
    ...prev,
    project_ref: projectRef || prev.project_ref || null,
    status: status || prev.status || null,
    repo_root_hash: repoRootHash || prev.repo_root_hash || null,
    updated_at: new Date().toISOString(),
  };
  if (status === "blocked" && prev.status !== "blocked") {
    next.purge_pending = true;
  } else if (status && status !== "blocked") {
    next.purge_pending = false;
  }
  projectState.projects[projectKey] = next;
}

function antigravityProjectAssignmentChanged(previous, projectContext) {
  const projectKey = projectContext?.projectKey || null;
  const projectRef = projectContext?.projectRef || null;
  const priorProjectKeys = new Set(
    Object.values(previous?.contributions || {})
      .map((contribution) => contribution?.projectKey)
      .filter((value) => typeof value === "string" && value.length > 0),
  );
  if (typeof previous?.projectKey === "string" && previous.projectKey) {
    priorProjectKeys.add(previous.projectKey);
  }
  const priorProjectRefs = new Set(
    Object.values(previous?.contributions || {})
      .map((contribution) => contribution?.projectRef)
      .filter((value) => typeof value === "string" && value.length > 0),
  );
  if (typeof previous?.projectRef === "string" && previous.projectRef) {
    priorProjectRefs.add(previous.projectRef);
  }
  return (
    priorProjectKeys.size !== (projectKey ? 1 : 0) ||
    (projectKey && !priorProjectKeys.has(projectKey)) ||
    priorProjectRefs.size !== (projectRef ? 1 : 0) ||
    (projectRef && !priorProjectRefs.has(projectRef)) ||
    (typeof previous?.projectStatus === "string" &&
      previous.projectStatus !== (projectContext?.status || null))
  );
}

async function resolveProjectContextForFile({
  filePath,
  projectMetaCache,
  publicRepoCache,
  publicRepoResolver,
  projectState,
}) {
  if (!filePath) return null;
  return resolveProjectContextForPath({
    startDir: path.dirname(filePath),
    projectMetaCache,
    publicRepoCache,
    publicRepoResolver,
    projectState,
  });
}

async function resolveProjectContextForPath({
  startDir,
  projectMetaCache,
  publicRepoCache,
  publicRepoResolver,
  projectState,
}) {
  if (!startDir) return null;
  const projectMeta = await resolveProjectMetaForPath(startDir, projectMetaCache);
  if (!projectMeta) return null;
  const resolver =
    typeof publicRepoResolver === "function" ? publicRepoResolver : defaultPublicRepoResolver;
  const meta = await resolver({
    projectRef: projectMeta.projectRef,
    repoRoot: projectMeta.repoRoot,
    cache: publicRepoCache,
  });
  const repoRootHash = projectMeta.repoRoot ? hashRepoRoot(projectMeta.repoRoot) : null;
  const normalized = {
    ...(meta || {}),
    projectRef: meta?.projectRef || projectMeta.projectRef,
    projectKey: meta?.projectKey || null,
    status: meta?.status || "blocked",
    repoRootHash: meta?.repoRootHash || repoRootHash,
    configPath: projectMeta.configPath || null,
    configMtimeMs: projectMeta.configMtimeMs ?? null,
    configSize: projectMeta.configSize ?? null,
  };
  recordProjectMeta(projectState, normalized);
  const configFields = {
    configPath: projectMeta.configPath || null,
    configMtimeMs: projectMeta.configMtimeMs ?? null,
    configSize: projectMeta.configSize ?? null,
  };
  if (normalized.status !== "public_verified") {
    return {
      projectRef: normalized.projectRef,
      projectKey: null,
      status: normalized.status,
      ...configFields,
    };
  }
  return {
    projectRef: normalized.projectRef,
    projectKey: normalized.projectKey,
    status: normalized.status,
    ...configFields,
  };
}

// Claude Code session files log the launch cwd on message lines (top-level
// "cwd" field) — unlike the file's on-disk location under
// ~/.claude/projects/<dash-encoded-cwd>/, which is not itself inside the
// real project's git checkout and can never resolve a project via directory
// walk. The encoded name can't be decoded reliably either (dashes in the
// real path collide with the path-separator encoding), so read the real cwd
// from content instead. It's set once at session start and bounded scan is
// cheap since it's a top-level field on the first several lines.
const CLAUDE_CWD_SCAN_MAX_BYTES = 65536;

async function resolveClaudeFileCwd(filePath) {
  const stream = fssync.createReadStream(filePath, {
    encoding: "utf8",
    start: 0,
    end: CLAUDE_CWD_SCAN_MAX_BYTES,
  });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of rl) {
      if (!line || !line.includes('"cwd"')) continue;
      let obj;
      try {
        obj = JSON.parse(line);
      } catch (_e) {
        continue;
      }
      if (typeof obj?.cwd === "string" && obj.cwd.trim()) return obj.cwd.trim();
    }
  } finally {
    rl.close();
    stream.close?.();
  }
  return null;
}

async function resolveGitConfigPath(rootDir) {
  const gitPath = path.join(rootDir, ".git");
  const st = await fs.stat(gitPath).catch(() => null);
  if (!st) return null;
  if (st.isDirectory()) {
    const configPath = path.join(gitPath, "config");
    const cfg = await fs.stat(configPath).catch(() => null);
    return cfg && cfg.isFile() ? configPath : null;
  }
  if (st.isFile()) {
    const content = await fs.readFile(gitPath, "utf8").catch(() => "");
    const match = content.match(/gitdir:\s*(.+)/i);
    if (!match) return null;
    let gitDir = match[1].trim();
    if (!gitDir) return null;
    if (!path.isAbsolute(gitDir)) {
      gitDir = path.resolve(rootDir, gitDir);
    }
    const configPath = path.join(gitDir, "config");
    const cfg = await fs.stat(configPath).catch(() => null);
    if (cfg && cfg.isFile()) return configPath;

    const commonDirRaw = await fs.readFile(path.join(gitDir, "commondir"), "utf8").catch(() => "");
    const commonDirRel = commonDirRaw.trim();
    if (!commonDirRel) return null;
    let commonDir = commonDirRel;
    if (!path.isAbsolute(commonDir)) {
      commonDir = path.resolve(gitDir, commonDir);
    }
    const commonConfigPath = path.join(commonDir, "config");
    const commonCfg = await fs.stat(commonConfigPath).catch(() => null);
    return commonCfg && commonCfg.isFile() ? commonConfigPath : null;
  }
  return null;
}

async function readGitRemoteUrl(configPath) {
  const raw = await fs.readFile(configPath, "utf8").catch(() => "");
  if (!raw.trim()) return null;

  const remotes = new Map();
  let current = null;
  for (const line of raw.split(/\r?\n/)) {
    const sectionHeader = line.match(/^\s*\[[^\]]+\]\s*$/);
    if (sectionHeader) {
      const sectionMatch = line.match(/^\s*\[remote\s+"([^"]+)"\]\s*$/i);
      current = sectionMatch ? sectionMatch[1] : null;
      continue;
    }
    if (!current) continue;
    const urlMatch = line.match(/^\s*url\s*=\s*(.+)\s*$/i);
    if (urlMatch) {
      remotes.set(current, urlMatch[1].trim());
    }
  }

  if (remotes.has("origin")) return remotes.get("origin");
  const first = remotes.values().next();
  return first.done ? null : first.value;
}

function canonicalizeProjectRef(remoteUrl) {
  if (typeof remoteUrl !== "string") return null;
  let ref = remoteUrl.trim();
  if (!ref) return null;

  if (ref.startsWith("file://")) return null;
  if (path.isAbsolute(ref) || path.win32.isAbsolute(ref)) return null;

  const gitAtMatch = ref.match(/^git@([^:]+):(.+)$/i);
  if (gitAtMatch) {
    ref = `https://${gitAtMatch[1]}/${gitAtMatch[2]}`;
  } else if (ref.startsWith("ssh://")) {
    try {
      const parsed = new URL(ref);
      ref = `https://${parsed.hostname}${parsed.pathname}`;
    } catch (_e) {
      return null;
    }
  } else if (ref.startsWith("git://")) {
    ref = `https://${ref.slice("git://".length)}`;
  } else if (ref.startsWith("http://")) {
    ref = `https://${ref.slice("http://".length)}`;
  } else if (!ref.startsWith("https://")) {
    return null;
  }

  try {
    const parsed = new URL(ref);
    if (!parsed.hostname) return null;
    ref = `https://${parsed.hostname}${parsed.pathname}`;
  } catch (_e) {
    return null;
  }

  ref = ref.replace(/\.git$/i, "");
  ref = ref.replace(/\/+$/, "");
  return ref || null;
}

function normalizeGeminiTokens(tokens) {
  if (!tokens || typeof tokens !== "object") return null;
  const input = toNonNegativeInt(tokens.input);
  const cached = toNonNegativeInt(tokens.cached);
  const output = toNonNegativeInt(tokens.output);
  const tool = toNonNegativeInt(tokens.tool);
  const thoughts = toNonNegativeInt(tokens.thoughts);
  const reportedTotal = toNonNegativeInt(tokens.total);
  const computedTotal = input + cached + output + tool + thoughts;
  const total = Math.max(reportedTotal, computedTotal);

  return {
    input_tokens: input,
    cached_input_tokens: cached,
    cache_creation_input_tokens: 0,
    output_tokens: output + tool,
    reasoning_output_tokens: thoughts,
    total_tokens: total,
  };
}

function normalizeOpencodeTokens(tokens) {
  if (!tokens || typeof tokens !== "object") return null;
  const input = toNonNegativeInt(tokens.input);
  const output = toNonNegativeInt(tokens.output);
  const reasoning = toNonNegativeInt(tokens.reasoning);
  const cached = toNonNegativeInt(tokens.cache?.read);
  const cacheWrite = toNonNegativeInt(tokens.cache?.write);
  const total = input + output + reasoning + cached + cacheWrite;

  return {
    input_tokens: input,
    cached_input_tokens: cached,
    cache_creation_input_tokens: cacheWrite,
    output_tokens: output,
    reasoning_output_tokens: reasoning,
    total_tokens: total,
  };
}

function sameGeminiTotals(a, b) {
  if (!a || !b) return false;
  return (
    a.input_tokens === b.input_tokens &&
    a.cached_input_tokens === b.cached_input_tokens &&
    a.cache_creation_input_tokens === b.cache_creation_input_tokens &&
    a.output_tokens === b.output_tokens &&
    a.reasoning_output_tokens === b.reasoning_output_tokens &&
    a.total_tokens === b.total_tokens
  );
}

function diffGeminiTotals(current, previous) {
  if (!current || typeof current !== "object") return null;
  if (!previous || typeof previous !== "object") return current;
  if (sameGeminiTotals(current, previous)) return null;

  const totalReset = (current.total_tokens || 0) < (previous.total_tokens || 0);
  if (totalReset) return current;

  const delta = {
    input_tokens: Math.max(0, (current.input_tokens || 0) - (previous.input_tokens || 0)),
    cached_input_tokens: Math.max(
      0,
      (current.cached_input_tokens || 0) - (previous.cached_input_tokens || 0),
    ),
    cache_creation_input_tokens: Math.max(
      0,
      (current.cache_creation_input_tokens || 0) - (previous.cache_creation_input_tokens || 0),
    ),
    output_tokens: Math.max(0, (current.output_tokens || 0) - (previous.output_tokens || 0)),
    reasoning_output_tokens: Math.max(
      0,
      (current.reasoning_output_tokens || 0) - (previous.reasoning_output_tokens || 0),
    ),
    total_tokens: Math.max(0, (current.total_tokens || 0) - (previous.total_tokens || 0)),
  };

  return isAllZeroUsage(delta) ? null : delta;
}

// OpenCode rows are authoritative snapshots of one message and can be
// corrected downward or move tokens between cache/output columns. Signed
// deltas replace the prior contribution instead of treating a correction as a
// fresh cumulative reset. Gemini keeps its provider-specific reset behavior.
function diffOpencodeTotals(current, previous) {
  if (!current || typeof current !== "object") return null;
  if (!previous || typeof previous !== "object") return current;
  if (sameGeminiTotals(current, previous)) return null;

  const delta = {};
  for (const key of [
    "input_tokens",
    "cached_input_tokens",
    "cache_creation_input_tokens",
    "output_tokens",
    "reasoning_output_tokens",
    "total_tokens",
  ]) {
    delta[key] = Number(current[key] || 0) - Number(previous[key] || 0);
  }
  return isAllZeroUsage(delta) ? null : delta;
}

function extractTokenCount(obj) {
  const payload = obj?.payload;
  if (!payload) return null;
  if (payload.type === "token_count") {
    return { info: payload.info, timestamp: obj?.timestamp || null };
  }
  const msg = payload.msg;
  if (msg && msg.type === "token_count") {
    return { info: msg.info, timestamp: obj?.timestamp || null };
  }
  return null;
}

function normalizeUsage(u) {
  const out = {};
  for (const k of [
    "input_tokens",
    "cached_input_tokens",
    "cache_creation_input_tokens",
    "output_tokens",
    "reasoning_output_tokens",
    "total_tokens",
  ]) {
    const n = Number(u[k] || 0);
    out[k] = Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0;
  }
  // Codex rollouts (and Every Code, which shares the format) report
  // `input_tokens` as the TOTAL prompt, with `cached_input_tokens` as the
  // cached subset — i.e. the cached slice is INSIDE the input count. Our
  // queue schema (CLAUDE.md → Token Normalization Convention) stores
  // `input_tokens` as pure non-cached input and `cached_input_tokens`
  // separately. Without this subtraction the cost formula bills the cached
  // bytes twice: once at the full input rate and again at the cache_read
  // rate, producing ~6–7x cost inflation on cache-heavy Codex sessions
  // (verified against ccusage's per-day numbers on the same rollouts).
  // Preserve the reported total for compatibility with older Codex / Every
  // Code shapes where output_tokens can exclude reasoning or some component
  // fields are absent. The exact all-zero reset sentinel is rejected before
  // normalization by isCodexTotalOnlyResetSentinel().
  out.input_tokens = Math.max(0, out.input_tokens - out.cached_input_tokens);
  return out;
}

function isCodexTotalOnlyResetSentinel(lastUsage, totalUsage) {
  const componentTotal = (usage) => [
    usage?.input_tokens,
    usage?.cached_input_tokens,
    usage?.cache_creation_input_tokens ?? usage?.cache_write_input_tokens,
    usage?.output_tokens,
    usage?.reasoning_output_tokens,
  ].reduce((sum, value) => sum + Math.max(0, Number(value) || 0), 0);
  return Number(lastUsage?.total_tokens || 0) > 0
    && Number(totalUsage?.total_tokens || 0) === 0
    && componentTotal(lastUsage) === 0
    && componentTotal(totalUsage) === 0;
}

// Stable dedup key for one Claude jsonl entry. Anthropic's official protocol
// guarantees `message.id` is globally unique per response, so msgId alone is a
// valid dedup key. Older code required both msgId AND requestId, which short-
// circuited dedup entirely for jsonl entries where `requestId` is absent
// (DeepSeek/Kimi/Mimo/MiniMax anthropic-compatible endpoints don't return the
// `request-id` HTTP header, and Claude Code's sub-agent / thinking transport
// paths drop the field too). The short-circuit caused 1.6–3.7x overcounting on
// every affected provider — see issue #64. Both the composite and bare message
// id are remembered so legacy `msgId:requestId` cursors also match `sdk-cli`.
// OmO Native routes Anthropic-subscription turns through the Claude Agent SDK,
// which mirrors the same usage into ~/.claude/projects with entrypoint "sdk-ts"
// and userType "external". OmO's passive reader already counts those turns
// under source=omo — skip the mirrored Claude transcript copy (#726).
function isOmOClaudeSdkMirror(obj) {
  return obj?.entrypoint === "sdk-ts" && obj?.userType === "external";
}

function claudeBareMessageId(hash) {
  if (typeof hash !== "string" || !hash || hash.startsWith("u:")) return null;
  const colon = hash.indexOf(":");
  return colon > 0 ? hash.slice(0, colon) : null;
}

function claudeMessageDedupKeys(obj) {
  const msgId = typeof obj?.message?.id === "string" && obj.message.id ? obj.message.id : null;
  if (!msgId) return [];
  const reqId = typeof obj?.requestId === "string" && obj.requestId ? obj.requestId : null;
  return reqId ? [`${msgId}:${reqId}`, msgId] : [msgId];
}

function claudeMessageDedupKey(obj) {
  return claudeMessageDedupKeys(obj)[0] || null;
}

function claudeMessageAlreadySeen(seen, keys) {
  return Boolean(seen) && (keys || []).some((key) => seen.has(key));
}

function rememberClaudeMessage(seen, keys) {
  if (!seen) return;
  for (const key of keys || []) seen.add(key);
}

function normalizeClaudeUsage(u) {
  const inputTokens = toNonNegativeInt(u?.input_tokens);
  const outputTokens = toNonNegativeInt(u?.output_tokens);
  const reasoningTokens = Math.min(outputTokens, toNonNegativeInt(
    u?.output_tokens_details?.thinking_tokens ?? u?.output_tokens_details?.reasoning_tokens,
  ));
  const cacheCreation = toNonNegativeInt(u?.cache_creation_input_tokens);
  const cacheRead = toNonNegativeInt(u?.cache_read_input_tokens);
  const totalTokens = inputTokens + outputTokens + cacheCreation + cacheRead;
  return {
    input_tokens: inputTokens,
    cached_input_tokens: cacheRead,
    cache_creation_input_tokens: cacheCreation,
    // Claude rows price reasoning separately; it is already included in usage.output_tokens.
    output_tokens: outputTokens - reasoningTokens,
    reasoning_output_tokens: reasoningTokens,
    total_tokens: totalTokens,
  };
}

function isNonEmptyObject(v) {
  return Boolean(v && typeof v === "object" && !Array.isArray(v) && Object.keys(v).length > 0);
}

function isAllZeroUsage(u) {
  if (!u || typeof u !== "object") return true;
  for (const k of [
    "input_tokens",
    "cached_input_tokens",
    "cache_creation_input_tokens",
    "output_tokens",
    "reasoning_output_tokens",
    "total_tokens",
  ]) {
    if (Number(u[k] || 0) !== 0) return false;
  }
  return true;
}

function isFiniteNumber(v) {
  return typeof v === "number" && Number.isFinite(v);
}

async function walkClaudeProjects(dir, out) {
  const entries = await safeReadDir(dir);
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await walkClaudeProjects(fullPath, out);
      continue;
    }
    if (entry.isFile() && entry.name.endsWith(".jsonl")) out.push(fullPath);
  }
}

async function walkOpencodeMessages(dir, out) {
  const entries = await safeReadDir(dir);
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await walkOpencodeMessages(fullPath, out);
      continue;
    }
    if (entry.isFile() && entry.name.startsWith("msg_") && entry.name.endsWith(".json"))
      out.push(fullPath);
  }
}

// ---------------------------------------------------------------------------
// OpenCode SQLite DB reader
//
// Four real database shapes exist in the wild (see PR #501 / opencode2):
//   A  pure v1:        `message`(data) + `session_message`(empty) [+ `session`]
//   B  beta-17887:     `session_message`(data) + `session_v2`
//   C  upstream v2:    `session_message`(data) + `session`
//   D  transitional:   `message`(old data) + `session_message`(new data)
//
// The reader must serve all four without firing a doomed SQL at type A (an
// empty `session_message` table still EXISTS — querying it with a JOIN against
// `session_v2` that does not exist throws "no such table" every sync, and the
// old code silently swallowed that error). The combined probe below answers
// both "is there v2 data?" and "which session table exists?" in one round-trip.
// ---------------------------------------------------------------------------

const OPENCODE_DB_CURSOR_VERSION = 1;

function normalizeOpencodeDbWatermark(raw) {
  if (!raw || typeof raw !== "object") return null;
  const maxRowId = Math.max(0, Math.floor(Number(raw.maxRowId) || 0));
  const maxUpdatedAt = Math.max(0, Math.floor(Number(raw.maxUpdatedAt) || 0));
  const anchor = typeof raw.anchor === "string" && raw.anchor ? raw.anchor : null;
  return maxRowId || maxUpdatedAt ? { maxRowId, maxUpdatedAt, anchor } : null;
}

function opencodeDbIdentity(dbPath) {
  try {
    const stat = fssync.statSync(dbPath);
    const resolved = path.resolve(dbPath);
    return {
      pathHash: crypto.createHash("sha256").update(resolved).digest("hex"),
      dev: String(stat.dev || 0),
      ino: String(stat.ino || 0),
    };
  } catch (_e) {
    return null;
  }
}

function sameOpencodeDbIdentity(a, b) {
  return Boolean(
    a &&
    b &&
    a.pathHash === b.pathHash &&
    a.dev === b.dev &&
    a.ino === b.ino,
  );
}

function opencodeDbRowAnchor(row) {
  if (!row || typeof row !== "object") return null;
  const rowId = Math.max(0, Math.floor(Number(row.row_id) || 0));
  const id = typeof row.id === "string" ? row.id : "";
  const created = Math.max(0, Math.floor(Number(row.time_created) || 0));
  if (!rowId || !id) return null;
  return crypto.createHash("sha256").update(`${rowId}\0${id}\0${created}`).digest("base64url");
}

function opencodeDbIncrementalPredicate(alias, watermark) {
  const cursor = normalizeOpencodeDbWatermark(watermark);
  if (!cursor) return "";
  const clauses = [];
  if (cursor.maxRowId) clauses.push(`${alias}rowid > ${cursor.maxRowId}`);
  // Re-read the boundary timestamp so simultaneous updates cannot fall through
  // a strict greater-than watermark. The duplicate is removed by messageIndex.
  if (cursor.maxUpdatedAt) clauses.push(`${alias}time_updated >= ${cursor.maxUpdatedAt}`);
  return clauses.length > 0 ? ` AND (${clauses.join(" OR ")})` : "";
}

function buildV1Sql(watermark = null) {
  return (
    `SELECT rowid AS row_id, id, session_id, time_updated, data FROM message ` +
    `WHERE json_extract(data, '$.role') = 'assistant'` +
    `${opencodeDbIncrementalPredicate("", watermark)} ORDER BY time_created ASC`
  );
}

// Build the v2 query. When a session table exists the LEFT JOIN restores the
// project directory for downstream attribution; when it does not (type B
// without session_v2, or an exotic fork) the join and directory column are
// omitted and tokens are counted as-is.
function buildV2Sql(sessionTable, watermark = null) {
  const joinClause = sessionTable
    ? `LEFT JOIN ${sessionTable} s ON s.id = sm.session_id `
    : "";
  const directorySelect = sessionTable
    ? `s.directory AS directory, `
    : "";
  return (
    `SELECT sm.rowid AS row_id, sm.id AS id, sm.session_id AS session_id, sm.time_updated AS time_updated, ` +
    `${directorySelect}sm.data AS data ` +
    `FROM session_message sm ${joinClause}` +
    `WHERE sm.type = 'assistant'` +
    `${opencodeDbIncrementalPredicate("sm.", watermark)} ORDER BY sm.time_created ASC`
  );
}

// One combined probe: hasRows (is there any data in session_message?) plus
// sessionTable (which session table exists, session_v2 preferred over session
// via DESC). Returns null when the probe itself fails — callers treat that as
// v1-only, matching the pre-existing silent-degradation contract.
function detectOpencodeMessageLayout(dbPath, sqliteOptions = {}, { propagateReadFailure = false } = {}) {
  let rows;
  try {
    rows = readSqliteJsonRows(
      dbPath,
      `SELECT (SELECT 1 FROM session_message LIMIT 1) AS hasRows,
              (SELECT name FROM sqlite_master WHERE name IN ('session','session_v2') ORDER BY name DESC LIMIT 1) AS sessionTable`,
      { label: "OpenCode", timeout: 10_000, maxBuffer: 1024 * 1024, ...sqliteOptions, throwOnReadFailure: true },
    );
  } catch (error) {
    // A missing session_message table is the normal v1-only miss; with
    // propagateReadFailure a real read failure must reach the caller — the
    // session scanner would otherwise skip the v2 generation silently and
    // cache a zero-token inventory over a readable-in-principle database.
    if (propagateReadFailure && !isMissingSqliteTableError(error)) throw error;
    return null;
  }
  if (!Array.isArray(rows) || rows.length === 0) return null;
  const row = rows[0];
  return {
    hasRows: Boolean(row?.hasRows),
    sessionTable: typeof row?.sessionTable === "string" && row.sessionTable.trim()
      ? row.sessionTable.trim()
      : null,
  };
}

// Shared provider resolver: v1 rows carry a top-level providerID, v2 rows nest
// it under model.providerID. ZCode renamed that top-level field to `providerId`
// (lowercase d) around 2026-09-15 (upstream issue 1008); rows written after the
// rename carry ONLY the new spelling, so missing it makes the mimo/zcode
// discriminators return false for every native row and silently drops the
// usage. Accept both spellings — normalizeOpencodeModelFields already does.
function opencodeMessageProvider(data) {
  return data?.providerID || data?.model?.providerID || data?.providerId || "";
}

// readSqliteJsonRows wraps its two backend errors into the thrown Error, so a
// "table genuinely absent" miss and a "database unreadable" failure look the
// same to a caller that only catches. Both backends spell a missing table
// "no such table" — use that to keep the normal miss on the tolerant path
// while real read failures can propagate.
function isMissingSqliteTableError(error) {
  const messages = [error?.message, error?.cliError?.message, error?.nodeSqliteError?.message];
  return messages.some((m) => typeof m === "string" && m.includes("no such table"));
}

function readOpencodeDbMessagesIncremental(dbPath, previousCursor = null, sqliteOptions = {}, { propagateReadFailure = false, includeZeroMessage } = {}) {
  if (!dbPath || !fssync.existsSync(dbPath)) return { messages: [], cursor: null };

  const identity = opencodeDbIdentity(dbPath);
  const canResume =
    previousCursor?.version === OPENCODE_DB_CURSOR_VERSION &&
    sameOpencodeDbIdentity(previousCursor.identity, identity);

  let snapshot = null;
  let effectiveDbPath = dbPath;
  if (isUncPath(dbPath)) {
    try {
      snapshot = snapshotSqliteDb(dbPath);
      effectiveDbPath = snapshot.path;
    } catch (_e) { }
  }

  // Parse raw SQL rows into the shared { id, sessionID, timeUpdated, data }
  // shape; optionally restore v2's session-level project directory as the
  // per-message `path.cwd` the rest of the pipeline expects.
  //
  // D-state (transitional) union: both the legacy `message` table and the new
  // `session_message` table may carry rows. Cross-table duplicates are caught
  // by the existing cursor-key + #426 fingerprint dedup in
  // parseOpencodeDbIncremental, so unioning here is safe — the downstream
  // parser collapses identical sessionID|messageID pairs before bucketing.
  const appendRows = (rows, isV2, out) => {
    for (const row of rows) {
      if (!row || typeof row.data !== "string") continue;
      let data;
      try {
        data = JSON.parse(row.data);
      } catch (_e) {
        continue;
      }
      const tokens = data?.tokens;
      if (!tokens || typeof tokens !== "object") continue;
      // Skip messages with no meaningful token data
      const hasTokens =
        toNonNegativeInt(tokens.input) > 0 ||
        toNonNegativeInt(tokens.output) > 0 ||
        toNonNegativeInt(tokens.reasoning) > 0 ||
        toNonNegativeInt(tokens.cache?.read) > 0 ||
        toNonNegativeInt(tokens.cache?.write) > 0;
      const message = {
        id: row.id || data.id,
        sessionID: row.session_id || data.sessionID,
        timeUpdated: row.time_updated || 0,
        data,
      };
      // Providers can retain zero corrections for previously counted messages.
      // New empty records remain excluded unless the caller recognizes them.
      if (!hasTokens && !(typeof includeZeroMessage === "function" && includeZeroMessage(message))) continue;
      if (isV2 && typeof row.directory === "string" && row.directory.trim()) {
        data.path = { ...(typeof data.path === "object" && data.path ? data.path : {}), cwd: row.directory };
      }
      out.push(message);
    }
  };

  const readGeneration = (sql) => {
    try {
      const rows = readSqliteJsonRows(effectiveDbPath, sql, {
        label: "OpenCode",
        maxBuffer: 50 * 1024 * 1024,
        timeout: 30_000,
        ...sqliteOptions,
        throwOnReadFailure: true,
      });
      return Array.isArray(rows) ? rows : [];
    } catch (error) {
      // A missing table is the normal "other generation's layout" miss; an
      // unreadable database is not — with propagateReadFailure the session
      // scan aborts instead of caching a zero-token inventory over it.
      if (propagateReadFailure && !isMissingSqliteTableError(error)) throw error;
      return null; // query-level failure (e.g. wrong generation's table)
    }
  };

  const readMaxRowId = (table) => {
    const rows = readGeneration(`SELECT MAX(rowid) AS max_row_id FROM ${table}`);
    if (!rows) return null;
    return Math.max(0, Math.floor(Number(rows[0]?.max_row_id) || 0));
  };

  const readRowAnchor = (table, rowId) => {
    if (!rowId) return null;
    const rows = readGeneration(
      `SELECT rowid AS row_id, id, time_created FROM ${table} WHERE rowid = ${rowId}`,
    );
    return rows ? opencodeDbRowAnchor(rows[0]) : null;
  };

  const readCursorGeneration = ({ table, isV2, sql }) => {
    const previous = canResume
      ? normalizeOpencodeDbWatermark(previousCursor?.[isV2 ? "v2" : "v1"])
      : null;
    let forceReplay = false;
    let lastRows = [];

    // Each query uses a separate SQLite reader. Verify the same immutable head
    // row before and after the data query so an in-place database replacement
    // cannot make us persist a cursor from a generation we did not read.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const currentMaxRowId = readMaxRowId(table);
      if (currentMaxRowId === null) return null;
      const currentAnchor = readRowAnchor(table, currentMaxRowId);
      const previousAnchor = previous
        ? readRowAnchor(table, previous.maxRowId)
        : null;
      const watermark =
        !forceReplay &&
        previous?.anchor &&
        currentMaxRowId >= previous.maxRowId &&
        previousAnchor === previous.anchor
          ? previous
          : null;
      const rows = readGeneration(sql(watermark));
      if (!rows) return null;
      lastRows = rows;

      if (readRowAnchor(table, currentMaxRowId) !== currentAnchor) {
        forceReplay = true;
        continue;
      }

      let maxUpdatedAt = watermark?.maxUpdatedAt || 0;
      for (const row of rows) {
        maxUpdatedAt = Math.max(maxUpdatedAt, Math.floor(Number(row?.time_updated) || 0));
      }
      return {
        rows,
        // Advance only to the head whose anchor bracketed this query. Rows
        // appended concurrently may be returned now and harmlessly reread on
        // the next sync; advancing to them would require an unverified anchor.
        cursor: {
          maxRowId: currentMaxRowId,
          maxUpdatedAt,
          anchor: currentAnchor,
        },
      };
    }

    // Keep parsed usage but refuse to advance while the database is unstable.
    return { rows: lastRows, cursor: null };
  };

  try {
    // Combined probe drives the orchestration: v1 always runs (it is the
    // baseline every database carries or degrades to), v2 runs only when the
    // probe confirms session_message has rows — this avoids firing a JOIN
    // against a non-existent session table on type-A databases.
    const probe = detectOpencodeMessageLayout(effectiveDbPath, sqliteOptions, { propagateReadFailure });
    const out = [];
    const nextCursor = {
      version: OPENCODE_DB_CURSOR_VERSION,
      identity,
      v1: null,
      v2: null,
    };

    const v1 = readCursorGeneration({
      table: "message",
      isV2: false,
      sql: buildV1Sql,
    });
    if (v1) {
      appendRows(v1.rows, false, out);
      nextCursor.v1 = v1.cursor;
    }

    if (probe?.hasRows) {
      const v2 = readCursorGeneration({
        table: "session_message",
        isV2: true,
        sql: (watermark) => buildV2Sql(probe.sessionTable, watermark),
      });
      if (v2) {
        appendRows(v2.rows, true, out);
        nextCursor.v2 = v2.cursor;
      }
    }

    return {
      messages: out,
      cursor: nextCursor.v1 || nextCursor.v2 ? nextCursor : null,
    };
  } finally {
    if (snapshot) snapshot.cleanup();
  }
}

function readOpencodeDbMessages(dbPath, sqliteOptions = {}, { propagateReadFailure = false, includeZeroMessage } = {}) {
  return readOpencodeDbMessagesIncremental(dbPath, null, sqliteOptions, { propagateReadFailure, includeZeroMessage }).messages;
}

// mimocode mirrors the user's Claude Code + claude-mem history into its own
// `message` table — via an explicit `claude_import` AND a live observer /
// session sync — so the overwhelming majority of rows are anthropic-endpoint
// turns (providerID="anthropic") the Claude parser ALREADY counts as
// source=claude. On the dev's box that's ~3.9B mirrored tokens vs ~22M genuine
// mimo tokens. Counting the mirror under "mimo" double-counts and mislabels
// Claude usage (user saw claude-* rows under the MIMO provider).
//
// The discriminator is providerID, NOT the model id. providerID="anthropic"
// means the turn went through a Claude-compatible endpoint — plain Claude Code,
// OR a mimo-named model the user picked IN Claude Code (e.g. model=mimo-v2.5-pro
// run inside Claude Code, logged in ~/.claude, counted as source=claude). Keying
// off the model id would wrongly re-count that mimo-v2.5-pro. claude_import is
// irrelevant — it never covers the observer/session mirror; the provider rule
// subsumes it.
//
// MiMo Desktop also lets users add CUSTOM providers (GLM, any OpenAI-compatible
// endpoint) and those turns live ONLY in this DB. An allowlist of
// mimo|xiaomi silently dropped every one of them: a real box ran glm-4.7 under
// providerID="glm", so the mimo card never appeared despite a live session.
// So blocklist the three direct vendors whose history mimocode mirrors and
// whose own parsers already count those turns — the same rule as
// isZcodeNativeMessage.
function isMimoNativeMessage(data) {
  if (!data) return false;
  const provider = String(opencodeMessageProvider(data)).toLowerCase();
  if (!provider) return false;
  return !(
    provider.includes("anthropic") ||
    provider.includes("openai") ||
    provider.includes("google")
  );
}

// Read only genuine mimo messages, dropping the mirrored Claude/claude-mem
// rows. See isMimoNativeMessage for why.
function readMimoDbMessages(dbPath, sqliteOptions = {}) {
  if (!dbPath || !fssync.existsSync(dbPath)) return [];
  const all = readOpencodeDbMessages(dbPath, sqliteOptions);
  return all.filter((m) => isMimoNativeMessage(m.data));
}

// ZCode is Z.ai's (Zhipu) coding agent — another OpenCode-fork that stores
// assistant messages in the identical `message` table schema
// (~/.zcode/cli/db/db.sqlite). Its own agent runs GLM models through Z.ai /
// BigModel endpoints (providerID "builtin:zai-start-plan",
// "builtin:bigmodel-coding-plan", …), but ZCode also lets users add CUSTOM
// providers (a built-in feature beyond the Z.ai plan subscription) that point at
// ANY model — MiMo, Sakana Fugu, any OpenAI-compatible proxy. A user-defined
// provider is assigned a random UUID as its providerID (observed on a real box:
// model "mimo-v2.5-pro" under providerID "265956bf-…"), so an allowlist of known
// vendor keywords can NEVER match it and silently drops every custom-provider
// turn (issue #216). Those turns live ONLY in this DB, so we must keep them or
// they go uncounted entirely. The exception is the bundled
// claude-code / codex / gemini-cli sub-agents ZCode can orchestrate: those carry
// providerID "anthropic"/"openai"/"google" and write to ~/.claude / ~/.codex /
// ~/.gemini, so the standalone Claude/Codex/Gemini parsers already count them —
// DROP those here to avoid double-counting. Hence a blocklist (exclude the three
// direct vendors), not an allowlist that would silently miss every third-party
// model. Key off providerID, NEVER the model id — a GLM/Claude model the user
// ran *inside* Claude Code is source=claude, so matching the model name would
// re-count it. Mirrors the Mimo discipline.
function isZcodeNativeMessage(data) {
  if (!data) return false;
  const provider = String(opencodeMessageProvider(data)).toLowerCase();
  if (!provider) return false;
  return !(
    provider.includes("anthropic") ||
    provider.includes("openai") ||
    provider.includes("google")
  );
}

// ZCode persists inclusive parent counters in both its legacy OpenCode tables
// and the newer model_usage table: cache read/write are already included in
// input, and reasoning is already included in output. The shared OpenCode
// parser expects disjoint columns, so split the subsets before it computes
// queue totals and cost (issue #554).
function normalizeZcodeInclusiveTokens(tokens) {
  if (!tokens || typeof tokens !== "object") return tokens;
  const rawInput = toNonNegativeInt(tokens.input);
  const rawOutput = toNonNegativeInt(tokens.output);
  const cacheRead = toNonNegativeInt(tokens.cache?.read);
  const cacheWrite = toNonNegativeInt(tokens.cache?.write);
  const reasoning = toNonNegativeInt(tokens.reasoning);
  return {
    ...tokens,
    input: Math.max(0, rawInput - cacheRead - cacheWrite),
    output: Math.max(0, rawOutput - reasoning),
    reasoning,
    cache: {
      ...(tokens.cache && typeof tokens.cache === "object" ? tokens.cache : {}),
      read: cacheRead,
      write: cacheWrite,
    },
  };
}

function normalizeZcodeLegacyMessage(message) {
  if (!message?.data?.tokens) return message;
  return {
    ...message,
    data: {
      ...message.data,
      tokens: normalizeZcodeInclusiveTokens(message.data.tokens),
    },
  };
}

const ZCODE_NATIVE_USAGE_COLUMNS = new Set([
  "id",
  "logical_request_id",
  "attempt_index",
  "session_id",
  "provider_id",
  "model_id",
  "status",
  "started_at",
  "input_tokens",
  "output_tokens",
  "reasoning_tokens",
  "cache_creation_input_tokens",
  "cache_read_input_tokens",
]);

function detectZcodeNativeUsageLayout(dbPath, sqliteOptions = {}, { propagateReadFailure = false } = {}) {
  if (!dbPath || !fssync.existsSync(dbPath)) return null;
  let rows;
  try {
    rows = readSqliteJsonRows(
      dbPath,
      `SELECT 'model_usage' AS table_name, name FROM pragma_table_info('model_usage')
       UNION ALL
       SELECT 'session' AS table_name, name FROM pragma_table_info('session')`,
      {
        label: "ZCode",
        timeout: 10_000,
        maxBuffer: 1024 * 1024,
        ...sqliteOptions,
        throwOnReadFailure: true,
      },
    );
  } catch (error) {
    // propagateReadFailure: an unreadable db is a failure, not "no native
    // layout" — the session scanner must skip the file, not fall back to an
    // empty legacy read and cache zero tokens.
    if (propagateReadFailure) throw error;
    return null;
  }
  const modelUsageColumns = new Set(
    rows
      .filter((row) => !row?.table_name || row.table_name === "model_usage")
      .map((row) => String(row?.name || "")),
  );
  if (![...ZCODE_NATIVE_USAGE_COLUMNS].every((name) => modelUsageColumns.has(name))) {
    return null;
  }
  const sessionColumns = new Set(
    rows
      .filter((row) => row?.table_name === "session")
      .map((row) => String(row?.name || "")),
  );
  return {
    hasSessionDirectory: sessionColumns.has("id") && sessionColumns.has("directory"),
  };
}

function hasZcodeNativeUsageSchema(dbPath, sqliteOptions = {}) {
  if (!dbPath || !fssync.existsSync(dbPath)) return false;
  let snapshot = null;
  let effectiveDbPath = dbPath;
  if (isUncPath(dbPath)) {
    try {
      snapshot = snapshotSqliteDb(dbPath);
      effectiveDbPath = snapshot.path;
    } catch (_error) {
      // Fall through to the direct read: some UNC servers support SQLite's
      // read-only locking semantics even when the WSL bridge does not.
    }
  }
  try {
    return detectZcodeNativeUsageLayout(effectiveDbPath, sqliteOptions) !== null;
  } finally {
    if (snapshot) snapshot.cleanup();
  }
}

// true: readable with content; false: confirmed empty; null: unavailable or
// unreadable. Only a confirmed empty database is safe to replace during discovery.
function zcodeDbHasContent(dbPath, sqliteOptions = {}) {
  if (!dbPath || !fssync.existsSync(dbPath)) return null;
  let snapshot = null;
  let effectiveDbPath = dbPath;
  if (isUncPath(dbPath)) {
    try {
      snapshot = snapshotSqliteDb(dbPath);
      effectiveDbPath = snapshot.path;
    } catch (_error) {
      // Preserve the existing direct-read fallback for transient snapshot
      // failures and UNC implementations that support SQLite locking.
    }
  }
  try {
    const rows = readSqliteJsonRows(
      effectiveDbPath,
      "SELECT (SELECT COUNT(*) FROM session) AS sessions, (SELECT COUNT(*) FROM model_usage) AS requests",
      {
        label: "ZCode",
        timeout: 10_000,
        maxBuffer: 1024 * 1024,
        ...sqliteOptions,
        throwOnReadFailure: true,
      },
    );
    const row = Array.isArray(rows) ? rows[0] : null;
    if (!row) return null;
    return (Number(row.sessions) || 0) > 0 || (Number(row.requests) || 0) > 0;
  } catch (_error) {
    return null;
  } finally {
    if (snapshot) snapshot.cleanup();
  }
}

function hasZcodeCursorState(cursors) {
  return [cursors?.zcode, cursors?.zcode?.native, cursors?.zcode?.wsl]
    .some((state) => Object.keys(state?.messages || {}).length > 0) ||
    Object.keys(cursors?.hourly?.buckets || {}).some((key) => key.startsWith("zcode|")) ||
    Object.keys(cursors?.hourly?.groupQueued || {}).some((key) => key.startsWith("zcode|")) ||
    Object.keys(cursors?.projectHourly?.buckets || {}).some((key) => key.includes("|zcode|"));
}

// Sync, session discovery and status must select the same installs. Once sync
// records a priority-mode choice, retain it: switching databases underneath a
// flat cursor would accumulate both installs in the same usage ledger.
// `\\wsl$\Distro\` (the shape wslUncRoot returns) -> "Distro".
const WSL_UNC_DISTRO_RE = /^\\\\(?:wsl\$|wsl\.localhost)\\([^\\]+)\\$/i;
function resolveZcodeInstallPaths({ nativeValue, wslValue } = {}, env = process.env, deps = {}) {
  const mode = wsl.getWslMode(env);
  const priorityMode = (deps.platform || process.platform) === "win32" && ["native-first", "wsl-first"].includes(mode);
  const selection = deps.selection || deps.cursors?.zcodeInstallSelection;
  if (priorityMode && selection?.mode === mode &&
      selection.zcodeHome === (env.ZCODE_HOME?.trim() || null) &&
      typeof selection.dbPath === "string" && selection.dbPath) {
    // A newly discovered or temporarily unavailable install must not change
    // the cursor's owner. Only an explicit mode/home override releases it.
    // TM #1438 wake guard: a sticky selection may point at a WSL distro that
    // has since STOPPED — reading its UNC db (snapshotSqliteDb → copyFile)
    // would start the whole distro just to find no new sessions. When the
    // running state is enumerable and the distro is down, yield nothing for
    // this round; cursors stay untouched and the next tick after it starts
    // resumes seamlessly. Unknown state (probe returned null) keeps the
    // sticky path — the data flow must not die with a broken --running.
    const stickyRoot = wsl.wslUncRoot(selection.dbPath);
    if (stickyRoot) {
      const runningNames = wsl.probeRunningWslNames();
      if (runningNames != null) {
        const match = WSL_UNC_DISTRO_RE.exec(stickyRoot);
        if (match && !runningNames.includes(match[1])) {
          return { native: null, wsl: null };
        }
      }
    }
    return { native: selection.dbPath, wsl: null };
  }
  const paths = resolveInstallPaths({ nativeValue, wslValue }, env, deps);
  if (!priorityMode || (!selection && hasZcodeCursorState(deps.cursors))) {
    // Legacy cursors followed the original install resolver. Keep that choice
    // rather than feeding another database into an already-owned flat ledger.
    return paths;
  }
  const picked = paths.native || paths.wsl;
  const alternate = picked === nativeValue ? wslValue : nativeValue;
  if (picked && alternate && zcodeDbHasContent(picked) === false && zcodeDbHasContent(alternate) === true) {
    return { native: alternate, wsl: null };
  }
  return paths;
}

function buildZcodeNativeUsageSql({ hasSessionDirectory }) {
  const directorySelect = hasSessionDirectory ? ", s.directory AS directory" : "";
  const directoryJoin = hasSessionDirectory
    ? " LEFT JOIN session AS s ON s.id = mu.session_id"
    : "";
  return `SELECT
    mu.id,
    mu.logical_request_id,
    mu.attempt_index,
    mu.session_id,
    mu.provider_id,
    mu.model_id,
    mu.started_at,
    mu.input_tokens,
    mu.output_tokens,
    mu.reasoning_tokens,
    mu.cache_creation_input_tokens,
    mu.cache_read_input_tokens
    ${directorySelect}
    FROM model_usage AS mu${directoryJoin}
    WHERE mu.status = 'completed'
      AND trim(mu.model_id) != ''
      AND (
        mu.input_tokens > 0 OR mu.output_tokens > 0 OR mu.reasoning_tokens > 0 OR
        mu.cache_creation_input_tokens > 0 OR mu.cache_read_input_tokens > 0
      )
    ORDER BY mu.started_at ASC, mu.id ASC`;
}

// `propagateReadFailure` (off by default): when the native usage layout is
// present but its row query fails, throw instead of returning null. The usage
// queue treats that fallthrough as "no native table, use legacy" — correct for
// its own resilience — but the session scanner must not cache a zero-token
// inventory over a failed read (the browser then hides the sessions entirely
// instead of reporting the db as skipped).
function readZcodeNativeUsageMessages(dbPath, sqliteOptions = {}, { propagateReadFailure = false } = {}) {
  let snapshot = null;
  let effectiveDbPath = dbPath;
  if (isUncPath(dbPath)) {
    try {
      snapshot = snapshotSqliteDb(dbPath);
      effectiveDbPath = snapshot.path;
    } catch (_error) {
      // Preserve the existing direct-read fallback for transient snapshot
      // failures and UNC implementations that support SQLite locking.
    }
  }

  let rows;
  try {
    const layout = detectZcodeNativeUsageLayout(effectiveDbPath, sqliteOptions, { propagateReadFailure });
    if (!layout) return null;
    rows = readSqliteJsonRows(effectiveDbPath, buildZcodeNativeUsageSql(layout), {
      label: "ZCode",
      maxBuffer: 50 * 1024 * 1024,
      timeout: 30_000,
      ...sqliteOptions,
      throwOnReadFailure: true,
    });
  } catch (error) {
    if (propagateReadFailure) throw error;
    return null;
  } finally {
    if (snapshot) snapshot.cleanup();
  }

  const messages = [];
  for (const row of rows) {
    const providerID = String(row?.provider_id || "").trim();
    const modelID = String(row?.model_id || "").trim();
    const sessionID = String(row?.session_id || "").trim();
    const logicalRequestId = String(row?.logical_request_id || "").trim();
    const attemptIndex = toNonNegativeInt(row?.attempt_index);
    const id = String(row?.id || "").trim() ||
      (logicalRequestId ? `${logicalRequestId}#${attemptIndex}` : "");
    const startedAt = coerceEpochMs(row?.started_at);
    if (!providerID || !modelID || !sessionID || !id || !startedAt) continue;

    const data = {
      id,
      sessionID,
      role: "assistant",
      providerID,
      modelID,
      time: { created: startedAt, completed: startedAt },
      tokens: normalizeZcodeInclusiveTokens({
        input: row?.input_tokens,
        output: row?.output_tokens,
        reasoning: row?.reasoning_tokens,
        cache: {
          read: row?.cache_read_input_tokens,
          write: row?.cache_creation_input_tokens,
        },
      }),
    };
    if (typeof row?.directory === "string" && row.directory.trim()) {
      data.path = { cwd: row.directory.trim() };
    }
    if (!isZcodeNativeMessage(data)) continue;
    messages.push({ id, sessionID, timeUpdated: startedAt, data });
  }
  return messages;
}

// Read only genuine ZCode assistant messages (its own GLM models via Z.ai /
// BigModel), dropping any bundled sub-agent turns. See isZcodeNativeMessage.
//
// ZCode started writing model_usage after many installations had already
// accumulated months of history in the OpenCode message tables. The native
// table is authoritative from its first completed row onward, but it is not a
// historical backfill. Keep legacy rows before that boundary so merely adding
// the new table cannot make older usage disappear from TokenTracker.
function readZcodeDbMessages(dbPath, sqliteOptions = {}, { propagateReadFailure = false } = {}) {
  if (!dbPath || !fssync.existsSync(dbPath)) return [];
  const nativeMessages = readZcodeNativeUsageMessages(dbPath, sqliteOptions, { propagateReadFailure });
  const legacyMessages = readOpencodeDbMessages(dbPath, sqliteOptions, { propagateReadFailure })
    .filter((message) => isZcodeNativeMessage(message.data))
    .map(normalizeZcodeLegacyMessage);
  if (nativeMessages === null) return legacyMessages;

  const nativeStartMs = nativeMessages.reduce((earliest, message) => {
    const timestampMs = coerceEpochMs(message?.timeUpdated);
    return timestampMs > 0 ? Math.min(earliest, timestampMs) : earliest;
  }, Number.POSITIVE_INFINITY);
  if (!Number.isFinite(nativeStartMs)) return legacyMessages;

  const historicalMessages = legacyMessages.filter((message) => {
    const timestampMs = coerceEpochMs(message?.timeUpdated);
    return timestampMs > 0 && timestampMs < nativeStartMs;
  });
  return [...historicalMessages, ...nativeMessages];
}

async function parseOpencodeDbIncremental({
  dbMessages,
  dbPath,
  dbCursor,
  cursors,
  queuePath,
  projectQueuePath,
  onProgress,
  source,
  cursorKey,
  publicRepoResolver,
  opencodeCursorStore,
  opencodeCursorNamespace = "flat",
}) {
  await ensureDir(path.dirname(queuePath));
  let messagesProcessed = 0;
  let eventsAggregated = 0;

  const cb = typeof onProgress === "function" ? onProgress : null;
  const messages = Array.isArray(dbMessages) ? dbMessages : [];
  const totalMessages = messages.length;
  const hourlyState = normalizeHourlyState(cursors?.hourly);
  const projectEnabled = typeof projectQueuePath === "string" && projectQueuePath.length > 0;
  const projectState = projectEnabled ? normalizeProjectState(cursors?.projectHourly) : null;
  const projectTouchedBuckets = projectEnabled ? new Set() : null;
  const projectMetaCache = projectEnabled ? new Map() : null;
  const publicRepoCache = projectEnabled ? new Map() : null;
  const cursorNamespace = typeof cursorKey === "string" && cursorKey.length > 0 ? cursorKey : "opencode";
  const touchedBuckets = new Set();
  const defaultSource = normalizeSourceInput(source) || "opencode";
  const candidateMessageKeys = new Set();
  const candidateFingerprints = new Set();
  for (const entry of messages) {
    const msgForKey = { ...entry?.data };
    if (entry?.id && !msgForKey.id) msgForKey.id = entry.id;
    if (entry?.sessionID && !msgForKey.sessionID) msgForKey.sessionID = entry.sessionID;
    const messageKey = deriveOpencodeMessageKey(msgForKey, null);
    if (messageKey) candidateMessageKeys.add(messageKey);
    const totals = normalizeOpencodeTokens(entry?.data?.tokens);
    const fingerprint = totals
      ? deriveOpencodeMessageFingerprint({ msg: entry.data, totals, source: defaultSource })
      : null;
    if (fingerprint) candidateFingerprints.add(fingerprint);
  }
  const loaded = cursorNamespace === "opencode" && opencodeCursorStore
    ? await opencodeCursorStore.loadOpencodeMessagesForBatch({
        namespace: opencodeCursorNamespace,
        messageKeys: candidateMessageKeys,
        fingerprints: candidateFingerprints,
      })
    : null;
  const opencodeState = normalizeOpencodeState(cursors?.[cursorNamespace]);
  const messageIndex = opencodeState.messages;
  // Direct parser callers and the legacy single-file store retain the in-memory
  // fallback; cursor-store generations provide the bounded reverse index.
  const fingerprintIndex = loaded?.fingerprintIndex ||
    buildOpencodeFingerprintIndex(messageIndex, candidateFingerprints);

  for (let idx = 0; idx < messages.length; idx++) {
    const entry = messages[idx];
    const msg = entry.data;
    if (!msg) continue;

    // DB stores id/sessionID as separate columns; inject into msg for key derivation
    const msgForKey = { ...msg };
    if (entry.id && !msgForKey.id) msgForKey.id = entry.id;
    if (entry.sessionID && !msgForKey.sessionID) msgForKey.sessionID = entry.sessionID;
    const messageKey = deriveOpencodeMessageKey(msgForKey, null);
    if (!messageKey) {
      messagesProcessed += 1;
      continue;
    }

    // Skip messages already indexed (from prior JSON-file parsing or previous DB sync)
    const prev = messageIndex[messageKey];
    const lastTotals = prev && typeof prev.lastTotals === "object" ? prev.lastTotals : null;

    const currentTotals = normalizeOpencodeTokens(msg?.tokens);
    if (!currentTotals) {
      messagesProcessed += 1;
      continue;
    }

    // A fork copy of an already-counted turn contributes nothing. Existing
    // pre-#426 cursor entries were already added to hourly/project buckets;
    // retract those once, then persist a tombstone so a later sync is a no-op.
    const fingerprint = deriveOpencodeMessageFingerprint({
      msg,
      totals: currentTotals,
      source: defaultSource,
    });
    if (isOpencodeForkCopy(fingerprintIndex, fingerprint, messageKey)) {
      let projectContext = null;
      if (lastTotals && prev?.dedupedForkCopy !== true && projectEnabled) {
        projectContext = await resolveProjectContextForDb({
          msg,
          dbPath,
          projectMetaCache,
          publicRepoCache,
          publicRepoResolver,
          projectState,
        });
      }
      if (lastTotals && prev?.dedupedForkCopy !== true) {
        repairCountedOpencodeForkCopy({
          msg,
          attribution: prev?.attribution,
          totals: lastTotals,
          source: defaultSource,
          hourlyState,
          touchedBuckets,
          projectState,
          projectTouchedBuckets,
          projectRef: projectContext?.projectRef || null,
          projectKey: projectContext?.projectKey || null,
        });
      }
      recordOpencodeMessage({
        messageIndex,
        fingerprintIndex,
        messageKey,
        totals: currentTotals,
        fingerprint,
        dedupedForkCopy: true,
      });
      messagesProcessed += 1;
      continue;
    }

    const effectiveLastTotals = prev?.dedupedForkCopy === true ? null : lastTotals;
    const delta = diffOpencodeTotals(currentTotals, effectiveLastTotals);
    const timestampMs = coerceEpochMs(msg?.time?.completed) || coerceEpochMs(msg?.time?.created);
    if (!timestampMs) {
      messagesProcessed += 1;
      continue;
    }

    const tsIso = new Date(timestampMs).toISOString();
    const bucketStart = toUtcHalfHourStart(tsIso);
    if (!bucketStart) {
      messagesProcessed += 1;
      continue;
    }

    const { modelId: dbModelId } = normalizeOpencodeModelFields(msg);
    const model = dbModelId || DEFAULT_MODEL;
    const projectContext = projectEnabled
      ? await resolveProjectContextForDb({
          msg,
          dbPath,
          projectMetaCache,
          publicRepoCache,
          publicRepoResolver,
          projectState,
        })
      : null;
    const attribution = {
      bucketStart,
      model,
      projectKey: projectContext?.projectKey || null,
      projectRef: projectContext?.projectRef || null,
    };

    const previousAttribution = effectiveLastTotals
      ? normalizeOpencodeAttribution(prev?.attribution)
      : null;
    const moved = Boolean(
      effectiveLastTotals &&
      previousAttribution &&
      !sameOpencodeAttribution(previousAttribution, attribution),
    );
    if ((!delta || isAllZeroUsage(delta)) && !moved) {
      // Refresh the index even without a delta: normalization may have changed,
      // and pre-#426 entries need their fingerprint backfilled. Preserve an
      // existing contribution location without bloating every legacy cursor.
      recordOpencodeMessage({
        messageIndex,
        fingerprintIndex,
        messageKey,
        totals: currentTotals,
        fingerprint,
        attribution: prev?.attribution ? attribution : null,
        dedupedForkCopy: false,
      });
      messagesProcessed += 1;
      if (cb) {
        cb({
          index: idx + 1,
          total: totalMessages,
          messagesProcessed,
          eventsAggregated,
          bucketsQueued: touchedBuckets.size,
        });
      }
      continue;
    }

    if (moved) {
      subtractCountedOpencodeMessage({
        attribution: previousAttribution,
        totals: effectiveLastTotals,
        source: defaultSource,
        hourlyState,
        touchedBuckets,
        projectState,
        projectTouchedBuckets,
      });
    }
    const contribution = moved
      ? { ...currentTotals, conversation_count: 1 }
      : { ...delta, conversation_count: effectiveLastTotals ? 0 : 1 };
    const bucket = getHourlyBucket(hourlyState, defaultSource, model, bucketStart);
    addTotals(bucket.totals, contribution);
    touchedBuckets.add(bucketKey(defaultSource, model, bucketStart));

    if (attribution.projectKey && projectState && projectTouchedBuckets) {
      const projectBucket = getProjectBucket(
        projectState,
        attribution.projectKey,
        defaultSource,
        bucketStart,
        attribution.projectRef,
      );
      addTotals(projectBucket.totals, contribution);
      projectTouchedBuckets.add(
        projectBucketKey(attribution.projectKey, defaultSource, bucketStart),
      );
    }

    recordOpencodeMessage({
      messageIndex,
      fingerprintIndex,
      messageKey,
      totals: currentTotals,
      fingerprint,
      attribution,
      dedupedForkCopy: false,
    });
    messagesProcessed += 1;
    if (delta && !isAllZeroUsage(delta)) eventsAggregated += 1;

    if (cb) {
      cb({
        index: idx + 1,
        total: totalMessages,
        messagesProcessed,
        eventsAggregated,
        bucketsQueued: touchedBuckets.size,
      });
    }
  }

  const bucketsQueued = await enqueueTouchedBuckets({ queuePath, hourlyState, touchedBuckets });
  const projectBucketsQueued = projectEnabled
    ? await enqueueTouchedProjectBuckets({ projectQueuePath, projectState, projectTouchedBuckets })
    : 0;
  hourlyState.updatedAt = new Date().toISOString();
  cursors.hourly = hourlyState;
  if (dbCursor && typeof dbCursor === "object") opencodeState.dbCursor = dbCursor;
  opencodeState.updatedAt = new Date().toISOString();
  cursors[cursorNamespace] = opencodeState;
  if (projectState) {
    projectState.updatedAt = new Date().toISOString();
    cursors.projectHourly = projectState;
  }

  return { messagesProcessed, eventsAggregated, bucketsQueued, projectBucketsQueued };
}

const QODER_USAGE_SQL = `
SELECT
  cm.rowid AS row_id,
  cm.id,
  cm.session_id,
  cm.request_id,
  cm.token_info,
  cm.model_info,
  cm.gmt_create,
  cr.extra AS record_extra,
  cs.preferred_model_info,
  cs.project_uri,
  cs.project_name
FROM chat_message AS cm
LEFT JOIN chat_record AS cr ON cr.request_id = cm.request_id
LEFT JOIN chat_session AS cs ON cs.session_id = cm.session_id
WHERE cm.role = 'assistant'
  AND cm.token_info IS NOT NULL
  AND trim(cm.token_info) NOT IN ('', '{}')
ORDER BY cm.gmt_create, cm.rowid
`;

function resolveQoderDbPath({
  home = os.homedir(),
  env = process.env,
  platform = process.platform,
  appDir = "Qoder",
  envPrefix = "QODER",
} = {}) {
  const dbPathKey = `${envPrefix}_DB_PATH`;
  const homeKey = `${envPrefix}_HOME`;
  if (typeof env[dbPathKey] === "string" && env[dbPathKey].trim()) {
    return path.resolve(env[dbPathKey].trim());
  }
  let root;
  if (typeof env[homeKey] === "string" && env[homeKey].trim()) {
    root = path.resolve(env[homeKey].trim());
  } else if (platform === "darwin") {
    root = path.join(home, "Library", "Application Support", appDir);
  } else if (platform === "win32") {
    root = path.join(
      env.APPDATA || path.join(home, "AppData", "Roaming"),
      appDir,
    );
  } else {
    root = path.join(home, ".config", appDir);
  }
  return path.join(root, "SharedClientCache", "cache", "db", "local.db");
}

function resolveQoderDbPaths({
  home = os.homedir(),
  env = process.env,
  platform = process.platform,
  appDir = "Qoder",
  envPrefix = "QODER",
  deps = {},
} = {}) {
  const dbPathKey = `${envPrefix}_DB_PATH`;
  const homeKey = `${envPrefix}_HOME`;
  const nativeValue = resolveQoderDbPath({ home, env, platform, appDir, envPrefix });
  if (platform !== "win32" || env[dbPathKey] || env[homeKey]) {
    return { native: nativeValue, wsl: null };
  }
  const existsSync = deps.existsSync || fssync.existsSync;
  const native = wsl.shouldProbeNative(env) && existsSync(nativeValue) ? nativeValue : null;
  const discoverWslHome = deps.discoverWslHome || wsl.discoverWslHome;
  const wslRoot = wsl.shouldProbeWsl(env)
    ? discoverWslHome(`.config/${appDir}`, { ...deps, env })
    : null;
  const wslValue = wslRoot
    ? path.join(wslRoot, "SharedClientCache", "cache", "db", "local.db")
    : null;
  const wslDb = wslValue && existsSync(wslValue) ? wslValue : null;
  return wsl.resolveAllWin32Paths({
    nativeValue: native,
    wslValue: wslDb,
    env,
    platform: "win32",
  });
}

// Qoder CN keeps its own data directory (Application Support/QoderCN on macOS,
// AppData/Roaming/QoderCN on Windows, .config/QoderCN on Linux), so it needs
// its own path resolution. The token schema is identical to the international
// edition — the same QODER_USAGE_SQL and parser are reused with a distinct
// source/cursor namespace to avoid rowid collisions between the two DBs. CN
// honors its own env overrides (QODER_CN_DB_PATH / QODER_CN_HOME) so that
// QODER_HOME/QODER_DB_PATH, which point at the international install, never
// redirect the CN resolver onto the same database (that would double-count).
function resolveQoderCnDbPaths({
  home = os.homedir(),
  env = process.env,
  platform = process.platform,
  deps = {},
} = {}) {
  return resolveQoderDbPaths({ home, env, platform, appDir: "QoderCN", envPrefix: "QODER_CN", deps });
}

async function readQoderDbMessages(dbPath, sqliteOptions = {}) {
  if (!dbPath || !fssync.existsSync(dbPath)) return [];
  return readSqliteJsonRowsAsync(dbPath, QODER_USAGE_SQL, {
    label: "Qoder",
    ...sqliteOptions,
  });
}

function parseJsonObject(value) {
  if (!value) return null;
  if (value && typeof value === "object" && !Buffer.isBuffer(value)) return value;
  try {
    const parsed = JSON.parse(String(value));
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch (_error) {
    return null;
  }
}

function normalizeQoderTokens(tokenInfo) {
  const tokens = parseJsonObject(tokenInfo);
  if (!tokens) return null;
  const prompt = Number(tokens.prompt_tokens);
  const cached = Number(tokens.cached_tokens || 0);
  const completion = Number(tokens.completion_tokens);
  if (
    !Number.isFinite(prompt) ||
    !Number.isFinite(cached) ||
    !Number.isFinite(completion) ||
    prompt < 0 ||
    cached < 0 ||
    completion < 0
  ) {
    return null;
  }
  // Qoder's prompt_tokens already includes cached_tokens. Keep cached input in
  // its own column and report only the remainder as ordinary input, otherwise
  // cached context is counted twice in dashboards and cost calculations.
  const input = Math.max(0, Math.trunc(prompt) - Math.trunc(cached));
  const cachedInput = Math.min(Math.trunc(prompt), Math.trunc(cached));
  const output = Math.trunc(completion);
  return {
    input_tokens: input,
    cached_input_tokens: cachedInput,
    cache_creation_input_tokens: 0,
    output_tokens: output,
    reasoning_output_tokens: 0,
    total_tokens: Math.trunc(prompt) + output,
    billable_total_tokens: Math.trunc(prompt) + output,
  };
}

function qoderModelFromRow(row) {
  const direct = parseJsonObject(row?.model_info);
  const recordExtra = parseJsonObject(row?.record_extra);
  const preferred = parseJsonObject(row?.preferred_model_info);
  return (
    normalizeModelInput(direct?.model_key || direct?.modelKey) ||
    normalizeModelInput(recordExtra?.modelConfig?.key || recordExtra?.model_config?.key) ||
    normalizeModelInput(
      preferred?.model_key ||
      preferred?.modelKey ||
      preferred?.preferred_model ||
      preferred?.preferredModel,
    ) ||
    "qoder-agent"
  );
}

function qoderMessageKey(row) {
  const id = normalizeMessageKeyPart(row?.id);
  const sessionId = normalizeMessageKeyPart(row?.session_id);
  if (sessionId && id) return `${sessionId}|${id}`;
  if (id) return id;
  const rowId = row?.row_id;
  return rowId === null || rowId === undefined ? null : `row:${rowId}`;
}

function qoderProjectPath(row) {
  const raw = typeof row?.project_uri === "string" ? row.project_uri.trim() : "";
  if (!raw) return null;
  if (!raw.startsWith("file://")) return raw;
  try {
    return decodeURIComponent(new URL(raw).pathname);
  } catch (_error) {
    return null;
  }
}

async function parseQoderDbIncremental({
  dbMessages,
  dbPath,
  cursors,
  queuePath,
  projectQueuePath,
  onProgress,
  publicRepoResolver,
  sourceKey = "qoder",
  cursorKey = "qoder",
} = {}) {
  await ensureDir(path.dirname(queuePath));
  const rows = Array.isArray(dbMessages) ? dbMessages : [];
  const hourlyState = normalizeHourlyState(cursors?.hourly);
  const qoderState = normalizeQoderState(cursors?.[cursorKey]);
  const touchedBuckets = new Set();
  const projectEnabled = typeof projectQueuePath === "string" && projectQueuePath.length > 0;
  const projectState = projectEnabled ? normalizeProjectState(cursors?.projectHourly) : null;
  const projectTouchedBuckets = projectEnabled ? new Set() : null;
  const projectMetaCache = projectEnabled ? new Map() : null;
  const publicRepoCache = projectEnabled ? new Map() : null;
  const requestOwners = new Map();
  for (const row of rows) {
    const messageKey = qoderMessageKey(row);
    if (
      !messageKey ||
      !normalizeQoderTokens(row?.token_info) ||
      !coerceEpochMs(row?.gmt_create)
    ) {
      continue;
    }
    const requestKey =
      normalizeMessageKeyPart(row?.request_id) ||
      normalizeMessageKeyPart(row?.session_id) ||
      messageKey;
    if (!requestOwners.has(requestKey)) requestOwners.set(requestKey, messageKey);
  }
  const cb = typeof onProgress === "function" ? onProgress : null;
  let messagesProcessed = 0;
  let eventsAggregated = 0;

  for (let index = 0; index < rows.length; index++) {
    const row = rows[index];
    const messageKey = qoderMessageKey(row);
    const currentBase = normalizeQoderTokens(row?.token_info);
    const timestampMs = coerceEpochMs(row?.gmt_create);
    const bucketStart = timestampMs
      ? toUtcHalfHourStart(new Date(timestampMs).toISOString())
      : null;
    if (!messageKey || !currentBase || !bucketStart) {
      messagesProcessed += 1;
      continue;
    }

    const requestKey =
      normalizeMessageKeyPart(row?.request_id) ||
      normalizeMessageKeyPart(row?.session_id) ||
      messageKey;
    const previous = qoderState.messages[messageKey];
    // Recompute request ownership from the complete ordered DB snapshot on
    // every pass. Qoder can attach token_info to an earlier assistant row only
    // after a later row was already counted; retaining the old per-message
    // owner in that case inflates one request to two conversations.
    const conversationCount = requestOwners.get(requestKey) === messageKey ? 1 : 0;

    const currentTotals = {
      ...currentBase,
      conversation_count: conversationCount,
    };
    const model = qoderModelFromRow(row);
    let projectKey = null;
    let projectRef = null;
    if (projectEnabled) {
      const projectPath = qoderProjectPath(row);
      if (projectPath) {
        const context = await resolveProjectContextForPath({
          startDir: wsl.mapWslCwdToUnc(projectPath, dbPath),
          projectMetaCache,
          publicRepoCache,
          publicRepoResolver,
          projectState,
        });
        projectKey = context?.projectKey || null;
        projectRef = context?.projectRef || null;
      }
    }

    const previousTotals =
      previous?.totals && typeof previous.totals === "object" ? previous.totals : null;
    const unchanged =
      previousTotals &&
      totalsKey(previousTotals) === totalsKey(currentTotals) &&
      previous.bucketStart === bucketStart &&
      previous.model === model &&
      (previous.projectKey || null) === projectKey;
    if (!unchanged) {
      if (previousTotals && previous.bucketStart && previous.model) {
        const oldBucket = getHourlyBucket(
          hourlyState,
          sourceKey,
          previous.model,
          previous.bucketStart,
        );
        subtractTotals(oldBucket.totals, previousTotals);
        touchedBuckets.add(bucketKey(sourceKey, previous.model, previous.bucketStart));
        if (projectEnabled && previous.projectKey) {
          const oldProjectBucket = getProjectBucket(
            projectState,
            previous.projectKey,
            sourceKey,
            previous.bucketStart,
            previous.projectRef || null,
          );
          subtractTotals(oldProjectBucket.totals, previousTotals);
          projectTouchedBuckets.add(
            projectBucketKey(previous.projectKey, sourceKey, previous.bucketStart),
          );
        }
      }

      const bucket = getHourlyBucket(hourlyState, sourceKey, model, bucketStart);
      addTotals(bucket.totals, currentTotals);
      touchedBuckets.add(bucketKey(sourceKey, model, bucketStart));
      if (projectEnabled && projectKey) {
        const projectBucket = getProjectBucket(
          projectState,
          projectKey,
          sourceKey,
          bucketStart,
          projectRef,
        );
        addTotals(projectBucket.totals, currentTotals);
        projectTouchedBuckets.add(projectBucketKey(projectKey, sourceKey, bucketStart));
      }
      qoderState.messages[messageKey] = {
        totals: currentTotals,
        conversationCount,
        requestKey,
        bucketStart,
        model,
        projectKey,
        projectRef,
        updatedAt: new Date().toISOString(),
      };
      eventsAggregated += 1;
    }

    messagesProcessed += 1;
    if (cb) {
      cb({
        index: index + 1,
        total: rows.length,
        messagesProcessed,
        eventsAggregated,
        bucketsQueued: touchedBuckets.size,
      });
    }
  }

  const bucketsQueued = await enqueueTouchedBuckets({
    queuePath,
    hourlyState,
    touchedBuckets,
  });
  const projectBucketsQueued = projectEnabled
    ? await enqueueTouchedProjectBuckets({
        projectQueuePath,
        projectState,
        projectTouchedBuckets,
      })
    : 0;
  const updatedAt = new Date().toISOString();
  hourlyState.updatedAt = updatedAt;
  qoderState.updatedAt = updatedAt;
  cursors.hourly = hourlyState;
  cursors[cursorKey] = qoderState;
  if (projectState) {
    projectState.updatedAt = updatedAt;
    cursors.projectHourly = projectState;
  }
  return { messagesProcessed, eventsAggregated, bucketsQueued, projectBucketsQueued };
}

// ── Qoder (new) — ~/.qoder/projects JSONL (com.qoder.app.stable, 2026-08+) ──
//
// Qoder 2026-08 (app 0.1.2+) migrated from SharedClientCache/cache/db/local.db
// to Electron main.sqlite + ~/.qoder/projects/<slug>/<sessionId>.jsonl.
// The new transcript's message.usage no longer carries prompt_tokens — it is a
// credit-billed SDK: {input_tokens:0, output_tokens:0, credits:3.2, billable:true}.
// Only rows with authoritative token fields are counted: credit-only usage
// without tokens is intentionally not counted (usage stays unsupported, no
// token delta) because there is no first-party evidence for a credit→token
// rate. Cost was never estimated — no authoritative credit→USD rate is
// published, so total_cost_usd stays 0.
// Old local.db is kept as a legacy fallback; both sources now use distinct
// cursor namespaces (qoder vs qoderNew) via disjoint messageKey prefixes
// (row: vs jsonl:) but upload under the same source="qoder".

function resolveQoderProjectsDir({ home = os.homedir(), env = process.env, platform = process.platform, deps = {} } = {}) {
  const override = typeof env.QODER_PROJECTS_DIR === "string" && env.QODER_PROJECTS_DIR.trim()
    ? path.resolve(env.QODER_PROJECTS_DIR.trim())
    : null;
  if (override) return override;
  // QODER_HOME points at the app support dir for the legacy DB; the new
  // projects dir is always ~/.qoder regardless of QODER_HOME.
  // On Windows also probe WSL distro home (same pattern as other providers).
  if (platform === "win32" && !env.QODER_PROJECTS_DIR) {
    const discoverWslHome = deps.discoverWslHome || wsl.discoverWslHome;
    const wslRoot = wsl.shouldProbeWsl(env) ? discoverWslHome(".qoder", { ...deps, env }) : null;
    if (wslRoot) {
      const wslProjects = path.join(wslRoot, "projects");
      if ((deps.existsSync || fssync.existsSync)(wslProjects)) return wslProjects;
    }
  }
  return path.join(home, ".qoder", "projects");
}

function resolveQoderCnProjectsDir({ home = os.homedir(), env = process.env, platform = process.platform, deps = {} } = {}) {
  const override = typeof env.QODER_CN_PROJECTS_DIR === "string" && env.QODER_CN_PROJECTS_DIR.trim()
    ? path.resolve(env.QODER_CN_PROJECTS_DIR.trim())
    : null;
  if (override) return override;
  // The new CN app (com.qodercn.app.stable, 2026-08+) keeps its sessions in
  // ~/.qoder-cn/projects — a sibling of the international ~/.qoder, not a
  // shared directory. Pointing CN at ~/.qoder/projects made the "CN dir
  // diverges from international" guards in sync.js/status.js always false,
  // so new-version CN JSONL usage was silently never parsed (and on
  // international-only installs would have double-counted under qoder-cn).
  if (platform === "win32" && !env.QODER_CN_PROJECTS_DIR) {
    const discoverWslHome = deps.discoverWslHome || wsl.discoverWslHome;
    const wslRoot = wsl.shouldProbeWsl(env) ? discoverWslHome(".qoder-cn", { ...deps, env }) : null;
    if (wslRoot) {
      const wslProjects = path.join(wslRoot, "projects");
      if ((deps.existsSync || fssync.existsSync)(wslProjects)) return wslProjects;
    }
  }
  return path.join(home, ".qoder-cn", "projects");
}

async function listQoderNewSessionFiles(projectsDir) {
  const out = [];
  if (!projectsDir || !fssync.existsSync(projectsDir)) return out;
  async function walk(dir) {
    const entries = await safeReadDir(dir);
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        await walk(p);
      } else if (e.isFile() && e.name.endsWith(".jsonl")) {
        out.push(p);
      }
    }
  }
  await walk(projectsDir);
  out.sort((a, b) => a.localeCompare(b));
  return out;
}

function qoderStripCustomProviderPrefix(model) {
  return (typeof model === "string" ? model : "").replace(
    /^qoder-custom-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\//i,
    "",
  );
}

function qoderNewModelFromRecord(record) {
  const msgModel = record?.message?.model;
  const direct = typeof msgModel === "string" ? msgModel.trim() : "";
  // CN BYOK routes embed an install-local provider UUID in the model id
  // ("qoder-custom-<uuid>/glm-5.3-flash"). Keep the bare model id so bucket
  // keys stay stable across reinstalls and don't fragment per user; official
  // ids (e.g. "qmodel_38max") have no prefix and pass through unchanged.
  return normalizeModelInput(qoderStripCustomProviderPrefix(direct)) || "qoder-agent";
}

// Qoder transcripts record the session's selected model as runtime-config rows
// (upstream TT #1092): assistant rows stamped model:"auto" inherit the latest
// runtime-config model at or before their own timestamp. A later config must
// not rewrite earlier turns, and a session that really selected Auto stays
// "auto" so the unresolved router stays distinguishable in the model tab.
function resolveQoderRuntimeAutoModel(configTimeline, tsMs) {
  if (!Array.isArray(configTimeline) || !configTimeline.length) return null;
  let hit = null;
  for (const entry of configTimeline) {
    if (entry.tsMs <= tsMs) hit = entry;
    else break;
  }
  if (!hit || hit.model === "auto") return null;
  return hit.model;
}

function qoderNewMessageKey(record, filePath, lineIndex = 0) {
  const msgId = normalizeMessageKeyPart(record?.message?.id)
    || normalizeMessageKeyPart(record?.uuid)
    || normalizeMessageKeyPart(record?.id)
    || null;
  const sessionId = normalizeMessageKeyPart(record?.sessionId || record?.session_id);
  // Prefix to avoid collision with legacy row: keys; fallback includes line index
  // so multiple no-id records in the same file remain distinct.
  const fallbackSuffix = Number.isFinite(lineIndex) ? `${filePath}:${lineIndex}` : filePath;
  if (sessionId && msgId) return `jsonl:${sessionId}|${msgId}`;
  if (msgId) return `jsonl:${msgId}`;
  if (sessionId) return `jsonl:${sessionId}|${record?.uuid || fallbackSuffix}`;
  return `jsonl:${fallbackSuffix}|${record?.uuid || ""}`;
}

function qoderNewTimestampMs(record) {
  return coerceEpochMs(record?.timestamp)
    || coerceEpochMs(record?.message?.timestamp)
    || parseIsoTimestampMs(record?.timestamp)
    || parseIsoTimestampMs(record?.message?.timestamp)
    || 0;
}

// Qoder's remote-chat route (CLI 1.1.8x, agent 1.1.79+) copies Chat Completions
// prompt_tokens straight into input_tokens, so it already includes the cache
// counts — same contract as legacy normalizeQoderTokens. Those records also
// carry context_usage_ratio (= input_tokens / context window), which is only
// meaningful for a cache-inclusive prompt count. Rows without it (older
// Anthropic-shaped CN/BYOK transcripts) or whose cache counts exceed input
// stay disjoint. Upstream TT #1109 (2026-11-13).
//
// 2026-11-14 history: introduced in 1.30.1, reverted in 1.30.2 after a local
// scan found 262 session files all credit-only (token fields permanently 0 —
// the split can never fire on the OWNER's data), then re-introduced in 1.30.3
// for the open-source release: BYOK users' data never appears on the owner's
// machine, so "wait for local rows" was the wrong verification unit — upstream
// shipped it in v1.5.19/v1.5.20 with no follow-up hotfix, and the guarded
// predicate (ratio present AND cache ≤ input) leaves disjoint rows untouched.
// Watch item in KNOWN_ISSUES: if a future Qoder build emits ratio on disjoint
// rows, this split would under-count input — check upstream qoder commits.
function isQoderCacheInclusiveUsage(usage) {
  const ratio = usage?.context_usage_ratio;
  return typeof ratio === "number" && Number.isFinite(ratio);
}

function normalizeQoderNewTokens(usage) {
  if (!usage || typeof usage !== "object") return null;
  const credits = Number(usage.credits ?? usage.original_credits ?? 0);
  let input = Number(usage.input_tokens ?? 0);
  let cached = Number(usage.cache_read_input_tokens ?? usage.cached_tokens ?? 0);
  let cacheCreation = Number(usage.cache_creation_input_tokens ?? 0);
  let output = Number(usage.output_tokens ?? 0);
  // Guard against malformed numbers (NaN/Infinity/negative) — align with
  // legacy normalizeQoderTokens which returns null on such input.
  if (!Number.isFinite(input) || input < 0) input = 0;
  if (!Number.isFinite(cached) || cached < 0) cached = 0;
  if (!Number.isFinite(cacheCreation) || cacheCreation < 0) cacheCreation = 0;
  if (!Number.isFinite(output) || output < 0) output = 0;
  // Only rows with authoritative token fields are counted; anything else
  // falls through to null (unsupported, no token delta).
  if (input > 0 || cached > 0 || cacheCreation > 0 || output > 0) {
    const inp = Math.max(0, Math.trunc(input));
    const cach = Math.max(0, Math.trunc(cached));
    const out = Math.max(0, Math.trunc(output));
    const cc = Math.max(0, Math.trunc(cacheCreation));
    const inclusive = isQoderCacheInclusiveUsage(usage) && cach + cc <= inp;
    const ordinary = inclusive ? inp - cach - cc : inp;
    const total = ordinary + cach + cc + out;
    return {
      input_tokens: ordinary,
      cached_input_tokens: cach,
      cache_creation_input_tokens: cc,
      output_tokens: out,
      reasoning_output_tokens: 0,
      total_tokens: total,
      billable_total_tokens: total,
      credits: Number.isFinite(credits) && credits > 0 ? credits : 0,
      usage_precision: null,
    };
  }
  // Credit-only usage without authoritative token fields is intentionally
  // not counted (no token delta): there is no first-party evidence for a
  // credit→token rate. The caller still counts billable messages as
  // conversation activity.
  return null;
}

async function parseQoderNewIncremental({
  sessionFiles,
  cursors,
  queuePath,
  projectQueuePath,
  onProgress,
  sourceKey = "qoder",
  cursorKey = "qoderNew",
  publicRepoResolver,
} = {}) {
  await ensureDir(path.dirname(queuePath));
  const files = Array.isArray(sessionFiles) ? sessionFiles : [];
  // One-time migration: pre-#549 stored JSONL keys under the legacy "qoder"
  // cursor (same namespace as SQLite). Move them to the new isolated namespace
  // so history is not double-counted and legacy multi-install state is preserved.
  if (cursorKey === "qoderNew" && cursors?.qoder && !cursors?.qoderNew) {
    const legacy = normalizeQoderState(cursors.qoder);
    const jsonlEntries = Object.entries(legacy.messages).filter(([k]) => k.startsWith("jsonl:"));
    if (jsonlEntries.length > 0) {
      const migrated = {};
      for (const [k, v] of jsonlEntries) {
        migrated[k] = v;
        delete legacy.messages[k];
      }
      cursors.qoderNew = { messages: migrated, updatedAt: legacy.updatedAt || new Date().toISOString() };
    }
  }
  if (cursorKey === "qoderCnNew" && cursors?.["qoder-cn"] && !cursors?.["qoderCnNew"]) {
    const legacy = normalizeQoderState(cursors["qoder-cn"]);
    const jsonlEntries = Object.entries(legacy.messages).filter(([k]) => k.startsWith("jsonl:"));
    if (jsonlEntries.length > 0) {
      const migrated = {};
      for (const [k, v] of jsonlEntries) {
        migrated[k] = v;
        delete legacy.messages[k];
      }
      cursors["qoderCnNew"] = { messages: migrated, updatedAt: legacy.updatedAt || new Date().toISOString() };
    }
  }
  const hourlyState = normalizeHourlyState(cursors?.hourly);
  const qoderState = normalizeQoderState(cursors?.[cursorKey]);
  const projectEnabled = typeof projectQueuePath === "string" && projectQueuePath.length > 0;
  const projectState = projectEnabled ? normalizeProjectState(cursors?.projectHourly) : null;
  const projectTouchedBuckets = projectEnabled ? new Set() : null;
  const projectMetaCache = projectEnabled ? new Map() : null;
  const publicRepoCache = projectEnabled ? new Map() : null;
  const touchedBuckets = new Set();
  const cb = typeof onProgress === "function" ? onProgress : null;

  // Build current snapshot from all JSONL files
  const currentByKey = new Map();
  const fileCount = files.length;
  for (let fileIdx = 0; fileIdx < files.length; fileIdx++) {
    const filePath = files[fileIdx];
    let raw;
    try {
      raw = await fs.readFile(filePath, "utf8");
    } catch (_e) {
      continue;
    }
    const lines = raw.split("\n");
    // First pass: collect this file's runtime-config timeline (#1092 port).
    // Both Qoder editions share this parser and the file IS the session
    // (filename = sessionId), so one timeline per file is the whole lookup.
    const runtimeConfigTimeline = [];
    for (const line of lines) {
      if (!line.includes("runtime-config")) continue;
      let cfg;
      try {
        cfg = JSON.parse(line);
      } catch (_e) {
        continue;
      }
      if (cfg?.type !== "runtime-config") continue;
      const cfgTsMs = typeof cfg.timestamp === "number" && Number.isFinite(cfg.timestamp)
        ? cfg.timestamp
        : Date.parse(cfg.timestamp);
      if (!Number.isFinite(cfgTsMs)) continue;
      const cfgModel = normalizeModelInput(qoderStripCustomProviderPrefix(cfg.model)) || "auto";
      runtimeConfigTimeline.push({ tsMs: cfgTsMs, model: cfgModel });
    }
    runtimeConfigTimeline.sort((a, b) => a.tsMs - b.tsMs);
    for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
      const line = lines[lineIdx];
      if (!line.trim()) continue;
      let record;
      try {
        record = JSON.parse(line);
      } catch (_e) {
        continue;
      }
      if (record?.type !== "assistant") continue;
      const msg = record?.message;
      if (!msg || msg.role !== "assistant") continue;
      // Skip synthetic sub-agent streaming chunks that carry no usage
      const usage = msg.usage;
      if (!usage || typeof usage !== "object") continue;
      const base = normalizeQoderNewTokens(usage);
      // Credit-billed editions (qoder / qoder-cn) report every round with all
      // token counters zeroed, so `base` is always null and only the
      // billable-zero-token exemption can let a round through. Qoder's 2026-11
      // client builds stamp `billable: false` on ~96% of those rounds (they are
      // still charged in credits), which silently turned both sources dark:
      // 21.8k CN rounds and 18.4k credits were dropped while the panel showed
      // nothing. `billable` must therefore not gate inclusion for these two
      // sources — keep the honest zero-token row instead (no invented tokens,
      // no credit→token rate exists). Other providers keep the strict gate.
      const creditBilledSource = sourceKey === "qoder" || sourceKey === "qoder-cn";
      if (!base && !creditBilledSource) continue;
      const timestampMs = qoderNewTimestampMs(record);
      if (!timestampMs) continue;
      const bucketStart = toUtcHalfHourStart(new Date(timestampMs).toISOString());
      if (!bucketStart) continue;
      const messageKey = qoderNewMessageKey(record, filePath, lineIdx);
      if (!messageKey) continue;
      const model = qoderNewModelFromRecord(record);
      // #1092 port: "auto" rows inherit the runtime-config model at or before
      // their own timestamp; unresolved sessions keep the literal "auto".
      const resolvedModel = model === "auto"
        ? resolveQoderRuntimeAutoModel(runtimeConfigTimeline, timestampMs) || model
        : model;
      const totals = base ? {
        input_tokens: base.input_tokens,
        cached_input_tokens: base.cached_input_tokens,
        cache_creation_input_tokens: base.cache_creation_input_tokens,
        output_tokens: base.output_tokens,
        reasoning_output_tokens: 0,
        total_tokens: base.total_tokens,
        billable_total_tokens: base.billable_total_tokens,
        total_cost_usd: 0,
        usage_precision: base.usage_precision || undefined,
        conversation_count: 1,
      } : {
        input_tokens: 0,
        cached_input_tokens: 0,
        cache_creation_input_tokens: 0,
        output_tokens: 0,
        reasoning_output_tokens: 0,
        total_tokens: 0,
        billable_total_tokens: 0,
        total_cost_usd: 0,
        conversation_count: 1,
      };
      let projectKey = null;
      let projectRef = null;
      if (projectEnabled) {
        const rawCwd = typeof record?.cwd === "string" ? record.cwd.trim() : "";
        if (rawCwd) {
          const startDir = wsl.mapWslCwdToUnc(rawCwd, filePath);
          const context = await resolveProjectContextForPath({
            startDir,
            projectMetaCache,
            publicRepoCache,
            publicRepoResolver,
            projectState,
          });
          projectKey = context?.projectKey || null;
          projectRef = context?.projectRef || null;
        }
      }
      currentByKey.set(messageKey, {
        totals,
        bucketStart,
        model: resolvedModel,
        projectKey,
        projectRef,
        filePath,
      });
    }
    if (cb && (fileIdx % 50 === 0 || fileIdx === files.length - 1)) {
      cb({
        index: fileIdx + 1,
        total: fileCount,
        messagesProcessed: currentByKey.size,
        eventsAggregated: 0,
        bucketsQueued: 0,
      });
    }
  }

  let messagesProcessed = currentByKey.size;
  let eventsAggregated = 0;

  // Subtract contributions that disappeared or changed
  for (const [key, prev] of Object.entries(qoderState.messages)) {
    if (!key.startsWith("jsonl:")) continue;
    const cur = currentByKey.get(key);
    const unchanged = cur
      && totalsKey(prev.totals) === totalsKey(cur.totals)
      && prev.bucketStart === cur.bucketStart
      && prev.model === cur.model
      && (prev.projectKey || null) === (cur.projectKey || null)
      && (prev.totals?.total_cost_usd || 0) === (cur.totals.total_cost_usd || 0);
    if (unchanged) continue;
    if (prev.totals && prev.bucketStart && prev.model) {
      const oldBucket = getHourlyBucket(hourlyState, sourceKey, prev.model, prev.bucketStart);
      subtractTotals(oldBucket.totals, prev.totals);
      touchedBuckets.add(bucketKey(sourceKey, prev.model, prev.bucketStart));
      if (projectEnabled && prev.projectKey) {
        const oldProjectBucket = getProjectBucket(projectState, prev.projectKey, sourceKey, prev.bucketStart, prev.projectRef || null);
        subtractTotals(oldProjectBucket.totals, prev.totals);
        projectTouchedBuckets.add(projectBucketKey(prev.projectKey, sourceKey, prev.bucketStart));
      }
    }
    if (cur) {
      const bucket = getHourlyBucket(hourlyState, sourceKey, cur.model, cur.bucketStart);
      addTotals(bucket.totals, cur.totals);
      if (cur.totals.usage_precision) bucket.usage_precision = cur.totals.usage_precision;
      // addTotals handles total_cost_usd via USD_TICKS, but credits cost is small; ensure it accumulates
      touchedBuckets.add(bucketKey(sourceKey, cur.model, cur.bucketStart));
      if (projectEnabled && cur.projectKey) {
        const projectBucket = getProjectBucket(projectState, cur.projectKey, sourceKey, cur.bucketStart, cur.projectRef);
        addTotals(projectBucket.totals, cur.totals);
        if (cur.totals.usage_precision) projectBucket.usage_precision = cur.totals.usage_precision;
        projectTouchedBuckets.add(projectBucketKey(cur.projectKey, sourceKey, cur.bucketStart));
      }
      qoderState.messages[key] = {
        totals: cur.totals,
        conversationCount: cur.totals.conversation_count,
        bucketStart: cur.bucketStart,
        model: cur.model,
        projectKey: cur.projectKey,
        projectRef: cur.projectRef,
        updatedAt: new Date().toISOString(),
      };
      eventsAggregated += 1;
    } else {
      delete qoderState.messages[key];
      eventsAggregated += 1;
    }
  }

  // Add brand-new keys
  for (const [key, cur] of currentByKey.entries()) {
    if (qoderState.messages[key]) continue;
    const bucket = getHourlyBucket(hourlyState, sourceKey, cur.model, cur.bucketStart);
    addTotals(bucket.totals, cur.totals);
    if (cur.totals.usage_precision) bucket.usage_precision = cur.totals.usage_precision;
    touchedBuckets.add(bucketKey(sourceKey, cur.model, cur.bucketStart));
    if (projectEnabled && cur.projectKey) {
      const projectBucket = getProjectBucket(projectState, cur.projectKey, sourceKey, cur.bucketStart, cur.projectRef);
      addTotals(projectBucket.totals, cur.totals);
      if (cur.totals.usage_precision) projectBucket.usage_precision = cur.totals.usage_precision;
      projectTouchedBuckets.add(projectBucketKey(cur.projectKey, sourceKey, cur.bucketStart));
    }
    qoderState.messages[key] = {
      totals: cur.totals,
      conversationCount: cur.totals.conversation_count,
      bucketStart: cur.bucketStart,
      model: cur.model,
      projectKey: cur.projectKey,
      projectRef: cur.projectRef,
      updatedAt: new Date().toISOString(),
    };
    eventsAggregated += 1;
  }

  const bucketsQueued = await enqueueTouchedBuckets({ queuePath, hourlyState, touchedBuckets });
  const projectBucketsQueued = projectEnabled
    ? await enqueueTouchedProjectBuckets({ projectQueuePath, projectState, projectTouchedBuckets })
    : 0;
  const updatedAt = new Date().toISOString();
  hourlyState.updatedAt = updatedAt;
  qoderState.updatedAt = updatedAt;
  cursors.hourly = hourlyState;
  cursors[cursorKey] = qoderState;
  if (projectState) {
    projectState.updatedAt = updatedAt;
    cursors.projectHourly = projectState;
  }
  return { messagesProcessed, eventsAggregated, bucketsQueued, projectBucketsQueued };
}

// ── Claude Science (Anthropic's local research workbench, issue #246) ──
//
// Claude Science keeps all of its state in a SQLite database named
// `operon-cli.db`. There is no native Windows build — on Windows the app runs
// INSIDE WSL, so the DB lives on the distro's ext4 home, not under %USERPROFILE%
// (see resolveClaudeScienceDbPaths).
//
// Per-frame token usage lives on the `frames` table. A row is one agent
// session/sub-session and records its OWN counters; Claude Science's own
// per-conversation rollup (`sumTokensForRoot`) plainly sums every row under a
// root, so summing across frames never double-counts a parent's children.
//
// TWO load-bearing quirks, both verified against real frames by reproducing
// Claude Science's own cost function to 6 significant figures:
//
//  1. `input_tokens` is OpenAI-style — it ALREADY INCLUDES cache reads and
//     writes. Claude Science's accumulator adds `totalInputTokens`
//     (= cacheRead + cacheWrite + uncached), not the Anthropic API's
//     `input_tokens`. Treating the column as pure non-cached input prices cache
//     reads at the full input rate and inflates cost ~5.6x, while also counting
//     the cache columns twice in total_tokens (~1.97x). Subtract them back out.
//  2. `aux_*` are real, billable usage from background helper calls (rolling
//     compaction, compaction summaries, artifact provenance extraction,
//     biosecurity screening, memory extraction). They are DISJOINT from the
//     headline columns — the summarizer call is issued with
//     `skip_cost_accumulation: true` so it bypasses the main accumulator — and
//     Claude Science's own rollup adds them in. Dropping them under-counts by
//     ~11.5%. `aux_input_tokens` carries the same cache-inclusive convention.
//
//     Known approximation: aux tokens get priced at the frame's headline model
//     rate, but the helper calls actually run on a cheaper model, and Claude
//     Science does not persist which one (nor a per-aux cache split — the
//     aux_cache_* columns come back NULL even when aux_cost implies cache
//     reads). Measured on real frames, that overprices the aux slice ~2.4x,
//     i.e. ~20% high on the frame total. Counting the tokens and accepting a
//     bounded cost skew beats dropping 11.5% of usage outright, but if Claude
//     Science ever records the aux model, price that slice separately.
//
// `token_class_usage` is deliberately NOT read: it is an attribution *slice* of
// the same tokens (assistant_prose / tool_calls / thinking / …), so its classes
// sum back to the columns above and adding it would double count.
// The cache and aux columns arrived in later drizzle migrations, so build the
// SELECT from PRAGMA table_info rather than naming them blindly — an older
// operon-cli.db must degrade to the columns it has instead of erroring the
// whole provider out.
//
// The usage predicate doubles as the seed-frame filter: a fresh install ships
// four Anthropic demo frames whose token columns are all NULL. Their
// `context_data` JSON still carries the demo run's real numbers (~23.6M tokens
// / $28.5), which is exactly why this parser reads columns and never that blob.
const CLAUDE_SCIENCE_TOKEN_COLUMNS = [
  "input_tokens",
  "output_tokens",
  "cache_read_tokens",
  "cache_write_tokens",
  "aux_input_tokens",
  "aux_output_tokens",
  "aux_cache_read_tokens",
  "aux_cache_write_tokens",
];

function buildClaudeScienceFramesQuery(columnNames) {
  const columns = new Set(columnNames);
  const optional = (col) => (columns.has(col) ? col : `NULL AS ${col}`);
  const present = CLAUDE_SCIENCE_TOKEN_COLUMNS.filter((col) => columns.has(col));
  const where = present.length
    ? `WHERE ${present.map((col) => `COALESCE(${col}, 0) <> 0`).join("\n   OR ")}`
    : "WHERE 0";
  return `
SELECT
  id,
  parent_frame_id,
  model,
  ${CLAUDE_SCIENCE_TOKEN_COLUMNS.map(optional).join(",\n  ")},
  created_at,
  ${optional("updated_at")},
  ${optional("completed_at")}
FROM frames
${where}
ORDER BY created_at, id
`;
}

// `operon.db` is the pre-rename filename; both are still probed.
const CLAUDE_SCIENCE_DB_FILENAMES = ["operon-cli.db", "operon.db"];

function resolveClaudeScienceRoot({ home = os.homedir(), env = process.env } = {}) {
  const override =
    typeof env.CLAUDE_SCIENCE_HOME === "string" && env.CLAUDE_SCIENCE_HOME.trim()
      ? path.resolve(env.CLAUDE_SCIENCE_HOME.trim())
      : null;
  return override || path.join(home, ".claude-science");
}

function claudeScienceDbsUnderRoot(root) {
  const out = [];
  if (!root) return out;
  for (const name of CLAUDE_SCIENCE_DB_FILENAMES) {
    const candidate = path.join(root, name);
    if (fssync.existsSync(candidate)) out.push(candidate);
  }
  // Multi-org installs keep one DB per org under orgs/<slug>/.
  const orgsDir = path.join(root, "orgs");
  let orgs = [];
  try {
    orgs = fssync.readdirSync(orgsDir, { withFileTypes: true });
  } catch (_e) {
    orgs = [];
  }
  for (const org of orgs) {
    if (!org.isDirectory()) continue;
    for (const name of CLAUDE_SCIENCE_DB_FILENAMES) {
      const candidate = path.join(orgsDir, org.name, name);
      if (fssync.existsSync(candidate)) out.push(candidate);
    }
  }
  return out;
}

// Every Claude Science DB on this machine. There is no native Windows build —
// Windows users run the app inside WSL, so on win32 the distro home is probed
// too (same pattern as the other WSL-aware providers). Returns [] when nothing
// is installed.
function resolveClaudeScienceDbPaths({ home = os.homedir(), env = process.env, deps = {} } = {}) {
  const explicit =
    typeof env.CLAUDE_SCIENCE_DB_PATH === "string" && env.CLAUDE_SCIENCE_DB_PATH.trim()
      ? path.resolve(env.CLAUDE_SCIENCE_DB_PATH.trim())
      : null;
  if (explicit) return fssync.existsSync(explicit) ? [explicit] : [];

  const roots = [resolveClaudeScienceRoot({ home, env })];
  const platform = deps.platform || process.platform;
  if (platform === "win32" && !env.CLAUDE_SCIENCE_HOME) {
    const discoverWslHome = deps.discoverWslHome || wsl.discoverWslHome;
    const wslRoot = wsl.shouldProbeWsl(env)
      ? discoverWslHome(".claude-science", { ...deps, env })
      : null;
    if (wslRoot) roots.push(wslRoot);
  }

  const seen = new Set();
  const out = [];
  for (const root of roots) {
    for (const dbPath of claudeScienceDbsUnderRoot(root)) {
      if (seen.has(dbPath)) continue;
      seen.add(dbPath);
      out.push(dbPath);
    }
  }
  return out;
}

// Kept for the default single-install path (and its existing callers/tests):
// the conventional location, whether or not it exists yet.
function resolveClaudeScienceDbPath({ home = os.homedir(), env = process.env } = {}) {
  const explicit =
    typeof env.CLAUDE_SCIENCE_DB_PATH === "string" && env.CLAUDE_SCIENCE_DB_PATH.trim()
      ? env.CLAUDE_SCIENCE_DB_PATH.trim()
      : null;
  if (explicit) return path.resolve(explicit);
  return path.join(resolveClaudeScienceRoot({ home, env }), "operon-cli.db");
}

async function readClaudeScienceFrames(dbPath, sqliteOptions = {}) {
  if (!dbPath || !fssync.existsSync(dbPath)) return [];
  const options = { label: "Claude Science", readOnly: true, ...sqliteOptions };

  // On Windows the DB lives inside WSL and is read over a \\wsl.localhost\ UNC
  // path. operon-cli.db runs in WAL mode (its -wal/-shm sidecars must be read
  // consistently with the main file), and SQLite over the 9p/UNC bridge can
  // fail to open the WAL or read a torn state. Snapshot to a local temp copy
  // first — same guard every other WSL-aware provider uses — and run BOTH the
  // PRAGMA probe and the frames read against that one consistent copy.
  let snapshot = null;
  let effectiveDbPath = dbPath;
  if (isUncPath(dbPath)) {
    try {
      snapshot = snapshotSqliteDb(dbPath);
      effectiveDbPath = snapshot.path;
    } catch (_e) {
      // Snapshot failed (permissions, transient I/O) — fall through to a direct
      // read so the non-UNC case never regresses.
    }
  }

  try {
    const pragmaRows = await readSqliteJsonRowsAsync(
      effectiveDbPath,
      "PRAGMA table_info(frames)",
      options,
    );
    const columnNames = pragmaRows.map((row) => row?.name).filter(Boolean);
    // No `frames` table at all (wrong DB / pre-frames build) — not an error.
    if (columnNames.length === 0) return [];
    return await readSqliteJsonRowsAsync(
      effectiveDbPath,
      buildClaudeScienceFramesQuery(columnNames),
      options,
    );
  } finally {
    if (snapshot) snapshot.cleanup();
  }
}

// `input` here is cache-inclusive (see the header note), so peel the cache
// columns back off to recover pure non-cached input. Main and aux counters are
// clamped independently — mixing them before the subtraction would let one
// group's cache mask the other's shortfall.
function claudeScienceUncachedInput(input, cacheRead, cacheWrite) {
  return Math.max(0, toNonNegativeInt(input) - toNonNegativeInt(cacheRead) - toNonNegativeInt(cacheWrite));
}

function normalizeClaudeScienceTokens(row) {
  const uncachedInput =
    claudeScienceUncachedInput(row?.input_tokens, row?.cache_read_tokens, row?.cache_write_tokens) +
    claudeScienceUncachedInput(
      row?.aux_input_tokens,
      row?.aux_cache_read_tokens,
      row?.aux_cache_write_tokens,
    );
  const output = toNonNegativeInt(row?.output_tokens) + toNonNegativeInt(row?.aux_output_tokens);
  const cacheRead =
    toNonNegativeInt(row?.cache_read_tokens) + toNonNegativeInt(row?.aux_cache_read_tokens);
  const cacheWrite =
    toNonNegativeInt(row?.cache_write_tokens) + toNonNegativeInt(row?.aux_cache_write_tokens);
  const total = uncachedInput + output + cacheRead + cacheWrite;
  if (total <= 0) return null;
  return {
    input_tokens: uncachedInput,
    cached_input_tokens: cacheRead,
    cache_creation_input_tokens: cacheWrite,
    output_tokens: output,
    reasoning_output_tokens: 0,
    total_tokens: total,
    billable_total_tokens: total,
  };
}

function claudeScienceFrameTimestampMs(row) {
  return (
    coerceEpochMs(row?.completed_at) ||
    coerceEpochMs(row?.updated_at) ||
    coerceEpochMs(row?.created_at) ||
    // Tolerate ISO-8601 text timestamps in case a build stores them as strings.
    parseIsoTimestampMs(row?.completed_at) ||
    parseIsoTimestampMs(row?.updated_at) ||
    parseIsoTimestampMs(row?.created_at)
  );
}

function parseIsoTimestampMs(value) {
  if (typeof value !== "string" || !value.trim()) return 0;
  const ms = Date.parse(value.trim());
  return Number.isFinite(ms) && ms > 0 ? ms : 0;
}

// Idempotent, subtract-on-change aggregation keyed by frame id (mirrors the
// Qoder DB parser): frames are re-read in full on every sync, and a frame whose
// counters grew between syncs has its previous contribution removed from its old
// bucket before the new totals are added, so repeated syncs never inflate.
async function parseClaudeScienceIncremental({
  dbRows,
  cursors,
  queuePath,
  onProgress,
} = {}) {
  await ensureDir(path.dirname(queuePath));
  const rows = Array.isArray(dbRows) ? dbRows : [];
  const hourlyState = normalizeHourlyState(cursors?.hourly);
  const state = normalizeQoderState(cursors?.claudeScience);
  const touchedBuckets = new Set();
  const cb = typeof onProgress === "function" ? onProgress : null;
  let recordsProcessed = 0;
  let eventsAggregated = 0;

  for (let index = 0; index < rows.length; index++) {
    const row = rows[index];
    const frameId = normalizeMessageKeyPart(row?.id == null ? "" : String(row.id));
    const base = normalizeClaudeScienceTokens(row);
    const timestampMs = claudeScienceFrameTimestampMs(row);
    const bucketStart = timestampMs
      ? toUtcHalfHourStart(new Date(timestampMs).toISOString())
      : null;
    if (!frameId || !base || !bucketStart) {
      recordsProcessed += 1;
      continue;
    }

    // A root frame (no parent) is one user-facing conversation; nested child
    // frames are sub-agent turns of the same conversation and must not inflate
    // the conversation count.
    const isRoot = !normalizeMessageKeyPart(
      row?.parent_frame_id == null ? "" : String(row.parent_frame_id),
    );
    const currentTotals = { ...base, conversation_count: isRoot ? 1 : 0 };
    const model = normalizeModelInput(row?.model) || "claude-science";

    const previous = state.messages[frameId];
    const previousTotals =
      previous?.totals && typeof previous.totals === "object" ? previous.totals : null;
    const unchanged =
      previousTotals &&
      totalsKey(previousTotals) === totalsKey(currentTotals) &&
      previous.bucketStart === bucketStart &&
      previous.model === model;

    if (!unchanged) {
      if (previousTotals && previous.bucketStart && previous.model) {
        const oldBucket = getHourlyBucket(
          hourlyState,
          "claude-science",
          previous.model,
          previous.bucketStart,
        );
        subtractTotals(oldBucket.totals, previousTotals);
        touchedBuckets.add(bucketKey("claude-science", previous.model, previous.bucketStart));
      }
      const bucket = getHourlyBucket(hourlyState, "claude-science", model, bucketStart);
      addTotals(bucket.totals, currentTotals);
      touchedBuckets.add(bucketKey("claude-science", model, bucketStart));
      state.messages[frameId] = {
        totals: currentTotals,
        bucketStart,
        model,
        updatedAt: new Date().toISOString(),
      };
      eventsAggregated += 1;
    }

    recordsProcessed += 1;
    if (cb) {
      cb({
        index: index + 1,
        total: rows.length,
        recordsProcessed,
        eventsAggregated,
        bucketsQueued: touchedBuckets.size,
      });
    }
  }

  const bucketsQueued = await enqueueTouchedBuckets({ queuePath, hourlyState, touchedBuckets });
  const updatedAt = new Date().toISOString();
  if (bucketsQueued > 0) hourlyState.updatedAt = updatedAt;
  cursors.hourly = hourlyState;
  cursors.claudeScience = state;
  return { recordsProcessed, eventsAggregated, bucketsQueued };
}

// Resolve project context from DB message (no file path available)
async function resolveProjectContextForDb({
  msg,
  dbPath,
  projectMetaCache,
  publicRepoCache,
  publicRepoResolver,
  projectState,
}) {
  const cwd = msg?.path?.cwd;
  if (!cwd || typeof cwd !== "string") return null;
  return resolveProjectContextForPath({
    // The DB itself is read over the distro's UNC bridge on Windows, so its
    // path carries the prefix the recorded POSIX cwd needs (#374).
    startDir: wsl.mapWslCwdToUnc(cwd, dbPath),
    projectMetaCache,
    publicRepoCache,
    publicRepoResolver,
    projectState,
  });
}

// ── Cursor (API-based) ──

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

// Cursor exposes the same Grok Bot request in two feeds. Select one whole
// bucket, never add them together: an equal token basis means the event rows
// can replace the CSV rows for that half-hour; any disagreement leaves the CSV
// inventory intact.
function mergeCursorGrokBotUsage(csv, events) {
  const { isCursorGrokBot } = require("./cursor-config");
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

/**
 * Incremental parser for Cursor usage data fetched via API.
 *
 * Unlike other parsers that read local files, this one receives pre-parsed
 * CSV records from cursor-config.js and aggregates them into 30-min buckets.
 *
 * Incremental state is tracked in `cursors.cursorApi.lastRecordTimestamp`.
 */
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
  const { normalizeCursorUsage, isCursorGrokBot } = require("./cursor-config");
  const previousBotTotals = new Map();
  const csvRecords = Array.isArray(records) ? records : [];
  const botRecords = Array.isArray(grokBotRecords) ? grokBotRecords : [];
  records = mergeCursorGrokBotUsage(csvRecords, botRecords);
  const total = records.length;

  if (csvRecords.length > 0) {
    // Guard (2026-06 audit): only wipe buckets the fetched export can
    // actually rebuild. The wipe-then-refill design assumes the CSV is a
    // FULL-history export; if Cursor ever windows or truncates the export,
    // unconditionally zeroing every bucket would erase (and upload zeros
    // over) all history older than the response. Wiping from the earliest
    // record onward is identical for full exports and fail-safe for
    // partial ones.
    let earliestBucketStart = null;
    for (const record of csvRecords) {
      if (!record?.date) continue;
      const b = toUtcHalfHourStart(record.date);
      if (b && (!earliestBucketStart || b < earliestBucketStart)) earliestBucketStart = b;
    }
    // No parseable record date at all means the export is malformed —
    // refilling would add nothing, so wiping would zero out (and upload
    // zeros over) the entire history. Skip the wipe entirely.
    if (earliestBucketStart) {
      for (const [key, bucket] of Object.entries(hourlyState.buckets || {})) {
        const parsed = parseBucketKey(key);
        const sourceKey = normalizeSourceInput(parsed.source) || DEFAULT_SOURCE;
        if (sourceKey !== defaultSource || isCursorGrokBot(parsed.model)) continue;
        if (!bucket?.totals) continue;
        if (parsed.hourStart && parsed.hourStart < earliestBucketStart) continue;
        bucket.totals = initTotals();
        touchedBuckets.add(key);
      }
    }
  }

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

async function parseCodexLocalWorkIncremental({
  eventsPath,
  cursors,
  queuePath,
} = {}) {
  if (!eventsPath || !queuePath) return { recordsProcessed: 0, eventsAggregated: 0, bucketsQueued: 0 };
  let stat;
  try {
    stat = await fs.stat(eventsPath);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return { recordsProcessed: 0, eventsAggregated: 0, bucketsQueued: 0 };
  }
  if (!stat.isFile()) throw new Error("Codex local Work event path is not a file");
  const state = normalizeHourlyState(cursors?.hourly);
  const { writeJsonAtomicSync } = require("./atomic-json");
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
    const handle = await fs.open(eventsPath, "r");
    try {
      const { bytesRead } = await handle.read(prefix, 0, checkpointPrefixLength, 0);
      checkpointPrefixMatches = bytesRead === checkpointPrefixLength &&
        crypto.createHash("sha256").update(prefix).digest("hex") === checkpoint.prefixHash;
    } finally {
      await handle.close();
    }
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
    const { iterateQueueLines } = require("./upload-queue");
    const handle = await fs.open(eventsPath, "r");
    try {
      for await (const line of iterateQueueLines(handle, offset, stat.size)) {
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
    } finally {
      await handle.close();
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
  const finalStat = await fs.stat(eventsPath);
  if (finalStat.size < nextOffset) {
    throw new Error("Codex local Work event ledger changed during sync");
  }
  const prefixLength = Math.min(nextOffset, 64 * 1024);
  let prefixHash = null;
  if (prefixLength > 0) {
    const prefix = Buffer.alloc(prefixLength);
    const handle = await fs.open(eventsPath, "r");
    try {
      const { bytesRead } = await handle.read(prefix, 0, prefixLength, 0);
      if (bytesRead !== prefixLength) {
        throw new Error("Codex local Work event ledger changed during sync");
      }
      prefixHash = crypto.createHash("sha256").update(prefix).digest("hex");
    } finally {
      await handle.close();
    }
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
}

// ---------------------------------------------------------------------------
// Kiro token tracking (reads from devdata.sqlite or tokens_generated.jsonl)
// ---------------------------------------------------------------------------

// Kiro IDE (VS Code fork) globalStorage lives under the editor config root,
// which differs per platform: %APPDATA% on Windows, ~/.config on Linux/WSL,
// ~/Library/Application Support on macOS.
function resolveKiroBasePath(env = process.env) {
  const home = require("node:os").homedir();
  const suffix = ["Kiro", "User", "globalStorage", "kiro.kiroagent"];
  if (process.platform === "win32") {
    const appData = typeof env.APPDATA === "string" && env.APPDATA.trim().length > 0
      ? env.APPDATA.trim()
      : path.join(home, "AppData", "Roaming");
    return path.join(appData, ...suffix);
  }
  if (process.platform === "linux") {
    const configHome = typeof env.XDG_CONFIG_HOME === "string" && env.XDG_CONFIG_HOME.trim().length > 0
      ? env.XDG_CONFIG_HOME.trim()
      : path.join(home, ".config");
    return path.join(configHome, ...suffix);
  }
  return path.join(home, "Library", "Application Support", ...suffix);
}

function resolveKiroDbPath(basePath) {
  return path.join(basePath || resolveKiroBasePath(), "dev_data", "devdata.sqlite");
}

function resolveKiroJsonlPath(basePath) {
  return path.join(basePath || resolveKiroBasePath(), "dev_data", "tokens_generated.jsonl");
}

function readKiroDbTokens(dbPath, sinceId, sqliteOptions = {}) {
  if (!dbPath || !fssync.existsSync(dbPath)) return [];
  const minId = Number.isFinite(sinceId) && sinceId > 0 ? sinceId : 0;
  const sql = `SELECT id, model, provider, tokens_prompt, tokens_generated, timestamp FROM tokens_generated WHERE id > ${minId} ORDER BY id ASC`;

  // WSL installs are read over the \\wsl$ UNC bridge; sqlite3 cannot safely
  // open WAL databases there, so copy db (+ sidecars) to tmp first.
  let snapshot = null;
  let effectiveDbPath = dbPath;
  if (isUncPath(dbPath)) {
    try {
      snapshot = snapshotSqliteDb(dbPath);
      effectiveDbPath = snapshot.path;
    } catch (_e) { }
  }
  try {
    return readSqliteJsonRows(effectiveDbPath, sql, {
      label: "Kiro",
      maxBuffer: 10 * 1024 * 1024,
      timeout: 15_000,
      ...sqliteOptions,
    });
  } finally {
    if (snapshot) snapshot.cleanup();
  }
}

// Read Kiro token data from JSONL fallback (tokens_generated.jsonl).
// Each line: {"model":"agent","provider":"kiro","promptTokens":N,"generatedTokens":N}
// The fallback file does not include per-row timestamps, so newly appended rows are
// bucketed using the file mtime observed during this sync. We track a separate JSONL
// cursor so it never shares state with the SQLite path.
function countKiroJsonlLines(jsonlPath) {
  if (!jsonlPath || !fssync.existsSync(jsonlPath)) return 0;
  try {
    const raw = fssync.readFileSync(jsonlPath, "utf8");
    return raw.split("\n").filter((l) => l.trim()).length;
  } catch (_e) {
    return 0;
  }
}

function readKiroJsonlTokens(jsonlPath, sinceLineIndex) {
  if (!jsonlPath || !fssync.existsSync(jsonlPath)) {
    return { rows: [], lineCount: 0, reset: false };
  }
  const startLine = Number.isFinite(sinceLineIndex) && sinceLineIndex > 0 ? sinceLineIndex : 0;
  let raw;
  try {
    raw = fssync.readFileSync(jsonlPath, "utf8");
  } catch (_e) {
    return { rows: [], lineCount: 0, reset: false };
  }
  const lines = raw.split("\n").filter((l) => l.trim());
  const lineCount = lines.length;
  if (startLine > lineCount) {
    return { rows: [], lineCount, reset: true };
  }
  let mtime;
  try {
    mtime = fssync.statSync(jsonlPath).mtime.toISOString();
  } catch (_e) {
    mtime = new Date().toISOString();
  }
  const timestamp = mtime.replace("T", " ").replace("Z", "").slice(0, 19);
  const rows = [];
  for (let i = startLine; i < lines.length; i++) {
    try {
      const obj = JSON.parse(lines[i]);
      rows.push({
        id: i + 1,
        model: obj.model || "agent",
        provider: obj.provider || "kiro",
        tokens_prompt: obj.promptTokens || 0,
        tokens_generated: obj.generatedTokens || 0,
        timestamp,
      });
    } catch (_e) {
      // skip malformed lines
    }
  }
  return { rows, lineCount, reset: false };
}

// Build a sorted timeline of model usage from Kiro .chat metadata files
function buildKiroModelTimeline(basePath) {
  const timeline = []; // [{ startMs, endMs, model }]
  if (!basePath || !fssync.existsSync(basePath)) return timeline;
  let dirs;
  try {
    dirs = fssync.readdirSync(basePath, { withFileTypes: true });
  } catch (_e) {
    return timeline;
  }
  for (const entry of dirs) {
    if (!entry.isDirectory()) continue;
    const dirPath = path.join(basePath, entry.name);
    let files;
    try {
      files = fssync.readdirSync(dirPath).filter((f) => f.endsWith(".chat"));
    } catch (_e) {
      continue;
    }
    for (const file of files) {
      try {
        const raw = fssync.readFileSync(path.join(dirPath, file), "utf8");
        const data = JSON.parse(raw);
        const meta = data?.metadata;
        if (!meta?.modelId || !meta?.startTime) continue;
        timeline.push({
          startMs: meta.startTime,
          endMs: meta.endTime || meta.startTime,
          model: String(meta.modelId),
        });
      } catch (_e) {}
    }
  }
  timeline.sort((a, b) => a.startMs - b.startMs);
  return timeline;
}

// Find the model for a given UTC timestamp string using the .chat timeline
function resolveKiroModel(timeline, utcTimestamp) {
  if (!timeline.length || !utcTimestamp) return null;
  const ts = new Date(utcTimestamp).getTime();
  if (!Number.isFinite(ts)) return null;

  // Binary search for the closest .chat entry
  let lo = 0;
  let hi = timeline.length - 1;
  let best = null;
  let bestDist = Infinity;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const entry = timeline[mid];
    // Check if timestamp falls within the .chat execution window
    if (ts >= entry.startMs && ts <= entry.endMs) return entry.model;
    const dist = Math.min(Math.abs(ts - entry.startMs), Math.abs(ts - entry.endMs));
    if (dist < bestDist) {
      bestDist = dist;
      best = entry.model;
    }
    if (ts < entry.startMs) hi = mid - 1;
    else lo = mid + 1;
  }
  // Only match if within 10 minutes
  return bestDist < 10 * 60 * 1000 ? best : null;
}

// Normalize Kiro internal model IDs to readable names
// e.g. "CLAUDE_SONNET_4_20250514_V1_0" → "claude-sonnet-4"
function normalizeKiroModelName(raw) {
  if (!raw || typeof raw !== "string") return null;
  let name = raw.trim();
  if (!name) return null;
  // Already lowercase with dashes (e.g. "claude-opus-4.5") → keep as-is
  if (name === name.toLowerCase() && name.includes("-")) return name;
  // UPPER_SNAKE_CASE internal names: strip date/version suffixes, convert to lowercase-dash
  name = name
    .replace(/_\d{8}_V\d+_\d+$/i, "") // remove _20250514_V1_0
    .replace(/_V\d+$/i, "") // remove _V1
    .toLowerCase()
    .replace(/_/g, "-");
  return name || null;
}

async function parseKiroIncremental({ basePath, dbPath, jsonlPath, cursors, queuePath, onProgress, sqliteOptions } = {}) {
  await ensureDir(path.dirname(queuePath));
  const kiroState = cursors.kiro && typeof cursors.kiro === "object" ? cursors.kiro : {};
  const lastDbId = typeof kiroState.lastDbId === "number"
    ? kiroState.lastDbId
    : (typeof kiroState.lastId === "number" ? kiroState.lastId : 0);
  const jsonlState = kiroState.jsonl && typeof kiroState.jsonl === "object" ? kiroState.jsonl : {};
  const lastJsonlLine = typeof jsonlState.lastLine === "number" ? jsonlState.lastLine : 0;

  const resolvedDbPath = dbPath || resolveKiroDbPath(basePath);
  const resolvedJsonlPath = jsonlPath || resolveKiroJsonlPath(basePath);

  // Try SQLite first, fall back to JSONL.
  let rows = [];
  let nextDbId = lastDbId;
  let nextJsonlLine = lastJsonlLine;
  let usingDb = false;
  if (fssync.existsSync(resolvedDbPath)) {
    rows = readKiroDbTokens(resolvedDbPath, lastDbId, sqliteOptions);
    usingDb = true;
    // DB and JSONL are siblings for the same usage events. If the DB ever
    // disappears (corrupted / wiped) and we fall back to JSONL in a later
    // run, we must not re-read lines that the DB path already consumed.
    // Advance the JSONL line cursor to the current file tail.
    if (fssync.existsSync(resolvedJsonlPath)) {
      const tailLineCount = countKiroJsonlLines(resolvedJsonlPath);
      if (tailLineCount > nextJsonlLine) nextJsonlLine = tailLineCount;
    }
  } else if (fssync.existsSync(resolvedJsonlPath)) {
    const jsonlResult = readKiroJsonlTokens(resolvedJsonlPath, lastJsonlLine);
    rows = jsonlResult.rows;
    nextJsonlLine = jsonlResult.lineCount;
    if (jsonlResult.reset) {
      cursors.kiro = {
        ...kiroState,
        lastDbId,
        jsonl: { lastLine: jsonlResult.lineCount, updatedAt: new Date().toISOString() },
        updatedAt: new Date().toISOString(),
      };
      return {
        recordsProcessed: 0,
        eventsAggregated: 0,
        bucketsQueued: 0,
      };
    }
  } else {
    return { recordsProcessed: 0, eventsAggregated: 0, bucketsQueued: 0 };
  }
  if (rows.length === 0) {
    cursors.kiro = {
      ...kiroState,
      lastDbId,
      jsonl: { lastLine: nextJsonlLine, updatedAt: new Date().toISOString() },
      updatedAt: new Date().toISOString(),
    };
    return { recordsProcessed: 0, eventsAggregated: 0, bucketsQueued: 0 };
  }

  // Build model timeline from .chat files for model name resolution.
  // Must come from the SAME install as the rows being parsed (dual-install:
  // a WSL install's rows must not be resolved against native .chat files).
  const timelineBase = basePath
    || (dbPath ? path.dirname(path.dirname(dbPath)) : resolveKiroBasePath());
  const modelTimeline = buildKiroModelTimeline(timelineBase);

  const hourlyState = normalizeHourlyState(cursors?.hourly);
  const touchedBuckets = new Set();
  const cb = typeof onProgress === "function" ? onProgress : null;
  let eventsAggregated = 0;
  let maxId = lastDbId;

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const inputTokens = toNonNegativeInt(row.tokens_prompt);
    const outputTokens = toNonNegativeInt(row.tokens_generated);
    if (inputTokens === 0 && outputTokens === 0) continue;

    // timestamp format: "2026-01-09 15:25:30" (UTC from SQLite DEFAULT CURRENT_TIMESTAMP)
    const ts = row.timestamp ? row.timestamp.replace(" ", "T") + "Z" : null;
    const bucketStart = ts ? toUtcHalfHourStart(ts) : null;
    if (!bucketStart) continue;

    // Resolve actual model from .chat timeline, fallback to "kiro-agent"
    const resolvedModel = resolveKiroModel(modelTimeline, ts);
    const model = normalizeKiroModelName(resolvedModel) || "kiro-agent";

    const delta = {
      input_tokens: inputTokens,
      cached_input_tokens: 0,
      output_tokens: outputTokens,
      reasoning_output_tokens: 0,
      total_tokens: inputTokens + outputTokens,
      conversation_count: 1,
    };

    const bucket = getHourlyBucket(hourlyState, "kiro", model, bucketStart);
    addTotals(bucket.totals, delta);
    touchedBuckets.add(bucketKey("kiro", model, bucketStart));
    eventsAggregated++;

    if (usingDb && row.id && row.id > maxId) maxId = row.id;

    if (cb) {
      cb({
        index: i + 1,
        total: rows.length,
        recordsProcessed: i + 1,
        eventsAggregated,
        bucketsQueued: touchedBuckets.size,
      });
    }
  }

  const bucketsQueued = await enqueueTouchedBuckets({ queuePath, hourlyState, touchedBuckets });
  const updatedAt = new Date().toISOString();
  hourlyState.updatedAt = updatedAt;
  cursors.hourly = hourlyState;
  cursors.kiro = {
    ...kiroState,
    lastId: maxId,
    lastDbId: maxId,
    jsonl: { lastLine: nextJsonlLine, updatedAt },
    updatedAt,
  };

  return { recordsProcessed: rows.length, eventsAggregated, bucketsQueued };
}

// ─────────────────────────────────────────────────────────────────────────────
// Hermes Agent — SQLite-based (sessions table in ~/.hermes/state.db)
// ─────────────────────────────────────────────────────────────────────────────

function resolveHermesPath(env = process.env, deps = {}) {
  const override = env.TOKENTRACKER_HERMES_HOME;
  if (typeof override === "string" && override.trim().length > 0) {
    return override.trim();
  }
  const home = require("node:os").homedir();
  const defaultPath = path.join(home, ".hermes");
  if (process.platform === "win32") {
    const localAppData = typeof env.LOCALAPPDATA === "string" ? env.LOCALAPPDATA.trim() : "";
    const nativeValue = localAppData.length > 0 ? path.join(localAppData, "hermes") : null;
    const paths = resolveInstallPaths({ nativeValue, wslDir: ".hermes" }, env, deps);
    const picked = paths.native || paths.wsl;
    if (picked) return picked;
    const mode = wsl.getWslMode(env);
    if (mode === "wsl-only" || mode === "native-only") return null;
  }
  return defaultPath;
}

// ── WSL auto-discovery (Windows host, tools inside a distro) ──────────────────
// `wsl.exe -l -v` prints UTF-16LE; the per-distro `whoami` runs a Linux process
// so its stdout is UTF-8. We capture buffers and decode per-call.
function defaultRunWsl(args, { utf16 = false } = {}) {
  return wsl.defaultRunWsl(args, { utf16 });
}

// Parse `wsl.exe -l -v` output into [{ name, version, isDefault }]. The default
// distro is prefixed with `*`; the VERSION column (1 or 2) decides which UNC
// alias to try first (simonlpaige, #87).
function parseWslListVerbose(raw) {
  return wsl.parseWslListVerbose(raw);
}

// Default distro first, then listed order — matches what a user expects when
// they have one primary distro plus extras.
function probeWslDistros(deps = {}) {
  return wsl.probeWslDistros(deps);
}

// Probe each WSL distro for ~/.hermes via UNC. The Linux username rarely equals
// %USERNAME%, so we ask the distro directly with `whoami` rather than guessing
// (simonlpaige, #87).
function discoverWslHermesHome(deps = {}) {
  return wsl.discoverWslHome(".hermes", deps);
}

function pickWin32ProviderPath({ env = process.env, nativeValue, wslProviderDir, wslValue, deps = {} }) {
  const paths = resolveInstallPaths({ nativeValue, wslDir: wslProviderDir, wslValue }, env, deps);
  return paths.native || paths.wsl;
}

function resolveAllWin32ProviderPaths({ env = process.env, nativeValue, wslProviderDir, wslValue, deps = {} }) {
  return resolveInstallPaths({ nativeValue, wslDir: wslProviderDir, wslValue }, env, deps);
}

function resolveHermesDbPath(env = process.env) {
  const hermesPath = resolveHermesPath(env);
  return hermesPath ? path.join(hermesPath, "state.db") : null;
}

function resolveAllHermesDBPaths({ hermesPath, dbPath } = {}) {
  const hermesDir = hermesPath ?? (dbPath ? path.dirname(dbPath) : resolveHermesPath());
  if (!hermesDir) return { default: null, profiles: {} };
  const defaultDbPath = dbPath ?? path.join(hermesDir, "state.db");
  const profilePaths = {};
  try {
    const profilesDir = path.join(hermesDir, "profiles");
    const profiles = fssync.readdirSync(profilesDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of profiles) {
      const dbPath = path.join(profilesDir, entry.name, "state.db");
      if (fssync.existsSync(dbPath)) {
        profilePaths[entry.name] = dbPath;
      }
    }
  } catch (_e) { }

  return {
    default: fssync.existsSync(defaultDbPath) ? defaultDbPath : null,
    profiles: profilePaths,
  }
}

function sqliteStringLiteral(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

// UNC paths (\\wsl$\Ubuntu\..., \\wsl.localhost\..., \\server\share\...) make
// sqlite3.exe fail with "database is locked (5)" on Windows because the Plan 9
// / SMB bridge can't grant the locks SQLite asks for — even after `wsl
// --shutdown`. Detect those paths so we can snapshot the DB locally first.
function isUncPath(p) {
  return wsl.isUncPath(p);
}

function snapshotSqliteDb(dbPath) {
  return wsl.snapshotSqliteDb(dbPath);
}

function readHermesSessions(dbPath, lastCompletedEpoch, unfinishedSessionIds = [], sqliteOptions = {}) {
  if (!dbPath || !fssync.existsSync(dbPath)) return [];
  const since = Number.isFinite(lastCompletedEpoch) && lastCompletedEpoch > 0 ? lastCompletedEpoch : 0;
  const forceIds = Array.isArray(unfinishedSessionIds)
    ? [...new Set(unfinishedSessionIds.filter((id) => typeof id === "string" && id.length > 0))]
    : [];
  const forceIncludeSql = forceIds.length > 0
    ? ` OR id IN (${forceIds.map(sqliteStringLiteral).join(",")})`
    : "";
  // Fetch sessions that started at/after the cursor, sessions that are still
  // in-progress (ended_at IS NULL), OR sessions that were previously observed
  // unfinished.  Hermes updates token counts in real-time, including a final
  // delta when an active session later gets ended_at set.
  const sql = `SELECT id, model, started_at, ended_at, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens, message_count FROM sessions WHERE (started_at >= ${since} OR ended_at IS NULL${forceIncludeSql}) AND (input_tokens > 0 OR output_tokens > 0 OR cache_read_tokens > 0 OR cache_write_tokens > 0 OR reasoning_tokens > 0) ORDER BY started_at ASC`;

  let snapshot = null;
  let effectiveDbPath = dbPath;
  if (isUncPath(dbPath)) {
    try {
      snapshot = snapshotSqliteDb(dbPath);
      effectiveDbPath = snapshot.path;
    } catch (_e) {
      // Snapshot failed — fall through to a direct read so we don't regress
      // the non-locked case (e.g. permissions, transient I/O).
    }
  }

  try {
    return readSqliteJsonRows(effectiveDbPath, sql, {
      label: "Hermes",
      maxBuffer: 10 * 1024 * 1024,
      timeout: 15_000,
      ...sqliteOptions,
    });
  } finally {
    if (snapshot) snapshot.cleanup();
  }
}

// ── Dual-install cursor ownership probes ────────────────────────────────────
// When a flat (pre-namespaced) cursor migrates to per-install namespaces
// (multiInstallParse "both" mode), the migration must know which install the
// flat cursor was tracking: only then may the OTHER install's namespace start
// empty so its full history backfills. Guessing wrong wipes dedup state
// (snapshots / sessionTotals / threadTotals) for an already-counted install,
// and every re-read session lands in the hourly buckets a second time.
// These probes answer "does this install's DB contain the flat cursor's own
// ids?" — sampled from the cursor's per-session dedup maps. Any failure or
// missing evidence returns false so the caller falls back to seeding every
// namespace (bounded backfill loss, never a double count).

function sqliteDbContainsIds(dbPath, table, ids, sqliteOptions = {}) {
  if (!dbPath || !Array.isArray(ids) || ids.length === 0) return false;
  if (!fssync.existsSync(dbPath)) return false;
  const inList = ids.map(sqliteStringLiteral).join(",");
  const sql = `SELECT id FROM ${table} WHERE id IN (${inList}) LIMIT 1`;

  let snapshot = null;
  let effectiveDbPath = dbPath;
  if (isUncPath(dbPath)) {
    try {
      snapshot = snapshotSqliteDb(dbPath);
      effectiveDbPath = snapshot.path;
    } catch (_e) { }
  }
  try {
    const rows = readSqliteJsonRows(effectiveDbPath, sql, {
      label: "InstallProbe",
      maxBuffer: 1024 * 1024,
      timeout: 10_000,
      ...sqliteOptions,
    });
    return Array.isArray(rows) && rows.length > 0;
  } catch (_e) {
    return false;
  } finally {
    if (snapshot) snapshot.cleanup();
  }
}

// Sample the most recently inserted keys — most likely to still exist in the
// DB (providers may delete old sessions, which would blind the probe).
function sampleRecentKeys(obj, limit = 16) {
  if (!obj || typeof obj !== "object") return [];
  const keys = Object.keys(obj).filter((k) => typeof k === "string" && k.length > 0);
  return keys.slice(-limit);
}

function gooseInstallOwnsCursor(dbPath, flatState, sqliteOptions) {
  return sqliteDbContainsIds(dbPath, "sessions", sampleRecentKeys(flatState?.sessionTotals), sqliteOptions);
}

function zedInstallOwnsCursor(dbPath, flatState, sqliteOptions) {
  return sqliteDbContainsIds(dbPath, "threads", sampleRecentKeys(flatState?.threadTotals), sqliteOptions);
}

function hermesInstallOwnsCursor(hermesPath, flatState, sqliteOptions) {
  const ids = new Set();
  const collect = (state) => {
    if (!state || typeof state !== "object") return;
    for (const key of sampleRecentKeys(state.snapshots)) ids.add(key);
    if (Array.isArray(state.unfinishedSessionIds)) {
      for (const id of state.unfinishedSessionIds) {
        if (typeof id === "string" && id.length > 0) ids.add(id);
      }
    }
  };
  collect(flatState);
  if (flatState?.profiles && typeof flatState.profiles === "object") {
    for (const profileState of Object.values(flatState.profiles)) collect(profileState);
  }
  const sample = [...ids].slice(-16);
  if (sample.length === 0) return false;

  const dbPaths = resolveAllHermesDBPaths({ hermesPath });
  const allDbs = [dbPaths.default, ...Object.values(dbPaths.profiles)].filter(Boolean);
  return allDbs.some((db) => sqliteDbContainsIds(db, "sessions", sample, sqliteOptions));
}

function kiroInstallOwnsCursor(dbPath, flatState, sqliteOptions) {
  // The flat cursor tracks the max AUTOINCREMENT id it consumed. An install
  // whose tokens_generated table never reached that id cannot be the flat
  // cursor's host. Both installs containing the id (short/equal histories)
  // yields two hits upstream → caller seeds every namespace (safe).
  const lastDbId = typeof flatState?.lastDbId === "number" && Number.isInteger(flatState.lastDbId) && flatState.lastDbId > 0
    ? flatState.lastDbId
    : (typeof flatState?.lastId === "number" && Number.isInteger(flatState.lastId) && flatState.lastId > 0
      ? flatState.lastId
      : 0);
  if (!lastDbId) return false;
  return sqliteDbContainsIds(dbPath, "tokens_generated", [String(lastDbId)], sqliteOptions);
}

// Kiro CLI request_ids live inside the conversations_v2 JSON payload, not in
// an id column — probe via json_each instead of sqliteDbContainsIds.
function kiroCliDbContainsRequestIds(dbPath, requestIds, sqliteOptions = {}) {
  if (!dbPath || !Array.isArray(requestIds) || requestIds.length === 0) return false;
  if (!fssync.existsSync(dbPath)) return false;
  const inList = requestIds.map(sqliteStringLiteral).join(",");
  // Alias both tables: conversations_v2.value and json_each's own `value`
  // column collide — a bare `value` is "ambiguous column name" and sqlite
  // errors out (which readSqliteJsonRows swallows into []).
  const sql =
    "SELECT 1 FROM conversations_v2 AS c, " +
    "json_each(json_extract(c.value, '$.user_turn_metadata.requests')) AS je " +
    `WHERE json_extract(je.value, '$.request_id') IN (${inList}) LIMIT 1`;

  let snapshot = null;
  let effectiveDbPath = dbPath;
  if (isUncPath(dbPath)) {
    try {
      snapshot = snapshotSqliteDb(dbPath);
      effectiveDbPath = snapshot.path;
    } catch (_e) { }
  }
  try {
    const rows = readSqliteJsonRows(effectiveDbPath, sql, {
      label: "InstallProbe",
      maxBuffer: 1024 * 1024,
      timeout: 10_000,
      ...sqliteOptions,
    });
    return Array.isArray(rows) && rows.length > 0;
  } catch (_e) {
    return false;
  } finally {
    if (snapshot) snapshot.cleanup();
  }
}

function kiroCliInstallOwnsCursor(dbPath, flatState, sqliteOptions) {
  // Only SQLite-origin request_id UUIDs are probe evidence: session-file
  // entries synthesize `${sessionId}:${loopRand}` keys or carry a session_id
  // tag, and neither appears in conversations_v2. Filter BEFORE sampling so
  // recent session-file churn cannot blind the probe to older SQLite ids.
  const requests =
    flatState?.requests && typeof flatState.requests === "object" ? flatState.requests : {};
  const sqliteKeyed = {};
  for (const [k, v] of Object.entries(requests)) {
    if (k.includes(":")) continue;
    if (v && typeof v === "object" && typeof v.session_id === "string" && v.session_id) continue;
    sqliteKeyed[k] = v;
  }
  const sample = sampleRecentKeys(sqliteKeyed);
  return kiroCliDbContainsRequestIds(dbPath, sample, sqliteOptions);
}

function hasLegacyHermesDefaultState(hermesState) {
  return (
    typeof hermesState.lastStartedAt === "number" ||
    typeof hermesState.lastCompletedStartedAt === "number" ||
    (hermesState.snapshots && typeof hermesState.snapshots === "object")
  );
}

async function parseHermesIncremental({ hermesPath, dbPath, cursors, queuePath, onProgress, sqliteOptions } = {}) {
  await ensureDir(path.dirname(queuePath));
  const hermesState = cursors.hermes && typeof cursors.hermes === "object" ? cursors.hermes : {};

  const dbPaths = resolveAllHermesDBPaths({ hermesPath, dbPath });
  if (dbPaths.default === null && Object.keys(dbPaths.profiles).length === 0) {
    // No state in any profile
    return { recordsProcessed: 0, eventsAggregated: 0, bucketsQueued: 0 };
  }

  const hourlyState = normalizeHourlyState(cursors?.hourly);
  const cb = typeof onProgress === "function" ? onProgress : null;
  const updatedAt = new Date().toISOString();
  let recordsProcessed = 0;
  let eventsAggregated = 0;
  const touchedBuckets = new Set();

  function ingestProfile(dbPath, dbState) {
    const trackedUnfinishedSessionIds = Array.isArray(dbState.unfinishedSessionIds)
      ? dbState.unfinishedSessionIds
      : [];
    const rows = readHermesSessions(
      dbPath,
      dbState.lastCompletedStartedAt,
      trackedUnfinishedSessionIds,
      sqliteOptions,
    );
    recordsProcessed += rows.length;
    if (rows.length === 0) {
      dbState.updatedAt = updatedAt;
      return;
    }

    // Per-session snapshot from the previous sync: { [sessionId]: { in, out, cacheRead, cacheWrite, reasoning } }
    const prevSnapshots = (dbState.snapshots && typeof dbState.snapshots === "object")
      ? dbState.snapshots : {};

    // Only advance past sessions that have fully ended.  Active sessions
    // (ended_at IS NULL) must be re-read every sync because Hermes updates
    // their token counts in real-time after each turn.
    const lastCompletedStartedAt =
      typeof dbState.lastCompletedStartedAt === "number" ? dbState.lastCompletedStartedAt : 0;

    let maxCompletedStartedAt = lastCompletedStartedAt;
    let oldestUnfinishedStartedAt = Infinity;
    const nextUnfinishedSessionIds = new Set();
    const nextSnapshots = {};

    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const inputTokens = toNonNegativeInt(row.input_tokens);
      const outputTokens = toNonNegativeInt(row.output_tokens);
      const cacheRead = toNonNegativeInt(row.cache_read_tokens);
      const cacheWrite = toNonNegativeInt(row.cache_write_tokens);
      const reasoning = toNonNegativeInt(row.reasoning_tokens);
      const messageCount = toNonNegativeInt(row.message_count);
      if (
        inputTokens === 0 &&
        outputTokens === 0 &&
        cacheRead === 0 &&
        cacheWrite === 0 &&
        reasoning === 0
      ) continue;

      // Save current snapshot for next sync
      nextSnapshots[row.id] = { in: inputTokens, out: outputTokens, cacheRead, cacheWrite, reasoning, message_count: messageCount };

      const startedAt = Number(row.started_at);
      const endedAt = row.ended_at == null ? null : Number(row.ended_at);
      if (endedAt == null) {
        if (row.id && Number.isFinite(startedAt)) {
          nextUnfinishedSessionIds.add(row.id);
          oldestUnfinishedStartedAt = Math.min(oldestUnfinishedStartedAt, startedAt);
        }
      } else if (Number.isFinite(startedAt) && startedAt > maxCompletedStartedAt) {
        maxCompletedStartedAt = startedAt;
      }

      // Compute delta from previous snapshot (if any) so that we only count
      // new usage since the last sync.  First time we see a session the
      // previous snapshot is absent, so the full amount is the delta.
      const prev = prevSnapshots[row.id];
      let dInput = inputTokens;
      let dOutput = outputTokens;
      let dCacheRead = cacheRead;
      let dCacheWrite = cacheWrite;
      let dReasoning = reasoning;
      let dMessageCount = messageCount;
      if (prev) {
        dInput = Math.max(0, inputTokens - (prev.in || 0));
        dOutput = Math.max(0, outputTokens - (prev.out || 0));
        dCacheRead = Math.max(0, cacheRead - (prev.cacheRead || 0));
        dCacheWrite = Math.max(0, cacheWrite - (prev.cacheWrite || 0));
        dReasoning = Math.max(0, reasoning - (prev.reasoning || 0));
        dMessageCount = Math.max(0, messageCount - (prev.message_count || 0));
      }
      // Skip if delta is zero (session unchanged since last sync)
      if (dInput === 0 && dOutput === 0 && dCacheRead === 0 && dCacheWrite === 0 && dReasoning === 0) continue;

      // Prefer ended_at for bucket placement; fall back to started_at
      const epochSec = endedAt ?? startedAt;
      if (!epochSec || !Number.isFinite(epochSec)) continue;
      const tsIso = new Date(epochSec * 1000).toISOString();
      const bucketStart = toUtcHalfHourStart(tsIso);
      if (!bucketStart) continue;

      const model = normalizeModelInput(row.model) || "hermes-agent";

      const delta = {
        input_tokens: dInput,
        cached_input_tokens: dCacheRead,
        cache_creation_input_tokens: dCacheWrite,
        output_tokens: dOutput,
        reasoning_output_tokens: dReasoning,
        total_tokens: dInput + dOutput + dCacheRead + dCacheWrite + dReasoning,
        conversation_count: dMessageCount,
      };

      const bucket = getHourlyBucket(hourlyState, "hermes", model, bucketStart);
      addTotals(bucket.totals, delta);
      touchedBuckets.add(bucketKey("hermes", model, bucketStart));
      eventsAggregated++;

      if (cb) {
        cb({
          index: i + 1,
          total: rows.length,
          recordsProcessed: i + 1,
          eventsAggregated,
          bucketsQueued: touchedBuckets.size,
        });
      }
    }

    const nextLastCompletedStartedAt = Number.isFinite(oldestUnfinishedStartedAt)
      ? Math.min(maxCompletedStartedAt, oldestUnfinishedStartedAt)
      : maxCompletedStartedAt;

    Object.assign(dbState, {
      lastStartedAt: nextLastCompletedStartedAt,
      lastCompletedStartedAt: nextLastCompletedStartedAt,
      unfinishedSessionIds: Array.from(nextUnfinishedSessionIds),
      snapshots: nextSnapshots,
      updatedAt,
    });
  }

  if (dbPaths.default) {
    ingestProfile(dbPaths.default, hermesState);
  }

  hermesState.profiles = hermesState.profiles && typeof hermesState.profiles === "object" ? hermesState.profiles : {};

  for (const [profileName, dbPath] of Object.entries(dbPaths.profiles)) {
    const profileState = hermesState.profiles[profileName] && typeof hermesState.profiles[profileName] === "object"
      ? hermesState.profiles[profileName]
      : {};
    hermesState.profiles[profileName] = profileState;
    ingestProfile(dbPath, profileState);
  }

  const bucketsQueued = await enqueueTouchedBuckets({ queuePath, hourlyState, touchedBuckets });
  hourlyState.updatedAt = updatedAt;
  cursors.hourly = hourlyState;
  cursors.hermes = {
    ...hermesState,
    updatedAt, // Update the overall profile state timestamp even if the DB doesn't exist for the fast-path check
  };

  return {
    recordsProcessed,
    eventsAggregated,
    bucketsQueued,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Kimi — passive JSONL reader (~/.kimi/sessions/**/wire.jsonl)
// No hook installation needed; Kimi writes wire.jsonl automatically.

function resolveKimiDefaultModel(env = process.env) {
  const fallback = "kimi-for-coding";
  try {
    const home = env.HOME || require("node:os").homedir();
    const cfgPath = path.join(env.KIMI_HOME || path.join(home, ".kimi"), "config.toml");
    const raw = fssync.readFileSync(cfgPath, "utf8");
    const defaultMatch = raw.match(/^\s*default_model\s*=\s*"([^"]+)"/m);
    if (!defaultMatch) return fallback;
    const sectionKey = defaultMatch[1];
    const escaped = sectionKey.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const sectionRe = new RegExp(
      `\\[models\\."${escaped}"\\]([\\s\\S]*?)(?:\\n\\[|$)`,
    );
    const section = raw.match(sectionRe);
    if (section) {
      const modelMatch = section[1].match(/^\s*model\s*=\s*"([^"]+)"/m);
      if (modelMatch && modelMatch[1]) return modelMatch[1];
    }
    if (sectionKey.includes("/")) return sectionKey.split("/").pop();
    return sectionKey || fallback;
  } catch {
    return fallback;
  }
}
// ─────────────────────────────────────────────────────────────────────────────

// ─────────────────────────────────────────────────────────────────────────────
// Kiro CLI — reads historical conversation state from
// ~/Library/Application Support/kiro-cli/data.sqlite3 (table conversations_v2).
// Kiro CLI does NOT store explicit token counts locally. Each request row
// carries: user_prompt_length (chars), response_size (chars), model_id,
// request_start_timestamp_ms, message_id. We approximate tokens at 4 chars /
// token. Source is merged with Kiro IDE (source='kiro') and canonicalized
// model names are used so CLI and IDE rows collapse when they refer to the
// same underlying Bedrock model. Cursor state is per-request-id so mutable
// requests can be reprocessed (subtract-old/add-new on fingerprint change).
// ─────────────────────────────────────────────────────────────────────────────

const KIRO_CLI_CHARS_PER_TOKEN = 4;
const KIRO_CLI_CREDITS_SIDECAR = "kiro-credits.json";

function resolveKiroCliDbPath(env = process.env) {
  if (env.KIRO_CLI_DB_PATH) return env.KIRO_CLI_DB_PATH;
  const home = env.HOME || require("node:os").homedir();
  if (process.platform === "win32") {
    // Speculative: Kiro CLI descends from Amazon Q CLI, which ships
    // macOS/Linux only — Windows users run it inside WSL (handled by the
    // dual-install path in sync). Kept as the conventional %LOCALAPPDATA%
    // location so a future native build is picked up; harmless when absent.
    const localAppData = typeof env.LOCALAPPDATA === "string" && env.LOCALAPPDATA.trim().length > 0
      ? env.LOCALAPPDATA.trim()
      : path.join(home, "AppData", "Local");
    return path.join(localAppData, "kiro-cli", "data.sqlite3");
  }
  if (process.platform === "linux") {
    const dataHome = typeof env.XDG_DATA_HOME === "string" && env.XDG_DATA_HOME.trim().length > 0
      ? env.XDG_DATA_HOME.trim()
      : path.join(home, ".local", "share");
    return path.join(dataHome, "kiro-cli", "data.sqlite3");
  }
  return path.join(home, "Library", "Application Support", "kiro-cli", "data.sqlite3");
}

// Bug-4: canonical UUID shape — 8-4-4-4-12 hex groups. The looser
// /^[0-9a-f-]{36}\.json$/ form accepted `36 hyphens`.json or 36 hex with
// no hyphens. kiro-cli writes proper UUIDs; lock to the canonical shape.
const KIRO_CLI_SESSION_FILE_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.json$/i;
// The directory prefix and direct messages.jsonl child are the stable
// contract. Do not assume the suffix will always remain a UUID: Kiro has
// already changed this layout once, and an opaque non-empty session id is
// sufficient to keep discovery both bounded and forward-compatible.
const KIRO_CLI_V2_SESSION_DIR_RE = /^sess_.+$/;

// Lists both Kiro CLI session layouts:
//   legacy: ~/.kiro/sessions/cli/{uuid}.json
//   2.13+:  ~/.kiro/sessions/{workspaceHash}/sess_{uuid}/messages.jsonl
//
// Legacy .json files are rewritten atomically per turn. The 2.13+ JSONL is
// append-only and may be read while a session is active. Only the direct
// messages.jsonl child is accepted; sub-executions and arbitrary nested JSONL
// files are intentionally excluded.
//
// TASK-014: env.HOME is honored (symmetric with resolveKiroCliDbPath) so
// callers can redirect to a tmp home for hermetic tests/CI.
function resolveKiroCliSessionFiles(env = process.env) {
  const home = env.HOME || require("node:os").homedir();
  const kiroHome = env.KIRO_HOME || path.join(home, ".kiro");
  const sessionsRoot = path.join(kiroHome, "sessions");
  if (!fssync.existsSync(sessionsRoot)) return [];
  const files = [];

  const legacyDir = path.join(sessionsRoot, "cli");
  try {
    for (const entry of fssync.readdirSync(legacyDir)) {
      // TASK-003: only canonical {uuid}.json files; backups, scratch,
      // typos are skipped so they don't feed JSON.parse garbage.
      if (!KIRO_CLI_SESSION_FILE_RE.test(entry)) continue;
      files.push(path.join(legacyDir, entry));
    }
  } catch {
    // ignore read errors
  }

  try {
    const workspaceDirs = fssync.readdirSync(sessionsRoot, {
      withFileTypes: true,
    });
    for (const workspace of workspaceDirs) {
      if (!workspace.isDirectory() || workspace.name === "cli") continue;
      const workspacePath = path.join(sessionsRoot, workspace.name);
      let sessionDirs;
      try {
        sessionDirs = fssync.readdirSync(workspacePath, {
          withFileTypes: true,
        });
      } catch {
        continue;
      }
      for (const session of sessionDirs) {
        if (
          !session.isDirectory() ||
          !KIRO_CLI_V2_SESSION_DIR_RE.test(session.name)
        ) {
          continue;
        }
        const messagesPath = path.join(
          workspacePath,
          session.name,
          "messages.jsonl",
        );
        if (fssync.existsSync(messagesPath)) files.push(messagesPath);
      }
    }
  } catch {
    // ignore read errors
  }

  return files.sort();
}

// Build char-count maps from a .jsonl sibling file. Lets us approximate
// per-turn tokens when the live session's input_token_count /
// output_token_count fields are 0 (kiro-cli does not persist real token
// counts; billing is credit-based).
//
// Returns:
//   byMessage:       message_id -> assistant+toolUse char count
//   messageKind:     message_id -> jsonl event kind
//   turnPromptChars: turn_index -> input chars attributed to that turn
//
// Input attribution: Kiro CLI's turn.message_ids only records
// AssistantMessage / ToolResults ids, NEVER the user Prompt id. So the
// Prompt event is invisible if you look it up by message_id. To recover
// the per-turn user input, we walk the jsonl in timestamp order and buffer
// Prompt chars until the next AssistantMessage that belongs to a turn
// (turnMessageIds provides that mapping). The first such AssistantMessage
// "claims" the buffered Prompt chars for its turn, and the buffer resets.
// Later cycles within the same turn (Assistant → ToolResults → Assistant)
// do not re-attribute.
async function readKiroCliMessageChars(jsonlPath, turnMessageIds) {
  const result = {
    byMessage: new Map(),
    messageKind: new Map(),
    turnPromptChars: new Map(),
  };
  if (!jsonlPath || !fssync.existsSync(jsonlPath)) return result;
  // TASK-005: stream via readline so multi-MB .jsonl files (heavy tool-use
  // sessions) don't block the sync event loop by buffering whole-file.
  let stream;
  try {
    stream = fssync.createReadStream(jsonlPath, { encoding: "utf8" });
  } catch {
    return result;
  }
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  const midToTurn =
    turnMessageIds instanceof Map ? turnMessageIds : new Map();
  const attributedTurns = new Set();
  let pendingPromptChars = 0;
  // Bug-5: wrap the streamed iteration. Mid-read errors (file deleted or
  // truncated while kiro-cli is writing) would otherwise propagate up and
  // crash the whole sync pass. On error we return the partial result and
  // let the next sync re-read fresh.
  try {
    for await (const line of rl) {
      if (!line || !line.trim()) continue;
      let evt;
      try {
        evt = JSON.parse(line);
      } catch {
        continue;
      }
      const data = evt && evt.data;
      if (!data || typeof data !== "object") continue;
      const mid = data.message_id;
      if (!mid) continue;
      const content = Array.isArray(data.content) ? data.content : [];
      let chars = 0;
      for (const c of content) {
        if (!c || typeof c !== "object") continue;
        if (c.kind === "text" && typeof c.data === "string") {
          chars += c.data.length;
        } else if (c.kind === "toolUse" && c.data && typeof c.data === "object") {
          try {
            chars += JSON.stringify(c.data.input || {}).length;
          } catch {
            // ignore
          }
        }
      }
      result.byMessage.set(mid, (result.byMessage.get(mid) || 0) + chars);
      if (!result.messageKind.has(mid)) result.messageKind.set(mid, evt.kind);

      if (evt.kind === "Prompt") {
        pendingPromptChars += chars;
      } else if (evt.kind === "AssistantMessage" && midToTurn.has(mid)) {
        const turnIdx = midToTurn.get(mid);
        if (!attributedTurns.has(turnIdx)) {
          result.turnPromptChars.set(turnIdx, pendingPromptChars);
          attributedTurns.add(turnIdx);
          pendingPromptChars = 0;
        }
      }
    }
  } catch {
    // partial data — return what we have.
  }
  return result;
}

// Extract flat per-turn records from a live session .json + its .jsonl
// sibling. Returns [{ request_id, model_id, request_start_timestamp_ms,
// input_tokens, output_tokens }]. We use the same request_id dedup slot as
// the SQLite path so mutations (turn rewritten on next flush) go through
// the subtract-old/add-new path in parseKiroCliIncremental.
async function readKiroCliSessionTurns(jsonPath) {
  if (!jsonPath || !fssync.existsSync(jsonPath)) return [];
  let parsed;
  try {
    parsed = JSON.parse(fssync.readFileSync(jsonPath, "utf8"));
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== "object") return [];
  const turns = Array.isArray(
    parsed?.session_state?.conversation_metadata?.user_turn_metadatas,
  )
    ? parsed.session_state.conversation_metadata.user_turn_metadatas
    : [];
  if (turns.length === 0) return [];

  const modelInfo = parsed?.session_state?.rts_model_state?.model_info || null;
  const sessionModelId =
    (modelInfo && (modelInfo.model_id || modelInfo.model_name)) || null;
  const sessionId =
    typeof parsed.session_id === "string" ? parsed.session_id : path.basename(jsonPath, ".json");

  // Build turn_index -> Set(message_id) so the jsonl walker can attribute
  // orphaned Prompt events (not referenced by turn.message_ids) to the
  // right turn. The turn.message_ids list only contains AssistantMessage
  // and ToolResults ids; Prompt ids appear in the jsonl stream only.
  const turnMessageIds = new Map();
  for (let i = 0; i < turns.length; i++) {
    const t = turns[i];
    if (!t || !Array.isArray(t.message_ids)) continue;
    for (const mid of t.message_ids) {
      if (typeof mid === "string" && mid) turnMessageIds.set(mid, i);
    }
  }

  // Load sibling .jsonl for char-count fallback.
  const jsonlPath = jsonPath.replace(/\.json$/, ".jsonl");
  const charMap = await readKiroCliMessageChars(jsonlPath, turnMessageIds);

  const flat = [];
  for (let turnIdx = 0; turnIdx < turns.length; turnIdx++) {
    const turn = turns[turnIdx];
    if (!turn || typeof turn !== "object") continue;
    // TASK-001: preserve the integer 0. `|| null` would coerce a valid
    // loop_id.rand=0 into a message_id fallback, splitting the dedup
    // namespace across runs that see 0 vs runs that don't.
    const loopRand =
      turn.loop_id && typeof turn.loop_id === "object"
        ? turn.loop_id.rand ?? turn.loop_id.seed ?? null
        : null;
    const messageIds = Array.isArray(turn.message_ids) ? turn.message_ids : [];
    const requestId = loopRand != null ? `${sessionId}:${loopRand}` : (messageIds[0] || null);
    if (!requestId) continue;

    // Prefer real token counts if kiro-cli populated them.
    let inputTokens = toNonNegativeInt(turn.input_token_count);
    let outputTokens = toNonNegativeInt(turn.output_token_count);

    if (inputTokens === 0 && outputTokens === 0) {
      // Fall back to char-count approximation. Input chars come from the
      // sequential Prompt attribution (see readKiroCliMessageChars);
      // output chars come from AssistantMessage+toolUse bodies referenced
      // by turn.message_ids.
      const promptChars = charMap.turnPromptChars.get(turnIdx) || 0;
      let assistantChars = 0;
      for (const mid of messageIds) {
        const chars = charMap.byMessage.get(mid) || 0;
        const kind = charMap.messageKind.get(mid);
        if (kind === "AssistantMessage") assistantChars += chars;
      }
      inputTokens = Math.floor(promptChars / KIRO_CLI_CHARS_PER_TOKEN);
      outputTokens = Math.floor(assistantChars / KIRO_CLI_CHARS_PER_TOKEN);
    }

    // TASK-006: timestamp precedence matches SQLite's
    // request_start_timestamp_ms so a turn that migrates SQLite ↔
    // session-file buckets identically across tiers (previously a turn
    // straddling a half-hour boundary bucketed differently per source
    // because session files use end_timestamp while SQLite uses start).
    //   1. turn.request_start_timestamp_ms   (numeric ms, SQLite shape)
    //   2. turn.start_timestamp              (ISO string)
    //   3. turn.end_timestamp                (ISO string, legacy fallback)
    let tsMs = NaN;
    if (Number.isFinite(Number(turn.request_start_timestamp_ms))) {
      tsMs = Number(turn.request_start_timestamp_ms);
    } else if (turn.start_timestamp) {
      tsMs = Date.parse(turn.start_timestamp);
    } else if (turn.end_timestamp) {
      tsMs = Date.parse(turn.end_timestamp);
    }
    if (!Number.isFinite(tsMs) || tsMs <= 0) continue;

    flat.push({
      request_id: requestId,
      session_model_id: sessionModelId,
      message_id: messageIds[0] || null,
      // Turn-granular migration match: surface the full list so the
      // cross-source retraction in parseKiroCliIncremental can drop this
      // specific turn iff any of its assistant/tool_result message_ids
      // appears in SQLite. Session-level matching over-retracts newer
      // turns in an active session whose older turns have already
      // flushed to SQLite.
      all_message_ids: messageIds.slice(),
      model_id: turn.model_id || sessionModelId,
      request_start_timestamp_ms: tsMs,
      // D-1 / Bug-2: tag with session_id so the retraction pass can match
      // session-origin entries even when the requestId format has no
      // colon (no-loop_id fallback uses a bare message_id UUID that would
      // otherwise be indistinguishable from SQLite's UUID keys).
      session_id: sessionId,
      // For the parser, we feed the ALREADY-approximated tokens directly via
      // a special sentinel field. The parser will divide chars by
      // KIRO_CLI_CHARS_PER_TOKEN; bypass that by pre-multiplying here.
      user_prompt_length: inputTokens * KIRO_CLI_CHARS_PER_TOKEN,
      response_size: outputTokens * KIRO_CLI_CHARS_PER_TOKEN,
    });
  }
  return flat;
}

function kiroCliV2ContentChars(value) {
  if (typeof value === "string") return value.length;
  if (Array.isArray(value)) {
    return value.reduce(
      (sum, item) => sum + kiroCliV2ContentChars(item),
      0,
    );
  }
  if (!value || typeof value !== "object") return 0;
  for (const key of ["content", "text", "value", "parts", "entries"]) {
    if (value[key] !== undefined) {
      return kiroCliV2ContentChars(value[key]);
    }
  }
  return 0;
}

function kiroCliV2UsageCredits(payload) {
  const summaries = Array.isArray(payload?.promptTurnSummaries)
    ? payload.promptTurnSummaries
    : [];
  let totalCredits = 0;
  let hasCreditEntry = false;
  for (const summary of summaries) {
    if (!summary || typeof summary !== "object") continue;
    const unit = String(summary.unit || "").trim().toLowerCase();
    if (unit !== "credit" && unit !== "credits") continue;
    const usage = Number(summary.usage);
    if (!Number.isFinite(usage) || usage < 0) continue;
    totalCredits += usage;
    hasCreditEntry = true;
  }
  return {
    totalCredits,
    recordCount: hasCreditEntry ? 1 : 0,
  };
}

// Kiro CLI 2.13+ writes event-sourced sessions under
// ~/.kiro/sessions/<workspaceHash>/sess_<uuid>/messages.jsonl. The records do
// not carry token counts, but user/assistant text, tool_result payloads, turn
// boundaries, timestamps, and assistant reasoningModelId are sufficient for
// the same 4 chars/token approximation used by the legacy CLI reader.
// tool_result content counts as INPUT: tool output (file reads, command
// output, search results) is fed back to the model as context on the next
// request — skipping it undercounted tool-heavy sessions by ~67% (#366).
async function readKiroCliV2SessionTurns(messagesPath) {
  if (
    !messagesPath ||
    path.basename(messagesPath) !== "messages.jsonl" ||
    !fssync.existsSync(messagesPath)
  ) {
    return {
      turns: [],
      credits: { totalCredits: 0, recordCount: 0, latestAt: null },
    };
  }

  const sessionDir = path.dirname(messagesPath);
  let sessionMeta = {};
  try {
    sessionMeta = JSON.parse(
      fssync.readFileSync(path.join(sessionDir, "session.json"), "utf8"),
    );
  } catch {
    // messages.jsonl is self-contained enough to parse without session.json.
  }

  const sessionId =
    typeof sessionMeta?.id === "string" && sessionMeta.id
      ? sessionMeta.id
      : path.basename(sessionDir);
  const fallbackModel =
    typeof sessionMeta?.modelId === "string" ? sessionMeta.modelId : null;
  const fallbackTimestamp = Date.parse(
    sessionMeta?.createdAt || sessionMeta?.lastModifiedAt || "",
  );

  const flat = [];
  let stream;
  try {
    stream = fssync.createReadStream(messagesPath, { encoding: "utf8" });
  } catch {
    return {
      turns: flat,
      credits: { totalCredits: 0, recordCount: 0, latestAt: null },
    };
  }
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });

  let pendingUserChars = 0;
  let pendingUserTimestampMs = NaN;
  let turn = null;
  let fallbackTurnIndex = 0;
  const seenCreditEvents = new Set();
  let totalCredits = 0;
  let creditRecordCount = 0;
  let latestCreditAt = null;

  const flushTurn = () => {
    if (!turn) return;
    const hasUsage =
      turn.outputChars > 0 ||
      turn.reasoningChars > 0;
    const tsMs = Number.isFinite(turn.timestampMs)
      ? turn.timestampMs
      : Number.isFinite(pendingUserTimestampMs)
        ? pendingUserTimestampMs
        : fallbackTimestamp;
    if (hasUsage && Number.isFinite(tsMs) && tsMs > 0) {
      const requestId =
        turn.executionId ||
        `${sessionId}:v2:${fallbackTurnIndex}`;
      const messageIds = Array.from(turn.messageIds);
      flat.push({
        request_id: requestId,
        message_id: messageIds[0] || turn.executionId || null,
        all_message_ids: messageIds,
        session_id: sessionId,
        session_model_id: fallbackModel,
        model_id: turn.modelId || fallbackModel,
        request_start_timestamp_ms: tsMs,
        user_prompt_length: turn.inputChars,
        response_size: turn.outputChars,
        reasoning_size: turn.reasoningChars,
      });
    }
    fallbackTurnIndex++;
    turn = null;
  };

  const startTurn = (payload, timestampMs) => {
    flushTurn();
    turn = {
      executionId:
        typeof payload?.executionId === "string" ? payload.executionId : null,
      timestampMs:
        Number.isFinite(timestampMs)
          ? timestampMs
          : pendingUserTimestampMs,
      inputChars: pendingUserChars,
      outputChars: 0,
      reasoningChars: 0,
      modelId: null,
      messageIds: new Set(),
    };
    pendingUserChars = 0;
    pendingUserTimestampMs = NaN;
  };

  try {
    for await (const line of rl) {
      if (!line || !line.trim()) continue;
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        continue;
      }
      const payload = event?.payload;
      if (!payload || typeof payload !== "object") continue;
      const type =
        typeof payload.type === "string"
          ? payload.type.toLowerCase()
          : "";
      const timestampMs = Date.parse(event.timestamp || "");

      if (type === "user") {
        if (turn) flushTurn();
        pendingUserChars = kiroCliV2ContentChars(payload.content);
        pendingUserTimestampMs = timestampMs;
        continue;
      }

      if (type === "turn_start") {
        startTurn(payload, timestampMs);
        continue;
      }

      if (type === "usage_summary") {
        const creditEventKey =
          typeof event.id === "string" && event.id
            ? event.id
            : `${payload.executionId || ""}:${event.timestamp || ""}:${creditRecordCount}`;
        if (!seenCreditEvents.has(creditEventKey)) {
          seenCreditEvents.add(creditEventKey);
          const usage = kiroCliV2UsageCredits(payload);
          if (usage.recordCount > 0) {
            totalCredits += usage.totalCredits;
            creditRecordCount += usage.recordCount;
            if (
              Number.isFinite(timestampMs) &&
              (
                !latestCreditAt ||
                timestampMs > Date.parse(latestCreditAt)
              )
            ) {
              latestCreditAt = new Date(timestampMs).toISOString();
            }
          }
        }
        // Billing summaries are independent metadata. They can arrive after
        // turn_end, so they must not create or mutate token turns.
        continue;
      }

      if (
        ["assistant", "tool_call", "tool_result"].includes(
          type,
        ) &&
        !turn
      ) {
        startTurn(payload, timestampMs);
      }
      if (!turn) continue;

      if (
        typeof payload.executionId === "string" &&
        payload.executionId &&
        !turn.executionId
      ) {
        turn.executionId = payload.executionId;
      }
      if (typeof event.id === "string" && event.id) {
        turn.messageIds.add(event.id);
      }

      if (type === "assistant") {
        const chars = kiroCliV2ContentChars(payload.content);
        if (
          typeof payload.operationType === "string" &&
          payload.operationType.toLowerCase() === "reasoning"
        ) {
          turn.reasoningChars += chars;
        } else {
          turn.outputChars += chars;
        }
        if (
          typeof payload.reasoningModelId === "string" &&
          payload.reasoningModelId
        ) {
          turn.modelId = payload.reasoningModelId;
        }
      } else if (type === "tool_result") {
        // #366: tool output re-enters the model as input context on the
        // next request within the turn. Same ÷4 heuristic as user text.
        turn.inputChars += kiroCliV2ContentChars(payload.content);
      } else if (type === "turn_end") {
        flushTurn();
      }
    }
  } catch {
    // Return complete turns parsed before a concurrent truncate/delete.
  }
  flushTurn();
  return {
    turns: flat,
    credits: {
      totalCredits,
      recordCount: creditRecordCount,
      latestAt: latestCreditAt,
    },
  };
}

async function writeKiroCliCreditsSidecar({
  queuePath,
  installKey,
  totalCredits,
  recordCount,
  sessionCount,
  fileCount,
  latestAt,
} = {}) {
  if (!queuePath || !(fileCount > 0)) return;
  const sidecarPath = path.join(
    path.dirname(queuePath),
    KIRO_CLI_CREDITS_SIDECAR,
  );
  try {
    // Dual-install (#306): keep one entry per install and aggregate at the
    // top level, so a second install's write never clobbers the first. The
    // top-level fields keep the v1 shape readKiroCreditsSummary consumes.
    let installs = {};
    try {
      const prev = JSON.parse(await fs.readFile(sidecarPath, "utf8"));
      if (prev?.version === 1 && prev.installs && typeof prev.installs === "object") {
        installs = prev.installs;
      }
    } catch {
      // first write or pre-dual-install sidecar — start fresh
    }
    // Expire entries whose install stopped syncing (deleted WSL distro,
    // distro rename / UNC alias flip leaving a duplicate key, mode switched
    // to *-only). Without this the read-modify-write merge would inflate the
    // aggregate with phantom installs forever; a 30-day grace keeps entries
    // alive across transient wsl.exe probe failures.
    const staleMs = 30 * 24 * 60 * 60 * 1000;
    for (const [k, entry] of Object.entries(installs)) {
      const ts = Date.parse(entry?.updated_at || "");
      if (!Number.isFinite(ts) || Date.now() - ts > staleMs) delete installs[k];
    }
    const key = typeof installKey === "string" && installKey ? installKey : "default";
    installs[key] = {
      total_credits: Number(totalCredits.toFixed(12)),
      record_count: recordCount,
      session_count: sessionCount,
      file_count: fileCount,
      latest_at: latestAt,
      updated_at: new Date().toISOString(),
    };
    let aggCredits = 0;
    let aggRecords = 0;
    let aggSessions = 0;
    let aggFiles = 0;
    let aggLatestAt = null;
    for (const entry of Object.values(installs)) {
      aggCredits += Number(entry.total_credits) || 0;
      aggRecords += Number(entry.record_count) || 0;
      aggSessions += Number(entry.session_count) || 0;
      aggFiles += Number(entry.file_count) || 0;
      if (
        typeof entry.latest_at === "string" &&
        (!aggLatestAt || Date.parse(entry.latest_at) > Date.parse(aggLatestAt))
      ) {
        aggLatestAt = entry.latest_at;
      }
    }
    await writeJson(sidecarPath, {
      version: 1,
      source: "kiro-cli-usage-summary",
      total_credits: Number(aggCredits.toFixed(12)),
      record_count: aggRecords,
      session_count: aggSessions,
      file_count: aggFiles,
      latest_at: aggLatestAt,
      updated_at: new Date().toISOString(),
      installs,
    });
    await chmod600IfPossible(sidecarPath);
  } catch {
    // Credits are supplemental billing metadata. A sidecar write failure must
    // never block the canonical token queue.
  }
}

// Canonicalize a Kiro-CLI-emitted model id so IDE and CLI rows collapse when
// they refer to the same underlying Bedrock model. Examples:
//   anthropic.claude-sonnet-4-20250514-v1:0  -> claude-sonnet-4
//   claude-opus-4.6                           -> claude-opus-4.6
//   claude-sonnet-4.5                         -> claude-sonnet-4.5
//   auto                                      -> null (caller uses 'kiro-cli-agent')
//   <unknown/falsy>                           -> null (caller falls back to 'kiro-cli-agent')
//
// "auto" is treated as unknown because Kiro CLI's auto-routing does not
// expose the underlying Bedrock model id in the session file. Returning
// null lets pricing fall into the kiro-cli-agent bucket (sonnet-4 rates)
// rather than the literal "auto" string which matches Cursor's composer-1
// pricing by accident.
function canonicalizeKiroCliModelId(raw) {
  if (!raw || typeof raw !== "string") return null;
  let name = raw.trim();
  if (!name) return null;
  name = name.toLowerCase();
  if (name === "auto") return null;
  name = name.replace(/^(?:qdev|kiro)::/, "");
  // Strip provider prefix (anthropic., aws., openai., or a full Bedrock ARN).
  name = name.replace(
    /^(?:arn:aws:bedrock:[^:]*:[^:]*:(?:foundation-model\/)?|anthropic\.|openai\.|aws\.)/,
    "",
  );
  // Strip Bedrock revision suffix `:N`.
  name = name.replace(/:\d+$/, "");
  // Strip date + vN suffix (e.g. "-20250514-v1"), or lone "-vN", or lone date.
  name = name.replace(/-\d{8}-v\d+$/i, "");
  name = name.replace(/-v\d+$/i, "");
  name = name.replace(/-\d{8}$/, "");
  // Strip trailing ".v1" or similar Anthropic-on-Bedrock tails if present.
  name = name.replace(/\.v\d+$/i, "");
  return name || null;
}

// Read Kiro CLI requests using SQL-side json_extract so we don't pull the
// full (93 MB-ish) conversations_v2 blob back through sqlite3 -json.
//
// D-1: also surfaces `user_turn_metadata.continuation_id` so the cross-
// source retraction pass (parseKiroCliIncremental) can match whichever
// UUID kiro-cli used as the session link. The SQL column
// `conversation_id` and the inner JSON `continuation_id` are different
// UUIDs on observed data; covering both means retraction fires whichever
// side matches the live session's `session_id`.
function readKiroCliRequests(dbPath, env = process.env, sqliteOptions = {}) {
  if (!dbPath || !fssync.existsSync(dbPath)) return [];
  const sql =
    "SELECT conversation_id, " +
    "json_extract(value, '$.model_info.model_id') AS session_model_id, " +
    "json_extract(value, '$.user_turn_metadata.continuation_id') AS continuation_id, " +
    "json_extract(value, '$.user_turn_metadata.requests') AS requests_json " +
    "FROM conversations_v2 " +
    "WHERE json_extract(value, '$.user_turn_metadata.requests') IS NOT NULL";

  // WSL installs are read over the \\wsl$ UNC bridge; snapshot to tmp so
  // sqlite3 never opens a WAL database across the 9p bridge.
  let snapshot = null;
  let effectiveDbPath = dbPath;
  if (isUncPath(dbPath)) {
    try {
      snapshot = snapshotSqliteDb(dbPath);
      effectiveDbPath = snapshot.path;
    } catch (_e) { }
  }
  let rows;
  try {
    rows = readSqliteJsonRows(effectiveDbPath, sql, {
      label: "Kiro CLI",
      env,
      maxBuffer: 128 * 1024 * 1024,
      timeout: 120_000,
      ...sqliteOptions,
    });
  } finally {
    if (snapshot) snapshot.cleanup();
  }
  const flat = [];
  for (const row of rows) {
    let requests;
    try {
      requests = JSON.parse(row.requests_json || "[]");
    } catch {
      continue;
    }
    if (!Array.isArray(requests)) continue;
    for (const r of requests) {
      if (!r || typeof r !== "object") continue;
      flat.push({
        conversation_id: row.conversation_id,
        continuation_id: row.continuation_id || null,
        session_model_id: row.session_model_id || null,
        request_id: r.request_id || null,
        message_id: r.message_id || null,
        user_prompt_length: r.user_prompt_length,
        response_size: r.response_size,
        model_id: r.model_id || null,
        request_start_timestamp_ms: r.request_start_timestamp_ms,
      });
    }
  }
  return flat;
}

async function parseKiroCliIncremental({ sessionFiles, cursors, queuePath, onProgress, env, sqliteOptions } = {}) {
  await ensureDir(path.dirname(queuePath));
  const kiroCliState =
    cursors.kiroCli && typeof cursors.kiroCli === "object" ? cursors.kiroCli : {};
  const seenIds = new Set(Array.isArray(kiroCliState.seenIds) ? kiroCliState.seenIds : []);

  // Back-compat branch: if caller explicitly passes sessionFiles (an array of
  // per-session .json paths, the old contract used in tests/fixtures), read
  // them as user_turn_metadatas. New default path below reads the SQLite DB.
  if (Array.isArray(sessionFiles)) {
    return parseKiroCliFromSessionFiles({
      sessionFiles,
      cursors,
      queuePath,
      onProgress,
      env,
      kiroCliState,
      seenIds,
    });
  }

  const resolvedEnv = env || process.env;
  const dbPath = resolveKiroCliDbPath(resolvedEnv);

  // Combine three sources under the same (source='kiro', cursors.kiroCli)
  // namespace: historical rows from the SQLite DB, legacy live session state
  // from ~/.kiro/sessions/cli/{uuid}.json, and Kiro CLI 2.13+ event logs at
  // ~/.kiro/sessions/<workspaceHash>/sess_<uuid>/messages.jsonl. Request ID
  // shapes differ:
  // SQLite carries a persisted request_id UUID; session files synthesize
  // `${sessionId}:${loop_id.rand}`. When kiro-cli migrates a live session
  // into SQLite the same turn lands under a new request_id — the cross-
  // source retraction pass below (D-1 + TASK-007) matches session_id ↔
  // SQLite conversation_id OR continuation_id to subtract the orphan
  // session-file cursor entry before the new SQLite row is processed.
  const flatDb = fssync.existsSync(dbPath)
    ? readKiroCliRequests(dbPath, resolvedEnv, sqliteOptions)
    : [];
  const sessionFilesList = resolveKiroCliSessionFiles(resolvedEnv);
  let flatSessions = [];
  let kiroCreditTotal = 0;
  let kiroCreditRecords = 0;
  let kiroCreditSessions = 0;
  let kiroCreditFiles = 0;
  let latestKiroCreditAt = null;
  for (const sessionPath of sessionFilesList) {
    let turns;
    if (path.basename(sessionPath) === "messages.jsonl") {
      kiroCreditFiles++;
      const parsed = await readKiroCliV2SessionTurns(sessionPath);
      turns = parsed.turns;
      const credits = parsed.credits;
      kiroCreditTotal += credits.totalCredits;
      kiroCreditRecords += credits.recordCount;
      if (credits.recordCount > 0) kiroCreditSessions++;
      if (
        credits.latestAt &&
        (
          !latestKiroCreditAt ||
          Date.parse(credits.latestAt) > Date.parse(latestKiroCreditAt)
        )
      ) {
        latestKiroCreditAt = credits.latestAt;
      }
    } else {
      turns = await readKiroCliSessionTurns(sessionPath);
    }
    for (const turn of turns) flatSessions.push(turn);
  }
  await writeKiroCliCreditsSidecar({
    queuePath,
    // Install identity mirrors resolveKiroCliSessionFiles' sessions home so
    // dual installs keep separate sidecar entries.
    installKey:
      resolvedEnv.KIRO_HOME ||
      path.join(resolvedEnv.HOME || require("node:os").homedir(), ".kiro"),
    totalCredits: kiroCreditTotal,
    recordCount: kiroCreditRecords,
    sessionCount: kiroCreditSessions,
    fileCount: kiroCreditFiles,
    latestAt: latestKiroCreditAt,
  });
  // Per-request state replaces the old seenIds set. Each entry captures
  // what we contributed for that request_id last time, so a later mutation
  // (same request_id, different fingerprint) can subtract-old/add-new
  // instead of being skipped forever.
  const requestState =
    kiroCliState.requests && typeof kiroCliState.requests === "object"
      ? { ...kiroCliState.requests }
      : {};

  const hourlyState = normalizeHourlyState(cursors?.hourly);
  const touchedBuckets = new Set();
  const debugEnabled = ["1", "true"].includes(
    String(resolvedEnv.TOKENTRACKER_DEBUG || "").toLowerCase(),
  );

  // ── TASK-007 + D-1: cross-source retraction. When a conversation has
  //    migrated from the session-file tier into SQLite, the cursor's
  //    prior session-file entry (keyed `${sessionId}:${loopRand}` OR a
  //    bare message_id UUID when loop_id is absent) never matches the
  //    new SQLite request_id. Without retraction the old contribution
  //    stays in the bucket absolute and the new SQLite row is added on
  //    top — permanent double-count. D-6: typed non-empty check so a
  //    corrupt NULL/empty conv_id can't poison the match set.
  //
  // Two match sets are built:
  //   • migratedConvIds  — session_id → any row in SQLite. Used to scope
  //                        cursor retraction (coarse but safe because
  //                        un-migrated turns still present in the session
  //                        file are re-added later in this same run).
  //   • migratedMsgIds   — r.message_id → exact turn in SQLite. Used to
  //                        filter flatSessions at TURN granularity. An
  //                        active session with older migrated turns +
  //                        newer session-file-only turns must keep the
  //                        newer turns; session-level filtering dropped
  //                        them and caused Kiro CLI under-count.
  const migratedConvIds = new Set();
  const migratedMsgIds = new Set();
  for (const row of flatDb) {
    if (!row) continue;
    if (typeof row.conversation_id === "string" && row.conversation_id)
      migratedConvIds.add(row.conversation_id);
    if (typeof row.continuation_id === "string" && row.continuation_id)
      migratedConvIds.add(row.continuation_id);
    if (typeof row.message_id === "string" && row.message_id)
      migratedMsgIds.add(row.message_id);
  }
  if (migratedConvIds.size > 0) {
    // Pre-collect to retract so mutation during iteration is safe.
    // Retraction stays session-level: for every cursor entry whose
    // session_id has any row in SQLite, subtract its prior contribution.
    // This is provably correct because turns still live in the session
    // file get re-added in this same run via the (turn-granular) filter
    // below, producing a net delta of zero for un-migrated turns.
    const toRetract = [];
    for (const [reqId, prev] of Object.entries(requestState)) {
      if (!prev || typeof prev !== "object") continue;
      // Bug-2: prefer the stored session_id tag (new schema); fall back
      // to colon-split for legacy cursors pre-dating this change.
      let sid = null;
      if (typeof prev.session_id === "string" && prev.session_id) {
        sid = prev.session_id;
      } else {
        const colon = reqId.indexOf(":");
        if (colon > 0) sid = reqId.slice(0, colon);
      }
      if (!sid || !migratedConvIds.has(sid)) continue;
      toRetract.push([reqId, prev, sid]);
    }
    for (const [reqId, prev, sid] of toRetract) {
      if (
        prev.input_tokens ||
        prev.output_tokens ||
        prev.reasoning_output_tokens
      ) {
        const prevReasoning = toNonNegativeInt(
          prev.reasoning_output_tokens,
        );
        const prevBucket = getHourlyBucket(
          hourlyState,
          "kiro",
          prev.model,
          prev.bucketStart,
        );
        addTotals(prevBucket.totals, {
          input_tokens: -prev.input_tokens,
          cached_input_tokens: 0,
          cache_creation_input_tokens: 0,
          output_tokens: -prev.output_tokens,
          reasoning_output_tokens: -prevReasoning,
          total_tokens: -(
            prev.input_tokens +
            prev.output_tokens +
            prevReasoning
          ),
          conversation_count: -1,
        });
        touchedBuckets.add(bucketKey("kiro", prev.model, prev.bucketStart));
      }
      delete requestState[reqId];
      if (debugEnabled) {
        process.stderr.write(
          `[kiro-cli] retracted migrated session entry (conv ${sid})\n`,
        );
      }
    }
    // Turn-granular filter: drop a session-file turn only when at least
    // one of its assistant/tool_result message_ids is present in SQLite
    // (i.e. this specific turn has been flushed). Newer turns in the
    // same session that haven't yet landed in SQLite survive.
    //
    // Edge: a turn with no message_ids at all cannot be matched. We keep
    // it — preferring a rare potential double-count (narrow, since such
    // a turn would also have no request_id under the no-loop_id path and
    // be discarded upstream) over the reported regression of dropping
    // legitimate newer turns wholesale. D-14: still O(N) single-pass.
    const before = flatSessions.length;
    flatSessions = flatSessions.filter((s) => {
      if (!s) return false;
      const mids = Array.isArray(s.all_message_ids)
        ? s.all_message_ids
        : s.message_id
        ? [s.message_id]
        : [];
      for (const mid of mids) {
        if (typeof mid === "string" && mid && migratedMsgIds.has(mid)) {
          return false;
        }
      }
      return true;
    });
    if (debugEnabled && flatSessions.length !== before) {
      process.stderr.write(
        `[kiro-cli] dropped ${before - flatSessions.length} migrated session-file turn(s)\n`,
      );
    }
  }

  const flat = flatDb.concat(flatSessions);

  if (flat.length === 0) {
    // Bug-1: retraction may have touched buckets even with empty flat.
    // Clamp + cap BEFORE flushing so the early-return path applies the
    // same guarantees as the main path (fixes a skip that flushed
    // negative conversation_counts and left the cap unapplied).
    const cappedEarly = clampAndCapKiroCliState({
      requestState,
      hourlyState,
      touchedBuckets,
    });
    const bucketsQueued = await enqueueTouchedBuckets({
      queuePath,
      hourlyState,
      touchedBuckets,
    });
    const updatedAt = new Date().toISOString();
    hourlyState.updatedAt = updatedAt;
    cursors.hourly = hourlyState;
    cursors.kiroCli = {
      ...kiroCliState,
      requests: cappedEarly.requests,
      watermarkMs: Math.max(Number(kiroCliState.watermarkMs) || 0, cappedEarly.watermarkMs),
      updatedAt,
    };
    return { recordsProcessed: 0, eventsAggregated: 0, bucketsQueued };
  }
  const cb = typeof onProgress === "function" ? onProgress : null;
  let recordsProcessed = 0;
  let eventsAggregated = 0;

  // 2026-06 audit fix: requests older than the persisted prune watermark were
  // already counted once and had their cursor entry pruned by
  // clampAndCapKiroCliState — re-processing them (prev === undefined) re-ADDED
  // their tokens to the same bucket on every sync, inflating old buckets
  // without bound. Skip them; the watermark only ever advances, and starts at
  // 0 so a first-ever parse still ingests the full DB history.
  const kiroCliWatermarkMs = Number(kiroCliState.watermarkMs) || 0;

  for (let i = 0; i < flat.length; i++) {
    const r = flat[i];
    recordsProcessed++;

    const requestId = r.request_id || r.message_id;
    if (!requestId) continue;

    const promptChars = toNonNegativeInt(r.user_prompt_length);
    const responseChars = toNonNegativeInt(r.response_size);
    const reasoningChars = toNonNegativeInt(r.reasoning_size);
    const approxInput = Math.floor(promptChars / KIRO_CLI_CHARS_PER_TOKEN);
    const approxOutput = Math.floor(responseChars / KIRO_CLI_CHARS_PER_TOKEN);
    const approxReasoning = Math.floor(
      reasoningChars / KIRO_CLI_CHARS_PER_TOKEN,
    );

    const tsMs = Number(r.request_start_timestamp_ms);
    if (!Number.isFinite(tsMs) || tsMs <= 0) continue;
    if (tsMs < kiroCliWatermarkMs) continue;
    const bucketStart = toUtcHalfHourStart(new Date(tsMs).toISOString());
    if (!bucketStart) continue;

    const rawModel = r.model_id || r.session_model_id;
    const canonical = canonicalizeKiroCliModelId(rawModel);
    const model = canonical || "kiro-cli-agent";

    // Fingerprint captures every field whose change should cause a re-bucket.
    const fingerprint =
      `${promptChars}:${responseChars}:${reasoningChars}:${model}:${tsMs}`;
    const prev = requestState[requestId];
    if (prev && prev.fingerprint === fingerprint) continue; // unchanged

    // Subtract the prior contribution (if any) from its prior bucket so the
    // bucket's absolute totals reflect the CURRENT truth, not the historical
    // truth. enqueueTouchedBuckets will emit the net delta at flush time.
    if (
      prev &&
      (
        prev.input_tokens ||
        prev.output_tokens ||
        prev.reasoning_output_tokens
      )
    ) {
      const prevReasoning = toNonNegativeInt(
        prev.reasoning_output_tokens,
      );
      const prevBucket = getHourlyBucket(hourlyState, "kiro", prev.model, prev.bucketStart);
      addTotals(prevBucket.totals, {
        input_tokens: -prev.input_tokens,
        cached_input_tokens: 0,
        cache_creation_input_tokens: 0,
        output_tokens: -prev.output_tokens,
        reasoning_output_tokens: -prevReasoning,
        total_tokens: -(
          prev.input_tokens +
          prev.output_tokens +
          prevReasoning
        ),
        conversation_count: -1,
      });
      touchedBuckets.add(bucketKey("kiro", prev.model, prev.bucketStart));
    }

    // Add the new contribution.
    if (approxInput > 0 || approxOutput > 0 || approxReasoning > 0) {
      const bucket = getHourlyBucket(hourlyState, "kiro", model, bucketStart);
      addTotals(bucket.totals, {
        input_tokens: approxInput,
        cached_input_tokens: 0,
        cache_creation_input_tokens: 0,
        output_tokens: approxOutput,
        reasoning_output_tokens: approxReasoning,
        total_tokens: approxInput + approxOutput + approxReasoning,
        conversation_count: 1,
      });
      touchedBuckets.add(bucketKey("kiro", model, bucketStart));
      eventsAggregated++;
    }

    // Always record the cursor entry (even for zero-token requests) so we
    // don't re-count later if Kiro rewrites this request with real data.
    // Bug-2: tag session-origin entries with session_id so the retraction
    // pass can identify them regardless of request_id format (the
    // no-loop_id fallback produces a bare UUID with no colon, which would
    // otherwise be indistinguishable from SQLite's UUID keys).
    requestState[requestId] = {
      fingerprint,
      bucketStart,
      model,
      input_tokens: approxInput,
      output_tokens: approxOutput,
      reasoning_output_tokens: approxReasoning,
      ...(r.session_id ? { session_id: r.session_id } : {}),
    };

    if (cb && i % 50 === 0) {
      cb({
        index: i + 1,
        total: flat.length,
        recordsProcessed,
        eventsAggregated,
        bucketsQueued: touchedBuckets.size,
      });
    }
  }

  const cappedState = clampAndCapKiroCliState({
    requestState,
    hourlyState,
    touchedBuckets,
  });

  const bucketsQueued = await enqueueTouchedBuckets({ queuePath, hourlyState, touchedBuckets });
  const updatedAt = new Date().toISOString();
  hourlyState.updatedAt = updatedAt;
  cursors.hourly = hourlyState;
  cursors.kiroCli = {
    ...kiroCliState,
    requests: cappedState.requests,
    watermarkMs: Math.max(kiroCliWatermarkMs, cappedState.watermarkMs),
    updatedAt,
  };

  return { recordsProcessed, eventsAggregated, bucketsQueued };
}

// TASK-004 + TASK-010 + Bug-1: shared end-of-run clamp + cap for
// parseKiroCliIncremental. Centralized so the main path AND the
// retraction-only early-return path both apply the same guarantees.
// Mutates hourlyState bucket totals in place (clamp) and returns a new
// capped requestState object (cap).
const KIRO_CLI_CURSOR_MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000;
const KIRO_CLI_CURSOR_MAX_ENTRIES = 20_000;

function clampAndCapKiroCliState({ requestState, hourlyState, touchedBuckets }) {
  // TASK-010: clamp conversation_count to >= 0 on Kiro-touched buckets
  // only. The shared enqueueTouchedBuckets is left untouched so
  // legitimate negatives from the 10 other parsers are not masked. Kiro
  // negatives come from the subtract-old pass on mutation or retraction.
  for (const key of touchedBuckets) {
    const bucket = hourlyState.buckets && hourlyState.buckets[key];
    if (bucket && bucket.totals && bucket.totals.conversation_count < 0) {
      bucket.totals.conversation_count = 0;
    }
  }
  // TASK-004: cap cursors.kiroCli.requests by age + count. Runs LAST so
  // nothing active or just-retracted is pruned mid-flight.
  //
  // 2026-06 audit fix: pruning an entry while readKiroCliRequests has no
  // time floor meant the same request came back next sync with
  // `prev === undefined` and was re-ADDED to its (old) bucket — every sync,
  // forever. The returned watermarkMs records how far this prune reached;
  // the parse loop skips any request older than the persisted watermark, so
  // a pruned request can never be re-counted. First-ever parse still counts
  // arbitrarily old history (watermark starts at 0).
  const ageCutoffMs = Date.now() - KIRO_CLI_CURSOR_MAX_AGE_MS;
  const cappedEntries = [];
  for (const [reqId, entry] of Object.entries(requestState)) {
    if (!entry || typeof entry !== "object") continue;
    const ts = entry.bucketStart ? Date.parse(entry.bucketStart) : NaN;
    if (!Number.isFinite(ts) || ts < ageCutoffMs) continue;
    cappedEntries.push([reqId, entry, ts]);
  }
  // +30min margin: entries are pruned by bucketStart (half-hour floor) while
  // the parse loop skips by raw request ts, which can sit up to 30 minutes
  // after its bucketStart. Without the margin a request whose bucket just
  // crossed the cutoff would be pruned yet still pass the skip, re-adding for
  // a few syncs until the watermark catches up.
  let watermarkMs = ageCutoffMs + 30 * 60 * 1000;
  if (cappedEntries.length > KIRO_CLI_CURSOR_MAX_ENTRIES) {
    cappedEntries.sort((a, b) => b[2] - a[2]); // newest first
    // Newest EVICTED entry sits at index MAX_ENTRIES after the sort; the
    // watermark must clear it so count-capped evictions can't re-add either.
    watermarkMs = Math.max(watermarkMs, cappedEntries[KIRO_CLI_CURSOR_MAX_ENTRIES][2] + 1);
    cappedEntries.length = KIRO_CLI_CURSOR_MAX_ENTRIES;
  }
  const capped = {};
  for (const [reqId, entry] of cappedEntries) capped[reqId] = entry;
  return { requests: capped, watermarkMs };
}

// Back-compat path: per-session .json files (the old fixture shape). Emits
// exact tokens if the fixture happens to carry them (which the test fixture
// does). Used only by the test/rollout-parser.test.js fixture tests.
async function parseKiroCliFromSessionFiles({
  sessionFiles,
  cursors,
  queuePath,
  onProgress,
  env,
  kiroCliState,
  seenIds,
}) {
  const fileOffsets =
    kiroCliState.fileOffsets && typeof kiroCliState.fileOffsets === "object"
      ? { ...kiroCliState.fileOffsets }
      : {};
  if (sessionFiles.length === 0) {
    cursors.kiroCli = {
      ...kiroCliState,
      seenIds: Array.from(seenIds),
      fileOffsets,
      updatedAt: new Date().toISOString(),
    };
    return {
      recordsProcessed: 0,
      eventsAggregated: 0,
      bucketsQueued: 0,
    };
  }

  const hourlyState = normalizeHourlyState(cursors?.hourly);
  const touchedBuckets = new Set();
  const cb = typeof onProgress === "function" ? onProgress : null;
  let recordsProcessed = 0;
  let eventsAggregated = 0;

  for (let fileIdx = 0; fileIdx < sessionFiles.length; fileIdx++) {
    const filePath = sessionFiles[fileIdx];
    let stat;
    try {
      stat = fssync.statSync(filePath);
    } catch {
      continue;
    }

    const prevEntry = fileOffsets[filePath] || {};
    const prevMtime = Number(prevEntry.mtimeMs) || 0;
    const prevLastIndex = Number.isFinite(Number(prevEntry.lastIndex))
      ? Number(prevEntry.lastIndex)
      : -1;
    if (prevMtime && stat.mtimeMs <= prevMtime) continue;

    let parsed;
    try {
      parsed = JSON.parse(fssync.readFileSync(filePath, "utf8"));
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== "object") continue;

    const turns = Array.isArray(
      parsed?.session_state?.conversation_metadata?.user_turn_metadatas,
    )
      ? parsed.session_state.conversation_metadata.user_turn_metadatas
      : [];
    const sessionId = typeof parsed.session_id === "string" ? parsed.session_id : filePath;
    const sessionModelId =
      (parsed?.session_state?.rts_model_state?.model_info &&
        (parsed.session_state.rts_model_state.model_info.model_id ||
          parsed.session_state.rts_model_state.model_info.modelId)) ||
      null;

    let maxIndex = prevLastIndex;
    for (let i = 0; i < turns.length; i++) {
      if (i <= prevLastIndex) continue;
      const turn = turns[i];
      if (!turn || typeof turn !== "object") continue;
      recordsProcessed++;

      const input = toNonNegativeInt(turn.input_tokens);
      const output = toNonNegativeInt(turn.output_tokens);
      const cacheRead = toNonNegativeInt(
        turn.cache_read_input_tokens ?? turn.cached_input_tokens,
      );
      const cacheCreation = toNonNegativeInt(
        turn.cache_creation_input_tokens ?? turn.cache_write_input_tokens,
      );
      const reasoning = toNonNegativeInt(turn.reasoning_output_tokens);
      if (input === 0 && output === 0 && cacheRead === 0 && cacheCreation === 0) {
        maxIndex = i;
        continue;
      }

      const ts = turn.timestamp || turn.created_at || turn.updated_at;
      if (!ts) continue;
      const bucketStart = toUtcHalfHourStart(ts);
      if (!bucketStart) continue;

      const turnMessageId =
        typeof turn.message_id === "string" && turn.message_id ? turn.message_id : null;
      const dedupKey = turnMessageId ? `${sessionId}:${turnMessageId}` : null;
      if (dedupKey && seenIds.has(dedupKey)) {
        maxIndex = i;
        continue;
      }

      const rawModel =
        turn.model_id ||
        turn.modelId ||
        (turn.model_info && (turn.model_info.model_id || turn.model_info.modelId)) ||
        sessionModelId;
      const normalized = rawModel ? normalizeKiroModelName(rawModel) : null;
      const model = normalized || "kiro-cli-agent";

      const delta = {
        input_tokens: input,
        cached_input_tokens: cacheRead,
        cache_creation_input_tokens: cacheCreation,
        output_tokens: output,
        reasoning_output_tokens: reasoning,
        total_tokens: input + output + cacheRead + cacheCreation + reasoning,
        conversation_count: 1,
      };

      const bucket = getHourlyBucket(hourlyState, "kiro", model, bucketStart);
      addTotals(bucket.totals, delta);
      touchedBuckets.add(bucketKey("kiro", model, bucketStart));
      if (dedupKey) seenIds.add(dedupKey);
      maxIndex = i;
      eventsAggregated++;

      if (cb) {
        cb({
          index: fileIdx + 1,
          total: sessionFiles.length,
          recordsProcessed,
          eventsAggregated,
          bucketsQueued: touchedBuckets.size,
        });
      }
    }

    fileOffsets[filePath] = {
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      lastIndex: maxIndex,
    };
  }

  const seenArr = Array.from(seenIds);
  const cappedSeen = seenArr.length > 10_000 ? seenArr.slice(seenArr.length - 10_000) : seenArr;

  const bucketsQueued = await enqueueTouchedBuckets({ queuePath, hourlyState, touchedBuckets });
  const updatedAt = new Date().toISOString();
  hourlyState.updatedAt = updatedAt;
  cursors.hourly = hourlyState;
  cursors.kiroCli = { ...kiroCliState, seenIds: cappedSeen, fileOffsets, updatedAt };

  return {
    recordsProcessed,
    eventsAggregated,
    bucketsQueued,
  };
}

// ─────────────────────────────────────────────────────────────────────────────

function resolveKimiHome(env = process.env) {
  const home = require("node:os").homedir();
  const explicit = typeof env?.KIMI_HOME === "string" ? env.KIMI_HOME.trim() : "";
  if (explicit) return path.resolve(explicit);
  if (process.platform === "win32") {
    return pickWin32ProviderPath({
      env,
      nativeValue: path.join(home, ".kimi"),
      wslProviderDir: ".kimi",
    });
  }
  return path.join(home, ".kimi");
}

function resolveKimiWireFiles(env = process.env) {
  const kimiHome = resolveKimiHome(env);
  if (!kimiHome) return [];
  const sessionsDir = path.join(kimiHome, "sessions");
  if (!fssync.existsSync(sessionsDir)) return [];
  const files = [];
  try {
    for (const ws of fssync.readdirSync(sessionsDir)) {
      const wsDir = path.join(sessionsDir, ws);
      let wsStat;
      try { wsStat = fssync.statSync(wsDir); } catch { continue; }
      if (!wsStat.isDirectory()) continue;
      for (const sess of fssync.readdirSync(wsDir)) {
        const wireFile = path.join(wsDir, sess, "wire.jsonl");
        if (fssync.existsSync(wireFile)) files.push(wireFile);
      }
    }
  } catch { /* ignore */ }
  return files;
}

async function parseKimiIncremental({ wireFiles, cursors, queuePath, projectQueuePath, publicRepoResolver, onProgress, env, model } = {}) {
  await ensureDir(path.dirname(queuePath));
  const kimiState = cursors.kimi && typeof cursors.kimi === "object" ? cursors.kimi : {};
  const seenIds = new Set(Array.isArray(kimiState.seenIds) ? kimiState.seenIds : []);
  const fileOffsets =
    kimiState.fileOffsets && typeof kimiState.fileOffsets === "object"
      ? { ...kimiState.fileOffsets }
      : {};

  const files = Array.isArray(wireFiles)
    ? wireFiles
    : resolveKimiWireFiles(env || process.env);
  const kimiModel = model || resolveKimiDefaultModel(env || process.env);
  if (files.length === 0) {
    cursors.kimi = { ...kimiState, seenIds: Array.from(seenIds), fileOffsets, updatedAt: new Date().toISOString() };
    return { recordsProcessed: 0, eventsAggregated: 0, bucketsQueued: 0 };
  }

  const hourlyState = normalizeHourlyState(cursors?.hourly);
  const touchedBuckets = new Set();
  const projectEnabled = typeof projectQueuePath === "string" && projectQueuePath.length > 0;
  const projectState = projectEnabled ? normalizeProjectState(cursors?.projectHourly) : null;
  const projectTouchedBuckets = projectEnabled ? new Set() : null;
  const projectMetaCache = projectEnabled ? new Map() : null;
  const publicRepoCache = projectEnabled ? new Map() : null;
  const projectContextByCwd = projectEnabled ? new Map() : null;
  const cb = typeof onProgress === "function" ? onProgress : null;
  let recordsProcessed = 0;
  let eventsAggregated = 0;

  for (let fileIdx = 0; fileIdx < files.length; fileIdx++) {
    const filePath = files[fileIdx];
    let stat;
    try { stat = fssync.statSync(filePath); } catch { continue; }

    const prevEntry = fileOffsets[filePath] || {};
    const prevSize = Number(prevEntry.size) || 0;
    const prevIno = prevEntry.ino;
    const inodeChanged = typeof prevIno === "number" && prevIno !== stat.ino;
    const startOffset = stat.size < prevSize || inodeChanged ? 0 : prevSize;
    if (stat.size <= startOffset) continue;

    let stream;
    try {
      stream = fssync.createReadStream(filePath, { encoding: "utf8", start: startOffset });
    } catch { continue; }
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });

    let fileCwd = null;
    let fileProjectScope = null;
    for await (const line of rl) {
      if (!line || !line.trim()) continue;
      let entry;
      try { entry = JSON.parse(line); } catch { continue; }

      // The loop event stamps the workspace cwd; the first one seen wins and
      // attributes every delta this file contributes to the project queue.
      if (!fileCwd) {
        const recordCwd = entry?.event?.display?.cwd || entry?.cwd || null;
        if (typeof recordCwd === "string" && recordCwd) {
          fileCwd = recordCwd;
          if (projectEnabled && projectState) {
            const cached = projectContextByCwd.get(fileCwd);
            if (cached !== undefined) {
              fileProjectScope = cached;
            } else {
              const projectContext = await resolveProjectContextForPath({
                startDir: wsl.mapWslCwdToUnc(fileCwd, filePath),
                projectMetaCache,
                publicRepoCache,
                publicRepoResolver,
                projectState,
              });
              fileProjectScope = {
                projectRef: projectContext?.projectRef || null,
                projectKey: projectContext?.projectKey || null,
              };
              projectContextByCwd.set(fileCwd, fileProjectScope);
            }
          }
        }
      }

      const msg = entry.message;
      if (!msg || msg.type !== "StatusUpdate") continue;

      const payload = msg.payload;
      if (!payload) continue;
      const { token_usage, message_id } = payload;
      if (!token_usage || !message_id) continue;
      if (seenIds.has(message_id)) continue;

      recordsProcessed++;

      const input = toNonNegativeInt(token_usage.input_other);
      const output = toNonNegativeInt(token_usage.output);
      const cacheRead = toNonNegativeInt(token_usage.input_cache_read);
      const cacheCreation = toNonNegativeInt(token_usage.input_cache_creation);
      if (input === 0 && output === 0 && cacheRead === 0 && cacheCreation === 0) {
        seenIds.add(message_id);
        continue;
      }

      const epochSec = entry.timestamp ?? payload.timestamp;
      if (epochSec == null || !Number.isFinite(Number(epochSec))) continue;
      const tsIso = new Date(Number(epochSec) * 1000).toISOString();
      const bucketStart = toUtcHalfHourStart(tsIso);
      if (!bucketStart) continue;

      const delta = {
        input_tokens: input,
        cached_input_tokens: cacheRead,
        cache_creation_input_tokens: cacheCreation,
        output_tokens: output,
        reasoning_output_tokens: 0,
        total_tokens: input + output + cacheRead + cacheCreation,
        conversation_count: 1,
      };

      const bucket = getHourlyBucket(hourlyState, "kimi", kimiModel, bucketStart);
      addTotals(bucket.totals, delta);
      touchedBuckets.add(bucketKey("kimi", kimiModel, bucketStart));
      if (fileProjectScope?.projectRef && fileProjectScope?.projectKey) {
        const projectBucket = getProjectBucket(
          projectState,
          fileProjectScope.projectKey,
          "kimi",
          bucketStart,
          fileProjectScope.projectRef,
        );
        addTotals(projectBucket.totals, delta);
        projectTouchedBuckets.add(projectBucketKey(fileProjectScope.projectKey, "kimi", bucketStart));
      }
      seenIds.add(message_id);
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
    }

    let postStat = stat;
    try { postStat = fssync.statSync(filePath); } catch {}
    fileOffsets[filePath] = { size: postStat.size, mtimeMs: postStat.mtimeMs, ino: postStat.ino };
  }

  // Cap seenIds to last 10k to bound cursor state size
  const seenArr = Array.from(seenIds);
  const cappedSeen = seenArr.length > 10_000 ? seenArr.slice(seenArr.length - 10_000) : seenArr;

  const bucketsQueued = await enqueueTouchedBuckets({ queuePath, hourlyState, touchedBuckets });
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
  cursors.kimi = { ...kimiState, seenIds: cappedSeen, fileOffsets, updatedAt };

  return { recordsProcessed, eventsAggregated, bucketsQueued, projectBucketsQueued };
}

// ─────────────────────────────────────────────────────────────────────────────
// Kimi Code (official @moonshot-ai/kimi-code) — passive JSONL reader.
//
// Distinct from the legacy community `kimi-cli` above (Python, ~/.kimi). The
// official single-binary product stores under ~/.kimi-code/ with a different
// session layout and wire protocol:
//
//   ~/.kimi-code/sessions/<wd_dir_hash>/<session_id>/agents/<name>/wire.jsonl
//
// proto 1.x events are namespaced and carry `type` at the top level. Per-step
// token usage rides on a `step.end` loop event (wrapped in
// `context.append_loop_event`) with an Anthropic-style usage object:
//
//   {"type":"context.append_loop_event",
//    "event":{"type":"step.end","uuid":"<stepUuid>","turnId":"..","step":N,
//      "usage":{"input_tokens":N,"output_tokens":N,
//               "cache_read_input_tokens":N,"cache_creation_input_tokens":N}},
//    "time":<epoch_ms>}
//
// Model comes from the per-session `config.update` event's `modelAlias`
// (e.g. "kimi-code/kimi-k2.6" -> "kimi-k2.6"). Emitted under source "kimi" so
// new + legacy sessions aggregate together. Independent cursor (cursors.kimiCode)
// keeps state from colliding with the legacy reader's cursors.kimi.
function resolveKimiCodeHome(env = process.env) {
  const home = require("node:os").homedir();
  const explicit = typeof env?.KIMI_CODE_HOME === "string" ? env.KIMI_CODE_HOME.trim() : "";
  if (explicit) return path.resolve(explicit);
  if (process.platform === "win32") {
    return pickWin32ProviderPath({
      env,
      nativeValue: path.join(home, ".kimi-code"),
      wslProviderDir: ".kimi-code",
    });
  }
  return path.join(home, ".kimi-code");
}

function walkKimiCodeWireFiles(sessionsDir) {
  const files = [];
  if (!sessionsDir || !fssync.existsSync(sessionsDir)) return files;
  const walk = (dir, depth) => {
    if (depth > 5) return;
    let entries;
    try { entries = fssync.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full, depth + 1);
      else if (ent.name === "wire.jsonl") files.push(full);
    }
  };
  walk(sessionsDir, 0);
  return files;
}

// Kimi 桌面版（Electron）自带同一套 kimi-code 运行时，wire 布局与 CLI 完全
// 一致（sessions/<workspace>/<conv>/agents/main/wire.jsonl），走查深度 5 恰好
// 覆盖。只在 env 带真实 APPDATA 时启用（生产 process.env 必有，沙箱化的测试
// env 没有），显式 KIMI_CODE_HOME（测试/自定义安装）时也跳过。(2026-10-16)
function resolveKimiDesktopHome(env = process.env) {
  const appData = typeof env?.APPDATA === "string" ? env.APPDATA.trim() : "";
  if (!appData) return null;
  return path.join(appData, "kimi-desktop", "daimon-share", "daimon", "runtime", "kimi-code", "home");
}

function resolveKimiCodeWireFiles(env = process.env) {
  const kimiHome = resolveKimiCodeHome(env);
  const files = walkKimiCodeWireFiles(kimiHome ? path.join(kimiHome, "sessions") : null);
  const explicit = typeof env?.KIMI_CODE_HOME === "string" ? env.KIMI_CODE_HOME.trim() : "";
  if (!explicit) {
    const desktopHome = resolveKimiDesktopHome(env);
    if (desktopHome && path.resolve(desktopHome) !== path.resolve(kimiHome || "")) {
      for (const file of walkKimiCodeWireFiles(path.join(desktopHome, "sessions"))) {
        if (!files.includes(file)) files.push(file);
      }
    }
  }
  return files;
}

function resolveKimiCodeDefaultModel(env = process.env) {
  const fallback = "kimi-for-coding";
  try {
    const kimiHome = resolveKimiCodeHome(env);
    if (!kimiHome) return fallback;
    const cfgPath = path.join(kimiHome, "config.toml");
    const raw = fssync.readFileSync(cfgPath, "utf8");
    const m = raw.match(/^\s*default_model\s*=\s*"([^"]+)"/m);
    if (!m) return fallback;
    return m[1].includes("/") ? m[1].split("/").pop() : m[1] || fallback;
  } catch {
    return fallback;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// CodeArts Agent (Huawei's VS Code fork). Its embedded AgentCore is an
// OpenCode derivative: sessions/tokens live in a drizzle sqlite db at
//
//   ~/.codeartsdoer/codearts-data/opencode.db
//
// message.data (assistant rows) carries the authoritative usage after the
// turn finishes (data.finish set): tokens {total, input, output, reasoning,
// cache {read, write}}, modelID and providerID (Huawei's internal gateway).
// Only finished rows are aggregated, so a turn scanned mid-flight is picked
// up complete on a later sync and never double-counted. Emitted under source
// "codearts". Independent cursor (cursors.codearts). (2026-10-19)
function resolveCodeartsDbPath(env = process.env) {
  const explicit = typeof env?.TOKENTRACKER_CODEARTS_DB === "string" ? env.TOKENTRACKER_CODEARTS_DB.trim() : "";
  if (explicit) return path.resolve(explicit);
  const home = env?.HOME || env?.USERPROFILE || require("node:os").homedir();
  return path.join(home, ".codeartsdoer", "codearts-data", "opencode.db");
}

async function parseCodeartsIncremental({ dbPath, cursors, queuePath, projectQueuePath, publicRepoResolver, onProgress, env } = {}) {
  await ensureDir(path.dirname(queuePath));
  const state = cursors.codearts && typeof cursors.codearts === "object"
    ? { lastRowId: Number(cursors.codearts.lastRowId) || 0, seenIds: new Set(Array.isArray(cursors.codearts.seenIds) ? cursors.codearts.seenIds : []), updatedAt: cursors.codearts.updatedAt }
    : { lastRowId: 0, seenIds: new Set(), updatedAt: null };
  const seenIds = new Set(state.seenIds);

  const target = dbPath || resolveCodeartsDbPath(env || process.env);
  let db = null;
  try {
    const { DatabaseSync } = require("node:sqlite");
    db = new DatabaseSync(target, { readOnly: true });
  } catch {
    // Not installed, db not created yet, or locked — nothing to scan.
    cursors.codearts = { lastRowId: state.lastRowId, seenIds: Array.from(seenIds), updatedAt: state.updatedAt };
    return { recordsProcessed: 0, eventsAggregated: 0, bucketsQueued: 0 };
  }

  const hourlyState = normalizeHourlyState(cursors?.hourly);
  const touchedBuckets = new Set();
  const projectEnabled = typeof projectQueuePath === "string" && projectQueuePath.length > 0;
  const projectState = projectEnabled ? normalizeProjectState(cursors?.projectHourly) : null;
  const projectTouchedBuckets = projectEnabled ? new Set() : null;
  const projectMetaCache = projectEnabled ? new Map() : null;
  const publicRepoCache = projectEnabled ? new Map() : null;
  const projectContextByDirectory = projectEnabled ? new Map() : null;
  const cb = typeof onProgress === "function" ? onProgress : null;
  let recordsProcessed = 0;
  let eventsAggregated = 0;
  let maxRowId = state.lastRowId;

  try {
    // Older AgentCore schemas have no session table — degrade to hourly-only
    // attribution instead of failing the whole parse.
    const hasSessionTable = db.prepare(
      "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'session'",
    ).get().n > 0;
    const rows = hasSessionTable
      ? db.prepare(
          "SELECT m.rowid AS rid, m.data, s.directory AS directory FROM message m "
            + "LEFT JOIN session s ON s.id = m.session_id "
            + "WHERE m.rowid > ? ORDER BY m.rowid",
        ).all(state.lastRowId)
      : db.prepare(
          "SELECT rowid AS rid, data FROM message WHERE rowid > ? ORDER BY rowid",
        ).all(state.lastRowId);
    for (const row of rows) {
      if (row.rid > maxRowId) maxRowId = row.rid;
      let parsed;
      try { parsed = JSON.parse(row.data); } catch { continue; }
      if (!parsed || parsed.role !== "assistant" || parsed.finish == null) continue;
      const tokens = parsed.tokens || {};
      const input = toNonNegativeInt(tokens.input);
      const output = toNonNegativeInt(tokens.output);
      const reasoning = toNonNegativeInt(tokens.reasoning);
      const cacheRead = toNonNegativeInt(tokens.cache?.read);
      const cacheWrite = toNonNegativeInt(tokens.cache?.write);
      if (input === 0 && output === 0 && cacheRead === 0 && cacheWrite === 0) {
        seenIds.add(row.rid + ":" + String(parsed.id || ""));
        continue;
      }
      const created = parsed.time?.created;
      const bucketStart = Number.isFinite(Number(created))
        ? toUtcHalfHourStart(new Date(Number(created)).toISOString())
        : null;
      if (!bucketStart) continue;
      recordsProcessed++;

      const codeartsModel = String(parsed.modelID || "unknown").trim() || "unknown";
      const delta = {
        input_tokens: input,
        cached_input_tokens: cacheRead,
        cache_creation_input_tokens: cacheWrite,
        output_tokens: output,
        reasoning_output_tokens: reasoning,
        total_tokens: input + output + cacheRead + cacheWrite + reasoning,
        conversation_count: 1,
      };
      const bucket = getHourlyBucket(hourlyState, "codearts", codeartsModel, bucketStart);
      addTotals(bucket.totals, delta);
      touchedBuckets.add(bucketKey("codearts", codeartsModel, bucketStart));
      // Project attribution: the session row stamps the workspace directory;
      // resolve it once per directory (cached) and mirror the same delta.
      if (projectEnabled && typeof row.directory === "string" && row.directory) {
        let scope = projectContextByDirectory.get(row.directory);
        if (scope === undefined) {
          const projectContext = await resolveProjectContextForPath({
            startDir: wsl.mapWslCwdToUnc(row.directory, dbPath),
            projectMetaCache,
            publicRepoCache,
            publicRepoResolver,
            projectState,
          });
          scope = {
            projectRef: projectContext?.projectRef || null,
            projectKey: projectContext?.projectKey || null,
          };
          projectContextByDirectory.set(row.directory, scope);
        }
        if (scope?.projectRef && scope?.projectKey) {
          const projectBucket = getProjectBucket(
            projectState,
            scope.projectKey,
            "codearts",
            bucketStart,
            scope.projectRef,
          );
          addTotals(projectBucket.totals, delta);
          projectTouchedBuckets.add(projectBucketKey(scope.projectKey, "codearts", bucketStart));
        }
      }
      seenIds.add(row.rid + ":" + String(parsed.id || ""));
      eventsAggregated++;
    }
  } finally {
    try { db.close(); } catch { /* already closed */ }
  }
  if (cb) {
    cb({ recordsProcessed, eventsAggregated, bucketsQueued: touchedBuckets.size });
  }

  const seenArr = Array.from(seenIds);
  const cappedSeen = seenArr.length > 20_000 ? seenArr.slice(seenArr.length - 20_000) : seenArr;
  const bucketsQueued = await enqueueTouchedBuckets({ queuePath, hourlyState, touchedBuckets });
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
  cursors.codearts = { lastRowId: maxRowId, seenIds: cappedSeen, updatedAt };

  return { recordsProcessed, eventsAggregated, bucketsQueued, projectBucketsQueued };
}

function kimiCodeModelAlias(value) {
  if (typeof value !== "string" || !value) return null;
  return value.includes("/") ? value.split("/").pop() : value;
}

async function parseKimiCodeIncremental({ wireFiles, cursors, queuePath, onProgress, env, model } = {}) {
  await ensureDir(path.dirname(queuePath));
  const state = cursors.kimiCode && typeof cursors.kimiCode === "object" ? cursors.kimiCode : {};
  const seenIds = new Set(Array.isArray(state.seenIds) ? state.seenIds : []);
  const fileOffsets =
    state.fileOffsets && typeof state.fileOffsets === "object" ? { ...state.fileOffsets } : {};

  const files = Array.isArray(wireFiles) ? wireFiles : resolveKimiCodeWireFiles(env || process.env);
  const fallbackModel = model || resolveKimiCodeDefaultModel(env || process.env);
  if (files.length === 0) {
    cursors.kimiCode = { ...state, seenIds: Array.from(seenIds), fileOffsets, updatedAt: new Date().toISOString() };
    return { recordsProcessed: 0, eventsAggregated: 0, bucketsQueued: 0 };
  }

  const hourlyState = normalizeHourlyState(cursors?.hourly);
  const touchedBuckets = new Set();
  const cb = typeof onProgress === "function" ? onProgress : null;
  let recordsProcessed = 0;
  let eventsAggregated = 0;

  for (let fileIdx = 0; fileIdx < files.length; fileIdx++) {
    const filePath = files[fileIdx];
    let stat;
    try { stat = fssync.statSync(filePath); } catch { continue; }

    const prevEntry = fileOffsets[filePath] || {};
    const prevSize = Number(prevEntry.size) || 0;
    const prevIno = prevEntry.ino;
    const inodeChanged = typeof prevIno === "number" && prevIno !== stat.ino;
    const startOffset = stat.size < prevSize || inodeChanged ? 0 : prevSize;
    // Persist the latest config/profile/request model so an incremental read
    // starting after that declaration keeps the same attribution.
    let fileModel = (typeof prevEntry.model === "string" && prevEntry.model) || fallbackModel;
    if (stat.size <= startOffset) continue;

    let stream;
    try {
      stream = fssync.createReadStream(filePath, { encoding: "utf8", start: startOffset });
    } catch { continue; }
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });

    for await (const line of rl) {
      if (!line || !line.trim()) continue;
      let entry;
      try { entry = JSON.parse(line); } catch { continue; }

      // Kimi Code 2.x can bind or reroute the model without config.update.
      // These records precede step.end and carry the model actually requested.
      if (["config.update", "profile.bind", "llm.request"].includes(entry.type)) {
        const alias = kimiCodeModelAlias(entry.modelAlias || entry.model);
        if (alias) fileModel = alias;
        continue;
      }

      const evt =
        entry.type === "context.append_loop_event" && entry.event && typeof entry.event === "object"
          ? entry.event
          : entry;
      if (!evt || evt.type !== "step.end") continue;
      const usage = evt.usage;
      if (!usage || typeof usage !== "object") continue;
      const id = evt.uuid;
      if (!id || seenIds.has(id)) continue;

      recordsProcessed++;

      // kimi-code's wire usage comes in two shapes across versions:
      //  - camelCase (proto 0.6.0+, current): { inputOther, inputCacheRead,
      //    inputCacheCreation, output } where inputOther is already fresh
      //    (non-cached) input — this is `response.usage` straight from the LLM
      //    adapter (verified in @moonshot-ai/kimi-code 0.6.0/0.7.0/0.9.0).
      //  - Anthropic-style (older): { input_tokens, output_tokens,
      //    cache_read_input_tokens, cache_creation_input_tokens }. OpenAI-compat
      //    models fold cached reads into input_tokens and expose them via
      //    input_tokens_details.cached_tokens — subtract so we never double-count.
      // step.end and usage.record carry the SAME per-step usage object, so we
      // read only step.end here (reading both would double-count ~2x).
      let cacheCreation;
      let cacheRead;
      let input;
      let output;
      if (usage.inputOther != null) {
        input = toNonNegativeInt(usage.inputOther);
        cacheRead = toNonNegativeInt(usage.inputCacheRead);
        cacheCreation = toNonNegativeInt(usage.inputCacheCreation);
        output = toNonNegativeInt(usage.output);
      } else {
        cacheCreation = toNonNegativeInt(usage.cache_creation_input_tokens);
        if (usage.cache_read_input_tokens != null) {
          cacheRead = toNonNegativeInt(usage.cache_read_input_tokens);
          input = toNonNegativeInt(usage.input_tokens);
        } else {
          const details =
            usage.input_tokens_details && typeof usage.input_tokens_details === "object"
              ? usage.input_tokens_details
              : null;
          const cached = toNonNegativeInt(details ? details.cached_tokens : 0);
          cacheRead = cached;
          input = Math.max(0, toNonNegativeInt(usage.input_tokens) - cached);
        }
        output = toNonNegativeInt(usage.output_tokens);
      }
      if (input === 0 && output === 0 && cacheRead === 0 && cacheCreation === 0) {
        seenIds.add(id);
        continue;
      }

      const ms = entry.time ?? evt.time;
      if (ms == null || !Number.isFinite(Number(ms))) continue;
      const tsIso = new Date(Number(ms)).toISOString();
      const bucketStart = toUtcHalfHourStart(tsIso);
      if (!bucketStart) continue;

      const delta = {
        input_tokens: input,
        cached_input_tokens: cacheRead,
        cache_creation_input_tokens: cacheCreation,
        output_tokens: output,
        reasoning_output_tokens: 0,
        total_tokens: input + output + cacheRead + cacheCreation,
        conversation_count: 1,
      };

      const bucket = getHourlyBucket(hourlyState, "kimi", fileModel, bucketStart);
      addTotals(bucket.totals, delta);
      touchedBuckets.add(bucketKey("kimi", fileModel, bucketStart));
      seenIds.add(id);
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
    }

    let postStat = stat;
    try { postStat = fssync.statSync(filePath); } catch {}
    fileOffsets[filePath] = { size: postStat.size, mtimeMs: postStat.mtimeMs, ino: postStat.ino, model: fileModel };
  }

  const seenArr = Array.from(seenIds);
  const cappedSeen = seenArr.length > 10_000 ? seenArr.slice(seenArr.length - 10_000) : seenArr;

  const bucketsQueued = await enqueueTouchedBuckets({ queuePath, hourlyState, touchedBuckets });
  const updatedAt = new Date().toISOString();
  hourlyState.updatedAt = updatedAt;
  cursors.hourly = hourlyState;
  cursors.kimiCode = { ...state, seenIds: cappedSeen, fileOffsets, updatedAt };

  return { recordsProcessed, eventsAggregated, bucketsQueued };
}

// ─────────────────────────────────────────────────────────────────────────────
// CodeBuddy CLI — passive JSONL reader (~/.codebuddy/projects/<cwd>/<sid>.jsonl)
//
// Tencent's CodeBuddy CLI is structurally cloned from Claude Code:
//   ~/.codebuddy/projects/<encoded-cwd>/<sessionId>.jsonl  — conversation log
//   ~/.codebuddy/sessions/<pid>.json                       — session metadata
//   ~/.codebuddy/settings.json                             — `{"model": "..."}`
//
// CodeBuddy ships NO hook system — we incrementally tail the JSONL files on
// each sync (passive scan only, same shape as Kimi's wire.jsonl reader).
//
// Per-line record types: message, reasoning, topic, file-history-snapshot.
// Only `type=="message" and role=="assistant"` carry token usage. The shape:
//
//   providerData.rawUsage = {
//     prompt_tokens: 22223,           // OpenAI-style — INCLUDES cached
//     completion_tokens: 250,
//     prompt_tokens_details: { cached_tokens: 512, reasoning_tokens?: number },
//     cache_read_input_tokens: 0,     // Anthropic-style mirror (often 0)
//     cache_creation_input_tokens: 0,
//   }
//
// Token math (matches the repo's queue convention; do NOT pass prompt_tokens
// through unchanged — that double-counts cached input):
//   input_tokens               = prompt_tokens - prompt_tokens_details.cached_tokens
//   cached_input_tokens        = prompt_tokens_details.cached_tokens
//   cache_creation_input_tokens = cache_creation_input_tokens (often 0)
//   output_tokens              = completion_tokens
//   reasoning_output_tokens    = prompt_tokens_details.reasoning_tokens || 0
//   total_tokens               = sum of the above
// ─────────────────────────────────────────────────────────────────────────────

function resolveCodebuddyHome(env = process.env) {
  const home = env.HOME || require("node:os").homedir();
  if (env.CODEBUDDY_HOME) return env.CODEBUDDY_HOME;
  if (process.platform === "win32") {
    return pickWin32ProviderPath({
      env,
      nativeValue: path.join(home, ".codebuddy"),
      wslProviderDir: ".codebuddy",
    });
  }
  return path.join(home, ".codebuddy");
}

function resolveCodebuddyDefaultModel(env = process.env) {
  const fallback = "codebuddy-unknown";
  try {
    const codebuddyHome = resolveCodebuddyHome(env);
    if (!codebuddyHome) return fallback;
    const settingsPath = path.join(codebuddyHome, "settings.json");
    const raw = fssync.readFileSync(settingsPath, "utf8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && typeof parsed.model === "string" && parsed.model.trim()) {
      return parsed.model.trim();
    }
  } catch (_e) {
    // settings missing or malformed — fall through
  }
  return fallback;
}

// Modern CodeBuddy writes token usage into providerData.rawUsage on JSONL
// records. Older IDE installs may have no usable JSONL usage and rely on the
// extension log fallback below. Keep the sniff bounded: it is used by the
// guarded historical migration to decide whether a JSONL rebuild is safe.
function codebuddyJsonlHasUsage(filePath) {
  let fd;
  try {
    fd = fssync.openSync(filePath, "r");
    const buffer = Buffer.alloc(64 * 1024);
    const bytesRead = fssync.readSync(fd, buffer, 0, buffer.length, 0);
    const lines = buffer.toString("utf8", 0, bytesRead).split("\n");
    const limit = Math.min(lines.length, 100);
    for (let i = 0; i < limit; i += 1) {
      const line = lines[i];
      if (!line || (!line.includes("rawUsage") && !line.includes("\"usage\""))) continue;
      let entry;
      try { entry = JSON.parse(line); } catch { continue; }
      if (!entry || typeof entry !== "object") continue;
      const provider = entry.providerData;
      if (provider && typeof provider === "object" && provider.rawUsage && typeof provider.rawUsage === "object") {
        return true;
      }
      if (entry.usage && typeof entry.usage === "object") return true;
    }
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try { fssync.closeSync(fd); } catch {}
    }
  }
  return false;
}

// Legacy IDE extension logs and modern JSONL records do not share an id. Keep
// a bounded, source-neutral fingerprint ledger so a log line can be matched to
// the JSONL round-trip it mirrors without collapsing legitimate same-second
// requests. The ledger is persisted in the CodeBuddy cursor because the two
// sources can arrive on different syncs.
function codebuddyUsageFingerprint({ model, timestampMs, inputTokens, cacheRead, cacheCreation, outputTokens, reasoningTokens }) {
  if (!Number.isFinite(Number(timestampMs)) || Number(timestampMs) <= 0) return null;
  const second = Math.floor(Number(timestampMs) / 1000);
  return [
    second,
    normalizeModelInput(model) || "unknown",
    toNonNegativeInt(inputTokens),
    toNonNegativeInt(cacheRead),
    toNonNegativeInt(cacheCreation),
    toNonNegativeInt(outputTokens),
    toNonNegativeInt(reasoningTokens),
  ].join(":");
}

function restoreCodebuddyUsageFingerprints(raw) {
  const state = new Map();
  if (!raw || typeof raw !== "object") return state;
  for (const [key, value] of Object.entries(raw)) {
    const jsonl = toNonNegativeInt(value?.jsonl);
    const log = toNonNegativeInt(value?.log);
    if (jsonl > 0 || log > 0) state.set(key, { jsonl, log });
  }
  return state;
}

function addCodebuddyJsonlFingerprint(state, fingerprint) {
  if (!fingerprint) return false;
  const current = state.get(fingerprint) || { jsonl: 0, log: 0 };
  const mirrored = current.log > current.jsonl;
  current.jsonl += 1;
  state.set(fingerprint, current);
  return mirrored;
}

function consumeCodebuddyLogFingerprint(state, fingerprint) {
  if (!fingerprint) return false;
  const current = state.get(fingerprint) || { jsonl: 0, log: 0 };
  const mirrored = current.jsonl > current.log;
  current.log += 1;
  state.set(fingerprint, current);
  return mirrored;
}

function capCodebuddyUsageFingerprints(state, maxEntries = 10_000) {
  const entries = Array.from(state.entries());
  if (entries.length <= maxEntries) return Object.fromEntries(entries);
  return Object.fromEntries(entries.slice(entries.length - maxEntries));
}

function resolveCodebuddyProjectFiles(env = process.env) {
  const codebuddyHome = resolveCodebuddyHome(env);
  const jsonlFiles = [];
  const logFiles = [];

  // 1. Recursive JSONL scan in codebuddyHome/projects
  if (codebuddyHome) {
    const projectsDir = path.join(codebuddyHome, "projects");
    if (fssync.existsSync(projectsDir)) {
      const walkJsonl = (dir) => {
        let entries;
        try { entries = fssync.readdirSync(dir, { withFileTypes: true }); } catch { return; }
        for (const entry of entries) {
          const full = path.join(dir, entry.name);
          let isDir = entry.isDirectory();
          let isFile = entry.isFile();
          if (!isDir && !isFile) {
            try {
              const st = fssync.statSync(full);
              isDir = st.isDirectory();
              isFile = st.isFile();
            } catch { continue; }
          }
          if (isDir) walkJsonl(full);
          else if (isFile && entry.name.endsWith(".jsonl")) jsonlFiles.push(full);
        }
      };
      walkJsonl(projectsDir);
    }
  }

  // 2. Active IDE extension logs scan
  const logRoots = [];
  const home = env.HOME || require("node:os").homedir();

  if (process.platform === "darwin") {
    const appSupport = path.join(home, "Library", "Application Support");
    logRoots.push({ dir: path.join(appSupport, "CodeBuddy CN", "logs"), pattern: "codebuddy-extension-log" });
    logRoots.push({ dir: path.join(appSupport, "Code", "logs"), pattern: "codebuddy-extension-log" });
    logRoots.push({ dir: path.join(appSupport, "CodeBuddyExtension", "Logs", "CodeBuddyIDE"), pattern: "*.log" });
    logRoots.push({ dir: path.join(appSupport, "CodeBuddyExtension", "Logs", "VSCode"), pattern: "*.log" });
  } else if (process.platform === "win32") {
    const appData = env.APPDATA || path.join(home, "AppData", "Roaming");
    const localAppData = env.LOCALAPPDATA || path.join(home, "AppData", "Local");
    logRoots.push({ dir: path.join(appData, "CodeBuddy CN", "logs"), pattern: "codebuddy-extension-log" });
    logRoots.push({ dir: path.join(appData, "Code", "logs"), pattern: "codebuddy-extension-log" });
    logRoots.push({ dir: path.join(localAppData, "CodeBuddyExtension", "Logs", "CodeBuddyIDE"), pattern: "*.log" });
    logRoots.push({ dir: path.join(localAppData, "CodeBuddyExtension", "Logs", "VSCode"), pattern: "*.log" });
  } else {
    const xdgConfig = env.XDG_CONFIG_HOME || path.join(home, ".config");
    const xdgData = env.XDG_DATA_HOME || path.join(home, ".local", "share");
    logRoots.push({ dir: path.join(xdgConfig, "CodeBuddy CN", "logs"), pattern: "codebuddy-extension-log" });
    logRoots.push({ dir: path.join(xdgConfig, "Code", "logs"), pattern: "codebuddy-extension-log" });
    logRoots.push({ dir: path.join(xdgData, "CodeBuddyExtension", "Logs", "CodeBuddyIDE"), pattern: "*.log" });
    logRoots.push({ dir: path.join(xdgData, "CodeBuddyExtension", "Logs", "VSCode"), pattern: "*.log" });
  }

  for (const root of logRoots) {
    if (!fssync.existsSync(root.dir)) continue;
    const walkLogs = (dir) => {
      let entries;
      try { entries = fssync.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        let isDir = entry.isDirectory();
        let isFile = entry.isFile();
        if (!isDir && !isFile) {
          try {
            const st = fssync.statSync(full);
            isDir = st.isDirectory();
            isFile = st.isFile();
          } catch { continue; }
        }
        if (isDir) {
          walkLogs(full);
        } else if (isFile && entry.name.endsWith(".log")) {
          if (root.pattern === "*.log") {
            logFiles.push(full);
          } else if (root.pattern === "codebuddy-extension-log") {
            if (full.toLowerCase().includes("tencent-cloud.coding-copilot")) {
              logFiles.push(full);
            }
          }
        }
      }
    };
    walkLogs(root.dir);
  }

  const fallbackMode = String(env.TOKENTRACKER_CODEBUDDY_LOG_FALLBACK || "").trim();
  // Auto mode keeps both sources available. The parser performs bounded,
  // count-aware cross-source fingerprint matching, so mixed histories retain
  // legacy-only log sessions while mirrored rounds are counted once. Env=0 is
  // still a supported escape hatch for users who want to suppress extension
  // logs entirely; env=1 remains an explicit force-on value.
  const includeLogs = fallbackMode !== "0";
  const files = [...jsonlFiles, ...(includeLogs ? logFiles : [])];
  files.sort((a, b) => a.localeCompare(b));
  return files;
}

function getBracketValueAfter(line, marker) {
  const parts = line.split(marker);
  if (parts.length < 2) return null;
  const after = parts[1];
  const start = after.indexOf("[");
  if (start === -1) return null;
  const afterOpen = after.slice(start + 1);
  const end = afterOpen.indexOf("]");
  if (end === -1) return null;
  return afterOpen.slice(0, end).trim();
}

function parseLogTimestampMs(line, fallbackTs) {
  let raw = "";
  if (line.startsWith("[")) {
    const endIdx = line.indexOf("]");
    if (endIdx !== -1) {
      raw = line.slice(1, endIdx).trim();
    }
  } else {
    const idx = line.indexOf(" [");
    if (idx !== -1) {
      raw = line.slice(0, idx).trim();
    } else {
      raw = line.slice(0, 23).trim();
    }
  }
  let ts = Date.parse(raw);
  if (isNaN(ts)) {
    const normalized = raw.replace(/\//g, '-');
    ts = Date.parse(normalized);
  }
  return isNaN(ts) ? fallbackTs : ts;
}

async function parseCodebuddyIncremental({
  projectFiles,
  cursors,
  queuePath,
  onProgress,
  env,
  defaultModel,
} = {}) {
  await ensureDir(path.dirname(queuePath));
  const codebuddyState =
    cursors.codebuddy && typeof cursors.codebuddy === "object" ? cursors.codebuddy : {};
  const seenIds = new Set(
    Array.isArray(codebuddyState.seenIds) ? codebuddyState.seenIds : [],
  );
  const fileOffsets =
    codebuddyState.fileOffsets && typeof codebuddyState.fileOffsets === "object"
      ? { ...codebuddyState.fileOffsets }
      : {};
  const logModelsByAgent =
    codebuddyState.logModelsByAgent && typeof codebuddyState.logModelsByAgent === "object"
      ? { ...codebuddyState.logModelsByAgent }
      : {};
  const usageFingerprints = restoreCodebuddyUsageFingerprints(codebuddyState.usageFingerprints);

  const discoveredFiles = Array.isArray(projectFiles)
    ? projectFiles
    : resolveCodebuddyProjectFiles(env || process.env);
  // JSONL must be parsed before extension logs so the fingerprint ledger can
  // match mirrored rounds in the same sync. Keep the legacy bare-string API
  // accepted for callers and tests.
  const files = [...discoveredFiles].sort((a, b) => {
    const aPath = typeof a === "string" ? a : a?.path || "";
    const bPath = typeof b === "string" ? b : b?.path || "";
    const aLog = aPath.endsWith(".log") ? 1 : 0;
    const bLog = bPath.endsWith(".log") ? 1 : 0;
    return aLog - bLog || aPath.localeCompare(bPath);
  });
  const fallbackModel = defaultModel || resolveCodebuddyDefaultModel(env || process.env);

  if (files.length === 0) {
    cursors.codebuddy = {
      ...codebuddyState,
      seenIds: Array.from(seenIds),
      fileOffsets,
      usageFingerprints: capCodebuddyUsageFingerprints(usageFingerprints),
      updatedAt: new Date().toISOString(),
    };
    return { recordsProcessed: 0, eventsAggregated: 0, bucketsQueued: 0 };
  }

  const hourlyState = normalizeHourlyState(cursors?.hourly);
  const touchedBuckets = new Set();
  const cb = typeof onProgress === "function" ? onProgress : null;
  let recordsProcessed = 0;
  let eventsAggregated = 0;

  for (let fileIdx = 0; fileIdx < files.length; fileIdx++) {
    const filePath = files[fileIdx];
    let stat;
    try { stat = fssync.statSync(filePath); } catch { continue; }

    const prevEntry = fileOffsets[filePath] || {};
    const prevSize = Number(prevEntry.size) || 0;
    const prevIno = prevEntry.ino;
    const inodeChanged = typeof prevIno === "number" && prevIno !== stat.ino;
    const startOffset = stat.size < prevSize || inodeChanged ? 0 : prevSize;
    if (stat.size <= startOffset) continue;

    let stream;
    try {
      stream = fssync.createReadStream(filePath, {
        encoding: "utf8",
        start: startOffset,
      });
    } catch { continue; }
    // Attach before readline so no chunk escapes the tail tracking; this
    // reader must keep readline because .log lines are not JSON, so
    // scanOmpLikeTranscript would never deliver them to the callback.
    const tailTracker = trackJsonlTerminatedTail(stream, startOffset);
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });

    const isLogFile = filePath.endsWith(".log");
    const modelsByAgent = new Map();
    const agentModelKey = (agentId) => `${filePath}::${agentId}`;

    for await (const line of rl) {
      if (!line || !line.trim()) continue;

      if (isLogFile) {
        if (line.includes("[CraftInvokableAgent]") && line.includes("Model prepared:")) {
          const agentId = getBracketValueAfter(line, "[CraftInvokableAgent]");
          const marker = "Model prepared:";
          const idx = line.indexOf(marker);
          if (agentId && idx !== -1) {
            const afterMarker = line.slice(idx + marker.length).trim();
            let modelId = afterMarker;
            const openParen = afterMarker.lastIndexOf("(");
            if (openParen !== -1) {
              const tail = afterMarker.slice(openParen + 1);
              const closeParen = tail.indexOf(")");
              if (closeParen !== -1) {
                const inner = tail.slice(0, closeParen).trim();
                if (inner) modelId = inner;
              }
            }
            modelsByAgent.set(agentId, modelId);
            logModelsByAgent[agentModelKey(agentId)] = modelId;
          }
          continue;
        }

        if (!line.includes("[AgentReporter]") || !line.includes("Agent execution successful with usage:")) {
          continue;
        }

        const agentId = getBracketValueAfter(line, "[AgentReporter]");
        if (!agentId) continue;

        const marker = "Agent execution successful with usage:";
        const usageParts = line.split(marker);
        if (usageParts.length < 2) continue;

        const usageJsonRaw = usageParts[1].trim();
        const endBrace = usageJsonRaw.lastIndexOf("}");
        if (endBrace === -1) continue;

        let usage;
        try {
          usage = JSON.parse(usageJsonRaw.slice(0, endBrace + 1));
        } catch { continue; }

        if (!usage || typeof usage !== "object") continue;

        const inputRaw = firstPresentNonNegativeInt([
          usage.cachedMissTokens,
          usage.cacheMissTokens,
          usage.input_tokens,
          usage.inputTokens,
          usage.prompt_tokens,
        ]);
        const outputRaw = firstPresentNonNegativeInt([
          usage.output_tokens,
          usage.outputTokens,
          usage.completion_tokens,
        ]);
        const cacheReadRaw = firstPositiveOrPresentNonNegativeInt([
          usage.cache_read_input_tokens,
          usage.cacheReadInputTokens,
          usage.cacheTokens,
          usage.prompt_cache_hit_tokens,
          usage.cached_tokens,
        ]);
        const cacheCreationRaw = firstPositiveOrPresentNonNegativeInt([
          usage.cache_creation_input_tokens,
          usage.cacheCreationInputTokens,
          usage.cachedWriteTokens,
          usage.prompt_cache_write_tokens,
        ]);
        const reasoningRaw = firstPresentNonNegativeInt([
          usage.completion_thinking_tokens,
          usage.completionThinkingTokens,
          usage.reasoningTokens,
        ]);

        const tsMs = parseLogTimestampMs(line, stat.mtimeMs);
        const dedupSecond = Math.floor(tsMs / 1000);
        const messageId = `codebuddy:extension-log:${agentId}:${dedupSecond}:${inputRaw}:${outputRaw}:${cacheReadRaw}:${cacheCreationRaw}:${reasoningRaw}`;

        if (seenIds.has(messageId)) continue;
        recordsProcessed++;

        let inputTokens = toNonNegativeInt(inputRaw);
        const completionTokens = toNonNegativeInt(outputRaw);
        const cacheRead = toNonNegativeInt(cacheReadRaw);
        const cacheCreation = toNonNegativeInt(cacheCreationRaw);
        const reasoningTokens = toNonNegativeInt(reasoningRaw);

        const isFromTotalField =
          usage.cachedMissTokens === undefined &&
          usage.cacheMissTokens === undefined &&
          usage.prompt_cache_miss_tokens === undefined;
        if (isFromTotalField && cacheRead > 0) {
          inputTokens = Math.max(0, inputTokens - cacheRead);
        }

        if (inputTokens === 0 && completionTokens === 0 && cacheRead === 0 && cacheCreation === 0) {
          seenIds.add(messageId);
          continue;
        }

        const tsIso = new Date(tsMs).toISOString();
        const bucketStart = toUtcHalfHourStart(tsIso);
        if (!bucketStart) continue;

        const rawModel =
          modelsByAgent.get(agentId) ||
          logModelsByAgent[agentModelKey(agentId)] ||
          fallbackModel;
        const model = normalizeModelInput(rawModel);

        const fingerprint = codebuddyUsageFingerprint({
          model,
          timestampMs: tsMs,
          inputTokens,
          cacheRead,
          cacheCreation,
          outputTokens: completionTokens,
          reasoningTokens,
        });
        if (consumeCodebuddyLogFingerprint(usageFingerprints, fingerprint)) {
          seenIds.add(messageId);
          continue;
        }

        const delta = {
          input_tokens: inputTokens,
          cached_input_tokens: cacheRead,
          cache_creation_input_tokens: cacheCreation,
          output_tokens: completionTokens,
          reasoning_output_tokens: reasoningTokens,
          total_tokens: inputTokens + completionTokens + cacheRead + cacheCreation + reasoningTokens,
          conversation_count: 1,
        };

        const bucket = getHourlyBucket(hourlyState, "codebuddy", model, bucketStart);
        addTotals(bucket.totals, delta);
        touchedBuckets.add(bucketKey("codebuddy", model, bucketStart));
        seenIds.add(messageId);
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
      } else {
        let entry;
        try { entry = JSON.parse(line); } catch { continue; }
        if (!entry || typeof entry !== "object") continue;

        // Usage is carried on ANY record with providerData.rawUsage — assistant
        // messages AND function_call records. Each LLM round-trip (whether it
        // ends in a text reply or a tool call) carries its own usage; on real
        // installs function_call records are ~93% of round-trips and ~14x the
        // assistant-message token volume, so filtering by record type drops
        // the majority of usage. Aggregate them all; dedup per round-trip.
        // (Same convention as the WorkBuddy reader — same transcript format.)
        const provider = entry.providerData;
        const rawUsage = provider && typeof provider === "object" ? provider.rawUsage : null;
        if (!rawUsage || typeof rawUsage !== "object") continue;

        const sessionId =
          typeof entry.sessionId === "string" && entry.sessionId
            ? entry.sessionId
            : path.basename(filePath, ".jsonl");
        const tsMs =
          Number.isFinite(Number(entry.timestamp)) && Number(entry.timestamp) > 0
            ? Number(entry.timestamp)
            : null;
        // One usage record per LLM round-trip; providerData.messageId is the
        // response-level id shared by the function_call/message pair of the
        // same round-trip, so it is the most stable dedup key. entry.id is the
        // per-record append id (unique per line, NOT per round-trip) and must
        // NOT be preferred — preferring it would count a round-trip once per
        // record type instead of once total.
        const messageId =
          typeof provider?.messageId === "string" && provider?.messageId
            ? provider.messageId
            : typeof entry.uuid === "string" && entry.uuid
              ? entry.uuid
              : typeof entry.id === "string" && entry.id
                ? entry.id
                : tsMs != null
                  ? `${sessionId}:${tsMs}`
                  : null;
        if (!messageId) continue;
        if (seenIds.has(messageId)) continue;

        recordsProcessed++;

        const promptTokens = toNonNegativeInt(rawUsage.prompt_tokens);
        const completionTokensRaw = toNonNegativeInt(rawUsage.completion_tokens);
        const details =
          rawUsage.prompt_tokens_details && typeof rawUsage.prompt_tokens_details === "object"
            ? rawUsage.prompt_tokens_details
            : {};
        const completionDetails =
          rawUsage.completion_tokens_details && typeof rawUsage.completion_tokens_details === "object"
            ? rawUsage.completion_tokens_details
            : {};
        // Cache-read mirrors three ways depending on upstream: Anthropic-style
        // cache_read_input_tokens, OpenAI-style prompt_tokens_details.cached_tokens,
        // DeepSeek-style prompt_cache_hit_tokens. Take the max (they mirror the
        // same quantity; on real data exactly one is non-zero).
        const cachedTokens = Math.max(
          toNonNegativeInt(details.cached_tokens),
          toNonNegativeInt(rawUsage.prompt_cache_hit_tokens),
        );
        const cacheReadAlt = toNonNegativeInt(rawUsage.cache_read_input_tokens);
        const cacheCreation = Math.max(
          toNonNegativeInt(rawUsage.cache_creation_input_tokens),
          toNonNegativeInt(rawUsage.prompt_cache_write_tokens),
        );
        // reasoning_tokens lives in completion_tokens_details (verified on real
        // CodeBuddy data: prompt_tokens_details.reasoning_tokens is always 0).
        // completion_tokens INCLUDES reasoning, so subtract to avoid double-count.
        const reasoningTokens = Math.min(completionTokensRaw, toNonNegativeInt(completionDetails.reasoning_tokens));
        const completionTokens = Math.max(0, completionTokensRaw - reasoningTokens);

        const cacheRead = Math.max(cachedTokens, cacheReadAlt);
        const inputTokens = Math.max(0, promptTokens - cacheRead - cacheCreation);

        if (
          inputTokens === 0 &&
          completionTokens === 0 &&
          cacheRead === 0 &&
          cacheCreation === 0 &&
          reasoningTokens === 0
        ) {
          seenIds.add(messageId);
          continue;
        }

        if (tsMs == null) {
          seenIds.add(messageId);
          continue;
        }
        const tsIso = new Date(tsMs).toISOString();
        const bucketStart = toUtcHalfHourStart(tsIso);
        if (!bucketStart) continue;

        const model =
          normalizeModelInput(provider?.model) ||
          normalizeModelInput(entry.model) ||
          fallbackModel;

        const fingerprint = codebuddyUsageFingerprint({
          model,
          timestampMs: tsMs,
          inputTokens,
          cacheRead,
          cacheCreation,
          outputTokens: completionTokens,
          reasoningTokens,
        });
        if (addCodebuddyJsonlFingerprint(usageFingerprints, fingerprint)) {
          seenIds.add(messageId);
          continue;
        }

        const delta = {
          input_tokens: inputTokens,
          cached_input_tokens: cacheRead,
          cache_creation_input_tokens: cacheCreation,
          output_tokens: completionTokens,
          reasoning_output_tokens: reasoningTokens,
          total_tokens:
            inputTokens + completionTokens + cacheRead + cacheCreation + reasoningTokens,
          conversation_count: 1,
        };

        const bucket = getHourlyBucket(hourlyState, "codebuddy", model, bucketStart);
        addTotals(bucket.totals, delta);
        touchedBuckets.add(bucketKey("codebuddy", model, bucketStart));
        seenIds.add(messageId);
        // Preserve the pre-fingerprint cursor key as well. Older releases
        // keyed JSONL rows by entry.id; retaining it prevents the first
        // post-upgrade sync from replaying an already-counted row when
        // providerData.messageId is now preferred.
        if (typeof entry.id === "string" && entry.id && entry.id !== messageId) {
          seenIds.add(entry.id);
        }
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
      }
    }

    tailTracker.detach();

    let postStat = stat;
    try { postStat = fssync.statSync(filePath); } catch {}
    fileOffsets[filePath] = {
      // Never commit past the last newline-terminated line: a tail written
      // without its newline yet stays visible to the next sync.
      size: Math.min(tailTracker.consumedOffset(), postStat.size),
      mtimeMs: postStat.mtimeMs,
      ino: postStat.ino,
    };
  }

  // Cap dedup set to last 10k IDs to bound cursor state size — same convention
  // as Kimi/Copilot so cursors.json doesn't grow unbounded.
  const seenArr = Array.from(seenIds);
  const cappedSeen =
    seenArr.length > 10_000 ? seenArr.slice(seenArr.length - 10_000) : seenArr;
  const logModelEntries = Object.entries(logModelsByAgent);
  const cappedLogModelsByAgent =
    logModelEntries.length > 10_000
      ? Object.fromEntries(logModelEntries.slice(logModelEntries.length - 10_000))
      : logModelsByAgent;

  const bucketsQueued = await enqueueTouchedBuckets({
    queuePath,
    hourlyState,
    touchedBuckets,
  });
  const updatedAt = new Date().toISOString();
  hourlyState.updatedAt = updatedAt;
  cursors.hourly = hourlyState;
  cursors.codebuddy = {
    ...codebuddyState,
    seenIds: cappedSeen,
    fileOffsets,
    logModelsByAgent: cappedLogModelsByAgent,
    usageFingerprints: capCodebuddyUsageFingerprints(usageFingerprints),
    updatedAt,
  };

  return { recordsProcessed, eventsAggregated, bucketsQueued };
}

// ─────────────────────────────────────────────────────────────────────────────
// WorkBuddy — passive JSONL reader (~/.workbuddy/projects/<cwd>/**/*.jsonl)
//
// Tencent's WorkBuddy is a Claude-Code fork in the same "buddy" family as
// CodeBuddy, but it differs from CodeBuddy's reader in three load-bearing ways
// (each verified against real ~/.workbuddy logs, NOT assumed from CodeBuddy):
//
//   1. Usage lives on `function_call` records too — not only on
//      `type=="message" and role=="assistant"`. Each LLM round-trip (whether it
//      ends in a tool call or a text reply) carries its own providerData.rawUsage.
//      We therefore aggregate EVERY record that has providerData.rawUsage and
//      dedup per response id, instead of filtering by record type.
//
//   2. Sub-agent traffic is nested two levels deeper:
//        ~/.workbuddy/projects/<cwd>/<sessionId>.jsonl                  (main)
//        ~/.workbuddy/projects/<cwd>/<sessionId>/subagents/agent-*.jsonl (sub)
//      CodeBuddy's resolver only globs the top level, so we recurse to pick up
//      sub-agent usage (tool-results/*.txt are naturally skipped — not .jsonl).
//
//   3. rawUsage is OpenAI/DeepSeek-shaped and prompt_tokens is the FULL prompt
//      (cache reads + cache writes + genuinely-new input). The cache split is
//      mirrored two ways depending on which upstream the auto-router picked:
//        • Anthropic-style: cache_read_input_tokens / cache_creation_input_tokens
//        • DeepSeek/OpenAI-style: prompt_tokens_details.cached_tokens /
//          prompt_cache_hit_tokens  (cache_creation_input_tokens then 0)
//      Reasoning is reported inside completion_tokens (verified:
//      rawUsage.total_tokens === prompt_tokens + completion_tokens).
//
//   Token math lives in workbuddyUsageFromRawUsage() — one authority shared by
//   this collector and the per-conversation session scanner, so the two views of
//   one transcript cannot drift.
//
//   model is the auto-router placeholder ("auto") — WorkBuddy does not expose
//   the underlying model in the log, so we emit it verbatim.
//
//   4. Completed ~/.workbuddy/traces/**/trace_*.json summaries expose aggregate
//      modelInfo input/output/cache totals. They are a fallback only when the
//      session has no detailed JSONL usage. The current SQLite session_usage
//      table exposes bounded context-window state (`used`/`size`) plus credits,
//      not billable token columns, so SQLite-only rows are ignored rather than
//      mislabelled as input usage. A future schema with explicit token columns
//      is accepted by workbuddySqliteUsageSnapshot.
// ─────────────────────────────────────────────────────────────────────────────

// WorkBuddy writes the per-round-trip usage of every LLM call into an
// OpenAI/DeepSeek-shaped `providerData.rawUsage`. This is the single authority
// that turns it into the queue's token fields, so the hourly collector and the
// per-conversation session scanner can never disagree about the same transcript.
//
// `prompt_tokens` is the FULL prompt (cache reads + cache writes + genuinely
// new input), so BOTH cache terms are subtracted to keep input_tokens pure —
// the naive `prompt_tokens - cacheRead` double-counts cache writes, and
// WorkBuddy writes cache heavily. `completion_tokens` already INCLUDES
// reasoning (verified: total_tokens == prompt_tokens + completion_tokens).
// The cache split is mirrored differently depending on which upstream the
// auto-router picked — Anthropic-style `cache_read_input_tokens` /
// `cache_creation_input_tokens` vs DeepSeek/OpenAI-style `*_details` and
// `prompt_cache_write_tokens` — hence the max() on each side.
function workbuddyUsageFromRawUsage(rawUsage) {
  const usage = rawUsage && typeof rawUsage === "object" ? rawUsage : {};
  const promptTokens = toNonNegativeInt(usage.prompt_tokens);
  const completionTokens = toNonNegativeInt(usage.completion_tokens);
  const promptDetails =
    usage.prompt_tokens_details && typeof usage.prompt_tokens_details === "object"
      ? usage.prompt_tokens_details
      : {};
  const completionDetails =
    usage.completion_tokens_details && typeof usage.completion_tokens_details === "object"
      ? usage.completion_tokens_details
      : {};
  const cacheRead = Math.max(
    toNonNegativeInt(usage.cache_read_input_tokens),
    toNonNegativeInt(promptDetails.cached_tokens),
    toNonNegativeInt(usage.prompt_cache_hit_tokens),
  );
  // Cache writes are mirrored the same way: an Anthropic-shaped upstream names
  // them cache_creation_input_tokens, an OpenAI-shaped one only
  // prompt_cache_write_tokens. On this machine's logs 209 records carry both
  // (always equal) and 296 more carry ONLY the second, so reading just the first
  // field books those tokens as genuinely new input and prices them wrong.
  const cacheCreation = Math.max(
    toNonNegativeInt(usage.cache_creation_input_tokens),
    toNonNegativeInt(usage.prompt_cache_write_tokens),
  );
  const inputTokens = Math.max(0, promptTokens - cacheRead - cacheCreation);
  const reasoningTokens = Math.min(completionTokens, toNonNegativeInt(completionDetails.reasoning_tokens));
  const outputTokens = Math.max(0, completionTokens - reasoningTokens);
  const credit = Number(usage.credit);
  return {
    input_tokens: inputTokens,
    cached_input_tokens: cacheRead,
    cache_creation_input_tokens: cacheCreation,
    output_tokens: outputTokens,
    reasoning_output_tokens: reasoningTokens,
    total_tokens: inputTokens + outputTokens + cacheRead + cacheCreation + reasoningTokens,
    // WorkBuddy meters its subscription in credits and reports each round-trip's
    // cost in `credit`; it is a fractional per-call value, not an integer.
    credits: Number.isFinite(credit) && credit > 0 ? credit : 0,
    allZero: inputTokens === 0 && outputTokens === 0 && cacheRead === 0
      && cacheCreation === 0 && reasoningTokens === 0,
  };
}

// WorkBuddy ships two regional builds that keep their data in sibling homes:
//   ~/.workbuddy     — Tencent CN build (models: hy*/glm*/deepseek-*/auto)
//   ~/.workbuddy-ai  — international build (models: gpt-5.6-*, gpt-6-*)
// Both write byte-identical JSONL, so every reader below is shared and only
// the home directory (and the bucket source key) differs. `variant` is also
// the source key written into hourly buckets, so the two builds stay
// separable in the dashboard and never share dedup state.
const WORKBUDDY_VARIANTS = {
  workbuddy: { dir: ".workbuddy", envVar: "WORKBUDDY_HOME" },
  "workbuddy-ai": { dir: ".workbuddy-ai", envVar: "WORKBUDDY_AI_HOME" },
};

// WorkBuddy (workbuddy.cn) and WorkBuddy AI (workbuddy.ai) are two installed
// products with two data dirs, and neither writes into the other's session
// logs - verified on this machine: zero overlap in jsonl names, trace names and
// parsed session ids. Scanning only the domestic dir silently drops every
// international session. An explicit WORKBUDDY_HOME still means "this one".
function resolveWorkbuddyHomes(env = process.env) {
  const primary = resolveWorkbuddyHome(env, "workbuddy");
  if (!primary) return [];
  if (env.WORKBUDDY_HOME) return [primary];
  const homeRoot = env.HOME || require("node:os").homedir();
  const nativePrimary = path.join(homeRoot, WORKBUDDY_VARIANTS.workbuddy.dir);
  // Only pair up when the primary really is the native domestic dir. Under a
  // wsl-only pass the primary is a \\wsl.localhost path, and adding the native
  // sibling there would make the "both" merge read it twice.
  if (path.resolve(primary) !== path.resolve(nativePrimary)) return [primary];
  const sibling = path.join(homeRoot, WORKBUDDY_VARIANTS["workbuddy-ai"].dir);
  try {
    if (!fssync.statSync(sibling).isDirectory()) return [primary];
  } catch {
    return [primary];
  }
  return [primary, sibling];
}

function workbuddySourceForPath(filePath) {
  const normalized = String(filePath || "").split(path.sep).join("/").toLowerCase();
  for (const [variant, spec] of Object.entries(WORKBUDDY_VARIANTS)) {
    if (variant === "workbuddy") continue;
    if (normalized.includes("/" + spec.dir.toLowerCase() + "/")) return variant;
  }
  return "workbuddy";
}

function resolveWorkbuddyVariant(variant) {
  return Object.prototype.hasOwnProperty.call(WORKBUDDY_VARIANTS, variant)
    ? variant
    : "workbuddy";
}

function resolveWorkbuddyHome(env = process.env, variant = "workbuddy") {
  const spec = WORKBUDDY_VARIANTS[resolveWorkbuddyVariant(variant)];
  const home = env.HOME || env.USERPROFILE || require("node:os").homedir();
  const configured = expandHome(env[spec.envVar], home);
  if (configured) return configured;


  if (process.platform === "win32") {
    return pickWin32ProviderPath({
      env,
      nativeValue: path.join(home, spec.dir),
      wslProviderDir: spec.dir,
    });
  }
  return path.join(home, spec.dir);
}

function resolveWorkbuddyDefaultModel(env = process.env, variant = "workbuddy") {

  const fallback = "auto";
  try {
    const workbuddyHome = resolveWorkbuddyHome(env, variant);
    if (!workbuddyHome) return fallback;
    const settingsPath = path.join(workbuddyHome, "settings.json");
    const raw = fssync.readFileSync(settingsPath, "utf8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && typeof parsed.model === "string" && parsed.model.trim()) {
      return parsed.model.trim();
    }
  } catch (_e) {
    // settings missing or malformed — fall through
  }
  return fallback;
}

// Recursively collect every *.jsonl under ~/.workbuddy/projects so that
// per-session conversation logs AND their nested subagents/agent-*.jsonl files
// are both discovered. WorkBuddy also writes completed trace summaries under
// ~/.workbuddy/traces/<pid>/trace_*.json. Those summaries are useful only when
// the detailed JSONL for a session is absent, so they are returned as typed
// entries and parsed after JSONL (JSONL remains authoritative when both exist).
function collectWorkbuddyFilesForHome(workbuddyHome) {
  const files = [];
  const seenPaths = new Set();
  const push = (entry) => {
    const key = typeof entry === "string" ? entry : entry?.path;
    if (!key || seenPaths.has(key)) return;
    seenPaths.add(key);
    files.push(entry);
  };
  const projectsDir = path.join(workbuddyHome, "projects");
  const walkJsonl = (dir) => {
    let entries;
    try { entries = fssync.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      let isDir = entry.isDirectory();
      let isFile = entry.isFile();
      // Resolve symlinks defensively (Dirent flags are false for symlinks).
      if (!isDir && !isFile) {
        try {
          const st = fssync.statSync(full);
          isDir = st.isDirectory();
          isFile = st.isFile();
        } catch { continue; }
      }
      if (isDir) walkJsonl(full);
      else if (isFile && entry.name.endsWith(".jsonl")) push(full);
    }
  };
  if (fssync.existsSync(projectsDir)) walkJsonl(projectsDir);

  const tracesDir = path.join(workbuddyHome, "traces");
  const walkTraces = (dir) => {
    let entries;
    try { entries = fssync.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      let isDir = entry.isDirectory();
      let isFile = entry.isFile();
      if (!isDir && !isFile) {
        try {
          const st = fssync.statSync(full);
          isDir = st.isDirectory();
          isFile = st.isFile();
        } catch { continue; }
      }
      if (isDir) walkTraces(full);
      else if (isFile && /^trace_[^/]+\.json$/i.test(entry.name)) {
        push({ path: full, kind: "trace" });
      }
    }
  };
  if (fssync.existsSync(tracesDir)) walkTraces(tracesDir);
  files.sort(compareWorkbuddyEntries);
  return files;
}

// JSONL first is intentional: trace summaries are a lossy fallback and must not
// win over a detailed rawUsage record on the same session.
function compareWorkbuddyEntries(a, b) {
  const aPath = typeof a === "string" ? a : a?.path || "";
  const bPath = typeof b === "string" ? b : b?.path || "";
  const aKind = typeof a === "string" ? 0 : 1;
  const bKind = typeof b === "string" ? 0 : 1;
  return aKind - bKind || aPath.localeCompare(bPath);
}

// Recursively collect every *.jsonl under one build's projects dir so that
// per-session conversation logs AND their nested subagents/agent-*.jsonl files
// are both discovered. Completed trace summaries under <home>/traces come back
// as typed entries and sort after the JSONL. The variant argument selects the
// build, so a caller that wants both editions asks for both (see ...All).
function resolveWorkbuddyProjectFiles(env = process.env, variant = "workbuddy") {
  const workbuddyHome = resolveWorkbuddyHome(env, variant);
  if (!workbuddyHome) return [];
  return collectWorkbuddyFilesForHome(workbuddyHome);
}

// The session layer and the credit ledger scan both builds in one pass and have
// no variant argument, so they ask for every home that exists on this machine.
function resolveWorkbuddyProjectFilesAll(env = process.env) {
  const files = [];
  const seenPaths = new Set();
  for (const workbuddyHome of resolveWorkbuddyHomes(env)) {
    for (const entry of collectWorkbuddyFilesForHome(workbuddyHome)) {
      const key = typeof entry === "string" ? entry : entry?.path;
      if (!key || seenPaths.has(key)) continue;
      seenPaths.add(key);
      files.push(entry);
    }
  }
  files.sort(compareWorkbuddyEntries);
  return files;
}
// WorkBuddy's current session_usage table stores context-window state in
// `used`/`size` and model credit dollars in `credit_json`; neither is a token
// accounting breakdown. Only consume a SQLite row when a future schema (or a
// newer installation) exposes explicit cumulative token columns. This keeps
// the fallback forward-compatible without treating a context snapshot as
// billable usage.
function workbuddySqliteUsageSnapshot(row) {
  if (!row || typeof row !== "object") return null;
  const hasAny = (keys) => keys.some((key) => Object.prototype.hasOwnProperty.call(row, key));
  const inputKeys = ["input_tokens", "inputTokens", "prompt_tokens", "promptTokens"];
  const cacheReadKeys = [
    "cached_input_tokens",
    "cachedInputTokens",
    "cache_read_input_tokens",
    "cacheReadInputTokens",
    "cache_read_tokens",
    "cacheReadTokens",
  ];
  const cacheCreationKeys = [
    "cache_creation_input_tokens",
    "cacheCreationInputTokens",
    "prompt_cache_write_tokens",
    "promptCacheWriteTokens",
  ];
  const outputKeys = ["output_tokens", "outputTokens", "completion_tokens", "completionTokens"];
  const reasoningKeys = [
    "reasoning_output_tokens",
    "reasoningOutputTokens",
    "reasoning_tokens",
    "reasoningTokens",
  ];
  if (!hasAny([...inputKeys, ...cacheReadKeys, ...cacheCreationKeys, ...outputKeys, ...reasoningKeys])) {
    return null;
  }
  return {
    input: firstPresentNonNegativeInt(inputKeys.map((key) => row[key])),
    cacheRead: firstPresentNonNegativeInt(cacheReadKeys.map((key) => row[key])),
    cacheCreation: firstPresentNonNegativeInt(cacheCreationKeys.map((key) => row[key])),
    output: firstPresentNonNegativeInt(outputKeys.map((key) => row[key])),
    reasoning: firstPresentNonNegativeInt(reasoningKeys.map((key) => row[key])),
  };
}

// WorkBuddy writes OpenAI/DeepSeek-shaped rawUsage on every LLM round-trip.
// The totals pass and the project pass below need the same breakdown, so the
// arithmetic lives here once. Callers treat total_tokens === 0 as "no billable
// usage": every component is non-negative, so that is equivalent to testing
// each field for zero.
function workbuddyUsageDelta(rawUsage) {
  // Delegates to the shared cache-aware authority (workbuddyUsageFromRawUsage):
  // cache reads take the largest of three mirrors, cache writes fall back to
  // prompt_cache_write_tokens (OpenAI-shaped upstreams omit
  // cache_creation_input_tokens — booking those as fresh input misprices them),
  // and reasoning is split out of completion_tokens.
  const usage = workbuddyUsageFromRawUsage(rawUsage);
  return {
    input_tokens: usage.input_tokens,
    cached_input_tokens: usage.cached_input_tokens,
    cache_creation_input_tokens: usage.cache_creation_input_tokens,
    output_tokens: usage.output_tokens,
    reasoning_output_tokens: usage.reasoning_output_tokens,
    total_tokens: usage.total_tokens,
    conversation_count: 1,
  };
}

// WorkBuddy stamps `cwd` on its records rather than in a session header, and a
// session can open with a record that lacks it while later appends omit it
// altogether. Resolve it from a bounded prefix of the file so every record in
// the incremental window is attributed, not just the ones that happen to carry
// their own cwd. A file with no recoverable cwd stays outside project
// attribution — there is nothing to attribute it to.
async function resolveWorkbuddyFileCwd(filePath, maxScanBytes = 8 * 1024 * 1024) {
  let stream;
  try {
    const stat = fssync.statSync(filePath);
    if (stat.size <= 0) return null;
    stream = fssync.createReadStream(filePath, {
      start: 0,
      end: Math.min(stat.size, maxScanBytes) - 1,
    });
  } catch {
    return null;
  }
  let cwd = null;
  try {
    for await (const record of physicalJsonlRecords(stream, {
      invalidUtf8: "record",
      maxRecordBytes: OMP_LIKE_MAX_RECORD_BYTES,
    })) {
      if (!record.line || !record.line.trim()) continue;
      let entry;
      try { entry = JSON.parse(record.line); } catch { continue; }
      if (entry && typeof entry === "object" && typeof entry.cwd === "string" && entry.cwd) {
        cwd = entry.cwd;
        break;
      }
    }
  } catch {
    // No recoverable cwd — the file stays un-attributed.
  } finally {
    try { stream.destroy(); } catch {}
  }
  return cwd;
}

async function parseWorkbuddyIncremental({
  projectFiles,
  cursors,
  queuePath,
  projectQueuePath,
  onProgress,
  env,
  defaultModel,
  source = "workbuddy",
  publicRepoResolver,
} = {}) {
  await ensureDir(path.dirname(queuePath));
  // `source` doubles as the variant selector and the bucket source key, so the
  // CN install (~/.workbuddy) and the international install (~/.workbuddy-ai)
  // get independent cursor namespaces and never share dedup state.
  const variant = resolveWorkbuddyVariant(source);
  const workbuddyState =
    cursors[variant] && typeof cursors[variant] === "object" ? cursors[variant] : {};
  const seenIds = new Set(
    Array.isArray(workbuddyState.seenIds) ? workbuddyState.seenIds : [],
  );
  const fileOffsets =
    workbuddyState.fileOffsets && typeof workbuddyState.fileOffsets === "object"
      ? { ...workbuddyState.fileOffsets }
      : {};
  const sqliteSessions =
    workbuddyState.sqliteSessions && typeof workbuddyState.sqliteSessions === "object"
      ? { ...workbuddyState.sqliteSessions }
      : {};
  const detailedSessions =
    workbuddyState.detailedSessions && typeof workbuddyState.detailedSessions === "object"
      ? { ...workbuddyState.detailedSessions }
      : {};
  const seenTraceIds = new Set(
    Array.isArray(workbuddyState.seenTraceIds) ? workbuddyState.seenTraceIds : [],
  );
  const tracedSessionIds = new Set(
    Array.isArray(workbuddyState.tracedSessionIds) ? workbuddyState.tracedSessionIds : [],
  );
  const detailedSessionsWithUsage = new Set();

  // The shared normalizers copy the bucket maps but alias each bucket/totals
  // object, and the enqueue helpers stamp queuedKey before appendFile runs.
  // Give the buckets this parser can mutate private copies so a failed append
  // leaves the caller's published state untouched — the same staging contract
  // the Devin reader uses. Callers retry from unchanged offsets, so a polluted
  // published state would add the same usage twice.
  const ownsWorkbuddyBucket = (key) =>
    (normalizeSourceInput(key.split(BUCKET_SEPARATOR)[0]) || DEFAULT_SOURCE) === variant;
  const ownsWorkbuddyProjectBucket = (key) => {
    // Project keys are `projectKey|source|hour`; a projectKey may itself
    // contain the separator, so read the source segment from the right.
    const last = key.lastIndexOf(BUCKET_SEPARATOR);
    const prev = last > 0 ? key.lastIndexOf(BUCKET_SEPARATOR, last - 1) : -1;
    const source = prev >= 0 ? key.slice(prev + 1, last) : "";
    return (normalizeSourceInput(source) || DEFAULT_SOURCE) === variant;
  };

  // Project attribution runs as a second, independent pass over the same JSONL
  // files (see "Project pass" below). It keeps its own offsets and seen-set, so
  // an install that already has totals backfills project history on upgrade
  // without re-counting a single token in the totals queue.
  const projectEnabled = typeof projectQueuePath === "string" && projectQueuePath.length > 0;
  const projectState = projectEnabled ? normalizeProjectState(cursors?.projectHourly) : null;
  if (projectState) {
    projectState.buckets = stageProviderBuckets(projectState.buckets, ownsWorkbuddyProjectBucket);
  }
  const projectTouchedBuckets = projectEnabled ? new Set() : null;
  const projectMetaCache = projectEnabled ? new Map() : null;
  const publicRepoCache = projectEnabled ? new Map() : null;
  const projectSeenIds = new Set(
    Array.isArray(workbuddyState.projectSeenIds) ? workbuddyState.projectSeenIds : [],
  );
  const projectFileOffsets =
    workbuddyState.projectFileOffsets && typeof workbuddyState.projectFileOffsets === "object"
      ? { ...workbuddyState.projectFileOffsets }
      : {};
  let projectBucketsQueued = 0;
  let projectCursorUpdated = false;

  const allFiles = Array.isArray(projectFiles)
    ? projectFiles
    : resolveWorkbuddyProjectFiles(env || process.env, variant);
  const jsonlFiles = allFiles.filter((entry) => typeof entry === "string");
  const traceFiles = allFiles.filter(
    (entry) => entry && typeof entry === "object" && typeof entry.path === "string" && entry.kind === "trace",
  );
  const files = [...jsonlFiles, ...traceFiles];
  const fallbackModel = defaultModel || resolveWorkbuddyDefaultModel(env || process.env, variant);

  const workbuddyHome = resolveWorkbuddyHome(env || process.env, variant);
  const dbPath = workbuddyHome ? path.join(workbuddyHome, "workbuddy.db") : null;
  const dbExists = Boolean(dbPath && fssync.existsSync(dbPath));

  if (files.length === 0 && !dbExists) {
    cursors[variant] = {
      ...workbuddyState,
      seenIds: Array.from(seenIds),
      seenTraceIds: Array.from(seenTraceIds),
      tracedSessionIds: Array.from(tracedSessionIds),
      fileOffsets,
      sqliteSessions,
      detailedSessions,
      updatedAt: new Date().toISOString(),
    };
    return { recordsProcessed: 0, eventsAggregated: 0, bucketsQueued: 0, projectBucketsQueued: 0, projectCursorUpdated: false };
  }

  const hourlyState = normalizeHourlyState(cursors?.hourly);
  hourlyState.buckets = stageProviderBuckets(hourlyState.buckets, ownsWorkbuddyBucket);
  hourlyState.groupQueued =
    hourlyState.groupQueued && typeof hourlyState.groupQueued === "object"
      ? { ...hourlyState.groupQueued }
      : {};
  const touchedBuckets = new Set();
  const cb = typeof onProgress === "function" ? onProgress : null;
  let recordsProcessed = 0;
  let eventsAggregated = 0;

  for (let fileIdx = 0; fileIdx < jsonlFiles.length; fileIdx++) {
    const filePath = jsonlFiles[fileIdx];
    let stat;
    try { stat = fssync.statSync(filePath); } catch { continue; }

    const prevEntry = fileOffsets[filePath] || {};
    const prevSize = Number(prevEntry.size) || 0;
    const prevIno = prevEntry.ino;
    // Re-read from start if file shrunk (truncate/rewrite) or inode changed
    // (file deleted + recreated). Otherwise pick up after the last read offset.
    const inodeChanged = typeof prevIno === "number" && prevIno !== stat.ino;
    const startOffset = stat.size < prevSize || inodeChanged ? 0 : prevSize;
    if (stat.size <= startOffset) continue;

    // Byte-exact scan with tail protection, shared with the project pass
    // below: a record appended while this pass runs, or a half-written tail
    // line, stays visible to the next sync instead of being skipped forever
    // once the cursor advances past it. Both queues therefore commit
    // identical record sets and never diverge on a torn tail.
    const committedEndOffset = await scanOmpLikeTranscript(
      filePath,
      startOffset,
      OMP_LIKE_MAX_RECORD_BYTES,
      (entry) => {
        if (!entry || typeof entry !== "object") return;

        // Usage is carried on ANY record with providerData.rawUsage — assistant
        // messages AND function_call records. Aggregate them all; dedup per id.
        const provider = entry.providerData;
        const rawUsage = provider && typeof provider === "object" ? provider.rawUsage : null;
        if (!rawUsage || typeof rawUsage !== "object") return;

        const sessionId =
          typeof entry.sessionId === "string" && entry.sessionId
            ? entry.sessionId
            : path.basename(filePath, ".jsonl");
        const sqliteSession = sqliteSessions[sessionId];
        if (sqliteSession?.detailed || tracedSessionIds.has(sessionId)) {
          return;
        }
        const tsMs =
          Number.isFinite(Number(entry.timestamp)) && Number(entry.timestamp) > 0
            ? Number(entry.timestamp)
            : null;
        // One usage record per LLM round-trip; providerData.messageId is the
        // response-level id shared by function_call/message records and must win
        // over the per-record append id. Fall back to entry.uuid/id only when the
        // response-level id is absent.
        const messageId =
          typeof provider?.messageId === "string" && provider.messageId
              ? provider.messageId
              : typeof entry.uuid === "string" && entry.uuid
                ? entry.uuid
                : typeof entry.id === "string" && entry.id
                  ? entry.id
                  : tsMs != null
                    ? `${sessionId}:${tsMs}`
                    : null;
        if (!messageId) return;
        if (seenIds.has(messageId)) return;

        recordsProcessed++;

        const delta = workbuddyUsageDelta(rawUsage);
        if (delta.total_tokens === 0) {
          seenIds.add(messageId);
          return;
        }

        if (tsMs == null) {
          seenIds.add(messageId);
          return;
        }
        const tsIso = new Date(tsMs).toISOString();
        const bucketStart = toUtcHalfHourStart(tsIso);
        if (!bucketStart) return;

        const model =
          normalizeModelInput(provider.model) ||
          normalizeModelInput(provider.requestModelId) ||
          normalizeModelInput(entry.model) ||
          fallbackModel;

        const bucket = getHourlyBucket(hourlyState, variant, model, bucketStart);
        addTotals(bucket.totals, delta);
        touchedBuckets.add(bucketKey(variant, model, bucketStart));

        seenIds.add(messageId);
        // Keep legacy entry-id keys alongside the response id so upgrading a
        // cursor cannot replay a row that an older build already counted.
        if (typeof entry.id === "string" && entry.id && entry.id !== messageId) {
          seenIds.add(entry.id);
        }
        detailedSessions[sessionId] = true;
        detailedSessionsWithUsage.add(sessionId);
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
      },
    );

    let postStat = stat;
    try { postStat = fssync.statSync(filePath); } catch {}
    fileOffsets[filePath] = {
      // Never commit past the last fully-scanned record: if the file was
      // truncated mid-read, postStat.size is the conservative bound.
      size: Math.min(committedEndOffset, postStat.size),
      mtimeMs: postStat.mtimeMs,
      ino: postStat.ino,
    };
  }

  // ── Project pass ───────────────────────────────────────────────────────
  // WorkBuddy stamps `cwd` on its records, so unlike the trace summaries below
  // there is nothing to infer: attribute each round-trip to the git repository
  // its cwd belongs to. This is a second loop over the same files with its own
  // cursor, so an install that already has totals backfills project history on
  // upgrade without touching (or double-counting) them.
  if (projectEnabled) {
    for (let fileIdx = 0; fileIdx < jsonlFiles.length; fileIdx++) {
      const filePath = jsonlFiles[fileIdx];
      let stat;
      try { stat = fssync.statSync(filePath); } catch { continue; }

      const prevEntry = projectFileOffsets[filePath] || {};
      const prevSize = Number(prevEntry.size) || 0;
      const prevIno = prevEntry.ino;
      const inodeChanged = typeof prevIno === "number" && prevIno !== stat.ino;
      const truncated = stat.size < prevSize;
      const startOffset = truncated || inodeChanged ? 0 : prevSize;
      if (stat.size <= startOffset) continue;

      // cwd is fixed for a session file's lifetime. Reuse the resolved value
      // while it is the same file, otherwise read it from the file head — not
      // from the incremental window, which may hold only appends that omit it.
      // Truncation (same inode, smaller size) must drop the cached cwd: the
      // replacement transcript may belong to a different checkout.
      let cwd =
        !inodeChanged && !truncated && typeof prevEntry.cwd === "string"
          ? prevEntry.cwd
          : null;

      // No recoverable cwd yet: do not advance past history. A later append
      // may stamp cwd, and early records must still be attributable then.
      // Check the unchanged-probe cache BEFORE the head scan so idle syncs do
      // not re-read up to 8 MiB of JSONL on every pass.
      if (
        !cwd &&
        Number(prevEntry.noCwdProbedSize) === stat.size &&
        prevEntry.ino === stat.ino &&
        Number(prevEntry.size) === startOffset
      ) {
        continue;
      }
      if (!cwd) cwd = await resolveWorkbuddyFileCwd(filePath);
      if (!cwd) {
        projectCursorUpdated = true;
        projectFileOffsets[filePath] = {
          size: startOffset,
          mtimeMs: stat.mtimeMs,
          ino: stat.ino,
          noCwdProbedSize: stat.size,
        };
        continue;
      }

      let projectRef = null;
      let projectKey = null;
      const projectContext = await resolveProjectContextForPath({
        startDir: wsl.mapWslCwdToUnc(cwd, filePath),
        projectMetaCache,
        publicRepoCache,
        publicRepoResolver,
        projectState,
      });
      projectRef = projectContext?.projectRef || null;
      projectKey = projectContext?.projectKey || null;

      // cwd resolved but the repo is not yet public_verified (or has no git
      // checkout): keep the offset unadvanced so a later sync can retry, but
      // do not JSON-parse the transcript on every pass — there is nothing to
      // attribute until both identifiers exist.
      if (!projectKey || !projectRef) {
        projectCursorUpdated = true;
        projectFileOffsets[filePath] = {
          size: startOffset,
          mtimeMs: stat.mtimeMs,
          ino: stat.ino,
          cwd,
        };
        continue;
      }

      const committedEndOffset = await scanOmpLikeTranscript(
        filePath,
        startOffset,
        OMP_LIKE_MAX_RECORD_BYTES,
        (entry) => {
          // Mirror the totals pass: a JSON null / non-object line must not
          // abort the whole WorkBuddy parse (and strand both cursors).
          if (!entry || typeof entry !== "object") return;

          const provider = entry.providerData;
          const rawUsage = provider && typeof provider === "object" ? provider.rawUsage : null;
          if (!rawUsage || typeof rawUsage !== "object") return;

          // Mirror the totals pass's suppression rules so the project queue
          // never reports a session the totals queue deliberately skipped.
          const sessionId =
            typeof entry.sessionId === "string" && entry.sessionId
              ? entry.sessionId
              : path.basename(filePath, ".jsonl");
          const sqliteSession = sqliteSessions[sessionId];
          if (sqliteSession?.detailed || tracedSessionIds.has(sessionId)) return;

          const tsMs =
            Number.isFinite(Number(entry.timestamp)) && Number(entry.timestamp) > 0
              ? Number(entry.timestamp)
              : null;
          if (tsMs == null) return;

          // Same response-level id preference as the totals pass, so both
          // queues dedup on identical keys.
          const messageId =
            typeof provider?.messageId === "string" && provider.messageId
              ? provider.messageId
              : typeof entry.uuid === "string" && entry.uuid
                ? entry.uuid
                : typeof entry.id === "string" && entry.id
                  ? entry.id
                  : `${sessionId}:${tsMs}`;
          if (projectSeenIds.has(messageId)) return;
          projectSeenIds.add(messageId);
          // The totals pass also registers the raw entry id so an older or
          // rewritten copy of the same record cannot be counted twice; the
          // project pass has to keep the same alias.
          if (typeof entry.id === "string" && entry.id && entry.id !== messageId) {
            projectSeenIds.add(entry.id);
          }

          const delta = workbuddyUsageDelta(rawUsage);
          if (delta.total_tokens === 0) return;

          const bucketStart = toUtcHalfHourStart(new Date(tsMs).toISOString());
          if (!bucketStart) return;

          const projectBucket = getProjectBucket(
            projectState,
            projectKey,
            source,
            bucketStart,
            projectRef,
          );
          addTotals(projectBucket.totals, delta);
          projectTouchedBuckets.add(projectBucketKey(projectKey, source, bucketStart));
        },
      );

      // Commit only past records that were read in full: a record appended
      // while this pass was running, or an unfinished tail line, has to stay
      // visible to the next sync. Only advance after successful attribution.
      projectCursorUpdated = true;
      projectFileOffsets[filePath] = {
        size: committedEndOffset,
        mtimeMs: stat.mtimeMs,
        ino: stat.ino,
        cwd,
      };
    }
  }

  // Trace summaries are a fallback for sessions whose JSONL has no detailed
  // providerData.rawUsage. A trace's modelInfo totals include the cache read
  // portion of input, so split input into uncached input + cached input. Do
  // not merge a trace with the same session's JSONL (or SQLite) data: the
  // JSONL path has per-round detail and the trace summary can be partial on
  // older WorkBuddy versions.
  for (let fileIdx = 0; fileIdx < traceFiles.length; fileIdx++) {
    const entry = traceFiles[fileIdx];
    const filePath = entry.path;
    let stat;
    let traceDoc;
    let traceFd;
    try {
      traceFd = fssync.openSync(filePath, "r");
      stat = fssync.fstatSync(traceFd);
      if (!stat.isFile()) continue;
      const prevEntry = fileOffsets[filePath] || {};
      const prevSize = Number(prevEntry.size) || 0;
      const prevIno = prevEntry.ino;
      const inodeChanged = typeof prevIno === "number" && prevIno !== stat.ino;
      const startOffset = stat.size < prevSize || inodeChanged ? 0 : prevSize;
      if (stat.size <= startOffset) continue;
      traceDoc = JSON.parse(fssync.readFileSync(traceFd, "utf8"));
    } catch {
      continue;
    } finally {
      if (traceFd !== undefined) fssync.closeSync(traceFd);
    }
    const trace = traceDoc && typeof traceDoc === "object" && traceDoc.trace && typeof traceDoc.trace === "object"
      ? traceDoc.trace
      : null;
    const traceId = typeof trace?.traceId === "string" && trace.traceId
      ? trace.traceId
      : path.basename(filePath, ".json");
    const metadata = trace?.metadata && typeof trace.metadata === "object" ? trace.metadata : {};
    const modelInfo = trace?.modelInfo && typeof trace.modelInfo === "object"
      ? trace.modelInfo
      : metadata.modelInfo && typeof metadata.modelInfo === "object"
        ? metadata.modelInfo
        : {};
    const sessionId =
      (typeof trace?.sessionId === "string" && trace.sessionId) ||
      (typeof metadata.sessionId === "string" && metadata.sessionId) ||
      traceId;
    const startedAtRaw = trace?.startedAt || metadata.startedAt;
    const tsMs = typeof startedAtRaw === "number" && Number.isFinite(startedAtRaw)
      ? (startedAtRaw > 10000000000 ? startedAtRaw : startedAtRaw * 1000)
      : Date.parse(String(startedAtRaw || ""));
    const totalInput = toNonNegativeInt(modelInfo.totalInputTokens);
    const totalOutput = toNonNegativeInt(modelInfo.totalOutputTokens);
    const totalCached = Math.min(totalInput, toNonNegativeInt(modelInfo.totalCachedTokens));
    if (seenTraceIds.has(traceId) || detailedSessions[sessionId] || detailedSessionsWithUsage.has(sessionId) || tracedSessionIds.has(sessionId)) {
      seenTraceIds.add(traceId);
      fileOffsets[filePath] = { size: stat.size, mtimeMs: stat.mtimeMs, ino: stat.ino };
      continue;
    }
    if (!Number.isFinite(tsMs) || tsMs <= 0 || (totalInput <= 0 && totalOutput <= 0)) {
      // Keep the file offset but do not permanently suppress a trace that may
      // still be finalized in place by WorkBuddy.
      fileOffsets[filePath] = { size: stat.size, mtimeMs: stat.mtimeMs, ino: stat.ino };
      continue;
    }

    const bucketStart = toUtcHalfHourStart(new Date(tsMs).toISOString());
    if (!bucketStart) continue;
    const model =
      normalizeModelInput(Array.isArray(modelInfo.models) ? modelInfo.models[0] : modelInfo.model) ||
      fallbackModel;
    const inputTokens = Math.max(0, totalInput - totalCached);
    const delta = {
      input_tokens: inputTokens,
      cached_input_tokens: totalCached,
      cache_creation_input_tokens: 0,
      output_tokens: totalOutput,
      reasoning_output_tokens: 0,
      total_tokens: inputTokens + totalCached + totalOutput,
      conversation_count: 1,
    };
    const bucket = getHourlyBucket(hourlyState, variant, model, bucketStart);
    addTotals(bucket.totals, delta);
    touchedBuckets.add(bucketKey(variant, model, bucketStart));

    seenTraceIds.add(traceId);
    tracedSessionIds.add(sessionId);
    recordsProcessed++;
    eventsAggregated++;
    fileOffsets[filePath] = { size: stat.size, mtimeMs: stat.mtimeMs, ino: stat.ino };
    if (cb) {
      cb({
        index: jsonlFiles.length + fileIdx + 1,
        total: files.length,
        recordsProcessed,
        eventsAggregated,
        bucketsQueued: touchedBuckets.size,
      });
    }
  }

  if (dbExists) {
    const query = `
      SELECT
        su.*,
        s.model AS session_model,
        s.cwd AS session_cwd
      FROM session_usage su
      LEFT JOIN sessions s ON s.id = su.session_id
      WHERE su.used IS NOT NULL
        AND su.used > 0
        AND su.updated_at IS NOT NULL
        AND su.updated_at > 0
    `.trim();
    let rows = [];
    const snap = snapshotSqliteDb(dbPath);
    try {
      rows = await readSqliteJsonRowsAsync(snap.path, query, {
        label: "WorkBuddy",
        timeout: 10_000,
        maxBuffer: 16 * 1024 * 1024,
      });
    } finally {
      snap.cleanup();
    }

    try {
      for (const row of rows) {
        if (!row || typeof row !== "object") continue;
        const sessionId = typeof row.session_id === "string" ? row.session_id.trim() : "";
        if (!sessionId) continue;
        if (
          detailedSessions[sessionId] ||
          detailedSessionsWithUsage.has(sessionId) ||
          tracedSessionIds.has(sessionId)
        ) continue;

        const updatedAtRaw = toNonNegativeInt(row.updated_at);
        const rawModel = typeof row.session_model === "string"
          ? row.session_model.trim()
          : typeof row.model === "string" ? row.model.trim() : "";

        if (updatedAtRaw <= 0) continue;

        const snapshot = workbuddySqliteUsageSnapshot(row);
        const usedNow = toNonNegativeInt(row.used);
        const prev = sqliteSessions[sessionId] || {};

        // Current WorkBuddy releases expose only context state (`used` versus
        // `size`) here. Do not turn that bounded snapshot into a fake usage
        // delta; detailed JSONL/trace sources remain the authoritative path.
        if (!snapshot) {
          sqliteSessions[sessionId] = {
            ...prev,
            used: usedNow,
            updatedAt: updatedAtRaw,
            model: rawModel || prev.model || fallbackModel,
            detailed: false,
          };
          continue;
        }

        const previousTokens = prev.tokens && typeof prev.tokens === "object"
          ? prev.tokens
          : { input: 0, cacheRead: 0, cacheCreation: 0, output: 0, reasoning: 0 };
        const isReset = ["input", "cacheRead", "cacheCreation", "output", "reasoning"]
          .some((key) => snapshot[key] < toNonNegativeInt(previousTokens[key]));
        const deltaTokens = {
          input: isReset ? snapshot.input : Math.max(0, snapshot.input - toNonNegativeInt(previousTokens.input)),
          cacheRead: isReset ? snapshot.cacheRead : Math.max(0, snapshot.cacheRead - toNonNegativeInt(previousTokens.cacheRead)),
          cacheCreation: isReset ? snapshot.cacheCreation : Math.max(0, snapshot.cacheCreation - toNonNegativeInt(previousTokens.cacheCreation)),
          output: isReset ? snapshot.output : Math.max(0, snapshot.output - toNonNegativeInt(previousTokens.output)),
          reasoning: isReset ? snapshot.reasoning : Math.max(0, snapshot.reasoning - toNonNegativeInt(previousTokens.reasoning)),
        };
        if (
          deltaTokens.input === 0 &&
          deltaTokens.cacheRead === 0 &&
          deltaTokens.cacheCreation === 0 &&
          deltaTokens.output === 0 &&
          deltaTokens.reasoning === 0
        ) {
          sqliteSessions[sessionId] = {
            ...prev,
            used: usedNow,
            updatedAt: updatedAtRaw,
            model: rawModel || prev.model || fallbackModel,
            tokens: snapshot,
            detailed: true,
          };
          continue;
        }

        recordsProcessed++;

        const inputTokens = deltaTokens.input;
        const completionTokens = deltaTokens.output;
        const cacheRead = deltaTokens.cacheRead;
        const cacheCreation = deltaTokens.cacheCreation;
        const reasoningTokens = deltaTokens.reasoning;

        const tsMs = updatedAtRaw > 10000000000 ? updatedAtRaw : updatedAtRaw * 1000;
        const tsIso = new Date(tsMs).toISOString();
        const bucketStart = toUtcHalfHourStart(tsIso);
        if (!bucketStart) continue;

        const model = normalizeModelInput(rawModel) || fallbackModel;

        const delta = {
          input_tokens: inputTokens,
          cached_input_tokens: cacheRead,
          cache_creation_input_tokens: cacheCreation,
          output_tokens: completionTokens,
          reasoning_output_tokens: reasoningTokens,
        total_tokens: inputTokens + completionTokens + cacheRead + cacheCreation + reasoningTokens,
          conversation_count: Object.keys(previousTokens).every((key) => toNonNegativeInt(previousTokens[key]) === 0) || isReset ? 1 : 0,
        };

        const bucket = getHourlyBucket(hourlyState, variant, model, bucketStart);
        addTotals(bucket.totals, delta);
        touchedBuckets.add(bucketKey(variant, model, bucketStart));

        sqliteSessions[sessionId] = {
          used: usedNow,
          updatedAt: updatedAtRaw,
          model,
          tokens: snapshot,
          detailed: true,
        };
        eventsAggregated++;
      }
    } catch (err) {
      // SQLite fallback is best effort; detailed JSONL remains authoritative.
    }
  }

  // Cap dedup set to last 10k IDs to bound cursor state size — same convention
  // as CodeBuddy/Kimi/Copilot so cursors.json doesn't grow unbounded.
  const seenArr = Array.from(seenIds);
  const cappedSeen =
    seenArr.length > 10_000 ? seenArr.slice(seenArr.length - 10_000) : seenArr;
  const sqliteSessionEntries = Object.entries(sqliteSessions);
  const cappedSqliteSessions =
    sqliteSessionEntries.length > 10_000
      ? Object.fromEntries(
          sqliteSessionEntries
            .sort((a, b) => toNonNegativeInt(b[1]?.used) - toNonNegativeInt(a[1]?.used))
            .slice(0, 10_000),
        )
      : sqliteSessions;
  const detailedSessionEntries = Object.entries(detailedSessions);
  const cappedDetailedSessions =
    detailedSessionEntries.length > 10_000
      ? Object.fromEntries(detailedSessionEntries.slice(detailedSessionEntries.length - 10_000))
      : detailedSessions;
  const traceArr = Array.from(seenTraceIds);
  const cappedSeenTraceIds =
    traceArr.length > 10_000 ? traceArr.slice(traceArr.length - 10_000) : traceArr;
  const tracedSessionArr = Array.from(tracedSessionIds);
  const cappedTracedSessionIds =
    tracedSessionArr.length > 10_000
      ? tracedSessionArr.slice(tracedSessionArr.length - 10_000)
      : tracedSessionArr;

  const projectSeenArr = Array.from(projectSeenIds);
  const cappedProjectSeenIds =
    projectSeenArr.length > 10_000
      ? projectSeenArr.slice(projectSeenArr.length - 10_000)
      : projectSeenArr;

  // Publish only after both appends succeed: a throw here leaves `cursors`
  // untouched, so a retry re-derives the same contribution from the same
  // offsets instead of adding it on top of a half-applied state.
  projectBucketsQueued = projectEnabled
    ? await enqueueTouchedProjectBuckets({
        projectQueuePath,
        projectState,
        projectTouchedBuckets,
      })
    : 0;

  const bucketsQueued = await enqueueTouchedBuckets({
    queuePath,
    hourlyState,
    touchedBuckets,
  });
  const updatedAt = new Date().toISOString();
  hourlyState.updatedAt = updatedAt;
  cursors.hourly = hourlyState;
  if (projectState) {
    projectState.updatedAt = updatedAt;
    cursors.projectHourly = projectState;
  }
  cursors[variant] = {
    ...workbuddyState,
    seenIds: cappedSeen,
    seenTraceIds: cappedSeenTraceIds,
    tracedSessionIds: cappedTracedSessionIds,
    fileOffsets,
    sqliteSessions: cappedSqliteSessions,
    detailedSessions: cappedDetailedSessions,
    ...(projectEnabled
      ? {
          projectSeenIds: cappedProjectSeenIds,
          projectFileOffsets,
        }
      : {}),
    updatedAt,
  };

  return {
    recordsProcessed,
    eventsAggregated,
    bucketsQueued,
    projectBucketsQueued,
    projectCursorUpdated: projectEnabled && projectCursorUpdated,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// AutoClaw and Cola — passive JSONL readers
//
// Both embed an OpenCode-lineage runtime and append every conversation to one
// JSONL file per session, in the shape src/lib/agent-jsonl-sessions.js adapts
// into the canonical record. They are separate products with separate installs
// (verified on this machine: ~/.openclaw-autoclaw and ~/.cola, zero overlap),
// so each keeps its own source key and its own cursor namespace.
//
// Neither is the standalone OpenClaw CLI, which reads ~/.openclaw - a
// different directory that a machine may or may not have.
//
// 团结 Cowork is the third variant and is NOT in that family: it has its own
// record shape (src/lib/cowork-sessions.js) and its own install
// (~/.codely-cli/tmp). It shares only the scan loop below, not the adapter.
//
// `source` is both the variant selector and the bucket source key, so the two
// never share dedup state.
// variant -> resolver + record adapter. `source` is both the variant selector
// and the bucket source key, so the variants never share dedup state.
const AGENT_JSONL_VARIANTS = {
  autoclaw: { resolve: resolveAutoClawSessionFiles, adapt: toAgentSessionRecord },
  cola: { resolve: resolveColaSessionFiles, adapt: toAgentSessionRecord },
  "tuanjie-cowork": { resolve: resolveCoworkChatFiles, adapt: toCoworkSessionRecord },
  junie: { resolve: resolveJunieSessionFiles, adapt: toJunieRecords },
  "opencodereview": { resolve: resolveOpenCodeReviewSessionFiles, adapt: toOpenCodeReviewRecord },
};

async function parseAgentJsonlIncremental({
  projectFiles,
  cursors,
  queuePath,
  env,
  source = "autoclaw",
  onProgress,
} = {}) {
  await ensureDir(path.dirname(queuePath));
  const variant = Object.prototype.hasOwnProperty.call(AGENT_JSONL_VARIANTS, source) ? source : "autoclaw";
  const { resolve, adapt } = AGENT_JSONL_VARIANTS[variant];
  const state = cursors[variant] && typeof cursors[variant] === "object" ? cursors[variant] : {};
  const seenIds = new Set(Array.isArray(state.seenIds) ? state.seenIds : []);
  const fileOffsets = state.fileOffsets && typeof state.fileOffsets === "object" ? { ...state.fileOffsets } : {};
  const hourlyState = normalizeHourlyState(cursors?.hourly);
  const touchedBuckets = new Set();
  const cb = typeof onProgress === "function" ? onProgress : null;

  const files = Array.isArray(projectFiles)
    ? projectFiles
    : resolve({ env: env || process.env, home: os.homedir() });

  let filesProcessed = 0;
  let eventsAggregated = 0;

  for (let i = 0; i < files.length; i++) {
    const filePath = files[i];
    let stat;
    try { stat = fssync.statSync(filePath); } catch { continue; }

    const prev = fileOffsets[filePath] || {};
    const prevSize = Number(prev.size) || 0;
    const prevIno = prev.ino;
    // Re-read from the start when the file shrank or its inode changed
    // (deleted and recreated); otherwise resume after the last consumed byte.
    const inodeChanged = typeof prevIno === "number" && prevIno !== stat.ino;
    const startOffset = stat.size < prevSize || inodeChanged ? 0 : prevSize;
    if (stat.size <= startOffset) continue;

    // Byte-exact scan with tail protection (see scanOmpLikeTranscript): a
    // half-written tail line stays visible to the next sync instead of being
    // skipped forever once the cursor advances past it.
    let sawRecord = false;
    const committedEndOffset = await scanOmpLikeTranscript(
      filePath,
      startOffset,
      OMP_LIKE_MAX_RECORD_BYTES,
      (entry) => {
      // Adapters receive the file path (Junie's session id lives in the path,
      // not the record) and may return an array when one vendor record holds
      // several usage rows (Junie's per-event modelUsage array).
      const adaptedRecord = adapt(entry, filePath);
      const recordBatch = Array.isArray(adaptedRecord) ? adaptedRecord : (adaptedRecord ? [adaptedRecord] : []);
      for (const record of recordBatch) {
      // A user record carries no usage; only assistant replies open a bucket.
      if (record.type !== "assistant" || !record.message?.usage) continue;

      const usage = record.message.usage;
      const messageId = record.message.id;
      // responseId is the provider's round-trip id. Without it the same reply
      // would be re-counted on every rescan, so an unlabelled record is skipped
      // rather than counted twice.
      if (typeof messageId !== "string" || !messageId || seenIds.has(messageId)) return;

      const ts = record.timestamp;
      const tsIso = typeof ts === "number" ? new Date(ts).toISOString() : String(ts || "");
      const bucketStart = toUtcHalfHourStart(tsIso);
      if (!bucketStart) return;

      const model = normalizeModelInput(record.message.model) || "unknown";
      const delta = {
        input_tokens: usage.input_tokens,
        cached_input_tokens: usage.cache_read_input_tokens,
        cache_creation_input_tokens: usage.cache_creation_input_tokens,
        output_tokens: usage.output_tokens,
        reasoning_output_tokens: usage.output_tokens_details?.reasoning_tokens,
        total_tokens: usage.input_tokens + usage.cache_read_input_tokens +
          usage.cache_creation_input_tokens + usage.output_tokens,
        conversation_count: 1,
      };

      const bucket = getHourlyBucket(hourlyState, variant, model, bucketStart);
      addTotals(bucket.totals, delta);
      touchedBuckets.add(bucketKey(variant, model, bucketStart));
      seenIds.add(messageId);
      eventsAggregated += 1;
      sawRecord = true;
      }
      },
    );

    if (sawRecord || committedEndOffset > startOffset) {
      filesProcessed += 1;
      fileOffsets[filePath] = { size: committedEndOffset, ino: stat.ino, mtime: Math.round(stat.mtimeMs) };
    }
    if (cb) cb({ index: i + 1, total: files.length });
  }

  const bucketsQueued = await enqueueTouchedBuckets({ queuePath, hourlyState, touchedBuckets });
  const updatedAt = new Date().toISOString();
  hourlyState.updatedAt = updatedAt;
  cursors.hourly = hourlyState;
  const seenArr = [...seenIds];
  cursors[variant] = {
    ...state,
    seenIds: seenArr.length > 20_000 ? seenArr.slice(seenArr.length - 20_000) : seenArr,
    fileOffsets,
    updatedAt,
  };

  return { recordsProcessed: eventsAggregated, eventsAggregated, bucketsQueued, filesProcessed };
}

// ─────────────────────────────────────────────────────────────────────────────
// Amp (Sourcegraph) — passive whole-file JSON thread reader
// (~/.local/share/amp/threads/*.json; upstream TT has no equivalent — the spec
// follows junhoyeo/tokscale sessions/amp.rs, TM's parsing engine.)
//
// Unlike the JSONL family, a thread file is ONE JSON object rewritten in place
// as the conversation grows, so byte offsets cannot resume mid-file. Each sync
// re-reads changed files whole (stat-key gate skips unchanged ones) and dedups
// rows on their reconciled content keys — ledger events are the authoritative
// billed rows, message usage fills ledger gaps (see parseAmpThreadUsage), and
// the composite id `amp:<threadId>:ledger|message:<index>` is stable across
// re-reads. Trade-off against the offset-based engines: the seenIds set is the
// PRIMARY dedup here, so a thread history beyond the 100k-row cap could
// re-count evicted rows — pathological for this source and documented rather
// than silently accepted.
// ─────────────────────────────────────────────────────────────────────────────

const AMP_MAX_SEEN_IDS = 100_000;

async function parseAmpIncremental({
  projectFiles,
  cursors,
  queuePath,
  env,
  onProgress,
} = {}) {
  await ensureDir(path.dirname(queuePath));
  const variant = "amp";
  const state = cursors[variant] && typeof cursors[variant] === "object" ? cursors[variant] : {};
  const seenIds = new Set(Array.isArray(state.seenIds) ? state.seenIds : []);
  const fileStatKeys = state.fileStatKeys && typeof state.fileStatKeys === "object" ? { ...state.fileStatKeys } : {};
  const hourlyState = normalizeHourlyState(cursors?.hourly);
  const touchedBuckets = new Set();
  const cb = typeof onProgress === "function" ? onProgress : null;

  const files = Array.isArray(projectFiles)
    ? projectFiles
    : resolveAmpThreadFiles({ env: env || process.env, home: os.homedir() });

  let filesProcessed = 0;
  let eventsAggregated = 0;

  for (let i = 0; i < files.length; i++) {
    const filePath = files[i];
    if (cb) cb({ index: i + 1, total: files.length, bucketsQueued: touchedBuckets.size });
    let stat;
    try { stat = fssync.statSync(filePath); } catch { continue; }
    const statKey = `${stat.size}:${stat.ino}:${Math.round(stat.mtimeMs)}`;
    if (fileStatKeys[filePath] === statKey) continue;

    let thread;
    try { thread = JSON.parse(fssync.readFileSync(filePath, "utf8")); } catch { continue; }
    if (!thread || typeof thread !== "object") continue;
    const rows = parseAmpThreadUsage(thread, { fileMtimeMs: Math.round(stat.mtimeMs) });

    let sawRecord = false;
    for (const record of rows) {
      const messageId = record.message?.id;
      if (typeof messageId !== "string" || !messageId || seenIds.has(messageId)) continue;

      const usage = record.message.usage;
      const ts = record.timestamp;
      const tsIso = typeof ts === "number" ? new Date(ts).toISOString() : String(ts || "");
      const bucketStart = toUtcHalfHourStart(tsIso);
      if (!bucketStart) continue;

      const model = normalizeModelInput(record.message.model) || "unknown";
      const delta = {
        input_tokens: usage.input_tokens,
        cached_input_tokens: usage.cache_read_input_tokens,
        cache_creation_input_tokens: usage.cache_creation_input_tokens,
        output_tokens: usage.output_tokens,
        reasoning_output_tokens: usage.output_tokens_details?.reasoning_tokens,
        total_tokens: usage.input_tokens + usage.cache_read_input_tokens +
          usage.cache_creation_input_tokens + usage.output_tokens,
        conversation_count: 1,
      };

      const bucket = getHourlyBucket(hourlyState, variant, model, bucketStart);
      addTotals(bucket.totals, delta);
      touchedBuckets.add(bucketKey(variant, model, bucketStart));
      seenIds.add(messageId);
      eventsAggregated += 1;
      sawRecord = true;
    }
    if (sawRecord) filesProcessed += 1;
    fileStatKeys[filePath] = statKey;
  }

  const bucketsQueued = await enqueueTouchedBuckets({ queuePath, hourlyState, touchedBuckets });
  const updatedAt = new Date().toISOString();
  hourlyState.updatedAt = updatedAt;
  cursors.hourly = hourlyState;
  const seenArr = [...seenIds];
  cursors[variant] = {
    ...state,
    seenIds: seenArr.length > AMP_MAX_SEEN_IDS ? seenArr.slice(seenArr.length - AMP_MAX_SEEN_IDS) : seenArr,
    fileStatKeys,
    updatedAt,
  };

  return { recordsProcessed: eventsAggregated, eventsAggregated, bucketsQueued, filesProcessed };
}

// ─────────────────────────────────────────────────────────────────────────────
// Mistral Vibe — passive reader (~/.vibe/logs/session/..., VIBE_HOME override)
//
// Vibe 2.x writes one directory per session whose meta.json holds root-level
// CUMULATIVE session stats; Vibe 1.x left flat <agent>_*.json files at the
// session root with the same stats under a top-level `metadata` key. The
// harness rewrites meta.json in place as the session grows, so per-file
// baselines subtract the already-counted totals — re-parsing a rewritten
// snapshot must never add the same tokens twice (seen-id dedup cannot work:
// the stats carry no per-message ids). messages.jsonl exists but is
// deliberately not read: the stats are the authoritative totals.
//   session_prompt_tokens includes session_cached_tokens, so
//   input = prompt − cached; output; cache_read = cached. No reasoning.
// ─────────────────────────────────────────────────────────────────────────────

const VIBE_SOURCE = "vibe";
const VIBE_DEFAULT_MODEL = "mistral-medium-latest";
const VIBE_MAX_SESSION_DEPTH = 4;

function resolveVibeSessionFiles(env = process.env) {
  const home = env.HOME || require("node:os").homedir();
  const vibeHome = env.VIBE_HOME
    ? expandHomePath(env.VIBE_HOME, env)
    : (process.platform === "win32"
      ? pickWin32ProviderPath({ env, nativeValue: path.join(home, ".vibe"), wslProviderDir: ".vibe" })
      : path.join(home, ".vibe"));
  if (!vibeHome) return [];
  const root = path.join(vibeHome, "logs", "session");
  if (!fssync.existsSync(root)) return [];
  const files = [];
  const walk = (dir, depth) => {
    let entries;
    try { entries = fssync.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full, depth + 1);
        const meta = path.join(full, "meta.json");
        if (fssync.existsSync(meta)) files.push(meta);
      } else if (
        entry.isFile()
        && depth === 0
        && /_.*\.json$/.test(entry.name)
        && !entry.name.endsWith(".json.tmp")
        && entry.name !== "session_index.json"
      ) {
        // Vibe 1.x legacy: flat <agent>_<id>.json at the session root. The
        // prefix is the agent (subagent) name, so only the underscore and the
        // exclusions separate these from unrelated JSON the user dropped here.
        files.push(full);
      }
    }
  };
  walk(root, 0);
  return files.sort((a, b) => a.localeCompare(b));
}

function vibeStatsFromDocument(doc) {
  if (!doc || typeof doc !== "object") return null;
  const stats = (doc.stats && typeof doc.stats === "object" && doc.stats)
    || (doc.metadata && typeof doc.metadata === "object" && doc.metadata.stats && typeof doc.metadata.stats === "object" && doc.metadata.stats)
    || null;
  if (!stats) return null;
  const int = (value) => (Number.isFinite(Number(value)) ? Math.max(0, Math.floor(Number(value))) : 0);
  const prompt = int(stats.session_prompt_tokens);
  const completion = int(stats.session_completion_tokens);
  const cached = Math.min(prompt, int(stats.session_cached_tokens));
  return {
    input_tokens: prompt - cached,
    cached_input_tokens: cached,
    cache_creation_input_tokens: 0,
    output_tokens: completion,
    reasoning_output_tokens: 0,
    total_tokens: (prompt - cached) + cached + completion,
    conversation_count: 1,
  };
}

function vibeModelFromDocument(doc) {
  const config = (doc && typeof doc === "object" && doc.config && typeof doc.config === "object") ? doc.config : null;
  const metaConfig = (doc && typeof doc === "object" && doc.metadata && typeof doc.metadata === "object" && doc.metadata.config && typeof doc.metadata.config === "object") ? doc.metadata.config : null;
  for (const source of [config, metaConfig]) {
    if (!source) continue;
    if (typeof source.active_model === "string" && source.active_model.trim()) {
      return source.active_model;
    }
    if (Array.isArray(source.models) && source.models.length === 1 && source.models[0] && typeof source.models[0].alias === "string") {
      return source.models[0].alias;
    }
  }
  return VIBE_DEFAULT_MODEL;
}

function vibeTimestampMs(doc, stat) {
  const raw = (doc && typeof doc === "object" && (doc.end_time || doc.start_time))
    || (doc && doc.metadata && (doc.metadata.end_time || doc.metadata.start_time))
    || null;
  const parsed = typeof raw === "string" ? Date.parse(raw) : Number(raw);
  if (Number.isFinite(parsed) && parsed > 0) return parsed;
  return stat.mtimeMs;
}

async function parseVibeIncremental({ sessionFiles, cursors, queuePath, onProgress, env } = {}) {
  await ensureDir(path.dirname(queuePath));
  const state = cursors.vibe && typeof cursors.vibe === "object" ? cursors.vibe : {};
  const fileState =
    state.files && typeof state.files === "object" ? { ...state.files } : {};
  const hourlyState = normalizeHourlyState(cursors?.hourly);
  const touchedBuckets = new Set();
  const cb = typeof onProgress === "function" ? onProgress : null;
  let recordsProcessed = 0;
  let eventsAggregated = 0;

  const files = Array.isArray(sessionFiles)
    ? sessionFiles
    : resolveVibeSessionFiles(env || process.env);

  for (let fileIdx = 0; fileIdx < files.length; fileIdx++) {
    const filePath = files[fileIdx];
    let stat;
    try { stat = fssync.statSync(filePath); } catch { continue; }

    const prev = fileState[filePath] || {};
    const unchanged =
      Number(prev.size) === stat.size &&
      Number(prev.mtimeMs) === stat.mtimeMs &&
      typeof prev.baseline === "object" && prev.baseline;
    if (unchanged) continue;

    let doc;
    try {
      doc = JSON.parse(fssync.readFileSync(filePath, "utf8"));
    } catch {
      // A meta.json rewritten mid-read is not authoritative; retry next sync
      // with the old baseline intact instead of committing a partial delta.
      continue;
    }

    const totals = vibeStatsFromDocument(doc);
    if (!totals) {
      // Not a Vibe session document (legacy-prefix false positive, index
      // file, user JSON). Remember its identity so it is not re-read every
      // sync, but never invent a baseline for it.
      fileState[filePath] = { size: stat.size, mtimeMs: stat.mtimeMs, ino: stat.ino, baseline: { input_tokens: 0, cached_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0 } };
      continue;
    }

    const base = prev.baseline && typeof prev.baseline === "object" ? prev.baseline : {};
    const delta = {
      input_tokens: Math.max(0, totals.input_tokens - (Number(base.input_tokens) || 0)),
      cached_input_tokens: Math.max(0, totals.cached_input_tokens - (Number(base.cached_input_tokens) || 0)),
      cache_creation_input_tokens: 0,
      output_tokens: Math.max(0, totals.output_tokens - (Number(base.output_tokens) || 0)),
      reasoning_output_tokens: 0,
      conversation_count: Math.max(0, 1),
    };
    delta.total_tokens = delta.input_tokens + delta.cached_input_tokens + delta.output_tokens;

    if (delta.total_tokens > 0) {
      const tsMs = vibeTimestampMs(doc, stat);
      const tsIso = new Date(tsMs).toISOString();
      const bucketStart = toUtcHalfHourStart(tsIso);
      if (bucketStart) {
        const model = normalizeModelInput(vibeModelFromDocument(doc)) || VIBE_DEFAULT_MODEL;
        const bucket = getHourlyBucket(hourlyState, VIBE_SOURCE, model, bucketStart);
        addTotals(bucket.totals, delta);
        touchedBuckets.add(bucketKey(VIBE_SOURCE, model, bucketStart));
        recordsProcessed += 1;
        eventsAggregated += 1;
      }
    }

    fileState[filePath] = {
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      ino: stat.ino,
      baseline: {
        input_tokens: totals.input_tokens,
        cached_input_tokens: totals.cached_input_tokens,
        cache_creation_input_tokens: 0,
        output_tokens: totals.output_tokens,
        reasoning_output_tokens: 0,
      },
    };

    if (cb) {
      cb({ index: fileIdx + 1, total: files.length, recordsProcessed, eventsAggregated, bucketsQueued: touchedBuckets.size });
    }
  }

  const bucketsQueued = await enqueueTouchedBuckets({ queuePath, hourlyState, touchedBuckets });
  const updatedAt = new Date().toISOString();
  hourlyState.updatedAt = updatedAt;
  cursors.hourly = hourlyState;
  cursors.vibe = { ...state, files: fileState, updatedAt };
  return { recordsProcessed, eventsAggregated, bucketsQueued, filesProcessed: files.length };
}

// ─────────────────────────────────────────────────────────────────────────────
// Jcode — passive reader (~/.jcode/sessions/..., JCODE_HOME override)
//
// Each session is a JSON snapshot (session_<id>.json) plus an append-only
// journal sidecar (session_<id>.journal.jsonl) whose lines carry messages the
// snapshot does not have yet. Snapshots are rewritten, journals grow — so
// snapshots re-parse on identity change while journals advance by byte offset.
// Both share one dedup namespace keyed on the session file stem, so a message
// that migrates from journal into a rewritten snapshot cannot count twice.
// Dual cache accounting: Anthropic-shaped token_usage preserves
// cache_creation_input_tokens (four buckets read as-is); OpenAI-shaped
// token_usage omits the creation field and reports cache reads as a subset of
// input_tokens (input = input_tokens − min(cache_read, input_tokens)).
// reasoning_output_tokens is an independent bucket, disjoint from output.
// Known limitation: a journal line that CORRECTS an already-counted message
// (same id, different tokens) is not retro-applied — first-wins dedup.
// ─────────────────────────────────────────────────────────────────────────────

const JCODE_SOURCE = "jcode";
const JCODE_MAX_SEEN_IDS = 20_000;

function resolveJcodeHome(env = process.env) {
  if (env.TOKENTRACKER_JCODE_HOME) return expandHomePath(env.TOKENTRACKER_JCODE_HOME, env);
  const home = env.HOME || require("node:os").homedir();
  if (process.platform === "win32") {
    return pickWin32ProviderPath({ env, nativeValue: path.join(home, ".jcode"), wslProviderDir: ".jcode" });
  }
  return path.join(home, ".jcode");
}

function resolveJcodeSessionFiles(env = process.env) {
  const jcodeHome = resolveJcodeHome(env);
  if (!jcodeHome) return [];
  const sessionsDir = path.join(jcodeHome, "sessions");
  let entries;
  try { entries = fssync.readdirSync(sessionsDir, { withFileTypes: true }); } catch { return []; }
  const files = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (entry.name.startsWith("session_") && entry.name.endsWith(".json")) files.push(path.join(sessionsDir, entry.name));
    if (entry.name.startsWith("session_") && entry.name.endsWith(".journal.jsonl")) files.push(path.join(sessionsDir, entry.name));
  }
  return files.sort((a, b) => a.localeCompare(b));
}

function jcodeSessionKey(filePath) {
  return path.basename(filePath).replace(/\.journal\.jsonl$/, "").replace(/\.json$/, "");
}

function jcodeTimestampMs(raw, fallbackMs) {
  if (typeof raw === "string" && raw.trim()) {
    let text = raw.trim();
    // Naive local timestamps are UTC in this format; Date.parse would read
    // them as local time and skew half-hour buckets across time zones.
    if (/^\d{4}-\d{2}-\d{2}T[\d:.]+$/.test(text) && !/(Z|[+-]\d{2}:?\d{2})$/.test(text)) text += "Z";
    const parsed = Date.parse(text);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  if (Number.isFinite(Number(raw)) && Number(raw) > 0) return Number(raw);
  return fallbackMs;
}

// Returns queue delta fields for one token_usage, or null when it is empty.
function jcodeDeltaFromUsage(tokenUsage) {
  if (!tokenUsage || typeof tokenUsage !== "object") return null;
  const int = (value) => (Number.isFinite(Number(value)) ? Math.max(0, Math.floor(Number(value))) : 0);
  const reportedInput = int(tokenUsage.input_tokens);
  const output = int(tokenUsage.output_tokens);
  const cacheRead = Math.min(int(tokenUsage.cache_read_input_tokens), reportedInput);
  const hasCreationField = Object.prototype.hasOwnProperty.call(tokenUsage, "cache_creation_input_tokens");
  let input;
  let cacheWrite;
  if (hasCreationField || int(tokenUsage.cache_read_input_tokens) > reportedInput) {
    // Split accounting: all four buckets are independent.
    input = reportedInput;
    cacheWrite = int(tokenUsage.cache_creation_input_tokens);
  } else {
    // Subset accounting: cache reads ride inside input_tokens.
    input = reportedInput - cacheRead;
    cacheWrite = 0;
  }
  const reasoning = int(tokenUsage.reasoning_output_tokens);
  const total = input + output + cacheRead + cacheWrite + reasoning;
  if (total <= 0) return null;
  return {
    input_tokens: input,
    cached_input_tokens: cacheRead,
    cache_creation_input_tokens: cacheWrite,
    output_tokens: output,
    reasoning_output_tokens: reasoning,
    total_tokens: total,
    conversation_count: 1,
  };
}

async function parseJcodeIncremental({ sessionFiles, cursors, queuePath, onProgress, env } = {}) {
  await ensureDir(path.dirname(queuePath));
  const state = cursors.jcode && typeof cursors.jcode === "object" ? cursors.jcode : {};
  const seenIds = new Set(Array.isArray(state.seenIds) ? state.seenIds : []);
  const fileState =
    state.files && typeof state.files === "object" ? { ...state.files } : {};
  const hourlyState = normalizeHourlyState(cursors?.hourly);
  const touchedBuckets = new Set();
  const cb = typeof onProgress === "function" ? onProgress : null;
  let recordsProcessed = 0;
  let eventsAggregated = 0;

  const files = Array.isArray(sessionFiles)
    ? sessionFiles
    : resolveJcodeSessionFiles(env || process.env);

  const countMessage = (sessionKey, message, modelFallback, fallbackMs) => {
    if (!message || typeof message !== "object") return false;
    if (message.role !== "assistant") return false;
    const delta = jcodeDeltaFromUsage(message.token_usage);
    if (!delta) return false;
    // One namespace across snapshots and journals: a message that migrates
    // from the journal into a rewritten snapshot must not count twice.
    const messageKey = (typeof message.id === "string" && message.id)
      || `${message.timestamp || ""}|${delta.total_tokens}`;
    const dedupKey = `jcode:${sessionKey}:${messageKey}`;
    if (seenIds.has(dedupKey)) return false;
    seenIds.add(dedupKey);

    const tsMs = jcodeTimestampMs(message.timestamp, fallbackMs);
    const bucketStart = toUtcHalfHourStart(new Date(tsMs).toISOString());
    if (!bucketStart) return true;
    const model = normalizeModelInput(modelFallback) || "jcode-unknown";
    const bucket = getHourlyBucket(hourlyState, JCODE_SOURCE, model, bucketStart);
    addTotals(bucket.totals, delta);
    touchedBuckets.add(bucketKey(JCODE_SOURCE, model, bucketStart));
    eventsAggregated += 1;
    return true;
  };

  for (let fileIdx = 0; fileIdx < files.length; fileIdx++) {
    const filePath = files[fileIdx];
    const isJournal = filePath.endsWith(".journal.jsonl");
    let stat;
    try { stat = fssync.statSync(filePath); } catch { continue; }

    const prev = fileState[filePath] || {};
    if (isJournal) {
      const inodeChanged = typeof prev.ino === "number" && prev.ino !== stat.ino;
      const startOffset = stat.size < Number(prev.size) || inodeChanged ? 0 : Number(prev.size) || 0;
      if (stat.size <= startOffset) continue;
      const sessionKey = jcodeSessionKey(filePath);
      let journalModel = null;
      const committedEndOffset = await scanOmpLikeTranscript(
        filePath,
        startOffset,
        OMP_LIKE_MAX_RECORD_BYTES,
        (entry) => {
          if (!entry || typeof entry !== "object") return;
          const meta = entry.meta && typeof entry.meta === "object" ? entry.meta : {};
          if (typeof meta.model === "string" && meta.model) journalModel = meta.model;
          const messages = Array.isArray(entry.append_messages) ? entry.append_messages : [];
          for (const message of messages) {
            if (countMessage(sessionKey, message, meta.model || journalModel, stat.mtimeMs)) {
              recordsProcessed += 1;
            }
          }
        },
      );
      fileState[filePath] = {
        size: Math.min(committedEndOffset, stat.size),
        mtimeMs: stat.mtimeMs,
        ino: stat.ino,
      };
    } else {
      const unchanged =
        Number(prev.size) === stat.size &&
        Number(prev.mtimeMs) === stat.mtimeMs &&
        prev.scanned === true;
      if (unchanged) continue;
      let doc;
      try {
        doc = JSON.parse(fssync.readFileSync(filePath, "utf8"));
      } catch {
        continue; // Snapshot rewritten mid-read; retry next sync.
      }
      const sessionKey = jcodeSessionKey(filePath);
      const messages = Array.isArray(doc?.messages) ? doc.messages : [];
      for (const message of messages) {
        if (countMessage(sessionKey, message, doc?.model, stat.mtimeMs)) {
          recordsProcessed += 1;
        }
      }
      fileState[filePath] = { size: stat.size, mtimeMs: stat.mtimeMs, ino: stat.ino, scanned: true };
    }

    if (cb) {
      cb({ index: fileIdx + 1, total: files.length, recordsProcessed, eventsAggregated, bucketsQueued: touchedBuckets.size });
    }
  }

  const bucketsQueued = await enqueueTouchedBuckets({ queuePath, hourlyState, touchedBuckets });
  const updatedAt = new Date().toISOString();
  hourlyState.updatedAt = updatedAt;
  cursors.hourly = hourlyState;
  const seenArr = Array.from(seenIds);
  cursors.jcode = {
    ...state,
    seenIds: seenArr.length > JCODE_MAX_SEEN_IDS ? seenArr.slice(seenArr.length - JCODE_MAX_SEEN_IDS) : seenArr,
    files: fileState,
    updatedAt,
  };
  return { recordsProcessed, eventsAggregated, bucketsQueued };
}

// ─────────────────────────────────────────────────────────────────────────────
// GitHub Copilot CLI session-state lane (~/.copilot/session-state/...)
//
// Each session writes <session-id>/events.jsonl (plus occasional stray *.jsonl
// at the root): an event stream whose usage_record events carry one LLM turn's
// tokens. Input is INCLUSIVE — input = inputTokens − cacheRead − cacheWrite —
// and reasoning is an independent bucket. session.shutdown carries cumulative
// modelMetrics that would need running-peak differencing across syncs; only
// usage_record lanes count for now, so sessions that never emit usage_record
// are not covered (deliberate v1 scope, matching the OTel lane's opt-in
// nature). Buckets join the existing `copilot` source so both lanes aggregate.
// ─────────────────────────────────────────────────────────────────────────────

const COPILOT_SESSION_STATE_MAX_SEEN_IDS = 20_000;

function resolveCopilotSessionStateFiles(env = process.env) {
  const home = env.HOME || require("node:os").homedir();
  let copilotHome;
  if (env.TOKENTRACKER_COPILOT_HOME) {
    copilotHome = expandHomePath(env.TOKENTRACKER_COPILOT_HOME, env);
  } else if (process.platform === "win32") {
    copilotHome = pickWin32ProviderPath({ env, nativeValue: path.join(home, ".copilot"), wslProviderDir: ".copilot" });
  } else {
    copilotHome = path.join(home, ".copilot");
  }
  if (!copilotHome) return [];
  const root = path.join(copilotHome, "session-state");
  let entries;
  try { entries = fssync.readdirSync(root, { withFileTypes: true }); } catch { return []; }
  const files = [];
  for (const entry of entries) {
    if (entry.isDirectory()) {
      const events = path.join(root, entry.name, "events.jsonl");
      if (fssync.existsSync(events)) files.push(events);
    } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
      files.push(path.join(root, entry.name));
    }
  }
  return files.sort((a, b) => a.localeCompare(b));
}

async function parseCopilotSessionStateIncremental({ sessionFiles, cursors, queuePath, onProgress, env } = {}) {
  await ensureDir(path.dirname(queuePath));
  const state =
    cursors.copilotSessionState && typeof cursors.copilotSessionState === "object"
      ? cursors.copilotSessionState
      : {};
  const seenIds = new Set(Array.isArray(state.seenIds) ? state.seenIds : []);
  const fileState =
    state.files && typeof state.files === "object" ? { ...state.files } : {};
  const hourlyState = normalizeHourlyState(cursors?.hourly);
  const touchedBuckets = new Set();
  const cb = typeof onProgress === "function" ? onProgress : null;
  let recordsProcessed = 0;
  let eventsAggregated = 0;

  const files = Array.isArray(sessionFiles)
    ? sessionFiles
    : resolveCopilotSessionStateFiles(env || process.env);

  for (let fileIdx = 0; fileIdx < files.length; fileIdx++) {
    const filePath = files[fileIdx];
    let stat;
    try { stat = fssync.statSync(filePath); } catch { continue; }

    const prev = fileState[filePath] || {};
    const inodeChanged = typeof prev.ino === "number" && prev.ino !== stat.ino;
    const startOffset = stat.size < Number(prev.size) || inodeChanged ? 0 : Number(prev.size) || 0;
    if (stat.size <= startOffset) continue;

    // Per-file scan state: the session id (fallback: the directory name) and
    // the model chosen by the latest session.model_change event ("auto" stays
    // unknown — the usage record's own model wins when present).
    let sessionId = path.basename(path.dirname(filePath));
    if (sessionId === "session-state" || sessionId.endsWith(".jsonl")) {
      sessionId = path.basename(filePath, ".jsonl");
    }
    let currentModel = null;
    let lineOrdinal = 0;
    const committedEndOffset = await scanOmpLikeTranscript(
      filePath,
      startOffset,
      OMP_LIKE_MAX_RECORD_BYTES,
      (entry) => {
        if (!entry || typeof entry !== "object") return;
        lineOrdinal += 1;
        const data = entry.data && typeof entry.data === "object" ? entry.data : null;
        if (entry.type === "session.start" && typeof data?.sessionId === "string" && data.sessionId) {
          sessionId = data.sessionId;
          return;
        }
        if (entry.type === "session.model_change") {
          const next = typeof data?.newModel === "string" && data.newModel.trim() && data.newModel !== "auto"
            ? data.newModel
            : null;
          if (next) currentModel = next;
          return;
        }
        if (entry.type !== "session.usage_record") return;
        const usage = (data?.usage && typeof data.usage === "object" && data.usage)
          || (entry.usage && typeof entry.usage === "object" && entry.usage)
          || null;
        if (!usage) return;
        const int = (value) => (Number.isFinite(Number(value)) ? Math.max(0, Math.floor(Number(value))) : 0);
        const reportedInput = int(usage.inputTokens);
        const cacheRead = Math.min(int(usage.cacheReadTokens), reportedInput);
        const cacheWrite = Math.min(int(usage.cacheWriteTokens), reportedInput - cacheRead);
        const output = int(usage.outputTokens);
        const reasoning = int(usage.reasoningTokens);
        const input = Math.max(0, reportedInput - cacheRead - cacheWrite);
        const total = input + output + cacheRead + cacheWrite + reasoning;
        if (total <= 0) return;

        const eventId = (typeof entry.id === "string" && entry.id)
          || `${entry.timestamp || ""}|${total}`;
        const dedupKey = `copilot-session-event:${sessionId}:${eventId}`;
        if (seenIds.has(dedupKey)) return;
        seenIds.add(dedupKey);

        const tsMs = jcodeTimestampMs(entry.timestamp, stat.mtimeMs);
        const bucketStart = toUtcHalfHourStart(new Date(tsMs).toISOString());
        if (!bucketStart) return;
        const model = normalizeModelInput(
          (typeof usage.model === "string" && usage.model && usage.model !== "auto" ? usage.model : null) || currentModel,
        ) || "unknown";
        const bucket = getHourlyBucket(hourlyState, "copilot", model, bucketStart);
        addTotals(bucket.totals, {
          input_tokens: input,
          cached_input_tokens: cacheRead,
          cache_creation_input_tokens: cacheWrite,
          output_tokens: output,
          reasoning_output_tokens: reasoning,
          total_tokens: total,
          conversation_count: 1,
        });
        touchedBuckets.add(bucketKey("copilot", model, bucketStart));
        recordsProcessed += 1;
        eventsAggregated += 1;
      },
    );

    fileState[filePath] = {
      size: Math.min(committedEndOffset, stat.size),
      mtimeMs: stat.mtimeMs,
      ino: stat.ino,
    };

    if (cb) {
      cb({ index: fileIdx + 1, total: files.length, recordsProcessed, eventsAggregated, bucketsQueued: touchedBuckets.size });
    }
  }

  const bucketsQueued = await enqueueTouchedBuckets({ queuePath, hourlyState, touchedBuckets });
  const updatedAt = new Date().toISOString();
  hourlyState.updatedAt = updatedAt;
  cursors.hourly = hourlyState;
  const seenArr = Array.from(seenIds);
  cursors.copilotSessionState = {
    ...state,
    seenIds: seenArr.length > COPILOT_SESSION_STATE_MAX_SEEN_IDS
      ? seenArr.slice(seenArr.length - COPILOT_SESSION_STATE_MAX_SEEN_IDS)
      : seenArr,
    files: fileState,
    updatedAt,
  };
  return { recordsProcessed, eventsAggregated, bucketsQueued };
}

// ─────────────────────────────────────────────────────────────────────────────
// oh-my-pi (omp) — passive JSONL reader (~/.omp/agent/sessions/**/*.jsonl)
//
// oh-my-pi writes one append-only JSONL per session:
//   ~/.omp/agent/sessions/--<cwd-encoded>--/<timestamp>_<sessionId>.jsonl
// Task subagents spawned by that session get their own JSONL files nested in
// a sibling directory named after the session file (see
// resolveOmpSubagentFiles); their usage counts toward the same "omp" totals.
//
// Per-line record types: the first line is type:"session" (header).
// Only type:"message" lines with message.role=="assistant" carry token usage.
// The shape (verbatim from oh-my-pi docs/session.md):
//
//   {
//     "type": "message",
//     "id": "a1b2c3d4",          ← 8-char dedup key
//     "parentId": "...",
//     "timestamp": "2026-02-16T10:21:00.000Z",
//     "message": {
//       "role": "assistant",
//       "provider": "anthropic",
//       "model": "claude-sonnet-4-5",
//       "usage": {
//         "input": 100, "output": 20, "cacheRead": 0, "cacheWrite": 0,
//         "totalTokens": 120, "reasoningTokens": 0
//       },
//       "timestamp": 1760000000000   ← ms epoch, preferred for bucketing
//     }
//   }
//
// oh-my-pi is a router — dispatches to upstream providers (Anthropic, OpenAI,
// etc.) and records the upstream model name per message. There is no global
// default model setting; model is always per-message (fallback: "omp-unknown").
// ─────────────────────────────────────────────────────────────────────────────

function resolveOmpHome(env = process.env) {
  const home = env.HOME || require("node:os").homedir();
  // Honor TokenTracker override first, then oh-my-pi upstream env vars.
  if (env.OMP_HOME) return env.OMP_HOME;
  if (env.PI_CONFIG_DIR) return path.join(home, env.PI_CONFIG_DIR);
  if (process.platform === "win32") {
    return pickWin32ProviderPath({
      env,
      nativeValue: path.join(home, ".omp"),
      wslProviderDir: ".omp",
    });
  }
  return path.join(home, ".omp");
}

// PI_CODING_AGENT_DIR is documented by both pi-coding-agent and oh-my-pi as
// their agent directory override. When set, attribute it to whichever tool the
// user actually has installed: ~/.pi present → "pi", otherwise "omp" (the
// historical default in this codebase, preserved for back-compat).
//
// Users with both tools installed can disambiguate explicitly with
// TOKENTRACKER_PI_AGENT_DIR / TOKENTRACKER_OMP_AGENT_DIR, which take
// precedence in their respective resolvers.
function decidePiCodingAgentDirOwner(env = process.env) {
  const home = env.HOME || require("node:os").homedir();
  // Require an actual directory — a stray file (lockfile, junk) at ~/.pi
  // shouldn't reroute an existing oh-my-pi user's PI_CODING_AGENT_DIR override.
  try {
    if (fssync.statSync(path.join(home, ".pi")).isDirectory()) return "pi";
  } catch {
    // ENOENT or EACCES — treat as "no pi install signal".
  }
  return "omp";
}

function resolveOmpAgentDir(env = process.env) {
  if (env.TOKENTRACKER_OMP_AGENT_DIR) {
    return expandHomePath(env.TOKENTRACKER_OMP_AGENT_DIR, env);
  }
  if (env.PI_CODING_AGENT_DIR && decidePiCodingAgentDirOwner(env) === "omp") {
    return expandHomePath(env.PI_CODING_AGENT_DIR, env);
  }
  const ompHome = resolveOmpHome(env);
  return ompHome ? path.join(ompHome, "agent") : null;
}

// Session-file discovery is shared with OmO (omo), which persists the exact
// same on-disk layout under its own agent dir:
//   <agentDir>/sessions/--<cwd-encoded>--/<timestamp>_<sessionId>.jsonl
function collectPiStyleSessionFiles(agentDir) {
  if (!agentDir) return [];
  const sessionsDir = path.join(agentDir, "sessions");
  if (!fssync.existsSync(sessionsDir)) return [];
  const files = [];
  try {
    for (const cwdDir of fssync.readdirSync(sessionsDir)) {
      const cwdPath = path.join(sessionsDir, cwdDir);
      let stat;
      try { stat = fssync.statSync(cwdPath); } catch { continue; }
      if (!stat.isDirectory()) continue;
      let entries;
      try { entries = fssync.readdirSync(cwdPath); } catch { continue; }
      for (const entry of entries) {
        if (!entry.endsWith(".jsonl")) continue;
        files.push(path.join(cwdPath, entry));
      }
    }
  } catch {
    // ignore — return what we have
  }
  files.sort((a, b) => a.localeCompare(b));
  return files;
}

function resolveOmpSessionFiles(env = process.env) {
  return collectPiStyleSessionFiles(resolveOmpAgentDir(env));
}

// Subagent transcripts live in a directory named after the session file:
//   ~/.omp/agent/sessions/<cwd>/<session>.jsonl            (main agent)
//   ~/.omp/agent/sessions/<cwd>/<session>/<Agent>.jsonl    (task subagent)
//   ~/.omp/agent/sessions/<cwd>/<session>/<sub>/<A>.jsonl  (nested advisor)
// oh-my-pi's own stats indexer classifies by depth (packages/stats/parser.ts:
// rel path <= 2 segments → main, deeper → subagent/advisor), so we mirror
// that: everything below the cwd level is subagent traffic. Session dirs also
// hold non-JSONL artefacts (*.bash-original.log, *.md) — skipped by extension.
// OmO nests the same way, so it reuses this walker.
function collectPiStyleSubagentFiles(agentDir) {
  if (!agentDir) return [];
  const sessionsDir = path.join(agentDir, "sessions");
  if (!fssync.existsSync(sessionsDir)) return [];
  const files = [];
  const walk = (dir) => {
    let entries;
    try { entries = fssync.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      let isDir = entry.isDirectory();
      let isFile = entry.isFile();
      // Resolve symlinks defensively (Dirent flags are false for symlinks).
      if (!isDir && !isFile) {
        try {
          const st = fssync.statSync(full);
          isDir = st.isDirectory();
          isFile = st.isFile();
        } catch { continue; }
      }
      if (isDir) walk(full);
      else if (isFile && entry.name.endsWith(".jsonl")) files.push(full);
    }
  };
  try {
    for (const cwdDir of fssync.readdirSync(sessionsDir)) {
      const cwdPath = path.join(sessionsDir, cwdDir);
      let stat;
      try { stat = fssync.statSync(cwdPath); } catch { continue; }
      if (!stat.isDirectory()) continue;
      let entries;
      try { entries = fssync.readdirSync(cwdPath, { withFileTypes: true }); } catch { continue; }
      for (const entry of entries) {
        const full = path.join(cwdPath, entry.name);
        let isDir = entry.isDirectory();
        if (!isDir && !entry.isFile()) {
          try { isDir = fssync.statSync(full).isDirectory(); } catch { continue; }
        }
        if (isDir) walk(full);
      }
    }
  } catch {
    // ignore — return what we have
  }
  files.sort((a, b) => a.localeCompare(b));
  return files;
}

function resolveOmpSubagentFiles(env = process.env) {
  return collectPiStyleSubagentFiles(resolveOmpAgentDir(env));
}

function resolveOmpDefaultModel() {
  // oh-my-pi has no global default model setting; model is per-message.
  return "omp-unknown";
}

const PI_STYLE_HEADER_SCAN_MAX_BYTES = 65536;

async function readPiStyleSessionCwd(filePath) {
  let stream;
  try {
    stream = fssync.createReadStream(filePath, {
      encoding: "utf8",
      start: 0,
      end: PI_STYLE_HEADER_SCAN_MAX_BYTES,
    });
  } catch {
    return null;
  }
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of rl) {
      if (!line || !line.includes('"session"')) continue;
      let entry;
      try { entry = JSON.parse(line); } catch { continue; }
      if (entry?.type !== "session") continue;
      return typeof entry.cwd === "string" && entry.cwd.trim() ? entry.cwd.trim() : null;
    }
  } finally {
    rl.close();
    stream.close?.();
  }
  return null;
}

async function resolveOmpFileCwd(filePath) {
  return readPiStyleSessionCwd(filePath);
}

// ─────────────────────────────────────────────────────────────────────────────
// OmO (omo) — passive JSONL reader (~/.omo/agent/sessions/**/*.jsonl)
//
// OmO shares oh-my-pi's session persistence format, so it reuses the same
// collectors and parser. Layout:
//   ~/.omo/agent/sessions/--<cwd-encoded>--/<timestamp>_<sessionId>.jsonl
//
// First line is the type:"session" header (carries the real, unencoded cwd).
// Only type:"message" lines with message.role=="assistant" carry usage:
//
//   {
//     "type": "message",
//     "id": "7ae3734f",              ← 8-char dedup key
//     "timestamp": "2026-08-27T23:28:16.699Z",
//     "message": {
//       "role": "assistant",
//       "provider": "xai",
//       "model": "grok-4.6",
//       "usage": {
//         "input": 28646, "output": 630, "cacheRead": 512, "cacheWrite": 0,
//         "reasoning": 218, "totalTokens": 29788,
//         "cost": { ... }            ← OmO's own estimate; ignored, we price it
//       },
//       "timestamp": 1787873284870   ← ms epoch, preferred for bucketing
//     }
//   }
//
// Two deliberate differences from oh-my-pi:
//   1. The reasoning field is `reasoning`, not `reasoningTokens`.
//   2. Reasoning is a SUBSET of `output`, and `totalTokens` excludes it —
//      verified across a 2,586-message corpus where
//      input+output+cacheRead+cacheWrite === totalTokens for every row, and
//      `usage.cost` bills no separate reasoning component. So omo follows the
//      Codex convention: reasoning_output_tokens is informational and must not
//      be billed on top of output (see computeRowCost in lib/pricing/index.js).
//
// OmO is a router — the upstream model name is recorded per message and there
// is no global default (fallback: "omo-unknown").
//
// Path overrides are TokenTracker-only (TOKENTRACKER_OMO_AGENT_DIR /
// TOKENTRACKER_OMO_HOME / OMO_HOME). PI_CONFIG_DIR and PI_CODING_AGENT_DIR are
// deliberately NOT honored here: those belong to pi/omp, and routing them to a
// third provider would reintroduce the ambiguity decidePiCodingAgentDirOwner
// exists to resolve.
// ─────────────────────────────────────────────────────────────────────────────

function resolveOmoHome(env = process.env) {
  if (env.TOKENTRACKER_OMO_HOME) return expandHomePath(env.TOKENTRACKER_OMO_HOME, env);
  if (env.OMO_HOME) return expandHomePath(env.OMO_HOME, env);
  const home = env.HOME || require("node:os").homedir();
  if (process.platform === "win32") {
    return pickWin32ProviderPath({
      env,
      nativeValue: path.join(home, ".omo"),
      wslProviderDir: ".omo",
    });
  }
  return path.join(home, ".omo");
}

function resolveOmoAgentDir(env = process.env) {
  if (env.TOKENTRACKER_OMO_AGENT_DIR) {
    return expandHomePath(env.TOKENTRACKER_OMO_AGENT_DIR, env);
  }
  const omoHome = resolveOmoHome(env);
  return omoHome ? path.join(omoHome, "agent") : null;
}

function resolveOmoSessionFiles(env = process.env) {
  return collectPiStyleSessionFiles(resolveOmoAgentDir(env));
}

function resolveOmoSubagentFiles(env = process.env) {
  return collectPiStyleSubagentFiles(resolveOmoAgentDir(env));
}

function resolveOmoDefaultModel() {
  // OmO has no global default model setting; model is per-message.
  return "omo-unknown";
}

async function resolveOmoFileCwd(filePath) {
  return readPiStyleSessionCwd(filePath);
}

// ─────────────────────────────────────────────────────────────────────────────
// Kilo Code VS Code extension — passive reader for VS Code-family
// globalStorage/kilocode.kilo-code/tasks/<uuid>/ui_messages.json files.
//
// Each task folder contains a ui_messages.json (JSON array, not JSONL). Token
// usage records are messages where `say == "api_req_started"`; the `text`
// field is a JSON-stringified payload:
//
//   {
//     "apiProtocol":    "openai" | "anthropic" | ...,
//     "tokensIn":       28673,    // request input (already excludes cache)
//     "tokensOut":      31,       // completion
//     "cacheWrites":    0,
//     "cacheReads":     5120,
//     "cost":           0,
//     "usageMissing":   false,
//     "inferenceProvider": "Moonshot AI" | "minimax" | ...,
//   }
//
// We scan every supported VS Code-family install (Cursor, Code, CodeBuddy,
// Windsurf, …) under both Library/Application Support (macOS) and Linux/Win
// equivalents. Files are small (median ~30KB) and rewritten on each turn — we
// can't byte-tail them, so we read the whole file on every sync and dedupe by
// (taskId, ts). Per-file mtime caching skips unchanged files.
// ─────────────────────────────────────────────────────────────────────────────

function resolveKilocodeRoots(env = process.env) {
  if (typeof env.TOKENTRACKER_KILOCODE_ROOTS === "string" && env.TOKENTRACKER_KILOCODE_ROOTS.trim()) {
    // Use the host's PATH delimiter so a Windows drive colon stays intact.
    return env.TOKENTRACKER_KILOCODE_ROOTS.split(path.delimiter)
      .map((r) => r.trim())
      .filter(Boolean);
  }
  const home = env.HOME || require("node:os").homedir();
  const candidates = [];
  if (process.platform === "darwin") {
    const base = path.join(home, "Library", "Application Support");
    candidates.push(
      path.join(base, "Code"),
      path.join(base, "Code - Insiders"),
      path.join(base, "Cursor"),
      path.join(base, "CodeBuddy"),
      path.join(base, "Windsurf"),
      path.join(base, "VSCodium"),
      path.join(base, "Trae"),
      path.join(base, "Trae CN"),
    );
  } else if (process.platform === "win32") {
    const appData = env.APPDATA || path.join(home, "AppData", "Roaming");
    const nativeRoots = [
      path.join(appData, "Code"),
      path.join(appData, "Code - Insiders"),
      path.join(appData, "Cursor"),
      path.join(appData, "CodeBuddy"),
      path.join(appData, "Windsurf"),
      path.join(appData, "VSCodium"),
    ];
    const wslRoots = [];
    if (wsl.shouldProbeWsl(env)) {
      for (const ide of ["Code", "Code - Insiders", "Cursor", "CodeBuddy", "Windsurf", "VSCodium"]) {
        const wslDir = wsl.discoverWslHome(`.config/${ide}`, { env });
        if (wslDir) wslRoots.push(wslDir);
      }
    }
    const nativeCandidates = wsl.shouldProbeNative(env) ? nativeRoots : [];
    const mode = wsl.getWslMode(env);
    if (mode === "native-first" || mode === "native-only") {
      candidates.push(...nativeCandidates, ...wslRoots);
    } else {
      candidates.push(...wslRoots, ...nativeCandidates);
    }
  } else {
    const xdg = env.XDG_CONFIG_HOME || path.join(home, ".config");
    candidates.push(
      path.join(xdg, "Code"),
      path.join(xdg, "Code - Insiders"),
      path.join(xdg, "Cursor"),
      path.join(xdg, "CodeBuddy"),
      path.join(xdg, "Windsurf"),
      path.join(xdg, "VSCodium"),
    );
  }
  return candidates;
}

function resolveKilocodeTaskFiles(env = process.env) {
  const roots = resolveKilocodeRoots(env);
  const out = [];
  for (const root of roots) {
    const tasksDir = path.join(root, "User", "globalStorage", "kilocode.kilo-code", "tasks");
    if (!fssync.existsSync(tasksDir)) continue;
    let entries;
    try { entries = fssync.readdirSync(tasksDir); } catch { continue; }
    for (const taskUuid of entries) {
      const filePath = path.join(tasksDir, taskUuid, "ui_messages.json");
      if (!fssync.existsSync(filePath)) continue;
      out.push({ filePath, taskUuid, ide: path.basename(root) });
    }
  }
  out.sort((a, b) => a.filePath.localeCompare(b.filePath));
  return out;
}

// Kilo Code only persists the inference provider (e.g. "minimax",
// "Moonshot AI", "Stealth") in ui_messages.json — the actual model id is
// stored in workspace state but isn't attributed to individual turns and may
// change across sessions, so we cannot map a row back to a model id reliably.
// We surface the provider explicitly so the dashboard's Model column doesn't
// imply this is a model.
function normalizeKilocodeProviderToModel(providerName) {
  if (typeof providerName !== "string" || !providerName.trim()) return "provider:unknown";
  const slug = providerName
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "-")
    .replace(/[^a-z0-9._-]/g, "");
  // A slug consisting only of separators (dashes/dots/underscores) carries no
  // information — treat it as unknown.
  if (!slug || !/[a-z0-9]/.test(slug)) return "provider:unknown";
  return `provider:${slug}`;
}

// ─────────────────────────────────────────────────────────────────────────────
// Roo Code (rooveterinaryinc.roo-cline)
//
// Same Cline-derived ui_messages.json format as Kilo Code, but two real
// differences worth noting:
//
//   1. The model name is NOT in the per-turn payload (Roo Code only writes
//      provider via `apiProtocol`). It lives in a sibling
//      `api_conversation_history.json` inside `<environment_details>` blocks:
//
//          <environment_details>
//          <model>claude-3-7-sonnet-20250219</model>
//          </environment_details>
//
//      We read the most recent occurrence — Roo can switch models mid-task,
//      so the last-seen value is the most accurate attribution; if the file
//      or tag is missing we fall back to `protocol:<apiProtocol>` (e.g.
//      `protocol:anthropic`) and finally to "unknown".
//
//   2. Same multi-IDE root scan as Kilo Code (Cursor, Code, CodeBuddy, …) —
//      we reuse resolveKilocodeRoots so both parsers stay in sync when a new
//      VS Code fork ships.
// ─────────────────────────────────────────────────────────────────────────────

function resolveRoocodeTaskFiles(env = process.env) {
  const roots = resolveKilocodeRoots(env);
  const out = [];
  for (const root of roots) {
    const tasksDir = path.join(root, "User", "globalStorage", "rooveterinaryinc.roo-cline", "tasks");
    if (!fssync.existsSync(tasksDir)) continue;
    let entries;
    try { entries = fssync.readdirSync(tasksDir); } catch { continue; }
    for (const taskUuid of entries) {
      const filePath = path.join(tasksDir, taskUuid, "ui_messages.json");
      if (!fssync.existsSync(filePath)) continue;
      out.push({ filePath, taskUuid, ide: path.basename(root) });
    }
  }
  out.sort((a, b) => a.filePath.localeCompare(b.filePath));
  return out;
}

// Pull the most recent <model>…</model> from a Roo Code task's
// api_conversation_history.json (each Cline turn appends a fresh
// <environment_details> block). Returns null when the sibling file is
// missing, unreadable, or contains no tag. Bounded to first 1MB to avoid
// pathological history files starving sync.
function readRoocodeTaskModel(uiMessagesPath) {
  const historyPath = path.join(path.dirname(uiMessagesPath), "api_conversation_history.json");
  let raw;
  try { raw = fssync.readFileSync(historyPath, "utf8"); } catch { return null; }
  if (raw.length > 1_048_576) {
    // Naive `slice(raw.length - 1MB)` can split a `<environment_details>`
    // block mid-tag — e.g. the keep window starts at "...<mod" so the
    // regex finds nothing and we fall back to "unknown". Align the cut
    // to the first `<environment_details>` start in the keep window so
    // every retained tag is intact.
    const naive = raw.slice(raw.length - 1_048_576);
    const blockStart = naive.indexOf("<environment_details>");
    raw = blockStart >= 0 ? naive.slice(blockStart) : naive;
  }
  let lastModel = null;
  const re = /<model>\s*([^<\s][^<]*?)\s*<\/model>/g;
  let m;
  while ((m = re.exec(raw)) !== null) {
    const value = m[1].trim();
    if (value) lastModel = value;
  }
  return lastModel;
}

function normalizeRoocodeModel({ explicitModel, apiProtocol }) {
  const trimmed = typeof explicitModel === "string" ? explicitModel.trim() : "";
  if (trimmed) return trimmed;
  if (typeof apiProtocol === "string" && apiProtocol.trim()) {
    const slug = apiProtocol.trim().toLowerCase().replace(/[^a-z0-9._-]/g, "");
    if (slug) return `protocol:${slug}`;
  }
  return "unknown";
}

async function parseRoocodeIncremental({
  taskFiles,
  cursors,
  queuePath,
  onProgress,
  env,
} = {}) {
  await ensureDir(path.dirname(queuePath));
  const roocodeState =
    cursors.roocode && typeof cursors.roocode === "object" ? cursors.roocode : {};
  const seenIds = new Set(
    Array.isArray(roocodeState.seenIds) ? roocodeState.seenIds : [],
  );
  const fileOffsets =
    roocodeState.fileOffsets && typeof roocodeState.fileOffsets === "object"
      ? { ...roocodeState.fileOffsets }
      : {};

  const files = Array.isArray(taskFiles)
    ? taskFiles
    : resolveRoocodeTaskFiles(env || process.env);

  if (files.length === 0) {
    cursors.roocode = {
      ...roocodeState,
      seenIds: Array.from(seenIds),
      fileOffsets,
      updatedAt: new Date().toISOString(),
    };
    return { recordsProcessed: 0, eventsAggregated: 0, bucketsQueued: 0 };
  }

  const hourlyState = normalizeHourlyState(cursors?.hourly);
  const touchedBuckets = new Set();
  const cb = typeof onProgress === "function" ? onProgress : null;
  let recordsProcessed = 0;
  let eventsAggregated = 0;

  for (let fileIdx = 0; fileIdx < files.length; fileIdx++) {
    const entry = files[fileIdx];
    const { filePath, taskUuid } = entry;
    let stat;
    try { stat = fssync.statSync(filePath); } catch { continue; }

    const prevEntry = fileOffsets[filePath];
    if (
      prevEntry &&
      Number(prevEntry.size) === stat.size &&
      Number(prevEntry.mtimeMs) === stat.mtimeMs
    ) {
      continue;
    }

    let raw;
    try { raw = fssync.readFileSync(filePath, "utf8"); } catch { continue; }
    let data;
    try { data = JSON.parse(raw); } catch { continue; }
    if (!Array.isArray(data)) continue;

    // Read sibling history once per task — model can change mid-task but is
    // stable enough at this granularity that re-reading on every entry would
    // just burn IO. Task attribution at the bucket layer is hourly anyway.
    const taskModel = readRoocodeTaskModel(filePath);

    for (const msg of data) {
      if (!msg || typeof msg !== "object") continue;
      // Like Kilo Code, accept both api_req_started (live) and api_req_deleted
      // (user-removed turn whose tokens were already consumed).
      if (msg.say !== "api_req_started" && msg.say !== "api_req_deleted") continue;
      if (typeof msg.text !== "string" || !msg.text.startsWith("{")) continue;

      let payload;
      try { payload = JSON.parse(msg.text); } catch { continue; }
      if (!payload || typeof payload !== "object") continue;

      const ts = Number(msg.ts);
      if (!Number.isFinite(ts) || ts <= 0) continue;

      const dedupKey = `${taskUuid}:${ts}`;
      recordsProcessed++;
      if (seenIds.has(dedupKey)) continue;

      const tokensIn = toNonNegativeInt(payload.tokensIn);
      const tokensOut = toNonNegativeInt(payload.tokensOut);
      const cacheReads = toNonNegativeInt(payload.cacheReads);
      const cacheWrites = toNonNegativeInt(payload.cacheWrites);
      if (tokensIn === 0 && tokensOut === 0 && cacheReads === 0 && cacheWrites === 0) {
        // Cline-family extensions write `api_req_started` at request START
        // (zero tokens) and back-fill the SAME message in place (same ts)
        // once the request completes. Marking the zero placeholder as seen
        // would skip the back-filled tokens forever — a sync racing an
        // in-flight request silently under-counted that turn. Leave it
        // unseen; the file-level mtime gate re-evaluates it when the task
        // file is rewritten.
        continue;
      }

      const tsIso = new Date(ts).toISOString();
      const bucketStart = toUtcHalfHourStart(tsIso);
      if (!bucketStart) continue;

      const delta = {
        input_tokens: tokensIn,
        cached_input_tokens: cacheReads,
        cache_creation_input_tokens: cacheWrites,
        output_tokens: tokensOut,
        reasoning_output_tokens: 0,
        total_tokens: tokensIn + tokensOut + cacheReads + cacheWrites,
        conversation_count: 1,
      };

      const model = normalizeRoocodeModel({
        explicitModel: taskModel,
        apiProtocol: payload.apiProtocol,
      });
      const bucket = getHourlyBucket(hourlyState, "roocode", model, bucketStart);
      addTotals(bucket.totals, delta);
      touchedBuckets.add(bucketKey("roocode", model, bucketStart));
      seenIds.add(dedupKey);
      eventsAggregated++;
    }

    fileOffsets[filePath] = { size: stat.size, mtimeMs: stat.mtimeMs, ino: stat.ino };

    if (cb) {
      cb({
        index: fileIdx + 1,
        total: files.length,
        recordsProcessed,
        eventsAggregated,
        bucketsQueued: touchedBuckets.size,
      });
    }
  }

  const seenArr = Array.from(seenIds);
  const cappedSeen = seenArr.length > 50_000 ? seenArr.slice(seenArr.length - 50_000) : seenArr;

  const bucketsQueued = await enqueueTouchedBuckets({ queuePath, hourlyState, touchedBuckets });
  const updatedAt = new Date().toISOString();
  hourlyState.updatedAt = updatedAt;
  cursors.hourly = hourlyState;
  cursors.roocode = { ...roocodeState, seenIds: cappedSeen, fileOffsets, updatedAt };

  return { recordsProcessed, eventsAggregated, bucketsQueued };
}

// ─────────────────────────────────────────────────────────────────────────────
// Cline (Cline CLI v3 / desktop app — ~/.cline)
//
// Cline outgrew its VS Code extension home. The standalone CLI and desktop app
// keep sessions in Cline's own data dir instead of the extension's
// `globalStorage/saoudrizwan.claude-dev/tasks/<id>/ui_messages.json` layout
// that Roo Code and Kilo Code still fork and that we only read from IDE
// globalStorage:
//
//   <clineDir>/data/sessions/<session_id>/<session_id>.json           metadata
//   <clineDir>/data/sessions/<session_id>/<session_id>.messages.json  turns
//
// The messages file is `{ version, updated_at, agent, sessionId, origin,
// messages[], system_prompt }`. Each assistant turn carries:
//
//   ts:        epoch ms
//   modelInfo: { id, provider, family? }
//   metrics:   { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens,
//                reasoningTokenCount?, cost? }
//
// TOKEN SEMANTICS — why no field can be copied 1:1. Cline fills `metrics` with
// `usageDelta()`, which diffs AI SDK LanguageModelUsage totals, and those totals
// are INCLUSIVE:
//
//   inputTokens  = noCache + cacheRead + cacheWrite
//   outputTokens = text    + reasoning
//
// Cline's own legacy adapter spells out the input side —
// `tokensIn: inputTokens - cacheRead - cacheWrite` — so storing inputTokens as
// input_tokens while also storing cacheReadTokens as cached_input_tokens would
// bill the cached prefix twice (the Codex/every-code inflation CLAUDE.md warns
// about). Both cache buckets are subtracted here, and because reasoning sits
// inside outputTokens it is reported as a SUBSET: `pricing/index.js` lists
// `cline` in reasoningIncludedInOutput so it is never billed a second time.
//
// COUNTING MODEL. `metrics` is attached once, when the model call finishes
// (`usageDelta(usageBeforeModel, this.state.usage)` runs after the call), so a
// turn is either metrics-less — not counted, picked up by a later sync — or
// final. We still keep last-emitted totals per message and emit the positive
// difference: re-reading an unchanged file emits nothing, and if Cline ever
// back-fills a larger total onto a message we already counted, only the
// increase is added. The per-file mtime gate keeps the common re-read free.
// Ledgers are kept per transcript so a deleted teammate file can be pruned
// without affecting the rest of the session history.
// ────────────────────────────────────────────────────────────────────────────

const CLINE_MESSAGES_SUFFIX = ".messages.json";

// Cline's own resolution chain, each step overridable ahead of it so a snapshot
// can be pinned without touching the tool's environment:
//   CLINE_DIR              -> <clineDir>     (default ~/.cline)
//   CLINE_DATA_DIR         -> <dataDir>      (default <clineDir>/data)
//   CLINE_SESSION_DATA_DIR -> <sessionsDir>  (default <dataDir>/sessions)
function resolveClineSessionsDir(env = process.env, deps = {}) {
  const expand = deps.expandHomePath || expandHomePath;
  const nonEmpty = (value) => (typeof value === "string" && value.trim() ? value.trim() : null);

  const sessionsOverride =
    nonEmpty(env.TOKENTRACKER_CLINE_SESSIONS_DIR) || nonEmpty(env.CLINE_SESSION_DATA_DIR);
  if (sessionsOverride) return expand(sessionsOverride, env);

  const dataDir = nonEmpty(env.TOKENTRACKER_CLINE_DATA_DIR) || nonEmpty(env.CLINE_DATA_DIR);
  if (dataDir) return path.join(expand(dataDir, env), "sessions");

  const home = env.HOME || require("node:os").homedir();
  const clineDir = nonEmpty(env.TOKENTRACKER_CLINE_HOME) || nonEmpty(env.CLINE_DIR);
  return path.join(clineDir ? expand(clineDir, env) : path.join(home, ".cline"), "data", "sessions");
}

// Any explicit path override means the user pointed us at one install: skip the
// WSL probe entirely rather than unioning in a distro copy they did not ask for.
function clineSessionsDirIsOverridden(env = process.env) {
  return [
    env.TOKENTRACKER_CLINE_SESSIONS_DIR,
    env.TOKENTRACKER_CLINE_DATA_DIR,
    env.TOKENTRACKER_CLINE_HOME,
    env.CLINE_SESSION_DATA_DIR,
    env.CLINE_DATA_DIR,
    env.CLINE_DIR,
  ].some((value) => typeof value === "string" && value.trim());
}

// Scan native Windows and WSL installs according to the selected WSL mode.
function resolveClineSessionsDirs(env = process.env, deps = {}) {
  const platform = deps.platform || process.platform;
  const nativeDir = deps.nativeDir || resolveClineSessionsDir(env, deps);
  const single = (value) => (value ? [value] : []);
  if (clineSessionsDirIsOverridden(env) || platform !== "win32") return single(nativeDir);

  const existsSync = deps.existsSync || fssync.existsSync;
  let nativeValue = null;
  try {
    if (nativeDir && existsSync(nativeDir)) nativeValue = nativeDir;
  } catch (_error) {
    // A probe failure just means we cannot vouch for the native install.
  }

  const discoverWslHome = deps.discoverWslHome || wsl.discoverWslHome;
  const wslValue = wsl.shouldProbeWsl(env)
    ? discoverWslHome(".cline/data/sessions", { ...deps, env })
    : null;
  const resolved = wsl.resolveAllWin32Paths({ nativeValue, wslValue, env, platform });
  return [...new Set([resolved.native, resolved.wsl].filter(Boolean))];
}


function listClineSessionFiles(sessionsDir) {
  const result = scanClineSessionFiles(sessionsDir);
  if (result.error) throw result.error;
  return result.files;
}

// A root is complete only when every directory read needed to enumerate it
// succeeds. A missing root or session directory is an incomplete scan: it may
// be a transient filesystem or WSL gap, so callers must retain its ledger.
function scanClineSessionFiles(sessionsDir) {
  const out = [];
  if (typeof sessionsDir !== "string" || !sessionsDir) {
    return { files: out, complete: true, error: null };
  }
  let entries;
  try {
    entries = fssync.readdirSync(sessionsDir, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") {
      return { files: out, complete: false, error: null };
    }
    return { files: out, complete: false, error };
  }
  let complete = true;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const sessionDir = path.join(sessionsDir, entry.name);
    let artifacts;
    try {
      artifacts = fssync.readdirSync(sessionDir);
    } catch (error) {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") {
        complete = false;
        continue;
      }
      return { files: out, complete: false, error };
    }
    const transcripts = artifacts.filter((name) => name.endsWith(CLINE_MESSAGES_SUFFIX)).sort();
    if (transcripts.length === 0) continue;
    const metaName = `${entry.name}.json`;
    for (const messagesName of transcripts) {
      out.push({
        filePath: path.join(sessionDir, messagesName),
        sessionMetaPath: artifacts.includes(metaName) ? path.join(sessionDir, metaName) : null,
        sessionId: entry.name,
      });
    }
  }
  return { files: out, complete, error: null };
}

// Every `<home>/data/sessions/*/<session>.messages.json` transcript across the
// installs that own a Cline data dir.
function resolveClineSessionFiles(env = process.env, deps = {}) {
  const result = resolveClineSessionFilesWithStatus(env, deps);
  if (result.errors.length > 0) throw result.errors[0].error;
  return result.files;
}

function resolveClineSessionFilesWithStatus(env = process.env, deps = {}) {
  const out = [];
  const seen = new Set();
  const completedRoots = [];
  const errors = [];
  for (const sessionsDir of resolveClineSessionsDirs(env, deps)) {
    const result = scanClineSessionFiles(sessionsDir);
    for (const entry of result.files) {
      if (seen.has(entry.filePath)) continue;
      seen.add(entry.filePath);
      out.push(entry);
    }
    if (result.error) errors.push({ root: sessionsDir, error: result.error });
    else if (result.complete) completedRoots.push(sessionsDir);
  }
  out.sort((left, right) => left.filePath.localeCompare(right.filePath));
  return { files: out, completedRoots, errors };
}

// The session sidecar names the model the session started on. It is only a
// fallback: a turn's own `modelInfo.id` wins because Cline can switch models
// mid-session. Imported sessions also retain the source transcript's usage;
// the import timestamp lets us leave those already-counted turns to their
// original provider parser.
function readClineSessionMetadata(metaPath) {
  if (typeof metaPath !== "string" || !metaPath) return null;
  let parsed;
  try {
    parsed = JSON.parse(fssync.readFileSync(metaPath, "utf8"));
  } catch (_error) {
    return null;
  }
  const model = parsed && typeof parsed.model === "string" ? parsed.model.trim() : "";
  const importedAt = parsed?.metadata?.importedFrom?.importedAt;
  const importedAtMs = typeof importedAt === "string" ? Date.parse(importedAt) : NaN;
  return { model: model || null, importedAtMs: Number.isFinite(importedAtMs) ? importedAtMs : null };
}

function readClineSessionModel(metaPath) {
  return readClineSessionMetadata(metaPath)?.model || null;
}

function normalizeClineModel({ modelInfo, fallbackModel }) {
  const id = modelInfo && typeof modelInfo.id === "string" ? modelInfo.id.trim() : "";
  if (id) return id;
  const fallback = typeof fallbackModel === "string" ? fallbackModel.trim() : "";
  if (fallback) return fallback;
  // Mirrors Roo Code's `protocol:<x>`: surface the provider rather than a bare
  // "unknown" so the Model column does not imply a model id we never saw.
  const provider =
    modelInfo && typeof modelInfo.provider === "string"
      ? modelInfo.provider.trim().toLowerCase().replace(/[^a-z0-9._-]/g, "")
      : "";
  return provider ? `provider:${provider}` : DEFAULT_MODEL;
}

function clineMessageKey(message, index) {
  const id = message && typeof message.id === "string" ? message.id.trim() : "";
  // `id` is stable across in-place rewrites; ts is the fallback for a turn that
  // has not been assigned one.
  const timestamp = Number(message?.ts);
  return id || `ts:${Number.isFinite(timestamp) ? timestamp : 0}:${index}`;
}

async function parseClineIncremental({
  sessionFiles,
  scanCompleteRoots,
  cursors,
  queuePath,
  onProgress,
  env,
} = {}) {
  await ensureDir(path.dirname(queuePath));
  const clineState = cursors.cline && typeof cursors.cline === "object" ? { ...cursors.cline } : {};
  const legacyMessageTotals =
    clineState.messageTotals && typeof clineState.messageTotals === "object"
      ? { ...clineState.messageTotals }
      : {};
  const messageTotalsByFile =
    clineState.messageTotalsByFile && typeof clineState.messageTotalsByFile === "object"
      ? { ...clineState.messageTotalsByFile }
      : {};
  const fileOffsets =
    clineState.fileOffsets && typeof clineState.fileOffsets === "object"
      ? { ...clineState.fileOffsets }
      : {};

  let files;
  let discoveredRoots = null;
  if (Array.isArray(sessionFiles)) {
    files = sessionFiles;
  } else {
    const scan = resolveClineSessionFilesWithStatus(env || process.env);
    files = scan.files;
    discoveredRoots = scan.completedRoots;
  }
  // Only files with old offsets were counted before teammate support. Migrate
  // them before the unchanged-file gate, including the old renamed-root fallback.
  const legacyFilesBySession = new Map();
  for (const filePath of Object.keys(fileOffsets)) {
    const sessionId = path.basename(path.dirname(filePath));
    legacyFilesBySession.set(sessionId, filePath);
  }
  for (const [legacyKey, totals] of Object.entries(legacyMessageTotals)) {
    const separator = legacyKey.indexOf(":");
    const filePath = legacyFilesBySession.get(legacyKey.slice(0, separator));
    if (!filePath || clineState.messageTotalsByFile?.[filePath]) continue;
    const ledger = messageTotalsByFile[filePath] ||= Object.create(null);
    ledger[legacyKey.slice(separator + 1)] = totals;
  }
  delete clineState.messageTotals;

  const activeFilePaths = new Set(files.map((entry) => entry.filePath));
  const completedRoots = Array.isArray(scanCompleteRoots)
    ? new Set(scanCompleteRoots)
    : discoveredRoots
      ? new Set(discoveredRoots)
      : null;
  for (const filePath of new Set([...Object.keys(fileOffsets), ...Object.keys(messageTotalsByFile)])) {
    if (activeFilePaths.has(filePath)) continue;
    if (
      completedRoots &&
      !completedRoots.has(path.dirname(path.dirname(filePath)))
    ) {
      continue;
    }
    try {
      // A failed directory scan must not discard dedup state for existing files.
      fssync.statSync(filePath);
    } catch (error) {
      if (error.code !== "ENOENT" && error.code !== "ENOTDIR") continue;
      delete fileOffsets[filePath];
      delete messageTotalsByFile[filePath];
    }
  }

  if (files.length === 0) {
    cursors.cline = {
      ...clineState,
      messageTotalsByFile,
      fileOffsets,
      updatedAt: new Date().toISOString(),
    };
    return { recordsProcessed: 0, eventsAggregated: 0, bucketsQueued: 0 };
  }

  const hourlyState = normalizeHourlyState(cursors?.hourly);
  // Enqueue also updates sibling buckets' alignment and queued keys. Isolate
  // Cline buckets until the append succeeds, keeping other sources untouched.
  for (const [key, bucket] of Object.entries(hourlyState.buckets)) {
    if (parseBucketKey(key).source === "cline" && bucket) {
      hourlyState.buckets[key] = { ...bucket, totals: { ...bucket.totals } };
    }
  }
  hourlyState.groupQueued = { ...hourlyState.groupQueued };
  const touchedBuckets = new Set();
  const cb = typeof onProgress === "function" ? onProgress : null;
  let recordsProcessed = 0;
  let eventsAggregated = 0;

  for (let fileIdx = 0; fileIdx < files.length; fileIdx++) {
    const entry = files[fileIdx];
    const { filePath } = entry;
    try {
      let stat;
      let raw;
      let fd;
      try {
        // Check and read the same open file even if Cline replaces its path.
        fd = fssync.openSync(filePath, "r");
        stat = fssync.fstatSync(fd, { bigint: true });
        if (!stat.isFile()) continue;
        const prevEntry = fileOffsets[filePath];
        if (
          prevEntry &&
          prevEntry.size === stat.size.toString() &&
          prevEntry.mtimeNs === stat.mtimeNs.toString() &&
          prevEntry.dev === stat.dev.toString() &&
          prevEntry.ino === stat.ino.toString()
        ) {
          continue;
        }
        raw = fssync.readFileSync(fd, "utf8");
      } catch (_error) {
        continue;
      } finally {
        if (fd !== undefined) fssync.closeSync(fd);
      }
      let data;
      try {
        data = JSON.parse(raw);
      } catch (_error) {
        continue;
      }
      const messages = Array.isArray(data)
        ? data
        : Array.isArray(data?.messages)
          ? data.messages
          : null;
      if (!messages) continue;

      const messageTotals = Object.assign(Object.create(null), messageTotalsByFile[filePath]);
      messageTotalsByFile[filePath] = messageTotals;
      const sessionMetadata = readClineSessionMetadata(entry.sessionMetaPath);
      const fallbackModel = sessionMetadata?.model || null;
      const importedAtMs = sessionMetadata?.importedAtMs ?? null;

      for (let msgIdx = 0; msgIdx < messages.length; msgIdx++) {
        const msg = messages[msgIdx];
        if (!msg || typeof msg !== "object") continue;
        if (msg.role !== "assistant") continue;
        const metrics = msg.metrics;
        if (!metrics || typeof metrics !== "object") continue;

        const ts = Number(msg.ts);
        if (!Number.isFinite(ts) || ts <= 0) continue;
        if (importedAtMs !== null && ts <= importedAtMs) continue;

        // Cline's `inputTokens` already contains both cache buckets, so only the
        // non-cached remainder is billable input. See the header comment.
        const cacheRead = toNonNegativeInt(metrics.cacheReadTokens);
        const cacheWrite = toNonNegativeInt(metrics.cacheWriteTokens);
        const inclusiveInput = toNonNegativeInt(metrics.inputTokens);
        const inputTokens = Math.max(0, inclusiveInput - cacheRead - cacheWrite);
        // Reasoning is a subset of outputTokens; it is reported, never added to
        // total_tokens and never billed on top of output.
        const outputTokens = toNonNegativeInt(metrics.outputTokens);
        const reasoningTokens = toNonNegativeInt(metrics.reasoningTokenCount);
        const cost = toNonNegativeNumber(metrics.cost);
        const totalTokens = inputTokens + cacheRead + cacheWrite + outputTokens;

        recordsProcessed++;

        const key = clineMessageKey(msg, msgIdx);
        const timestampKey = `ts:${Number.isFinite(ts) ? ts : 0}:${msgIdx}`;
        const legacyTimestampKey = `ts:${Number.isFinite(ts) ? ts : 0}`;
        const previous =
          messageTotals[key] ?? messageTotals[timestampKey] ?? messageTotals[legacyTimestampKey];
        if (previous !== undefined) {
          if (messageTotals[key] === undefined) messageTotals[key] = previous;
          if (key !== timestampKey) delete messageTotals[timestampKey];
          if (key !== legacyTimestampKey) delete messageTotals[legacyTimestampKey];
        }
        // A turn with no usage yet is left unrecorded so a later sync counts it
        // in full rather than latching the placeholder.
        if (totalTokens === 0 && reasoningTokens === 0 && cost === 0) continue;

        const deltaInput = Math.max(0, inputTokens - (Number(previous?.input) || 0));
        const deltaCached = Math.max(0, cacheRead - (Number(previous?.cached_input) || 0));
        const deltaCreation = Math.max(0, cacheWrite - (Number(previous?.cache_creation) || 0));
        const deltaOutput = Math.max(0, outputTokens - (Number(previous?.output) || 0));
        const deltaReasoning = Math.max(0, reasoningTokens - (Number(previous?.reasoning) || 0));
        const deltaCost = Math.max(0, cost - (Number(previous?.cost) || 0));
        const deltaTotal = deltaInput + deltaCached + deltaCreation + deltaOutput;
        if (deltaTotal === 0 && deltaReasoning === 0 && deltaCost === 0) continue;

        const bucketStart = toUtcHalfHourStart(new Date(ts).toISOString());
        if (!bucketStart) continue;

        const model = normalizeClineModel({ modelInfo: msg.modelInfo, fallbackModel });
        const bucket = getHourlyBucket(hourlyState, "cline", model, bucketStart);
        addTotals(bucket.totals, {
          input_tokens: deltaInput,
          cached_input_tokens: deltaCached,
          cache_creation_input_tokens: deltaCreation,
          output_tokens: deltaOutput,
          reasoning_output_tokens: deltaReasoning,
          total_tokens: deltaTotal,
          total_cost_usd: deltaCost,
          conversation_count: previous ? 0 : 1,
        });
        touchedBuckets.add(bucketKey("cline", model, bucketStart));

        messageTotals[key] = {
          input: inputTokens,
          cached_input: cacheRead,
          cache_creation: cacheWrite,
          output: outputTokens,
          reasoning: reasoningTokens,
          cost,
        };
        eventsAggregated++;
      }

      // Strings retain large file IDs and nanosecond times through cursor JSON.
      fileOffsets[filePath] = {
        size: stat.size.toString(),
        mtimeNs: stat.mtimeNs.toString(),
        dev: stat.dev.toString(),
        ino: stat.ino.toString(),
      };
    } finally {
      // One tick per discovered transcript — including ones skipped as
      // unchanged or dropped as unreadable — so the sync progress bar always
      // reaches its total instead of stalling on the first skip.
      if (cb) {
        cb({
          index: fileIdx + 1,
          total: files.length,
          recordsProcessed,
          eventsAggregated,
          bucketsQueued: touchedBuckets.size,
        });
      }
    }
  }

  const bucketsQueued = await enqueueTouchedBuckets({ queuePath, hourlyState, touchedBuckets });
  const updatedAt = new Date().toISOString();
  hourlyState.updatedAt = updatedAt;
  cursors.hourly = hourlyState;
  cursors.cline = { ...clineState, messageTotalsByFile, fileOffsets, updatedAt };

  return { recordsProcessed, eventsAggregated, bucketsQueued };
}

// ─────────────────────────────────────────────────────────────────────────────
// Zed Agent (all model providers — hosted "zed.dev" and bring-your-own alike)
//
// Data: SQLite at
//   macOS:    ~/Library/Application Support/Zed/threads/threads.db
//   Linux:    $XDG_DATA_HOME/zed/threads/threads.db (defaults to ~/.local/share)
//   Windows:  %LOCALAPPDATA%\Zed\threads\threads.db
//
// `threads` table stores one row per thread with a BLOB `data` column —
// either raw JSON or zstd-compressed JSON (governed by `data_type`). Each
// thread's JSON carries `cumulative_token_usage` and/or
// `request_token_usage` (a map or array of per-request usages with
// input_tokens / output_tokens / cache_read_input_tokens /
// cache_creation_input_tokens).
//
// Threads grow over multiple turns — the row is rewritten with a larger
// cumulative on every send, so naive dedup-by-id would freeze our count at
// whatever the thread looked like the first time we saw it. We mirror the
// antigravity cumulative-delta pattern: keep last-seen totals per thread in
// `cursors.zed.threadTotals`, emit (current - previous) on each sync.
//
// Providers already reported by a dedicated parser are skipped to avoid
// double-counting (see ZED_DOUBLE_COUNTED_PROVIDERS — empty today). Model names
// are normalized for pricing in the matcher (normalizeZedModel), not here, so
// the real Zed model name is preserved for display.
// ─────────────────────────────────────────────────────────────────────────────

// Providers whose usage is ALSO captured by a dedicated TokenTracker parser, so
// counting them via the Zed thread store would double-count. Zed's native model
// providers (zed.dev, copilot_chat, openai*, anthropic, google, ollama,
// lmstudio, …) do NOT overlap: e.g. Zed's copilot_chat talks to the Copilot API
// directly and never writes ~/.copilot/otel, which is what the Copilot parser
// reads. The set is therefore empty today; it's the extension point if Zed ever
// persists external-ACP-agent usage (Claude Code / Codex run inside Zed) into
// threads.db with a recognizable provider id.
const ZED_DOUBLE_COUNTED_PROVIDERS = new Set();
const MAX_ZED_THREAD_JSON_BYTES = 32 * 1024 * 1024;

function resolveZedDbPath(env = process.env) {
  if (typeof env.TOKENTRACKER_ZED_DB === "string" && env.TOKENTRACKER_ZED_DB.trim()) {
    return env.TOKENTRACKER_ZED_DB.trim();
  }
  const home = env.HOME || require("node:os").homedir();
  if (process.platform === "darwin") {
    return path.join(home, "Library", "Application Support", "Zed", "threads", "threads.db");
  }
  if (process.platform === "win32") {
    const local = env.LOCALAPPDATA || path.join(home, "AppData", "Local");
    const native = path.join(local, "Zed", "threads", "threads.db");
    const wslThreadsDir = wsl.shouldProbeWsl(env) ? wsl.discoverWslHome(".local/share/zed/threads", { env }) : null;
    const wslDbPath = wslThreadsDir && fssync.existsSync(path.join(wslThreadsDir, "threads.db"))
      ? path.join(wslThreadsDir, "threads.db") : null;
    const paths = resolveInstallPaths({ nativeValue: native, wslValue: wslDbPath }, env);
    const picked = paths.native || paths.wsl;
    if (picked) return picked;
    const mode = wsl.getWslMode(env);
    return mode === "wsl-only" || mode === "native-only" ? null : native;
  }
  const xdg = env.XDG_DATA_HOME || path.join(home, ".local", "share");
  return path.join(xdg, "zed", "threads", "threads.db");
}

// Decode a row's BLOB payload into UTF-8 JSON text. Zed marks zstd-compressed
// blobs with data_type="zstd"; older / smaller threads use data_type="json"
// and store the bytes verbatim. Node 24+ has native zstd; Node 20 needs the
// @mongodb-js/zstd fallback. Cap decoded size to mirror tokscale's safety net.
async function decodeZedThreadBlob({ dataType, data }) {
  const type = (dataType || "").trim().toLowerCase();
  if (type === "json") {
    if (data.length > MAX_ZED_THREAD_JSON_BYTES) {
      throw new Error(`json blob exceeds ${MAX_ZED_THREAD_JSON_BYTES} bytes`);
    }
    return data.toString("utf8");
  }
  if (type === "zstd") {
    const zlib = require("node:zlib");
    const out =
      typeof zlib.zstdDecompressSync === "function"
        ? zlib.zstdDecompressSync(data)
        : Buffer.from(await require("@mongodb-js/zstd").decompress(data));
    if (out.length > MAX_ZED_THREAD_JSON_BYTES) {
      throw new Error(`decoded zstd blob exceeds ${MAX_ZED_THREAD_JSON_BYTES} bytes`);
    }
    return out.toString("utf8");
  }
  throw new Error(`unsupported data_type: ${dataType}`);
}

// Pull the 4-tuple (input/output/cache_read/cache_write) out of one Zed
// TokenUsage shape. Zed stores integers but some historical rows used
// strings — match tokscale's permissive coercion.
function readZedUsage(value) {
  if (!value || typeof value !== "object") return null;
  const coerce = (v) => {
    if (typeof v === "number") return Math.max(0, Math.floor(v));
    if (typeof v === "string") {
      const n = Number.parseInt(v, 10);
      return Number.isFinite(n) && n > 0 ? n : 0;
    }
    return 0;
  };
  return {
    input: coerce(value.input_tokens),
    output: coerce(value.output_tokens),
    cache_read: coerce(value.cache_read_input_tokens),
    cache_write: coerce(value.cache_creation_input_tokens),
  };
}

function sumZedRequestUsage(value) {
  const total = { input: 0, output: 0, cache_read: 0, cache_write: 0 };
  if (!value) return total;
  const iter =
    Array.isArray(value)
      ? value
      : typeof value === "object"
      ? Object.values(value)
      : [];
  for (const entry of iter) {
    const u = readZedUsage(entry);
    if (!u) continue;
    total.input += u.input;
    total.output += u.output;
    total.cache_read += u.cache_read;
    total.cache_write += u.cache_write;
  }
  return total;
}

// Extract token totals from a parsed Zed thread object. Prefer summed
// request_token_usage (per-turn breakdown) and fall back to
// cumulative_token_usage when the per-turn map is empty.
function extractZedTotals(thread) {
  if (!thread || thread.imported === true) return null;
  const model = thread.model;
  if (!model || typeof model !== "object") return null;
  const provider = typeof model.provider === "string" ? model.provider.trim() : "";
  // Count usage for ALL providers — Zed-hosted (zed.dev) and bring-your-own
  // (copilot_chat, openai-subscribed, anthropic, lmstudio, …) alike. Only skip
  // providers whose usage a dedicated parser already reports (see
  // ZED_DOUBLE_COUNTED_PROVIDERS).
  if (provider && ZED_DOUBLE_COUNTED_PROVIDERS.has(provider.toLowerCase())) return null;
  const modelId = typeof model.model === "string" ? model.model.trim() : "";
  if (!modelId) return null;

  const request = sumZedRequestUsage(thread.request_token_usage);
  if (request.input + request.output + request.cache_read + request.cache_write > 0) {
    return { totals: request, model: modelId };
  }
  const cumulative = readZedUsage(thread.cumulative_token_usage);
  if (
    cumulative &&
    cumulative.input + cumulative.output + cumulative.cache_read + cumulative.cache_write > 0
  ) {
    return { totals: cumulative, model: modelId };
  }
  return null;
}

// Build a SELECT that only references columns we know exist — Zed has shipped
// several `threads` schemas; older versions may omit created_at /
// folder_paths. We dynamically detect via PRAGMA so the query never fails on
// a missing column.
function buildZedThreadsQuery(dbPath, cursorUpdatedAt, sqliteOptions = {}) {
  const pragmaRows = readSqliteJsonRows(dbPath, "PRAGMA table_info(threads)", {
    label: "Zed",
    maxBuffer: 4 * 1024 * 1024,
    timeout: 10_000,
    ...sqliteOptions,
  });
  const columns = new Set(
    pragmaRows
      .map((row) => row?.name)
      .filter(Boolean),
  );
  const optional = (col) => (columns.has(col) ? col : `NULL AS ${col}`);
  // Incremental: only fetch threads updated after the last sync watermark.
  // Without this we'd zstd-decode every thread on every sync (~250MB for a
  // 5k-thread DB on every menu-bar tick). Empty cursor → full scan (first
  // sync). updated_at is stored as ISO 8601 text, so lexical comparison ==
  // chronological comparison.
  const escaped = typeof cursorUpdatedAt === "string" && cursorUpdatedAt
    ? cursorUpdatedAt.replace(/'/g, "''")
    : null;
  const where = escaped ? ` WHERE updated_at > '${escaped}'` : "";
  return `SELECT id, updated_at, ${optional("created_at")}, data_type, hex(data) AS data_hex FROM threads${where}`;
}

function readZedThreadRowsFromSqlite(dbPath, cursorUpdatedAt, sqliteOptions = {}) {
  const query = buildZedThreadsQuery(dbPath, cursorUpdatedAt, sqliteOptions);
  return readSqliteJsonRows(dbPath, query, {
    label: "Zed",
    maxBuffer: 256 * 1024 * 1024,
    timeout: 60_000,
    ...sqliteOptions,
  });
}

async function parseZedIncremental({
  dbPath,
  cursors,
  queuePath,
  onProgress,
  env,
  sqliteOptions,
} = {}) {
  await ensureDir(path.dirname(queuePath));
  const resolvedDb = dbPath || resolveZedDbPath(env || process.env);
  if (!resolvedDb) {
    cursors.zed = { ...cursors.zed, updatedAt: new Date().toISOString() };
    return { recordsProcessed: 0, eventsAggregated: 0, bucketsQueued: 0 };
  }
  const zedState =
    cursors.zed && typeof cursors.zed === "object" ? cursors.zed : {};
  const threadTotals =
    zedState.threadTotals && typeof zedState.threadTotals === "object"
      ? { ...zedState.threadTotals }
      : {};
  const cursorUpdatedAt = typeof zedState.lastUpdatedAt === "string" ? zedState.lastUpdatedAt : null;
  const cursorDbMtime = Number.isFinite(zedState.lastDbMtimeMs) ? zedState.lastDbMtimeMs : 0;

  // mtime short-circuit: if the SQLite file hasn't been touched since the
  // last sync there's nothing to read — skip the ~250MB copyFile + zstd
  // round-trip entirely. We still re-stat on the next call, so a Zed write
  // is picked up within one sync interval.
  let currentMtime = 0;
  try {
    currentMtime = fssync.statSync(resolvedDb).mtimeMs;
  } catch (e) {
    if (e && e.code === "ENOENT") {
      cursors.zed = { ...zedState, threadTotals, updatedAt: new Date().toISOString() };
      return { recordsProcessed: 0, eventsAggregated: 0, bucketsQueued: 0 };
    }
    throw e;
  }
  if (currentMtime > 0 && currentMtime === cursorDbMtime) {
    cursors.zed = { ...zedState, threadTotals, updatedAt: new Date().toISOString() };
    return { recordsProcessed: 0, eventsAggregated: 0, bucketsQueued: 0 };
  }

  // Snapshot via the shared helper so we get WAL/SHM/journal sidecar copies
  // too. Without sidecars, an active Zed write that's still in the WAL
  // would be missed (the .db has older pages until checkpoint).
  const snap = snapshotSqliteDb(resolvedDb);
  let rows = [];
  try {
    rows = readZedThreadRowsFromSqlite(snap.path, cursorUpdatedAt, sqliteOptions);
  } finally {
    snap.cleanup();
  }

  if (rows.length === 0) {
    cursors.zed = { ...zedState, threadTotals, updatedAt: new Date().toISOString() };
    return { recordsProcessed: 0, eventsAggregated: 0, bucketsQueued: 0 };
  }

  const hourlyState = normalizeHourlyState(cursors?.hourly);
  const touchedBuckets = new Set();
  const cb = typeof onProgress === "function" ? onProgress : null;
  let recordsProcessed = 0;
  let eventsAggregated = 0;

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    recordsProcessed++;
    if (!row || typeof row.id !== "string" || !row.data_hex) continue;

    let blob;
    try { blob = Buffer.from(row.data_hex, "hex"); } catch { continue; }

    let jsonText;
    try { jsonText = await decodeZedThreadBlob({ dataType: row.data_type, data: blob }); }
    catch { continue; }

    let thread;
    try { thread = JSON.parse(jsonText); } catch { continue; }

    const extracted = extractZedTotals(thread);
    if (!extracted) continue;

    const prev = threadTotals[row.id] || { input: 0, output: 0, cache_read: 0, cache_write: 0 };
    const curr = extracted.totals;
    const prevSum = prev.input + prev.output + prev.cache_read + prev.cache_write;
    const currSum = curr.input + curr.output + curr.cache_read + curr.cache_write;
    // Detect cumulative reset: a thread can be re-created with the same id
    // but lower totals (rare — Zed may purge & rewrite on import/export).
    // Naive `Math.max(0, curr - prev)` would clamp the delta to 0 and quietly
    // update the cursor to the smaller `curr`, so the next sync sees growth
    // from the reset and re-counts everything since. Treat reset as a
    // fresh-start emit of `curr`.
    const isReset = currSum > 0 && currSum < prevSum;
    const delta = isReset
      ? { ...curr }
      : {
          input: Math.max(0, curr.input - prev.input),
          output: Math.max(0, curr.output - prev.output),
          cache_read: Math.max(0, curr.cache_read - prev.cache_read),
          cache_write: Math.max(0, curr.cache_write - prev.cache_write),
        };
    const totalDelta = delta.input + delta.output + delta.cache_read + delta.cache_write;
    if (totalDelta <= 0) {
      if (
        curr.input !== prev.input ||
        curr.output !== prev.output ||
        curr.cache_read !== prev.cache_read ||
        curr.cache_write !== prev.cache_write
      ) {
        threadTotals[row.id] = curr;
      }
      continue;
    }

    const tsIso =
      (typeof row.updated_at === "string" && row.updated_at) ||
      (typeof row.created_at === "string" && row.created_at) ||
      (typeof thread.updated_at === "string" && thread.updated_at) ||
      new Date().toISOString();
    const bucketStart = toUtcHalfHourStart(tsIso);
    if (!bucketStart) continue;

    const bucketDelta = {
      input_tokens: delta.input,
      cached_input_tokens: delta.cache_read,
      cache_creation_input_tokens: delta.cache_write,
      output_tokens: delta.output,
      reasoning_output_tokens: 0,
      total_tokens: totalDelta,
      conversation_count: 1,
    };

    const bucket = getHourlyBucket(hourlyState, "zed", extracted.model, bucketStart);
    addTotals(bucket.totals, bucketDelta);
    touchedBuckets.add(bucketKey("zed", extracted.model, bucketStart));
    threadTotals[row.id] = curr;
    eventsAggregated++;

    if (cb) {
      cb({
        index: i + 1,
        total: rows.length,
        recordsProcessed,
        eventsAggregated,
        bucketsQueued: touchedBuckets.size,
      });
    }
  }

  // Compute nextCursor BEFORE the 10k cap. If we capped first, a low-volume
  // zed.dev thread evicted in the cap step would no longer be in
  // threadTotals, so its updated_at would not advance the cursor — and the
  // next sync's WHERE filter would re-read & re-decode the same blob forever.
  // We record everything we touched this run regardless of post-cap eviction.
  let nextCursor = cursorUpdatedAt;
  for (const r of rows) {
    if (
      typeof r.updated_at === "string" &&
      threadTotals[r.id] !== undefined &&
      (nextCursor == null || r.updated_at > nextCursor)
    ) {
      nextCursor = r.updated_at;
    }
  }

  const entries = Object.entries(threadTotals);
  if (entries.length > 10_000) {
    entries.sort((a, b) => {
      const ta = a[1].input + a[1].output + a[1].cache_read + a[1].cache_write;
      const tb = b[1].input + b[1].output + b[1].cache_read + b[1].cache_write;
      return tb - ta;
    });
    const capped = Object.fromEntries(entries.slice(0, 10_000));
    for (const k of Object.keys(threadTotals)) delete threadTotals[k];
    Object.assign(threadTotals, capped);
  }

  const bucketsQueued = await enqueueTouchedBuckets({ queuePath, hourlyState, touchedBuckets });
  const updatedAt = new Date().toISOString();
  hourlyState.updatedAt = updatedAt;
  cursors.hourly = hourlyState;
  cursors.zed = {
    ...zedState,
    threadTotals,
    lastUpdatedAt: nextCursor,
    lastDbMtimeMs: currentMtime,
    updatedAt,
  };

  return { recordsProcessed, eventsAggregated, bucketsQueued };
}

// ─────────────────────────────────────────────────────────────────────────────
// LM Studio
//
// Data: pretty-printed OpenAI-compatible final responses beneath
// `~/.lmstudio/server-logs/`. The reader recognizes both Chat Completions and
// Responses API usage shapes. It scans only response identity, model, timestamp,
// and the balanced `usage` object; prompt and response bodies are never parsed
// or persisted.
// ─────────────────────────────────────────────────────────────────────────────

const LMSTUDIO_SOURCE = "lmstudio";
const LMSTUDIO_WINDOW_BYTES = 8 * 1024 * 1024;
const LMSTUDIO_CHUNK_BYTES = 64 * 1024;
const LMSTUDIO_IDENTITY_OVERLAP_BYTES = 512;
const LMSTUDIO_MESSAGE_LIMIT = 10_000;
const LMSTUDIO_USAGE_MARKER = Buffer.from('"usage"');

function resolveLmstudioHome(env = process.env) {
  const override = typeof env.TOKENTRACKER_LMSTUDIO_HOME === "string"
    ? env.TOKENTRACKER_LMSTUDIO_HOME.trim()
    : "";
  if (override) return path.resolve(override);
  const nativeHome = typeof env.LM_STUDIO_HOME === "string"
    ? env.LM_STUDIO_HOME.trim()
    : "";
  if (nativeHome) return path.resolve(nativeHome);
  return path.join(env.HOME || env.USERPROFILE || os.homedir(), ".lmstudio");
}

async function resolveLmstudioLogFiles(env = process.env) {
  const root = path.join(resolveLmstudioHome(env), "server-logs");
  const files = [];
  const pending = [root];
  while (pending.length > 0) {
    const dir = pending.pop();
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch (_e) {
      continue;
    }
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) pending.push(fullPath);
      else if (entry.isFile() && entry.name.toLowerCase().endsWith(".log")) files.push(fullPath);
    }
  }
  return files.sort((a, b) => a.localeCompare(b));
}

function skipLmstudioWhitespace(buffer, index) {
  while (index < buffer.length && /\s/.test(String.fromCharCode(buffer[index]))) index += 1;
  return index;
}

function scanLmstudioUsageObjectStart(buffer, from = 0) {
  let cursor = Math.max(0, from);
  while (cursor < buffer.length) {
    const marker = buffer.indexOf(LMSTUDIO_USAGE_MARKER, cursor);
    if (marker < 0) break;
    cursor = marker + LMSTUDIO_USAGE_MARKER.length;
    if (marker > 0 && buffer[marker - 1] === 0x5c) continue;
    const colon = skipLmstudioWhitespace(buffer, cursor);
    if (colon >= buffer.length) return { found: null, certainTo: marker };
    if (buffer[colon] !== 0x3a) continue;
    const brace = skipLmstudioWhitespace(buffer, colon + 1);
    if (brace >= buffer.length) return { found: null, certainTo: marker };
    if (buffer[brace] === 0x7b) return { found: { marker, objectStart: brace }, certainTo: marker };
  }
  return {
    found: null,
    certainTo: Math.max(0, buffer.length - Math.max(0, LMSTUDIO_USAGE_MARKER.length - 1)),
  };
}

function lmstudioBalancedObjectEnd(buffer, start) {
  if (buffer[start] !== 0x7b) return -1;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < buffer.length; index++) {
    const byte = buffer[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (byte === 0x5c) escaped = true;
      else if (byte === 0x22) inString = false;
      continue;
    }
    if (byte === 0x22) inString = true;
    else if (byte === 0x7b) depth += 1;
    else if (byte === 0x7d) {
      depth -= 1;
      if (depth === 0) return index + 1;
    }
  }
  return -1;
}

function lmstudioJsonStringEnd(buffer, start) {
  if (buffer[start] !== 0x22) return -1;
  let escaped = false;
  for (let index = start + 1; index < buffer.length; index++) {
    const byte = buffer[index];
    if (escaped) escaped = false;
    else if (byte === 0x5c) escaped = true;
    else if (byte === 0x22) return index + 1;
  }
  return -1;
}

function lastLmstudioJsonStringField(buffer, field) {
  const markerBuffer = Buffer.from(`"${field}"`);
  let cursor = 0;
  let found = null;
  while (cursor < buffer.length) {
    const index = buffer.indexOf(markerBuffer, cursor);
    if (index < 0) break;
    cursor = index + markerBuffer.length;
    if (index > 0 && buffer[index - 1] === 0x5c) continue;
    let valueStart = skipLmstudioWhitespace(buffer, cursor);
    if (buffer[valueStart] !== 0x3a) continue;
    valueStart = skipLmstudioWhitespace(buffer, valueStart + 1);
    const valueEnd = lmstudioJsonStringEnd(buffer, valueStart);
    if (valueEnd < 0) continue;
    try {
      const value = JSON.parse(buffer.subarray(valueStart, valueEnd).toString("utf8"));
      if (typeof value === "string") found = value;
    } catch (_e) { }
  }
  return found;
}

function lastLmstudioTimestamp(buffer) {
  const text = buffer.toString("utf8");
  let timestamp = null;
  for (const rawLine of text.split("\n")) {
    const line = rawLine.startsWith("\r") ? rawLine.slice(1) : rawLine;
    const match = /^\[(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})\]\[/.exec(line);
    if (!match) continue;
    const date = new Date(
      Number(match[1]),
      Number(match[2]) - 1,
      Number(match[3]),
      Number(match[4]),
      Number(match[5]),
      Number(match[6]),
    );
    if (!Number.isNaN(date.getTime())) timestamp = date.getTime();
  }
  return timestamp;
}

function normalizeLocalStudioTokens(usage) {
  if (!usage || typeof usage !== "object") return null;
  const prompt = toNonNegativeInt(
    usage.prompt_tokens ?? usage.promptTokens ?? usage.input_tokens ?? usage.inputTokens,
  );
  const completion = toNonNegativeInt(
    usage.completion_tokens ?? usage.completionTokens ?? usage.output_tokens ?? usage.outputTokens,
  );
  const total = Math.max(
    toNonNegativeInt(usage.total_tokens ?? usage.totalTokens),
    prompt + completion,
  );
  if (total <= 0) return null;
  const promptDetails = usage.prompt_tokens_details
    || usage.input_tokens_details
    || usage.inputTokensDetails
    || {};
  const outputDetails = usage.completion_tokens_details
    || usage.output_tokens_details
    || usage.completionTokensDetails
    || usage.outputTokensDetails
    || {};
  const cacheRead = Math.min(
    prompt,
    Math.max(
      toNonNegativeInt(promptDetails.cached_tokens ?? promptDetails.cache_read_tokens),
      toNonNegativeInt(usage.cached_tokens),
    ),
  );
  const cacheWrite = Math.min(
    Math.max(0, prompt - cacheRead),
    Math.max(
      toNonNegativeInt(
        promptDetails.cache_creation_input_tokens ?? promptDetails.cache_write_tokens,
      ),
      toNonNegativeInt(usage.cache_creation_input_tokens),
    ),
  );
  const reasoning = Math.min(
    completion,
    Math.max(
      toNonNegativeInt(outputDetails.reasoning_tokens),
      toNonNegativeInt(usage.reasoning_tokens),
    ),
  );
  return {
    input_tokens: Math.max(0, total - completion - cacheRead - cacheWrite),
    cached_input_tokens: cacheRead,
    cache_creation_input_tokens: cacheWrite,
    output_tokens: Math.max(0, completion - reasoning),
    reasoning_output_tokens: reasoning,
    total_tokens: total,
    billable_total_tokens: total,
    total_cost_usd: 0,
    conversation_count: 1,
  };
}

function lmstudioResponseId(buffer) {
  const id = lastLmstudioJsonStringField(buffer, "id");
  return typeof id === "string" && ["chatcmpl-", "cmpl-", "resp_"].some((prefix) => id.startsWith(prefix))
    ? id
    : null;
}

function absorbLmstudioIdentity(identity, buffer) {
  const responseId = lmstudioResponseId(buffer);
  const model = lastLmstudioJsonStringField(buffer, "model");
  const timestamp = lastLmstudioTimestamp(buffer);
  if (responseId) identity.responseId = responseId;
  if (model && model.trim()) identity.model = model.trim();
  if (timestamp) identity.timestamp = timestamp;
}

function normalizeLmstudioResumeIdentity(value) {
  const identity = {};
  const responseId = typeof value?.responseId === "string" ? value.responseId : "";
  if (["chatcmpl-", "cmpl-", "resp_"].some((prefix) => responseId.startsWith(prefix))) {
    identity.responseId = responseId;
  }
  const model = typeof value?.model === "string" ? value.model.trim() : "";
  if (model) identity.model = model;
  const timestamp = Number(value?.timestamp);
  if (Number.isFinite(timestamp) && timestamp > 0) identity.timestamp = timestamp;
  return identity;
}

function lmstudioRecordFromSlices({ usageBuffer, metadataBuffer, carried, filePath, marker, fallbackTimestamp }) {
  let usage;
  try {
    usage = JSON.parse(usageBuffer.toString("utf8"));
  } catch (_e) {
    return null;
  }
  const totals = normalizeLocalStudioTokens(usage);
  if (!totals) return null;
  const responseId = lmstudioResponseId(metadataBuffer) || carried.responseId || null;
  const model = normalizeModelInput(
    lastLmstudioJsonStringField(metadataBuffer, "model") || carried.model,
  ) || DEFAULT_MODEL;
  const timestampMs = lastLmstudioTimestamp(metadataBuffer) || carried.timestamp || fallbackTimestamp;
  const bucketStart = timestampMs
    ? toUtcHalfHourStart(new Date(timestampMs).toISOString())
    : null;
  if (!bucketStart) return null;
  const fallback = crypto.createHash("sha256")
    .update(filePath)
    .update("\0")
    .update(String(marker))
    .update("\0")
    .update(model)
    .update("\0")
    .update(totalsKey(totals))
    .digest("base64url");
  return {
    key: responseId ? `lmstudio:${responseId}` : `lmstudio:${fallback}`,
    model,
    bucketStart,
    totals,
    marker,
  };
}

async function readLmstudioFileRecords(
  filePath,
  {
    windowBytes = LMSTUDIO_WINDOW_BYTES,
    chunkBytes = LMSTUDIO_CHUNK_BYTES,
    startOffset = 0,
    resumeIdentity,
  } = {},
) {
  const handle = await fs.open(filePath, "r");
  try {
    const initialStat = await handle.stat();
    const fallbackTimestamp = initialStat.mtimeMs;
    const records = [];
    const initialOffset = Math.min(
      initialStat.size,
      Math.max(0, Number.isFinite(startOffset) ? Math.floor(startOffset) : 0),
    );
    let window = Buffer.alloc(0);
    let windowStart = initialOffset;
    let metadataStart = initialOffset;
    let scannedTo = initialOffset;
    let position = initialOffset;
    let carried = normalizeLmstudioResumeIdentity(resumeIdentity);
    const chunk = Buffer.alloc(Math.max(1, chunkBytes));

    while (true) {
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, position);
      if (bytesRead > 0) {
        window = Buffer.concat([window, chunk.subarray(0, bytesRead)]);
        position += bytesRead;
      }
      const atEof = bytesRead === 0;

      while (true) {
        const scanFrom = Math.min(window.length, Math.max(0, scannedTo - windowStart));
        const scan = scanLmstudioUsageObjectStart(window, scanFrom);
        if (!scan.found) {
          scannedTo = windowStart + scan.certainTo;
          break;
        }
        const objectEnd = lmstudioBalancedObjectEnd(window, scan.found.objectStart);
        if (objectEnd < 0) {
          scannedTo = atEof
            ? windowStart + window.length
            : windowStart + scan.found.marker;
          break;
        }
        scannedTo = windowStart + objectEnd;
        const absoluteMarker = windowStart + scan.found.marker;
        const absoluteEnd = windowStart + objectEnd;
        const metadataFrom = Math.min(
          scan.found.marker,
          Math.max(0, metadataStart - windowStart),
        );
        const record = lmstudioRecordFromSlices({
          usageBuffer: window.subarray(scan.found.objectStart, objectEnd),
          metadataBuffer: window.subarray(metadataFrom, scan.found.marker),
          carried,
          filePath,
          marker: absoluteMarker,
          fallbackTimestamp,
        });
        if (record) records.push(record);
        metadataStart = absoluteEnd;
        carried = {};
      }

      const keepFrom = Math.min(window.length, Math.max(0, metadataStart - windowStart));
      if (keepFrom > 0) {
        window = window.subarray(keepFrom);
        windowStart += keepFrom;
      }

      if (window.length > windowBytes) {
        const overflow = window.length - windowBytes;
        const absorbTo = Math.min(
          window.length,
          overflow + LMSTUDIO_IDENTITY_OVERLAP_BYTES,
        );
        absorbLmstudioIdentity(carried, window.subarray(0, absorbTo));
        window = window.subarray(overflow);
        windowStart += overflow;
        metadataStart = Math.max(metadataStart, windowStart);
        scannedTo = Math.max(scannedTo, windowStart);
      }

      if (atEof) {
        const finalStat = await handle.stat().catch(() => initialStat);
        const nextIdentity = normalizeLmstudioResumeIdentity(carried);
        return {
          records,
          stat: {
            dev: finalStat.dev,
            ino: finalStat.ino,
            size: finalStat.size,
            mtimeMs: finalStat.size === position ? finalStat.mtimeMs : -1,
            resumeOffset: Math.max(metadataStart, position - windowBytes),
            ...(Object.keys(nextIdentity).length > 0
              ? { resumeIdentity: nextIdentity }
              : {}),
          },
        };
      }
    }
  } finally {
    await handle.close().catch(() => {});
  }
}

function retainNewestPassiveMessages(messages, maxEntries) {
  const limit = Number.isInteger(maxEntries) && maxEntries > 0
    ? maxEntries
    : LMSTUDIO_MESSAGE_LIMIT;
  const entries = Object.entries(messages);
  if (entries.length <= limit) return messages;
  entries.sort((left, right) => {
    const leftTime = Date.parse(left[1]?.updatedAt || left[1]?.bucketStart || "") || 0;
    const rightTime = Date.parse(right[1]?.updatedAt || right[1]?.bucketStart || "") || 0;
    if (leftTime !== rightTime) return rightTime - leftTime;
    return right[0].localeCompare(left[0]);
  });
  return Object.fromEntries(entries.slice(0, limit));
}

function reconcilePassiveUsageEvent({ event, source, messages, hourlyState, touchedBuckets }) {
  const previous = messages[event.key];
  const unchanged = previous
    && previous.model === event.model
    && previous.bucketStart === event.bucketStart
    && totalsKey(previous.totals) === totalsKey(event.totals);
  if (unchanged) return false;

  if (previous?.model && previous?.bucketStart && previous?.totals) {
    const oldBucket = getHourlyBucket(hourlyState, source, previous.model, previous.bucketStart);
    subtractTotals(oldBucket.totals, previous.totals);
    touchedBuckets.add(bucketKey(source, previous.model, previous.bucketStart));
  }
  const bucket = getHourlyBucket(hourlyState, source, event.model, event.bucketStart);
  addTotals(bucket.totals, event.totals);
  touchedBuckets.add(bucketKey(source, event.model, event.bucketStart));
  messages[event.key] = {
    model: event.model,
    bucketStart: event.bucketStart,
    totals: event.totals,
    updatedAt: new Date().toISOString(),
  };
  return true;
}

async function parseLmstudioIncremental({
  logFiles,
  cursors,
  queuePath,
  onProgress,
  messageLimit = LMSTUDIO_MESSAGE_LIMIT,
  readerOptions,
} = {}) {
  await ensureDir(path.dirname(queuePath));
  const files = Array.isArray(logFiles) ? [...logFiles].sort((a, b) => a.localeCompare(b)) : [];
  const priorState = cursors.lmstudio && typeof cursors.lmstudio === "object"
    ? cursors.lmstudio
    : {};
  let fileState = priorState.files && typeof priorState.files === "object"
    ? { ...priorState.files }
    : {};
  let messages = priorState.messages && typeof priorState.messages === "object"
    ? priorState.messages
    : {};
  const hourlyState = normalizeHourlyState(cursors?.hourly);
  const touchedBuckets = new Set();
  const presentFiles = new Set(files);
  const cb = typeof onProgress === "function" ? onProgress : null;
  const effectiveMessageLimit = Number.isInteger(messageLimit) && messageLimit > 0
    ? messageLimit
    : LMSTUDIO_MESSAGE_LIMIT;
  let recordsProcessed = 0;
  let eventsAggregated = 0;
  let stateChanged = false;
  const readOptions = readerOptions && typeof readerOptions === "object" ? readerOptions : {};
  const filePlans = [];
  let allFilesReadable = true;

  for (const filePath of files) {
    const previousFile = fileState[filePath];
    let stat;
    try {
      stat = await fs.stat(filePath);
    } catch (_e) {
      allFilesReadable = false;
      continue;
    }
    const unchanged = Boolean(previousFile
      && previousFile.dev === stat.dev
      && previousFile.ino === stat.ino
      && previousFile.size === stat.size
      && previousFile.mtimeMs === stat.mtimeMs
      && Number.isFinite(previousFile.resumeOffset));
    const canResume = Boolean(previousFile
      && previousFile.dev === stat.dev
      && previousFile.ino === stat.ino
      && (stat.size > previousFile.size || previousFile.mtimeMs === -1)
      && Number.isFinite(previousFile.resumeOffset)
      && previousFile.resumeOffset >= 0
      && previousFile.resumeOffset <= stat.size);
    filePlans.push({ filePath, previousFile, unchanged, canResume });
  }

  const requiresRebuild = filePlans.some(
    ({ previousFile, unchanged, canResume }) => previousFile && !unchanged && !canResume,
  );
  if (requiresRebuild) {
    // Bounded message retention cannot safely deduplicate a replay from byte
    // zero. Rebuild every current LM Studio log in isolation, then replace only
    // this source's buckets while preserving their queue fingerprints.
    if (!allFilesReadable || filePlans.length !== files.length) {
      return { recordsProcessed: 0, eventsAggregated: 0, bucketsQueued: 0 };
    }
    const rebuiltHourly = normalizeHourlyState(null);
    const rebuiltMessages = {};
    const rebuiltFiles = {};
    const rebuiltTouched = new Set();
    let rebuiltRecords = 0;
    let rebuiltEvents = 0;
    try {
      for (let index = 0; index < filePlans.length; index++) {
        const { filePath } = filePlans[index];
        const parsed = await readLmstudioFileRecords(filePath, {
          ...readOptions,
          startOffset: 0,
          resumeIdentity: undefined,
        });
        for (const event of parsed.records) {
          if (reconcilePassiveUsageEvent({
            event,
            source: LMSTUDIO_SOURCE,
            messages: rebuiltMessages,
            hourlyState: rebuiltHourly,
            touchedBuckets: rebuiltTouched,
          })) rebuiltEvents += 1;
        }
        rebuiltFiles[filePath] = { ...parsed.stat, updatedAt: new Date().toISOString() };
        rebuiltRecords += 1;
        if (cb) {
          cb({
            index: index + 1,
            total: files.length,
            recordsProcessed: rebuiltRecords,
            eventsAggregated: rebuiltEvents,
            bucketsQueued: rebuiltTouched.size,
          });
        }
      }
    } catch (error) {
      if (process.env.TOKENTRACKER_DEBUG) {
        process.stderr.write(`[lmstudio] rebuild deferred: ${error?.message || error}\n`);
      }
      return { recordsProcessed: 0, eventsAggregated: 0, bucketsQueued: 0 };
    }

    for (const [key, bucket] of Object.entries(hourlyState.buckets || {})) {
      if (parseBucketKey(key).source !== LMSTUDIO_SOURCE || !bucket?.totals) continue;
      bucket.totals = initTotals();
      touchedBuckets.add(key);
    }
    for (const [key, bucket] of Object.entries(rebuiltHourly.buckets || {})) {
      const current = hourlyState.buckets[key];
      if (current && typeof current === "object") current.totals = cloneTotals(bucket.totals);
      else hourlyState.buckets[key] = bucket;
      touchedBuckets.add(key);
    }
    fileState = rebuiltFiles;
    messages = rebuiltMessages;
    recordsProcessed = rebuiltRecords;
    eventsAggregated = rebuiltEvents;
    stateChanged = true;
  } else {
    for (let index = 0; index < filePlans.length; index++) {
      const { filePath, previousFile, unchanged, canResume } = filePlans[index];
      if (!unchanged) {
        try {
          const parsed = await readLmstudioFileRecords(filePath, {
            ...readOptions,
            startOffset: canResume ? previousFile.resumeOffset : 0,
            resumeIdentity: canResume ? previousFile.resumeIdentity : undefined,
          });
          for (const event of parsed.records) {
            if (reconcilePassiveUsageEvent({
              event,
              source: LMSTUDIO_SOURCE,
              messages,
              hourlyState,
              touchedBuckets,
            })) eventsAggregated += 1;
          }
          fileState[filePath] = { ...parsed.stat, updatedAt: new Date().toISOString() };
          recordsProcessed += 1;
          stateChanged = true;
        } catch (error) {
          if (process.env.TOKENTRACKER_DEBUG) {
            process.stderr.write(`[lmstudio] skipped ${filePath}: ${error?.message || error}\n`);
          }
        }
      }
      if (cb) {
        cb({
          index: index + 1,
          total: files.length,
          recordsProcessed,
          eventsAggregated,
          bucketsQueued: touchedBuckets.size,
        });
      }
    }
  }

  for (const filePath of Object.keys(fileState)) {
    if (!presentFiles.has(filePath)) {
      delete fileState[filePath];
      stateChanged = true;
    }
  }
  if (
    !stateChanged
    && touchedBuckets.size === 0
    && Object.keys(messages).length <= effectiveMessageLimit
  ) {
    return { recordsProcessed: 0, eventsAggregated: 0, bucketsQueued: 0 };
  }
  const bucketsQueued = await enqueueTouchedBuckets({ queuePath, hourlyState, touchedBuckets });
  const updatedAt = new Date().toISOString();
  hourlyState.updatedAt = updatedAt;
  cursors.hourly = hourlyState;
  cursors.lmstudio = {
    files: fileState,
    messages: retainNewestPassiveMessages(messages, effectiveMessageLimit),
    updatedAt,
  };
  return { recordsProcessed, eventsAggregated, bucketsQueued };
}

// ─────────────────────────────────────────────────────────────────────────────
// OpenSquilla
//
// Read only the finalized usage ledger's model rows. Transcript entries and
// message content are not needed for token attribution and are never selected.
// ─────────────────────────────────────────────────────────────────────────────

const OPENSQUILLA_SOURCE = "opensquilla";

function resolveOpenSquillaPath(value, home) {
  const raw = typeof value === "string" ? value.trim() : "";
  if (!raw) return null;
  if (raw === "~") return path.resolve(home);
  if (raw.startsWith("~/") || raw.startsWith("~\\")) {
    return path.resolve(home, raw.slice(2));
  }
  return path.resolve(raw);
}

function resolveOpenSquillaDbPaths(env = process.env, deps = {}) {
  const home = deps.home || env.HOME || env.USERPROFILE || os.homedir();
  const platform = deps.platform || process.platform;
  const dbOverride = resolveOpenSquillaPath(env.TOKENTRACKER_OPENSQUILLA_DB, home);
  if (dbOverride) return [dbOverride];

  const gatewayStateDir = resolveOpenSquillaPath(env.OPENSQUILLA_GATEWAY_STATE_DIR, home);
  if (gatewayStateDir) return [path.join(gatewayStateDir, "sessions.db")];

  const stateHome = resolveOpenSquillaPath(env.OPENSQUILLA_STATE_DIR, home);
  if (stateHome) return [path.join(stateHome, "state", "sessions.db")];

  const profileHomeOverride = typeof env.OPENSQUILLA_HOME === "string"
    ? env.OPENSQUILLA_HOME.trim()
    : "";
  const profileOverride = typeof env.OPENSQUILLA_PROFILE === "string"
    ? env.OPENSQUILLA_PROFILE.trim()
    : "";
  if (profileHomeOverride || profileOverride) {
    const profilesRoot = resolveOpenSquillaPath(
      profileHomeOverride || path.join(home, ".opensquilla", "profiles"),
      home,
    );
    const profile = profileOverride || "default";
    if (!/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(profile)) return [];
    return [path.join(profilesRoot, profile, "state", "sessions.db")];
  }

  const paths = [path.join(home, ".opensquilla", "state", "sessions.db")];
  let userDataRoot;
  if (platform === "win32") {
    userDataRoot = env.APPDATA || path.join(home, "AppData", "Roaming");
  } else if (platform === "darwin") {
    userDataRoot = path.join(home, "Library", "Application Support");
  } else {
    userDataRoot = env.XDG_CONFIG_HOME || path.join(home, ".config");
  }
  paths.unshift(path.join(
    userDataRoot,
    "@opensquilla",
    "desktop-electron",
    "opensquilla",
    "state",
    "sessions.db",
  ));

  const seen = new Set();
  return paths.filter((dbPath) => {
    const resolved = path.resolve(dbPath);
    const key = platform === "win32" ? resolved.toLowerCase() : resolved;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

async function readOpenSquillaUsageRows(dbPath, sqliteOptions = {}) {
  if (!dbPath || !fssync.existsSync(dbPath)) return [];
  const options = {
    label: "OpenSquilla",
    maxBuffer: 32 * 1024 * 1024,
    timeout: 30_000,
    ...sqliteOptions,
    readOnly: true,
    throwOnReadFailure: true,
  };
  const tables = new Set(
    (await readSqliteJsonRowsAsync(
      dbPath,
      "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('usage_events','usage_event_items')",
      options,
    )).map((row) => row?.name).filter(Boolean),
  );
  if (!tables.has("usage_events") || !tables.has("usage_event_items")) return [];
  const sql = [
    "SELECT e.event_id, e.completed_at_ms, i.ordinal,",
    "COALESCE(i.model, e.model) AS model, i.input_tokens, i.output_tokens,",
    "i.reasoning_tokens, i.cache_read_tokens, i.cache_write_tokens, i.total_tokens",
    "FROM usage_events AS e",
    "JOIN usage_event_items AS i ON i.event_id = e.event_id",
    "WHERE e.status = 'finalized' AND e.completed_at_ms IS NOT NULL",
    "ORDER BY e.completed_at_ms, e.event_id, i.ordinal",
  ].join(" ");
  return readSqliteJsonRowsAsync(dbPath, sql, options);
}

function normalizeOpenSquillaUsageRow(row) {
  const eventId = typeof row?.event_id === "string" ? row.event_id.trim() : "";
  if (!eventId || row?.ordinal == null) return null;

  // OpenSquilla stores input as a cache-inclusive total and reasoning as an
  // output subset; normalize both before writing TokenTracker queue rows.
  const totals = normalizeLocalStudioTokens({
    input_tokens: row.input_tokens,
    output_tokens: row.output_tokens,
    reasoning_tokens: row.reasoning_tokens,
    cached_tokens: row.cache_read_tokens,
    cache_creation_input_tokens: row.cache_write_tokens,
    total_tokens: row.total_tokens,
  });
  const timestampMs = coerceEpochMs(row.completed_at_ms);
  const bucketStart = timestampMs
    ? toUtcHalfHourStart(new Date(timestampMs).toISOString())
    : null;
  if (!totals || !bucketStart) return null;

  return {
    key: "opensquilla:" + eventId + ":" + String(toNonNegativeInt(row.ordinal)),
    model: normalizeModelInput(row.model) || DEFAULT_MODEL,
    bucketStart,
    totals,
  };
}

async function parseOpenSquillaIncremental({
  dbPaths,
  cursors,
  queuePath,
  onProgress,
  env,
  sqliteOptions,
} = {}) {
  await ensureDir(path.dirname(queuePath));
  const priorState = cursors.opensquilla && typeof cursors.opensquilla === "object"
    ? cursors.opensquilla
    : {};
  // Copy before mutate so a failed queue append leaves committed cursors intact.
  const messages = priorState.messages && typeof priorState.messages === "object"
    ? { ...priorState.messages }
    : {};
  const fingerprints = priorState.fingerprints && typeof priorState.fingerprints === "object"
    ? { ...priorState.fingerprints }
    : {};
  const requestedPaths = Array.isArray(dbPaths) && dbPaths.length
    ? dbPaths
    : resolveOpenSquillaDbPaths(env || process.env);
  const seenPaths = new Set();
  const availablePaths = requestedPaths.filter((dbPath) => {
    if (typeof dbPath !== "string" || !dbPath.trim() || !fssync.existsSync(dbPath)) return false;
    const resolved = path.resolve(dbPath);
    const key = process.platform === "win32" ? resolved.toLowerCase() : resolved;
    if (seenPaths.has(key)) return false;
    seenPaths.add(key);
    return true;
  });
  // No currently readable DB is treated as temporary unavailability — keep
  // prior observations rather than wiping totals.
  if (availablePaths.length === 0) {
    cursors.opensquilla = { ...priorState, messages, fingerprints, updatedAt: new Date().toISOString() };
    return { recordsProcessed: 0, eventsAggregated: 0, bucketsQueued: 0 };
  }

  const pathFingerprints = new Map();
  let databaseChanged = false;
  const currentPathKeys = new Set();
  for (const dbPath of availablePaths) {
    const key = path.resolve(dbPath);
    currentPathKeys.add(key);
    const fingerprint = sqliteSidecarFingerprint(dbPath);
    pathFingerprints.set(key, fingerprint);
    if (!fingerprints[key] || !sameSqliteFingerprint(fingerprint, fingerprints[key])) {
      databaseChanged = true;
    }
  }
  // A removed Desktop/CLI DB must also trigger reconciliation so orphaned
  // observations can be retracted (fingerprint-only checks would miss this).
  for (const key of Object.keys(fingerprints)) {
    if (!currentPathKeys.has(key)) {
      databaseChanged = true;
      break;
    }
  }
  if (!databaseChanged) {
    return { recordsProcessed: 0, eventsAggregated: 0, bucketsQueued: 0 };
  }

  // The Desktop profile is first in the default path list. If a migrated CLI
  // profile retains the same event IDs, prefer the active Desktop copy and
  // count each model row only once.
  const rowsByEventItem = new Map();
  for (const dbPath of availablePaths) {
    const dbRows = await readOpenSquillaUsageRows(dbPath, sqliteOptions);
    for (const row of dbRows) {
      const eventId = typeof row?.event_id === "string" ? row.event_id.trim() : "";
      if (!eventId || row?.ordinal == null) continue;
      const key = eventId + ":" + String(toNonNegativeInt(row.ordinal));
      if (!rowsByEventItem.has(key)) rowsByEventItem.set(key, row);
    }
  }
  const rows = Array.from(rowsByEventItem.values());
  // structuredClone so a failed enqueueTouchedBuckets cannot leave mutated
  // totals committed while opensquilla.messages stays unchanged (retry would
  // subtract again). Same pattern as TRAE / session reconcilers.
  const hourlyState = structuredClone(normalizeHourlyState(cursors?.hourly));
  const touchedBuckets = new Set();
  const cb = typeof onProgress === "function" ? onProgress : null;
  let eventsAggregated = 0;
  const currentKeys = new Set();
  for (let index = 0; index < rows.length; index++) {
    const event = normalizeOpenSquillaUsageRow(rows[index]);
    if (event) currentKeys.add(event.key);
    if (event && reconcilePassiveUsageEvent({
      event,
      source: OPENSQUILLA_SOURCE,
      messages,
      hourlyState,
      touchedBuckets,
    })) eventsAggregated += 1;
    if (cb) {
      cb({
        index: index + 1,
        total: rows.length,
        recordsProcessed: index + 1,
        eventsAggregated,
        bucketsQueued: touchedBuckets.size,
      });
    }
  }

  // Retract observations that disappeared with a removed database (or were
  // deleted from the remaining DB). Overlapping event IDs keep Desktop-first
  // totals via reconcilePassiveUsageEvent above.
  for (const key of Object.keys(messages)) {
    if (!key.startsWith("opensquilla:") || currentKeys.has(key)) continue;
    const previous = messages[key];
    if (previous?.model && previous?.bucketStart && previous?.totals) {
      const oldBucket = getHourlyBucket(
        hourlyState,
        OPENSQUILLA_SOURCE,
        previous.model,
        previous.bucketStart,
      );
      subtractTotals(oldBucket.totals, previous.totals);
      touchedBuckets.add(bucketKey(OPENSQUILLA_SOURCE, previous.model, previous.bucketStart));
    }
    delete messages[key];
    eventsAggregated += 1;
  }

  const nextFingerprints = {};
  for (const dbPath of availablePaths) {
    const key = path.resolve(dbPath);
    const before = pathFingerprints.get(key);
    const after = sqliteSidecarFingerprint(dbPath);
    nextFingerprints[key] = sameSqliteFingerprint(before, after) ? after : before;
  }
  const bucketsQueued = await enqueueTouchedBuckets({ queuePath, hourlyState, touchedBuckets });
  const updatedAt = new Date().toISOString();
  hourlyState.updatedAt = updatedAt;
  cursors.hourly = hourlyState;
  cursors.opensquilla = { messages, fingerprints: nextFingerprints, updatedAt };
  return { recordsProcessed: rows.length, eventsAggregated, bucketsQueued };
}

// ─────────────────────────────────────────────────────────────────────────────
// Unsloth Studio
//
// Durable inference usage lives in `studio.db`. The SQL projections below
// extract only stable IDs, timestamps, model identifiers, and scalar counters.
// Message content, attachments, API subjects, credentials, and training data
// never leave SQLite.
// ─────────────────────────────────────────────────────────────────────────────

const UNSLOTH_SOURCE = "unsloth";
const UNSLOTH_SQL_PAGE_SIZE = 500;
const UNSLOTH_CURSOR_OVERLAP_ROWS = 256;
const UNSLOTH_METERED_PROVIDER_TYPES = new Set([
  "anthropic",
  "deepseek",
  "gemini",
  "huggingface",
  "kimi",
  "mistral",
  "openai",
  "openrouter",
  "qwen",
]);

function resolveUnslothDbPath(env = process.env) {
  const override = typeof env.TOKENTRACKER_UNSLOTH_DB === "string"
    ? env.TOKENTRACKER_UNSLOTH_DB.trim()
    : "";
  if (override) return path.resolve(override);
  const studioHome = typeof env.UNSLOTH_STUDIO_HOME === "string"
    ? env.UNSLOTH_STUDIO_HOME.trim()
    : "";
  if (studioHome) return path.join(path.resolve(studioHome), "studio.db");
  return path.join(env.HOME || env.USERPROFILE || os.homedir(), ".unsloth", "studio", "studio.db");
}

function unslothSqliteFingerprint(dbPath) {
  const fingerprint = sqliteSidecarFingerprint(dbPath);
  delete fingerprint["-shm"];
  return fingerprint;
}

function unslothRowPosition(row) {
  const createdAt = row?.created_at == null ? "" : String(row.created_at);
  const id = row?.id == null ? "" : String(row.id);
  return createdAt && id ? { createdAt, id } : null;
}

function unslothPositionClause(rowAlias, position, inclusive) {
  if (!position?.createdAt || !position?.id) return null;
  const createdAt = sqliteStringLiteral(position.createdAt);
  const id = sqliteStringLiteral(position.id);
  const idOperator = inclusive ? ">=" : ">";
  return `(${rowAlias}.created_at > ${createdAt} OR ` +
    `(${rowAlias}.created_at = ${createdAt} AND ${rowAlias}.id ${idOperator} ${id}))`;
}

function readUnslothRowsPaged({
  dbPath,
  select,
  from,
  where,
  rowAlias,
  lowerBound,
  options,
}) {
  const requestedPageSize = Number(options?.pageSize);
  const pageSize = Number.isInteger(requestedPageSize) && requestedPageSize > 0
    ? Math.min(requestedPageSize, UNSLOTH_SQL_PAGE_SIZE)
    : UNSLOTH_SQL_PAGE_SIZE;
  const rows = [];
  let after = null;

  while (true) {
    const clauses = [where, `${rowAlias}.created_at IS NOT NULL`, `${rowAlias}.id IS NOT NULL`];
    const positionClause = unslothPositionClause(rowAlias, after || lowerBound, !after);
    if (positionClause) clauses.push(positionClause);
    const page = readSqliteJsonRows(dbPath, `
      SELECT
        ${select}
      FROM ${from}
      WHERE ${clauses.filter(Boolean).join(" AND ")}
      ORDER BY ${rowAlias}.created_at, ${rowAlias}.id
      LIMIT ${pageSize}
    `.trim(), options);
    rows.push(...page);
    if (page.length < pageSize) break;

    const next = unslothRowPosition(page[page.length - 1]);
    if (!next || (
      after && next.createdAt === after.createdAt && next.id === after.id
    )) {
      throw new Error("Unsloth Studio pagination did not advance");
    }
    after = next;
  }

  return rows;
}

function readUnslothUsageRows(dbPath, sqliteOptions = {}, scanState = {}) {
  if (!dbPath || !fssync.existsSync(dbPath)) return [];
  const options = {
    label: "Unsloth Studio",
    maxBuffer: 32 * 1024 * 1024,
    timeout: 30_000,
    readOnly: true,
    throwOnReadFailure: true,
    ...sqliteOptions,
  };
  const tables = new Set(
    readSqliteJsonRows(
      dbPath,
      "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('chat_messages','chat_threads','api_usage_events')",
      options,
    ).map((row) => row?.name).filter(Boolean),
  );
  const rows = [];

  if (tables.has("chat_messages")) {
    const joinThread = tables.has("chat_threads")
      ? "LEFT JOIN chat_threads t ON t.id = m.thread_id"
      : "";
    const threadModel = tables.has("chat_threads") ? "t.model_id" : "NULL";
    const field = (jsonPath, alias) =>
      `CASE WHEN json_valid(m.metadata_json) THEN json_extract(m.metadata_json, '${jsonPath}') ELSE NULL END AS ${alias}`;
    // Re-read a bounded tail because Studio finalizes recent rows in place and
    // does not expose an updated_at column. Older immutable history stays behind
    // the persisted timestamp/ID overlap cursor.
    const chatRows = readUnslothRowsPaged({
      dbPath,
      select: `
        'chat' AS usage_kind,
        m.id,
        m.created_at,
        ${field("$.responseDetails.responseModelId", "response_model")},
        ${field("$.contextUsage.modelId", "requested_model")},
        ${field("$.responseDetails.providerType", "provider_type")},
        ${threadModel} AS fallback_model,
        ${field("$.contextUsage.promptTokens", "prompt_tokens")},
        ${field("$.contextUsage.completionTokens", "completion_tokens")},
        ${field("$.contextUsage.totalTokens", "total_tokens")},
        ${field("$.contextUsage.cachedTokens", "cached_tokens")},
        ${field("$.contextUsage.cacheWriteTokens", "cache_write_tokens")},
        ${field("$.contextUsage.reasoningTokens", "reasoning_tokens")}
      `.trim(),
      from: `chat_messages m ${joinThread}`,
      where: "m.role = 'assistant'",
      rowAlias: "m",
      lowerBound: scanState?.chat?.overlap,
      options,
    });
    rows.push(...chatRows);
  }

  if (tables.has("api_usage_events")) {
    const columns = new Set(
      readSqliteJsonRows(dbPath, "PRAGMA table_info(api_usage_events)", options)
        .map((row) => row?.name)
        .filter(Boolean),
    );
    const required = ["id", "model", "prompt_tokens", "completion_tokens", "total_tokens", "created_at"];
    if (required.every((column) => columns.has(column))) {
      rows.push(...readUnslothRowsPaged({
        dbPath,
        select: `
          'api' AS usage_kind,
          e.id,
          e.created_at,
          e.model AS response_model,
          e.model AS requested_model,
          'local' AS provider_type,
          NULL AS fallback_model,
          e.prompt_tokens,
          e.completion_tokens,
          e.total_tokens,
          0 AS cached_tokens,
          0 AS cache_write_tokens,
          0 AS reasoning_tokens
        `.trim(),
        from: "api_usage_events e",
        where: "",
        rowAlias: "e",
        lowerBound: scanState?.api?.overlap,
        options,
      }));
    }
  }
  return rows;
}

function qualifyUnslothModel(row) {
  const rawModel = normalizeModelInput(row?.response_model)
    || normalizeModelInput(row?.requested_model)
    || normalizeModelInput(row?.fallback_model)
    || DEFAULT_MODEL;
  const providerType = normalizeMessageKeyPart(row?.provider_type).toLowerCase();
  if (row?.usage_kind === "api" || providerType === "local") {
    return `local/${rawModel}`;
  }
  if (!UNSLOTH_METERED_PROVIDER_TYPES.has(providerType)) {
    return `unpriced/${providerType || "unknown"}/${rawModel}`;
  }
  const lowerModel = rawModel.toLowerCase();
  return lowerModel.startsWith(`${providerType}/`)
    ? rawModel
    : `${providerType}/${rawModel}`;
}

function normalizeUnslothUsageRow(row) {
  const totals = normalizeLocalStudioTokens({
    prompt_tokens: row?.prompt_tokens,
    completion_tokens: row?.completion_tokens,
    total_tokens: row?.total_tokens,
    cached_tokens: row?.cached_tokens,
    cache_creation_input_tokens: row?.cache_write_tokens,
    reasoning_tokens: row?.reasoning_tokens,
  });
  const id = normalizeMessageKeyPart(row?.id == null ? "" : String(row.id));
  const timestampMs = coerceEpochMs(row?.created_at) || parseIsoTimestampMs(row?.created_at);
  const bucketStart = timestampMs
    ? toUtcHalfHourStart(new Date(timestampMs).toISOString())
    : null;
  if (!id || !totals || !bucketStart) return null;
  const kind = row?.usage_kind === "api" ? "api" : "chat";
  return {
    key: `unsloth:${kind}:${id}`,
    model: qualifyUnslothModel(row),
    bucketStart,
    totals,
  };
}

async function parseUnslothIncremental({
  dbPath,
  cursors,
  queuePath,
  onProgress,
  env,
  sqliteOptions,
  overlapRows = UNSLOTH_CURSOR_OVERLAP_ROWS,
} = {}) {
  await ensureDir(path.dirname(queuePath));
  const resolvedDb = dbPath || resolveUnslothDbPath(env || process.env);
  const priorState = cursors.unsloth && typeof cursors.unsloth === "object"
    ? cursors.unsloth
    : {};
  const messages = priorState.messages && typeof priorState.messages === "object"
    ? priorState.messages
    : {};
  if (!resolvedDb || !fssync.existsSync(resolvedDb)) {
    cursors.unsloth = { ...priorState, messages, updatedAt: new Date().toISOString() };
    return { recordsProcessed: 0, eventsAggregated: 0, bucketsQueued: 0 };
  }

  const initialFingerprint = unslothSqliteFingerprint(resolvedDb);
  const hasBoundedScan = priorState.scan
    && typeof priorState.scan === "object"
    && Object.keys(messages).length <= UNSLOTH_CURSOR_OVERLAP_ROWS * 2;
  if (hasBoundedScan && sameSqliteFingerprint(initialFingerprint, priorState.fingerprint)) {
    return { recordsProcessed: 0, eventsAggregated: 0, bucketsQueued: 0 };
  }

  const rows = readUnslothUsageRows(resolvedDb, sqliteOptions, priorState.scan);
  const hourlyState = normalizeHourlyState(cursors?.hourly);
  const touchedBuckets = new Set();
  const cb = typeof onProgress === "function" ? onProgress : null;
  let recordsProcessed = 0;
  let eventsAggregated = 0;
  for (let index = 0; index < rows.length; index++) {
    const event = normalizeUnslothUsageRow(rows[index]);
    recordsProcessed += 1;
    if (event && reconcilePassiveUsageEvent({
      event,
      source: UNSLOTH_SOURCE,
      messages,
      hourlyState,
      touchedBuckets,
    })) eventsAggregated += 1;
    if (cb) {
      cb({
        index: index + 1,
        total: rows.length,
        recordsProcessed,
        eventsAggregated,
        bucketsQueued: touchedBuckets.size,
      });
    }
  }

  const retention = Number.isInteger(overlapRows) && overlapRows > 0
    ? Math.min(overlapRows, UNSLOTH_CURSOR_OVERLAP_ROWS)
    : UNSLOTH_CURSOR_OVERLAP_ROWS;
  const nextScan = {};
  const retainedMessageKeys = new Set();
  for (const kind of ["chat", "api"]) {
    const kindRows = rows.filter((row) => (row?.usage_kind === "api" ? "api" : "chat") === kind);
    if (kindRows.length === 0) {
      if (priorState.scan?.[kind]) nextScan[kind] = priorState.scan[kind];
      for (const key of Object.keys(messages)) {
        if (key.startsWith(`unsloth:${kind}:`)) retainedMessageKeys.add(key);
      }
      continue;
    }
    const tail = kindRows.slice(-retention);
    const overlap = unslothRowPosition(tail[0]);
    const latest = unslothRowPosition(kindRows[kindRows.length - 1]);
    if (overlap && latest) nextScan[kind] = { overlap, latest };
    for (const row of tail) {
      const event = normalizeUnslothUsageRow(row);
      if (event) retainedMessageKeys.add(event.key);
    }
  }
  for (const key of Object.keys(messages)) {
    if (key.startsWith("unsloth:") && !retainedMessageKeys.has(key)) delete messages[key];
  }

  const bucketsQueued = await enqueueTouchedBuckets({ queuePath, hourlyState, touchedBuckets });
  const finalFingerprint = unslothSqliteFingerprint(resolvedDb);
  const updatedAt = new Date().toISOString();
  hourlyState.updatedAt = updatedAt;
  cursors.hourly = hourlyState;
  cursors.unsloth = {
    messages,
    scan: nextScan,
    fingerprint: sameSqliteFingerprint(initialFingerprint, finalFingerprint)
      ? finalFingerprint
      : initialFingerprint,
    updatedAt,
  };
  return { recordsProcessed, eventsAggregated, bucketsQueued };
}

// ─────────────────────────────────────────────────────────────────────────────
// AnythingLLM Desktop (Mintplex Labs)
//
// Data: SQLite at
//   macOS:   ~/Library/Application Support/anythingllm-desktop/storage/anythingllm.db
//   Linux:   $XDG_CONFIG_HOME/anythingllm-desktop/storage/anythingllm.db
//   Windows: %APPDATA%\anythingllm-desktop\storage\anythingllm.db
//   Override: $TOKENTRACKER_ANYTHINGLLM_DB
//
// AnythingLLM >= 1.7.1 stores per-message prompt/completion/total counts in
// workspace_chats.response.metrics. The SQL projection below extracts only
// those numeric metrics and the model identifier — prompts, response
// text, sources, and attachments never leave SQLite.
// ─────────────────────────────────────────────────────────────────────────────

const ANYTHINGLLM_PENDING_MAX_AGE_MS = 24 * 60 * 60 * 1000;

function resolveAnythingllmDbPath(env = process.env, platform = process.platform) {
  const override = typeof env.TOKENTRACKER_ANYTHINGLLM_DB === "string"
    ? env.TOKENTRACKER_ANYTHINGLLM_DB.trim()
    : "";
  if (override) return override;

  const os = require("node:os");
  if (platform === "win32") {
    const home = env.USERPROFILE || os.homedir();
    const appData = env.APPDATA || path.join(home, "AppData", "Roaming");
    return path.join(appData, "anythingllm-desktop", "storage", "anythingllm.db");
  }

  const home = env.HOME || os.homedir();
  if (platform === "darwin") {
    return path.join(
      home,
      "Library",
      "Application Support",
      "anythingllm-desktop",
      "storage",
      "anythingllm.db",
    );
  }

  const configHome = env.XDG_CONFIG_HOME || path.join(home, ".config");
  return path.join(configHome, "anythingllm-desktop", "storage", "anythingllm.db");
}

function parseAnythingllmTimestamp(value) {
  const epochIso = (epochValue) => {
    if (!Number.isFinite(epochValue)) return null;
    // Prisma stores SQLite DateTime values as epoch milliseconds. Accept
    // seconds as well for compatibility with databases created by other
    // SQLite clients.
    const epochMs = Math.abs(epochValue) < 100_000_000_000
      ? epochValue * 1000
      : epochValue;
    const parsed = new Date(epochMs);
    return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
  };
  if (typeof value === "number") return epochIso(value);
  if (typeof value !== "string" || !value.trim()) return null;
  const trimmed = value.trim();
  if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) return epochIso(Number(trimmed));
  const naive = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?$/.exec(trimmed);
  if (naive) {
    const millis = String(naive[7] || "0").padEnd(3, "0");
    return new Date(Date.UTC(
      +naive[1],
      +naive[2] - 1,
      +naive[3],
      +naive[4],
      +naive[5],
      +naive[6],
      +millis,
    )).toISOString();
  }
  const parsed = new Date(trimmed);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

function readAnythingllmUsageRowsWhere(dbPath, whereClause, sqliteOptions = {}) {
  if (!dbPath || !fssync.existsSync(dbPath)) return [];
  const metric = (jsonPath, alias) =>
    `CASE WHEN json_valid(response) THEN json_extract(response, '${jsonPath}') ELSE NULL END AS ${alias}`;
  const sql = `
    SELECT
      id,
      include,
      createdAt,
      lastUpdatedAt,
      ${metric("$.metrics.prompt_tokens", "prompt_tokens")},
      ${metric("$.metrics.completion_tokens", "completion_tokens")},
      ${metric("$.metrics.total_tokens", "total_tokens")},
      ${metric("$.metrics.model", "model")}
    FROM workspace_chats
    WHERE ${whereClause}
    ORDER BY id ASC
  `.trim();

  let snapshot = null;
  let effectiveDbPath = dbPath;
  if (isUncPath(dbPath)) {
    try {
      snapshot = snapshotSqliteDb(dbPath);
      effectiveDbPath = snapshot.path;
    } catch (_e) { }
  }

  try {
    return readSqliteJsonRows(effectiveDbPath, sql, {
      label: "AnythingLLM",
      maxBuffer: 32 * 1024 * 1024,
      timeout: 30_000,
      readOnly: true,
      ...sqliteOptions,
    });
  } finally {
    if (snapshot) snapshot.cleanup();
  }
}

function readAnythingllmUsageRows(dbPath, sinceId = 0, sqliteOptions = {}) {
  const safeSinceId = Math.max(0, Math.trunc(Number(sinceId) || 0));
  return readAnythingllmUsageRowsWhere(dbPath, `id > ${safeSinceId}`, sqliteOptions);
}

function readAnythingllmUsageRowsByIds(dbPath, ids, sqliteOptions = {}) {
  const normalizedIds = [
    ...new Set(
      (Array.isArray(ids) ? ids : [])
        .map(toNonNegativeInt)
        .filter((id) => id > 0),
    ),
  ];
  const rows = [];
  for (let start = 0; start < normalizedIds.length; start += 500) {
    const chunk = normalizedIds.slice(start, start + 500);
    rows.push(
      ...readAnythingllmUsageRowsWhere(
        dbPath,
        `id IN (${chunk.join(",")})`,
        sqliteOptions,
      ),
    );
  }
  return rows.sort((a, b) => toNonNegativeInt(a?.id) - toNonNegativeInt(b?.id));
}

async function parseAnythingllmIncremental({
  dbPath,
  cursors,
  queuePath,
  onProgress,
  env,
  sqliteOptions,
  nowMs = Date.now(),
} = {}) {
  await ensureDir(path.dirname(queuePath));
  const resolvedDb = dbPath || resolveAnythingllmDbPath(env || process.env);
  const priorState = cursors.anythingllm && typeof cursors.anythingllm === "object"
    ? cursors.anythingllm
    : {};
  const lastChatId = Math.max(0, Math.trunc(Number(priorState.lastChatId) || 0));
  const pendingChatIds = new Set(
    (Array.isArray(priorState.pendingChatIds) ? priorState.pendingChatIds : [])
      .map(toNonNegativeInt)
      .filter((id) => id > 0),
  );
  const pendingCutoffMs = (Number.isFinite(nowMs) ? nowMs : Date.now())
    - ANYTHINGLLM_PENDING_MAX_AGE_MS;

  if (!resolvedDb || !fssync.existsSync(resolvedDb)) {
    cursors.anythingllm = {
      ...priorState,
      lastChatId,
      pendingChatIds: [...pendingChatIds].sort((a, b) => a - b),
      updatedAt: new Date().toISOString(),
    };
    return { recordsProcessed: 0, eventsAggregated: 0, bucketsQueued: 0 };
  }

  const incrementalRows = readAnythingllmUsageRows(resolvedDb, lastChatId, sqliteOptions);
  const pendingRetryRows = readAnythingllmUsageRowsByIds(
    resolvedDb,
    [...pendingChatIds],
    sqliteOptions,
  );
  const pendingRetryIds = new Set(
    pendingRetryRows.map((row) => toNonNegativeInt(row?.id)),
  );
  for (const pendingId of pendingChatIds) {
    if (!pendingRetryIds.has(pendingId)) pendingChatIds.delete(pendingId);
  }
  const rowsById = new Map();
  for (const row of [...pendingRetryRows, ...incrementalRows]) {
    rowsById.set(toNonNegativeInt(row?.id), row);
  }
  const rows = Array.from(rowsById.values()).sort(
    (a, b) => toNonNegativeInt(a?.id) - toNonNegativeInt(b?.id),
  );
  const hourlyState = normalizeHourlyState(cursors?.hourly);
  const touchedBuckets = new Set();
  const cb = typeof onProgress === "function" ? onProgress : null;
  let maxSeenId = lastChatId;
  let recordsProcessed = 0;
  let eventsAggregated = 0;
  const reportProgress = (index) => {
    if (!cb) return;
    cb({
      index,
      total: rows.length,
      recordsProcessed,
      eventsAggregated,
      bucketsQueued: touchedBuckets.size,
    });
  };

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    recordsProcessed += 1;
    const rowId = Math.max(0, Math.trunc(Number(row?.id) || 0));
    if (rowId > maxSeenId) maxSeenId = rowId;

    const inputTokens = toNonNegativeInt(row?.prompt_tokens);
    const outputTokens = toNonNegativeInt(row?.completion_tokens);
    const reportedTotal = toNonNegativeInt(row?.total_tokens);
    if (inputTokens === 0 && outputTokens === 0) {
      const pendingTimestamp = parseAnythingllmTimestamp(row?.lastUpdatedAt)
        || parseAnythingllmTimestamp(row?.createdAt);
      const pendingTimestampMs = pendingTimestamp ? Date.parse(pendingTimestamp) : NaN;
      const shouldRetry =
        toNonNegativeInt(row?.include) === 0
        && Number.isFinite(pendingTimestampMs)
        && pendingTimestampMs >= pendingCutoffMs;
      if (rowId > 0 && shouldRetry) pendingChatIds.add(rowId);
      else if (rowId > 0) pendingChatIds.delete(rowId);
      reportProgress(i + 1);
      continue;
    }

    const timestamp = parseAnythingllmTimestamp(row?.createdAt)
      || parseAnythingllmTimestamp(row?.lastUpdatedAt);
    const bucketStart = timestamp ? toUtcHalfHourStart(timestamp) : null;
    if (!bucketStart) {
      if (rowId > 0) pendingChatIds.delete(rowId);
      reportProgress(i + 1);
      continue;
    }
    if (rowId > 0) pendingChatIds.delete(rowId);

    const model = normalizeModelInput(row?.model) || "anythingllm-unknown";
    const accounted = inputTokens + outputTokens;
    const reasoningTokens = Math.max(0, reportedTotal - accounted);
    const delta = {
      input_tokens: inputTokens,
      cached_input_tokens: 0,
      cache_creation_input_tokens: 0,
      output_tokens: outputTokens,
      reasoning_output_tokens: reasoningTokens,
      total_tokens: accounted + reasoningTokens,
      conversation_count: 1,
    };

    const bucket = getHourlyBucket(hourlyState, "anythingllm", model, bucketStart);
    addTotals(bucket.totals, delta);
    touchedBuckets.add(bucketKey("anythingllm", model, bucketStart));
    eventsAggregated += 1;

    reportProgress(i + 1);
  }

  const bucketsQueued = await enqueueTouchedBuckets({ queuePath, hourlyState, touchedBuckets });
  const updatedAt = new Date().toISOString();
  hourlyState.updatedAt = updatedAt;
  cursors.hourly = hourlyState;
  cursors.anythingllm = {
    ...priorState,
    lastChatId: maxSeenId,
    pendingChatIds: [...pendingChatIds].sort((a, b) => a - b),
    updatedAt,
  };

  return { recordsProcessed, eventsAggregated, bucketsQueued };
}

// ─────────────────────────────────────────────────────────────────────────────
// Devin (Cognition — devin.ai CLI)
//
// Data: SQLite at
//   macOS/Linux: $XDG_DATA_HOME/devin/cli/sessions.db (~/.local/share)
//   Windows:     %APPDATA%\Devin\cli\sessions.db (Devin Desktop and its bundled
//                CLI share this file); a WSL install remains reachable via \\wsl$
//   Override:    $TOKENTRACKER_DEVIN_DB
//
// Devin rewrites history aggressively: replay, compaction and forks copy
// message_nodes rows, so several nodes share one chat_message
// `.metadata.request_id` (verified on CLI 3000.10.21: ~2 duplicated nodes per
// request). request_id is the billing identity — copies must not add usage.
// Aggregation is a full projection + per-request reconcile keyed by
// request_id: every fingerprint change re-reads the usage-only rows, the
// ledger in cursors.devin.requests subtracts a request's prior contribution
// before adding its current one, and deleted/compacted history keeps its
// (non-refunded) ledger entry. There is no row_id high-water mark because
// in-place metric corrections cannot be detected by one.
//
// Attribution recorded at first observation is authoritative: a request's
// owning session, resolved project and conversation share live in the ledger,
// so deleting the original node while a fork copy survives never migrates its
// spend or refunds its conversation. A fork made only of copies pays nothing;
// the first genuinely new request in a session pays its single
// conversation_count once — the set of sessions that already paid is derived
// from the ledger entries themselves, not persisted separately.
// ─────────────────────────────────────────────────────────────────────────────

const DEVIN_SOURCE = "devin";

function resolveDevinDbPath(env = process.env, deps = {}) {
  const override =
    typeof env.TOKENTRACKER_DEVIN_DB === "string" && env.TOKENTRACKER_DEVIN_DB.trim();
  if (override) return path.resolve(env.TOKENTRACKER_DEVIN_DB.trim());
  const home = env.HOME || env.USERPROFILE || os.homedir();
  const xdgDataHome =
    typeof env.XDG_DATA_HOME === "string" && env.XDG_DATA_HOME.trim()
      ? path.resolve(env.XDG_DATA_HOME.trim())
      : path.join(home, ".local", "share");
  if (process.platform !== "win32") {
    return path.join(xdgDataHome, "devin", "cli", "sessions.db");
  }
  // Devin Desktop and the CLI bundled with it share one per-user data dir on
  // Windows (verified against Devin Desktop 3.11.234). A CLI installed inside
  // a WSL distro stays reachable as a fallback.
  const appData =
    typeof env.APPDATA === "string" && env.APPDATA.trim()
      ? env.APPDATA.trim()
      : path.join(home, "AppData", "Roaming");
  const nativeValue = path.join(appData, "Devin", "cli", "sessions.db");
  const wslDir = wsl.shouldProbeWsl(env)
    ? wsl.discoverWslHome(".local/share/devin/cli", { ...deps, env })
    : null;
  const wslValue = wslDir ? path.join(wslDir, "sessions.db") : null;
  const paths = resolveInstallPaths({ nativeValue, wslValue }, env, deps);
  return paths.native || paths.wsl;
}

function devinSqliteFingerprint(dbPath) {
  const fingerprint = sqliteSidecarFingerprint(dbPath);
  // -shm is reader bookkeeping: opening a WAL database can bump it without any
  // content change, so it must not force a rescan (same convention as Unsloth).
  delete fingerprint["-shm"];
  return fingerprint;
}

// Request ids and conversation keys are untrusted strings — normalize the
// persisted maps into null-prototype dictionaries so a literal "__proto__"
// key stays an own entry that round-trips through cursors.json instead of
// silently mutating the prototype chain (and re-adding that request's usage
// on every rescan).
function devinStringMap(value) {
  const dict = Object.create(null);
  if (value && typeof value === "object" && !Array.isArray(value)) {
    for (const key of Object.keys(value)) dict[key] = value[key];
  }
  return dict;
}

// Stage only the bucket objects this parser can mutate. The shared
// normalizers copy the bucket maps but alias each bucket/totals object, and
// the enqueue helpers stamp queuedKey before appendFile runs — so a failed
// append used to leave the caller's published state polluted. Only entries
// the calling parser owns get private copies; every other provider's buckets
// stay shared read-only references.
function stageProviderBuckets(buckets, isOwnedBucket) {
  const staged = {};
  for (const [key, bucket] of Object.entries(buckets || {})) {
    staged[key] =
      bucket && typeof bucket === "object" && isOwnedBucket(key, bucket)
        ? {
            ...bucket,
            totals:
              bucket.totals && typeof bucket.totals === "object"
                ? { ...bucket.totals }
                : bucket.totals,
          }
        : bucket;
  }
  return staged;
}

async function readDevinUsageRows(dbPath, sqliteOptions = {}) {
  if (!dbPath || !fssync.existsSync(dbPath)) return [];
  const options = {
    label: "Devin",
    maxBuffer: 32 * 1024 * 1024,
    timeout: 30_000,
    readOnly: true,
    throwOnReadFailure: true,
    ...sqliteOptions,
  };
  let snapshot = null;
  let effectiveDbPath = dbPath;
  if (isUncPath(dbPath)) {
    try {
      snapshot = snapshotSqliteDb(dbPath);
      effectiveDbPath = snapshot.path;
    } catch (_e) { }
  }
  try {
    const tables = new Set(
      (await readSqliteJsonRowsAsync(effectiveDbPath, DEVIN_TABLE_PROBE_SQL, options))
        .map((row) => row?.name)
        .filter(Boolean),
    );
    if (!tables.has("message_nodes")) return [];
    return await readSqliteJsonRowsAsync(
      effectiveDbPath,
      devinUsageSql({ hasSessionsTable: tables.has("sessions") }),
      options,
    );
  } finally {
    if (snapshot) snapshot.cleanup();
  }
}

async function parseDevinIncremental({
  dbPath,
  cursors,
  queuePath,
  projectQueuePath,
  onProgress,
  env,
  sqliteOptions,
  publicRepoResolver,
} = {}) {
  await ensureDir(path.dirname(queuePath));
  const resolvedDb = dbPath || resolveDevinDbPath(env || process.env);
  const priorState =
    cursors.devin && typeof cursors.devin === "object" ? cursors.devin : {};
  const requests = devinStringMap(priorState.requests);
  if (!resolvedDb || !fssync.existsSync(resolvedDb)) {
    const nextState = { ...priorState, requests, updatedAt: new Date().toISOString() };
    delete nextState.conversations;
    cursors.devin = nextState;
    return { recordsProcessed: 0, eventsAggregated: 0, bucketsQueued: 0, projectBucketsQueued: 0 };
  }

  // Cheap unchanged check: skip all SQL work when neither the DB nor its WAL
  // moved since the last published state.
  const initialFingerprint = devinSqliteFingerprint(resolvedDb);
  if (sameSqliteFingerprint(initialFingerprint, priorState.fingerprint)) {
    return { recordsProcessed: 0, eventsAggregated: 0, bucketsQueued: 0, projectBucketsQueued: 0 };
  }

  const rows = await readDevinUsageRows(resolvedDb, sqliteOptions);
  const { events } = buildDevinUsageEvents(rows);

  // Stage the normalized working states: bucket-map copies alias the
  // caller's published bucket objects, so give only the devin-owned entries
  // (plus the flat groupQueued map) private copies. Reconciliation and
  // enqueue mutations then land on staged state and are published only after
  // both queue appends below succeed — a failed append leaves `cursors`
  // untouched so a retry re-derives the same contribution and latest-wins
  // rows recover either queue. Unrelated providers' buckets stay shared
  // read-only references (this parser never writes their keys).
  const hourlyState = normalizeHourlyState(cursors?.hourly);
  hourlyState.buckets = stageProviderBuckets(
    hourlyState.buckets,
    (key) =>
      (normalizeSourceInput(parseBucketKey(key).source) || DEFAULT_SOURCE) ===
      DEVIN_SOURCE,
  );
  hourlyState.groupQueued =
    hourlyState.groupQueued && typeof hourlyState.groupQueued === "object"
      ? { ...hourlyState.groupQueued }
      : {};
  const touchedBuckets = new Set();
  const projectEnabled =
    typeof projectQueuePath === "string" && projectQueuePath.length > 0;
  const projectState = projectEnabled
    ? normalizeProjectState(cursors?.projectHourly)
    : null;
  if (projectState) {
    // Project bucket keys are `projectKey|source|hourStart`; this parser only
    // ever looks up keys whose middle segment is the devin source.
    projectState.buckets = stageProviderBuckets(projectState.buckets, (key) => {
      const last = key.lastIndexOf(BUCKET_SEPARATOR);
      const prev = last > 0 ? key.lastIndexOf(BUCKET_SEPARATOR, last - 1) : -1;
      const source = prev >= 0 ? key.slice(prev + 1, last) : "";
      return (
        (normalizeSourceInput(source) || DEFAULT_SOURCE) === DEVIN_SOURCE
      );
    });
  }
  const projectTouchedBuckets = projectEnabled ? new Set() : null;
  const projectMetaCache = projectEnabled ? new Map() : null;
  const publicRepoCache = projectEnabled ? new Map() : null;
  const projectContextBySession = projectEnabled ? new Map() : null;
  const cb = typeof onProgress === "function" ? onProgress : null;
  let eventsAggregated = 0;

  // The counted-conversation index is derived from the retained ledger: the
  // entry that paid a conversation's +1 keeps that share in its own totals,
  // even after every copy of the request vanished — no second persisted map.
  const countedConversations = new Set();
  for (const [requestId, entry] of Object.entries(requests)) {
    const totals = entry && typeof entry === "object" ? entry.totals : null;
    if (totals && Number.isSafeInteger(totals.conversation_count) && totals.conversation_count >= 1) {
      countedConversations.add(
        typeof entry.sessionId === "string" && entry.sessionId
          ? entry.sessionId
          : `request:${requestId}`,
      );
    }
  }

  for (let index = 0; index < events.length; index++) {
    const event = events[index];
    const bucketStart = toUtcHalfHourStart(new Date(event.tsMs).toISOString());
    if (!bucketStart) continue;

    const previous = requests[event.requestId];
    const previousTotals =
      previous?.totals && typeof previous.totals === "object" ? previous.totals : null;

    // Ownership recorded at first observation is authoritative. For a known
    // request the ledger's session/project/conversation share survive copy
    // deletion and fork timelines; for a new request the canonical retained
    // record supplies them exactly once.
    let projectKey = previous ? previous.projectKey || null : null;
    let projectRef = previous ? previous.projectRef || null : null;
    if (previous) {
      const priorConv = previousTotals ? previousTotals.conversation_count : 0;
      event.totals.conversation_count =
        Number.isSafeInteger(priorConv) && priorConv >= 0 ? priorConv : 0;
    } else {
      if (projectEnabled && event.sessionId) {
        let context = projectContextBySession.get(event.sessionId);
        if (context === undefined) {
          const startDir = event.workingDirectory
            ? wsl.mapWslCwdToUnc(event.workingDirectory, resolvedDb)
            : null;
          context = startDir
            ? await resolveProjectContextForPath({
                startDir,
                projectMetaCache,
                publicRepoCache,
                publicRepoResolver,
                projectState,
              })
            : null;
          projectContextBySession.set(event.sessionId, context || null);
        }
        projectKey = context?.projectKey || null;
        projectRef = context?.projectRef || null;
      }
      // A fork made only of copied requests pays no conversation of its own;
      // the first genuinely new request in a conversation pays it once.
      const convKey = event.sessionId || `request:${event.requestId}`;
      if (countedConversations.has(convKey)) {
        event.totals.conversation_count = 0;
      } else {
        event.totals.conversation_count = 1;
        countedConversations.add(convKey);
      }
    }

    const unchanged =
      previousTotals &&
      totalsKey(previousTotals) === totalsKey(event.totals) &&
      previous.bucketStart === bucketStart &&
      previous.model === event.model;
    if (!unchanged) {
      if (previousTotals && previous.bucketStart && previous.model) {
        const oldBucket = getHourlyBucket(
          hourlyState,
          DEVIN_SOURCE,
          previous.model,
          previous.bucketStart,
        );
        subtractTotals(oldBucket.totals, previousTotals);
        touchedBuckets.add(
          bucketKey(DEVIN_SOURCE, previous.model, previous.bucketStart),
        );
        if (projectEnabled && previous.projectKey) {
          const oldProjectBucket = getProjectBucket(
            projectState,
            previous.projectKey,
            DEVIN_SOURCE,
            previous.bucketStart,
            previous.projectRef || null,
          );
          subtractTotals(oldProjectBucket.totals, previousTotals);
          projectTouchedBuckets.add(
            projectBucketKey(previous.projectKey, DEVIN_SOURCE, previous.bucketStart),
          );
        }
      }

      const bucket = getHourlyBucket(hourlyState, DEVIN_SOURCE, event.model, bucketStart);
      addTotals(bucket.totals, event.totals);
      touchedBuckets.add(bucketKey(DEVIN_SOURCE, event.model, bucketStart));
      if (projectEnabled && projectKey) {
        const projectBucket = getProjectBucket(
          projectState,
          projectKey,
          DEVIN_SOURCE,
          bucketStart,
          projectRef,
        );
        addTotals(projectBucket.totals, event.totals);
        projectTouchedBuckets.add(
          projectBucketKey(projectKey, DEVIN_SOURCE, bucketStart),
        );
      }
      // The ledger records only what was added: owning session, model,
      // bucket, totals and the resolved project identity — never request text
      // or raw working paths.
      requests[event.requestId] = {
        sessionId:
          previous && typeof previous.sessionId === "string" && previous.sessionId
            ? previous.sessionId
            : event.sessionId,
        model: event.model,
        bucketStart,
        totals: event.totals,
        projectKey,
        projectRef,
        updatedAt: new Date().toISOString(),
      };
      eventsAggregated += 1;
    }
    if (cb) {
      cb({
        index: index + 1,
        total: events.length,
        recordsProcessed: index + 1,
        eventsAggregated,
        bucketsQueued: touchedBuckets.size,
      });
    }
  }

  const bucketsQueued = await enqueueTouchedBuckets({
    queuePath,
    hourlyState,
    touchedBuckets,
  });
  const projectBucketsQueued = projectEnabled
    ? await enqueueTouchedProjectBuckets({
        projectQueuePath,
        projectState,
        projectTouchedBuckets,
      })
      : 0;
  // If Devin wrote to the DB/WAL while we read, publish the pre-read
  // fingerprint so the next sync re-reads instead of acknowledging a snapshot
  // it never saw (same convention as parseUnslothIncremental).
  const finalFingerprint = devinSqliteFingerprint(resolvedDb);
  const updatedAt = new Date().toISOString();
  hourlyState.updatedAt = updatedAt;
  cursors.hourly = hourlyState;
  cursors.devin = {
    version: 1,
    requests,
    fingerprint: sameSqliteFingerprint(initialFingerprint, finalFingerprint)
      ? finalFingerprint
      : initialFingerprint,
    updatedAt,
  };
  if (projectState) {
    projectState.updatedAt = updatedAt;
    cursors.projectHourly = projectState;
  }
  return {
    recordsProcessed: rows.length,
    eventsAggregated,
    bucketsQueued,
    projectBucketsQueued,
  };
}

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

// Clients whose own ledger misses the input side of a gateway request (see the
// measurements above). Their gateway rows are credited to the client card.
const GATEWAY_CREDIT_SOURCES = new Set(["claude", "zcode"]);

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
function readAgent2ApiGatewayRowsForClient(clientSource, env = process.env, sqliteOptions = {}) {
  const dbPath = resolveAgent2ApiDbPath(env);
  if (!dbPath || !fssync.existsSync(dbPath)) return [];
  let rows;
  try {
    rows = readSqliteJsonRows(
      dbPath,
      "SELECT ts, client, client_model, model AS upstream_model, prompt_tokens, "
        + "completion_tokens, cache_read_tokens, status FROM requests ORDER BY ts",
      {
        label: "Agent2API",
        maxBuffer: 32 * 1024 * 1024,
        timeout: 30_000,
        readOnly: true,
        ...sqliteOptions,
      },
    );
  } catch (_error) {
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

function agent2ApiSqliteFingerprint(dbPath) {
  const fingerprint = sqliteSidecarFingerprint(dbPath);
  // -shm is reader bookkeeping: opening a WAL database can bump it without any
  // content change, so it must not force a rescan (same convention as Devin).
  delete fingerprint["-shm"];
  return fingerprint;
}

// Stage only the bucket objects this parser can mutate — the shared
// normalizers copy the bucket maps but alias each bucket/totals object, and
// the enqueue helpers stamp queuedKey before appendFile runs. Only
// agent2api-owned entries get private copies; every other provider's buckets
// stay shared read-only references (this parser never writes their keys).
function stageAgent2ApiBuckets(buckets) {
  const staged = {};
  for (const [key, bucket] of Object.entries(buckets || {})) {
    staged[key] =
      bucket && typeof bucket === "object" &&
      ["agent2api", "claude", "zcode"].includes(
        normalizeSourceInput(parseBucketKey(key).source) || DEFAULT_SOURCE,
      )
        ? {
            ...bucket,
            totals:
              bucket.totals && typeof bucket.totals === "object"
                ? { ...bucket.totals }
                : bucket.totals,
          }
        : bucket;
  }
  return staged;
}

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
  const lastRowId =
    Number.isSafeInteger(priorState.lastRowId) && priorState.lastRowId >= 0
      ? priorState.lastRowId
      : 0;
  if (!resolvedDb || !fssync.existsSync(resolvedDb)) {
    cursors.agent2api = { version: 1, lastRowId, updatedAt: new Date().toISOString() };
    return { recordsProcessed: 0, eventsAggregated: 0, bucketsQueued: 0 };
  }
  const initialFingerprint = agent2ApiSqliteFingerprint(resolvedDb);
  if (sameSqliteFingerprint(initialFingerprint, priorState.fingerprint)) {
    return { recordsProcessed: 0, eventsAggregated: 0, bucketsQueued: 0 };
  }

  // row_id comes from our own cursor (a validated safe integer), so inlining
  // it into the SQL is safe; readSqliteJsonRowsAsync takes no bind parameters.
  const rows = await readSqliteJsonRowsAsync(
    resolvedDb,
    "SELECT row_id, ts, client, client_model, model AS upstream_model, prompt_tokens, "
      + "completion_tokens, cache_read_tokens, status FROM requests WHERE row_id > "
      + String(lastRowId)
      + " ORDER BY row_id",
    {
      label: "Agent2API",
      maxBuffer: 32 * 1024 * 1024,
      timeout: 30_000,
      readOnly: true,
      throwOnReadFailure: true,
      ...sqliteOptions,
    },
  );

  const hourlyState = normalizeHourlyState(cursors?.hourly);
  hourlyState.buckets = stageAgent2ApiBuckets(hourlyState.buckets);
  const touchedBuckets = new Set();
  const cb = typeof onProgress === "function" ? onProgress : null;
  let eventsAggregated = 0;
  let maxRowId = lastRowId;

  for (let index = 0; index < rows.length; index++) {
    const row = rows[index] || {};
    const rowId = Number(row.row_id);
    const tsMs = Number(row.ts);
    // Only successful (HTTP 200) rows carry billed usage; failures record 0s,
    // so acknowledging them is safe and keeps the cursor moving.
    if (Number.isSafeInteger(rowId) && rowId > maxRowId) maxRowId = rowId;
    if (!Number.isSafeInteger(rowId) || !Number.isFinite(tsMs) || Number(row.status) !== 200) {
      continue;
    }
    const bucketStart = toUtcHalfHourStart(new Date(tsMs).toISOString());
    if (!bucketStart) continue;
    // A client this tracker parses keeps its own ledger, so its gateway row is
    // dropped to avoid counting the same round trip twice. Clients that cannot
    // self-certify the input side get the row credited to their own card; a
    // disabled source cannot receive it, so the row stays on the gateway card.
    const client = String(row.client || "").trim();
    const target = gatewayAttributionTarget(client, sourceAllowed);
    if (target === "skip") continue;
    const isCredit = target !== "gateway" && target !== "skip";
    const source = isCredit ? target : AGENT2API_SOURCE;
    const model = String(
      (isCredit ? row.upstream_model || row.client_model : row.client_model || row.upstream_model) || "",
    ).trim() || "unknown";
    const output = Number(row.completion_tokens) || 0;
    const cacheRead = Number(row.cache_read_tokens) || 0;
    // The gateway's prompt_tokens is INCLUSIVE of cache_read (its own
    // total_tokens is exactly prompt + completion), while the usage queue
    // sums disjoint components — so split fresh input out of the prompt.
    const prompt = Number(row.prompt_tokens) || 0;
    const input = Math.max(0, prompt - cacheRead);
    const total = prompt + output;
    const bucket = getHourlyBucket(hourlyState, source, model, bucketStart);
    const credit = isCredit
      ? gatewayCreditTotals(target, { input, cacheRead, cacheWrite: 0, output })
      : null;
    addTotals(bucket.totals, credit
      ? credit.totals
      : {
          input_tokens: input,
          cached_input_tokens: cacheRead,
          cache_creation_input_tokens: 0,
          output_tokens: output,
          reasoning_output_tokens: 0,
          total_tokens: total,
          billable_total_tokens: total,
          total_cost_usd: 0,
          conversation_count: 1,
        });
    touchedBuckets.add(bucketKey(source, model, bucketStart));
    eventsAggregated += 1;
    if (cb) {
      cb({
        index: index + 1,
        total: rows.length,
        recordsProcessed: index + 1,
        eventsAggregated,
        bucketsQueued: touchedBuckets.size,
      });
    }
  }

  const bucketsQueued = await enqueueTouchedBuckets({
    queuePath,
    hourlyState,
    touchedBuckets,
  });
  // If the gateway wrote to the DB/WAL while we read, publish the pre-read
  // fingerprint so the next sync re-reads instead of acknowledging a snapshot
  // it never saw (same convention as parseDevinIncremental).
  const finalFingerprint = agent2ApiSqliteFingerprint(resolvedDb);
  const updatedAt = new Date().toISOString();
  hourlyState.updatedAt = updatedAt;
  cursors.hourly = hourlyState;
  cursors.agent2api = {
    version: 1,
    lastRowId: maxRowId,
    fingerprint: sameSqliteFingerprint(initialFingerprint, finalFingerprint)
      ? finalFingerprint
      : initialFingerprint,
    updatedAt,
  };
  return { recordsProcessed: rows.length, eventsAggregated, bucketsQueued };
}

// Resolve who owns a gateway row. A client this tracker parses either keeps it
// (skip) or receives a credit — but only when that source is actually enabled:
// a disabled source cannot take the row, so it stays on the gateway card
// instead of silently vanishing from both cards.
function gatewayAttributionTarget(client, sourceAllowed) {
  const clientSource = gatewayClientSource(client);
  if (!clientSource) return "gateway";
  if (typeof sourceAllowed === "function" && !sourceAllowed(clientSource)) return "gateway";
  return GATEWAY_CREDIT_SOURCES.has(clientSource) ? clientSource : "skip";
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
const MAGPIE_SOURCE = "magpie";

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

// Same staging rule as Agent2API: only the buckets this parser can write —
// its own source and the claude credit — get private copies (the enqueue
// helper stamps queuedKey), every other provider stays shared.
function stageMagpieBuckets(buckets) {
  const staged = {};
  for (const [key, bucket] of Object.entries(buckets || {})) {
    staged[key] =
      bucket && typeof bucket === "object" &&
      ["magpie", "claude", "zcode"].includes(
        normalizeSourceInput(parseBucketKey(key).source) || DEFAULT_SOURCE,
      )
        ? {
            ...bucket,
            totals:
              bucket.totals && typeof bucket.totals === "object"
                ? { ...bucket.totals }
                : bucket.totals,
          }
        : bucket;
  }
  return staged;
}

function magpieFileEndsWithNewline(filePath, size) {
  if (!(size > 0)) return false;
  let fd;
  try {
    fd = fssync.openSync(filePath, "r");
    const buf = Buffer.alloc(1);
    const read = fssync.readSync(fd, buf, 0, 1, size - 1);
    return read === 1 && buf[0] === 0x0a;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try {
        fssync.closeSync(fd);
      } catch {
        /* ignore close failure */
      }
    }
  }
}

async function parseMagpieIncremental({ logPath, cursors, queuePath, onProgress, sourceAllowed } = {}) {
  await ensureDir(path.dirname(queuePath));
  const resolvedLog = logPath || resolveMagpieUsageLogPath();
  const priorState =
    cursors.magpie && typeof cursors.magpie === "object" ? cursors.magpie : {};
  const touchEmpty = (size, stat) => {
    cursors.magpie = {
      version: 1,
      size,
      ...(stat ? { mtimeMs: stat.mtimeMs, ino: stat.ino } : {}),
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
    touchEmpty(0, null);
    return { recordsProcessed: 0, eventsAggregated: 0, bucketsQueued: 0 };
  }

  // usage.jsonl is append-only; resume from the last committed byte and fall
  // back to 0 on truncation or inode change. A tail without its trailing "\n"
  // is a write in progress — leave its bytes unconsumed so the line is re-read
  // once complete instead of being skipped forever.
  const prevSize = Number(priorState.size) || 0;
  const inodeChanged =
    typeof priorState.ino === "number" && priorState.ino !== stat.ino;
  const startOffset = stat.size < prevSize || inodeChanged ? 0 : prevSize;

  const hourlyState = normalizeHourlyState(cursors?.hourly);
  hourlyState.buckets = stageMagpieBuckets(hourlyState.buckets);
  const touchedBuckets = new Set();
  const cb = typeof onProgress === "function" ? onProgress : null;
  let recordsProcessed = 0;
  let eventsAggregated = 0;

  if (stat.size > startOffset) {
    const endsWithNewline = magpieFileEndsWithNewline(resolvedLog, stat.size);
    let lastLine = "";
    const input = fssync.createReadStream(resolvedLog, {
      encoding: "utf8",
      start: startOffset,
      end: stat.size - 1,
    });
    const rl = readline.createInterface({ input, crlfDelay: Infinity });
    try {
      for await (const line of rl) {
        lastLine = line;
        if (!line || !line.trim()) continue;
        let record;
        try {
          record = JSON.parse(line);
        } catch {
          continue;
        }
        recordsProcessed += 1;
        if (!record || typeof record !== "object") continue;
        // Probe/control rows (model_list, provider_test, api_detect) are not
        // usage, whatever their status code says.
        if (record.kind) continue;
        const status = Number(record.status);
        if (!(status >= 200 && status < 300)) continue;
        const tsMs = Date.parse(String(record.t || ""));
        if (!Number.isFinite(tsMs)) continue;
        const bucketStart = toUtcHalfHourStart(new Date(tsMs).toISOString());
        if (!bucketStart) continue;
        const inputTokens = toNonNegativeNumber(record.in);
        const outputTokens = toNonNegativeNumber(record.out);
        const cacheRead = toNonNegativeNumber(record.cache_read);
        const cacheWrite = toNonNegativeNumber(record.cache_write);
        const total = inputTokens + outputTokens + cacheRead + cacheWrite;
        if (total <= 0) continue;
        // The gateway logs the issuing client. A client this tracker parses
        // keeps its own ledger, so its gateway row is dropped; clients that
        // cannot self-certify input get the row credited to their card; a
        // disabled source cannot receive it, so it stays on the gateway card.
        const target = gatewayAttributionTarget(record.agent, sourceAllowed);
        if (target === "skip") continue;
        const isCredit = target !== "gateway" && target !== "skip";
        const source = isCredit ? target : MAGPIE_SOURCE;
        const model =
          String(record.served || record.model || "").trim() || "unknown";
        const bucket = getHourlyBucket(hourlyState, source, model, bucketStart);
        const credit = isCredit
          ? gatewayCreditTotals(target, {
              input: inputTokens,
              cacheRead,
              cacheWrite,
              output: outputTokens,
            })
          : null;
        addTotals(bucket.totals, credit
          ? credit.totals
          : {
              input_tokens: inputTokens,
              cached_input_tokens: cacheRead,
              cache_creation_input_tokens: cacheWrite,
              output_tokens: outputTokens,
              reasoning_output_tokens: 0,
              total_tokens: total,
              billable_total_tokens: total,
              total_cost_usd: 0,
              conversation_count: 1,
            });
        touchedBuckets.add(bucketKey(source, model, bucketStart));
        eventsAggregated += 1;
        if (cb) {
          cb({
            index: recordsProcessed,
            total: recordsProcessed,
            recordsProcessed,
            eventsAggregated,
            bucketsQueued: touchedBuckets.size,
          });
        }
      }
    } catch {
      // Stream failure mid-read: drop this pass and keep the previous cursor so
      // the same byte range is retried exactly once next sync.
      cursors.magpie = { ...priorState, version: 1, updatedAt: new Date().toISOString() };
      return { recordsProcessed: 0, eventsAggregated: 0, bucketsQueued: 0 };
    }
    const trailingPartialBytes = endsWithNewline ? 0 : Buffer.byteLength(lastLine, "utf8");
    const committedSize = Math.max(startOffset, stat.size - trailingPartialBytes);
    const bucketsQueued = await enqueueTouchedBuckets({
      queuePath,
      hourlyState,
      touchedBuckets,
    });
    hourlyState.updatedAt = new Date().toISOString();
    cursors.hourly = hourlyState;
    touchEmpty(committedSize, stat);
    return { recordsProcessed, eventsAggregated, bucketsQueued };
  }

  touchEmpty(startOffset, stat);
  return { recordsProcessed: 0, eventsAggregated: 0, bucketsQueued: 0 };
}

// ─────────────────────────────────────────────────────────────────────────────
// One-shot repair: move historical Agent2API gateway rows to the attribution
// the live parsers use (2026-10-29). DSH rows leave the gateway card (its own
// ledger has them), ZCode rows leave it and credit input+cache to zcode, and
// the phantom conversation each Claude credit added is removed. Runs inside
// sync so it shares the real cursor state (v2 store) and the sync lock; the
// corrected bucket snapshots are appended to the queue, where the reader's
// last-wins rule makes them authoritative.
const GATEWAY_ATTRIBUTION_REPAIR_KEY = "gatewayClientAttribution_2026_10";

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
  const bound = Number(maxRowId);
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
  } = require("./gateway-attribution-repair");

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

// ─────────────────────────────────────────────────────────────────────────────
// Exact follow-up to the repair above: the delta pass can over-subtract a
// bucket (the DB knows more known-client rows than the queue counted) and the
// clamp then eats the unknown-client share in that same bucket. Rebuild the
// agent2api card from the DB instead — every row whose client this tracker
// cannot attribute is re-bucketed, and every historical agent2api row is
// replaced, so the card is exactly the unattributable traffic (no zero-token
// model rows left behind). The queue is rewritten with a backup, like the
// mimo repair; the uploader offset is reset because the bytes moved.
// 2026-11-30: rerun for Antigravity, whose gateway rows were previously
// unattributed and therefore duplicated its own ledger.
const AGENT2API_CARD_REBUILD_KEY = "gatewayAgent2ApiCardRebuild_2026_11";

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
  const consumedRowId = Number(cursors?.agent2api?.lastRowId);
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
  if (queueStatePath && fssync.existsSync(queueStatePath)) {
    try {
      const state = JSON.parse(fssync.readFileSync(queueStatePath, "utf8"));
      state.offset = 0;
      state.updatedAt = new Date().toISOString();
      fssync.writeFileSync(queueStatePath, JSON.stringify(state));
    } catch {
      /* queue state is advisory; the next upload pass re-derives it */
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

// Goose adapter extracted to src/lib/rollout/adapters/goose.js
// Droid adapter extracted to src/lib/rollout/adapters/droid.js

async function parseKilocodeIncremental({
  taskFiles,
  cursors,
  queuePath,
  onProgress,
  env,
} = {}) {
  await ensureDir(path.dirname(queuePath));
  const kilocodeState =
    cursors.kilocode && typeof cursors.kilocode === "object" ? cursors.kilocode : {};
  const seenIds = new Set(
    Array.isArray(kilocodeState.seenIds) ? kilocodeState.seenIds : [],
  );
  const fileOffsets =
    kilocodeState.fileOffsets && typeof kilocodeState.fileOffsets === "object"
      ? { ...kilocodeState.fileOffsets }
      : {};

  const files = Array.isArray(taskFiles)
    ? taskFiles
    : resolveKilocodeTaskFiles(env || process.env);

  if (files.length === 0) {
    cursors.kilocode = {
      ...kilocodeState,
      seenIds: Array.from(seenIds),
      fileOffsets,
      updatedAt: new Date().toISOString(),
    };
    return { recordsProcessed: 0, eventsAggregated: 0, bucketsQueued: 0 };
  }

  const hourlyState = normalizeHourlyState(cursors?.hourly);
  const touchedBuckets = new Set();
  const cb = typeof onProgress === "function" ? onProgress : null;
  let recordsProcessed = 0;
  let eventsAggregated = 0;

  for (let fileIdx = 0; fileIdx < files.length; fileIdx++) {
    const entry = files[fileIdx];
    const { filePath, taskUuid } = entry;
    let stat;
    try { stat = fssync.statSync(filePath); } catch { continue; }

    const prevEntry = fileOffsets[filePath];
    if (
      prevEntry &&
      Number(prevEntry.size) === stat.size &&
      Number(prevEntry.mtimeMs) === stat.mtimeMs
    ) {
      continue;
    }

    let raw;
    try { raw = fssync.readFileSync(filePath, "utf8"); } catch { continue; }
    let data;
    try { data = JSON.parse(raw); } catch { continue; }
    if (!Array.isArray(data)) continue;

    for (const msg of data) {
      if (!msg || typeof msg !== "object") continue;
      // `api_req_started` is the live billing record; `api_req_deleted` keeps
      // the same payload when a user removes a turn from the task (Cline-style
      // edit-and-retry) — tokens were already consumed by the provider, so we
      // still count them.
      if (msg.say !== "api_req_started" && msg.say !== "api_req_deleted") continue;
      if (typeof msg.text !== "string" || !msg.text.startsWith("{")) continue;

      let payload;
      try { payload = JSON.parse(msg.text); } catch { continue; }
      if (!payload || typeof payload !== "object") continue;

      const ts = Number(msg.ts);
      if (!Number.isFinite(ts) || ts <= 0) continue;

      const dedupKey = `${taskUuid}:${ts}`;
      recordsProcessed++;
      if (seenIds.has(dedupKey)) continue;

      const tokensIn = toNonNegativeInt(payload.tokensIn);
      const tokensOut = toNonNegativeInt(payload.tokensOut);
      const cacheReads = toNonNegativeInt(payload.cacheReads);
      const cacheWrites = toNonNegativeInt(payload.cacheWrites);
      if (tokensIn === 0 && tokensOut === 0 && cacheReads === 0 && cacheWrites === 0) {
        // See the roocode parser: `api_req_started` is written at request
        // START with zero tokens and back-filled in place (same ts) on
        // completion. Marking the placeholder seen would drop the
        // back-filled tokens forever when a sync races an in-flight request.
        continue;
      }

      const tsIso = new Date(ts).toISOString();
      const bucketStart = toUtcHalfHourStart(tsIso);
      if (!bucketStart) continue;

      const delta = {
        input_tokens: tokensIn,
        cached_input_tokens: cacheReads,
        cache_creation_input_tokens: cacheWrites,
        output_tokens: tokensOut,
        reasoning_output_tokens: 0,
        total_tokens: tokensIn + tokensOut + cacheReads + cacheWrites,
        conversation_count: 1,
      };

      const model = normalizeKilocodeProviderToModel(payload.inferenceProvider);
      const bucket = getHourlyBucket(hourlyState, "kilo-code", model, bucketStart);
      addTotals(bucket.totals, delta);
      touchedBuckets.add(bucketKey("kilo-code", model, bucketStart));
      seenIds.add(dedupKey);
      eventsAggregated++;
    }

    fileOffsets[filePath] = { size: stat.size, mtimeMs: stat.mtimeMs, ino: stat.ino };

    if (cb) {
      cb({
        index: fileIdx + 1,
        total: files.length,
        recordsProcessed,
        eventsAggregated,
        bucketsQueued: touchedBuckets.size,
      });
    }
  }

  // Cap seenIds to last 50k to bound cursor state size
  const seenArr = Array.from(seenIds);
  const cappedSeen = seenArr.length > 50_000 ? seenArr.slice(seenArr.length - 50_000) : seenArr;

  const bucketsQueued = await enqueueTouchedBuckets({ queuePath, hourlyState, touchedBuckets });
  const updatedAt = new Date().toISOString();
  hourlyState.updatedAt = updatedAt;
  cursors.hourly = hourlyState;
  cursors.kilocode = { ...kilocodeState, seenIds: cappedSeen, fileOffsets, updatedAt };

  return { recordsProcessed, eventsAggregated, bucketsQueued };
}

// Reads the first present numeric field. oh-my-pi emits `reasoningTokens`;
// OmO emits `reasoning`. Listing the accepted keys per provider keeps each
// one's accounting exact instead of guessing across both spellings.
function pickUsageInt(usage, fields) {
  for (const field of fields) {
    const raw = usage?.[field];
    if (raw == null) continue;
    const value = Number(raw);
    if (Number.isFinite(value)) return toNonNegativeInt(value);
  }
  return 0;
}

// Prefer the message-level timestamp (ms epoch), then the entry-level ISO
// string. Both must be real dates: a message stamped with a small placeholder
// number was accepted by the old `> 0` check and landed in the 1970-01-01
// bucket (seen in the cloud from three omp users).
const MIN_OMP_TIMESTAMP_MS = Date.UTC(2020, 0, 1);
function ompEntryTimestampMs(msg, entry) {
  const direct = Number(msg.timestamp);
  if (Number.isFinite(direct) && direct >= MIN_OMP_TIMESTAMP_MS) return direct;
  if (typeof entry.timestamp === "string" && entry.timestamp) {
    const parsed = Date.parse(entry.timestamp);
    if (Number.isFinite(parsed) && parsed >= MIN_OMP_TIMESTAMP_MS) return parsed;
  }
  return null;
}

// Tool results can be hundreds of MB, exceeding V8's ~2^29-character string
// limit without carrying usage. Skip them without decoding; assistant usage
// records are orders of magnitude smaller.
const OMP_LIKE_MAX_RECORD_BYTES = 64 * 1024 * 1024;
const OMP_USAGE_KEY_BYTES = Buffer.from('"usage"');

async function scanOmpLikeTranscript(filePath, startOffset, maxRecordBytes, onEntry, { mustContain = null } = {}) {
  let stream;
  try {
    stream = fssync.createReadStream(filePath, { start: startOffset });
  } catch {
    return startOffset;
  }
  let scannedEndOffset = startOffset;
  let committedEndOffset = startOffset;
  for await (const record of physicalJsonlRecords(stream, {
    invalidUtf8: "record",
    maxRecordBytes,
    mustContain,
  })) {
    scannedEndOffset += record.physicalBytes;
    if (record.terminated) {
      committedEndOffset = scannedEndOffset;
      if (record.oversized || !record.utf8Valid || !record.line || !record.line.trim()) continue;
      let entry;
      try { entry = JSON.parse(record.line); } catch { continue; }
      onEntry(entry);
      continue;
    }
    // A final incomplete record may still be in the process of being written.
    if (record.oversized || !record.utf8Valid || !record.line || !record.line.trim()) break;
    let entry;
    try { entry = JSON.parse(record.line); } catch { break; }
    onEntry(entry);
    committedEndOffset = scannedEndOffset;
    break;
  }
  return committedEndOffset;
}

// readline yields a file's final line even when its trailing newline has not
// been written yet. Committing those bytes would let a torn tail — a record
// half-written while this scan ran — be skipped forever: the cursor advances
// past it, the writer completes the line, and the completion is never read.
// Track the byte offset just past the last newline instead; un-terminated
// bytes stay unconsumed and the next pass re-reads them (per-record id dedup
// absorbs a complete-but-unterminated final line). For parsers that must keep
// readline because their streams mix in non-JSON lines that
// scanOmpLikeTranscript would never deliver to onEntry.
function trackJsonlTerminatedTail(stream, startOffset) {
  let terminatedEnd = -1;
  let bytesSeen = 0;
  const onChunk = (chunk) => {
    const nl = chunk.lastIndexOf("\n");
    if (nl >= 0) {
      terminatedEnd = bytesSeen + Buffer.byteLength(chunk.slice(0, nl + 1), "utf8");
    }
    bytesSeen += Buffer.byteLength(chunk, "utf8");
  };
  stream.on("data", onChunk);
  return {
    consumedOffset: () => startOffset + Math.max(terminatedEnd, 0),
    detach: () => stream.off("data", onChunk),
  };
}

// Shared implementation for the oh-my-pi session format. omp and omo both
// persist it verbatim, so they differ only in where the sessions live, which
// cursor namespace they own, and how reasoning tokens are spelled.
async function parseOmpLikeIncremental({
  sessionFiles,
  subagentFiles,
  cursors,
  queuePath,
  projectQueuePath,
  publicRepoResolver,
  onProgress,
  env,
  defaultModel,
  stateKey,
  source,
  resolveSessionFiles,
  resolveSubagentFiles,
  resolveDefaultModel,
  resolveFileCwd,
  reasoningFields,
  reasoningIncludedInOutput = false,
  maxRecordBytes = OMP_LIKE_MAX_RECORD_BYTES,
} = {}) {
  await ensureDir(path.dirname(queuePath));
  const projectEnabled = typeof projectQueuePath === "string" && projectQueuePath.length > 0;
  const providerState =
    cursors[stateKey] && typeof cursors[stateKey] === "object" ? cursors[stateKey] : {};
  const seenIds = new Set(Array.isArray(providerState.seenIds) ? providerState.seenIds : []);
  const projectSeenIds = new Set(
    Array.isArray(providerState.projectSeenIds) ? providerState.projectSeenIds : [],
  );
  const fileOffsets =
    providerState.fileOffsets && typeof providerState.fileOffsets === "object"
      ? { ...providerState.fileOffsets }
      : {};
  const projectFileOffsets =
    providerState.projectFileOffsets && typeof providerState.projectFileOffsets === "object"
      ? { ...providerState.projectFileOffsets }
      : {};

  const mainFiles = Array.isArray(sessionFiles)
    ? sessionFiles
    : resolveSessionFiles(env || process.env);
  // Subagent transcripts share the session format and count toward the same
  // provider totals; they're discovered separately because they nest below the
  // cwd level. When the caller supplies explicit sessionFiles (tests), don't
  // auto-resolve — keep the parse hermetic.
  const subFiles = Array.isArray(subagentFiles)
    ? subagentFiles
    : Array.isArray(sessionFiles)
      ? []
      : resolveSubagentFiles(env || process.env);
  const files = [...mainFiles, ...subFiles];
  const fallbackModel = defaultModel || resolveDefaultModel();

  if (files.length === 0) {
    cursors[stateKey] = {
      ...providerState,
      seenIds: Array.from(seenIds),
      fileOffsets,
      ...(projectEnabled
        ? {
            projectSeenIds: Array.from(projectSeenIds),
            projectFileOffsets,
          }
        : {}),
      updatedAt: new Date().toISOString(),
    };
    return {
      recordsProcessed: 0,
      eventsAggregated: 0,
      bucketsQueued: 0,
      projectBucketsQueued: 0,
    };
  }

  const hourlyState = normalizeHourlyState(cursors?.hourly);
  const touchedBuckets = new Set();
  const projectState = projectEnabled ? normalizeProjectState(cursors?.projectHourly) : null;
  const projectTouchedBuckets = projectEnabled ? new Set() : null;
  const projectMetaCache = projectEnabled ? new Map() : null;
  const publicRepoCache = projectEnabled ? new Map() : null;
  const cb = typeof onProgress === "function" ? onProgress : null;
  let recordsProcessed = 0;
  let eventsAggregated = 0;

  for (let fileIdx = 0; fileIdx < files.length; fileIdx++) {
    const filePath = files[fileIdx];
    let stat;
    try { stat = fssync.statSync(filePath); } catch { continue; }

    const prevEntry = fileOffsets[filePath] || {};
    const prevSize = Number(prevEntry.size) || 0;
    const prevIno = prevEntry.ino;
    // Re-read from start if file shrunk (truncate/rewrite) or inode changed.
    const inodeChanged = typeof prevIno === "number" && prevIno !== stat.ino;
    const startOffset = stat.size < prevSize || inodeChanged ? 0 : prevSize;
    if (stat.size <= startOffset) continue;

    const committedEndOffset = await scanOmpLikeTranscript(filePath, startOffset, maxRecordBytes, (entry) => {
      // First line of each file is type:"session" (header) — skip all
      // non-message records.
      if (!entry || entry.type !== "message") return;

      // Only assistant messages carry token usage.
      const msg = entry.message;
      if (!msg || msg.role !== "assistant") return;

      const usage = msg.usage;
      if (!usage || typeof usage !== "object") return;

      // Dedup by top-level entry id (8-char string assigned by oh-my-pi).
      const entryId = typeof entry.id === "string" && entry.id ? entry.id : null;
      if (!entryId) return;
      if (seenIds.has(entryId)) return;

      recordsProcessed++;

      const input = toNonNegativeInt(usage.input);
      const output = toNonNegativeInt(usage.output);
      const cacheRead = toNonNegativeInt(usage.cacheRead);
      const cacheWrite = toNonNegativeInt(usage.cacheWrite);
      const reasoningTokens = pickUsageInt(usage, reasoningFields);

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

      // Entries with no resolvable timestamp are skipped — they cannot be
      // placed in a bucket.
      const tsMs = ompEntryTimestampMs(msg, entry);
      if (tsMs == null) {
        seenIds.add(entryId);
        return;
      }

      const tsIso = new Date(tsMs).toISOString();
      const bucketStart = toUtcHalfHourStart(tsIso);
      if (!bucketStart) return;

      // Use provided totalTokens when available; otherwise sum all components.
      // OmO folds reasoning into output, so the fallback must not add it again.
      const totalTokens =
        Number.isFinite(Number(usage.totalTokens)) && Number(usage.totalTokens) > 0
          ? toNonNegativeInt(usage.totalTokens)
          : input + output + cacheRead + cacheWrite +
            (reasoningIncludedInOutput ? 0 : reasoningTokens);

      const model = normalizeModelInput(msg.model) || fallbackModel;

      const delta = {
        input_tokens: input,
        cached_input_tokens: cacheRead,
        cache_creation_input_tokens: cacheWrite,
        output_tokens: output,
        reasoning_output_tokens: reasoningTokens,
        total_tokens: totalTokens,
        conversation_count: 1,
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
    }, { mustContain: OMP_USAGE_KEY_BYTES });

    fileOffsets[filePath] = {
      size: committedEndOffset,
      mtimeMs: stat.mtimeMs,
      ino: stat.ino,
    };
  }

  // Project attribution has an independent cursor so upgrading an existing
  // installation can backfill already-consumed OMP sessions without adding
  // those messages to the total-usage buckets a second time. Current OMP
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

      const cwd = await resolveFileCwd(filePath);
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
      let committedEndOffset = stat.size;

      if (projectKey && projectRef) {
        committedEndOffset = await scanOmpLikeTranscript(filePath, startOffset, maxRecordBytes, (entry) => {
          const msg = entry?.type === "message" ? entry.message : null;
          const usage = msg?.role === "assistant" ? msg.usage : null;
          if (!usage || typeof usage !== "object") return;

          const entryId = typeof entry.id === "string" && entry.id ? entry.id : null;
          if (!entryId || projectSeenIds.has(entryId)) return;

          const input = toNonNegativeInt(usage.input);
          const output = toNonNegativeInt(usage.output);
          const cacheRead = toNonNegativeInt(usage.cacheRead);
          const cacheWrite = toNonNegativeInt(usage.cacheWrite);
          const reasoningTokens = pickUsageInt(usage, reasoningFields);
          if (
            input === 0 &&
            output === 0 &&
            cacheRead === 0 &&
            cacheWrite === 0 &&
            reasoningTokens === 0
          ) {
            projectSeenIds.add(entryId);
            return;
          }

          const tsMs = ompEntryTimestampMs(msg, entry);
          const bucketStart = tsMs == null
            ? null
            : toUtcHalfHourStart(new Date(tsMs).toISOString());
          if (!bucketStart) {
            projectSeenIds.add(entryId);
            return;
          }

          const totalTokens =
            Number.isFinite(Number(usage.totalTokens)) && Number(usage.totalTokens) > 0
              ? toNonNegativeInt(usage.totalTokens)
              : input + output + cacheRead + cacheWrite +
                (reasoningIncludedInOutput ? 0 : reasoningTokens);
          const delta = {
            input_tokens: input,
            cached_input_tokens: cacheRead,
            cache_creation_input_tokens: cacheWrite,
            output_tokens: output,
            reasoning_output_tokens: reasoningTokens,
            total_tokens: totalTokens,
            conversation_count: 1,
          };
          const projectBucket = getProjectBucket(
            projectState,
            projectKey,
            source,
            bucketStart,
            projectRef,
          );
          addTotals(projectBucket.totals, delta);
          projectTouchedBuckets.add(projectBucketKey(projectKey, source, bucketStart));
          projectSeenIds.add(entryId);
        }, { mustContain: OMP_USAGE_KEY_BYTES });
      }

      projectFileOffsets[filePath] = {
        size: committedEndOffset,
        mtimeMs: stat.mtimeMs,
        ino: stat.ino,
      };
    }
  }

  // Cap dedup set to last 10k IDs to bound cursor state size — same convention
  // as Kimi/CodeBuddy/Copilot so cursors.json doesn't grow unbounded.
  const seenArr = Array.from(seenIds);
  const cappedSeen =
    seenArr.length > 10_000 ? seenArr.slice(seenArr.length - 10_000) : seenArr;
  const projectSeenArr = Array.from(projectSeenIds);
  const cappedProjectSeen =
    projectSeenArr.length > 10_000
      ? projectSeenArr.slice(projectSeenArr.length - 10_000)
      : projectSeenArr;

  const bucketsQueued = await enqueueTouchedBuckets({
    queuePath,
    hourlyState,
    touchedBuckets,
  });
  const projectBucketsQueued = projectEnabled
    ? await enqueueTouchedProjectBuckets({
        projectQueuePath,
        projectState,
        projectTouchedBuckets,
      })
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
    ...(projectEnabled
      ? {
          projectSeenIds: cappedProjectSeen,
          projectFileOffsets,
        }
      : {}),
    updatedAt,
  };

  return { recordsProcessed, eventsAggregated, bucketsQueued, projectBucketsQueued };
}

async function parseOmpIncremental(options = {}) {
  return parseOmpLikeIncremental({
    ...options,
    stateKey: "omp",
    source: "omp",
    resolveSessionFiles: resolveOmpSessionFiles,
    resolveSubagentFiles: resolveOmpSubagentFiles,
    resolveDefaultModel: resolveOmpDefaultModel,
    resolveFileCwd: resolveOmpFileCwd,
    reasoningFields: ["reasoningTokens"],
  });
}

async function parseOmoIncremental(options = {}) {
  return parseOmpLikeIncremental({
    ...options,
    stateKey: "omo",
    source: "omo",
    resolveSessionFiles: resolveOmoSessionFiles,
    resolveSubagentFiles: resolveOmoSubagentFiles,
    resolveDefaultModel: resolveOmoDefaultModel,
    resolveFileCwd: resolveOmoFileCwd,
    reasoningFields: ["reasoningTokens", "reasoning"],
    reasoningIncludedInOutput: true,
  });
}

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

// Defense in depth for invariant 2 (no double-count). Two explicit overrides
// pointing at the same path (e.g. TOKENTRACKER_OMP_AGENT_DIR === TOKENTRACKER_PI_AGENT_DIR,
// or TOKENTRACKER_OMP_AGENT_DIR === PI_CODING_AGENT_DIR with ~/.pi present) bypass
// the install-signal disambiguator and would otherwise have both providers scan
// the same sessions directory under different `source` tags.
function piAgentDirCollidesWithOmp(env = process.env) {
  const piAgentDir = resolvePiAgentDir(env);
  const ompAgentDir = resolveOmpAgentDir(env);
  if (!piAgentDir || !ompAgentDir) return false;
  return path.resolve(piAgentDir) === path.resolve(ompAgentDir);
}

function omoAgentDirCollidesWithOmp(env = process.env) {
  const omoAgentDir = resolveOmoAgentDir(env);
  const ompAgentDir = resolveOmpAgentDir(env);
  if (!omoAgentDir || !ompAgentDir) return false;
  return path.resolve(omoAgentDir) === path.resolve(ompAgentDir);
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

  for (let fileIdx = 0; fileIdx < files.length; fileIdx++) {
    const filePath = files[fileIdx];
    let stat;
    try { stat = fssync.statSync(filePath); } catch { continue; }

    const prevEntry = fileOffsets[filePath] || {};
    const prevSize = Number(prevEntry.size) || 0;
    const prevIno = prevEntry.ino;
    const inodeChanged = typeof prevIno === "number" && prevIno !== stat.ino;
    const startOffset = stat.size < prevSize || inodeChanged ? 0 : prevSize;
    if (stat.size <= startOffset) continue;

    let stream;
    let streamedBytes = 0;
    let lastCompleteOffset = startOffset;
    try {
      stream = fssync.createReadStream(filePath, {
        encoding: "utf8",
        start: startOffset,
      });
    } catch { continue; }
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

    for await (const line of rl) {
      if (!line || !line.trim()) continue;
      let entry;
      try { entry = JSON.parse(line); } catch { continue; }

      const record = readEntry(entry);
      if (!record) continue;

      const msg = record.message;
      if (!msg || msg.role !== "assistant") continue;

      const usage = msg.usage;
      if (!usage || typeof usage !== "object") continue;

      const entryId = record.id;
      if (!entryId) continue;
      if (seenIds.has(entryId)) continue;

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
        continue;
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
        continue;
      }

      const tsIso = new Date(tsMs).toISOString();
      const bucketStart = toUtcHalfHourStart(tsIso);
      if (!bucketStart) continue;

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
        conversation_count: 1,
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
    }

    let postStat = stat;
    try { postStat = fssync.statSync(filePath); } catch {}
    fileOffsets[filePath] = {
      size: Math.min(lastCompleteOffset, postStat.size),
      mtimeMs: postStat.mtimeMs,
      ino: postStat.ino,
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

      const cwd = await resolveOmpFileCwd(filePath);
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
        for await (const line of rl) {
          if (!line || !line.trim()) continue;
          let entry;
          try { entry = JSON.parse(line); } catch { continue; }
          const record = readEntry(entry);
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
            conversation_count: 1,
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

function readMinimaxCodeEntry(entry) {
  if (!entry || typeof entry !== "object" || !entry.message) return null;
  return {
    id: typeof entry.message_id === "string" && entry.message_id ? entry.message_id : null,
    message: entry.message,
    timestamp: null,
  };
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
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// Craft Agents (lukilabs/craft-agents-oss) — passive JSONL reader
//
// Craft is a desktop Electron agent that wraps the Claude Agent SDK plus
// multiple LLM backends (Anthropic, OpenAI, Google, GitHub Copilot, OpenRouter,
// Groq, Mistral, DeepSeek, xAI, Bedrock, Vertex). It writes per-session JSONL
// files with a pre-aggregated SessionTokenUsage block on the FIRST line:
//
//   line 1: SessionHeader
//     {
//       "id": "260430-swift-river",
//       "model": "claude-sonnet-4-6",
//       "llmConnection": "anthropic-default",
//       "lastMessageAt": 1745003600000,
//       "tokenUsage": {
//         "inputTokens": 1234,            ← pure non-cached input
//         "outputTokens": 567,
//         "totalTokens": 9876,
//         "cacheReadTokens": 5500,
//         "cacheCreationTokens": 1100
//       }
//     }
//   line 2..N: StoredMessage records (we do not need them for token totals)
//
// Disk layout:
//   ~/.craft-agent/                    ← config dir (override: CRAFT_CONFIG_DIR)
//     config.json                      ← workspaces[].rootPath list
//     workspaces/<id>/sessions/<sid>/session.jsonl  (default)
//   <user-chosen-rootPath>/sessions/<sid>/session.jsonl  (custom workspaces)
//
// Workspaces can be relocated outside ~/.craft-agent, so we MUST read
// config.json to enumerate every rootPath rather than just globbing the
// default directory.
//
// Token semantics map directly onto TokenTracker conventions — `inputTokens`
// is already pure non-cached input (no Codex-style trap, see
// feedback_rollout_input_semantics.md). Re-parses are idempotent: the header
// is rewritten as the session grows, and we dedup by sessionId combined with
// the most-recent header byte length so a growing total replaces the old
// snapshot instead of double-counting.
// ─────────────────────────────────────────────────────────────────────────────

function resolveCraftConfigDir(env = process.env) {
  if (env.CRAFT_CONFIG_DIR) return env.CRAFT_CONFIG_DIR;
  const home = env.HOME || require("node:os").homedir();
  if (process.platform === "win32") {
    return pickWin32ProviderPath({
      env,
      nativeValue: path.join(home, ".craft-agent"),
      wslProviderDir: ".craft-agent",
    });
  }
  return path.join(home, ".craft-agent");
}

function resolveCraftWorkspaceRoots(env = process.env) {
  const configDir = resolveCraftConfigDir(env);
  if (!configDir) return [];
  const roots = new Set();
  // Always include the default workspaces directory so a fresh install (no
  // config.json yet) still gets discovered.
  const defaultWorkspaces = path.join(configDir, "workspaces");
  if (fssync.existsSync(defaultWorkspaces)) {
    try {
      for (const entry of fssync.readdirSync(defaultWorkspaces)) {
        const wsPath = path.join(defaultWorkspaces, entry);
        let stat;
        try { stat = fssync.statSync(wsPath); } catch { continue; }
        if (stat.isDirectory()) roots.add(wsPath);
      }
    } catch {
      // ignore
    }
  }
  // Layer in user-relocated workspaces from config.json.
  const configPath = path.join(configDir, "config.json");
  if (fssync.existsSync(configPath)) {
    try {
      const raw = fssync.readFileSync(configPath, "utf8");
      const cfg = JSON.parse(raw);
      const list = Array.isArray(cfg?.workspaces) ? cfg.workspaces : [];
      for (const ws of list) {
        const root = ws && typeof ws.rootPath === "string" ? ws.rootPath : null;
        if (root && fssync.existsSync(root)) roots.add(root);
      }
    } catch {
      // malformed config.json — fall back to default discovery only
    }
  }
  return Array.from(roots).sort((a, b) => a.localeCompare(b));
}

function resolveCraftSessionFiles(env = process.env) {
  const roots = resolveCraftWorkspaceRoots(env);
  if (roots.length === 0) return [];
  const files = [];
  for (const root of roots) {
    const sessionsDir = path.join(root, "sessions");
    if (!fssync.existsSync(sessionsDir)) continue;
    let entries;
    try { entries = fssync.readdirSync(sessionsDir); } catch { continue; }
    for (const sessionId of entries) {
      const sessionDir = path.join(sessionsDir, sessionId);
      let stat;
      try { stat = fssync.statSync(sessionDir); } catch { continue; }
      if (!stat.isDirectory()) continue;
      const filePath = path.join(sessionDir, "session.jsonl");
      if (fssync.existsSync(filePath)) files.push(filePath);
    }
  }
  files.sort((a, b) => a.localeCompare(b));
  return files;
}

function resolveCraftDefaultModel() {
  // Craft is a router. Per-session header carries the actual model.
  return "craft-unknown";
}

// Reasonix persists content-free cumulative usage beside each session JSONL.
// Reading only these telemetry sidecars keeps prompts and tool output private.
// Reasonix and Muse adapters extracted to src/lib/rollout/adapters/{reasonix,muse}.js
async function parseCraftIncremental({
  sessionFiles,
  cursors,
  queuePath,
  onProgress,
  env,
  defaultModel,
} = {}) {
  await ensureDir(path.dirname(queuePath));
  const craftState = cursors.craft && typeof cursors.craft === "object" ? cursors.craft : {};
  // Per-session previous totals so each re-parse only contributes the delta
  // of the running token totals (the header rewrites in place as the session
  // grows). Shape: { [sessionId]: { input, output, cacheRead, cacheWrite, total } }
  const sessionTotals =
    craftState.sessionTotals && typeof craftState.sessionTotals === "object"
      ? { ...craftState.sessionTotals }
      : {};

  const files = Array.isArray(sessionFiles)
    ? sessionFiles
    : resolveCraftSessionFiles(env || process.env);
  const fallbackModel = defaultModel || resolveCraftDefaultModel();

  if (files.length === 0) {
    cursors.craft = {
      ...craftState,
      sessionTotals,
      updatedAt: new Date().toISOString(),
    };
    return { recordsProcessed: 0, eventsAggregated: 0, bucketsQueued: 0 };
  }

  const hourlyState = normalizeHourlyState(cursors?.hourly);
  const touchedBuckets = new Set();
  const cb = typeof onProgress === "function" ? onProgress : null;
  let recordsProcessed = 0;
  let eventsAggregated = 0;

  for (let fileIdx = 0; fileIdx < files.length; fileIdx++) {
    const filePath = files[fileIdx];
    let stat;
    try { stat = fssync.statSync(filePath); } catch { continue; }

    // Read only the FIRST line — the SessionHeader carries the running totals.
    // Streaming the whole file would be wasted work since we don't use
    // per-message records for token accounting. We cap at 1 MiB to bound
    // memory if the first line is unexpectedly huge; real headers observed
    // in v0.9.0 are ~1–2 KiB so this is generous.
    let header = null;
    let parseError = null;
    let stream;
    try {
      stream = fssync.createReadStream(filePath, {
        encoding: "utf8",
        end: 1024 * 1024 - 1,
      });
    } catch { continue; }
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
    for await (const line of rl) {
      if (!line || !line.trim()) continue;
      try {
        header = JSON.parse(line);
      } catch (e) {
        parseError = e;
        header = null;
      }
      break;
    }
    rl.close();
    try { stream.destroy(); } catch {}

    if (!header || typeof header !== "object") {
      if (parseError && process.env.TOKENTRACKER_DEBUG) {
        process.stderr.write(
          `[craft] header parse failed for ${filePath}: ${parseError.message}\n`,
        );
      }
      continue;
    }
    const usage = header.tokenUsage;
    if (!usage || typeof usage !== "object") continue;

    const sessionId =
      typeof header.id === "string" && header.id
        ? header.id
        : (typeof header.sdkSessionId === "string" && header.sdkSessionId
            ? header.sdkSessionId
            : null);
    if (!sessionId) continue;

    recordsProcessed++;

    const totalInput = toNonNegativeInt(usage.inputTokens);
    const totalOutput = toNonNegativeInt(usage.outputTokens);
    const totalCacheRead = toNonNegativeInt(usage.cacheReadTokens);
    const totalCacheWrite = toNonNegativeInt(usage.cacheCreationTokens);
    const totalReported =
      Number.isFinite(Number(usage.totalTokens)) && Number(usage.totalTokens) > 0
        ? toNonNegativeInt(usage.totalTokens)
        : totalInput + totalOutput + totalCacheRead + totalCacheWrite;

    const prev = sessionTotals[sessionId] || {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      total: 0,
    };

    // Compute the delta since the last sync. Negative deltas mean the session
    // was reset/truncated — clamp to 0 and replace the snapshot.
    const dInput = Math.max(0, totalInput - prev.input);
    const dOutput = Math.max(0, totalOutput - prev.output);
    const dCacheRead = Math.max(0, totalCacheRead - prev.cacheRead);
    const dCacheWrite = Math.max(0, totalCacheWrite - prev.cacheWrite);
    const dTotal = Math.max(0, totalReported - prev.total);

    const nowMs = Date.now();

    if (dInput === 0 && dOutput === 0 && dCacheRead === 0 && dCacheWrite === 0) {
      // No new usage since last parse — but still update the snapshot in case
      // an earlier truncate left it stale, and refresh lastSeenAt so the
      // eviction policy treats the session as live.
      sessionTotals[sessionId] = {
        input: totalInput,
        output: totalOutput,
        cacheRead: totalCacheRead,
        cacheWrite: totalCacheWrite,
        total: totalReported,
        lastSeenAt: nowMs,
      };
      continue;
    }

    // Bucket on lastMessageAt (preferred) or createdAt — both ms epoch.
    let tsMs = null;
    const tsCandidates = [header.lastMessageAt, header.lastUsedAt, header.createdAt];
    for (const cand of tsCandidates) {
      if (Number.isFinite(Number(cand)) && Number(cand) > 0) {
        tsMs = Number(cand);
        break;
      }
    }
    if (tsMs == null) tsMs = stat.mtimeMs;
    if (!Number.isFinite(tsMs) || tsMs <= 0) continue;

    const tsIso = new Date(tsMs).toISOString();
    const bucketStart = toUtcHalfHourStart(tsIso);
    if (!bucketStart) continue;

    const model = normalizeModelInput(header.model) || fallbackModel;

    // conversation_count: 1 the first time we see a session, 0 on subsequent
    // syncs of the same session. NOTE: this differs from omp/Claude which
    // count one-per-assistant-message. Cross-provider "conversations" totals
    // are therefore not directly comparable — Craft's are per-session.
    const delta = {
      input_tokens: dInput,
      cached_input_tokens: dCacheRead,
      cache_creation_input_tokens: dCacheWrite,
      output_tokens: dOutput,
      reasoning_output_tokens: 0,
      total_tokens: dTotal > 0 ? dTotal : dInput + dOutput + dCacheRead + dCacheWrite,
      conversation_count: prev.total === 0 ? 1 : 0,
    };

    const bucket = getHourlyBucket(hourlyState, "craft", model, bucketStart);
    addTotals(bucket.totals, delta);
    touchedBuckets.add(bucketKey("craft", model, bucketStart));
    eventsAggregated++;

    sessionTotals[sessionId] = {
      input: totalInput,
      output: totalOutput,
      cacheRead: totalCacheRead,
      cacheWrite: totalCacheWrite,
      total: totalReported,
      lastSeenAt: nowMs,
    };

    if (cb) {
      cb({
        index: fileIdx + 1,
        total: files.length,
        recordsProcessed,
        eventsAggregated,
        bucketsQueued: touchedBuckets.size,
      });
    }
  }

  // Cap session-totals map at 5k entries to bound cursor state size. Evict by
  // lastSeenAt (least-recently-seen first) so that long-lived sessions stay
  // tracked even when many newer one-shot sessions cycle through. Insertion
  // order would silently re-zero a long-running session and double-count its
  // total on the next sync.
  const entries = Object.entries(sessionTotals);
  let capped = sessionTotals;
  if (entries.length > 5000) {
    entries.sort((a, b) => (a[1]?.lastSeenAt || 0) - (b[1]?.lastSeenAt || 0));
    capped = Object.fromEntries(entries.slice(entries.length - 5000));
  }

  const bucketsQueued = await enqueueTouchedBuckets({
    queuePath,
    hourlyState,
    touchedBuckets,
  });
  const updatedAt = new Date().toISOString();
  hourlyState.updatedAt = updatedAt;
  cursors.hourly = hourlyState;
  cursors.craft = {
    ...craftState,
    sessionTotals: capped,
    updatedAt,
  };

  return { recordsProcessed, eventsAggregated, bucketsQueued };
}

// ─────────────────────────────────────────────────────────────────────────────
// GitHub Copilot CLI — OpenTelemetry JSONL exporter
// User must opt in by setting:
//   COPILOT_OTEL_ENABLED=true
//   COPILOT_OTEL_EXPORTER_TYPE=file
//   COPILOT_OTEL_FILE_EXPORTER_PATH=$HOME/.copilot/otel/copilot-otel-...jsonl
// We scan both known default directories plus the env-overridden path.
// ─────────────────────────────────────────────────────────────────────────────

function resolveCopilotOtelPaths(env = process.env) {
  const home = env.HOME || require("node:os").homedir();
  const paths = new Set();
  const scanDir = (dir) => {
    if (!fssync.existsSync(dir)) return;
    try {
      for (const entry of fssync.readdirSync(dir)) {
        if (entry.endsWith(".jsonl")) paths.add(path.join(dir, entry));
      }
    } catch (_e) {}
  };
  if (process.platform !== "win32" || wsl.shouldProbeNative(env)) {
    for (const dir of [
      path.join(home, ".copilot", "otel"),
      path.join(home, ".copilot-otel"),
    ]) {
      scanDir(dir);
    }
  }
  if (process.platform === "win32") {
    if (wsl.shouldProbeWsl(env)) {
      for (const providerDir of [".copilot/otel", ".copilot-otel"]) {
        const wslDir = wsl.discoverWslHome(providerDir, { env });
        if (wslDir) scanDir(wslDir);
      }
    }
  }
  const explicit = env.COPILOT_OTEL_FILE_EXPORTER_PATH;
  if (typeof explicit === "string" && explicit.trim() && fssync.existsSync(explicit)) {
    paths.add(explicit);
  }
  return Array.from(paths).sort();
}

function isCopilotChatSpan(record) {
  if (!record || typeof record !== "object") return false;
  // Skip metric records (resource + scopeMetrics) which have no chat usage data
  if (record.scopeMetrics) return false;
  const opName = record?.attributes?.["gen_ai.operation.name"];
  // Both Copilot CLI (Span shape with type:"span") and Copilot Chat extension
  // (OTEL JS SDK LogRecord shape with event.name:"gen_ai.client.inference.operation.details")
  // mark chat completions with gen_ai.operation.name === "chat".
  if (opName === "chat") return true;
  if (record.type === "span" && typeof record.name === "string" && record.name.startsWith("chat ")) {
    return true;
  }
  return false;
}

function copilotOtelTimeToMs(value) {
  if (!Array.isArray(value) || value.length < 2) return null;
  const seconds = Number(value[0]);
  const nanos = Number(value[1]);
  if (!Number.isFinite(seconds)) return null;
  const ns = Number.isFinite(nanos) ? nanos : 0;
  return Math.round(seconds * 1000 + ns / 1_000_000);
}

function pickCopilotModel(attrs) {
  const candidates = [attrs?.["gen_ai.response.model"], attrs?.["gen_ai.request.model"]];
  for (const c of candidates) {
    if (typeof c === "string" && c.trim()) return c.trim();
  }
  return null;
}

const COPILOT_PARSER_VERSION = 3;
const COPILOT_USAGE_CLAIM_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const COPILOT_USAGE_CLAIM_MAX_ENTRIES = 10_000;

function pruneCopilotUsageClaims(
  events,
  nowMs = Date.now(),
  maxEntries = COPILOT_USAGE_CLAIM_MAX_ENTRIES,
) {
  const cutoffMs = nowMs - COPILOT_USAGE_CLAIM_RETENTION_MS;
  const retained = [];
  for (const event of Array.isArray(events) ? events : []) {
    if (!event || typeof event !== "object" || event.consumed === true) {
      continue;
    }
    const storedFirstSeenAtMs = Number(event.firstSeenAtMs);
    const firstSeenAtMs =
      Number.isFinite(storedFirstSeenAtMs) && storedFirstSeenAtMs > 0
        ? storedFirstSeenAtMs
        : nowMs;
    if (firstSeenAtMs < cutoffMs) continue;
    retained.push(
      firstSeenAtMs === storedFirstSeenAtMs
        ? event
        : { ...event, firstSeenAtMs },
    );
  }
  return retained.length > maxEntries
    ? retained.slice(retained.length - maxEntries)
    : retained;
}

function replaceCopilotUsageClaims(
  target,
  nowMs = Date.now(),
  maxEntries = COPILOT_USAGE_CLAIM_MAX_ENTRIES,
) {
  if (!Array.isArray(target)) return;
  const retained = pruneCopilotUsageClaims(target, nowMs, maxEntries);
  target.splice(0, target.length, ...retained);
}

function isCopilotV1ChatSpan(record) {
  if (!record || record.type !== "span") return false;
  const opName = record?.attributes?.["gen_ai.operation.name"];
  if (opName === "chat") return true;
  return typeof record.name === "string" && record.name.startsWith("chat ");
}

function copilotLineHash(line) {
  return crypto.createHash("sha256").update(line).digest("hex");
}

function incrementMapCount(map, key, amount = 1) {
  map.set(key, (map.get(key) || 0) + amount);
}

function getCopilotResponseId(attrs = {}) {
  const responseId = attrs["gen_ai.response.id"];
  return typeof responseId === "string" && responseId.trim() ? responseId.trim() : "";
}

// v2 preferred spanContext for every OTEL envelope. Chat-extension LogRecords
// can share that nested context across several model requests, so keep the old
// key only for the one envelope that owns top-level traceId/spanId: CLI spans.
function getCopilotLegacyDedupKey(record, attrs = record?.attributes || {}) {
  const traceId = record?.traceId || record?.spanContext?.traceId || "";
  const spanId = record?.spanId || record?.spanContext?.spanId || "";
  const responseId = getCopilotResponseId(attrs);
  return traceId && spanId ? `${traceId}:${spanId}` : responseId ? `resp:${responseId}` : null;
}

function getCopilotDedupKey(record, attrs = record?.attributes || {}) {
  const responseId = getCopilotResponseId(attrs);
  if (!isCopilotV1ChatSpan(record)) {
    return responseId ? `resp:${responseId}` : null;
  }

  const traceId = record?.traceId || "";
  const spanId = record?.spanId || "";
  return traceId && spanId
    ? `${traceId}:${spanId}`
    : responseId
      ? `resp:${responseId}`
      : null;
}

function copilotOtelAggregateKey(model, bucketStart) {
  return JSON.stringify([model, bucketStart]);
}

function addCopilotOtelAggregate(aggregates, model, bucketStart, delta) {
  const key = copilotOtelAggregateKey(model, bucketStart);
  let totals = aggregates.get(key);
  if (!totals) {
    totals = initTotals();
    aggregates.set(key, totals);
  }
  addTotals(totals, delta);
}

function copilotTotalsCover(existing, required) {
  if (!existing || typeof existing !== "object") return false;
  for (const field of [
    "input_tokens",
    "cached_input_tokens",
    "cache_creation_input_tokens",
    "output_tokens",
    "reasoning_output_tokens",
    "total_tokens",
    "billable_total_tokens",
    "conversation_count",
  ]) {
    const actual = Number(existing[field] || 0);
    const needed = Number(required?.[field] || 0);
    if (!Number.isFinite(actual) || !Number.isFinite(needed) || actual < needed) {
      return false;
    }
  }
  return true;
}

function extractCopilotOtelUsage(record) {
  if (!isCopilotChatSpan(record)) return null;

  const attrs = record.attributes || {};
  const inputRaw = toNonNegativeInt(attrs["gen_ai.usage.input_tokens"]);
  const output = toNonNegativeInt(attrs["gen_ai.usage.output_tokens"]);
  const cacheRead = toNonNegativeInt(
    attrs["gen_ai.usage.cache_read.input_tokens"] ??
      attrs["gen_ai.usage.cache_read_input_tokens"] ??
      attrs["gen_ai.usage.cached_input_tokens"],
  );
  // Copilot CLI: cache_write.input_tokens; Copilot Chat extension: cache_creation.input_tokens
  const cacheWrite = toNonNegativeInt(
    attrs["gen_ai.usage.cache_write.input_tokens"] ??
      attrs["gen_ai.usage.cache_creation.input_tokens"] ??
      attrs["gen_ai.usage.cache_write_input_tokens"] ??
      attrs["gen_ai.usage.cache_creation_input_tokens"],
  );
  // Copilot CLI: reasoning.output_tokens; Copilot Chat extension: reasoning_tokens
  const reasoning = toNonNegativeInt(
    attrs["gen_ai.usage.reasoning.output_tokens"] ??
      attrs["gen_ai.usage.reasoning_tokens"] ??
      attrs["gen_ai.usage.reasoning_output_tokens"],
  );
  const reasoningClamped = Math.min(reasoning, output);
  const outputWithoutReasoning = Math.max(0, output - reasoningClamped);
  const cliSpan = isCopilotV1ChatSpan(record);
  // CLI input includes both cache reads and writes. Chat-extension LogRecords
  // expose cache creation separately, so preserve their existing input-minus-read semantics.
  const cacheReadClamped = Math.min(cacheRead, inputRaw);
  const cacheWriteClamped = Math.min(
    cacheWrite,
    Math.max(0, inputRaw - cacheReadClamped),
  );
  const cacheWriteForAccounting = cliSpan ? cacheWriteClamped : cacheWrite;
  const input = Math.max(
    0,
    inputRaw - cacheReadClamped - (cliSpan ? cacheWriteClamped : 0),
  );
  const totalInteresting =
    input +
    outputWithoutReasoning +
    cacheReadClamped +
    cacheWriteForAccounting +
    reasoningClamped;
  if (totalInteresting === 0) return null;

  // CLI Span uses endTime/startTime; Chat extension LogRecord uses hrTime/hrTimeObserved.
  const tsMs =
    copilotOtelTimeToMs(record.endTime) ||
    copilotOtelTimeToMs(record.startTime) ||
    copilotOtelTimeToMs(record.hrTime) ||
    copilotOtelTimeToMs(record.hrTimeObserved);
  if (!tsMs) return null;
  const bucketStart = toUtcHalfHourStart(new Date(tsMs).toISOString());
  if (!bucketStart) return null;

  const model =
    normalizeCopilotAppModel(pickCopilotModel(attrs)) ||
    COPILOT_APP_DEFAULT_MODEL;
  const cliSessionId =
    typeof attrs["gen_ai.conversation.id"] === "string"
      ? attrs["gen_ai.conversation.id"].trim()
      : "";
  const matchBase = {
    sessionId: cliSessionId,
    model,
    output: outputWithoutReasoning,
    cacheRead: cacheReadClamped,
    cacheWrite: cacheWriteClamped,
    reasoning: reasoningClamped,
    tsMs,
  };
  return {
    bucketStart,
    cliSpan,
    cliSessionId,
    delta: {
      input_tokens: input,
      cached_input_tokens: cacheReadClamped,
      cache_creation_input_tokens: cacheWriteForAccounting,
      output_tokens: outputWithoutReasoning,
      reasoning_output_tokens: reasoningClamped,
      total_tokens:
        input +
        outputWithoutReasoning +
        cacheReadClamped +
        cacheWriteForAccounting +
        reasoningClamped,
      conversation_count: 1,
    },
    matchBase,
    model,
    tsMs,
  };
}

function copilotUsageMatchKey({
  sessionId,
  model,
  input,
  output,
  cacheRead,
  cacheWrite,
  reasoning,
}) {
  return [
    sessionId || "",
    normalizeCopilotAppModel(model) || COPILOT_APP_DEFAULT_MODEL,
    toNonNegativeInt(input),
    toNonNegativeInt(output),
    toNonNegativeInt(cacheRead),
    toNonNegativeInt(cacheWrite),
    toNonNegativeInt(reasoning),
  ].join("|");
}

function createCopilotStoreUsageMatcher(events) {
  const candidates = new Map();
  for (const event of Array.isArray(events) ? events : []) {
    if (!event || typeof event !== "object") continue;
    if (event.consumed === true) continue;
    const tsMs = Number(event.tsMs);
    if (!Number.isFinite(tsMs) || tsMs <= 0) continue;
    const key = copilotUsageMatchKey(event);
    const list = candidates.get(key) || [];
    list.push({ tsMs, event });
    candidates.set(key, list);
  }
  for (const list of candidates.values()) {
    list.sort((a, b) => a.tsMs - b.tsMs);
  }
  return {
    consume(event, toleranceMs = 2_000) {
      const tsMs = Number(event?.tsMs);
      if (!Number.isFinite(tsMs) || tsMs <= 0) return false;
      const key = copilotUsageMatchKey(event || {});
      const list = candidates.get(key);
      if (!list || list.length === 0) return false;
      let bestIndex = -1;
      let bestDistance = Infinity;
      for (let i = 0; i < list.length; i++) {
        const distance = Math.abs(list[i].tsMs - tsMs);
        if (distance <= toleranceMs && distance < bestDistance) {
          bestIndex = i;
          bestDistance = distance;
        }
      }
      if (bestIndex < 0) return false;
      const [matched] = list.splice(bestIndex, 1);
      matched.event.consumed = true;
      return true;
    },
  };
}

// v2 may already have advanced the file cursor while collapsing several Chat
// extension LogRecords that shared one nested spanContext. Recompute only that
// envelope's historical contribution and apply the delta to the existing
// Copilot buckets. CLI spans are deliberately left alone: their v2 key was the
// correct top-level traceId:spanId key, and session-store adoption can coexist
// with the OTEL parser.
async function migrateCopilotChatLogRecordDedup({
  files,
  fileOffsets,
  hourlyState,
  touchedBuckets,
  seenIds,
} = {}) {
  // A v2 cursor can retain an offset for a rotated or deleted OTEL file that
  // is no longer returned by discovery. Its historical contribution cannot be
  // reconciled, but the stale offset must not block migration of new files.
  const availableFiles = new Set(Array.isArray(files) ? files : []);
  for (const filePath of Object.keys(fileOffsets || {})) {
    if (!availableFiles.has(filePath)) delete fileOffsets[filePath];
  }
  const trackedFiles = Object.keys(fileOffsets || {}).filter(
    (filePath) => Number(fileOffsets[filePath]?.size) > 0,
  );
  if (trackedFiles.length === 0) {
    return { applied: true, changed: false };
  }

  const oldSeen = new Set();
  const newSeen = new Set();
  const oldTotals = new Map();
  const newTotals = new Map();

  for (const filePath of files) {
    if (!Object.prototype.hasOwnProperty.call(fileOffsets, filePath)) continue;
    const prevEntry = fileOffsets[filePath] || {};
    const prevSize = Number(prevEntry.size) || 0;
    if (prevSize <= 0) continue;

    let stat;
    try {
      stat = fssync.statSync(filePath);
    } catch (_e) {
      return { applied: false, reason: "a previously parsed OTEL file is unreadable" };
    }
    if (
      stat.size < prevSize ||
      (typeof prevEntry.ino === "number" && stat.ino !== prevEntry.ino)
    ) {
      return { applied: false, reason: "a previously parsed OTEL file changed during migration" };
    }

    let stream;
    try {
      stream = fssync.createReadStream(filePath, {
        encoding: "utf8",
        start: 0,
        end: prevSize - 1,
      });
      const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
      try {
        for await (const line of rl) {
          if (!line || !line.trim()) continue;
          let record;
          try {
            record = JSON.parse(line);
          } catch (_e) {
            continue;
          }
          const usage = extractCopilotOtelUsage(record);
          if (!usage || usage.cliSpan) continue;

          const oldKey = getCopilotLegacyDedupKey(record, record.attributes || {});
          const oldDuplicate = oldKey && oldSeen.has(oldKey);
          if (oldKey) oldSeen.add(oldKey);
          if (!oldDuplicate) {
            addCopilotOtelAggregate(
              oldTotals,
              usage.model,
              usage.bucketStart,
              usage.delta,
            );
          }

          const newKey = getCopilotDedupKey(record, record.attributes || {});
          const newDuplicate = newKey && newSeen.has(newKey);
          if (newKey) newSeen.add(newKey);
          if (!newDuplicate) {
            addCopilotOtelAggregate(
              newTotals,
              usage.model,
              usage.bucketStart,
              usage.delta,
            );
          }
        }
      } finally {
        rl.close();
      }
    } catch (_e) {
      return { applied: false, reason: "an OTEL file could not be scanned" };
    } finally {
      stream?.destroy();
    }
  }

  const keys = new Set([...oldTotals.keys(), ...newTotals.keys()]);
  // Only keys that existed in the v2 contribution need coverage validation.
  // A key that exists only in newTotals is a newly recovered Chat request; its
  // old contribution is zero, so an absent old bucket is expected.
  for (const key of oldTotals.keys()) {
    const [model, bucketStart] = JSON.parse(key);
    const oldUsage = oldTotals.get(key) || initTotals();
    if (!copilotTotalsCover(
      hourlyState.buckets[bucketKey("copilot", model, bucketStart)]?.totals,
      oldUsage,
    )) {
      return {
        applied: false,
        reason: "existing Copilot buckets do not cover the old OTEL contribution",
      };
    }
  }

  let changed = false;
  for (const key of keys) {
    const [model, bucketStart] = JSON.parse(key);
    const oldUsage = oldTotals.get(key) || initTotals();
    const newUsage = newTotals.get(key) || initTotals();
    if (totalsKey(oldUsage) === totalsKey(newUsage)) continue;
    const bucket = getHourlyBucket(hourlyState, "copilot", model, bucketStart);
    subtractTotals(bucket.totals, oldUsage);
    addTotals(bucket.totals, newUsage);
    touchedBuckets.add(bucketKey("copilot", model, bucketStart));
    changed = true;
  }

  for (const id of newSeen) seenIds.add(id);
  return { applied: true, changed };
}

// Migration helper: stream the bytes v1 already saw (0 -> prevSize), classify
// whether the file contains old CLI spans v1 processed, and whether it also
// contains v2-only chat records v1 skipped. Mixed files must be replayed, but
// their old CLI lines are skipped by hash so history does not double-count.
async function scanCopilotV1MigrationFile(filePath, maxBytes) {
  const result = {
    v1Processed: false,
    v2OnlyChat: false,
    v1LineHashes: new Map(),
  };
  if (!maxBytes || maxBytes <= 0) return result;
  try {
    const stream = fssync.createReadStream(filePath, {
      encoding: "utf8",
      start: 0,
      end: maxBytes - 1,
    });
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
    try {
      for await (const line of rl) {
        if (!line || !line.trim()) continue;
        let record;
        try {
          record = JSON.parse(line);
        } catch (_e) {
          continue;
        }
        // Must mirror v1's isCopilotChatSpan exactly: BOTH the
        // gen_ai.operation.name path AND the legacy name-prefix fallback.
        // Missing the second path lets metric-free files of name-only CLI spans
        // look like "v1 skipped" -> offset reset -> re-read -> double-count.
        if (isCopilotV1ChatSpan(record)) {
          result.v1Processed = true;
          incrementMapCount(result.v1LineHashes, copilotLineHash(line));
        } else if (isCopilotChatSpan(record)) {
          result.v2OnlyChat = true;
        }
      }
    } finally {
      rl.close();
      stream.destroy();
    }
  } catch (_e) {}
  return result;
}

async function copilotOtelCursorHasLegacyCliUsage(cursors) {
  const state =
    cursors?.copilot && typeof cursors.copilot === "object"
      ? cursors.copilot
      : {};
  if (state.legacyCliHistory === true) return true;
  if (state.usageClaimsComplete === true) return false;
  const offsets =
    state.fileOffsets && typeof state.fileOffsets === "object"
      ? state.fileOffsets
      : {};
  const entries = Object.entries(offsets).filter(
    ([, entry]) => Number(entry?.size) > 0,
  );
  const hasSeenIds =
    Array.isArray(state.seenIds) && state.seenIds.length > 0;
  if (entries.length === 0) return hasSeenIds;
  for (const [filePath, entry] of entries) {
    let stat;
    try {
      stat = fssync.statSync(filePath);
    } catch (_e) {
      return true;
    }
    if (
      stat.size < Number(entry?.size) ||
      (typeof entry?.ino === "number" && stat.ino !== entry.ino)
    ) {
      return true;
    }
    const scan = await scanCopilotV1MigrationFile(
      filePath,
      Number(entry?.size) || 0,
    );
    if (scan.v1Processed) return true;
  }
  return false;
}

async function parseCopilotIncremental({
  otelPaths,
  cursors,
  queuePath,
  onProgress,
  env,
  skipCliSpans = false,
  storeUsageEvents,
} = {}) {
  await ensureDir(path.dirname(queuePath));
  const copilotState = cursors.copilot && typeof cursors.copilot === "object" ? cursors.copilot : {};
  const seenIds = new Set(Array.isArray(copilotState.seenIds) ? copilotState.seenIds : []);
  const priorVersion = Number(copilotState.version) || 1;
  const fileOffsetsRaw =
    copilotState.fileOffsets && typeof copilotState.fileOffsets === "object"
      ? copilotState.fileOffsets
      : {};
  const fileOffsets = { ...fileOffsetsRaw };
  const claimNowMs = Date.now();
  const recentOtelUsageEvents = pruneCopilotUsageClaims(
    copilotState.recentUsageEvents,
    claimNowMs,
  );
  replaceCopilotUsageClaims(storeUsageEvents, claimNowMs, Infinity);
  const hadPriorUsageHistory =
    seenIds.size > 0 || Object.keys(fileOffsetsRaw).length > 0;
  let usageClaimsComplete =
    copilotState.usageClaimsComplete === true || !hadPriorUsageHistory;
  const files = Array.isArray(otelPaths) && otelPaths.length > 0
    ? otelPaths
    : resolveCopilotOtelPaths(env || process.env);
  const hourlyState = normalizeHourlyState(cursors?.hourly);
  const touchedBuckets = new Set();
  const migrationSkipLineHashes = new Map();
  let cursorVersion = COPILOT_PARSER_VERSION;
  // One-shot v1->v2 migration:
  // - pure v2-only files: clear offset and re-read all skipped Chat records
  // - pure v1 CLI files: preserve offset to avoid replaying history beyond seenIds
  // - mixed files: clear offset, but skip old v1 CLI lines by hash during replay
  if (priorVersion < 2) {
    for (const filePath of Object.keys(fileOffsets)) {
      const prevSize = Number(fileOffsets[filePath]?.size) || 0;
      const scan = await scanCopilotV1MigrationFile(filePath, prevSize);
      if (!scan.v1Processed) {
        delete fileOffsets[filePath];
      } else if (scan.v2OnlyChat) {
        delete fileOffsets[filePath];
        migrationSkipLineHashes.set(filePath, scan.v1LineHashes);
      }
    }
  }

  // v2 used spanContext as the fallback key for Chat-extension LogRecords.
  // Those records can share one context across multiple model requests, so
  // repair the already-counted file prefix before switching to response.id.
  // If the prefix cannot be verified, leave the cursor at v2 and retry on the
  // next sync rather than replaying it with a different deduplication scheme.
  if (priorVersion === 2) {
    const migration = await migrateCopilotChatLogRecordDedup({
      files,
      fileOffsets,
      hourlyState,
      touchedBuckets,
      seenIds,
    });
    if (!migration.applied) {
      return {
        recordsProcessed: 0,
        eventsAggregated: 0,
        bucketsQueued: 0,
        usageClaims: recentOtelUsageEvents,
      };
    }
  }

  if (files.length === 0) {
    cursors.copilot = {
      ...copilotState,
      version: cursorVersion,
      seenIds: Array.from(seenIds),
      fileOffsets,
      recentUsageEvents: recentOtelUsageEvents,
      usageClaimsComplete,
      updatedAt: new Date().toISOString(),
    };
    return {
      recordsProcessed: 0,
      eventsAggregated: 0,
      bucketsQueued: 0,
      usageClaims: recentOtelUsageEvents,
    };
  }
  const cb = typeof onProgress === "function" ? onProgress : null;
  let recordsProcessed = 0;
  let eventsAggregated = 0;
  const storeUsageMatcher = createCopilotStoreUsageMatcher(storeUsageEvents);

  for (let fileIdx = 0; fileIdx < files.length; fileIdx++) {
    const filePath = files[fileIdx];
    let stat;
    try {
      stat = fssync.statSync(filePath);
    } catch (_e) {
      continue;
    }
    const prevEntry = fileOffsets[filePath] || {};
    const prevSize = Number(prevEntry.size) || 0;
    const prevIno = prevEntry.ino;
    // Re-read from start if (a) file shrunk (truncate/rewrite in place) or
    // (b) inode changed (rotator deleted + recreated at same path). Without
    // the inode check, a rotator producing a same-or-larger file would leave
    // the old offset stuck and skip the new file's prefix forever.
    const inodeChanged = typeof prevIno === "number" && prevIno !== stat.ino;
    const startOffset = stat.size < prevSize || inodeChanged ? 0 : prevSize;
    if (stat.size <= startOffset) continue;

    let stream;
    try {
      stream = fssync.createReadStream(filePath, { encoding: "utf8", start: startOffset });
    } catch (_e) {
      continue;
    }
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });

    for await (const line of rl) {
      if (!line || !line.trim()) continue;
      const skipLineHashes = migrationSkipLineHashes.get(filePath);
      if (skipLineHashes && skipLineHashes.size > 0) {
        const lineHash = copilotLineHash(line);
        const skipCount = skipLineHashes.get(lineHash) || 0;
        if (skipCount > 0) {
          if (skipCount === 1) skipLineHashes.delete(lineHash);
          else skipLineHashes.set(lineHash, skipCount - 1);
          continue;
        }
      }
      let record;
      try {
        record = JSON.parse(line);
      } catch (_e) {
        continue;
      }
      recordsProcessed++;
      if (!isCopilotChatSpan(record)) continue;

      const attrs = record.attributes || {};
      // Dedup: CLI puts traceId/spanId at the top level; the Chat extension
      // file exporter writes LogRecord-shaped entries without either, but
      // gen_ai.response.id is per-LLM-call unique.
      const dedupKey = getCopilotDedupKey(record, attrs);
      if (dedupKey && seenIds.has(dedupKey)) continue;
      const cliSpan = isCopilotV1ChatSpan(record);
      if (skipCliSpans && cliSpan) {
        if (dedupKey) seenIds.add(dedupKey);
        continue;
      }

      const usage = extractCopilotOtelUsage(record);
      if (!usage) continue;
      if (usage.cliSpan && !usage.cliSessionId) usageClaimsComplete = false;
      const matchedStoreUsage =
        usage.cliSpan &&
        storeUsageMatcher.consume({
          ...usage.matchBase,
          input: usage.delta.input_tokens,
        });
      if (matchedStoreUsage) {
        if (dedupKey) seenIds.add(dedupKey);
        continue;
      }

      const bucket = getHourlyBucket(
        hourlyState,
        "copilot",
        usage.model,
        usage.bucketStart,
      );
      addTotals(bucket.totals, usage.delta);
      touchedBuckets.add(bucketKey("copilot", usage.model, usage.bucketStart));
      eventsAggregated++;
      if (usage.cliSpan && usage.cliSessionId) {
        recentOtelUsageEvents.push({
          ...usage.matchBase,
          input: usage.delta.input_tokens,
          firstSeenAtMs: claimNowMs,
        });
      }
      if (dedupKey) seenIds.add(dedupKey);

      if (cb) {
        cb({
          index: fileIdx + 1,
          total: files.length,
          recordsProcessed,
          eventsAggregated,
          bucketsQueued: touchedBuckets.size,
        });
      }
    }

    // Re-stat after readline drains: file may have been appended during the
    // parse loop. Without this, those new lines would be replayed next run
    // (dedup catches records with traceId+spanId, but spans missing either
    // would be double-counted).
    let postStat = stat;
    try {
      postStat = fssync.statSync(filePath);
    } catch (_e) {}
    fileOffsets[filePath] = { size: postStat.size, mtimeMs: postStat.mtimeMs, ino: postStat.ino };
  }

  // Cap dedup set to last 10k IDs to bound state size
  const seenArr = Array.from(seenIds);
  const cappedSeen = seenArr.length > 10_000 ? seenArr.slice(seenArr.length - 10_000) : seenArr;
  const retainedRecentOtelUsageEvents = pruneCopilotUsageClaims(
    recentOtelUsageEvents,
  );
  replaceCopilotUsageClaims(storeUsageEvents, Date.now(), Infinity);

  const bucketsQueued = await enqueueTouchedBuckets({ queuePath, hourlyState, touchedBuckets });
  const updatedAt = new Date().toISOString();
  hourlyState.updatedAt = updatedAt;
  cursors.hourly = hourlyState;
  cursors.copilot = {
    ...copilotState,
    version: cursorVersion,
    seenIds: cappedSeen,
    fileOffsets,
    recentUsageEvents: retainedRecentOtelUsageEvents,
    usageClaimsComplete,
    updatedAt,
  };

  return {
    recordsProcessed,
    eventsAggregated,
    bucketsQueued,
    usageClaims: recentOtelUsageEvents,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// GitHub Copilot local runtime — session-store.db assistant_usage_events
//
// Copilot CLI 1.0.70+ persists one row per LLM request here. The Copilot App
// uses the same runtime, so this is the only local source that remains complete
// when one session moves App -> CLI -> App (or the reverse). data.db only keeps
// the App-owned portion of those sessions.
// ─────────────────────────────────────────────────────────────────────────────

const COPILOT_STORE_CURSOR_VERSION = 2;
const COPILOT_STORE_LEGACY_MODEL = "github-copilot-legacy";

function resolveCopilotDbPaths({ fileName, overrideEnvKey }, env = process.env) {
  const home =
    process.platform === "win32"
      ? env.USERPROFILE || env.HOME || require("node:os").homedir()
      : env.HOME || require("node:os").homedir();
  const paths = new Set();
  const addDbPath = (dbPath) => {
    const normalized = normalizeCopilotDbPath(dbPath, env);
    if (normalized) paths.add(normalized);
  };
  const addHome = (homePath) => {
    const normalizedHome = normalizeCopilotDbPath(homePath, env);
    if (normalizedHome) addDbPath(path.join(normalizedHome, fileName));
  };

  if (typeof env[overrideEnvKey] === "string" && env[overrideEnvKey].trim()) {
    addDbPath(env[overrideEnvKey]);
  }
  if (typeof env.COPILOT_HOME === "string" && env.COPILOT_HOME.trim()) {
    addHome(env.COPILOT_HOME);
  }

  addDbPath(path.join(home, ".copilot", fileName));

  return Array.from(paths).sort();
}

function resolveCopilotSessionStorePaths(env = process.env) {
  return resolveCopilotDbPaths(
    {
      fileName: "session-store.db",
      overrideEnvKey: "TOKENTRACKER_COPILOT_SESSION_STORE_DB",
    },
    env,
  );
}

function copilotStoreRowKey(row) {
  if (!row) return null;
  return crypto
    .createHash("sha256")
    .update(
      JSON.stringify([
        row.max_id ?? row.id,
        row.session_id,
        row.model,
        row.input_tokens,
        row.output_tokens,
        row.cache_read_tokens,
        row.cache_write_tokens,
        row.reasoning_tokens,
        row.created_at,
      ]),
    )
    .digest("hex");
}

function copilotStoreEventFingerprint(row) {
  const sessionId =
    typeof row?.session_id === "string" ? row.session_id.trim() : "";
  if (!sessionId) return null;
  const normalized = normalizeCopilotSessionStoreUsage(row);
  const timestamp =
    parseCopilotAppTimestamp(row?.created_at) ||
    `invalid:${String(row?.created_at ?? "")}`;
  return crypto
    .createHash("sha256")
    .update(
      JSON.stringify([
        sessionId,
        normalizeCopilotAppModel(row?.model) || COPILOT_APP_DEFAULT_MODEL,
        normalized.input_tokens,
        normalized.output_tokens,
        normalized.cached_input_tokens,
        normalized.cache_creation_input_tokens,
        normalized.reasoning_output_tokens,
        timestamp,
      ]),
    )
    .digest("hex");
}

function normalizeCopilotFingerprintCounts(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const result = {};
  for (const [fingerprint, count] of Object.entries(value)) {
    const normalized = toNonNegativeInt(count);
    if (/^[a-f0-9]{64}$/.test(fingerprint) && normalized > 0) {
      result[fingerprint] = normalized;
    }
  }
  return result;
}

function normalizeCopilotPendingMalformedEvents(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const result = {};
  for (const [id, fingerprint] of Object.entries(value)) {
    const normalizedId = toNonNegativeInt(id);
    if (normalizedId > 0) {
      result[normalizedId] =
        typeof fingerprint === "string" ? fingerprint : "";
    }
  }
  return result;
}

function incrementCopilotFingerprintCount(counts, fingerprint) {
  if (!fingerprint) return;
  counts[fingerprint] = toNonNegativeInt(counts[fingerprint]) + 1;
}

function latestCopilotTimestamp(first, second) {
  const values = [first, second]
    .map((value) => parseCopilotAppTimestamp(value))
    .filter(Boolean);
  if (values.length === 0) return null;
  return values.reduce((latest, value) => (value > latest ? value : latest));
}

function omitCopilotLegacyCatchupState(state) {
  const clean = { ...(state || {}) };
  delete clean.pendingCatchupMaxId;
  delete clean.pendingCatchupFingerprint;
  delete clean.pendingLegacyCatchup;
  return clean;
}

function readCopilotSessionStoreMetadata(
  dbPath,
  sqliteOptions = {},
  cursorId = 0,
) {
  const tables = readSqliteJsonRows(
    dbPath,
    "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('assistant_usage_events', 'schema_version')",
    {
      label: "GitHub Copilot session store",
      maxBuffer: 4 * 1024 * 1024,
      timeout: 10_000,
      readOnly: true,
      throwOnReadFailure: true,
      ...sqliteOptions,
    },
  );
  const names = new Set(tables.map((row) => row?.name).filter(Boolean));
  if (!names.has("assistant_usage_events")) {
    return { active: false, schemaVersion: null, maxId: 0 };
  }
  const maxRows = readSqliteJsonRows(
    dbPath,
    `
      SELECT
        id AS max_id,
        session_id,
        model,
        input_tokens,
        output_tokens,
        cache_read_tokens,
        cache_write_tokens,
        reasoning_tokens,
        created_at
      FROM assistant_usage_events
      ORDER BY id DESC
      LIMIT 1
    `.trim(),
    {
      label: "GitHub Copilot session store",
      maxBuffer: 4 * 1024 * 1024,
      timeout: 10_000,
      readOnly: true,
      throwOnReadFailure: true,
      ...sqliteOptions,
    },
  );
  let schemaVersion = null;
  if (names.has("schema_version")) {
    const versionRows = readSqliteJsonRows(
      dbPath,
      "SELECT version FROM schema_version LIMIT 1",
      {
        label: "GitHub Copilot session store",
        maxBuffer: 4 * 1024 * 1024,
        timeout: 10_000,
        readOnly: true,
        throwOnReadFailure: true,
        ...sqliteOptions,
      },
    );
    schemaVersion = toNonNegativeInt(versionRows[0]?.version);
  }
  let cursorRowKey = null;
  const normalizedCursorId = toNonNegativeInt(cursorId);
  if (normalizedCursorId > 0) {
    if (normalizedCursorId === toNonNegativeInt(maxRows[0]?.max_id)) {
      cursorRowKey = copilotStoreRowKey(maxRows[0]);
    } else {
      const cursorRows = readSqliteJsonRows(
        dbPath,
        `
          SELECT
            id,
            session_id,
            model,
            input_tokens,
            output_tokens,
            cache_read_tokens,
            cache_write_tokens,
            reasoning_tokens,
            created_at
          FROM assistant_usage_events
          WHERE id = ${normalizedCursorId}
          LIMIT 1
        `.trim(),
        {
          label: "GitHub Copilot session store",
          maxBuffer: 4 * 1024 * 1024,
          timeout: 10_000,
          readOnly: true,
          throwOnReadFailure: true,
          ...sqliteOptions,
        },
      );
      cursorRowKey = copilotStoreRowKey(cursorRows[0]);
    }
  }
  return {
    active: true,
    schemaVersion,
    maxId: toNonNegativeInt(maxRows[0]?.max_id),
    lastRowKey: copilotStoreRowKey(maxRows[0]),
    lastEventAt: parseCopilotAppTimestamp(maxRows[0]?.created_at),
    cursorRowKey,
  };
}

function describeCopilotSessionStoreDb(dbPath, sqliteOptions = {}) {
  let snap = null;
  try {
    snap = snapshotSqliteDb(dbPath);
    const metadata = readCopilotSessionStoreMetadata(snap.path, sqliteOptions);
    if (!metadata.active) {
      return {
        path: dbPath,
        active: false,
        schemaVersion: metadata.schemaVersion,
        eventCount: 0,
        lastEventId: 0,
        lastEventAt: null,
      };
    }
    const countRows = readSqliteJsonRows(
      snap.path,
      "SELECT COUNT(*) AS event_count FROM assistant_usage_events",
      {
        label: "GitHub Copilot session store",
        maxBuffer: 4 * 1024 * 1024,
        timeout: 10_000,
        readOnly: true,
        throwOnReadFailure: true,
        ...sqliteOptions,
      },
    );
    return {
      path: dbPath,
      active: true,
      schemaVersion: metadata.schemaVersion,
      eventCount: toNonNegativeInt(countRows[0]?.event_count),
      lastEventId: metadata.maxId,
      lastEventAt: metadata.lastEventAt,
    };
  } finally {
    if (snap) snap.cleanup();
  }
}

function readCopilotSessionStoreUsageRowsWhere(
  dbPath,
  whereClause,
  sqliteOptions = {},
) {
  return readSqliteJsonRows(
    dbPath,
    `
      SELECT
        id,
        session_id,
        model,
        input_tokens,
        output_tokens,
        cache_read_tokens,
        cache_write_tokens,
        reasoning_tokens,
        token_details_json,
        created_at
      FROM assistant_usage_events
      WHERE ${whereClause}
      ORDER BY id ASC
    `.trim(),
    {
      label: "GitHub Copilot session store",
      maxBuffer: 64 * 1024 * 1024,
      timeout: 60_000,
      readOnly: true,
      throwOnReadFailure: true,
      ...sqliteOptions,
    },
  );
}

function readCopilotSessionStoreUsageRows(dbPath, lastId, sqliteOptions = {}) {
  return readCopilotSessionStoreUsageRowsWhere(
    dbPath,
    `id > ${toNonNegativeInt(lastId)}`,
    sqliteOptions,
  );
}

function readCopilotSessionStoreUsageRowsByIds(
  dbPath,
  ids,
  sqliteOptions = {},
) {
  const normalizedIds = [
    ...new Set(
      (Array.isArray(ids) ? ids : [])
        .map(toNonNegativeInt)
        .filter((id) => id > 0),
    ),
  ];
  const rows = [];
  for (let start = 0; start < normalizedIds.length; start += 500) {
    const chunk = normalizedIds.slice(start, start + 500);
    rows.push(
      ...readCopilotSessionStoreUsageRowsWhere(
        dbPath,
        `id IN (${chunk.join(",")})`,
        sqliteOptions,
      ),
    );
  }
  return rows.sort((a, b) => toNonNegativeInt(a?.id) - toNonNegativeInt(b?.id));
}

function parseCopilotStoreTokenDetails(raw) {
  if (typeof raw !== "string" || !raw.trim()) return null;
  let entries;
  try {
    entries = JSON.parse(raw);
  } catch (_e) {
    return null;
  }
  if (!Array.isArray(entries)) return null;
  const totals = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
  let recognized = 0;
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    const count = toNonNegativeInt(entry.tokenCount);
    switch (entry.tokenType) {
      case "input":
        totals.input += count;
        recognized++;
        break;
      case "cache_read":
        totals.cacheRead += count;
        recognized++;
        break;
      case "cache_write":
        totals.cacheWrite += count;
        recognized++;
        break;
      case "output":
        totals.output += count;
        recognized++;
        break;
      default:
        break;
    }
  }
  return recognized > 0 ? totals : null;
}

function copilotStoreRecentEvent(row, firstSeenAtMs = Date.now()) {
  const tsIso = parseCopilotAppTimestamp(row?.created_at);
  const tsMs = tsIso ? Date.parse(tsIso) : NaN;
  const sessionId =
    typeof row?.session_id === "string" ? row.session_id.trim() : "";
  if (!sessionId || !Number.isFinite(tsMs) || tsMs <= 0) return null;
  const normalized = normalizeCopilotSessionStoreUsage(row);
  return {
    id: toNonNegativeInt(row?.id),
    sessionId,
    model: normalizeCopilotAppModel(row?.model) || COPILOT_APP_DEFAULT_MODEL,
    input: normalized.input_tokens,
    output: normalized.output_tokens,
    cacheRead: normalized.cached_input_tokens,
    cacheWrite: normalized.cache_creation_input_tokens,
    reasoning: normalized.reasoning_output_tokens,
    tsMs,
    firstSeenAtMs,
  };
}

function normalizeCopilotSessionStoreUsage(row) {
  const inputRaw = toNonNegativeInt(row?.input_tokens);
  const outputRaw = toNonNegativeInt(row?.output_tokens);
  const reasoning = toNonNegativeInt(row?.reasoning_tokens);
  const details = parseCopilotStoreTokenDetails(row?.token_details_json);
  let input;
  let cacheRead;
  let cacheWrite;
  let output;
  let precision = "fallback";

  if (
    details &&
    details.input + details.cacheRead + details.cacheWrite === inputRaw &&
    details.output === outputRaw
  ) {
    input = details.input;
    cacheRead = details.cacheRead;
    cacheWrite = details.cacheWrite;
    output = details.output;
    precision = "exact";
  } else {
    cacheRead = Math.min(toNonNegativeInt(row?.cache_read_tokens), inputRaw);
    cacheWrite = Math.min(
      toNonNegativeInt(row?.cache_write_tokens),
      Math.max(0, inputRaw - cacheRead),
    );
    input = Math.max(0, inputRaw - cacheRead - cacheWrite);
    output = outputRaw;
  }

  const reasoningClamped = Math.min(reasoning, output);
  const outputWithoutReasoning = Math.max(0, output - reasoningClamped);
  return {
    input_tokens: input,
    cached_input_tokens: cacheRead,
    cache_creation_input_tokens: cacheWrite,
    output_tokens: outputWithoutReasoning,
    reasoning_output_tokens: reasoningClamped,
    total_tokens:
      input + cacheRead + cacheWrite + outputWithoutReasoning + reasoningClamped,
    precision,
  };
}

async function parseCopilotSessionStoreIncremental({
  dbPath,
  dbPaths,
  cursors,
  queuePath,
  onProgress,
  env,
  sqliteOptions,
  backfillOnFirstRun = false,
  excludeSessionIdsOnFirstRun,
  excludeSessionTotalsOnFirstRun,
  expectedFingerprints,
  otelUsageEvents,
} = {}) {
  await ensureDir(path.dirname(queuePath));
  const paths = Array.isArray(dbPaths)
    ? dbPaths
    : dbPath
      ? [dbPath]
      : resolveCopilotSessionStorePaths(env || process.env);
  const storeState =
    cursors.copilotStore && typeof cursors.copilotStore === "object"
      ? cursors.copilotStore
      : {};
  const dbStates =
    storeState.dbs && typeof storeState.dbs === "object" ? { ...storeState.dbs } : {};
  let uniquePaths = uniqueCopilotDbPaths(
    paths,
    env || process.env,
    Object.keys(dbStates),
  );
  const migratedAliasPaths = coalesceCopilotDbStatesByIdentity(
    dbStates,
    uniquePaths,
    mergeCopilotStoreAliasStates,
  );
  uniquePaths = uniquePaths.filter(
    (dbPath) => !migratedAliasPaths.has(dbPath),
  );
  const seenSessions = new Set(
    Array.isArray(storeState.seenSessions) ? storeState.seenSessions : [],
  );
  const excludedFirstRunSessions = new Set(
    Array.isArray(excludeSessionIdsOnFirstRun)
      ? excludeSessionIdsOnFirstRun.filter((value) => typeof value === "string" && value)
      : [],
  );
  const excludedFirstRunTotals =
    excludeSessionTotalsOnFirstRun &&
    typeof excludeSessionTotalsOnFirstRun === "object" &&
    !Array.isArray(excludeSessionTotalsOnFirstRun)
      ? excludeSessionTotalsOnFirstRun
      : {};
  const legacyResiduals = new Map();
  const claimNowMs = Date.now();
  const recentEvents = pruneCopilotUsageClaims(
    storeState.recentEvents,
    claimNowMs,
  );
  replaceCopilotUsageClaims(otelUsageEvents, claimNowMs, Infinity);
  const otelUsageMatcher = createCopilotStoreUsageMatcher(otelUsageEvents);
  const hourlyState = normalizeHourlyState(cursors?.hourly);
  const touchedBuckets = new Set();
  const cb = typeof onProgress === "function" ? onProgress : null;
  const updatedAt = new Date(claimNowMs).toISOString();
  let activeDbCount = 0;
  let adoptedThisRun = false;
  let recordsProcessed = 0;
  let eventsAggregated = 0;
  let dbErrors = 0;
  const canonicalDbPaths = [];
  const globalAdoptionPending = storeState.active !== true;

  for (const resolvedDb of uniquePaths) {
    const dbState =
      dbStates[resolvedDb] && typeof dbStates[resolvedDb] === "object"
        ? dbStates[resolvedDb]
        : {};
    const seenEventCounts = normalizeCopilotFingerprintCounts(
      dbState.seenEventCounts,
    );
    let pendingMalformedEvents = normalizeCopilotPendingMalformedEvents(
      dbState.pendingMalformedEvents,
    );
    let fingerprint = null;
    let snap = null;
    try {
      fingerprint = sqliteSidecarFingerprint(resolvedDb);
      const expectedFingerprint = expectedFingerprints?.[resolvedDb];
      if (
        expectedFingerprint &&
        !sameSqliteFingerprint(fingerprint, expectedFingerprint)
      ) {
        dbStates[resolvedDb] = {
          ...omitCopilotLegacyCatchupState(dbState),
          adoptionDeferredAt: updatedAt,
          updatedAt,
        };
        continue;
      }
      const currentIno = fingerprint?.db?.ino;
      const priorLastId = toNonNegativeInt(dbState.lastId);
      snap = snapshotSqliteDb(resolvedDb);
      const metadata = readCopilotSessionStoreMetadata(
        snap.path,
        sqliteOptions,
        priorLastId,
      );
      if (!metadata.active) {
        dbStates[resolvedDb] = {
          ...omitCopilotLegacyCatchupState(dbState),
          schemaVersion: metadata.schemaVersion,
          lastError: null,
          lastErrorAt: null,
          updatedAt,
        };
        continue;
      }

      const inodeChanged =
        typeof dbState.dbIno === "number" &&
        typeof currentIno === "number" &&
        dbState.dbIno !== currentIno;
      const cursorRowChanged =
        priorLastId > 0 &&
        typeof dbState.lastRowKey === "string" &&
        dbState.lastRowKey !== metadata.cursorRowKey;
      const idRegressed = metadata.maxId < priorLastId;
      const resetDetected =
        Boolean(dbState.adoptedAt) && (idRegressed || cursorRowChanged);
      const needsFingerprintSeed =
        Boolean(dbState.adoptedAt) &&
        priorLastId > 0 &&
        Object.keys(seenEventCounts).length === 0;
      const resetWithoutFingerprintHistory =
        resetDetected && needsFingerprintSeed;
      const reconcileAllRows =
        (resetDetected || inodeChanged) && !resetWithoutFingerprintHistory;
      const needsAdoption =
        globalAdoptionPending ||
        !dbState.adoptedAt ||
        resetDetected;
      const baselineOnly =
        resetWithoutFingerprintHistory ||
        (needsAdoption && !resetDetected && !backfillOnFirstRun);
      const incrementalRows = readCopilotSessionStoreUsageRows(
        snap.path,
        reconcileAllRows || baselineOnly || needsFingerprintSeed ? 0 : priorLastId,
        sqliteOptions,
      );
      const pendingRetryRows = resetDetected || reconcileAllRows
        ? []
        : readCopilotSessionStoreUsageRowsByIds(
            snap.path,
            Object.keys(pendingMalformedEvents),
            sqliteOptions,
          );
      const pendingRetryIds = new Set(
        pendingRetryRows.map((row) => toNonNegativeInt(row?.id)),
      );
      if (resetDetected || reconcileAllRows) {
        pendingMalformedEvents = {};
      } else {
        for (const pendingId of Object.keys(pendingMalformedEvents)) {
          if (!pendingRetryIds.has(toNonNegativeInt(pendingId))) {
            delete pendingMalformedEvents[pendingId];
          }
        }
      }
      const rowsById = new Map();
      for (const row of [...pendingRetryRows, ...incrementalRows]) {
        rowsById.set(toNonNegativeInt(row?.id), row);
      }
      const rows = Array.from(rowsById.values()).sort(
        (a, b) => toNonNegativeInt(a?.id) - toNonNegativeInt(b?.id),
      );
      // Reindex/reset can rewrite every SQLite id. Subtract the exact metadata
      // multiset already observed so only genuinely new requests are emitted.
      const historicalFingerprintCounts = reconcileAllRows
        ? new Map(
            Object.entries(seenEventCounts).map(([eventFingerprint, count]) => [
              eventFingerprint,
              toNonNegativeInt(count),
            ]),
          )
        : null;
      if (needsAdoption) adoptedThisRun = true;
      if (expectedFingerprint) {
        const finalFingerprint = sqliteSidecarFingerprint(resolvedDb);
        if (!sameSqliteFingerprint(finalFingerprint, expectedFingerprint)) {
          dbStates[resolvedDb] = {
            ...omitCopilotLegacyCatchupState(dbState),
            adoptionDeferredAt: updatedAt,
            updatedAt,
          };
          continue;
        }
        fingerprint = finalFingerprint;
      }
      let lastId =
        reconcileAllRows || baselineOnly ? metadata.maxId : priorLastId;
      for (const row of rows) {
        recordsProcessed++;
        const rowId = toNonNegativeInt(row?.id);
        lastId = Math.max(lastId, rowId);
        const sessionId =
          typeof row?.session_id === "string" ? row.session_id.trim() : "";
        if (!sessionId) {
          if (rowId > 0) pendingMalformedEvents[rowId] = "";
          continue;
        }
        const eventFingerprint = copilotStoreEventFingerprint(row);
        if (historicalFingerprintCounts && eventFingerprint) {
          const historicalCount = toNonNegativeInt(
            historicalFingerprintCounts.get(eventFingerprint),
          );
          if (historicalCount > 0) {
            historicalFingerprintCounts.set(
              eventFingerprint,
              historicalCount - 1,
            );
            if (!parseCopilotAppTimestamp(row?.created_at) && rowId > 0) {
              pendingMalformedEvents[rowId] = eventFingerprint;
            }
            seenSessions.add(sessionId);
            continue;
          }
        }
        const seedOnly =
          needsFingerprintSeed && rowId <= priorLastId;
        const recentEvent = copilotStoreRecentEvent(row, claimNowMs);
        if (pendingRetryIds.has(rowId) && !recentEvent) {
          if (seedOnly) {
            incrementCopilotFingerprintCount(
              seenEventCounts,
              eventFingerprint,
            );
          }
          pendingMalformedEvents[rowId] = eventFingerprint || "";
          seenSessions.add(sessionId);
          continue;
        }
        if (rowId > 0) delete pendingMalformedEvents[rowId];
        const matchedOtelUsage =
          recentEvent && otelUsageMatcher.consume(recentEvent);
        if (matchedOtelUsage) recentEvent.consumed = true;
        if (baselineOnly || seedOnly) {
          incrementCopilotFingerprintCount(seenEventCounts, eventFingerprint);
          if (!recentEvent && rowId > 0) {
            pendingMalformedEvents[rowId] = eventFingerprint || "";
          }
          seenSessions.add(sessionId);
          continue;
        }
        incrementCopilotFingerprintCount(seenEventCounts, eventFingerprint);
        if (needsAdoption && backfillOnFirstRun && excludedFirstRunSessions.has(sessionId)) {
          if (
            !matchedOtelUsage &&
            Object.prototype.hasOwnProperty.call(
              excludedFirstRunTotals,
              sessionId,
            )
          ) {
            const normalized = normalizeCopilotSessionStoreUsage(row);
            const priorResidual = legacyResiduals.get(sessionId) || {
              storeTokens: 0,
              lastEventAt: null,
            };
            priorResidual.storeTokens += normalized.total_tokens;
            priorResidual.lastEventAt = latestCopilotTimestamp(
              priorResidual.lastEventAt,
              row?.created_at,
            );
            legacyResiduals.set(sessionId, priorResidual);
          }
          if (recentEvent && !matchedOtelUsage) recentEvents.push(recentEvent);
          seenSessions.add(sessionId);
          continue;
        }
        if (matchedOtelUsage) {
          seenSessions.add(sessionId);
          continue;
        }
        if (recentEvent) recentEvents.push(recentEvent);
        const normalized = normalizeCopilotSessionStoreUsage(row);
        if (normalized.total_tokens <= 0) {
          seenSessions.add(sessionId);
          continue;
        }
        const tsIso = parseCopilotAppTimestamp(row.created_at);
        const bucketStart = tsIso ? toUtcHalfHourStart(tsIso) : null;
        if (!bucketStart) {
          if (rowId > 0) {
            pendingMalformedEvents[rowId] = eventFingerprint || "";
          }
          seenSessions.add(sessionId);
          continue;
        }
        const model =
          normalizeCopilotAppModel(row.model) || COPILOT_APP_DEFAULT_MODEL;
        const delta = {
          input_tokens: normalized.input_tokens,
          cached_input_tokens: normalized.cached_input_tokens,
          cache_creation_input_tokens: normalized.cache_creation_input_tokens,
          output_tokens: normalized.output_tokens,
          reasoning_output_tokens: normalized.reasoning_output_tokens,
          total_tokens: normalized.total_tokens,
          conversation_count: seenSessions.has(sessionId) ? 0 : 1,
        };
        const bucket = getHourlyBucket(hourlyState, "copilot", model, bucketStart);
        addTotals(bucket.totals, delta);
        touchedBuckets.add(bucketKey("copilot", model, bucketStart));
        seenSessions.add(sessionId);
        eventsAggregated++;
        if (cb) {
          cb({
            index: recordsProcessed,
            total: rows.length,
            recordsProcessed,
            eventsAggregated,
            bucketsQueued: touchedBuckets.size,
          });
        }
      }

      dbStates[resolvedDb] = {
        ...omitCopilotLegacyCatchupState(dbState),
        adoptedAt: dbState.adoptedAt || updatedAt,
        resetAt: resetDetected ? updatedAt : dbState.resetAt || null,
        schemaVersion: metadata.schemaVersion,
        lastRowKey: metadata.lastRowKey,
        lastId: Math.max(lastId, metadata.maxId),
        lastEventAt: latestCopilotTimestamp(
          dbState.lastEventAt,
          metadata.lastEventAt,
        ),
        seenEventCounts,
        pendingMalformedEvents,
        malformedEventCount: Object.keys(pendingMalformedEvents).length,
        resetGapEventCount:
          toNonNegativeInt(dbState.resetGapEventCount) +
          (resetWithoutFingerprintHistory ? rows.length : 0),
        dbIno: typeof currentIno === "number" ? currentIno : null,
        lastDbFingerprint: fingerprint,
        lastError: null,
        lastErrorAt: null,
        updatedAt,
      };
      canonicalDbPaths.push(resolvedDb);
      activeDbCount++;
    } catch (err) {
      if (err?.code !== "ENOENT") dbErrors++;
      dbStates[resolvedDb] = {
        ...omitCopilotLegacyCatchupState(dbState),
        lastError: err && err.message ? err.message : String(err),
        lastErrorAt: updatedAt,
        updatedAt,
      };
    } finally {
      if (snap) snap.cleanup();
    }
  }

  for (const [sessionId, residual] of legacyResiduals) {
    const baseline = excludedFirstRunTotals[sessionId] || {};
    const appTotals = normalizeCopilotAppTokenDelta(baseline, {
      input: 0,
      output: 0,
      cached: 0,
      reasoning: 0,
    });
    const residualTokens = Math.max(
      0,
      toNonNegativeInt(residual.storeTokens) - appTotals.total_tokens,
    );
    if (residualTokens <= 0) continue;
    const timestamp = latestCopilotTimestamp(
      residual.lastEventAt,
      baseline.updatedAt,
    );
    const bucketStart = timestamp ? toUtcHalfHourStart(timestamp) : null;
    if (!bucketStart) continue;
    const bucket = getHourlyBucket(
      hourlyState,
      "copilot",
      COPILOT_STORE_LEGACY_MODEL,
      bucketStart,
    );
    addTotals(bucket.totals, {
      input_tokens: residualTokens,
      cached_input_tokens: 0,
      cache_creation_input_tokens: 0,
      output_tokens: 0,
      reasoning_output_tokens: 0,
      total_tokens: residualTokens,
      conversation_count: 0,
    });
    touchedBuckets.add(
      bucketKey("copilot", COPILOT_STORE_LEGACY_MODEL, bucketStart),
    );
    eventsAggregated++;
  }

  const bucketsQueued = await enqueueTouchedBuckets({
    queuePath,
    hourlyState,
    touchedBuckets,
  });
  const allCurrentPathsHealthy =
    uniquePaths.length > 0 &&
    activeDbCount === uniquePaths.length &&
    dbErrors === 0;
  const canonicalActive = storeState.active === true || allCurrentPathsHealthy;
  hourlyState.updatedAt = updatedAt;
  cursors.hourly = hourlyState;
  cursors.copilotStore = {
    ...omitCopilotLegacyCatchupState(storeState),
    version: COPILOT_STORE_CURSOR_VERSION,
    active: canonicalActive,
    dbs: dbStates,
    seenSessions: Array.from(seenSessions),
    recentEvents: pruneCopilotUsageClaims(recentEvents),
    updatedAt,
  };
  return {
    active: canonicalActive,
    healthy: allCurrentPathsHealthy,
    adoptedThisRun,
    canonicalDbPaths,
    recordsProcessed,
    eventsAggregated,
    bucketsQueued,
    dbErrors,
    usageClaims: recentEvents,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// GitHub Copilot App — passive reader for ~/.copilot/data.db
//
// The Copilot App persists one row per local App session in `sessions`, with
// cumulative `total_*` token summary columns. We intentionally do NOT read
// session-state/<id>/events.jsonl: forked App sessions inherit parent events
// there before the child has produced any tokens, so parsing event history would
// double-count parent usage. The only accounting source here is positive deltas
// from the `sessions.total_*` counters. Those deltas feed the same aggregate
// `source="copilot"` pipeline during legacy adoption. Once session-store is
// canonical, this parser runs observe-only so a temporary store outage cannot
// create duplicate fallback writes when the store returns.
// Project attribution and per-conversation detail are intentionally absent:
// data.db's summary columns do not expose privacy-safe project/message metadata.
// ─────────────────────────────────────────────────────────────────────────────

const COPILOT_APP_CURSOR_VERSION = 1;
const COPILOT_APP_DEFAULT_MODEL = "github-copilot";

function normalizeCopilotDbPath(dbPath, env = process.env) {
  if (typeof dbPath !== "string" || !dbPath.trim()) return null;
  const raw = dbPath.trim();
  const home =
    process.platform === "win32"
      ? env.USERPROFILE || env.HOME || require("node:os").homedir()
      : env.HOME || require("node:os").homedir();
  const expanded =
    raw === "~"
      ? home
      : raw.startsWith("~/") || raw.startsWith("~\\")
        ? path.join(home, raw.slice(2))
        : raw;
  const normalized =
    path.isAbsolute(expanded) ? path.normalize(expanded) : path.resolve(expanded);
  return normalized;
}

function mergeCopilotStoreAliasStates(primary = {}, alias = {}) {
  const primaryLastId = toNonNegativeInt(primary?.lastId);
  const aliasLastId = toNonNegativeInt(alias?.lastId);
  const primaryUpdatedAt = Date.parse(primary?.updatedAt || "") || 0;
  const aliasUpdatedAt = Date.parse(alias?.updatedAt || "") || 0;
  const newer =
    aliasLastId > primaryLastId ||
    (aliasLastId === primaryLastId && aliasUpdatedAt > primaryUpdatedAt)
      ? alias
      : primary;
  const seenEventCounts = normalizeCopilotFingerprintCounts(
    primary?.seenEventCounts,
  );
  for (const [fingerprint, count] of Object.entries(
    normalizeCopilotFingerprintCounts(alias?.seenEventCounts),
  )) {
    seenEventCounts[fingerprint] = Math.max(
      toNonNegativeInt(seenEventCounts[fingerprint]),
      count,
    );
  }
  const pendingMalformedEvents = {
    ...normalizeCopilotPendingMalformedEvents(
      primary?.pendingMalformedEvents,
    ),
    ...normalizeCopilotPendingMalformedEvents(
      alias?.pendingMalformedEvents,
    ),
  };
  return {
    ...primary,
    ...newer,
    seenEventCounts,
    pendingMalformedEvents,
    malformedEventCount: Object.keys(pendingMalformedEvents).length,
    resetGapEventCount: Math.max(
      toNonNegativeInt(primary?.resetGapEventCount),
      toNonNegativeInt(alias?.resetGapEventCount),
    ),
  };
}

function formatCopilotStatScalar(value) {
  if (typeof value === "bigint") return value.toString();
  if (Number.isFinite(value)) return String(value);
  return null;
}

function readCopilotFileIdentity(filePath) {
  // NTFS 64-bit FileIds frequently exceed Number.MAX_SAFE_INTEGER (> 2^53),
  // causing distinct files in the same temp/home directory to round to the
  // same double. Read bigint stats so inode dedup stays exact.
  const stat = fssync.statSync(filePath, { bigint: true });
  const dev = formatCopilotStatScalar(stat?.dev);
  const ino = formatCopilotStatScalar(stat?.ino);
  const hasPositiveIno =
    typeof stat?.ino === "bigint"
      ? stat.ino > 0n
      : Number.isFinite(stat?.ino) && stat.ino > 0;
  return { dev, ino, hasPositiveIno };
}

function coalesceCopilotDbStatesByIdentity(
  dbStates,
  selectedPaths,
  mergeStates,
) {
  if (!dbStates || typeof dbStates !== "object") return new Set();
  const selectedByIdentity = new Map();
  const selectedByInode = new Map();
  for (const selectedPath of selectedPaths) {
    try {
      const { dev, ino } = readCopilotFileIdentity(selectedPath);
      if (dev !== null && ino !== null) {
        selectedByIdentity.set(`${dev}:${ino}`, selectedPath);
      }
      if (ino !== null) {
        if (selectedByInode.has(ino)) selectedByInode.set(ino, null);
        else selectedByInode.set(ino, selectedPath);
      }
    } catch (_e) {}
  }
  const migratedPaths = new Set();
  for (const [statePath, state] of Object.entries({ ...dbStates })) {
    let dev = null;
    let ino = null;
    try {
      ({ dev, ino } = readCopilotFileIdentity(statePath));
    } catch (_e) {
      dev = formatCopilotStatScalar(state?.lastDbFingerprint?.db?.dev);
      ino =
        typeof state?.lastDbFingerprint?.db?.inoExact === "string"
          ? state.lastDbFingerprint.db.inoExact
          : formatCopilotStatScalar(state?.lastDbFingerprint?.db?.ino);
    }
    const selectedPath =
      dev !== null && ino !== null
        ? selectedByIdentity.get(`${dev}:${ino}`)
        : ino !== null
          ? selectedByInode.get(ino)
          : null;
    if (!selectedPath || selectedPath === statePath) continue;
    dbStates[selectedPath] = mergeStates(
      dbStates[selectedPath],
      state,
    );
    delete dbStates[statePath];
    migratedPaths.add(statePath);
  }
  return migratedPaths;
}

function uniqueCopilotDbPaths(
  paths,
  env = process.env,
  preferredPaths = [],
) {
  const pathKey = (dbPath) =>
    process.platform === "win32" ? dbPath.toLowerCase() : dbPath;
  const preferredKeys = new Set(
    (Array.isArray(preferredPaths) ? preferredPaths : [])
      .map((candidate) => normalizeCopilotDbPath(candidate, env))
      .filter(Boolean)
      .map(pathKey),
  );
  const candidates = (Array.isArray(paths) ? paths : [])
    .map((candidate, index) => ({
      index,
      path: normalizeCopilotDbPath(candidate, env),
    }))
    .filter((candidate) => candidate.path)
    .sort((a, b) => {
      const preferredDiff =
        Number(preferredKeys.has(pathKey(b.path))) -
        Number(preferredKeys.has(pathKey(a.path)));
      return preferredDiff || a.index - b.index;
    });
  const result = [];
  const identities = new Set();
  for (const candidate of candidates) {
    const normalized = candidate.path;
    let identity =
      process.platform === "win32"
        ? `path:${normalized.toLowerCase()}`
        : `path:${normalized}`;
    try {
      const { dev, ino, hasPositiveIno } = readCopilotFileIdentity(normalized);
      if (dev !== null && hasPositiveIno) {
        identity = `inode:${dev}:${ino}`;
      }
    } catch (_e) {}
    if (identities.has(identity)) continue;
    identities.add(identity);
    result.push(normalized);
  }
  return result;
}

function resolveCopilotAppDbPaths(env = process.env) {
  return resolveCopilotDbPaths(
    {
      fileName: "data.db",
      overrideEnvKey: "TOKENTRACKER_COPILOT_APP_DB",
    },
    env,
  );
}

function resolveCopilotAppDbPath(env = process.env) {
  const paths = resolveCopilotAppDbPaths(env);
  for (const candidate of paths) {
    try {
      if (fssync.existsSync(candidate)) return candidate;
    } catch (_e) {}
  }
  return paths[0] || null;
}

function shouldCountCopilotAppSession(row) {
  const sessionType = typeof row?.session_type === "string" ? row.session_type.trim().toLowerCase() : "";
  const providerId = typeof row?.provider_id === "string" ? row.provider_id.trim().toLowerCase() : "";
  // OTEL remains the owner for recognizable Copilot CLI / VS Code extension
  // sessions. The App DB path is separately cursored, but skipping known
  // OTEL-backed surfaces avoids duplicate source="copilot" buckets if GitHub
  // mirrors those sessions into data.db in a future release.
  const markers = [sessionType, providerId];
  return !markers.some((value) =>
    value === "cli" ||
    value === "copilot-cli" ||
    value.includes("vscode") ||
    value.includes("extension") ||
    value.includes("otel")
  );
}

function parseCopilotAppTimestamp(value) {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "number") {
    const ms = value > 10_000_000_000 ? value : value * 1000;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (/^\d+$/.test(trimmed)) {
    return parseCopilotAppTimestamp(Number(trimmed));
  }
  const parsed = new Date(trimmed);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

function normalizeCopilotAppModel(model) {
  if (typeof model !== "string") return "";
  const normalized = normalizeModelInput(model);
  if (!normalized) return "";
  if (/^claude-(sonnet|opus|haiku)-\d+\.\d+/.test(normalized)) {
    return normalized.replace(/^(claude-(?:sonnet|opus|haiku)-\d+)\.(\d+)/, "$1-$2");
  }
  return normalized;
}

function readCopilotAppSessionsFromSqlite(dbPath, sqliteOptions = {}) {
  const pragmaRows = readSqliteJsonRows(dbPath, "PRAGMA table_info(sessions)", {
    label: "GitHub Copilot App",
    maxBuffer: 4 * 1024 * 1024,
    timeout: 10_000,
    readOnly: true,
    throwOnReadFailure: true,
    ...sqliteOptions,
  });
  const columns = new Set(pragmaRows.map((row) => row?.name).filter(Boolean));
  if (!columns.has("id")) return [];
  const optional = (col) => (columns.has(col) ? col : `NULL AS ${col}`);
  const orderTerms = ["updated_at", "created_at"].filter((col) => columns.has(col));
  const orderBy = orderTerms.length > 0
    ? `ORDER BY COALESCE(${orderTerms.join(", ")}, ''), id`
    : "ORDER BY id";
  // Select only the columns the parser consumes. Content-ish columns like
  // `title` must stay out of the query: token counts only, never user content.
  const sql = `
    SELECT
      id,
      ${optional("session_type")},
      ${optional("model")},
      ${optional("provider_id")},
      ${optional("created_at")},
      ${optional("updated_at")},
      ${optional("total_input_tokens")},
      ${optional("total_output_tokens")},
      ${optional("total_cached_tokens")},
      ${optional("total_reasoning_tokens")}
    FROM sessions
    ${orderBy}
  `.trim();
  return readSqliteJsonRows(dbPath, sql, {
    label: "GitHub Copilot App",
    maxBuffer: 64 * 1024 * 1024,
    timeout: 60_000,
    readOnly: true,
    throwOnReadFailure: true,
    ...sqliteOptions,
  });
}

function sqliteSidecarFingerprint(dbPath) {
  const out = {};
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    const filePath = `${dbPath}${suffix}`;
    try {
      const stat = fssync.statSync(filePath, { bigint: true });
      const inoExact = formatCopilotStatScalar(stat?.ino);
      out[suffix || "db"] = {
        size: Number(stat.size),
        mtimeMs: Number(stat.mtimeMs),
        dev: Number(stat.dev),
        ino: Number(stat.ino),
        ...(inoExact !== null ? { inoExact } : {}),
      };
    } catch (e) {
      if (!e || e.code !== "ENOENT") throw e;
    }
  }
  return out;
}

function sameSqliteFingerprint(a, b) {
  return JSON.stringify(a || {}) === JSON.stringify(b || {});
}

function getCopilotSqliteFingerprint(dbPath) {
  return sqliteSidecarFingerprint(dbPath);
}

function copilotAppBaselineTotal(value) {
  if (!value || typeof value !== "object") return 0;
  return (
    Number(value.input || 0) +
    Number(value.output || 0) +
    Number(value.cached || 0) +
    Number(value.reasoning || 0)
  );
}

function capCopilotAppSessionTotals(sessionTotals, maxEntries = 10_000) {
  const entries = Object.entries(sessionTotals);
  if (entries.length <= maxEntries) return sessionTotals;

  const nonzero = [];
  const zero = [];
  for (const entry of entries) {
    if (copilotAppBaselineTotal(entry[1]) > 0) nonzero.push(entry);
    else zero.push(entry);
  }

  zero.sort((a, b) => {
    const ta = Date.parse(a[1]?.updatedAt || "") || 0;
    const tb = Date.parse(b[1]?.updatedAt || "") || 0;
    return tb - ta;
  });
  const zeroBudget = Math.max(0, maxEntries - nonzero.length);
  const capped = Object.fromEntries([...nonzero, ...zero.slice(0, zeroBudget)]);
  for (const key of Object.keys(sessionTotals)) delete sessionTotals[key];
  Object.assign(sessionTotals, capped);
  return sessionTotals;
}

function normalizeCopilotAppTokenDelta(curr, prev) {
  const inputDelta = Math.max(0, Number(curr?.input || 0) - Number(prev?.input || 0));
  const cachedDelta = Math.max(0, Number(curr?.cached || 0) - Number(prev?.cached || 0));
  const cachedInputTokens = Math.min(cachedDelta, inputDelta);
  const inputTokens = Math.max(0, inputDelta - cachedInputTokens);
  const outputDelta = Math.max(0, Number(curr?.output || 0) - Number(prev?.output || 0));
  const reasoningDelta = Math.max(
    0,
    Number(curr?.reasoning || 0) - Number(prev?.reasoning || 0),
  );
  const reasoningTokens = Math.min(reasoningDelta, outputDelta);
  const outputTokens = Math.max(0, outputDelta - reasoningTokens);
  const totalTokens = inputTokens + cachedInputTokens + outputTokens + reasoningTokens;
  return {
    input_tokens: inputTokens,
    cached_input_tokens: cachedInputTokens,
    cache_creation_input_tokens: 0,
    output_tokens: outputTokens,
    reasoning_output_tokens: reasoningTokens,
    total_tokens: totalTokens,
    conversation_count: copilotAppBaselineTotal(prev) === 0 && totalTokens > 0 ? 1 : 0,
  };
}

async function parseCopilotAppDbIncremental({
  dbPath,
  dbPaths,
  cursors,
  queuePath,
  onProgress,
  env,
  sqliteOptions,
  observeOnly = false,
} = {}) {
  await ensureDir(path.dirname(queuePath));
  const paths = Array.isArray(dbPaths) && dbPaths.length > 0
    ? dbPaths
    : dbPath
      ? [dbPath]
      : resolveCopilotAppDbPaths(env || process.env);
  const appState =
    cursors.copilotApp && typeof cursors.copilotApp === "object" ? cursors.copilotApp : {};
  const dbStates =
    appState.dbs && typeof appState.dbs === "object" ? { ...appState.dbs } : {};
  const uniquePaths = uniqueCopilotDbPaths(
    paths,
    env || process.env,
    Object.keys(dbStates),
  );
  const hourlyState = normalizeHourlyState(cursors?.hourly);
  const touchedBuckets = new Set();
  const cb = typeof onProgress === "function" ? onProgress : null;
  let recordsProcessed = 0;
  let eventsAggregated = 0;
  let totalRows = 0;
  let dbErrors = 0;
  const updatedAt = new Date().toISOString();

  for (const resolvedDb of uniquePaths) {
    const dbState = dbStates[resolvedDb] && typeof dbStates[resolvedDb] === "object"
      ? dbStates[resolvedDb]
      : {};
    const sessionTotals =
      dbState.sessionTotals && typeof dbState.sessionTotals === "object"
        ? { ...dbState.sessionTotals }
        : {};
    let currentFingerprint = null;
    try {
      fssync.statSync(resolvedDb);
      currentFingerprint = sqliteSidecarFingerprint(resolvedDb);
    } catch (e) {
      if (e && e.code === "ENOENT") continue;
      dbErrors++;
      dbStates[resolvedDb] = {
        ...dbState,
        sessionTotals,
        lastError: e && e.message ? e.message : String(e),
        lastErrorAt: updatedAt,
      };
      continue;
    }

    if (dbState.lastDbFingerprint && sameSqliteFingerprint(currentFingerprint, dbState.lastDbFingerprint)) {
      dbStates[resolvedDb] = { ...dbState, sessionTotals, updatedAt };
      continue;
    }

    let snap = null;
    let rows = [];
    try {
      snap = snapshotSqliteDb(resolvedDb);
      rows = readCopilotAppSessionsFromSqlite(snap.path, sqliteOptions);
    } catch (err) {
      dbErrors++;
      dbStates[resolvedDb] = {
        ...dbState,
        sessionTotals,
        lastError: err && err.message ? err.message : String(err),
        lastErrorAt: updatedAt,
      };
      continue;
    } finally {
      if (snap) snap.cleanup();
    }
    totalRows += rows.length;

    for (const row of rows) {
      recordsProcessed++;
      if (!row || typeof row.id !== "string" || !row.id.trim()) continue;
      if (!shouldCountCopilotAppSession(row)) continue;

      const sessionId = row.id.trim();
      const curr = {
        input: toNonNegativeInt(row.total_input_tokens),
        output: toNonNegativeInt(row.total_output_tokens),
        cached: toNonNegativeInt(row.total_cached_tokens),
        reasoning: toNonNegativeInt(row.total_reasoning_tokens),
      };
      const prev = sessionTotals[sessionId] || { input: 0, output: 0, cached: 0, reasoning: 0 };
      const bucketDelta = normalizeCopilotAppTokenDelta(curr, prev);
      const totalDelta = bucketDelta.total_tokens;
      const rowUpdatedAt =
        parseCopilotAppTimestamp(row.updated_at) ||
        parseCopilotAppTimestamp(row.created_at) ||
        updatedAt;
      const model = normalizeCopilotAppModel(row.model) || COPILOT_APP_DEFAULT_MODEL;

      if (totalDelta <= 0) {
        sessionTotals[sessionId] = { ...curr, model, updatedAt: rowUpdatedAt };
        continue;
      }
      if (observeOnly) {
        sessionTotals[sessionId] = { ...curr, model, updatedAt: rowUpdatedAt };
        continue;
      }

      const bucketStart = toUtcHalfHourStart(rowUpdatedAt);
      if (!bucketStart) {
        sessionTotals[sessionId] = { ...curr, model, updatedAt: rowUpdatedAt };
        continue;
      }

      const bucket = getHourlyBucket(hourlyState, "copilot", model, bucketStart);
      addTotals(bucket.totals, bucketDelta);
      touchedBuckets.add(bucketKey("copilot", model, bucketStart));
      sessionTotals[sessionId] = { ...curr, model, updatedAt: rowUpdatedAt };
      eventsAggregated++;

      if (cb) {
        cb({
          index: recordsProcessed,
          total: Math.max(totalRows, recordsProcessed),
          recordsProcessed,
          eventsAggregated,
          bucketsQueued: touchedBuckets.size,
        });
      }
    }

    capCopilotAppSessionTotals(sessionTotals);

    dbStates[resolvedDb] = {
      ...dbState,
      sessionTotals,
      lastDbFingerprint: currentFingerprint,
      lastError: null,
      lastErrorAt: null,
      updatedAt,
    };
  }

  const bucketsQueued = await enqueueTouchedBuckets({ queuePath, hourlyState, touchedBuckets });
  hourlyState.updatedAt = updatedAt;
  cursors.hourly = hourlyState;
  cursors.copilotApp = {
    ...appState,
    version: COPILOT_APP_CURSOR_VERSION,
    dbs: dbStates,
    updatedAt,
  };

  return { recordsProcessed, eventsAggregated, bucketsQueued, dbErrors };
}

// Grok Build adapter extracted to src/lib/rollout/adapters/grok-build.js

function resolveAntigravityBrainDirs(geminiHome) {
  if (!geminiHome || typeof geminiHome !== "string") return [];
  return [
    path.join(geminiHome, "antigravity", "brain"),
    path.join(geminiHome, "antigravity-ide", "brain"),
    path.join(geminiHome, "antigravity-insiders", "brain"),
    path.join(geminiHome, "antigravity-cli", "brain"),
  ];
}

function antigravityPathWithin(filePath, root) {
  if (typeof filePath !== "string" || typeof root !== "string") return false;
  const relative = path.relative(root, filePath);
  return Boolean(
    relative &&
      relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative),
  );
}

async function listAntigravitySessionFilesWithStatus(brainDir, knownFiles = null) {
  const out = [];
  const known = knownFiles instanceof Set ? knownFiles : new Set(knownFiles || []);
  if (!brainDir || typeof brainDir !== "string") {
    return { files: out, complete: false };
  }

  let entries;
  try {
    entries = await fs.readdir(brainDir, { withFileTypes: true });
  } catch (err) {
    // A missing optional install directory is an authoritative empty inventory
    // only when it has never contained a tracked session. If it has, the
    // directory may be temporarily unavailable and must not trigger retraction.
    return {
      files: out,
      complete:
        err?.code === "ENOENT" &&
        !Array.from(known).some((filePath) => antigravityPathWithin(filePath, brainDir)),
    };
  }

  let complete = true;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const logsDir = path.join(brainDir, entry.name, ".system_generated", "logs");
    const transcriptPath = path.join(logsDir, "transcript.jsonl");
    let st;
    try {
      st = await fs.stat(transcriptPath);
    } catch (err) {
      // ENOENT means this session directory currently has no transcript (or
      // the transcript was deleted). Other errors make the scan incomplete.
      if (err?.code !== "ENOENT") complete = false;
      continue;
    }
    if (st.isFile()) out.push(transcriptPath);
  }

  out.sort((a, b) => a.localeCompare(b));
  return { files: out, complete };
}

async function listAntigravitySessionFiles(brainDir) {
  return (await listAntigravitySessionFilesWithStatus(brainDir)).files;
}

// Antigravity brain directories may come from more than one root once the T3
// Code profiles (~/.t3/userdata/providers/antigravity, upstream #1124) join the
// default ~/.gemini walk. Two roots can alias the same physical directory
// through a symlink, and a transcript reached through two spellings would be
// parsed twice, so the merged list is deduped by physical path before listing.
function dedupeAntigravityBrainDirs(dirs) {
  const seen = new Set();
  const out = [];
  for (const dir of dirs || []) {
    if (!dir || typeof dir !== "string") continue;
    let key;
    try {
      key = fssync.realpathSync(dir);
    } catch (_err) {
      key = path.resolve(dir);
    }
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(dir);
  }
  return out;
}

async function listAntigravityTranscriptsWithStatus(geminiHome, knownFiles = null, extraBrainDirs = []) {
  const dirs = dedupeAntigravityBrainDirs([
    ...resolveAntigravityBrainDirs(geminiHome),
    ...(Array.isArray(extraBrainDirs) ? extraBrainDirs : []),
  ]);
  const results = await Promise.all(
    dirs.map((dir) => listAntigravitySessionFilesWithStatus(dir, knownFiles)),
  );
  return {
    files: results.flatMap((result) => result.files),
    complete: results.every((result) => result.complete),
  };
}

async function listAntigravityTranscripts(geminiHome) {
  return (await listAntigravityTranscriptsWithStatus(geminiHome)).files;
}

const ANTIGRAVITY_CURSOR_VERSION = 2;
// Bump when extractAntigravityGenInfo starts reading records it used to
// discard. Kept apart from the cursor version: a cursor-version mismatch routes
// to the legacy migration, which treats the cursor as having no per-file ledger.
// r2: the non-Gemini channel flag no longer overwrites a concrete model id, so
// every bucket that carried the channel placeholder is re-emitted under its
// real model.
// r3: the channel flag is per-step evidence — it no longer sticks into
// currentModel, so flagged buckets re-emit under the selection the transcript
// records instead of a placeholder that outlived the flag by hours.
// r4: the channel flag is out of model attribution entirely — it marks the
// IDE's internal planner channel, which fires even on sessions the owner ran
// entirely on Gemini. Model = the per-step db name and the user's own
// Model Selection records, nothing else.
// r5: a non-Gemini Model Selection now sticks — the per-step db name records
// the planner's Gemini id even while the work runs on the selected Claude
// model, so during a non-Gemini selection window the db name no longer
// overrides the user's explicit choice.
// r6: validate native usage coverage, retain ambiguous generations, canonicalize
// Claude ids, and emit ledger precision plus explicit retraction tombstones.
const ANTIGRAVITY_EXTRACTOR_REVISION = 6;
const ANTIGRAVITY_MAX_CONTRIBUTIONS = 4096;

function antigravityCoverage() {
  return { plannerResponses: 0, measuredResponses: 0, estimatedResponses: 0,
    incompleteResponses: 0, ambiguousResponses: 0, unmatchedGenerations: 0 };
}

function addAntigravityCoverage(target, delta) {
  for (const field of Object.keys(antigravityCoverage())) target[field] += delta?.[field] || 0;
}

function antigravityPrecision(coverage) {
  if (!coverage.plannerResponses) return "unavailable";
  if (coverage.estimatedResponses) return coverage.measuredResponses ? "mixed" : "estimated";
  return coverage.incompleteResponses || coverage.unmatchedGenerations
    ? "reported_incomplete" : "exact";
}

function tagAntigravityBucket(bucket, coverage) {
  bucket.usage_precision = antigravityPrecision(coverage);
  bucket.usage_is_incomplete = bucket.usage_precision !== "exact";
  bucket.usage_retracted = false;
}

function antigravityQueueMetadata(source, bucket) {
  if (source !== "antigravity") return {};
  return {
    usage_is_incomplete: bucket.usage_is_incomplete === true,
    ...(bucket.usage_retracted && bucket.totals.total_tokens === 0
      ? { usage_retracted: true } : {}),
  };
}

function hashAntigravityTranscript(buffer) {
  if (!Buffer.isBuffer(buffer)) return null;
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

function antigravityTranscriptPrefixMatches(buffer, previous) {
  if (!Buffer.isBuffer(buffer) || !previous || typeof previous.transcriptHash !== "string") {
    return false;
  }
  const previousSize = Number(previous.size);
  if (!Number.isSafeInteger(previousSize) || previousSize < 0 || buffer.length < previousSize) {
    return false;
  }
  return hashAntigravityTranscript(buffer.subarray(0, previousSize)) === previous.transcriptHash;
}

async function readAntigravityTranscriptBytes(filePath) {
  try {
    return await fs.readFile(filePath);
  } catch (_error) {
    return null;
  }
}

// The session browser needs the project an Antigravity conversation belongs
// to, and the transcript only ever names individual files. The trajectory
// record keeps the real answer: a `file:///` URL for the workspace root (the
// same string the IDE shows) sitting next to the git remote in
// trajectory_metadata_blob. A blob can also quote files below that root, so the
// root is the candidate another candidate extends along a path boundary; when
// no candidate is an ancestor of another, the blob named only individual files
// and there is no project to report (returning one of them would put a bare
// filename in project_key).
function antigravityWorkspaceFromBlobText(text) {
  if (typeof text !== "string" || !text) return null;
  const seen = new Set();
  // The URL is followed in the blob by record framing bytes or an unrelated
  // field, never by path text. Spaces are legal in a workspace path, so the
  // capture admits every printable ASCII character except the ones a path
  // cannot contain; bytes above 0x7e terminate it, because the protobuf
  // framing that follows a URL is exactly such a byte and swallowing it would
  // invent a second, mangled candidate (which then defeats the root pick
  // below). A workspace path that is not ASCII therefore yields no project
  // rather than a wrong one.
  const re = /file:\/\/\/((?:[A-Za-z]:[\\/]|\/)[^\x00-\x1f\x7f-\xff"'<>`|?*]*)/g;
  for (let m; (m = re.exec(text)); ) {
    let value = m[1];
    // Two URLs written back to back with no framing byte between them would
    // otherwise read as one path whose last segment is the next URL's scheme.
    const merged = value.toLowerCase().indexOf("file:");
    if (merged > 0) {
      // Resume scanning at the second scheme so it is still collected as its
      // own candidate instead of being swallowed by this match.
      re.lastIndex = m.index + "file:///".length + merged;
      value = value.slice(0, merged);
    }
    try { value = decodeURIComponent(value); } catch { /* keep the raw URL */ }
    value = value.replace(/[\\/]+$/, "").replace(/[.\s]+$/, "");
    if (path.sep === "\\") value = value.replace(/\//g, "\\");
    // A drive or root plus at least two segments: `C:\` or `/` is not a
    // project, and neither is one bare folder under it.
    if (value.split(path.sep).filter(Boolean).length < 3) continue;
    seen.add(value);
  }
  const candidates = [...seen];
  // One candidate is the answer; several only agree on a project when one of
  // them is a path ancestor of another (the blob quoting files under the
  // root). Otherwise the blob named sibling files or folders and there is no
  // single project to report.
  if (candidates.length === 1) return candidates[0];
  const ancestor = (parent, child) => child.startsWith(parent + path.sep);
  return candidates.find((c) => candidates.some((other) => ancestor(c, other))) || null;
}

function readAntigravityWorkspace(dbPath) {
  let rows = [];
  try {
    // Read-only: a read-write open can create a rollback journal or touch the
    // WAL, and the sync layer hashes those files as the database's identity —
    // the reader must not perturb the state that decides a rebuild.
    rows = readSqliteJsonRows(dbPath, "SELECT data FROM trajectory_metadata_blob", {
      label: "Antigravity", timeout: 10_000, readOnly: true,
    });
  } catch (_e) { return null; }
  let text = "";
  for (const row of rows) {
    const value = row && row.data;
    if (!value) continue;
    text += typeof value === "string" ? value : Buffer.from(value).toString("latin1");
  }
  return antigravityWorkspaceFromBlobText(text);
}

async function statAntigravityDatabase(dbPath) {
  const result = {
    dbExists: false,
    dbInode: 0,
    dbMtimeMs: 0,
    dbCtimeMs: 0,
    dbSize: 0,
    dbWalInode: 0,
    dbWalMtimeMs: 0,
    dbWalSize: 0,
    dbJournalInode: 0,
    dbJournalMtimeMs: 0,
    dbJournalSize: 0,
  };
  if (!dbPath) return result;
  for (const [suffix, prefix] of [
    ["", "db"],
    ["-wal", "dbWal"],
    ["-journal", "dbJournal"],
  ]) {
    const st = await fs.stat(`${dbPath}${suffix}`).catch(() => null);
    if (!st || !st.isFile()) continue;
    if (suffix === "") result.dbExists = true;
    result[`${prefix}MtimeMs`] = Number.isFinite(st.mtimeMs) ? st.mtimeMs : 0;
    if (suffix === "") {
      result.dbInode = Number.isFinite(st.ino) ? st.ino : 0;
      result.dbCtimeMs = Number.isFinite(st.ctimeMs) ? st.ctimeMs : 0;
    } else {
      result[`${prefix}Inode`] = Number.isFinite(st.ino) ? st.ino : 0;
    }
    result[`${prefix}Size`] = Number.isFinite(st.size) ? st.size : 0;
  }
  return result;
}

// Neither the transcript nor the database changes when the extractor does, so
// without this stamp a session read before an extractor fix keeps its totals.
function antigravityExtractorStale(previous, dbPath) {
  return Boolean(
    dbPath &&
      previous &&
      previous.cursorVersion === ANTIGRAVITY_CURSOR_VERSION &&
      previous.extractorRevision !== ANTIGRAVITY_EXTRACTOR_REVISION,
  );
}

function sameAntigravityDatabase(previous, current) {
  if (!previous || !current) return false;
  // SQLite updates the -shm read marks when a reader opens a WAL database.
  // Those mtime changes do not represent new usage metadata and must not force
  // a full transcript reconciliation on every sync.
  return [
    "dbExists",
    "dbInode",
    "dbMtimeMs",
    "dbCtimeMs",
    "dbSize",
    "dbWalInode",
    "dbWalMtimeMs",
    "dbWalSize",
    "dbJournalInode",
    "dbJournalMtimeMs",
    "dbJournalSize",
  ].every((field) => Number(previous[field] || 0) === Number(current[field] || 0));
}

function capAntigravityContributions(contributions) {
  if (!contributions || typeof contributions !== "object") {
    return { contributions: {}, complete: true };
  }
  const entries = Object.entries(contributions);
  if (entries.length <= ANTIGRAVITY_MAX_CONTRIBUTIONS) {
    return { contributions, complete: true };
  }

  entries.sort(([, left], [, right]) => {
    const leftTime = Date.parse(left?.bucketStart || "");
    const rightTime = Date.parse(right?.bucketStart || "");
    if (Number.isFinite(leftTime) && Number.isFinite(rightTime) && leftTime !== rightTime) {
      return rightTime - leftTime;
    }
    if (Number.isFinite(rightTime) !== Number.isFinite(leftTime)) {
      return Number.isFinite(rightTime) ? 1 : -1;
    }
    return 0;
  });

  return {
    contributions: Object.fromEntries(entries.slice(0, ANTIGRAVITY_MAX_CONTRIBUTIONS)),
    complete: false,
  };
}

function resetAntigravityBucketsForRebuild({
  hourlyState,
  projectState,
  sources,
  touchedBuckets,
  projectTouchedBuckets,
}) {
  if (!sources || sources.size === 0) return;

  for (const [key, bucket] of Object.entries(hourlyState?.buckets || {})) {
    if (!bucket || !bucket.totals) continue;
    const bucketSource = normalizeSourceInput(parseBucketKey(key).source);
    if (!sources.has(bucketSource)) continue;
    bucket.totals = initTotals();
    bucket.queuedKey = null;
    bucket.retractedUnknownKey = null;
    touchedBuckets.add(key);
  }

  for (const key of Object.keys(hourlyState?.groupQueued || {})) {
    const groupSource = normalizeSourceInput(key.split(BUCKET_SEPARATOR)[0]);
    if (sources.has(groupSource)) delete hourlyState.groupQueued[key];
  }

  if (!projectState || !projectTouchedBuckets) return;
  for (const [key, bucket] of Object.entries(projectState.buckets || {})) {
    const keyParts = key.split(BUCKET_SEPARATOR);
    const bucketSource = normalizeSourceInput(bucket?.source || keyParts.at(-2));
    if (!sources.has(bucketSource) || !bucket?.totals) continue;
    bucket.totals = initTotals();
    bucket.queuedKey = null;
    projectTouchedBuckets.add(key);
  }
}

async function parseAntigravityIncremental({
  sessionFiles,
  cursors,
  queuePath,
  projectQueuePath,
  onProgress,
  source,
  publicRepoResolver,
  // Source-wide rebuilds may retract sessions absent from sessionFiles. Only
  // permit that when discovery explicitly completed; direct parser callers
  // retain the historical complete-inventory default for compatibility.
  inventoryComplete = true,
}) {
  await ensureDir(path.dirname(queuePath));
  let filesProcessed = 0;
  let eventsAggregated = 0;

  const cb = typeof onProgress === "function" ? onProgress : null;
  const files = Array.isArray(sessionFiles) ? sessionFiles : [];
  const totalFiles = files.length;
  // Keep every mutation private until both queue appends succeed. The generic
  // normalizers intentionally preserve bucket object references for other
  // parsers, so Antigravity must deep-clone its working state here; otherwise a
  // queue failure can leave a committed cursor pointing at already-mutated
  // hourly totals.
  const hourlyState = structuredClone(normalizeHourlyState(cursors?.hourly));
  const projectEnabled = typeof projectQueuePath === "string" && projectQueuePath.length > 0;
  const projectState = projectEnabled
    ? structuredClone(normalizeProjectState(cursors?.projectHourly))
    : null;
  const projectTouchedBuckets = projectEnabled ? new Set() : null;
  const projectMetaCache = projectEnabled ? new Map() : null;
  const publicRepoCache = projectEnabled ? new Map() : null;
  const touchedBuckets = new Set();
  const defaultSource = normalizeSourceInput(source) || "antigravity";
  const fileCursors =
    cursors.files && typeof cursors.files === "object" && !Array.isArray(cursors.files)
      ? structuredClone(cursors.files)
      : {};

  const fileSources = new Set();
  const fileSourceByPath = new Map();
  for (const entry of files) {
    const filePath = typeof entry === "string" ? entry : entry?.path;
    const fileSource =
      typeof entry === "string"
        ? defaultSource
        : normalizeSourceInput(entry?.source) || defaultSource;
    if (filePath) fileSourceByPath.set(filePath, fileSource);
    fileSources.add(fileSource);
  }
  if (fileSources.size === 0) fileSources.add(defaultSource);
  for (const [filePath, prev] of Object.entries(fileCursors)) {
    if (!resolveAntigravityDbPath(filePath)) continue;
    const previousSource = normalizeSourceInput(prev?.source);
    if (previousSource) fileSources.add(previousSource);
  }

  // Legacy cursors have no per-file contribution ledger. Rebuild when every
  // legacy file is still present; if discovery is incomplete, preserve the old
  // aggregate and migrate live files against transcript-only baselines below.
  const liveFilePaths = new Set(
    files
      .map((entry) => (typeof entry === "string" ? entry : entry?.path))
      .filter(Boolean),
  );
  const incompleteContributionPaths = new Set();
  const deferredIncompletePaths = new Set();
  let needsFullRebuild = false;
  for (const [filePath, prev] of Object.entries(fileCursors)) {
    if (!resolveAntigravityDbPath(filePath) || !prev || Number(prev.lastLine || 0) <= 0) {
      continue;
    }
    const isLegacy =
      prev.cursorVersion !== ANTIGRAVITY_CURSOR_VERSION ||
      !prev.contributions ||
      typeof prev.contributions !== "object";
    if (!isLegacy && prev.contributionsComplete === false) {
      incompleteContributionPaths.add(filePath);
    }
  }

  // Project reassignment is another full-ledger change: a capped ledger cannot
  // retract contributions that fell outside its retained window. Resolve
  // incomplete files against a private project state before deciding whether a
  // source-wide rebuild is required.
  const preflightProjectState =
    projectEnabled && incompleteContributionPaths.size > 0
      ? structuredClone(projectState)
      : null;
  const preflightProjectMetaCache = preflightProjectState ? new Map() : null;
  const preflightPublicRepoCache = preflightProjectState ? new Map() : null;

  // A capped contribution ledger is safe while its transcript/SQLite identity
  // is unchanged. If an incomplete ledger needs reconciliation, rebuild the
  // complete source baseline before applying any per-file deltas. When source
  // discovery is incomplete, defer the file instead: resetting the source
  // would erase contributions belonging to sessions omitted by discovery.
  if (!needsFullRebuild && incompleteContributionPaths.size > 0) {
    for (const filePath of incompleteContributionPaths) {
      if (!liveFilePaths.has(filePath)) {
        if (!inventoryComplete) {
          deferredIncompletePaths.add(filePath);
        } else {
          needsFullRebuild = true;
        }
        if (needsFullRebuild) break;
        continue;
      }
      const prev = cursors.files[filePath];
      const st = await fs.stat(filePath).catch(() => null);
      const dbPath = resolveAntigravityDbPath(filePath);
      const dbIdentity = await statAntigravityDatabase(dbPath);
      const sameInode = st && prev.inode === (st.ino || 0);
      const transcriptCanAppend =
        sameInode &&
        (Number.isFinite(st.size) ? st.size : 0) >= Number(prev.size || 0) &&
        antigravityTranscriptPrefixMatches(
          await readAntigravityTranscriptBytes(filePath),
          prev,
        );
      const sameSource =
        !fileSourceByPath.has(filePath) ||
        (prev.source == null ? defaultSource : prev.source) === fileSourceByPath.get(filePath);
      const sameDb = sameAntigravityDatabase(prev, dbIdentity);
      const staleExtractor = antigravityExtractorStale(prev, dbPath);
      let projectChanged = false;
      if (preflightProjectState) {
        const projectContext = await resolveProjectContextForFile({
          filePath,
          projectMetaCache: preflightProjectMetaCache,
          publicRepoCache: preflightPublicRepoCache,
          publicRepoResolver,
          projectState: preflightProjectState,
        });
        projectChanged = antigravityProjectAssignmentChanged(prev, projectContext);
      }
      if (!transcriptCanAppend || !sameDb || staleExtractor || !sameSource || projectChanged) {
        if (!inventoryComplete) {
          deferredIncompletePaths.add(filePath);
        } else {
          needsFullRebuild = true;
        }
        if (needsFullRebuild) break;
      }
    }
  }

  if (needsFullRebuild) {
    for (const filePath of Object.keys(fileCursors)) {
      if (resolveAntigravityDbPath(filePath) && !liveFilePaths.has(filePath)) {
        delete fileCursors[filePath];
      }
    }
    resetAntigravityBucketsForRebuild({
      hourlyState,
      projectState,
      sources: fileSources,
      touchedBuckets,
      projectTouchedBuckets,
    });
  }

  for (let idx = 0; idx < files.length; idx++) {
    const entry = files[idx];
    const filePath = typeof entry === "string" ? entry : entry?.path;
    if (!filePath) continue;
    const fileSource =
      typeof entry === "string"
        ? defaultSource
        : normalizeSourceInput(entry?.source) || defaultSource;
    const st = await fs.stat(filePath).catch(() => null);
    if (!st || !st.isFile()) {
      if (needsFullRebuild) {
        throw new Error(`Antigravity transcript disappeared during rebuild: ${filePath}`);
      }
      continue;
    }

    const key = filePath;
    if (deferredIncompletePaths.has(key)) continue;
    const prev = fileCursors[key] || null;

    const inode = st.ino || 0;
    const size = Number.isFinite(st.size) ? st.size : 0;
    const mtimeMs = Number.isFinite(st.mtimeMs) ? st.mtimeMs : 0;
    const ctimeMs = Number.isFinite(st.ctimeMs) ? st.ctimeMs : 0;

    const isLegacy = Boolean(
      prev &&
        (prev.cursorVersion !== ANTIGRAVITY_CURSOR_VERSION ||
          !prev.contributions ||
          typeof prev.contributions !== "object"),
    );

    const dbPath = resolveAntigravityDbPath(filePath);
    const dbIdentity = await statAntigravityDatabase(dbPath);

    const sameInode = prev && prev.inode === inode;
    const sameTranscriptStats =
      sameInode &&
      prev.size === size &&
      prev.mtimeMs === mtimeMs &&
      Number(prev.ctimeMs || 0) === ctimeMs;
    const sameDb = prev && sameAntigravityDatabase(prev, dbIdentity);
    const sameSource =
      !prev || (prev.source == null ? defaultSource : prev.source) === fileSource;
    const currentVersion = !isLegacy && prev?.cursorVersion === ANTIGRAVITY_CURSOR_VERSION;
    const staleExtractor = !isLegacy && antigravityExtractorStale(prev, dbPath);
    let transcriptBytes = null;
    let transcriptHash = typeof prev?.transcriptHash === "string" ? prev.transcriptHash : null;
    let sameTranscriptContent = sameTranscriptStats;
    let transcriptCanAppend = false;

    // Stat metadata is only a fast hint. On any apparent file change, compare
    // the bytes so atomic replacement, truncation, and edits before the cursor
    // cannot be mistaken for an append. A cursor without this hash is treated
    // conservatively and gets one reconciliation pass.
    const transcriptReadRequired =
      !sameTranscriptStats || !currentVersion || !prev?.transcriptHash || needsFullRebuild;
    if (transcriptReadRequired) {
      transcriptBytes = await readAntigravityTranscriptBytes(filePath);
      const afterReadStat = await fs.stat(filePath).catch(() => null);
      if (
        !Buffer.isBuffer(transcriptBytes) ||
        !afterReadStat ||
        !afterReadStat.isFile() ||
        (afterReadStat.ino || 0) !== inode ||
        transcriptBytes.length !== size ||
        afterReadStat.size !== size ||
        afterReadStat.mtimeMs !== mtimeMs ||
        (Number.isFinite(afterReadStat.ctimeMs) ? afterReadStat.ctimeMs : 0) !== ctimeMs
      ) {
        throw new Error(`Antigravity transcript changed while being read: ${filePath}`);
      }
      transcriptHash = hashAntigravityTranscript(transcriptBytes);
      sameTranscriptContent =
        Boolean(
          (prev?.transcriptHash && transcriptHash && prev.transcriptHash === transcriptHash && prev.size === size) ||
            (!prev?.transcriptHash && sameTranscriptStats),
        );
      transcriptCanAppend =
        Boolean(
          prev &&
            transcriptBytes &&
            size >= Number(prev.size || 0) &&
            (prev.transcriptHash
              ? antigravityTranscriptPrefixMatches(transcriptBytes, prev)
              : sameInode),
        );
    }

    const projectContext = projectEnabled
      ? await resolveProjectContextForFile({
          filePath,
          projectMetaCache,
          publicRepoCache,
          publicRepoResolver,
          projectState,
        })
      : null;
    const projectRef = projectContext?.projectRef || null;
    const projectKey = projectContext?.projectKey || null;
    const projectChanged =
      projectEnabled && antigravityProjectAssignmentChanged(prev, projectContext);
    const baselineLine = Number(prev?.baselineLine || (isLegacy ? prev?.lastLine || 0 : 0));

    // Legacy migration: "no retroactive claim". The file's history stays in the
    // old aggregate untouched. If unchanged, stamp v2 cursor with contributions: {}
    // and queue no buckets.
    if (!needsFullRebuild && isLegacy && (sameTranscriptStats || sameTranscriptContent)) {
      const contributionState = capAntigravityContributions({});
      fileCursors[key] = {
        ...prev,
        inode,
        size,
        mtimeMs,
        ctimeMs,
        source: fileSource,
        transcriptHash:
          transcriptHash ||
          (transcriptBytes
            ? hashAntigravityTranscript(transcriptBytes)
            : prev?.transcriptHash || null),
        ...dbIdentity,
        projectKey: projectRef ? projectKey : null,
        projectRef: projectRef || null,
        projectStatus: projectContext?.status || null,
        projectConfigPath: projectContext?.configPath || null,
        projectConfigMtimeMs: projectContext?.configMtimeMs ?? null,
        projectConfigSize: projectContext?.configSize ?? null,
        projectReconciliationDeferred: false,
        baselineLine,
        cursorVersion: ANTIGRAVITY_CURSOR_VERSION,
        extractorRevision: ANTIGRAVITY_EXTRACTOR_REVISION,
        lastLine: Number(prev.lastLine || 0),
        contextTokens: Number(prev.contextTokens || 0),
        previousContextTokens: Number(prev.previousContextTokens || 0),
        currentModel: prev.currentModel,
        lastPlannerModel: prev.lastPlannerModel,
        usageSource: prev.usageSource || (dbIdentity ? "sqlite" : "estimated"),
        dbReadOk: prev.dbReadOk !== false,
        contributions: contributionState.contributions,
        contributionsComplete: contributionState.complete,
        updatedAt: new Date().toISOString(),
      };
      filesProcessed += 1;
      if (cb) {
        cb({
          index: idx + 1,
          total: totalFiles,
          filePath,
          filesProcessed,
          eventsAggregated,
          bucketsQueued: touchedBuckets.size,
        });
      }
      continue;
    }

    const metadataRetryNeeded = currentVersion && Boolean(dbPath) && prev?.dbReadOk !== true;
    if (
      sameTranscriptStats &&
      sameTranscriptContent &&
      sameDb &&
      sameSource &&
      currentVersion &&
      !staleExtractor &&
      !metadataRetryNeeded &&
      !projectChanged &&
      !needsFullRebuild
    ) {
      filesProcessed += 1;
      if (cb) {
        cb({
          index: idx + 1,
          total: totalFiles,
          filePath,
          filesProcessed,
          eventsAggregated,
          bucketsQueued: touchedBuckets.size,
        });
      }
      continue;
    }

    // Reconcile historical contributions whenever the cursor needs migration or
    // SQLite changed, even when new transcript lines were appended in the same
    // sync. Otherwise the incremental branch stamps a migrated cursor without
    // repairing its old, incomplete totals. Legacy cursors have no retroactive
    // claim and are not routed through reconciliation.
    const needsReconcile =
      !needsFullRebuild &&
      !isLegacy &&
      prev &&
      (metadataRetryNeeded ||
        !currentVersion ||
        !sameDb ||
        staleExtractor ||
        !sameSource ||
        projectChanged ||
        (!sameTranscriptContent && !transcriptCanAppend));

    // Reconciliation reparses the complete transcript. Even when stat metadata
    // looked unchanged, project/SQLite changes can select this path; obtain a
    // stable snapshot here rather than letting parseAntigravityFile silently
    // turn a transient read failure into an empty transcript.
    if (!transcriptBytes && (needsFullRebuild || needsReconcile)) {
      transcriptBytes = await readAntigravityTranscriptBytes(filePath);
      const afterReadStat = await fs.stat(filePath).catch(() => null);
      if (
        !Buffer.isBuffer(transcriptBytes) ||
        !afterReadStat ||
        !afterReadStat.isFile() ||
        (afterReadStat.ino || 0) !== inode ||
        transcriptBytes.length !== size ||
        afterReadStat.size !== size ||
        afterReadStat.mtimeMs !== mtimeMs ||
        (Number.isFinite(afterReadStat.ctimeMs) ? afterReadStat.ctimeMs : 0) !== ctimeMs
      ) {
        throw new Error(`Antigravity transcript changed while being read: ${filePath}`);
      }
      transcriptHash = hashAntigravityTranscript(transcriptBytes);
      sameTranscriptContent =
        Boolean(transcriptHash && prev?.transcriptHash === transcriptHash && prev.size === size);
      transcriptCanAppend = Boolean(
        prev &&
          size >= Number(prev.size || 0) &&
          antigravityTranscriptPrefixMatches(transcriptBytes, prev),
      );
    }

    const protectExactState = needsReconcile &&
      (prev?.usageSource === "sqlite" || prev?.coverage?.measuredResponses > 0);
    const hourlyStateBeforeReconcile = protectExactState ? structuredClone(hourlyState) : null;
    const projectStateBeforeReconcile =
      protectExactState && projectState ? structuredClone(projectState) : null;
    const touchedBeforeReconcile = protectExactState ? new Set(touchedBuckets) : null;
    const projectTouchedBeforeReconcile =
      protectExactState && projectTouchedBuckets ? new Set(projectTouchedBuckets) : null;
    let result;

    if (needsFullRebuild || needsReconcile) {
      if (
        !needsFullRebuild &&
        prev &&
        prev.contributions &&
        typeof prev.contributions === "object"
      ) {
        for (const c of Object.values(prev.contributions)) {
          if (!c || !c.totals) continue;
          const oldBucket = getHourlyBucket(hourlyState, c.source, c.model, c.bucketStart);
          subtractTotals(oldBucket.totals, c.totals);
          touchedBuckets.add(bucketKey(c.source, c.model, c.bucketStart));
          if (
            projectEnabled &&
            c.projectKey &&
            projectState &&
            projectTouchedBuckets
          ) {
            const oldProjectBucket = getProjectBucket(
              projectState,
              c.projectKey,
              c.source,
              c.bucketStart,
              c.projectRef || null,
            );
            subtractTotals(oldProjectBucket.totals, c.totals);
            projectTouchedBuckets.add(projectBucketKey(c.projectKey, c.source, c.bucketStart));
          }
        }
      }
      result = await parseAntigravityFile({
        filePath,
        ...(transcriptBytes ? { rawBuffer: transcriptBytes } : {}),
        lastLine: 0,
        baselineLine: needsFullRebuild ? 0 : baselineLine,
        watermarkLine: Number(prev?.lastLine || 0),
        initialUsageSource: protectExactState ? "sqlite" : prev?.usageSource,
        hourlyState,
        touchedBuckets,
        source: fileSource,
        projectState,
        projectTouchedBuckets,
        projectRef,
        projectKey,
      });
    } else {
      const canResume = sameTranscriptContent || transcriptCanAppend;
      const lastLine = canResume ? Number(prev?.lastLine || 0) : 0;
      const initialContextTokens = canResume ? Number(prev?.contextTokens || 0) : 0;
      const initialPrevContext = canResume ? Number(prev?.previousContextTokens || 0) : 0;
      const initialModel =
        canResume && typeof prev?.currentModel === "string" ? prev.currentModel : null;
      const initialLastPlannerModel =
        canResume && typeof prev?.lastPlannerModel === "string"
          ? prev.lastPlannerModel
          : null;
      const initialUsageSource =
        canResume && typeof prev?.usageSource === "string" ? prev.usageSource : null;

      result = await parseAntigravityFile({
        filePath,
        ...(transcriptBytes ? { rawBuffer: transcriptBytes } : {}),
        lastLine,
        baselineLine,
        initialContextTokens,
        initialPrevContext,
        initialModel,
        initialLastPlannerModel,
        initialUsageSource,
        hourlyState,
        touchedBuckets,
        source: fileSource,
        projectState,
        projectTouchedBuckets,
        projectRef,
        projectKey,
      });

      const mergedContributions = { ...(prev?.contributions || {}) };
      for (const [cKey, cVal] of Object.entries(result.contributions || {})) {
        if (!mergedContributions[cKey]) {
          mergedContributions[cKey] = structuredClone(cVal);
        } else {
          const merged = mergedContributions[cKey];
          addTotals(merged.totals, cVal.totals);
          merged.coverage ||= antigravityCoverage();
          addAntigravityCoverage(merged.coverage, cVal.coverage);
          merged.usagePrecision = antigravityPrecision(merged.coverage);
          merged.usageIsIncomplete = merged.usagePrecision !== "exact";
        }
      }
      result.contributions = mergedContributions;
    }

    if (result.deferred && prev) {
      if (needsFullRebuild && !hourlyStateBeforeReconcile) {
        throw new Error(`Cannot rebuild Antigravity transcript while SQLite is unavailable: ${filePath}`);
      }
      if (hourlyStateBeforeReconcile) {
        for (const field of Object.keys(hourlyState)) delete hourlyState[field];
        Object.assign(hourlyState, hourlyStateBeforeReconcile);
        if (touchedBeforeReconcile) {
          touchedBuckets.clear();
          for (const touched of touchedBeforeReconcile) touchedBuckets.add(touched);
        }
      }
      if (projectState && projectStateBeforeReconcile) {
        for (const field of Object.keys(projectState)) delete projectState[field];
        Object.assign(projectState, projectStateBeforeReconcile);
        if (projectTouchedBeforeReconcile) {
          projectTouchedBuckets.clear();
          for (const touched of projectTouchedBeforeReconcile) projectTouchedBuckets.add(touched);
        }
      }
      fileCursors[key] = {
        ...prev,
        inode,
        size,
        mtimeMs,
        ctimeMs,
        source: fileSource,
        transcriptHash,
        ...dbIdentity,
        dbReadOk: false,
        updatedAt: new Date().toISOString(),
      };
      filesProcessed += 1;
      if (cb) {
        cb({
          index: idx + 1,
          total: totalFiles,
          filePath,
          filesProcessed,
          eventsAggregated,
          bucketsQueued: touchedBuckets.size,
        });
      }
      continue;
    }

    const contributionState = capAntigravityContributions(result.contributions);
    fileCursors[key] = {
      inode,
      size,
      mtimeMs,
      ctimeMs,
      source: fileSource,
      transcriptHash,
      ...dbIdentity,
      projectKey: projectRef ? projectKey : null,
      projectRef: projectRef || null,
      projectStatus: projectContext?.status || null,
      projectConfigPath: projectContext?.configPath || null,
      projectConfigMtimeMs: projectContext?.configMtimeMs ?? null,
      projectConfigSize: projectContext?.configSize ?? null,
      projectReconciliationDeferred: false,
      baselineLine: needsFullRebuild ? 0 : baselineLine,
      cursorVersion: ANTIGRAVITY_CURSOR_VERSION,
      extractorRevision: ANTIGRAVITY_EXTRACTOR_REVISION,
      lastLine: result.lastLine,
      contextTokens: result.contextTokens,
      previousContextTokens: result.previousContextTokens,
      currentModel: result.currentModel,
      lastPlannerModel: result.lastPlannerModel,
      usageSource: result.usageSource,
      usagePrecision: result.usagePrecision,
      usageIsIncomplete: result.usageIsIncomplete,
      coverage: result.coverage,
      dbReadOk: result.dbReadOk !== false,
      contributions: contributionState.contributions,
      contributionsComplete: contributionState.complete,
      updatedAt: new Date().toISOString(),
    };

    filesProcessed += 1;
    eventsAggregated += result.eventsAggregated;

    if (cb) {
      cb({
        index: idx + 1,
        total: totalFiles,
        filePath,
        filesProcessed,
        eventsAggregated,
        bucketsQueued: touchedBuckets.size,
      });
    }
  }

  // Recompute precision from the retained per-file ledger, not the last file
  // visited. Retraction of an estimated contribution can make a mixed bucket
  // exact again; missing/capped legacy coverage must never certify exactness.
  const bucketCoverage = new Map();
  for (const cursor of Object.values(fileCursors)) {
    for (const c of Object.values(cursor?.contributions || {})) {
      if (!c?.totals) continue;
      const key = bucketKey(c.source, c.model, c.bucketStart);
      if (!touchedBuckets.has(key)) continue;
      const acc = bucketCoverage.get(key) || { coverage: antigravityCoverage(), tokens: 0, unknown: false };
      addAntigravityCoverage(acc.coverage, c.coverage);
      acc.tokens += c.totals.total_tokens || 0;
      acc.unknown ||= !c.coverage;
      bucketCoverage.set(key, acc);
    }
  }
  for (const key of touchedBuckets) {
    const bucket = hourlyState.buckets[key];
    if (!bucket) continue;
    const acc = bucketCoverage.get(key);
    const counts = acc?.coverage || antigravityCoverage();
    if (acc?.unknown || (acc?.tokens || 0) !== bucket.totals.total_tokens) {
      counts.plannerResponses += 1;
      counts.estimatedResponses += 1;
      counts.incompleteResponses += 1;
    }
    bucket.antigravityCoverage = counts;
    tagAntigravityBucket(bucket, counts);
    const previousTokens = cursors.hourly?.buckets?.[key]?.totals?.total_tokens || 0;
    bucket.usage_retracted = bucket.totals.total_tokens === 0 && previousTokens > 0;
  }
  const bucketsQueued = await enqueueTouchedBuckets({ queuePath, hourlyState, touchedBuckets });
  const projectBucketsQueued = projectEnabled
    ? await enqueueTouchedProjectBuckets({ projectQueuePath, projectState, projectTouchedBuckets })
    : 0;
  hourlyState.updatedAt = new Date().toISOString();
  cursors.files = fileCursors;
  cursors.hourly = hourlyState;
  if (projectState) {
    projectState.updatedAt = new Date().toISOString();
    cursors.projectHourly = projectState;
  }

  return { filesProcessed, eventsAggregated, bucketsQueued, projectBucketsQueued };
}

function decodeAntigravityVarint(buf, offset) {
  if (!Buffer.isBuffer(buf) || !Number.isSafeInteger(offset) || offset < 0) {
    throw new RangeError("invalid Antigravity protobuf offset");
  }
  const start = offset;
  let res = 0;
  for (let count = 0; count < 10; count++) {
    if (offset >= buf.length) throw new RangeError("truncated Antigravity protobuf varint");
    const b = buf[offset++];
    // 64 bits is nine 7-bit groups plus one bit of a tenth byte.
    if (count === 9 && b > 1) throw new RangeError("Antigravity protobuf varint exceeds 64 bits");
    res += (b & 0x7f) * 2 ** (count * 7);
    if (!(b & 0x80)) {
      if (Number.isSafeInteger(res)) return [res, offset];
      // Antigravity writes 2^64 - 1 in fields the extractor never reads. The
      // float sum has already lost precision, so re-read the bytes exactly.
      let exact = 0n;
      for (let i = start; i < offset; i++) {
        exact |= BigInt(buf[i] & 0x7f) << BigInt((i - start) * 7);
      }
      return [exact, offset];
    }
  }
  throw new RangeError("overlong Antigravity protobuf varint");
}

function findAntigravityProtoFields(buf) {
  if (!Buffer.isBuffer(buf)) throw new RangeError("invalid Antigravity protobuf payload");
  const fields = [];
  let offset = 0;
  while (offset < buf.length) {
    const [tag, next] = decodeAntigravityVarint(buf, offset);
    if (typeof tag !== "number") throw new RangeError("unsafe Antigravity protobuf field tag");
    offset = next;
    const fieldNum = Math.floor(tag / 8);
    const wireType = tag & 7;
    if (fieldNum <= 0) throw new RangeError("invalid Antigravity protobuf field number");
    if (wireType === 0) {
      // May be a BigInt; token reads use Number.isSafeInteger, so it is never billed.
      const [val, vNext] = decodeAntigravityVarint(buf, offset);
      offset = vNext;
      fields.push({ num: fieldNum, val });
    } else if (wireType === 2) {
      const [len, lNext] = decodeAntigravityVarint(buf, offset);
      offset = lNext;
      if (len > buf.length - offset) {
        throw new RangeError("truncated Antigravity protobuf field");
      }
      fields.push({ num: fieldNum, val: buf.subarray(offset, offset + len) });
      offset += len;
    } else if (wireType === 1) {
      if (buf.length - offset < 8) throw new RangeError("truncated Antigravity protobuf field");
      offset += 8;
    } else if (wireType === 5) {
      if (buf.length - offset < 4) throw new RangeError("truncated Antigravity protobuf field");
      offset += 4;
    } else {
      throw new RangeError("unsupported Antigravity protobuf wire type");
    }
  }
  return fields;
}

function extractAntigravityGenInfo(buf) {
  try {
    const root = findAntigravityProtoFields(buf);
    const f1 = root.find((f) => f.num === 1)?.val;
    if (!f1) return null;

    const inner = findAntigravityProtoFields(f1);
    let model = null;
    const f19 = inner.find((f) => f.num === 19)?.val;
    if (f19) model = Buffer.from(f19).toString("utf8").trim();

    let contextTokens = 0;
    const f9 = inner.find((f) => f.num === 9)?.val;
    if (f9) {
      const f10 = findAntigravityProtoFields(f9).find((f) => f.num === 10)?.val;
      if (f10) {
        const tok = findAntigravityProtoFields(f10).find((f) => f.num === 1)?.val;
        if (Number.isSafeInteger(tok)) contextTokens = tok;
      }
    }

    let lastStepIndex = null;
    let responseId = null;
    for (const f of inner) {
      if (f.num !== 20 || !f.val) continue;
      const kv = findAntigravityProtoFields(f.val);
      const k = kv.find((x) => x.num === 1)?.val;
      const v = kv.find((x) => x.num === 2)?.val;
      const key = k && Buffer.from(k).toString("utf8");
      if (["responseId", "response_id", "request_id"].includes(key) && v) {
        responseId = Buffer.from(v).toString("utf8");
      }
      if (key === "last_step_index" && v) {
        const rawStepIndex = Buffer.from(v).toString("utf8").trim();
        if (/^\d+$/.test(rawStepIndex)) {
          const parsed = Number(rawStepIndex);
          if (Number.isSafeInteger(parsed)) lastStepIndex = parsed;
        }
      }
    }

    let uncachedInput;
    let cachedInput;
    let cacheCreationInput;
    let outputTokens;
    let textOutput;
    let reasoningOutput;
    let hasUsageMetadata = false;
    let usageIsIncomplete = true;
    let modelEnum = null;

    const f4 = inner.find((f) => f.num === 4)?.val;
    if (f4) {
      // ModelUsageStats field 1 is a model enum, not a token counter.
      const f4fields = findAntigravityProtoFields(f4);
      modelEnum = f4fields.find((f) => f.num === 1)?.val;
      const pTok = f4fields.find((f) => f.num === 2)?.val;
      const wTok = f4fields.find((f) => f.num === 4)?.val;
      const cTok = f4fields.find((f) => f.num === 5)?.val;
      const oTok = f4fields.find((f) => f.num === 3)?.val;
      const tTok = f4fields.find((f) => f.num === 10)?.val;
      const rTok = f4fields.find((f) => f.num === 9)?.val;
      const usageResponseId = f4fields.find((f) => f.num === 11)?.val;
      if (Buffer.isBuffer(usageResponseId)) responseId = usageResponseId.toString("utf8").trim() || responseId;
      // Proto3 omits default-zero counters. Require input AND output evidence,
      // not every optional field, and never treat a context/prefix-only row as
      // complete usage. Unsafe or repeated counters are not trustworthy.
      const counters = [pTok, wTok, cTok, oTok, tTok, rTok];
      const valid = counters.every((n) => n === undefined || (Number.isSafeInteger(n) && n >= 0)) &&
        [2, 3, 4, 5, 9, 10].every((n) => f4fields.filter((f) => f.num === n).length <= 1);
      const inputPresent = pTok !== undefined || wTok !== undefined || cTok !== undefined;
      const outputPresent = oTok !== undefined || tTok !== undefined || rTok !== undefined;
      if (valid && inputPresent && outputPresent) {
        uncachedInput = pTok || 0;
        cachedInput = cTok || 0;
        cacheCreationInput = wTok || 0;
        reasoningOutput = rTok || 0;
        outputTokens = oTok === undefined ? (tTok || 0) + reasoningOutput : oTok;
        textOutput = tTok === undefined ? Math.max(0, outputTokens - reasoningOutput) : tTok;
        hasUsageMetadata = [uncachedInput, outputTokens,
          uncachedInput + cachedInput + cacheCreationInput + textOutput + reasoningOutput].every(Number.isSafeInteger);
        // Missing text is a supported combined-output layout; recover its
        // remainder. Explicit text must agree with the combined checksum.
        usageIsIncomplete = !hasUsageMetadata || reasoningOutput > outputTokens ||
          (tTok !== undefined && oTok !== undefined && tTok + reasoningOutput !== oTok);
      }
    }

    // Text-proto sibling flags: `used_claude\x12\x05false` style entries.
    // True when this generation ran on the shared Claude/GPT channel.
    const latin = buf.toString("latin1");
    const flagTrue = (name) => new RegExp(name + "\\x12[\\x04\\x05]true").test(latin);
    const usedNonGemini = flagTrue("used_claude") || flagTrue("used_non_gemini_model");

    return {
      model,
      contextTokens,
      usedNonGemini,
      lastStepIndex,
      responseId,
      modelEnum: Number.isSafeInteger(modelEnum) ? modelEnum : null,
      usageIsIncomplete,
      ...(hasUsageMetadata
        ? {
            uncachedInput,
            cachedInput,
            cacheCreationInput,
            outputTokens,
            textOutput,
            reasoningOutput,
            hasUsageMetadata: true,
          }
        : {}),
    };
  } catch (_error) {
    return null;
  }
}

function resolveAntigravityDbPath(transcriptPath) {
  if (!transcriptPath || typeof transcriptPath !== "string") return null;
  // Two layouts exist: the whole-stream logs/transcript*.jsonl and the chunked
  // logs/chunks/transcript/00000000.jsonl. The session scanner reads the chunk
  // directory, so both shapes must resolve to the conversation database.
  const m = transcriptPath.match(
    /^(.*)[/\\]brain[/\\]([^/\\]+)[/\\]\.system_generated[/\\]logs[/\\](?:chunks[/\\])?transcript[^/\\]*(?:[/\\][^/\\]+)?\.jsonl$/,
  );
  if (!m) return null;
  return path.join(m[1], "conversations", `${m[2]}.db`);
}

function readAntigravityConversationDb(dbPath) {
  if (!dbPath) return null;
  let snapshot = null;
  let effectiveDbPath = dbPath;
  // Antigravity keeps active generation metadata in SQLite WAL files. Reading
  // a UNC/WSL database directly is both lock-prone and can miss rows that have
  // not checkpointed into the main file, so copy the database and sidecars as
  // one local read view first.
  if (isUncPath(dbPath)) {
    try {
      snapshot = snapshotSqliteDb(dbPath);
      effectiveDbPath = snapshot.path;
    } catch (_error) {
      // Preserve the existing direct-read fallback for transient snapshot or
      // permission failures.
    }
  }
  try {
    if (!fssync.existsSync(effectiveDbPath)) return null;
    const rows = readSqliteJsonRows(
      effectiveDbPath,
      "SELECT idx, quote(data) as hex FROM gen_metadata ORDER BY idx",
      {
        readOnly: true,
        throwOnReadFailure: true,
        maxBuffer: 64 * 1024 * 1024,
        timeout: 15_000,
      },
    );
    if (!Array.isArray(rows)) return null;

    const stepMap = new Map();
    stepMap.generations = new Map();
    stepMap.unmappedGenerations = 0;
    for (const r of rows) {
      if (!r || typeof r.hex !== "string" || !/^X'(?:[0-9a-f]{2})*'$/i.test(r.hex)) {
        stepMap.unmappedGenerations += 1;
        continue;
      }
      const buf = Buffer.from(r.hex.slice(2, -1), "hex");
      const info = extractAntigravityGenInfo(buf);
      if (!info || info.lastStepIndex == null) {
        stepMap.unmappedGenerations += 1;
        continue;
      }
      const step = info.lastStepIndex + 1;
      const generations = stepMap.generations.get(step) || [];
      const fingerprint = hashAntigravityTranscript(buf);
      // Only byte-identical metadata is a duplicate. Distinct responses/retries
      // at one step have no proven transcript join: retain them and report
      // ambiguity instead of silently keeping the last row or inventing sums.
      const sameResponse = info.responseId ? generations.findIndex((g) => g.responseId === info.responseId) : -1;
      if (sameResponse >= 0) generations[sameResponse] = { ...info, fingerprint };
      else if (!generations.some((g) => g.fingerprint === fingerprint)) generations.push({ ...info, fingerprint });
      stepMap.generations.set(step, generations);
      stepMap.set(step, generations.length === 1 ? info : {
        lastStepIndex: info.lastStepIndex, ambiguous: true, usageIsIncomplete: true,
      });
    }
    try {
      const stepRows = readSqliteJsonRows(effectiveDbPath, "SELECT idx, quote(metadata) AS hex FROM steps", {
        readOnly: true, throwOnReadFailure: true, maxBuffer: 64 * 1024 * 1024, timeout: 15_000,
      });
      for (const row of stepRows || []) {
        if (!/^X'(?:[0-9a-f]{2})*'$/i.test(row.hex || "")) continue;
        const metadata = findAntigravityProtoFields(Buffer.from(row.hex.slice(2, -1), "hex"));
        const stamp = metadata.find((field) => field.num === 1)?.val;
        if (!Buffer.isBuffer(stamp)) continue;
        const parts = findAntigravityProtoFields(stamp);
        const seconds = parts.find((field) => field.num === 1)?.val;
        const nanos = parts.find((field) => field.num === 2)?.val || 0;
        if (!Number.isSafeInteger(seconds) || !Number.isSafeInteger(nanos) || nanos < 0 || nanos >= 1e9) continue;
        const ms = seconds * 1000 + Math.floor(nanos / 1e6);
        if (!Number.isSafeInteger(ms) || ms <= 0 || ms > 8640000000000000) continue;
        const info = stepMap.get(row.idx);
        if (info) info.generatedAtMs = ms;
      }
    } catch { /* Older databases can omit step timestamps. */ }
    return stepMap;
  } catch (_) {
    return null;
  } finally {
    if (snapshot) snapshot.cleanup();
  }
}

function includeAntigravityGenerations(lines, stepMap) {
  const entries = lines.map((line) => {
    try { return { line, event: JSON.parse(line) }; } catch { return { line, event: null }; }
  });
  const observed = new Set(entries.filter(({ event }) => event?.type === "PLANNER_RESPONSE").map(({ event }) => event.step_index));
  for (const [step, info] of stepMap || []) {
    if (observed.has(step) || !info.hasUsageMetadata || info.ambiguous || !Number.isFinite(info.generatedAtMs)) continue;
    const event = { type: "PLANNER_RESPONSE", step_index: step, created_at: new Date(info.generatedAtMs).toISOString(), content: "" };
    const index = entries.findIndex(({ event }) => Number.isFinite(event?.step_index) && event.step_index > step);
    entries.splice(index < 0 ? entries.length : index, 0, { line: JSON.stringify(event), event });
    observed.add(step);
  }
  return entries.map(({ line }) => line);
}

function antigravityObservedCoverage(lines, stepMap) {
  const coverage = antigravityCoverage();
  const perLine = new Map();
  const stepCounts = new Map();
  const planners = [];
  for (let i = 0; i < lines.length; i++) {
    let event;
    try { event = JSON.parse(lines[i]); } catch { coverage.unmatchedGenerations += 1; break; }
    if (event?.type !== "PLANNER_RESPONSE") continue;
    planners.push([i, event]);
    stepCounts.set(event.step_index, (stepCounts.get(event.step_index) || 0) + 1);
  }
  for (const [i, event] of planners) {
    const turn = stepMap?.get(event.step_index);
    const ambiguous = turn?.ambiguous || (turn && stepCounts.get(event.step_index) > 1);
    const measured = Boolean(turn?.hasUsageMetadata && !ambiguous);
    const incomplete = !measured || turn.usageIsIncomplete || !toUtcHalfHourStart(event.created_at);
    const counts = antigravityCoverage();
    counts.plannerResponses = 1;
    counts.measuredResponses = measured ? 1 : 0;
    counts.estimatedResponses = measured ? 0 : 1;
    counts.incompleteResponses = incomplete ? 1 : 0;
    counts.ambiguousResponses = ambiguous ? 1 : 0;
    perLine.set(i, counts);
    addAntigravityCoverage(coverage, counts);
  }
  coverage.unmatchedGenerations += stepMap?.unmappedGenerations || 0;
  for (const [step, generations] of stepMap?.generations || []) {
    if (!stepCounts.has(step)) coverage.unmatchedGenerations += generations.length;
  }
  return { coverage, perLine };
}

async function parseAntigravityFile({
  filePath,
  rawBuffer = null,
  lastLine = 0,
  maxLine = null,
  baselineLine = 0,
  watermarkLine = 0,
  applyBuckets = true,
  initialContextTokens,
  initialPrevContext,
  initialModel,
  initialLastPlannerModel,
  initialUsageSource,
  hourlyState,
  touchedBuckets,
  source,
  projectState,
  projectTouchedBuckets,
  projectRef,
  projectKey,
}) {
  const raw = Buffer.isBuffer(rawBuffer)
    ? rawBuffer.toString("utf8")
    : await fs.readFile(filePath, "utf8").catch(() => null);
  if (raw === null) {
    throw new Error(`Antigravity transcript could not be read: ${filePath}`);
  }
  const allLines = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const endLimit =
    Number.isFinite(maxLine) && maxLine >= 0
      ? Math.min(allLines.length, maxLine)
      : allLines.length;
  let lines = allLines.slice(0, endLimit);
  let eventsAggregated = 0;
  const contributions = {};
  const dbPath = resolveAntigravityDbPath(filePath);
  const stepMap = dbPath ? readAntigravityConversationDb(dbPath) : null;
  if (!Number.isFinite(maxLine)) lines = includeAntigravityGenerations(lines, stepMap);
  const { coverage, perLine } = antigravityObservedCoverage(lines, stepMap);
  const usagePrecision = antigravityPrecision(coverage);
  // Resume cached context-token total + model so historical lines (i < lastLine)
  // don't need to be re-tokenized on every sync. Falls back to a full re-walk
  // when the cached state is missing (legacy cursor) or the file rotated.
  const canResume =
    Number.isFinite(lastLine) && lastLine > 0 && lastLine <= lines.length;
  const cachedTokens = Number.isFinite(initialContextTokens) ? initialContextTokens : 0;
  const cachedPrev = Number.isFinite(initialPrevContext) ? initialPrevContext : 0;
  const cachedModel = typeof initialModel === "string" ? initialModel : null;
  const dbReadFailed = Boolean(dbPath) && stepMap === null;
  if (dbReadFailed && initialUsageSource === "sqlite") {
    return {
      lastLine: Math.min(Number.isFinite(lastLine) ? lastLine : 0, lines.length),
      eventsAggregated: 0,
      contextTokens: cachedTokens,
      previousContextTokens: cachedPrev,
      currentModel: cachedModel,
      lastPlannerModel:
        typeof initialLastPlannerModel === "string" ? initialLastPlannerModel : cachedModel,
      usageSource: "sqlite",
      usagePrecision: "unavailable",
      usageIsIncomplete: true,
      coverage,
      usageBuckets: [],
      dbReadOk: false,
      deferred: true,
      contributions: {},
    };
  }
  const sqliteCursor = initialUsageSource === "sqlite";
  const hasSqliteMetadata = Boolean(stepMap && stepMap.size > 0);
  const resumed =
    canResume &&
    (cachedTokens > 0 || cachedModel !== null) &&
    (!hasSqliteMetadata || sqliteCursor);
  const scanStart = resumed ? lastLine : 0;
  let currentModel = resumed ? cachedModel : typeof initialModel === "string" ? initialModel : null;
  if (!currentModel) {
    currentModel = await readAntigravityDefaultModel(filePath);
  }
  let contextTokens = resumed ? cachedTokens : 0;
  // Snapshot of contextTokens at the last PLANNER_RESPONSE we billed for. Only
  // tokens accumulated AFTER that point count as new input on the next planner
  // call — prevents O(N²) double-counting of the full history every turn.
  let previousContextTokens = resumed ? cachedPrev : 0;
  let lastPlannerModel = null;
  if (resumed) {
    lastPlannerModel =
      typeof initialLastPlannerModel === "string" ? initialLastPlannerModel : cachedModel;
  }
  let lastCompletedLine = Math.min(Number.isFinite(lastLine) ? lastLine : 0, lines.length);
  // A non-Gemini Model Selection routes the work off the planner channel, and
  // the per-step db name keeps reporting the planner's Gemini id regardless —
  // so while such a selection is active, the db name must not overwrite the
  // user's explicit choice (verified 2026-10-13: a Claude Opus 4.6 window
  // recorded every step as gemini-3.8-flash-n).
  let selectionNonGemini = initialModel ? !/^(gemini)-/.test(initialModel) : false;

  for (let i = scanStart; i < lines.length; i++) {
    const line = lines[i];

    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch (_e) {
      if (i >= lastLine) break;
      continue;
    }

    const isNewEvent = i >= lastLine;

    if (parsed.type === "USER_INPUT" || parsed.type === "USER_SETTINGS_CHANGE") {
      const content = typeof parsed.content === "string" ? parsed.content : "";
      const model = parseAntigravityModelSelection(content);
      if (model) {
        currentModel = model;
        selectionNonGemini = !/^(gemini)-/.test(model);
      }
    }

    const eventContextTokens = antigravityContextTokens(parsed);
    const observed = perLine.get(i);
    const dbTurn = parsed.type === "PLANNER_RESPONSE" && !observed?.ambiguousResponses
      ? stepMap?.get(parsed.step_index) : null;
    const dbContextTokens = dbTurn && dbTurn.contextTokens > 0 ? dbTurn.contextTokens : 0;
    if (dbTurn && dbTurn.model) {
      const norm = normalizeAntigravityTranscriptModel(dbTurn.model);
      if (norm && !selectionNonGemini) currentModel = norm;
    }
    // The shared-channel flag (used_non_gemini_model / used_claude) is NOT
    // model evidence and must not name buckets. It fires on steps whose own
    // metadata records the selected Gemini id (the IDE's internal planner runs
    // on a different channel), and it stayed true through 2026-10-15 sessions
    // the owner ran entirely on Gemini 3.8 Flash. The per-step db model name
    // and the transcript's Model Selection records are the model truth; the
    // flag describes a channel the IDE never surfaces and is ignored here.

    if (!isNewEvent) {
      if (parsed.type === "PLANNER_RESPONSE") {
        if (dbTurn?.hasUsageMetadata) {
          contextTokens =
            dbContextTokens > 0
              ? dbContextTokens
              : (dbTurn.uncachedInput || 0) + (dbTurn.cachedInput || 0);
        } else if (dbContextTokens > 0) {
          contextTokens = dbContextTokens;
        }
        previousContextTokens = contextTokens;
        lastPlannerModel = currentModel;
        contextTokens += eventContextTokens;
      } else {
        contextTokens += eventContextTokens;
      }
      lastCompletedLine = i + 1;
      continue;
    }

    const timestamp = parsed.created_at;
    if (!timestamp) {
      contextTokens += eventContextTokens;
      lastCompletedLine = i + 1;
      continue;
    }

    const bucketStart = toUtcHalfHourStart(timestamp);
    if (!bucketStart) {
      contextTokens += eventContextTokens;
      lastCompletedLine = i + 1;
      continue;
    }

    let model = currentModel || "antigravity-unknown";
    let delta = initTotals();
    let billedPlanner = false;

    if (parsed.type === "PLANNER_RESPONSE") {
      if (dbTurn?.hasUsageMetadata) {
        const uncached = dbTurn.uncachedInput || 0;
        const cached = dbTurn.cachedInput || 0;
        const reasoning = Math.min(dbTurn.reasoningOutput || 0, dbTurn.outputTokens);
        const output = Math.max(0, dbTurn.outputTokens - reasoning);

        delta.input_tokens = uncached;
        delta.cached_input_tokens = cached;
        delta.cache_creation_input_tokens = dbTurn.cacheCreationInput || 0;
        delta.output_tokens = output;
        delta.reasoning_output_tokens = reasoning;
        delta.total_tokens = uncached + cached + delta.cache_creation_input_tokens + output + reasoning;
        delta.billable_total_tokens = delta.total_tokens;
        delta.conversation_count = 1;
        billedPlanner = delta.total_tokens > 0;

        contextTokens = dbContextTokens > 0 ? dbContextTokens : uncached + cached;
      } else {
        const content = typeof parsed.content === "string" ? parsed.content : "";
        const thinking = typeof parsed.thinking === "string" ? parsed.thinking : "";

        if (dbContextTokens > 0) {
          contextTokens = dbContextTokens;
        }
        if (lastPlannerModel && model !== lastPlannerModel) {
          previousContextTokens = 0;
        }
        const inputDelta = Math.max(0, contextTokens - previousContextTokens);

        const outputTokens =
          antigravityValueTokens(content) + antigravityValueTokens(parsed.tool_calls);
        const reasoningTokens = antigravityValueTokens(thinking);

        delta.input_tokens = inputDelta;
        delta.output_tokens = outputTokens;
        delta.reasoning_output_tokens = reasoningTokens;
        delta.total_tokens = inputDelta + outputTokens + reasoningTokens;
        delta.billable_total_tokens = delta.total_tokens;
        delta.conversation_count = 1;
        billedPlanner = delta.total_tokens > 0;
      }
    }

    if (parsed.type !== "PLANNER_RESPONSE" || i < baselineLine) {
      if (billedPlanner) {
        previousContextTokens = contextTokens;
        lastPlannerModel = model;
      }
      contextTokens += eventContextTokens;
      lastCompletedLine = i + 1;
      continue;
    }

    const cKey = `${source}|${model}|${bucketStart}|${projectKey || ""}`;
    if (!contributions[cKey]) {
      contributions[cKey] = {
        source,
        model,
        bucketStart,
        projectKey: projectKey || null,
        projectRef: projectRef || null,
        totals: initTotals(),
        coverage: antigravityCoverage(),
      };
    }
    const contribution = contributions[cKey];
    addTotals(contribution.totals, delta);
    addAntigravityCoverage(contribution.coverage, observed);
    contribution.usagePrecision = antigravityPrecision(contribution.coverage);
    contribution.usageIsIncomplete = contribution.usagePrecision !== "exact";

    if (applyBuckets !== false && hourlyState && touchedBuckets) {
      const bucket = getHourlyBucket(hourlyState, source, model, bucketStart);
      addTotals(bucket.totals, delta);
      bucket.antigravityCoverage ||= antigravityCoverage();
      addAntigravityCoverage(bucket.antigravityCoverage, observed);
      tagAntigravityBucket(bucket, bucket.antigravityCoverage);
      touchedBuckets.add(bucketKey(source, model, bucketStart));

      if (projectKey && projectState && projectTouchedBuckets) {
        const projectBucket = getProjectBucket(
          projectState,
          projectKey,
          source,
          bucketStart,
          projectRef,
        );
        addTotals(projectBucket.totals, delta);
        projectTouchedBuckets.add(projectBucketKey(projectKey, source, bucketStart));
      }
    }
    const isNewForCounter = watermarkLine > 0 ? i >= watermarkLine : true;
    if (isNewForCounter && billedPlanner) {
      eventsAggregated += 1;
    }
    // Snapshot the pre-planner context first. The planner's own content+tool_calls
    // (eventContextTokens, added below) become part of the next turn's history,
    // so they MUST be billed as input on the next planner — don't fold them into
    // previousContextTokens or that history vanishes from the totals.
    previousContextTokens = contextTokens;
    lastPlannerModel = model;
    contextTokens += eventContextTokens;
    lastCompletedLine = i + 1;
  }

  return {
    lastLine: lastCompletedLine,
    eventsAggregated,
    contextTokens,
    previousContextTokens,
    currentModel,
    lastPlannerModel,
    usageSource: usagePrecision === "exact" ? "sqlite" : "estimated",
    usagePrecision,
    usageIsIncomplete: usagePrecision !== "exact",
    nonTokenModelEnum: stepMap?.size === 1 ? [...stepMap.values()][0].modelEnum : null,
    coverage,
    usageBuckets: Object.values(contributions).map((c) => ({
      timestamp: c.bucketStart, bucketStart: c.bucketStart, source: c.source,
      model: c.model, ...c.totals, usage_precision: c.usagePrecision,
      usage_is_incomplete: c.usageIsIncomplete,
    })),
    dbReadOk: !dbPath || stepMap !== null,
    contributions,
  };
}

async function readAntigravityDefaultModel(filePath) {
  try {
    // filePath: …/antigravity-cli/brain/<uuid>/.system_generated/logs/transcript.jsonl
    // Go up 5 levels to reach the variant root (e.g. …/antigravity-cli/)
    let dir = filePath;
    for (let i = 0; i < 5; i++) dir = path.dirname(dir);
    const raw = await fs.readFile(path.join(dir, "settings.json"), "utf8");
    const settings = JSON.parse(raw);
    if (settings.model && typeof settings.model === "string") {
      return normalizeAntigravityTranscriptModel(settings.model);
    }
  } catch (_) {
  }
  return null;
}

function parseAntigravityModelSelection(content) {
  if (typeof content !== "string" || !content) return null;
  const match = content.match(
    /changed setting `Model Selection` from .*? to ([^`\n]+?)(?:\s*\([^)]*\))?\.(?:\s+|$)/i,
  );
  if (!match) return null;
  return normalizeAntigravityTranscriptModel(match[1]);
}

function normalizeAntigravityTranscriptModel(modelName) {
  if (!modelName || typeof modelName !== "string") return null;
  let slug = modelName
    .trim()
    .replace(/\([^)]*\)/g, " ")
    .replace(/\b(thinking|xhigh|high|medium|low|fast)\b/gi, " ")
    .toLowerCase()
    .replace(/[^a-z0-9.]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/-{2,}/g, "-");
  if (!slug) return null;

  for (const marker of ["gemini", "claude", "gpt"]) {
    const idx = slug.indexOf(marker);
    if (idx >= 0) {
      slug = slug.slice(idx);
      break;
    }
  }
  // Claude dot versions and thinking variants share the same billing SKU.
  // Do not rewrite Gemini/GPT version dots or the selection channel flag.
  if (/^claude-/.test(slug)) slug = slug.replace(/\./g, "-");
  if (/^(gemini|claude|gpt)-/.test(slug)) return slug;
  return `antigravity-${slug}`;
}

function antigravityContextTokens(event) {
  if (!event || typeof event !== "object") return 0;
  let tokens = antigravityValueTokens(event.content);
  if (event.type === "PLANNER_RESPONSE" && event.tool_calls) {
    tokens += antigravityValueTokens(event.tool_calls);
  }
  return tokens;
}

function antigravityValueTokens(value) {
  if (typeof value === "string") return estimateAntigravityTokens(value);
  if (value == null) return 0;
  try {
    return estimateAntigravityTokens(JSON.stringify(value));
  } catch (_e) {
    return 0;
  }
}

function estimateAntigravityTokens(text) {
  if (typeof text !== "string" || text.length === 0) return 0;
  let cjk = 0;
  let other = 0;
  for (const ch of text) {
    if (isCjkCodePoint(ch.codePointAt(0))) {
      cjk += 1;
    } else {
      other += 1;
    }
  }
  return cjk + Math.ceil(other / 4);
}

function isCjkCodePoint(code) {
  return (
    (code >= 0x3400 && code <= 0x4dbf) ||
    (code >= 0x4e00 && code <= 0x9fff) ||
    (code >= 0x3040 && code <= 0x30ff)
  );
}

// ── Trae SOLO (ByteDance AI IDE) ─────────────────────────────────────────────
// https://www.trae.ai
//
// International TRAE usage comes from local encrypted chat_turn metadata.
//
// The ledger keeps one compact tuple per turn, keyed by a 128-bit digest, so a
// correction can retract exactly what the turn contributed even after TRAE
// deletes its history.
//
// v3 (2026-10-28): input without a cache split is now PRICED — the split is
// inferred from the final request's observed hit rate (normalizeTraeUsage), so
// it lives inside input_tokens/cached_input_tokens. The unpriced remainder
// stays in the tuple for auditing only. A v2 ledger stores that remainder as a
// separate column, so it is bumped to force one clean rebuild instead of
// mixing two accounting semantics in the same bucket.
// v4: display_model_name / Dola aliases must retract rows persisted under the
// internal deployment id, so bump the ledger once instead of mixing names.
const TRAE_CURSOR_VERSION = 4;
const HALF_HOUR_MS = 30 * 60 * 1000;
const [T_SESSION, T_MODEL, T_BUCKET, T_MODIFIED, T_STORE, T_INPUT, T_CACHED, T_WRITTEN,
  T_OUTPUT, T_REASONING, T_CONVERSATIONS, T_ESTIMATED, T_UNPRICED] = Array.from({ length: 13 }, (_, i) => i);

function packTraeTurn({ session, model, bucketStart, totals, modifiedAt, store }) {
  return [session, model, Date.parse(bucketStart) / HALF_HOUR_MS, modifiedAt, store,
    totals.input_tokens, totals.cached_input_tokens, totals.cache_creation_input_tokens,
    totals.output_tokens, totals.reasoning_output_tokens, totals.conversation_count,
    totals.usage_precision === "estimated" ? 1 : 0, totals.unpriced_input_tokens || 0];
}

function unpackTraeTotals(turn) {
  const totals = {
    input_tokens: turn[T_INPUT],
    cached_input_tokens: turn[T_CACHED],
    cache_creation_input_tokens: turn[T_WRITTEN],
    output_tokens: turn[T_OUTPUT],
    reasoning_output_tokens: turn[T_REASONING],
    // The unpriced remainder is already folded into input_tokens and
    // cached_input_tokens (v3 semantics) — adding it again would double-count
    // the turn when a correction retracts it.
    total_tokens: turn[T_INPUT] + turn[T_CACHED] + turn[T_WRITTEN] + turn[T_OUTPUT] + turn[T_REASONING],
    conversation_count: turn[T_CONVERSATIONS],
  };
  if (turn[T_ESTIMATED]) totals.usage_precision = "estimated";
  return totals;
}

function traeTurnBucketStart(turn) {
  return new Date(turn[T_BUCKET] * HALF_HOUR_MS).toISOString();
}

async function parseTraeIncremental({
  dbPaths,
  cursors,
  queuePath,
  env = process.env,
  onProgress,
  readUsageRows = readTraeUsageRows,
} = {}) {
  const paths = dbPaths || resolveTraeDbPaths(env);
  const hourlyState = normalizeHourlyState(cursors.hourly);
  // Queue writes and reads may fail. Publish cursor changes only after the
  // append succeeds, including copies of the mutable bucket totals.
  hourlyState.buckets = Object.fromEntries(Object.entries(hourlyState.buckets).map(([key, bucket]) => [
    key, key.startsWith("trae|") ? { ...bucket, totals: { ...bucket.totals } } : bucket,
  ]));
  hourlyState.groupQueued = { ...hourlyState.groupQueued };
  // A ledger with another TRAE_CURSOR_VERSION cannot retract what it
  // contributed, so rebuild the TRAE buckets from the stores instead of
  // adding every turn on top of them.
  const prior = cursors.trae?.version === TRAE_CURSOR_VERSION ? cursors.trae : null;
  const rebuilding = !prior && Boolean(cursors.trae);
  if (rebuilding) clearSourceHourlyBuckets(hourlyState, "trae");
  const turns = { ...prior?.turns };
  const databases = { ...prior?.databases };
  const stores = [...(prior?.stores || [])];
  const touchedBuckets = new Set();
  const conversations = new Set(Object.values(turns)
    .filter((turn) => turn[T_CONVERSATIONS] > 0).map((turn) => turn[T_SESSION]));
  // 128-bit digests: identifiers are hashed before they are stored.
  const digest = (value) => crypto.createHash("sha256").update(value).digest().subarray(0, 16).toString("base64url");
  let recordsProcessed = 0;
  let eventsAggregated = 0;
  let recordsSkipped = 0;
  let estimatedRecords = 0;
  let unpricedRecords = 0;
  const errors = [];
  for (const dbPath of [...new Set(paths)]) {
    const databaseKey = digest(path.resolve(dbPath));
    let store = stores.indexOf(databaseKey);
    if (store < 0) store = stores.push(databaseKey) - 1;
    let rows;
    let fingerprint;
    let finalFingerprint;
    try {
      // existsSync also returns false for permission errors. Let stat/read
      // report inaccessible stores instead of treating them as absent.
      fssync.statSync(dbPath);
      fingerprint = devinSqliteFingerprint(dbPath);
      if (sameSqliteFingerprint(fingerprint, databases[databaseKey])) continue;
      rows = await readUsageRows(dbPath, { env });
      finalFingerprint = devinSqliteFingerprint(dbPath);
    } catch (err) {
      // One install can be locked, corrupt, or use a different key while
      // another remains readable. Its prior fingerprint stays retryable;
      // successful stores still publish together after the queue append.
      errors.push({ database: dbPath, message: err?.message || String(err) });
      continue;
    }
    for (const row of rows) {
      recordsProcessed += 1;
      const totals = normalizeTraeUsage(row.usage, { model: row.model });
      const timestamp = traeTimestamp(row.created_at);
      const bucketStart = timestamp && toUtcHalfHourStart(timestamp);
      const rowId = row.turn_id || row.id;
      if (!totals || !bucketStart || rowId == null || rowId === "") {
        recordsSkipped += 1;
        continue;
      }
      const session = digest(String(row.session_id || `${databaseKey}:${rowId}`));
      // Stable turn ids deduplicate copies across the two international app
      // stores. Numeric SQLite ids are only unique within their database.
      const identity = digest(JSON.stringify(row.turn_id
        ? [session, row.turn_id] : [databaseKey, rowId]));
      const previous = turns[identity];
      const modifiedAt = Date.parse(traeTimestamp(row.updated_at) || timestamp);
      // A copied turn in another install can lag behind the original. Never
      // let an unrelated rescan of that stale store retract newer usage.
      // Without a newer timestamp, conflicting copies retain their owner.
      if (previous && previous[T_STORE] !== store && modifiedAt <= previous[T_MODIFIED]) continue;
      if (!previous && totals.total_tokens === 0) continue;
      if (totals.usage_precision === "estimated") estimatedRecords += 1;
      if (totals.unpriced_input_tokens > 0) unpricedRecords += 1;
      totals.conversation_count = previous
        ? previous[T_CONVERSATIONS]
        : conversations.has(session) ? 0 : 1;
      conversations.add(session);
      const model = normalizeTraeModel(row.model);
      const next = packTraeTurn({ session, model, bucketStart, totals, modifiedAt, store });
      if (previous && next.every((value, i) => i === T_MODIFIED || i === T_STORE || value === previous[i])) {
        turns[identity] = next;
        continue;
      }
      if (previous) {
        const previousBucket = traeTurnBucketStart(previous);
        const old = getHourlyBucket(hourlyState, "trae", previous[T_MODEL], previousBucket);
        subtractTotals(old.totals, unpackTraeTotals(previous));
        touchedBuckets.add(bucketKey("trae", previous[T_MODEL], previousBucket));
      }
      const bucket = getHourlyBucket(hourlyState, "trae", model, bucketStart);
      addTotals(bucket.totals, totals);
      touchedBuckets.add(bucketKey("trae", model, bucketStart));
      turns[identity] = next;
      eventsAggregated += 1;
    }
    // A read that races with a writer must be retried on the next sync.
    databases[databaseKey] = sameSqliteFingerprint(fingerprint, finalFingerprint)
      ? fingerprint : null;
    if (typeof onProgress === "function") {
      onProgress({ recordsProcessed, eventsAggregated, bucketsQueued: touchedBuckets.size });
    }
  }
  // Rebuild precision from the retained contributions, including unchanged
  // stores. A correction can replace the last estimated turn with reported
  // usage without changing numeric totals, or move it to another bucket.
  const bucketPrecisions = new Map();
  for (const turn of Object.values(turns)) {
    const key = bucketKey("trae", turn[T_MODEL], traeTurnBucketStart(turn));
    if (!touchedBuckets.has(key) || unpackTraeTotals(turn).total_tokens === 0) continue;
    bucketPrecisions.set(key, mergeGrokUsagePrecision(
      bucketPrecisions.get(key), turn[T_ESTIMATED] ? "estimated" : "reported",
    ));
  }
  for (const key of touchedBuckets) {
    const precision = bucketPrecisions.get(key);
    hourlyState.buckets[key].usage_precision = precision === "reported" ? null : precision || null;
  }
  // A rebuild is all or nothing. Buckets rebuilt from a subset of the stores
  // would replace shared buckets with partial totals, and each retry would
  // append every row again. Keep the old hourly state and ledger instead.
  if (rebuilding && errors.length) {
    return { recordsProcessed, eventsAggregated, bucketsQueued: 0, recordsSkipped, estimatedRecords, unpricedRecords, errors };
  }
  await ensureDir(path.dirname(queuePath));
  let bucketsQueued = await enqueueTouchedBuckets({ queuePath, hourlyState, touchedBuckets });
  cursors.hourly = hourlyState;
  if (rebuilding) {
    // The old ledger may have filed a turn under another bucket key (model or
    // half-hour); retract those rows so the dashboard does not count it twice.
    const keepKeys = new Set(Object.keys(hourlyState.buckets).filter((key) => key.startsWith("trae|")));
    bucketsQueued += await retractStaleSourceQueueRows(queuePath, "trae", keepKeys);
  }
  cursors.trae = { version: TRAE_CURSOR_VERSION, stores, databases, turns };
  return { recordsProcessed, eventsAggregated, bucketsQueued, recordsSkipped, estimatedRecords, unpricedRecords, errors };
}

// Ordered candidate app-dir names. The CN IDE build installs as "Trae CN" on
// Windows; the international build installs as "TRAE SOLO"; the CN SOLO build
// uses its own "TRAE SOLO CN" directory (upstream TT v1.5.24 #1134). All expose
// the same iCubeServerData entitlement key, so any is a valid Trae IDE install.
function traeCandidateAppDirs(env = process.env) {
  const override = env.TOKENTRACKER_TRAE_HOME;
  if (typeof override === "string" && override.trim().length > 0) {
    return [override.trim()];
  }
  const home = require("node:os").homedir();
  if (process.platform === "darwin") {
    return [
      path.join(home, "Library", "Application Support", "TRAE SOLO"),
      path.join(home, "Library", "Application Support", "TRAE SOLO CN"),
      path.join(home, "Library", "Application Support", "Trae CN"),
    ];
  }
  if (process.platform === "win32") {
    // A Windows box with no APPDATA still keeps Trae under the standard
    // roaming profile — falling through to the dot-dir below would point at
    // a location Trae never writes.
    const appData =
      typeof env.APPDATA === "string" && env.APPDATA.trim()
        ? env.APPDATA.trim()
        : path.join(home, "AppData", "Roaming");
    return [
      path.join(appData, "TRAE SOLO"),
      path.join(appData, "Trae CN"),
      path.join(appData, "TRAE SOLO CN"),
    ];
  }
  // Linux and friends: TRAE SOLO ships official builds for macOS/Windows
  // only, so there is no verified app-data layout to default to. Fall back to
  // a deterministic home-dir path (best-effort detection);
  // TOKENTRACKER_TRAE_HOME always wins for unusual installs.
  return [path.join(home, ".trae-solo")];
}

// Best-effort: the first candidate that exists on disk (used for display/init
// detection). When no install is present, returns the primary candidate so
// callers still get a deterministic path to report.
function resolveTraePath(env = process.env) {
  const candidates = traeCandidateAppDirs(env);
  for (const dir of candidates) {
    try { if (fssync.existsSync(dir)) return dir; } catch (_error) {}
  }
  return candidates.length ? candidates[0] : null;
}

function resolveTraeStoragePath(env = process.env) {
  for (const dir of traeCandidateAppDirs(env)) {
    const p = path.join(dir, "User", "globalStorage", "storage.json");
    try { if (fssync.existsSync(p)) return p; } catch (_error) {}
  }
  return null;
}

/**
 * Extract the Trae SOLO entitlement snapshot from parsed storage.json
 * serverData (the value under iCubeServerData://icube.cloudide).
 * Returns a normalized entitlement object, or null when the serverData
 * carries no valid entitlementInfo. Shared by the status read path
 * (readTraeEntitlementFromStorage).
 */
function normalizeTraeEntitlement(serverData) {
  let ent;
  try {
    ent = typeof serverData === "string" ? JSON.parse(serverData) : serverData;
  } catch {
    return null;
  }
  // The parsed serverData may legitimately be JSON `null` (e.g. the string
  // "null") or another non-object — treat it as no valid snapshot.
  if (!ent || typeof ent !== "object" || Array.isArray(ent)) return null;
  const entitlementInfo = ent.entitlementInfo;
  if (!entitlementInfo || typeof entitlementInfo !== "object") return null;
  const detail = entitlementInfo.detail || {};
  return {
    identity: entitlementInfo.identityStr,
    identity_code: entitlementInfo.identity,
    has_package: entitlementInfo.hasPackage,
    is_dollar_billing: entitlementInfo.isDollarUsageBilling,
    pro_period: entitlementInfo.proPeriod,
    enable_solo_builder: entitlementInfo.enableSoloBuilder,
    enable_solo_coder: entitlementInfo.enableSoloCoder,
    fast_request_per: detail.fastRequestPer,
    in_waitlist: detail.inWaitlist,
  };
}

/**
 * Read the current Trae SOLO entitlement snapshot straight from the Trae
 * Local State storage.json, without touching the token-count-only queue
 * (CLAUDE.md privacy contract). Returns a normalized entitlement object
 * with a captured_at timestamp, or null when storage.json is missing,
 * unparseable, or carries no valid entitlement snapshot.
 */
function readTraeEntitlementFromStorage(storagePath) {
  if (!storagePath) return null;
  let fd;
  try {
    fd = fssync.openSync(storagePath, "r");
  } catch {
    return null;
  }
  let stat = null;
  let raw;
  try {
    stat = fssync.fstatSync(fd);
    raw = fssync.readFileSync(fd, "utf8");
  } catch {
    return null;
  } finally {
    try {
      fssync.closeSync(fd);
    } catch {
      // fd already closed; nothing to do.
    }
  }
  let storage;
  try {
    storage = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!storage || typeof storage !== "object" || Array.isArray(storage)) {
    return null;
  }
  const serverKey = "iCubeServerData://icube.cloudide";
  const serverData = storage[serverKey];
  if (!serverData) return null;
  const entitlement = normalizeTraeEntitlement(serverData);
  if (!entitlement) return null;
  return {
    ...entitlement,
    captured_at: stat ? new Date(stat.mtimeMs).toISOString() : null,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Trae Work CN (国内版) — usage API incremental parser.
//
// TRAE CN's usage API reports per-session rows that are NOT append-only:
// a session can be re-reported with corrected token totals, a different model,
// or a shifted time bucket. This parser keeps the last normalized contribution
// per session_id under `cursors.traeCn` and reconciles by subtracting the
// previous contribution from its old bucket before adding the new one, so
// corrections retract the stale tuple instead of stacking. Only the normalized
// contribution is persisted — no raw API rows, cost/credits, auth, refresh
// tokens, or prompt previews. Source is always `trae-cn`.
const TRAE_CN_SOURCE = "trae-cn";
const TRAE_CN_STATE_VERSION = 1;
const TRAE_CN_UNKNOWN_MODEL = "trae-cn-unknown";

function normalizeTraeCnState(raw) {
  if (raw === undefined || raw === null) {
    return {
      version: TRAE_CN_STATE_VERSION,
      sessions: {},
      prunedBeforeMs: 0,
      updatedAt: null,
    };
  }
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Trae CN cursor state is malformed.");
  }
  if (raw.version !== TRAE_CN_STATE_VERSION) {
    throw new Error(`Trae CN cursor state version ${raw.version} is not supported.`);
  }
  if (!raw.sessions || typeof raw.sessions !== "object" || Array.isArray(raw.sessions)) {
    throw new Error("Trae CN cursor sessions are malformed.");
  }
  return {
    version: TRAE_CN_STATE_VERSION,
    sessions: { ...raw.sessions },
    prunedBeforeMs:
      Number.isFinite(raw.prunedBeforeMs) && raw.prunedBeforeMs > 0 ? raw.prunedBeforeMs : 0,
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : null,
  };
}

function isValidTraeCnTotals(totals) {
  if (!totals || typeof totals !== "object") return false;
  for (const key of [
    "input_tokens",
    "cached_input_tokens",
    "cache_creation_input_tokens",
    "output_tokens",
    "reasoning_output_tokens",
    "total_tokens",
    "billable_total_tokens",
    "conversation_count",
  ]) {
    if (!Number.isSafeInteger(totals[key]) || totals[key] < 0) return false;
  }
  // Bill money (credits/¥) is optional and fractional: absent on every
  // contribution recorded before the capture existed, present values must be
  // finite nonnegative numbers (never integers — the bill reports 82.5276).
  for (const key of ["credits", "cost_cny"]) {
    const value = totals[key];
    if (value === undefined || value === null) continue;
    if (!Number.isFinite(value) || value < 0) return false;
  }
  return true;
}

// Canonical UTC half-hour bucketStart produced by toUtcHalfHourStart:
// "YYYY-MM-DDTHH:00:00.000Z" or "YYYY-MM-DDTHH:30:00.000Z".
function isValidTraeCnBucketStart(value) {
  if (typeof value !== "string") return false;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:(00|30):00\.000Z$/.test(value)) return false;
  const dt = new Date(value);
  return Number.isFinite(dt.getTime()) && dt.toISOString() === value;
}

// Validate a stored prior contribution before it is ever subtracted, so a
// tampered or corrupt cursor fails closed instead of silently rewinding buckets.
// Enforces this provider's fixed canonical invariant (all totals safe
// nonnegative integers, reasoning=0, conversation_count=1,
// total=input+cached+cacheCreation+output, billable=total) plus a canonical
// half-hour UTC bucketStart.
function validateTraeCnStoredContribution(entry) {
  if (!entry || typeof entry !== "object") {
    throw new Error("Trae CN stored session contribution is malformed.");
  }
  if (
    typeof entry.model !== "string" ||
    !entry.model.trim() ||
    entry.model.includes("|")
  ) {
    throw new Error("Trae CN stored session model is malformed.");
  }
  if (!isValidTraeCnBucketStart(entry.bucketStart)) {
    throw new Error("Trae CN stored session bucket is malformed.");
  }
  if (!isValidTraeCnTotals(entry.totals)) {
    throw new Error("Trae CN stored session totals are malformed.");
  }
  const { totals } = entry;
  if (totals.reasoning_output_tokens !== 0 || totals.conversation_count !== 1) {
    throw new Error("Trae CN stored session totals are malformed.");
  }
  const sum =
    totals.input_tokens +
    totals.cached_input_tokens +
    totals.cache_creation_input_tokens +
    totals.output_tokens;
  if (totals.total_tokens !== sum || totals.billable_total_tokens !== totals.total_tokens) {
    throw new Error("Trae CN stored session totals are malformed.");
  }
}

// Token fields may live in `row.extra_info` (object or JSON string) or at the
// top level of the row. Missing values are NOT coerced to zero.
function traeCnExtraInfo(row) {
  const extra = row?.extra_info;
  if (extra && typeof extra === "object" && !Array.isArray(extra)) return extra;
  if (typeof extra === "string") {
    try {
      const parsed = JSON.parse(extra);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    } catch (_e) {}
  }
  return null;
}

function traeCnTokenField(row, extra, key) {
  if (extra && extra[key] !== undefined && extra[key] !== null) return extra[key];
  if (row && row[key] !== undefined && row[key] !== null) return row[key];
  return undefined;
}

// Money fields (credits_float / cost_money_float) are fractional bill figures,
// not integer token counters: absent means "this bill shape predates the
// field" (legal — treated as 0), while a present non-finite or negative value
// is a malformed bill and fails closed like the token fields do. Rounded to
// 1e-6 on capture so repeated adds/subtracts never accumulate float drift.
function traeCnMoneyField(row, key) {
  const value = row ? row[key] : undefined;
  if (value === undefined || value === null) return 0;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) {
    throw new Error(`Trae CN session row has an invalid ${key}.`);
  }
  return Math.round(n * 1e6) / 1e6;
}

// Normalize one raw session row into the canonical contribution, or throw
// before any cursor/bucket mutation happens. Returns
// { sessionId, model, bucketStart, totals }.
function normalizeTraeCnSession(row) {
  const sessionId = typeof row?.session_id === "string" ? row.session_id.trim() : "";
  if (!sessionId) {
    throw new Error("Trae CN session row is missing session_id.");
  }
  let model;
  if (row?.model_name === undefined || row?.model_name === null) {
    model = TRAE_CN_UNKNOWN_MODEL;
  } else if (typeof row.model_name === "string") {
    model = row.model_name.trim() || TRAE_CN_UNKNOWN_MODEL;
  } else {
    throw new Error("Trae CN session row has an invalid model_name.");
  }
  if (model.includes("|")) {
    throw new Error("Trae CN session row has an unsupported model name.");
  }
  if (!Number.isSafeInteger(row?.usage_time) || row.usage_time <= 0) {
    throw new Error("Trae CN session row has an invalid usage_time.");
  }
  const bucketStart = toUtcHalfHourStart(row.usage_time * 1000);
  if (!bucketStart) {
    throw new Error("Trae CN session row has an invalid usage_time.");
  }
  const extra = traeCnExtraInfo(row);
  // Cache fields may be absent for models without a prompt-cache concept
  // (Doubao / DeepSeek on TRAE CN) — an absent cache field means "no cache
  // activity", i.e. 0, NOT a malformed row. input/output stay mandatory.
  //
  // `input_token` is cache-INCLUSIVE: verifying real rows against TRAE CN's
  // own credit billing, credits = fresh_input*p + cache_read*(p/4) + output*q
  // fits every row with zero residual only under this reading (same
  // convention as Codex / Qoder). Peel the cache subsets off into their own
  // columns and report only the remainder as ordinary input, otherwise cached
  // context is double-counted in dashboards and cost calculations. cache_write
  // was 0 across all observed rows; it is treated as a further subset of the
  // cache-inclusive input (clamped so the buckets always sum back to it).
  const cacheRead = traeCnTokenField(row, extra, "cache_read_token");
  const cacheWrite = traeCnTokenField(row, extra, "cache_write_token");
  const fields = [
    ["input_token", traeCnTokenField(row, extra, "input_token")],
    ["output_token", traeCnTokenField(row, extra, "output_token")],
    ["cache_read_token", cacheRead === undefined || cacheRead === null ? 0 : cacheRead],
    ["cache_write_token", cacheWrite === undefined || cacheWrite === null ? 0 : cacheWrite],
  ];
  for (const [label, value] of fields) {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new Error(`Trae CN session row has an invalid ${label}.`);
    }
  }
  const rawInput = fields[0][1];
  const outputTokens = fields[1][1];
  const cachedInput = Math.min(rawInput, fields[2][1]);
  const cacheCreation = Math.min(rawInput - cachedInput, fields[3][1]);
  const total = rawInput + outputTokens;
  if (!Number.isSafeInteger(total)) {
    throw new Error("Trae CN session row token totals overflow.");
  }
  // Money fields from the official bill (probe 2026-12-13: every row carries
  // credits_float/cost_money_float; GLM-5.3-Flash bills 82.5276 credits =
  // ¥2.06319). Since the 12-12 client update the API reports session token
  // counts as explicit zeros and stops deriving them anywhere else — the
  // credit/money figures are the ONLY honest quantities left for those
  // sessions, so they are captured here for the dashboard's credits card
  // (owner-approved option A). They are DISPLAY metrics only: they never enter
  // total_cost_usd, so the ceiling-fold accounting stays untouched (owner
  // ruling 2026-11-15). Absent → 0 (older bill shapes); present but malformed
  // → fail closed like the token fields.
  const credits = traeCnMoneyField(row, "credits_float");
  const costCny = traeCnMoneyField(row, "cost_money_float");
  const totals = {
    input_tokens: rawInput - cachedInput - cacheCreation,
    output_tokens: outputTokens,
    cached_input_tokens: cachedInput,
    cache_creation_input_tokens: cacheCreation,
    reasoning_output_tokens: 0,
    total_tokens: total,
    billable_total_tokens: total,
    conversation_count: 1,
  };
  // Zero-omitted (the priority-subset discipline): credit-less sessions keep
  // byte-stable totals/totalsKey, so re-observing them without credits is a
  // no-op instead of a reconcile churn.
  if (credits > 0) totals.credits = credits;
  if (costCny > 0) totals.cost_cny = costCny;
  return {
    sessionId,
    model,
    bucketStart,
    totals,
  };
}

// Fail closed instead of letting subtractTotals clamp a stored prior
// contribution that exceeds its source bucket (a corruption signal).
// INTEGER columns only: total_cost_usd — and now the TRAE CN bill money
// (credits/cost_cny) — are float accumulators whose binary rounding can trail
// a recomputed sum by ulps, so they rely on subtractTotals' clamp instead of a
// strict covers assertion.
function assertTraeCnBucketCovers(bucketTotals, previousTotals) {
  for (const key of [
    "input_tokens",
    "cached_input_tokens",
    "cache_creation_input_tokens",
    "output_tokens",
    "reasoning_output_tokens",
    "total_tokens",
    "billable_total_tokens",
    "conversation_count",
  ]) {
    if ((bucketTotals[key] || 0) < (previousTotals[key] || 0)) {
      throw new Error("Trae CN state corruption: stored contribution exceeds its bucket totals.");
    }
  }
}

// Account session state: a queue record (kind: "account_session_state")
// carrying the CANONICAL observation of ONE provider-side TRAE CN session.
// Cloud truth for trae-cn lives at the session level
// (tokentracker_account_session_states; ingest edge upserts via
// tokentracker_upsert_account_session_states): identity is
// (user_id, source, session_id) - device_id is NOT identity (the usage API
// request carries no device discriminator). Evidence split (2026-08-17, one
// account, three real fetches 137 -> 141 -> 164): repeated-fetch id
// stability VERIFIED (137/137 persisted, corrections KEPT ids), cross-window
// stability VERIFIED (exact subsets), no duplicate ids OBSERVED. Cross-device
// same-account id stability is NOT DIRECTLY VERIFIED - no device
// discriminator in the request body is necessary but not sufficient (a
// device/login context could ride inside the JWT / server auth context), and
// no second independent device/auth experiment was run.
//
// The three correction classes collapse into ONE whole-row replace:
//   downward  S tokens 100 -> 60
//   model     S model A -> B
//   bucket    S bucket 10:00 -> 10:30
// A fresh device with no cursor history uploads every session it observes;
// the cloud LWW guard reconciles versions. ABSENCE is NOT PROVEN to mean
// deletion, so nothing is ever emitted for sessions missing from a
// non-empty snapshot, and an empty payload emits nothing at all.
//
// snapshot_verified_at is the CLIENT logical fetch stamp (the API exposes no
// provider-side ordering signal - headers carry only CDN trace ids, rows
// carry no revision). It is stamped once per real fetch and replayed
// verbatim by this append-only queue; the cloud upsert applies strictly
// newer (>) stamps only, so replays are idempotent and a transport retry of
// an older observation cannot displace a newer one. Cross-device ordering
// under clock skew is a documented residual risk, NOT strict correctness.
//
// Appended AFTER the bucket rows of the same sync (queue order guarantees a
// device's rows land before the states describing them). Bucket-row readers
// skip this record via its kind field (it carries no hour_start and is not
// a usage row).
async function appendTraeCnSessionStates({ queuePath, observations, verifiedAtMs }) {
  if (!Array.isArray(observations) || observations.length === 0) return 0;
  if (!Number.isFinite(verifiedAtMs)) {
    throw new Error("Trae CN session states require a finite verification stamp.");
  }
  const verifiedAt = new Date(verifiedAtMs).toISOString();
  const lines = [];
  for (const obs of observations) {
    const t = obs.totals;
    lines.push(
      JSON.stringify({
        kind: "account_session_state",
        source: TRAE_CN_SOURCE,
        session_id: obs.sessionId,
        model: obs.model,
        bucket_start: obs.bucketStart,
        input_tokens: t.input_tokens,
        output_tokens: t.output_tokens,
        cached_input_tokens: t.cached_input_tokens,
        cache_creation_input_tokens: t.cache_creation_input_tokens,
        reasoning_output_tokens: t.reasoning_output_tokens,
        total_tokens: t.total_tokens,
        // Bill money rides the canonical observation so the account view's
        // credits card survives the cross-device upsert (LWW whole-row
        // replace). Omitted when absent/zero: older observations keep their
        // exact previous shape.
        ...(Number(t.credits) > 0 ? { credits: t.credits } : {}),
        ...(Number(t.cost_cny) > 0 ? { cost_cny: t.cost_cny } : {}),
        snapshot_verified_at: verifiedAt,
      }),
    );
  }
  await fs.appendFile(queuePath, lines.join("\n") + "\n", "utf8");
  return lines.length;
}

async function parseTraeCnApiIncremental({
  sessions,
  cursors,
  queuePath,
  onProgress,
  windowStartMs,
  windowEndMs,
  snapshotVerifiedAtMs,
} = {}) {
  if (!Array.isArray(sessions)) {
    throw new Error("Trae CN sessions must be an array.");
  }
  if (!cursors || typeof cursors !== "object" || Array.isArray(cursors)) {
    throw new Error("Trae CN cursors must be a writable object.");
  }
  await ensureDir(path.dirname(queuePath));

  // Validate persisted state up front (fresh absent state initializes version
  // 1; malformed state / unexpected version fails closed instead of resetting).
  // Deep-clone the normalized working states so reconciliation and enqueue
  // mutations never touch `cursors` before the final assignment succeeds.
  const hourlyState = structuredClone(normalizeHourlyState(cursors?.hourly));
  const traeCnState = structuredClone(normalizeTraeCnState(cursors?.traeCn));

  if (sessions.length === 0) {
    // Empty payload is a successful no-op: no usage mutation, no session
    // state records.
    //
    // Evidence check (2026-08-16, two real fetches 17min apart over the same
    // account: 137 -> 141 sessions, 0 disappeared, 0 rows changed) shows the
    // session set is stable, but NOTHING proves 'absent from the response'
    // means 'authoritatively deleted / zero' — so the absence contract is
    // NOT PROVEN and must stay symmetric everywhere: a session missing from
    // a non-empty snapshot never emits a retraction, and an empty response
    // asserts nothing at all. Canonical corrections ride on explicit
    // observations only.
    return { recordsProcessed: 0, eventsAggregated: 0, bucketsQueued: 0 };
  }

  // Full prevalidation + in-payload dedupe BEFORE any cursor/bucket mutation.
  //
  // ANY malformed row fails the whole snapshot closed. Canonical session
  // states assert this device actually understood the snapshot, so a
  // partially understood snapshot (99 valid + 1 uninterpretable row) must
  // never be enqueued: it would become the canonical cloud state. The
  // provider-level try/catch in cmdSync keeps the failure
  // isolated (other providers sync on) and the error message carries only
  // the count + reason - no session ids, tokens, or credentials. Confirmed
  // LEGAL variations must not land here: absent cache fields are already
  // coerced to 0 inside normalizeTraeCnSession (models without a prompt
  // cache concept); only truly uninterpretable rows (bad session_id /
  // usage_time / token numbers / model, impossible schema) throw.
  const bySession = new Map();
  let skippedRows = 0;
  let firstSkipReason = "";
  for (const row of sessions) {
    let normalized;
    try {
      normalized = normalizeTraeCnSession(row);
    } catch (error) {
      skippedRows += 1;
      if (!firstSkipReason) firstSkipReason = error?.message || "unknown";
      continue;
    }
    const existing = bySession.get(normalized.sessionId);
    if (existing) {
      const identical =
        existing.model === normalized.model &&
        existing.bucketStart === normalized.bucketStart &&
        totalsKey(existing.totals) === totalsKey(normalized.totals);
      if (!identical) {
        throw new Error("Trae CN session rows contain conflicting contributions.");
      }
      continue; // exact duplicate within one payload is accepted once
    }
    bySession.set(normalized.sessionId, normalized);
  }
  if (skippedRows > 0) {
    // Partial snapshots are not authoritative: one uninterpretable row means
    // the window was NOT fully verified, so fail closed - no bucket rows, no
    // session states, no cursor commit. The next sync replays from the same
    // cursor state (idempotent).
    throw new Error(
      `Trae CN snapshot is not authoritative: ${skippedRows} malformed row${skippedRows !== 1 ? "s" : ""} (first: ${firstSkipReason}).`,
    );
  }
  const touchedBuckets = new Set();
  const cb = typeof onProgress === "function" ? onProgress : null;
  const total = sessions.length;
  let index = 0;
  let eventsAggregated = 0;

  // Validate EVERY existing stored contribution up front — not just sessions
  // present in the incoming payload — so an unrelated malformed entry fails
  // closed before any reconciliation mutation.
  for (const sessionId of Object.keys(traeCnState.sessions)) {
    validateTraeCnStoredContribution(traeCnState.sessions[sessionId]);
  }

  // Monotonic prune (same watermark pattern as the kiroCli cap above): the
  // sync caller fetches a fixed trailing window, so a session whose entire
  // half-hour bucket sits before windowStartMs can never reappear in a later
  // payload — its stored contribution is dead reconciliation weight. Prune
  // only when the window start moved FORWARD past the persisted watermark:
  // an entry evicted under window W1 and re-fetched under an earlier window
  // would find previousEntry undefined and count twice. The +30min margin
  // matches bucketStart's half-hour floor, which can trail the row's
  // usage_time by up to 30 minutes.
  if (Number.isFinite(windowStartMs) && windowStartMs > traeCnState.prunedBeforeMs) {
    const pruneCutoffMs = windowStartMs - 30 * 60 * 1000;
    for (const sessionId of Object.keys(traeCnState.sessions)) {
      const bucketMs = Date.parse(traeCnState.sessions[sessionId].bucketStart);
      if (Number.isFinite(bucketMs) && bucketMs <= pruneCutoffMs) {
        delete traeCnState.sessions[sessionId];
      }
    }
    traeCnState.prunedBeforeMs = windowStartMs;
  }

  // Deterministic: process unique session ids in sorted order. Sessions
  // whose canonical observation changed (or that were never seen) are also
  // collected for the account_session_state queue records.
  const sessionIds = [...bySession.keys()].sort();
  const changedObservations = [];
  for (const sessionId of sessionIds) {
    const current = bySession.get(sessionId);
    const previousEntry = traeCnState.sessions[sessionId];

    const unchanged =
      previousEntry &&
      totalsKey(previousEntry.totals) === totalsKey(current.totals) &&
      previousEntry.bucketStart === current.bucketStart &&
      previousEntry.model === current.model;
    if (unchanged) {
      index += 1;
      if (cb) cb({ index, total, eventsAggregated, bucketsQueued: touchedBuckets.size });
      continue;
    }

    if (previousEntry) {
      const oldBucket = getHourlyBucket(
        hourlyState,
        TRAE_CN_SOURCE,
        previousEntry.model,
        previousEntry.bucketStart,
      );
      assertTraeCnBucketCovers(oldBucket.totals, previousEntry.totals);
      subtractTotals(oldBucket.totals, previousEntry.totals);
      touchedBuckets.add(bucketKey(TRAE_CN_SOURCE, previousEntry.model, previousEntry.bucketStart));
    }

    const bucket = getHourlyBucket(hourlyState, TRAE_CN_SOURCE, current.model, current.bucketStart);
    addTotals(bucket.totals, current.totals);
    touchedBuckets.add(bucketKey(TRAE_CN_SOURCE, current.model, current.bucketStart));

    traeCnState.sessions[sessionId] = {
      model: current.model,
      bucketStart: current.bucketStart,
      totals: { ...current.totals },
      updatedAt: new Date().toISOString(),
    };
    changedObservations.push({
      sessionId,
      model: current.model,
      bucketStart: current.bucketStart,
      totals: current.totals,
    });
    eventsAggregated += 1;
    index += 1;
    if (cb) cb({ index, total, eventsAggregated, bucketsQueued: touchedBuckets.size });
  }

  const bucketsQueued = await enqueueTouchedBuckets({ queuePath, hourlyState, touchedBuckets });
  // Emit canonical session observations only after the reconciled bucket
  // rows are durably queued; a failure here aborts before cursor commit, so
  // the next sync replays the (idempotent) reconciliation and re-appends
  // both. snapshot_verified_at is stamped once per real fetch; the
  // append-only queue replays it verbatim, so transport retries never fake
  // freshness. Unchanged sessions emit nothing - a fixed-now no-change sync
  // stays byte-identical.
  const verifiedAtMs = Number.isFinite(snapshotVerifiedAtMs) ? snapshotVerifiedAtMs : Date.now();
  await appendTraeCnSessionStates({
    queuePath,
    observations: changedObservations,
    verifiedAtMs,
  });
  const updatedAt = new Date().toISOString();
  hourlyState.updatedAt = updatedAt;
  traeCnState.updatedAt = updatedAt;
  // Assign cursor state only after enqueue succeeds.
  cursors.hourly = hourlyState;
  cursors.traeCn = traeCnState;

  return { recordsProcessed: total, eventsAggregated, bucketsQueued, skippedRows };
}

// ── TRAE CN merged-app local database (companion to the cloud bill above) ──
//
// The unified Trae CN IDE keeps its own request log in
// %APPDATA%/Trae CN/ModularData/ai-agent/database.db (SQLCipher, streamed page
// by page). `chat_turn.context.token_usage` holds only the LAST LLM call of a
// turn, while an agent turn issues many calls; the same store records every
// call in `server_history_info` (token_usage = prompt + completion for that
// request, item_token_usage = that message's own output). Booking per-turn
// rows therefore under-counted multi-call turns by an order of magnitude
// (measured 2026-11-06: 10.2M vs 146.8M tokens for one day, 14.4x).
//
// v3 books per-request rows:
//   - incremental reads advance a rowid watermark, so a sync only touches the
//     pages of newly written calls instead of re-scanning the multi-GB
//     SQLCipher table (a full read of the request log takes ~45s);
//   - a full rebuild (first run after upgrade, store replacement, project
//     output (re)enabled, or once per TRAE_CN_FULL_RESCAN_MS) re-derives every
//     trae-cn bucket from the request log, so late usage corrections and rows
//     pruned from the local store cannot drift;
//   - cloud-only canonical sessions (observations not present in the local
//     request log) stay booked, so an opted-in cloud snapshot is not lost.
// v4: the request ledger started booking the client's exact_* split (cache
// read, exact prompt/output/reasoning) instead of the total-only estimate.
// v5: adds cache_observed_input_tokens per bucket — the input-side volume from
// rows actually carrying the exact fields, which the dashboard's estimate gate
// needs as a true coverage signal (a hit-rate-derived ratio cannot distinguish
// "fully measured, low hit rate" from "mostly unmeasured").
// v6: the coverage signal only counts rows that reported a CACHE READ — the
// 2026-11 client regime reports the prompt split without a cache-read field,
// and counting those rows diluted the self-observed hit rate to 0.1%.
// Bumping the version forces one full rebuild so the signal lands for every
// historical bucket.
const TRAE_CN_LOCAL_LEDGER_VERSION = 6;
const TRAE_CN_FULL_RESCAN_MS = 24 * 60 * 60 * 1000;

function traeCnStatOptional(file) {
  try {
    return fssync.statSync(file, { bigint: true });
  } catch (err) {
    if (err.code === "ENOENT" || err.code === "ENOTDIR") return null;
    throw err;
  }
}

// Store identity changes when the database file is replaced (reinstall,
// backup restore). A reused rowid in a different store is NOT the same call, so
// identity drift forces a full rebuild instead of trusting the watermark.
function traeCnStoreIdentity(stat) {
  return `${stat.dev}:${stat.ino}`;
}

function traeCnStoreSignature(stat, walStat) {
  const wal = walStat
    ? `${Number(walStat.size)}:${Number(walStat.mtimeNs)}:${Number(walStat.ctimeNs)}`
    : "absent";
  return `v4:${Number(stat.size)}:${Number(stat.mtimeNs)}:${Number(stat.ctimeNs)}:${wal}`;
}

async function parseTraeCnLocalIncremental({
  dbPath,
  cursors,
  queuePath,
  projectQueuePath,
  publicRepoResolver,
  onProgress,
  readRowsImpl = readTraeCnUsageRows,
  nowMs = Date.now(),
} = {}) {
  await ensureDir(path.dirname(queuePath));
  if (!cursors || typeof cursors !== "object") cursors = {};
  const stored = cursors.traeCnLocal && typeof cursors.traeCnLocal === "object"
    ? cursors.traeCnLocal
    : {};
  // Accept any earlier request-ledger version (2 = per-turn, 3 = per-request
  // total-only) — each older version migrates via the full rebuild below, and
  // throwing here would wedge every installed client mid-version on upgrade.
  if (stored.version !== undefined &&
      (stored.version < 2 || stored.version > TRAE_CN_LOCAL_LEDGER_VERSION ||
        !Number.isSafeInteger(stored.version))) {
    throw new Error("Unsupported TRAE CN local request ledger.");
  }
  const storedLastRow = Number.isSafeInteger(stored.lastRowId) && stored.lastRowId > 0
    ? stored.lastRowId
    : 0;
  const storedFullScanAt = Number.isFinite(stored.lastFullScanAt) ? stored.lastFullScanAt : 0;

  const hourlyState = normalizeHourlyState(cursors?.hourly);
  hourlyState.buckets = Object.fromEntries(Object.entries(hourlyState.buckets || {}).map(([key, bucket]) => [
    key, key.startsWith(`${TRAE_CN_SOURCE}|`) ? { ...bucket, totals: { ...bucket.totals } } : bucket,
  ]));
  hourlyState.groupQueued = { ...(hourlyState.groupQueued || {}) };
  const touchedBuckets = new Set();
  const projectEnabled = typeof projectQueuePath === "string" && projectQueuePath.length > 0;
  const projectState = projectEnabled ? normalizeProjectState(cursors?.projectHourly) : null;
  if (projectState) projectState.buckets = Object.fromEntries(Object.entries(projectState.buckets).map(([key,bucket])=>[
    key, bucket?.source === TRAE_CN_SOURCE ? {...bucket,totals:{...bucket.totals}} : bucket,
  ]));
  const projectTouchedBuckets = projectEnabled ? new Set() : null;
  const projectMetaCache = projectEnabled ? new Map() : null;
  const publicRepoCache = projectEnabled ? new Map() : null;

  let stat = null;
  try { stat = fssync.statSync(dbPath, { bigint: true }); } catch { stat = null; }
  if (!stat || !stat.isFile()) {
    return { recordsProcessed: 0, eventsAggregated: 0, bucketsQueued: 0, projectBucketsQueued: 0, recordsSkipped: 0 };
  }
  const walStat = traeCnStatOptional(`${dbPath}-wal`);
  const identity = traeCnStoreIdentity(stat);
  const signature = traeCnStoreSignature(stat, walStat);
  // Self-heal: a trae-cn bucket whose totals carry the coverage signal but
  // whose persisted queuedKey predates it was never re-enqueued (the rebuild
  // ran while its group marker suppressed enqueue) — the dashboard aggregates
  // the QUEUE rows, so that bucket keeps serving signal-less data forever
  // unless one more rebuild re-enqueues it. Buckets without the signal
  // (pre-v5, other groups) are intentionally left alone.
  const missingCoverageSignal = Object.entries(cursors.hourly && cursors.hourly.buckets || {})
    .some(([key, bucket]) => key.startsWith(`${TRAE_CN_SOURCE}|`)
      && (bucket?.totals?.total_tokens || 0) > 0
      && Number(bucket?.totals?.cache_observed_input_tokens) > 0
      && !(String(bucket?.queuedKey || "").includes("|o:")));
  if (!missingCoverageSignal && stored.version === TRAE_CN_LOCAL_LEDGER_VERSION && stored.signature === signature) {
    return { recordsProcessed: 0, eventsAggregated: 0, bucketsQueued: 0, projectBucketsQueued: 0, recordsSkipped: 0 };
  }

  const fullRescan = stored.version !== TRAE_CN_LOCAL_LEDGER_VERSION ||
    stored.identity !== identity ||
    !storedLastRow ||
    stored.projectOutputEnabled !== projectEnabled ||
    missingCoverageSignal ||
    (nowMs - storedFullScanAt) >= TRAE_CN_FULL_RESCAN_MS;

  const readResult = await readRowsImpl(dbPath, { lastRowId: fullRescan ? 0 : storedLastRow });
  if (!readResult || !Array.isArray(readResult.rows)) {
    throw new Error("TRAE CN local request snapshot must be an array.");
  }
  const maxRowId = Number(readResult.maxRowId);
  if (!Number.isSafeInteger(maxRowId) || maxRowId < 0) {
    throw new Error("TRAE CN local request watermark is malformed.");
  }

  // Aggregation is per half-hour + model (hourly) and per project + half-hour
  // (project queue). Full rescans replace the booked totals; incremental runs
  // add only the newly written calls.
  const hourlyAdds = new Map(); // bucketKey -> {model, bucketStart, totals}
  const projectAdds = new Map(); // projectBucketKey -> {projectKey, projectRef, bucketStart, totals}
  const localSessionIds = new Set();
  let recordsProcessed = 0;
  let eventsAggregated = 0;
  let recordsSkipped = 0;
  let usageRows = 0;
  const cb = typeof onProgress === "function" ? onProgress : null;
  const total = readResult.rows.length;

  for (const row of readResult.rows) {
    recordsProcessed += 1;
    if (cb) cb({ index: recordsProcessed, total, recordsProcessed, eventsAggregated });
    if (typeof row.session_id === "string" && row.session_id) localSessionIds.add(row.session_id);
    const totalTokens = row.usage?.total;
    if (!Number.isSafeInteger(totalTokens) || totalTokens <= 0) {
      recordsSkipped += 1;
      continue;
    }
    const timestamp = traeTimestamp(row.created_at) || traeTimestamp(row.updated_at);
    const bucketStart = timestamp && toUtcHalfHourStart(timestamp);
    if (!bucketStart) {
      recordsSkipped += 1;
      continue;
    }
    const model = normalizeTraeModel(row.model);
    // Rows carrying the client's exact_* split book the real provider-raw
    // parts: cache-INCLUSIVE prompt peeled into cached + fresh (the chat_turn
    // leg's credits formula semantics), reasoning-INCLUSIVE output, and the
    // reasoning subset split out for display. Rows without the exact fields
    // (most of history — the client started writing them recently) keep the
    // total-only estimate: input = total - item output, cache 0.
    const exactRaw = row.usage?.exact && typeof row.usage.exact === "object" ? row.usage.exact : null;
    // The reader layer (extractRequestUsageFields) has already validated the
    // identity and clamped the ranges; this re-check only guards the numeric
    // types against a malformed hand-fed row.
    const exact = exactRaw ? {
      prompt: Number.isSafeInteger(exactRaw.prompt) ? exactRaw.prompt : null,
      output: Number.isSafeInteger(exactRaw.output) ? exactRaw.output : null,
      cacheRead: Number.isSafeInteger(exactRaw.cacheRead) ? exactRaw.cacheRead : null,
      reasoning: Number.isSafeInteger(exactRaw.reasoning) ? exactRaw.reasoning : null,
    } : null;
    let outputTokens;
    let freshInput;
    let cachedInput = 0;
    let reasoningOutput = 0;
    if (exact && (exact.prompt !== null || exact.output !== null)) {
      const prompt = exact.prompt !== null ? exact.prompt : Math.max(0, totalTokens - (exact.output || 0));
      outputTokens = exact.output !== null ? exact.output : Math.max(0, totalTokens - prompt);
      cachedInput = Math.min(prompt, exact.cacheRead || 0);
      reasoningOutput = exact.reasoning || 0;
      freshInput = prompt - cachedInput;
    } else {
      outputTokens = Number.isSafeInteger(row.usage.output) && row.usage.output >= 0
        ? Math.min(row.usage.output, totalTokens)
        : 0;
      freshInput = totalTokens - outputTokens;
    }
    const totals = {
      ...initTotals(),
      input_tokens: freshInput,
      output_tokens: outputTokens,
      cached_input_tokens: cachedInput,
      reasoning_output_tokens: reasoningOutput,
      total_tokens: totalTokens,
      billable_total_tokens: totalTokens,
      conversation_count: 1,
      // Coverage signal for the dashboard's estimate gate: the input-side
      // volume of rows that actually reported a CACHE READ. Rows that carry
      // the prompt split but no cache-read field (the client's 2026-11
      // regime: prompt reported, cache read omitted) must NOT count — their
      // cached=0 is "not reported", and folding them into the denominator
      // diluted the self-observed hit rate to 0.1% (owner-reported).
      cache_observed_input_tokens:
        exact && exact.cacheRead !== null
          ? freshInput + cachedInput
          : 0,
    };
    usageRows += 1;
    eventsAggregated += 1;
    const key = bucketKey(TRAE_CN_SOURCE, model, bucketStart);
    if (!hourlyAdds.has(key)) {
      hourlyAdds.set(key, { model, bucketStart, totals: initTotals() });
    }
    addTotals(hourlyAdds.get(key).totals, totals);

    if (projectEnabled && typeof row.absolute_path === "string" && row.absolute_path) {
      let cached = projectMetaCache.get(row.absolute_path);
      if (!cached) {
        const projectContext = await resolveProjectContextForPath({
          startDir: wsl.mapWslCwdToUnc(row.absolute_path, dbPath),
          projectMetaCache,
          publicRepoCache,
          publicRepoResolver,
          projectState,
        });
        cached = {
          projectRef: projectContext?.projectRef || null,
          projectKey: projectContext?.projectKey || null,
        };
        projectMetaCache.set(row.absolute_path, cached);
      }
      if (cached.projectRef && cached.projectKey) {
        const pkey = projectBucketKey(cached.projectKey, TRAE_CN_SOURCE, bucketStart);
        if (!projectAdds.has(pkey)) {
          projectAdds.set(pkey, {
            projectKey: cached.projectKey,
            projectRef: cached.projectRef,
            bucketStart,
            totals: initTotals(),
          });
        }
        addTotals(projectAdds.get(pkey).totals, totals);
      }
    }
  }

  // A stable read that projects no request rows while trae-cn history is
  // already booked looks like schema drift or a mid-restore store: hold the
  // existing totals instead of wiping them, and retry on the next sync.
  if (fullRescan && usageRows === 0) {
    const booked = Object.keys(hourlyState.buckets).filter((key) =>
      key.startsWith(`${TRAE_CN_SOURCE}|`) && (hourlyState.buckets[key]?.totals?.total_tokens || 0) > 0);
    if (booked.length > 0) {
      return { recordsProcessed, eventsAggregated: 0, bucketsQueued: 0, projectBucketsQueued: 0, recordsSkipped };
    }
  }

  // Cloud-only sessions are canonical observations the local request log never
  // saw; preserve them in a full rebuild so an opted-in snapshot survives.
  if (fullRescan && cursors.traeCn) {
    let cloud;
    try {
      cloud = normalizeTraeCnState(cursors.traeCn);
    } catch (err) {
      throw new Error("TRAE CN cloud ledger is malformed; existing usage was preserved.");
    }
    for (const [sessionId, entry] of Object.entries(cloud.sessions || {})) {
      if (localSessionIds.has(sessionId)) continue;
      validateTraeCnStoredContribution(entry);
      const key = bucketKey(TRAE_CN_SOURCE, entry.model, entry.bucketStart);
      if (!hourlyAdds.has(key)) {
        hourlyAdds.set(key, { model: entry.model, bucketStart: entry.bucketStart, totals: initTotals() });
      }
      addTotals(hourlyAdds.get(key).totals, entry.totals);
    }
  }

  if (fullRescan) {
    // The rebuilt totals differ from what the old rows in the queue carry
    // (v5 adds the cache-coverage signal), but enqueue skips groups already
    // marked queued. Drop those markers for this source so every rebuilt
    // bucket re-enqueues and the dashboard — which aggregates the queue, not
    // these buckets — sees the new signal at all (owner-reported 2026-11-07:
    // 1,834 of 2,174 keys kept serving signal-less rows otherwise).
    for (const gk of Object.keys(hourlyState.groupQueued)) {
      if (gk.startsWith(`${TRAE_CN_SOURCE}${BUCKET_SEPARATOR}`)) delete hourlyState.groupQueued[gk];
    }
    for (const [key, bucket] of Object.entries(hourlyState.buckets)) {
      if (!key.startsWith(`${TRAE_CN_SOURCE}|`) || hourlyAdds.has(key)) continue;
      bucket.totals = initTotals();
      touchedBuckets.add(key);
    }
    for (const [key, add] of hourlyAdds) {
      const bucket = getHourlyBucket(hourlyState, TRAE_CN_SOURCE, add.model, add.bucketStart);
      bucket.totals = { ...add.totals };
      touchedBuckets.add(key);
    }
    if (projectState) {
      for (const [key, bucket] of Object.entries(projectState.buckets)) {
        if (bucket?.source !== TRAE_CN_SOURCE || projectAdds.has(key)) continue;
        bucket.totals = initTotals();
        projectTouchedBuckets.add(key);
      }
      for (const [key, add] of projectAdds) {
        const bucket = getProjectBucket(projectState, add.projectKey, TRAE_CN_SOURCE, add.bucketStart, add.projectRef);
        bucket.totals = { ...add.totals };
        projectTouchedBuckets.add(key);
      }
    }
  } else {
    for (const [key, add] of hourlyAdds) {
      const bucket = getHourlyBucket(hourlyState, TRAE_CN_SOURCE, add.model, add.bucketStart);
      addTotals(bucket.totals, add.totals);
      touchedBuckets.add(key);
    }
    if (projectState) {
      for (const [key, add] of projectAdds) {
        const bucket = getProjectBucket(projectState, add.projectKey, TRAE_CN_SOURCE, add.bucketStart, add.projectRef);
        addTotals(bucket.totals, add.totals);
        projectTouchedBuckets.add(key);
      }
    }
  }

  const bucketsQueued = await enqueueTouchedBuckets({ queuePath, hourlyState, touchedBuckets });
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
  cursors.traeCnLocal = {
    version: TRAE_CN_LOCAL_LEDGER_VERSION,
    lastRowId: maxRowId,
    identity,
    signature,
    lastFullScanAt: fullRescan ? nowMs : storedFullScanAt,
    updatedAt,
    projectOutputEnabled: projectEnabled,
  };

  return { recordsProcessed, eventsAggregated, bucketsQueued, projectBucketsQueued, recordsSkipped };
}

// DeepSeek Harness (dsh) adapter extracted to src/lib/rollout/adapters/dsh.js


// ── Command Code (`cmd`, commandcode.ai) — passive session-log reader (issue #630) ──
//
// Command Code keeps one JSONL transcript per conversation under
// `~/.commandcode/projects/<cwd-slug>/<session-id>.jsonl`. The first line is a
// session header carrying the launch `cwd`; every completed assistant turn
// appends a record whose TOP-LEVEL `model` and `usage` are Command Code's own
// accounting for that request:
//
//   {"type":"message","id":"…","parentId":"…","timestamp":"…","effort":"…",
//    "model":"deepseek/deepseek-v4.1-flash",
//    "usage":{"inputTokens":…,"outputTokens":…,"cacheReadTokens":…,
//             "cacheWriteTokens":…,"costUsd":…},"message":{…}}
//
// Two accounting conventions are load-bearing:
//
//  1. AI SDK-normalized `inputTokens` ALREADY INCLUDES cache reads and writes.
//     `uncached = inputTokens - cacheReadTokens - cacheWriteTokens`; keeping
//     either cache category in input double counts it in `total_tokens`.
//  2. `costUsd` is Command Code's display-rate estimate, not a billed amount.
//     Ignore it and emit the zero cost sentinel; local readers and cloud
//     endpoints estimate cost from the shared model price table.
//
// Transcripts are append-only in practice, but a resume/compaction REWRITES the
// file, so byte offsets are the wrong cursor shape here. This reader rebuilds a
// per-file snapshot and reconciles it against a durable observation ledger keyed
// by `recordId|timestamp`. Forks and clones copy those fields into transcripts
// with new session headers, so the header cannot be part of the key. Files whose
// (size, mtime) pair is unchanged can reuse their owned ledger records. A
// non-owning duplicate is re-read rather than storing a second full ledger.
// Command Code adapter extracted to src/lib/rollout/adapters/commandcode.js
const { parseGooseIncremental } = createGooseAdapter({
  normalizeHourlyState,
  enqueueTouchedBuckets,
});
const { parseReasonixIncremental } = createReasonixAdapter({
  normalizeHourlyState,
  enqueueTouchedBuckets,
});
const { parseMuseIncremental } = createMuseAdapter({
  normalizeHourlyState,
  enqueueTouchedBuckets,
});
const { parseCommandCodeIncremental } = createCommandCodeAdapter({
  normalizeHourlyState,
  normalizeProjectState,
  enqueueTouchedBuckets,
  enqueueTouchedProjectBuckets,
  resolveProjectContextForPath,
});
const { parseDroidIncremental } = createDroidAdapter({
  normalizeHourlyState,
  normalizeProjectState,
  enqueueTouchedBuckets,
  enqueueTouchedProjectBuckets,
  resolveProjectContextForPath,
  buildProjectFileContext,
  isProjectFileContextFresh,
});
const { parseGrokBuildIncremental } = createGrokBuildAdapter({
  normalizeHourlyState,
  normalizeProjectState,
  enqueueTouchedBuckets,
  enqueueTouchedProjectBuckets,
  resolveProjectContextForPath,
});
const { parseDshIncremental } = createDshAdapter({
  normalizeHourlyState,
  normalizeProjectState,
  enqueueTouchedBuckets,
  enqueueTouchedProjectBuckets,
  resolveProjectContextForPath,
});

module.exports = {
  parseTraeIncremental,
  listRolloutFiles,
  listRolloutFilesDeep,
  codexSessionIdFromPath,
  resolveProjectMetaForPath,
  isProjectFileContextFresh,
  isRolloutFileName,
  isCompressedRolloutFileName,
  isCompressedRolloutPath,
  readCodexRolloutSnapshot,
  filterColdCodexRolloutFiles,
  listClaudeProjectFiles,
  listGeminiSessionFiles,
  listOpencodeMessageFiles,
  readOpencodeDbMessages,
  readOpencodeDbMessagesIncremental,
  readMimoDbMessages,
  readZcodeDbMessages,
  coerceEpochMs,
  normalizeOpencodeModelFields,
  hasZcodeNativeUsageSchema,
  zcodeDbHasContent,
  hasZcodeCursorState,
  resolveZcodeInstallPaths,
  resolveQoderDbPath,
  resolveQoderDbPaths,
  resolveQoderCnDbPaths,
  readQoderDbMessages,
  resolveQoderProjectsDir,
  resolveQoderCnProjectsDir,
  listQoderNewSessionFiles,
  parseQoderNewIncremental,
  resolveKiroBasePath,
  resolveKiroDbPath,
  resolveKiroJsonlPath,
  resolveHermesPath,
  resolveHermesDbPath,
  parseWslListVerbose,
  probeWslDistros,
  discoverWslHermesHome,
  resolveCopilotOtelPaths,
  normalizeCopilotDbPath,
  uniqueCopilotDbPaths,
  coalesceCopilotDbStatesByIdentity,
  resolveCopilotSessionStorePaths,
  getCopilotSqliteFingerprint,
  describeCopilotSessionStoreDb,
  resolveCopilotAppDbPath,
  resolveCopilotAppDbPaths,
  readCopilotSessionStoreUsageRows,
  normalizeCopilotSessionStoreUsage,
  readCopilotAppSessionsFromSqlite,
  parseRolloutIncremental,
  parseClaudeIncremental,
  parseGeminiIncremental,
  parseOpencodeIncremental,
  parseOpencodeDbIncremental,
  deriveOpencodeMessageFingerprint,
  parseQoderDbIncremental,
  openclawCursorKey,
  splitOpenclawArchiveJsonValues,
  parseOpenclawIncremental,
  resolveOpenclawHome,
  resolveOpenclawHomes,
  resolveOpenclawSessionFiles,
  resolveClaudeScienceDbPath,
  resolveClaudeScienceDbPaths,
  buildClaudeScienceFramesQuery,
  readClaudeScienceFrames,
  parseClaudeScienceIncremental,
  parseCursorApiIncremental,
  parseCodexLocalWorkIncremental,
  parseKiroIncremental,
  parseHermesIncremental,
  gooseInstallOwnsCursor,
  zedInstallOwnsCursor,
  hermesInstallOwnsCursor,
  kiroInstallOwnsCursor,
  kiroCliInstallOwnsCursor,
  copilotOtelCursorHasLegacyCliUsage,
  pruneCopilotUsageClaims,
  parseCopilotIncremental,
  parseCopilotSessionStoreIncremental,
  parseCopilotAppDbIncremental,
  resolveKimiHome,
  resolveKimiWireFiles,
  resolveKimiDefaultModel,
  parseKimiIncremental,
  resolveKimiCodeHome,
  resolveKimiCodeWireFiles,
  resolveKimiCodeDefaultModel,
  parseKimiCodeIncremental,
  parseCodeartsIncremental,
  resolveCodeartsDbPath,
  resolveCodebuddyHome,
  codebuddyJsonlHasUsage,
  resolveCodebuddyProjectFiles,
  resolveCodebuddyDefaultModel,
  parseCodebuddyIncremental,
  resolveWorkbuddyHome,
  resolveWorkbuddyHomes,
  workbuddySourceForPath,
  workbuddyUsageFromRawUsage,
  resolveWorkbuddyProjectFiles,
  resolveWorkbuddyProjectFilesAll,
  resolveWorkbuddyDefaultModel,
  parseWorkbuddyIncremental,
  parseAgentJsonlIncremental,
  resolveVibeSessionFiles,
  parseVibeIncremental,
  resolveJcodeSessionFiles,
  parseJcodeIncremental,
  resolveCopilotSessionStateFiles,
  parseCopilotSessionStateIncremental,
  WORKBUDDY_VARIANTS,
  resolveWorkbuddyVariant,
  resolveKiroCliSessionFiles,
  resolveKiroCliDbPath,
  readKiroCliSessionTurns,
  readKiroCliV2SessionTurns,
  canonicalizeKiroCliModelId,
  parseKiroCliIncremental,
  resolveOmpHome,
  resolveOmpAgentDir,
  resolveOmpSessionFiles,
  resolveOmpSubagentFiles,
  resolveOmpDefaultModel,
  parseOmpIncremental,
  resolveOmoHome,
  resolveOmoAgentDir,
  resolveOmoSessionFiles,
  resolveOmoSubagentFiles,
  resolveOmoDefaultModel,
  parseOmoIncremental,
  resolveKilocodeRoots,
  resolveKilocodeTaskFiles,
  normalizeKilocodeProviderToModel,
  parseKilocodeIncremental,
  resolveRoocodeTaskFiles,
  readRoocodeTaskModel,
  normalizeRoocodeModel,
  parseRoocodeIncremental,
  resolveClineSessionsDir,
  resolveClineSessionsDirs,
  listClineSessionFiles,
  resolveClineSessionFiles,
  resolveClineSessionFilesWithStatus,
  readClineSessionModel,
  normalizeClineModel,
  parseClineIncremental,
  resolveZedDbPath,
  decodeZedThreadBlob,
  extractZedTotals,
  sumZedRequestUsage,
  readZedUsage,
  parseZedIncremental,
  resolveLmstudioHome,
  resolveLmstudioLogFiles,
  normalizeLocalStudioTokens,
  readLmstudioFileRecords,
  parseLmstudioIncremental,
  resolveOpenSquillaDbPaths,
  readOpenSquillaUsageRows,
  normalizeOpenSquillaUsageRow,
  parseOpenSquillaIncremental,
  resolveUnslothDbPath,
  readUnslothUsageRows,
  normalizeUnslothUsageRow,
  parseUnslothIncremental,
  resolveAnythingllmDbPath,
  parseAnythingllmTimestamp,
  readAnythingllmUsageRows,
  parseAnythingllmIncremental,
  resolveDevinDbPath,
  resolveAgent2ApiDbPath,
  parseAgent2ApiIncremental,
  readAgent2ApiGatewayRowsForClient,
  resolveMagpieUsageLogPath,
  parseMagpieIncremental,
  gatewayClientSource,
  gatewayCreditTotals,
  GATEWAY_ATTRIBUTION_REPAIR_KEY,
  repairGatewayClientAttribution,
  AGENT2API_CARD_REBUILD_KEY,
  rebuildAgent2ApiCardFromUnknown,
  readDevinUsageRows,
  parseDevinIncremental,
  resolveGooseDbPath,
  parseGooseModelName,
  parseGooseCreatedAt,
  parseGooseIncremental,
  resolveDroidSessionsDir,
  resolveDroidSessionsDirs,
  listDroidSettingsFiles,
  normalizeDroidModelName,
  normalizeDroidProvider,
  inferDroidProviderFromModel,
  defaultDroidModelForProvider,
  droidSessionIdFromPath,
  extractDroidModelFromSidecarJsonl,
  applyDroidTotalFallback,
  resolveDroidModel,
  dedupeDroidSettingsFilesBySession,
  parseDroidIncremental,
  resolvePiHome,
  resolvePiAgentDir,
  resolvePiSessionFiles,
  resolvePiDefaultModel,
  parsePiIncremental,
  piAgentDirCollidesWithOmp,
  omoAgentDirCollidesWithOmp,
  resolvePrimeAgentHome,
  resolvePrimeAgentDir,
  resolvePrimeAgentSessionFiles,
  resolvePrimeAgentDefaultModel,
  parsePrimeAgentIncremental,
  DEEPAI_CODE_SOURCE,
  resolveDeepaiCodeUserdataDir,
  resolveDeepaiCodeAgentDirs,
  resolveDeepaiCodeSessionsDir,
  resolveDeepaiCodeSessionFiles,
  parseDeepaiCodeIncremental,
  parseAmpIncremental,
  resolveMinimaxCodeHome,
  resolveMinimaxCodeSessionsDir,
  resolveMinimaxCodeSessionFiles,
  parseMinimaxCodeIncremental,
  resolveCraftConfigDir,
  resolveCraftWorkspaceRoots,
  resolveCraftSessionFiles,
  resolveCraftDefaultModel,
  parseCraftIncremental,
  resolveReasonixHome,
  resolveReasonixTelemetryFiles,
  normalizeReasonixModel,
  parseReasonixIncremental,
  resolveMuseHome,
  resolveMuseSessionFiles,
  parseMuseIncremental,
  // Exposed for regression tests covering cache-token accounting.
  normalizeGeminiTokens,
  normalizeOpencodeTokens,
  normalizeQoderTokens,
  normalizeQoderNewTokens,
  sameGeminiTotals,
  diffGeminiTotals,
  // Exposed so the queue-repair migration can mutate cursors state in the
  // same key format sync uses elsewhere.
  bucketKey,
  toUtcHalfHourStart,
  totalsKey,
  normalizeHourlyState,
  getHourlyBucket,
  addTotals,
  enqueueTouchedBuckets,
  normalizeModelInput,
  toNonNegativeInt,
  claudeMessageDedupKey,
  claudeMessageDedupKeys,
  claudeBareMessageId,
  claudeMessageAlreadySeen,
  rememberClaudeMessage,
  normalizeClaudeUsage,
  groupBucketKey,
  // Exposed for regression tests covering nested-group remote URLs.
  canonicalizeProjectRef,
  deriveProjectKeyFromRef,
  CLAUDE_MEM_OBSERVER_PROJECT_REF,

  // Grok Build (xAI) — SessionEnd hook + passive updates.jsonl/signals.json reader
  resolveGrokBuildHome,
  resolveGrokBuildSessions,
  parseGrokBuildIncremental,

  // Antigravity (Google Gemini) - Session logs parser
  ANTIGRAVITY_CURSOR_VERSION,
  ANTIGRAVITY_EXTRACTOR_REVISION,
  resolveAntigravityBrainDirs,
  listAntigravitySessionFiles,
  listAntigravityTranscripts,
  listAntigravityTranscriptsWithStatus,
  parseAntigravityIncremental,
  parseAntigravityFile,
  parseAntigravityFile,
  estimateAntigravityTokens,
  isCjkCodePoint,
  resolveAntigravityDbPath,
  readAntigravityWorkspace,
  antigravityWorkspaceFromBlobText,
  extractAntigravityGenInfo,
  readAntigravityConversationDb,

  // Trae SOLO (ByteDance AI IDE)
  resolveTraePath,
  resolveTraeStoragePath,
  readTraeEntitlementFromStorage,
  parseTraeCnApiIncremental,
  parseTraeCnLocalIncremental,
  resolveTraeCnLocalDbPath,
  // DeepSeek Harness (dsh) — passive session-log reader
  resolveDshHome,
  resolveDshHomes,
  resolveDshSessionFiles,
  isDshSessionLogName,
  parseDshVersion,
  readDshSessionText,
  decodeDshZstd,
  inspectDshZstdFrames,
  normalizeDshModelName,
  dshUsageToTotals,
  extractDshSessionUsage,
  parseDshIncremental,
  // Command Code (`cmd`) — passive session-log reader
  resolveCommandCodeHome,
  resolveCommandCodeHomes,
  resolveCommandCodeSessionFiles,
  isCommandCodeSessionLogName,
  normalizeCommandCodeModelName,
  commandCodeUsageToTotals,
  extractCommandCodeSessionUsage,
  parseCommandCodeIncremental,
};
