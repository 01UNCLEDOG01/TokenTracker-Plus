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


// Split a decoded archive payload into JSON values. Strings and escapes are
// tracked, so braces inside message content never split a record; a trailing
// truncated value is ignored rather than half-parsed.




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








function normalizeOpencodeState(raw) {
  const state = raw && typeof raw === "object" ? raw : {};
  const messages = state.messages && typeof state.messages === "object" ? state.messages : {};
  return {
    messages,
    dbCursor: state.dbCursor && typeof state.dbCursor === "object" ? state.dbCursor : null,
    updatedAt: typeof state.updatedAt === "string" ? state.updatedAt : null,
  };
}


// normalizeMessageKeyPart moved to src/lib/rollout/core/shared.js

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


// `operon.db` is the pre-rename filename; both are still probed.



// Every Claude Science DB on this machine. There is no native Windows build —
// Windows users run the app inside WSL, so on win32 the distro home is probed
// too (same pattern as the other WSL-aware providers). Returns [] when nothing
// is installed.

// Kept for the default single-install path (and its existing callers/tests):
// the conventional location, whether or not it exists yet.


// `input` here is cache-inclusive (see the header note), so peel the cache
// columns back off to recover pure non-cached input. Main and aux counters are
// clamped independently — mixing them before the subtraction would let one
// group's cache mask the other's shortfall.



// parseIsoTimestampMs moved to src/lib/rollout/core/shared.js

// Idempotent, subtract-on-change aggregation keyed by frame id (mirrors the
// Qoder DB parser): frames are re-read in full on every sync, and a frame whose
// counters grew between syncs has its previous contribution removed from its old
// bucket before the new totals are added, so repeated syncs never inflate.

// Resolve project context from DB message (no file path available)



// Cursor exposes the same Grok Bot request in two feeds. Select one whole
// bucket, never add them together: an equal token basis means the event rows
// can replace the CSV rows for that half-hour; any disagreement leaves the CSV
// inventory intact.

/**
 * Incremental parser for Cursor usage data fetched via API.
 *
 * Unlike other parsers that read local files, this one receives pre-parsed
 * CSV records from cursor-config.js and aggregates them into 30-min buckets.
 *
 * Incremental state is tracked in `cursors.cursorApi.lastRecordTimestamp`.
 */





// Read Kiro token data from JSONL fallback (tokens_generated.jsonl).
// Each line: {"model":"agent","provider":"kiro","promptTokens":N,"generatedTokens":N}
// The fallback file does not include per-row timestamps, so newly appended rows are
// bucketed using the file mtime observed during this sync. We track a separate JSONL
// cursor so it never shares state with the SQLite path.


// Build a sorted timeline of model usage from Kiro .chat metadata files

// Find the model for a given UTC timestamp string using the .chat timeline

// Normalize Kiro internal model IDs to readable names
// e.g. "CLAUDE_SONNET_4_20250514_V1_0" → "claude-sonnet-4"


// ─────────────────────────────────────────────────────────────────────────────
// Hermes Agent — SQLite-based (sessions table in ~/.hermes/state.db)
// ─────────────────────────────────────────────────────────────────────────────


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
