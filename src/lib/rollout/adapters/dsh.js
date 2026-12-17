"use strict";

const fssync = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const wsl = require("../../wsl-probe");
const {
  canonicalizePath,
  isPathInsideOrEqual,
  resolveQuWorkSessionRoots,
} = require("../core/quwork-paths");
const {
  collectDshSessionFilesUnderRoots,
  isDshSessionLogName,
  parseDshVersion,
  readDshSessionText,
  normalizeDshModelName,
  dshUsageToTotals,
  extractDshSessionUsage,
  createDshAdapter,
} = require("../core/dsh-core");
const { decodeDshZstd, inspectDshZstdFrames } = require("../core/zstd");

// DeepSeek Harness (dsh) adapter: DSH data-root discovery plus the shared DSH
// log kernel (see ../core/dsh-core.js).

// Precedence mirrors the harness's own resolveDshHome: an explicit
// TokenTracker override, then the harness's $DSH_HOME, then `~/.dsh`. Tests
// isolate $DSH_HOME via the `withHome` helper, so honoring it here cannot leak
// the real home past test isolation.
function resolveDshHome(env = process.env) {
  const explicit =
    (typeof env?.TOKENTRACKER_DSH_HOME === "string" && env.TOKENTRACKER_DSH_HOME.trim()) ||
    (typeof env?.DSH_HOME === "string" && env.DSH_HOME.trim()) ||
    "";
  if (explicit) return path.resolve(explicit);
  return path.join(os.homedir(), ".dsh");
}

// Windows users commonly run Harness inside WSL while TokenTracker itself runs
// natively. Respect the repository-wide WSL mode contract and keep explicit
// DSH home overrides authoritative: an override is a complete user choice, not
// one half of an automatic native/WSL discovery pair.
function resolveDshHomes(env = process.env, deps = {}) {
  const overridden = Boolean(
    (typeof env?.TOKENTRACKER_DSH_HOME === "string" && env.TOKENTRACKER_DSH_HOME.trim()) ||
    (typeof env?.DSH_HOME === "string" && env.DSH_HOME.trim()),
  );
  const nativeHome = deps.nativeHome || resolveDshHome(env);
  const platform = deps.platform || process.platform;
  if (overridden || platform !== "win32") return [nativeHome];

  const existsSync = deps.existsSync || fssync.existsSync;
  let nativeValue = null;
  try {
    if (existsSync(nativeHome)) nativeValue = nativeHome;
  } catch (_error) {}

  const discoverWslHome = deps.discoverWslHome || wsl.discoverWslHome;
  const wslValue = wsl.shouldProbeWsl(env)
    ? discoverWslHome(".dsh", { ...deps, env })
    : null;
  const resolved = wsl.resolveAllWin32Paths({
    nativeValue,
    wslValue,
    env,
    platform,
  });
  return [...new Set([resolved.native, resolved.wsl].filter(Boolean))];
}

async function resolveDshSessionFiles(env = process.env, deps = {}) {
  const excludedRoots = [];
  if (deps.excludeQuWorkRoots !== false) {
    try {
      for (const root of resolveQuWorkSessionRoots(env, deps)) {
        excludedRoots.push(root.canonicalSessionsRoot);
      }
    } catch (_error) {}
  }
  for (const extraRoot of Array.isArray(deps.excludeSessionRoots) ? deps.excludeSessionRoots : []) {
    if (typeof extraRoot === "string" && extraRoot.trim()) {
      excludedRoots.push(canonicalizePath(extraRoot, deps));
    }
  }
  const isExcluded = (filePath) =>
    excludedRoots.some((root) => isPathInsideOrEqual(filePath, root, deps));
  const sessionsRoots = resolveDshHomes(env, deps).map((home) => path.join(home, "sessions"));
  const files = await collectDshSessionFilesUnderRoots(sessionsRoots, deps);
  return files.filter((filePath) => !isExcluded(filePath));
}
module.exports = {
  resolveDshHome,
  resolveDshHomes,
  resolveDshSessionFiles,
  collectDshSessionFilesUnderRoots,
  isDshSessionLogName,
  parseDshVersion,
  readDshSessionText,
  decodeDshZstd,
  inspectDshZstdFrames,
  normalizeDshModelName,
  dshUsageToTotals,
  extractDshSessionUsage,
  createDshAdapter,
};