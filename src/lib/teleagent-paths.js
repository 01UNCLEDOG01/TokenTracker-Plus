"use strict";

// TeleAgent (the China Telecom desktop super-agent) embeds an OpenCode-shaped
// runtime and keeps every conversation in a per-user SQLite database under an
// XDG-style data root:
//
//   <home>/.local/share/TeleAgent/users/<userId>/teleagent.db
//
// The schema is OpenCode's own (session / message / part), so the existing
// OpenCode database reader parses it unchanged. TeleAgent is registered under
// its own source key ("teleagent") so its tokens never fold into a standalone
// OpenCode install or into Loomy — the three are different products and must
// keep separate buckets.
//
// A machine can carry several TeleAgent accounts (one `users/<id>` folder each),
// so the resolver enumerates every user directory rather than assuming a single
// install. An explicit TELEAGENT_HOME always wins, letting a portable or CI
// layout point straight at the data root, the `users` folder, a single user
// directory, or the DB file itself. The default root is derived from the home
// directory, never from an ambient variable, so a sandboxed or test home scans
// its own tree instead of the machine's real installs.

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const DB_FILE = "teleagent.db";
const REL_DATA = path.join(".local", "share", "TeleAgent");
const REL_USERS = "users";

function isDbFile(target) {
  return path.basename(String(target || "")).toLowerCase() === DB_FILE;
}

// Expand an explicit TELEAGENT_HOME into the concrete DB path(s) it names.
// Accepts the database file, a single user directory, the `users` folder, or
// the TeleAgent data root. Returns every plausible candidate (the direct db
// plus any enumerated account dbs); the caller's push helper filters by
// existence and collapses duplicates, so no filesystem probe is needed here.
function dbPathsFromRoot(root, readdirSync) {
  if (!root) return [];
  if (isDbFile(root)) return [root];
  const base = path.basename(String(root)).toLowerCase();
  const candidates = [path.join(root, DB_FILE)];
  const usersDir = base === REL_USERS ? root : path.join(root, REL_USERS);
  try {
    for (const entry of readdirSync(usersDir, { withFileTypes: true })) {
      if (entry && typeof entry.isDirectory === "function" && entry.isDirectory()) {
        candidates.push(path.join(usersDir, entry.name, DB_FILE));
      }
    }
  } catch (_error) {
    // Not a users/data root — the direct candidate above still applies.
  }
  return candidates;
}

function resolveTeleagentDbPaths({ env = process.env, home = os.homedir(), deps = {} } = {}) {
  const existsSync = deps.existsSync || fs.existsSync;
  const readdirSync = deps.readdirSync || fs.readdirSync;

  const seen = new Set();
  const out = [];
  const push = (candidate) => {
    if (typeof candidate !== "string" || !candidate) return;
    const resolved = path.resolve(candidate);
    if (seen.has(resolved)) return;
    seen.add(resolved);
    if (existsSync(resolved)) out.push(resolved);
  };

  const explicit = typeof env.TELEAGENT_HOME === "string" && env.TELEAGENT_HOME.trim()
    ? env.TELEAGENT_HOME.trim()
    : "";
  if (explicit) {
    for (const candidate of dbPathsFromRoot(path.resolve(explicit), readdirSync)) push(candidate);
    return out;
  }

  const usersDir = path.join(path.resolve(home), REL_DATA, REL_USERS);
  let installs = [];
  try {
    installs = readdirSync(usersDir, { withFileTypes: true })
      .filter((entry) => entry && typeof entry.isDirectory === "function" && entry.isDirectory())
      .map((entry) => path.join(usersDir, entry.name));
  } catch (_error) {
    installs = [];
  }
  for (const install of installs) push(path.join(install, DB_FILE));

  return out;
}

module.exports = { resolveTeleagentDbPaths, TELEAGENT_DB_RELATIVE_PATH: path.join(REL_DATA, REL_USERS), TELEAGENT_DB_FILE: DB_FILE };