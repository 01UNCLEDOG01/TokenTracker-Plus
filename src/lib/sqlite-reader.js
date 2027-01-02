const cp = require("node:child_process");
const fssync = require("node:fs");
const { promisify } = require("node:util");

// One stable default runner so the backend memo below can recognise the
// process-wide exec path instead of a fresh promisified wrapper per call.
const defaultExecFileAsync = promisify(cp.execFile);

const warnedSqliteReadFailures = new Set();

function isDebugEnabled(env = process.env) {
  const value = String((env && env.TOKENTRACKER_DEBUG) || "").toLowerCase();
  return value === "1" || value === "true";
}

function formatError(err) {
  if (!err) return "unknown error";
  return err && err.message ? err.message : String(err);
}

function warnSqliteUnavailable({ dbPath, label, cliError, nodeSqliteError, env, stderr }) {
  const key = `${label || "SQLite"}:${dbPath || ""}`;
  if (warnedSqliteReadFailures.has(key)) return;
  warnedSqliteReadFailures.add(key);

  const out = stderr && typeof stderr.write === "function" ? stderr : process.stderr;
  const displayLabel = label || "local";
  out.write(
    `[tokentracker] Cannot read ${displayLabel} SQLite database. Install sqlite3 CLI and add it to PATH, or use Node.js 22+ with node:sqlite support. Path: ${dbPath}\n`,
  );
  if (isDebugEnabled(env)) {
    out.write(`[tokentracker] sqlite3 CLI failed: ${formatError(cliError)}\n`);
    out.write(`[tokentracker] node:sqlite failed: ${formatError(nodeSqliteError)}\n`);
  }
}

// Backend memo, keyed by the runner that actually spawns (the execFileSync /
// execFile function a caller passes in). The CLI is still tried first — order,
// flags and row semantics unchanged — but once a spawn proves the binary absent
// (ENOENT on macOS/Linux, "not recognized" on Windows) that runner stops paying
// for doomed spawns and goes straight to node:sqlite. A machine without the
// sqlite3 CLI used to pay one failed process spawn per query: measured 24.8s of
// pure spawnSync in a single cold session-sidecar rebuild (2,700+ reads), none
// of it doing any work. Keying by runner keeps that win for the process-wide
// defaults without letting one caller's missing-binary finding leak into another
// caller's own (mocked or differently configured) runner.
let missingCliByRunner = new WeakMap();

function resetSqliteBackendMemoForTests() {
  missingCliByRunner = new WeakMap();
}

// Reuse the first real failure so diagnostics (and the debug-mode log line)
// keep reporting the actual system error instead of a synthetic one.
function rememberMissingCli(runner, err) {
  if (!runner) return;
  missingCliByRunner.set(runner, { error: err || null });
}

function unavailableCliError(memo) {
  if (memo?.error) return memo.error;
  const err = new Error("sqlite3 CLI unavailable (backend memo)");
  err.code = "ENOENT";
  return err;
}

function readSqliteRowsWithCli(dbPath, sql, { execFileSync, timeout, maxBuffer, readOnly }) {
  const args = readOnly ? ["-readonly", "-json", dbPath, sql] : ["-json", dbPath, sql];
  const raw = execFileSync("sqlite3", args, {
    windowsHide: true,
    encoding: "utf8",
    maxBuffer,
    timeout,
    stdio: ["pipe", "pipe", "pipe"],
  });
  if (!raw || !raw.trim()) return [];
  const rows = JSON.parse(raw);
  return Array.isArray(rows) ? rows : [];
}

function isSqliteCliUnavailable(err) {
  const message = formatError(err).toLowerCase();
  return (
    err?.code === "ENOENT" ||
    message.includes("spawn sqlite3 enoent") ||
    message.includes("sqlite3 enoent") ||
    message.includes("not recognized as an internal or external command")
  );
}

function isNodeSqliteUnavailable(err) {
  const message = formatError(err).toLowerCase();
  return (
    message.includes("no such built-in module") ||
    message.includes("cannot find module 'node:sqlite'") ||
    message.includes('cannot find module "node:sqlite"') ||
    message.includes("node:sqlite databasesync is unavailable")
  );
}

function readSqliteRowsWithNode(dbPath, sql, { requireFn }) {
  const { DatabaseSync } = requireFn("node:sqlite");
  if (typeof DatabaseSync !== "function") {
    throw new Error("node:sqlite DatabaseSync is unavailable");
  }
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const rows = db.prepare(sql).all();
    return Array.isArray(rows) ? rows : [];
  } finally {
    db.close();
  }
}

function readSqliteJsonRows(dbPath, sql, options = {}) {
  if (!dbPath || !sql) return [];
  try {
    if (!fssync.existsSync(dbPath)) return [];
  } catch (_e) {
    return [];
  }
  const execFileSync = options.execFileSync || cp.execFileSync;
  const requireFn = options.requireFn || require;
  const env = options.env || process.env;
  const timeout = Number.isFinite(options.timeout) ? options.timeout : 30_000;
  const maxBuffer = Number.isFinite(options.maxBuffer) ? options.maxBuffer : 50 * 1024 * 1024;
  const label = options.label || "local";

  let cliError = null;
  const cliMemo = missingCliByRunner.get(execFileSync);
  if (!cliMemo) {
    try {
      return readSqliteRowsWithCli(dbPath, sql, { execFileSync, timeout, maxBuffer, readOnly: Boolean(options.readOnly) });
    } catch (err) {
      cliError = err;
      if (isSqliteCliUnavailable(err)) rememberMissingCli(execFileSync, err);
    }
  } else {
    cliError = unavailableCliError(cliMemo);
  }

  let nodeSqliteError = null;
  try {
    return readSqliteRowsWithNode(dbPath, sql, { requireFn });
  } catch (err) {
    nodeSqliteError = err;
  }

  if (isSqliteCliUnavailable(cliError) && isNodeSqliteUnavailable(nodeSqliteError)) {
    warnSqliteUnavailable({
      dbPath,
      label,
      cliError,
      nodeSqliteError,
      env,
      stderr: options.stderr,
    });
  }
  if (options.throwOnReadFailure) {
    const err = new Error(
      `Cannot read ${label} SQLite database at ${dbPath}: ${formatError(cliError)}; ${formatError(nodeSqliteError)}`,
    );
    err.cliError = cliError;
    err.nodeSqliteError = nodeSqliteError;
    throw err;
  }
  return [];
}

async function readSqliteRowsWithCliAsync(dbPath, sql, { execFile, timeout, maxBuffer, readOnly }) {
  const args = readOnly ? ["-readonly", "-json", dbPath, sql] : ["-json", dbPath, sql];
  const { stdout } = await execFile("sqlite3", args, {
    windowsHide: true,
    encoding: "utf8",
    maxBuffer,
    timeout,
  });
  if (!stdout || !stdout.trim()) return [];
  const rows = JSON.parse(stdout);
  return Array.isArray(rows) ? rows : [];
}

// Async twin of readSqliteJsonRows for hot paths that must not block the event
// loop (e.g. the usage-limits poll — see the "limits 路径 spawnSync 冻结全端点"
// lesson). The CLI path runs via async execFile; the node:sqlite fallback is
// synchronous (no async API exists), but it only runs when the sqlite3 CLI is
// absent — uncommon on macOS/Linux, where the async path keeps the loop free.
async function readSqliteJsonRowsAsync(dbPath, sql, options = {}) {
  if (!dbPath || !sql) return [];
  try {
    if (!fssync.existsSync(dbPath)) return [];
  } catch (_e) {
    return [];
  }
  const execFile = options.execFile || defaultExecFileAsync;
  const requireFn = options.requireFn || require;
  const env = options.env || process.env;
  const timeout = Number.isFinite(options.timeout) ? options.timeout : 30_000;
  const maxBuffer = Number.isFinite(options.maxBuffer) ? options.maxBuffer : 50 * 1024 * 1024;
  const label = options.label || "local";

  let cliError = null;
  const cliMemo = missingCliByRunner.get(execFile);
  if (!cliMemo) {
    try {
      return await readSqliteRowsWithCliAsync(dbPath, sql, { execFile, timeout, maxBuffer, readOnly: Boolean(options.readOnly) });
    } catch (err) {
      cliError = err;
      if (isSqliteCliUnavailable(err)) rememberMissingCli(execFile, err);
    }
  } else {
    cliError = unavailableCliError(cliMemo);
  }

  let nodeSqliteError = null;
  try {
    return readSqliteRowsWithNode(dbPath, sql, { requireFn });
  } catch (err) {
    nodeSqliteError = err;
  }

  if (isSqliteCliUnavailable(cliError) && isNodeSqliteUnavailable(nodeSqliteError)) {
    warnSqliteUnavailable({
      dbPath,
      label,
      cliError,
      nodeSqliteError,
      env,
      stderr: options.stderr,
    });
  }
  if (options.throwOnReadFailure) {
    const err = new Error(
      `Cannot read ${label} SQLite database at ${dbPath}: ${formatError(cliError)}; ${formatError(nodeSqliteError)}`,
    );
    err.cliError = cliError;
    err.nodeSqliteError = nodeSqliteError;
    throw err;
  }
  return [];
}

function readSqliteFirstValue(dbPath, sql, column, options = {}) {
  const rows = readSqliteJsonRows(dbPath, sql, options);
  const row = rows[0];
  if (!row || typeof row !== "object") return null;
  const key = typeof column === "string" && column.length > 0 ? column : Object.keys(row)[0];
  const value = row[key];
  return typeof value === "string" ? value.trim() : value == null ? null : String(value).trim();
}

function resetSqliteReaderWarningsForTests() {
  warnedSqliteReadFailures.clear();
}

// Report which SQLite read backend this runtime can use, without opening any
// database. Surfaced by `tracker status` so a machine with neither the sqlite3
// CLI nor node:sqlite (Node <22.5) is diagnosable instead of silently dropping
// every SQLite-backed source (opencode/zcode/loomy/trae/…). Both calls are
// cheap and non-destructive; this is only invoked from status/diagnose paths.
function detectSqliteBackend({ spawnSync = cp.spawnSync, requireFn = require } = {}) {
  let cliPresent = false;
  try {
    const res = spawnSync("sqlite3", ["-version"], { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "pipe"] });
    cliPresent = Boolean(res) && res.status === 0;
  } catch {
    cliPresent = false;
  }
  let nodeSqlite = false;
  try {
    const mod = requireFn("node:sqlite");
    nodeSqlite = Boolean(mod && typeof mod.DatabaseSync === "function");
  } catch {
    nodeSqlite = false;
  }
  const available = cliPresent || nodeSqlite;
  const nodeVersion = typeof process?.versions?.node === "string" ? process.versions.node : null;
  let backend = "none";
  if (cliPresent && nodeSqlite) backend = "sqlite3-cli + node:sqlite";
  else if (cliPresent) backend = "sqlite3-cli";
  else if (nodeSqlite) backend = `node:sqlite (Node ${nodeVersion})`;
  return { available, backend, sqlite3_cli: cliPresent, node_sqlite: nodeSqlite, node_version: nodeVersion };
}

module.exports = {
  readSqliteJsonRows,
  readSqliteJsonRowsAsync,
  readSqliteFirstValue,
  resetSqliteReaderWarningsForTests,
  resetSqliteBackendMemoForTests,
  detectSqliteBackend,
};
