"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const rollout = require("../src/lib/rollout");
const shared = require("../src/lib/rollout/core/shared");
const goose = require("../src/lib/rollout/adapters/goose");
const reasonix = require("../src/lib/rollout/adapters/reasonix");
const muse = require("../src/lib/rollout/adapters/muse");
const commandcode = require("../src/lib/rollout/adapters/commandcode");
const dsh = require("../src/lib/rollout/adapters/dsh");
const grokBuild = require("../src/lib/rollout/adapters/grok-build");
const droid = require("../src/lib/rollout/adapters/droid");

const ROLLOUT_DIR = path.resolve(__dirname, "../src/lib/rollout");

test("rollout facade preserves all extracted pure helpers and adapter bindings", () => {
  const sameRefChecks = [
    ["normalizeModelInput", shared.normalizeModelInput],
    ["toNonNegativeInt", shared.toNonNegativeInt],
    ["bucketKey", shared.bucketKey],
    ["toUtcHalfHourStart", shared.toUtcHalfHourStart],
    ["totalsKey", shared.totalsKey],
    ["addTotals", shared.addTotals],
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
    ["decodeDshZstd", dsh.decodeDshZstd],
    ["inspectDshZstdFrames", dsh.inspectDshZstdFrames],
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
  ]) {
    assert.equal(typeof rollout[fnName], "function", `rollout.${fnName} must remain exported`);
  }
});

test("extracted rollout submodules have zero circular requires back into src/lib/rollout.js", () => {
  const files = [];
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".js")) files.push(full);
    }
  }
  walk(ROLLOUT_DIR);
  assert.ok(files.length >= 8);

  for (const file of files) {
    const src = fs.readFileSync(file, "utf8");
    assert.equal(/\brequire\(\s*["'](?:\.\.\/)+rollout(?:\.js)?["']\s*\)/.test(src), false,
      `${path.relative(ROLLOUT_DIR, file)} must not require parent rollout.js`);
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
  ];
  for (const name of requiredCore) {
    assert.equal(typeof rollout[name], "function", `missing rollout.${name}`);
  }
});
