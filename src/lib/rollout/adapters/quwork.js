"use strict";

const path = require("node:path");
const {
  collectDshSessionFilesUnderRoots,
  createDshAdapter,
  extractDshSessionUsage,
  isDshSessionLogName,
  normalizeDshModelName,
  parseDshVersion,
} = require("../core/dsh-core");
const {
  canonicalPathKey,
  resolveQuWorkDshHome,
  resolveQuWorkDshHomes,
  resolveQuWorkSessionRoots,
} = require("../core/quwork-paths");
const { toNonNegativeInt } = require("../core/shared");

const QUWORK_SOURCE = "quwork";
const QUWORK_DISPLAY_NAME = "QuWork";

// QuWork persists DSH TokenUsage with the same four measured counters seen in
// the frozen sample. The provider reports `outputTokens` as including any
// reasoning tokens, so reasoning is kept as an informational subset and never
// added to total again. cacheWriteTokens is forwarded when present.
function quworkUsageToTotals(usage) {
  if (!usage || typeof usage !== "object") return null;
  const input = toNonNegativeInt(usage.inputTokens);
  const output = toNonNegativeInt(usage.outputTokens);
  const cacheRead = toNonNegativeInt(usage.cacheReadTokens);
  const cacheWrite = toNonNegativeInt(usage.cacheWriteTokens);
  const reasoning = toNonNegativeInt(usage.reasoningTokens);
  if (input === 0 && output === 0 && cacheRead === 0 && cacheWrite === 0) {
    return null;
  }
  return {
    input_tokens: input,
    cached_input_tokens: cacheRead,
    cache_creation_input_tokens: cacheWrite,
    output_tokens: output,
    // Reasoning tokens are a subset of provider-reported outputTokens.
    reasoning_output_tokens: Math.min(reasoning, output),
    total_tokens: input + output + cacheRead + cacheWrite,
    conversation_count: 1,
  };
}

function normalizeQuWorkModelName(value) {
  return normalizeDshModelName(value);
}

function extractQuWorkSessionUsage(text, lastSeq = -1, options = {}) {
  return extractDshSessionUsage(text, lastSeq, {
    ...options,
    mapUsage: options.mapUsage || quworkUsageToTotals,
    normalizeModel: options.normalizeModel || normalizeQuWorkModelName,
  });
}

async function resolveQuWorkSessionFiles(env = process.env, deps = {}) {
  const roots = resolveQuWorkSessionRoots(env, deps);
  const sessionsRoots = roots.map((root) => root.sessionsRoot);
  return collectDshSessionFilesUnderRoots(sessionsRoots, deps);
}

function quworkRootKeyForFile(filePath, deps = {}) {
  const resolved = path.resolve(String(filePath));
  const sessionDir = path.dirname(resolved);
  // <root>/sessions/<project>/<session>/<artifact>
  const dataRoot = path.resolve(sessionDir, "..", "..", "..");
  return canonicalPathKey(dataRoot, deps);
}

function createQuWorkAdapter(config = {}) {
  const adapter = createDshAdapter({
    ...config,
    source: QUWORK_SOURCE,
    cursorKey: "quwork",
    displayName: QUWORK_DISPLAY_NAME,
    logPrefix: "quwork",
    extractUsage: extractQuWorkSessionUsage,
    captureModelRoutes: true,
    sessionNamespaceForFile: config.sessionNamespaceForFile || ((filePath) =>
      quworkRootKeyForFile(filePath, config.pathDeps || {})),
  });
  return {
    parseQuWorkIncremental: adapter.parseDshIncremental,
  };
}

module.exports = {
  QUWORK_SOURCE,
  QUWORK_DISPLAY_NAME,
  resolveQuWorkHome: resolveQuWorkDshHome,
  resolveQuWorkHomes: resolveQuWorkDshHomes,
  resolveQuWorkSessionRoots,
  resolveQuWorkSessionFiles,
  isQuWorkSessionLogName: isDshSessionLogName,
  parseQuWorkVersion: parseDshVersion,
  normalizeQuWorkModelName,
  quworkUsageToTotals,
  extractQuWorkSessionUsage,
  quworkRootKeyForFile,
  createQuWorkAdapter,
};