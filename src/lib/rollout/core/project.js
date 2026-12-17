"use strict";
// TT-ENG-V1 E3-A.2 Batch 14b: shared project-attribution core (verbatim from
// rollout.js). Owns repo-root discovery, git remote canonicalization and the
// per-project usage attribution that several adapters read back.

const crypto = require("node:crypto");
const fs = require("node:fs/promises");
const path = require("node:path");
const { once } = require("node:events");
const { isTccProtectedPath } = require("../../git-outcomes");
const wsl = require("../../wsl-probe");

const CLAUDE_MEM_OBSERVER_PATH_SEGMENT = "--claude-mem-observer-sessions";

const CLAUDE_MEM_OBSERVER_PROJECT_REF =
  "https://local.tokentracker/claude-mem/observer-sessions";

const PROJECT_ABSENT_CONTEXT_RESCAN_MS = 24 * 60 * 60 * 1000;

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

function hashRepoRoot(repoRoot) {
  return crypto.createHash("sha256").update(String(repoRoot)).digest("hex");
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

async function resolveGitConfigPath(rootDir) {
  const gitPath = path.join(rootDir, ".git");
  // A worktree stores a pointer file here. Inspect and read the same open
  // file. On Windows, opening an ordinary .git directory may itself fail.
  let handle;
  let content = null;
  try {
    handle = await fs.open(gitPath, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0));
    try {
      const stat = await handle.stat();
      if (stat.isFile()) content = await handle.readFile("utf8");
      else if (!stat.isDirectory()) return null;
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (handle || !["EISDIR", "EPERM", "EACCES"].includes(error.code)) return null;
  }
  if (content === null) {
    const configPath = path.join(gitPath, "config");
    const cfg = await fs.stat(configPath).catch(() => null);
    return cfg && cfg.isFile() ? configPath : null;
  }
  return resolveWorktreeConfig(rootDir, content);
}

async function resolveWorktreeConfig(rootDir, content) {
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

module.exports = {
  resolveProjectContextForPath,
  resolveProjectContextForFile,
  resolveProjectMetaForPath,
  recordProjectMeta,
  hashRepoRoot,
  canonicalizeProjectRef,
  resolveGitConfigPath,
  readGitRemoteUrl,
  addProjectFileContext,
  buildProjectFileContext,
  isProjectFileContextFresh,
  isSingleProjectConfigFresh,
  deriveProjectKeyFromRef,
  defaultPublicRepoResolver,
  resolveProjectContextForDb,
  CLAUDE_MEM_OBSERVER_PROJECT_REF,
};
