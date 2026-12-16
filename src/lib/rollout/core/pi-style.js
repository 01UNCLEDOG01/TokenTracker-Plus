"use strict";

const fssync = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");
const { resolveInstallPaths } = require("../../install-resolver");

function pickWin32ProviderPath({ env = process.env, nativeValue, wslProviderDir, wslValue, deps = {} }) {
  const paths = resolveInstallPaths({ nativeValue, wslDir: wslProviderDir, wslValue }, env, deps);
  return paths.native || paths.wsl;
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

module.exports = {
  PI_STYLE_HEADER_SCAN_MAX_BYTES,
  pickWin32ProviderPath,
  decidePiCodingAgentDirOwner,
  collectPiStyleSessionFiles,
  collectPiStyleSubagentFiles,
  readPiStyleSessionCwd,
};
