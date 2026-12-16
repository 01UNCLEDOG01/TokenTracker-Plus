"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const rollout = require("../src/lib/rollout");
const shared = require("../src/lib/rollout/core/shared");
const zstdCore = require("../src/lib/rollout/core/zstd");
const queueCore = require("../src/lib/rollout/core/queue");
const jsonlScanCore = require("../src/lib/rollout/core/jsonl-scan");
const piStyleCore = require("../src/lib/rollout/core/pi-style");
const goose = require("../src/lib/rollout/adapters/goose");
const reasonix = require("../src/lib/rollout/adapters/reasonix");
const muse = require("../src/lib/rollout/adapters/muse");
const commandcode = require("../src/lib/rollout/adapters/commandcode");
const dsh = require("../src/lib/rollout/adapters/dsh");
const grokBuild = require("../src/lib/rollout/adapters/grok-build");
const droid = require("../src/lib/rollout/adapters/droid");
const omp = require("../src/lib/rollout/adapters/omp");
const piFamily = require("../src/lib/rollout/adapters/pi-family");
const craft = require("../src/lib/rollout/adapters/craft");

const ROLLOUT_DIR = path.resolve(__dirname, "../src/lib/rollout");
const ADAPTERS_DIR = path.join(ROLLOUT_DIR, "adapters");

test("rollout facade preserves all extracted pure helpers, core primitives, and adapter bindings", () => {
  const sameRefChecks = [
    ["normalizeModelInput", shared.normalizeModelInput],
    ["toNonNegativeInt", shared.toNonNegativeInt],
    ["bucketKey", shared.bucketKey],
    ["toUtcHalfHourStart", shared.toUtcHalfHourStart],
    ["totalsKey", shared.totalsKey],
    ["addTotals", shared.addTotals],
    ["decodeDshZstd", zstdCore.decodeDshZstd],
    ["inspectDshZstdFrames", zstdCore.inspectDshZstdFrames],
    ["resolveGooseDbPath", goose.resolveGooseDbPath],
    ["parseGooseModelName", goose.parseGooseModelName],
    ["parseGooseCreatedAt", goose.parseGooseCreatedAt],
    ["resolveReasonixHome", reasonix.resolveReasonixHome],
    ["resolveReasonixTelemetryFiles", reasonix.resolveReasonixTelemetryFiles],
    ["normalizeReasonixModel", reasonix.normalizeReasonixModel],
    ["resolveMuseHome", muse.resolveMuseHome],
    ["resolveMuseSessionFiles", muse.resolveMuseSessionFiles],
    ["isCommandCodeSessionLogName", commandcode.isCommandCodeSessionLogName],
    ["resolveCommandCodeHome", commandcode.resolveCommandCodeHome],
    ["resolveCommandCodeHomes", commandcode.resolveCommandCodeHomes],
    ["resolveCommandCodeSessionFiles", commandcode.resolveCommandCodeSessionFiles],
    ["normalizeCommandCodeModelName", commandcode.normalizeCommandCodeModelName],
    ["commandCodeUsageToTotals", commandcode.commandCodeUsageToTotals],
    ["extractCommandCodeSessionUsage", commandcode.extractCommandCodeSessionUsage],
    ["resolveDshHome", dsh.resolveDshHome],
    ["resolveDshHomes", dsh.resolveDshHomes],
    ["resolveDshSessionFiles", dsh.resolveDshSessionFiles],
    ["isDshSessionLogName", dsh.isDshSessionLogName],
    ["parseDshVersion", dsh.parseDshVersion],
    ["readDshSessionText", dsh.readDshSessionText],
    ["normalizeDshModelName", dsh.normalizeDshModelName],
    ["dshUsageToTotals", dsh.dshUsageToTotals],
    ["extractDshSessionUsage", dsh.extractDshSessionUsage],
    ["resolveGrokBuildHome", grokBuild.resolveGrokBuildHome],
    ["resolveGrokBuildSessions", grokBuild.resolveGrokBuildSessions],
    ["resolveDroidSessionsDir", droid.resolveDroidSessionsDir],
    ["resolveDroidSessionsDirs", droid.resolveDroidSessionsDirs],
    ["listDroidSettingsFiles", droid.listDroidSettingsFiles],
    ["normalizeDroidModelName", droid.normalizeDroidModelName],
    ["normalizeDroidProvider", droid.normalizeDroidProvider],
    ["inferDroidProviderFromModel", droid.inferDroidProviderFromModel],
    ["defaultDroidModelForProvider", droid.defaultDroidModelForProvider],
    ["droidSessionIdFromPath", droid.droidSessionIdFromPath],
    ["extractDroidModelFromSidecarJsonl", droid.extractDroidModelFromSidecarJsonl],
    ["applyDroidTotalFallback", droid.applyDroidTotalFallback],
    ["resolveDroidModel", droid.resolveDroidModel],
    ["dedupeDroidSettingsFilesBySession", droid.dedupeDroidSettingsFilesBySession],
    ["resolveOmpHome", omp.resolveOmpHome],
    ["resolveOmpAgentDir", omp.resolveOmpAgentDir],
    ["resolveOmpSessionFiles", omp.resolveOmpSessionFiles],
    ["resolveOmpSubagentFiles", omp.resolveOmpSubagentFiles],
    ["resolveOmpDefaultModel", omp.resolveOmpDefaultModel],
    ["resolveOmoHome", omp.resolveOmoHome],
    ["resolveOmoAgentDir", omp.resolveOmoAgentDir],
    ["resolveOmoSessionFiles", omp.resolveOmoSessionFiles],
    ["resolveOmoSubagentFiles", omp.resolveOmoSubagentFiles],
    ["resolveOmoDefaultModel", omp.resolveOmoDefaultModel],
    ["resolvePiHome", piFamily.resolvePiHome],
    ["resolvePiAgentDir", piFamily.resolvePiAgentDir],
    ["resolvePiSessionFiles", piFamily.resolvePiSessionFiles],
    ["resolvePiDefaultModel", piFamily.resolvePiDefaultModel],
    ["resolvePrimeAgentHome", piFamily.resolvePrimeAgentHome],
    ["resolvePrimeAgentDir", piFamily.resolvePrimeAgentDir],
    ["resolvePrimeAgentSessionFiles", piFamily.resolvePrimeAgentSessionFiles],
    ["resolvePrimeAgentDefaultModel", piFamily.resolvePrimeAgentDefaultModel],
    ["DEEPAI_CODE_SOURCE", piFamily.DEEPAI_CODE_SOURCE],
    ["resolveDeepaiCodeUserdataDir", piFamily.resolveDeepaiCodeUserdataDir],
    ["resolveDeepaiCodeAgentDirs", piFamily.resolveDeepaiCodeAgentDirs],
    ["resolveDeepaiCodeSessionsDir", piFamily.resolveDeepaiCodeSessionsDir],
    ["resolveDeepaiCodeSessionFiles", piFamily.resolveDeepaiCodeSessionFiles],
    ["resolveMinimaxCodeHome", piFamily.resolveMinimaxCodeHome],
    ["resolveMinimaxCodeSessionsDir", piFamily.resolveMinimaxCodeSessionsDir],
    ["resolveMinimaxCodeSessionFiles", piFamily.resolveMinimaxCodeSessionFiles],
    ["resolveCraftConfigDir", craft.resolveCraftConfigDir],
    ["resolveCraftWorkspaceRoots", craft.resolveCraftWorkspaceRoots],
    ["resolveCraftSessionFiles", craft.resolveCraftSessionFiles],
    ["resolveCraftDefaultModel", craft.resolveCraftDefaultModel],
  ];

  for (const [name, expected] of sameRefChecks) {
    assert.equal(rollout[name], expected, `rollout.${name} must alias extracted module helper`);
  }

  for (const fnName of [
    "parseGooseIncremental",
    "parseReasonixIncremental",
    "parseMuseIncremental",
    "parseCommandCodeIncremental",
    "parseDshIncremental",
    "parseGrokBuildIncremental",
    "parseDroidIncremental",
    "parseOmpIncremental",
    "parseOmoIncremental",
    "parsePiIncremental",
    "parsePrimeAgentIncremental",
    "parseDeepaiCodeIncremental",
    "parseMinimaxCodeIncremental",
    "parseCraftIncremental",
  ]) {
    assert.equal(typeof rollout[fnName], "function", `rollout.${fnName} must remain exported`);
  }

  assert.equal(typeof queueCore.clearSourceHourlyBuckets, "function");
  assert.equal(typeof queueCore.retractStaleSourceQueueRows, "function");
  assert.equal(typeof queueCore.mergeUsagePrecision, "function");
  assert.equal(typeof jsonlScanCore.scanOmpLikeTranscript, "function");
  assert.equal(typeof piStyleCore.readPiStyleSessionCwd, "function");
});

test("extracted rollout submodules have zero circular requires or cross-adapter coupling", () => {
  const files = [];
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".js")) files.push(full);
    }
  }
  walk(ROLLOUT_DIR);
  assert.ok(files.length >= 14, `expected >= 14 rollout submodule files, found ${files.length}`);

  for (const file of files) {
    const src = fs.readFileSync(file, "utf8");
    const rel = path.relative(ROLLOUT_DIR, file);
    assert.equal(/\brequire\(\s*["'](?:\.\.\/)+rollout(?:\.js)?["']\s*\)/.test(src), false,
      `${rel} must not require parent rollout.js`);
    if (file.startsWith(ADAPTERS_DIR)) {
      assert.equal(/\brequire\(\s*["'](?:\.\/|(?:\.\.\/)+adapters\/)/.test(src), false,
        `adapter ${rel} must not import another adapter; share primitives via rollout/core/`);
    }
  }
});

test("rollout facade still exposes core parsers and cross-module exports", () => {
  const requiredCore = [
    "parseRolloutIncremental",
    "parseClaudeIncremental",
    "parseGeminiIncremental",
    "parseOpencodeIncremental",
    "parseOpencodeDbIncremental",
    "parseOpenclawIncremental",
    "parseQoderDbIncremental",
    "parseQoderNewIncremental",
    "parseKiroIncremental",
    "parseHermesIncremental",
    "parseClineIncremental",
    "parseZedIncremental",
    "parseLmstudioIncremental",
    "parseDevinIncremental",
    "parseAgent2ApiIncremental",
    "parseDroidIncremental",
    "parseCopilotIncremental",
    "parseCopilotSessionStoreIncremental",
    "parseGrokBuildIncremental",
    "parseAntigravityIncremental",
    "parseTraeIncremental",
    "parseTraeCnApiIncremental",
    "parseTraeCnLocalIncremental",
    "parseDshIncremental",
    "parseCommandCodeIncremental",
    "parseOmpIncremental",
    "parseOmoIncremental",
    "parsePiIncremental",
    "parsePrimeAgentIncremental",
    "parseDeepaiCodeIncremental",
    "parseMinimaxCodeIncremental",
    "parseCraftIncremental",
  ];
  for (const name of requiredCore) {
    assert.equal(typeof rollout[name], "function", `missing rollout.${name}`);
  }
});
