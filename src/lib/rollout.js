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
  normalizeMessageKeyPart,
  parseIsoTimestampMs,
  statAndReadFileIfChangedSync,
  jcodeTimestampMs,
  normalizeQoderState,
  isAllZeroUsage,
  sameGeminiTotals,
  diffGeminiTotals,
} = require("./rollout/core/shared");
const {
  enqueueTouchedBuckets,
  enqueueTouchedProjectBuckets,
  normalizeHourlyState,
  normalizeProjectState,
} = require("./rollout/core/writeback");
const {
  resolveProjectContextForPath,
  resolveProjectContextForFile,
  resolveProjectContextForDb,
  resolveProjectMetaForPath,
  canonicalizeProjectRef,
  addProjectFileContext,
  buildProjectFileContext,
  isProjectFileContextFresh,
  deriveProjectKeyFromRef,
  CLAUDE_MEM_OBSERVER_PROJECT_REF,
} = require("./rollout/core/project");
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
  createGrokBuildAdapter,
} = require("./rollout/adapters/grok-build");
const {
  mergeGrokUsagePrecision,
  clearSourceHourlyBuckets,
  retractStaleSourceQueueRows,
  stageProviderBuckets,
} = require("./rollout/core/queue");
const {
  decodeDshZstd,
  inspectDshZstdFrames,
  decodeZedThreadBlob,
} = require("./rollout/core/zstd");
const {
  resolveDshHome,
  resolveDshHomes,
  resolveDshSessionFiles,
  isDshSessionLogName,
  parseDshVersion,
  readDshSessionText,
  normalizeDshModelName,
  dshUsageToTotals,
  extractDshSessionUsage,
  createDshAdapter,
} = require("./rollout/adapters/dsh");
const {
  OMP_LIKE_MAX_RECORD_BYTES,
  OMP_USAGE_KEY_BYTES,
  scanOmpLikeTranscript,
  trackJsonlTerminatedTail,
} = require("./rollout/core/jsonl-scan");
const {
  PI_STYLE_HEADER_SCAN_MAX_BYTES,
  decidePiCodingAgentDirOwner,
  collectPiStyleSessionFiles,
  collectPiStyleSubagentFiles,
  readPiStyleSessionCwd,
} = require("./rollout/core/pi-style");
const {
  resolveOmpHome,
  resolveOmpAgentDir,
  resolveOmpSessionFiles,
  resolveOmpSubagentFiles,
  resolveOmpDefaultModel,
  resolveOmpFileCwd,
  resolveOmoHome,
  resolveOmoAgentDir,
  resolveOmoSessionFiles,
  resolveOmoSubagentFiles,
  resolveOmoDefaultModel,
  resolveOmoFileCwd,
  createOmpAdapter,
} = require("./rollout/adapters/omp");
const {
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
} = require("./rollout/adapters/pi-family");
const {
  resolveCraftConfigDir,
  resolveCraftWorkspaceRoots,
  resolveCraftSessionFiles,
  resolveCraftDefaultModel,
  createCraftAdapter,
} = require("./rollout/adapters/craft");
const {
  sqliteStringLiteral,
  formatCopilotStatScalar,
  sqliteSidecarFingerprint,
  sameSqliteFingerprint,
  devinSqliteFingerprint,
  sqliteDbContainsIds,
  sampleRecentKeys,
} = require("./rollout/core/sqlite");
const {
  resolveKilocodeRoots,
  resolveKilocodeTaskFiles,
  normalizeKilocodeProviderToModel,
  createKilocodeAdapter,
} = require("./rollout/adapters/kilocode");
const {
  resolveRoocodeTaskFiles,
  readRoocodeTaskModel,
  normalizeRoocodeModel,
  createRoocodeAdapter,
} = require("./rollout/adapters/roocode");
const {
  resolveClineSessionsDir,
  resolveClineSessionsDirs,
  listClineSessionFiles,
  resolveClineSessionFiles,
  resolveClineSessionFilesWithStatus,
  readClineSessionModel,
  normalizeClineModel,
  createClineAdapter,
} = require("./rollout/adapters/cline");
const {
  resolveZedDbPath,
  extractZedTotals,
  sumZedRequestUsage,
  readZedUsage,
  createZedAdapter,
} = require("./rollout/adapters/zed");
const {
  resolveLmstudioHome,
  resolveLmstudioLogFiles,
  normalizeLocalStudioTokens,
  readLmstudioFileRecords,
  createLmstudioAdapter,
} = require("./rollout/adapters/lmstudio");
const {
  resolveOpenSquillaDbPaths,
  readOpenSquillaUsageRows,
  normalizeOpenSquillaUsageRow,
  createOpenSquillaAdapter,
} = require("./rollout/adapters/opensquilla");
const {
  resolveUnslothDbPath,
  readUnslothUsageRows,
  normalizeUnslothUsageRow,
  createUnslothAdapter,
} = require("./rollout/adapters/unsloth");
const {
  resolveAnythingllmDbPath,
  parseAnythingllmTimestamp,
  readAnythingllmUsageRows,
  createAnythingllmAdapter,
} = require("./rollout/adapters/anythingllm");
const {
  resolveDevinDbPath,
  readDevinUsageRows,
  createDevinAdapter,
} = require("./rollout/adapters/devin");
const {
  resolveAgent2ApiDbPath,
  readAgent2ApiGatewayRowsForClient,
  resolveMagpieUsageLogPath,
  gatewayClientSource,
  gatewayCreditTotals,
  GATEWAY_ATTRIBUTION_REPAIR_KEY,
  AGENT2API_CARD_REBUILD_KEY,
  createGatewayLocalAdapter,
} = require("./rollout/adapters/gateway-local");
// E3-A.2 Batch 5: AgentJsonl/Amp/Vibe/Jcode passive readers.
const {
  AGENT_JSONL_VARIANTS,
  AMP_MAX_SEEN_IDS,
  createAgentJsonlAdapter,
} = require("./rollout/adapters/agent-jsonl");
const {
  VIBE_SOURCE,
  VIBE_DEFAULT_MODEL,
  VIBE_MAX_SESSION_DEPTH,
  JCODE_SOURCE,
  JCODE_MAX_SEEN_IDS,
  resolveVibeSessionFiles,
  resolveJcodeHome,
  resolveJcodeSessionFiles,
  jcodeSessionKey,
  jcodeDeltaFromUsage,
  createVibeJcodeAdapter,
} = require("./rollout/adapters/vibe-jcode");
// E3-A.2 Batch 6: ClaudeScience / CursorApi / TRAE + TRAE-CN adapters.
const {
  buildClaudeScienceFramesQuery,
  resolveClaudeScienceDbPath,
  resolveClaudeScienceDbPaths,
  readClaudeScienceFrames,
  createClaudeScienceAdapter,
} = require("./rollout/adapters/claude-science");
const { createCursorApiAdapter } = require("./rollout/adapters/cursor-api");
const {
  resolveTraePath,
  resolveTraeStoragePath,
  readTraeEntitlementFromStorage,
  createTraeAdapter,
} = require("./rollout/adapters/trae");
// E3-A.2 Batch 7: CodexLocalWork / Kimi(+KimiCode) / CodeArts adapters.
const { createCodexLocalWorkAdapter } = require("./rollout/adapters/codex-local-work");
const {
  resolveKimiHome, resolveKimiWireFiles, resolveKimiDefaultModel,
  resolveKimiCodeHome, resolveKimiCodeWireFiles, resolveKimiCodeDefaultModel,
  createKimiAdapter,
} = require("./rollout/adapters/kimi");
const { resolveCodeartsDbPath, createCodeartsAdapter } = require("./rollout/adapters/codearts");
// E3-A.2 Batch 8: Qoder (SQLite) + Qoder new (JSONL) adapters.
const {
  resolveQoderDbPath,
  resolveQoderDbPaths,
  resolveQoderCnDbPaths,
  readQoderDbMessages,
  normalizeQoderTokens,
  resolveQoderProjectsDir,
  resolveQoderCnProjectsDir,
  listQoderNewSessionFiles,
  normalizeQoderNewTokens,
  createQoderAdapter,
} = require("./rollout/adapters/qoder");
// E3-A.2 Batch 9: Kiro (+ Kiro CLI) + Hermes adapters.
const {
  resolveKiroBasePath,
  resolveKiroDbPath,
  resolveKiroJsonlPath,
  resolveKiroCliDbPath,
  resolveKiroCliSessionFiles,
  readKiroCliSessionTurns,
  readKiroCliV2SessionTurns,
  canonicalizeKiroCliModelId,
  kiroInstallOwnsCursor,
  kiroCliInstallOwnsCursor,
  createKiroAdapter,
} = require("./rollout/adapters/kiro");
const {
  resolveHermesPath,
  discoverWslHermesHome,
  resolveHermesDbPath,
  hermesInstallOwnsCursor,
  createHermesAdapter,
} = require("./rollout/adapters/hermes");
// E3-A.2 Batch 10: CodeBuddy + WorkBuddy adapters.
const {
  WORKBUDDY_VARIANTS,
  resolveCodebuddyHome,
  resolveCodebuddyDefaultModel,
  codebuddyJsonlHasUsage,
  resolveCodebuddyProjectFiles,
  workbuddyUsageFromRawUsage,
  resolveWorkbuddyHomes,
  workbuddySourceForPath,
  resolveWorkbuddyVariant,
  resolveWorkbuddyHome,
  resolveWorkbuddyDefaultModel,
  resolveWorkbuddyProjectFiles,
  resolveWorkbuddyProjectFilesAll,
  createBuddyAdapter,
} = require("./rollout/adapters/codebuddy-workbuddy");
// E3-A.2 Batch 11: Copilot family adapters.
const {
  resolveCopilotSessionStateFiles,
  resolveCopilotOtelPaths,
  pruneCopilotUsageClaims,
  copilotOtelCursorHasLegacyCliUsage,
  resolveCopilotSessionStorePaths,
  describeCopilotSessionStoreDb,
  readCopilotSessionStoreUsageRows,
  normalizeCopilotSessionStoreUsage,
  normalizeCopilotDbPath,
  coalesceCopilotDbStatesByIdentity,
  uniqueCopilotDbPaths,
  resolveCopilotAppDbPaths,
  resolveCopilotAppDbPath,
  readCopilotAppSessionsFromSqlite,
  getCopilotSqliteFingerprint,
  createCopilotAdapter,
} = require("./rollout/adapters/copilot");
// E3-A.2 Batch 12: Antigravity adapter.
const {
  ANTIGRAVITY_CURSOR_VERSION,
  ANTIGRAVITY_EXTRACTOR_REVISION,
  resolveAntigravityBrainDirs,
  listAntigravitySessionFiles,
  listAntigravityTranscriptsWithStatus,
  listAntigravityTranscripts,
  antigravityWorkspaceFromBlobText,
  readAntigravityWorkspace,
  extractAntigravityGenInfo,
  resolveAntigravityDbPath,
  readAntigravityConversationDb,
  parseAntigravityFile,
  estimateAntigravityTokens,
  isCjkCodePoint,
  createAntigravityAdapter,
} = require("./rollout/adapters/antigravity");
// E3-A.2 Batch 13: OpenClaw transcript reader adapter.
const {
  resolveOpenclawHome,
  resolveOpenclawHomes,
  resolveOpenclawSessionFiles,
  splitOpenclawArchiveJsonValues,
  openclawCursorKey,
  createOpenclawAdapter,
} = require("./rollout/adapters/openclaw");
// E3-A.2 Batch 14c: Codex rollout core adapter.
const {
  listRolloutFiles,
  isRolloutFileName,
  isCompressedRolloutFileName,
  isCompressedRolloutPath,
  readCodexRolloutSnapshot,
  listRolloutFilesDeep,
  filterColdCodexRolloutFiles,
  codexSessionIdFromPath,
  createCodexAdapter,
} = require("./rollout/adapters/codex");
// E3-A.2 Batch 14d: Opencode adapter (message-file + SQLite lanes).
const {
  deriveOpencodeMessageFingerprint,
  normalizeOpencodeModelFields,
  normalizeOpencodeTokens,
  readOpencodeDbMessagesIncremental,
  readOpencodeDbMessages,
  readMimoDbMessages,
  hasZcodeNativeUsageSchema,
  zcodeDbHasContent,
  hasZcodeCursorState,
  resolveZcodeInstallPaths,
  readZcodeDbMessages,
  createOpencodeAdapter,
} = require("./rollout/adapters/opencode");
// E3-A.2 Batch 14a: Claude + Gemini adapters.
const {
  claudeBareMessageId,
  claudeMessageDedupKeys,
  claudeMessageDedupKey,
  claudeMessageAlreadySeen,
  rememberClaudeMessage,
  normalizeClaudeUsage,
  createClaudeAdapter,
} = require("./rollout/adapters/claude");
const { normalizeGeminiTokens, createGeminiAdapter } = require("./rollout/adapters/gemini");
// A rollout keeps its creation date in its name, but Codex appends to a session
// for as long as it stays open, so a file dated Monday can still be growing on
// Thursday. Cold files younger than this are stat'ed every sync and re-read when
// they grew past the cursor (#592); older ones stay stat-free and rely on the
// daily cold-scan audit, which bounds the per-sync cost on machines with tens of
// thousands of rollouts.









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














































function isNonEmptyObject(v) {
  return Boolean(v && typeof v === "object" && !Array.isArray(v) && Object.keys(v).length > 0);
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

function pickWin32ProviderPath({ env = process.env, nativeValue, wslProviderDir, wslValue, deps = {} }) {
  const paths = resolveInstallPaths({ nativeValue, wslDir: wslProviderDir, wslValue }, env, deps);
  return paths.native || paths.wsl;
}

function resolveAllWin32ProviderPaths({ env = process.env, nativeValue, wslProviderDir, wslValue, deps = {} }) {
  return resolveInstallPaths({ nativeValue, wslDir: wslProviderDir, wslValue }, env, deps);
}



// sqliteStringLiteral moved to src/lib/rollout/core/sqlite.js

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


// Sample the most recently inserted keys — most likely to still exist in the
// DB (providers may delete old sessions, which would blind the probe).

function gooseInstallOwnsCursor(dbPath, flatState, sqliteOptions) {
  return sqliteDbContainsIds(dbPath, "sessions", sampleRecentKeys(flatState?.sessionTotals), sqliteOptions);
}

function zedInstallOwnsCursor(dbPath, flatState, sqliteOptions) {
  return sqliteDbContainsIds(dbPath, "threads", sampleRecentKeys(flatState?.threadTotals), sqliteOptions);
}



// Kiro CLI request_ids live inside the conversations_v2 JSON payload, not in
// an id column — probe via json_each instead of sqliteDbContainsIds.




// ─────────────────────────────────────────────────────────────────────────────
// Kimi — passive JSONL reader (~/.kimi/sessions/**/wire.jsonl)
// No hook installation needed; Kimi writes wire.jsonl automatically.



// Bug-4: canonical UUID shape — 8-4-4-4-12 hex groups. The looser
// /^[0-9a-f-]{36}\.json$/ form accepted `36 hyphens`.json or 36 hex with
// no hyphens. kiro-cli writes proper UUIDs; lock to the canonical shape.
// The directory prefix and direct messages.jsonl child are the stable
// contract. Do not assume the suffix will always remain a UUID: Kiro has
// already changed this layout once, and an opaque non-empty session id is
// sufficient to keep discovery both bounded and forward-compatible.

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

// Extract flat per-turn records from a live session .json + its .jsonl
// sibling. Returns [{ request_id, model_id, request_start_timestamp_ms,
// input_tokens, output_tokens }]. We use the same request_id dedup slot as
// the SQLite path so mutations (turn rewritten on next flush) go through
// the subtract-old/add-new path in parseKiroCliIncremental.



// Kiro CLI 2.13+ writes event-sourced sessions under
// ~/.kiro/sessions/<workspaceHash>/sess_<uuid>/messages.jsonl. The records do
// not carry token counts, but user/assistant text, tool_result payloads, turn
// boundaries, timestamps, and assistant reasoningModelId are sufficient for
// the same 4 chars/token approximation used by the legacy CLI reader.
// tool_result content counts as INPUT: tool output (file reads, command
// output, search results) is fed back to the model as context on the next
// request — skipping it undercounted tool-heavy sessions by ~67% (#366).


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

// Read Kiro CLI requests using SQL-side json_extract so we don't pull the
// full (93 MB-ish) conversations_v2 blob back through sqlite3 -json.
//
// D-1: also surfaces `user_turn_metadata.continuation_id` so the cross-
// source retraction pass (parseKiroCliIncremental) can match whichever
// UUID kiro-cli used as the session link. The SQL column
// `conversation_id` and the inner JSON `continuation_id` are different
// UUIDs on observed data; covering both means retraction fires whichever
// side matches the live session's `session_id`.


// TASK-004 + TASK-010 + Bug-1: shared end-of-run clamp + cap for
// parseKiroCliIncremental. Centralized so the main path AND the
// retraction-only early-return path both apply the same guarantees.
// Mutates hourlyState bucket totals in place (clamp) and returns a new
// capped requestState object (cap).


// Back-compat path: per-session .json files (the old fixture shape). Emits
// exact tokens if the fixture happens to carry them (which the test fixture
// does). Used only by the test/rollout-parser.test.js fixture tests.

// ─────────────────────────────────────────────────────────────────────────────



// Modern CodeBuddy writes token usage into providerData.rawUsage on JSONL
// records. Older IDE installs may have no usable JSONL usage and rely on the
// extension log fallback below. Keep the sniff bounded: it is used by the
// guarded historical migration to decide whether a JSONL rebuild is safe.

// Legacy IDE extension logs and modern JSONL records do not share an id. Keep
// a bounded, source-neutral fingerprint ledger so a log line can be matched to
// the JSONL round-trip it mirrors without collapsing legitimate same-second
// requests. The ledger is persisted in the CodeBuddy cursor because the two
// sources can arrive on different syncs.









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

// WorkBuddy ships two regional builds that keep their data in sibling homes:
//   ~/.workbuddy     — Tencent CN build (models: hy*/glm*/deepseek-*/auto)
//   ~/.workbuddy-ai  — international build (models: gpt-5.6-*, gpt-6-*)
// Both write byte-identical JSONL, so every reader below is shared and only
// the home directory (and the bucket source key) differs. `variant` is also
// the source key written into hourly buckets, so the two builds stay
// separable in the dashboard and never share dedup state.

// WorkBuddy (workbuddy.cn) and WorkBuddy AI (workbuddy.ai) are two installed
// products with two data dirs, and neither writes into the other's session
// logs - verified on this machine: zero overlap in jsonl names, trace names and
// parsed session ids. Scanning only the domestic dir silently drops every
// international session. An explicit WORKBUDDY_HOME still means "this one".





// Recursively collect every *.jsonl under ~/.workbuddy/projects so that
// per-session conversation logs AND their nested subagents/agent-*.jsonl files
// are both discovered. WorkBuddy also writes completed trace summaries under
// ~/.workbuddy/traces/<pid>/trace_*.json. Those summaries are useful only when
// the detailed JSONL for a session is absent, so they are returned as typed
// entries and parsed after JSONL (JSONL remains authoritative when both exist).

// JSONL first is intentional: trace summaries are a lossy fallback and must not
// win over a detailed rawUsage record on the same session.

// Recursively collect every *.jsonl under one build's projects dir so that
// per-session conversation logs AND their nested subagents/agent-*.jsonl files
// are both discovered. Completed trace summaries under <home>/traces come back
// as typed entries and sort after the JSONL. The variant argument selects the
// build, so a caller that wants both editions asks for both (see ...All).

// The session layer and the credit ledger scan both builds in one pass and have
// no variant argument, so they ask for every home that exists on this machine.
// WorkBuddy's current session_usage table stores context-window state in
// `used`/`size` and model credit dollars in `credit_json`; neither is a token
// accounting breakdown. Only consume a SQLite row when a future schema (or a
// newer installation) exposes explicit cumulative token columns. This keeps
// the fallback forward-compatible without treating a context snapshot as
// billable usage.

// WorkBuddy writes OpenAI/DeepSeek-shaped rawUsage on every LLM round-trip.
// The totals pass and the project pass below need the same breakdown, so the
// arithmetic lives here once. Callers treat total_tokens === 0 as "no billable
// usage": every component is non-negative, so that is equivalent to testing
// each field for zero.

// WorkBuddy stamps `cwd` on its records rather than in a session header, and a
// session can open with a record that lacks it while later appends omit it
// altogether. Resolve it from a bounded prefix of the file so every record in
// the incremental window is attributed, not just the ones that happen to carry
// their own cwd. A file with no recoverable cwd stays outside project
// attribution — there is nothing to attribute it to.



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




// omp / omo resolvers & pi-style helpers extracted to src/lib/rollout/adapters/omp.js and core/pi-style.js

// kilocode, roocode, cline, zed, lmstudio, opensquilla, unsloth, anythingllm, devin, agent2api/magpie adapters extracted to src/lib/rollout/adapters/

// Goose adapter extracted to src/lib/rollout/adapters/goose.js
// Droid adapter extracted to src/lib/rollout/adapters/droid.js

// Kilocode parser extracted to src/lib/rollout/adapters/kilocode.js

// omp / omo / pi-family / craft adapters extracted to src/lib/rollout/adapters/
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

// ─────────────────────────────────────────────────────────────────────────────
// GitHub Copilot CLI — OpenTelemetry JSONL exporter
// User must opt in by setting:
//   COPILOT_OTEL_ENABLED=true
//   COPILOT_OTEL_EXPORTER_TYPE=file
//   COPILOT_OTEL_FILE_EXPORTER_PATH=$HOME/.copilot/otel/copilot-otel-...jsonl
// We scan both known default directories plus the env-overridden path.
// ─────────────────────────────────────────────────────────────────────────────












// v2 preferred spanContext for every OTEL envelope. Chat-extension LogRecords
// can share that nested context across several model requests, so keep the old
// key only for the one envelope that owns top-level traceId/spanId: CLI spans.








// v2 may already have advanced the file cursor while collapsing several Chat
// extension LogRecords that shared one nested spanContext. Recompute only that
// envelope's historical contribution and apply the delta to the existing
// Copilot buckets. CLI spans are deliberately left alone: their v2 key was the
// correct top-level traceId:spanId key, and session-store adoption can coexist
// with the OTEL parser.

// Migration helper: stream the bytes v1 already saw (0 -> prevSize), classify
// whether the file contains old CLI spans v1 processed, and whether it also
// contains v2-only chat records v1 skipped. Mixed files must be replayed, but
// their old CLI lines are skipped by hash so history does not double-count.



// ─────────────────────────────────────────────────────────────────────────────
// GitHub Copilot local runtime — session-store.db assistant_usage_events
//
// Copilot CLI 1.0.70+ persists one row per LLM request here. The Copilot App
// uses the same runtime, so this is the only local source that remains complete
// when one session moves App -> CLI -> App (or the reverse). data.db only keeps
// the App-owned portion of those sessions.
// ─────────────────────────────────────────────────────────────────────────────




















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




// formatCopilotStatScalar moved to src/lib/rollout/core/sqlite.js










// sqliteSidecarFingerprint moved to src/lib/rollout/core/sqlite.js






// Grok Build adapter extracted to src/lib/rollout/adapters/grok-build.js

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


const [T_SESSION, T_MODEL, T_BUCKET, T_MODIFIED, T_STORE, T_INPUT, T_CACHED, T_WRITTEN,
  T_OUTPUT, T_REASONING, T_CONVERSATIONS, T_ESTIMATED, T_UNPRICED] = Array.from({ length: 13 }, (_, i) => i);





// Ordered candidate app-dir names. The CN IDE build installs as "Trae CN" on
// Windows; the international build installs as "TRAE SOLO"; the CN SOLO build
// uses its own "TRAE SOLO CN" directory (upstream TT v1.5.24 #1134). All expose
// the same iCubeServerData entitlement key, so any is a valid Trae IDE install.

// Best-effort: the first candidate that exists on disk (used for display/init
// detection). When no install is present, returns the primary candidate so
// callers still get a deterministic path to report.


/**
 * Extract the Trae SOLO entitlement snapshot from parsed storage.json
 * serverData (the value under iCubeServerData://icube.cloudide).
 * Returns a normalized entitlement object, or null when the serverData
 * carries no valid entitlementInfo. Shared by the status read path
 * (readTraeEntitlementFromStorage).
 */

/**
 * Read the current Trae SOLO entitlement snapshot straight from the Trae
 * Local State storage.json, without touching the token-count-only queue
 * (CLAUDE.md privacy contract). Returns a normalized entitlement object
 * with a captured_at timestamp, or null when storage.json is missing,
 * unparseable, or carries no valid entitlement snapshot.
 */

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



// Canonical UTC half-hour bucketStart produced by toUtcHalfHourStart:
// "YYYY-MM-DDTHH:00:00.000Z" or "YYYY-MM-DDTHH:30:00.000Z".

// Validate a stored prior contribution before it is ever subtracted, so a
// tampered or corrupt cursor fails closed instead of silently rewinding buckets.
// Enforces this provider's fixed canonical invariant (all totals safe
// nonnegative integers, reasoning=0, conversation_count=1,
// total=input+cached+cacheCreation+output, billable=total) plus a canonical
// half-hour UTC bucketStart.

// Token fields may live in `row.extra_info` (object or JSON string) or at the
// top level of the row. Missing values are NOT coerced to zero.


// Money fields (credits_float / cost_money_float) are fractional bill figures,
// not integer token counters: absent means "this bill shape predates the
// field" (legal — treated as 0), while a present non-finite or negative value
// is a malformed bill and fails closed like the token fields do. Rounded to
// 1e-6 on capture so repeated adds/subtracts never accumulate float drift.

// Normalize one raw session row into the canonical contribution, or throw
// before any cursor/bucket mutation happens. Returns
// { sessionId, model, bucketStart, totals }.

// Fail closed instead of letting subtractTotals clamp a stored prior
// contribution that exceeds its source bucket (a corruption signal).
// INTEGER columns only: total_cost_usd — and now the TRAE CN bill money
// (credits/cost_cny) — are float accumulators whose binary rounding can trail
// a recomputed sum by ulps, so they rely on subtractTotals' clamp instead of a
// strict covers assertion.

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
const TRAE_CN_FULL_RESCAN_MS = 24 * 60 * 60 * 1000;


// Store identity changes when the database file is replaced (reinstall,
// backup restore). A reused rowid in a different store is NOT the same call, so
// identity drift forces a full rebuild instead of trusting the watermark.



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
const { parseOmpIncremental, parseOmoIncremental } = createOmpAdapter({
  normalizeHourlyState,
  normalizeProjectState,
  enqueueTouchedBuckets,
  enqueueTouchedProjectBuckets,
  resolveProjectContextForPath,
});
const {
  parsePiIncremental,
  parsePrimeAgentIncremental,
  parseDeepaiCodeIncremental,
  parseMinimaxCodeIncremental,
} = createPiFamilyAdapter({
  normalizeHourlyState,
  normalizeProjectState,
  enqueueTouchedBuckets,
  enqueueTouchedProjectBuckets,
  resolveProjectContextForPath,
});
const { parseCraftIncremental } = createCraftAdapter({
  normalizeHourlyState,
  enqueueTouchedBuckets,
});
const { parseKilocodeIncremental } = createKilocodeAdapter({
  normalizeHourlyState,
  enqueueTouchedBuckets,
});
const { parseRoocodeIncremental } = createRoocodeAdapter({
  normalizeHourlyState,
  enqueueTouchedBuckets,
});
const { parseClineIncremental } = createClineAdapter({
  normalizeHourlyState,
  enqueueTouchedBuckets,
});
const { parseZedIncremental } = createZedAdapter({
  normalizeHourlyState,
  enqueueTouchedBuckets,
});
const { parseLmstudioIncremental } = createLmstudioAdapter({
  normalizeHourlyState,
  enqueueTouchedBuckets,
});
const { parseOpenSquillaIncremental } = createOpenSquillaAdapter({
  normalizeHourlyState,
  enqueueTouchedBuckets,
});
const { parseUnslothIncremental } = createUnslothAdapter({
  normalizeHourlyState,
  enqueueTouchedBuckets,
});
const { parseAnythingllmIncremental } = createAnythingllmAdapter({
  normalizeHourlyState,
  enqueueTouchedBuckets,
});
const { parseDevinIncremental } = createDevinAdapter({
  normalizeHourlyState,
  normalizeProjectState,
  enqueueTouchedBuckets,
  enqueueTouchedProjectBuckets,
  resolveProjectContextForPath,
});
const {
  parseAgent2ApiIncremental,
  parseMagpieIncremental,
  repairGatewayClientAttribution,
  rebuildAgent2ApiCardFromUnknown,
} = createGatewayLocalAdapter({
  normalizeHourlyState,
  enqueueTouchedBuckets,
});

// E3-A.2 Batch 5 adapter bindings (facade exports stay reference-identical).
const { parseAgentJsonlIncremental, parseAmpIncremental } = createAgentJsonlAdapter({
  normalizeHourlyState,
  enqueueTouchedBuckets,
});
const { parseVibeIncremental, parseJcodeIncremental } = createVibeJcodeAdapter({
  normalizeHourlyState,
  enqueueTouchedBuckets,
});
// E3-A.2 Batch 6 adapter bindings (facade exports stay reference-identical).
const { parseClaudeScienceIncremental } = createClaudeScienceAdapter({
  normalizeHourlyState,
  enqueueTouchedBuckets,
});
const { parseCursorApiIncremental } = createCursorApiAdapter({
  normalizeHourlyState,
  enqueueTouchedBuckets,
  isAllZeroUsage,
});
const {
  parseTraeIncremental,
  parseTraeCnApiIncremental,
  parseTraeCnLocalIncremental,
} = createTraeAdapter({
  normalizeHourlyState,
  enqueueTouchedBuckets,
  enqueueTouchedProjectBuckets,
  normalizeProjectState,
  resolveProjectContextForPath,
});
// E3-A.2 Batch 7 adapter bindings (facade exports stay reference-identical).
const { parseCodexLocalWorkIncremental } = createCodexLocalWorkAdapter({
  normalizeHourlyState,
  enqueueTouchedBuckets,
});
const { parseKimiIncremental, parseKimiCodeIncremental } = createKimiAdapter({
  normalizeHourlyState,
  enqueueTouchedBuckets,
  enqueueTouchedProjectBuckets,
  normalizeProjectState,
  resolveProjectContextForPath,
});
const { parseCodeartsIncremental } = createCodeartsAdapter({
  normalizeHourlyState,
  enqueueTouchedBuckets,
  enqueueTouchedProjectBuckets,
  normalizeProjectState,
  resolveProjectContextForPath,
});
// E3-A.2 Batch 8 adapter bindings (facade exports stay reference-identical).
const { parseQoderDbIncremental, parseQoderNewIncremental } = createQoderAdapter({
  normalizeHourlyState,
  normalizeProjectState,
  enqueueTouchedBuckets,
  enqueueTouchedProjectBuckets,
  resolveProjectContextForPath,
});
// E3-A.2 Batch 9 adapter bindings (facade exports stay reference-identical).
const { parseKiroIncremental, parseKiroCliIncremental } = createKiroAdapter({
  normalizeHourlyState,
  enqueueTouchedBuckets,
});
const { parseHermesIncremental } = createHermesAdapter({
  normalizeHourlyState,
  enqueueTouchedBuckets,
});
// E3-A.2 Batch 10 adapter bindings (facade exports stay reference-identical).
const { parseCodebuddyIncremental, parseWorkbuddyIncremental } = createBuddyAdapter({
  normalizeHourlyState,
  normalizeProjectState,
  enqueueTouchedBuckets,
  enqueueTouchedProjectBuckets,
  resolveProjectContextForPath,
});
// E3-A.2 Batch 11 adapter bindings (facade exports stay reference-identical).
const {
  parseCopilotSessionStateIncremental,
  parseCopilotIncremental,
  parseCopilotSessionStoreIncremental,
  parseCopilotAppDbIncremental,
} = createCopilotAdapter({
  normalizeHourlyState,
  enqueueTouchedBuckets,
});
// E3-A.2 Batch 12 adapter bindings (facade exports stay reference-identical).
const { parseAntigravityIncremental } = createAntigravityAdapter({
  normalizeHourlyState,
  normalizeProjectState,
  enqueueTouchedBuckets,
  enqueueTouchedProjectBuckets,
  resolveProjectContextForFile,
});
// E3-A.2 Batch 13 adapter bindings (facade exports stay reference-identical).
const { parseOpenclawIncremental } = createOpenclawAdapter({
  normalizeHourlyState,
  normalizeProjectState,
  enqueueTouchedBuckets,
  enqueueTouchedProjectBuckets,
  isAllZeroUsage,
});
// E3-A.2 Batch 14c adapter bindings (facade exports stay reference-identical).
const { parseRolloutIncremental } = createCodexAdapter({
  normalizeHourlyState,
  normalizeProjectState,
  enqueueTouchedBuckets,
  enqueueTouchedProjectBuckets,
  resolveProjectContextForPath,
  resolveProjectContextForFile,
  buildProjectFileContext,
  isProjectFileContextFresh,
  addProjectFileContext,
});
// E3-A.2 Batch 14d adapter bindings (facade exports stay reference-identical).
const {
  parseOpencodeIncremental,
  parseOpencodeDbIncremental,
} = createOpencodeAdapter({
  normalizeHourlyState,
  normalizeProjectState,
  enqueueTouchedBuckets,
  enqueueTouchedProjectBuckets,
  resolveProjectContextForFile,
  resolveProjectContextForDb,
});
// E3-A.2 Batch 14a adapter bindings (facade exports stay reference-identical).
const { parseClaudeIncremental } = createClaudeAdapter({
  normalizeHourlyState,
  normalizeProjectState,
  enqueueTouchedBuckets,
  enqueueTouchedProjectBuckets,
  resolveProjectContextForPath,
  buildProjectFileContext,
  isProjectFileContextFresh,
});
const { parseGeminiIncremental } = createGeminiAdapter({
  normalizeHourlyState,
  normalizeProjectState,
  enqueueTouchedBuckets,
  enqueueTouchedProjectBuckets,
  resolveProjectContextForFile,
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
