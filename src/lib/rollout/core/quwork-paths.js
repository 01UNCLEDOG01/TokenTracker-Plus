"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

// QuWork ships an embedded DeepSeek Harness runtime and persists its sessions
// under a product-owned data root:
//   %USERPROFILE%/.qurwork-desktop-dsh/.dsh/sessions/<project>/<session>/session.v4.jsonl[.zstd]
//
// Only the Windows path verified by TT-QUWORK-V1 is discovered by default.
// Explicit overrides are authoritative and may name more than one root; the
// caller deduplicates them after resolving symlinks/junctions and Windows case.
const QUWORK_DEFAULT_ROOT_SEGMENTS = [".qurwork-desktop-dsh", ".dsh"];

function isWindowsPathSemantics(platform = process.platform) {
  return platform === "win32";
}

function trimEnv(value) {
  return typeof value === "string" && value.trim() ? value.trim() : "";
}

function resolveQuWorkDshHome(env = process.env, deps = {}) {
  const explicit =
    trimEnv(env?.TOKENTRACKER_QUWORK_HOME) ||
    trimEnv(env?.QUWORK_DSH_HOME);
  if (explicit) return path.resolve(explicit);
  const home = deps.homeDir || os.homedir();
  return path.join(home, ...QUWORK_DEFAULT_ROOT_SEGMENTS);
}

function canonicalizePath(target, deps = {}) {
  const resolved = path.resolve(String(target));
  const realpathNative =
    deps.realpathNative || (typeof fs.realpathSync.native === "function" ? fs.realpathSync.native : fs.realpathSync);
  try {
    return realpathNative(resolved);
  } catch (_error) {
    try {
      return fs.realpathSync(resolved);
    } catch (_error2) {
      return resolved;
    }
  }
}

function canonicalPathKey(target, deps = {}) {
  const platform = deps.platform || process.platform;
  const canonical = canonicalizePath(target, deps);
  return isWindowsPathSemantics(platform) ? canonical.toLowerCase() : canonical;
}

function isPathInsideOrEqual(child, parent, deps = {}) {
  const platform = deps.platform || process.platform;
  const childKey = canonicalPathKey(child, { ...deps, platform });
  const parentKey = canonicalPathKey(parent, { ...deps, platform });
  if (!childKey || !parentKey) return false;
  if (childKey === parentKey) return true;
  const relative = path.relative(parentKey, childKey);
  return Boolean(relative) && !relative.startsWith("..") && !path.isAbsolute(relative);
}

function resolveQuWorkDshHomes(env = process.env, deps = {}) {
  const candidates = [];
  const explicit = [
    trimEnv(env?.TOKENTRACKER_QUWORK_HOME),
    trimEnv(env?.QUWORK_DSH_HOME),
  ].filter(Boolean);
  if (explicit.length > 0) {
    for (const value of explicit) candidates.push(path.resolve(value));
  } else if (deps.quworkHome) {
    candidates.push(path.resolve(deps.quworkHome));
  } else {
    candidates.push(resolveQuWorkDshHome(env, deps));
  }

  const unique = [];
  const seen = new Set();
  for (const candidate of candidates) {
    const canonical = canonicalizePath(candidate, deps);
    const key = canonicalPathKey(canonical, deps);
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(canonical);
  }
  // Parent/child discovery entries collapse to the outermost root; scanning a
  // nested root would rediscover the same physical sessions under a second
  // namespace.
  const kept = [];
  for (const home of unique.sort((left, right) => left.length - right.length)) {
    if (kept.some((parent) => isPathInsideOrEqual(home, parent, deps))) continue;
    kept.push(home);
  }
  return kept;
}

// Return the deduplicated session roots owned by QuWork. Nested roots are
// collapsed to the outermost root so a parent/child overlap cannot scan the
// same physical session twice; the file-level resolver also dedupes by realpath.
function resolveQuWorkSessionRoots(env = process.env, deps = {}) {
  const platform = deps.platform || process.platform;
  const roots = [];
  for (const home of resolveQuWorkDshHomes(env, deps)) {
    const sessionsRoot = path.join(home, "sessions");
    roots.push({
      home,
      sessionsRoot,
      canonicalHome: canonicalizePath(home, deps),
      canonicalSessionsRoot: canonicalizePath(sessionsRoot, deps),
    });
  }
  const sorted = [...roots].sort(
    (left, right) => left.canonicalSessionsRoot.length - right.canonicalSessionsRoot.length,
  );
  const kept = [];
  for (const root of sorted) {
    const nested = kept.some((parent) =>
      isPathInsideOrEqual(root.canonicalSessionsRoot, parent.canonicalSessionsRoot, {
        ...deps,
        platform,
      }),
    );
    if (!nested) kept.push(root);
  }
  return kept;
}

module.exports = {
  QUWORK_DEFAULT_ROOT_SEGMENTS,
  canonicalizePath,
  canonicalPathKey,
  isPathInsideOrEqual,
  resolveQuWorkDshHome,
  resolveQuWorkDshHomes,
  resolveQuWorkSessionRoots,
};