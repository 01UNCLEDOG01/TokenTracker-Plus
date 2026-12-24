"use strict";

const fssync = require("node:fs");
const { readSqliteJsonRows } = require("../../sqlite-reader");

function isUncPath(p) {
  return require("../../wsl-probe").isUncPath(p);
}

function snapshotSqliteDb(dbPath) {
  return require("../../wsl-probe").snapshotSqliteDb(dbPath);
}

function sqliteStringLiteral(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

function formatCopilotStatScalar(value) {
  if (typeof value === "bigint") return value.toString();
  if (Number.isFinite(value)) return String(value);
  return null;
}

function sqliteSidecarFingerprint(dbPath) {
  const out = {};
  // -shm is reader bookkeeping: every WAL-mode read bumps it without changing
  // committed data. A 0-byte -wal carries no frames either (SQLite creates one
  // for read-only opens), so it is treated exactly like an absent WAL. Real WAL
  // frames still contribute their full stat identity.
  for (const suffix of ["", "-wal", "-journal"]) {
    const filePath = `${dbPath}${suffix}`;
    try {
      const stat = fssync.statSync(filePath, { bigint: true });
      if (suffix === "-wal" && Number(stat.size) === 0) continue;
      const inoExact = formatCopilotStatScalar(stat?.ino);
      const mtimeNs = formatCopilotStatScalar(stat?.mtimeNs);
      out[suffix || "db"] = {
        size: Number(stat.size),
        mtimeMs: Number(stat.mtimeMs),
        ...(mtimeNs !== null ? { mtimeNs } : {}),
        dev: Number(stat.dev),
        ino: Number(stat.ino),
        ...(inoExact !== null ? { inoExact } : {}),
      };
    } catch (e) {
      if (!e || e.code !== "ENOENT") throw e;
    }
  }
  return out;
}

function sameSqliteFingerprint(a, b) {
  return JSON.stringify(a || {}) === JSON.stringify(b || {});
}

function devinSqliteFingerprint(dbPath) {
  // Kept as a public alias: the core fingerprint now excludes -shm for every
  // SQLite-backed source, not only Devin.
  return sqliteSidecarFingerprint(dbPath);
}

function sqliteDbContainsIds(dbPath, table, ids, sqliteOptions = {}) {
  if (!dbPath || !Array.isArray(ids) || ids.length === 0) return false;
  if (!fssync.existsSync(dbPath)) return false;
  const inList = ids.map(sqliteStringLiteral).join(",");
  const sql = `SELECT id FROM ${table} WHERE id IN (${inList}) LIMIT 1`;

  let snapshot = null;
  let effectiveDbPath = dbPath;
  if (isUncPath(dbPath)) {
    try {
      snapshot = snapshotSqliteDb(dbPath);
      effectiveDbPath = snapshot.path;
    } catch (_e) { }
  }
  try {
    const rows = readSqliteJsonRows(effectiveDbPath, sql, {
      label: "InstallProbe",
      maxBuffer: 1024 * 1024,
      timeout: 10_000,
      ...sqliteOptions,
    });
    return Array.isArray(rows) && rows.length > 0;
  } catch (_e) {
    return false;
  } finally {
    if (snapshot) snapshot.cleanup();
  }
}

// Sample the most recently inserted keys — most likely to still exist in the
// DB (providers may delete old sessions, which would blind the probe).
function sampleRecentKeys(obj, limit = 16) {
  if (!obj || typeof obj !== "object") return [];
  const keys = Object.keys(obj).filter((k) => typeof k === "string" && k.length > 0);
  return keys.slice(-limit);
}

module.exports = {
  isUncPath,
  snapshotSqliteDb,
  sqliteStringLiteral,
  formatCopilotStatScalar,
  sqliteSidecarFingerprint,
  sameSqliteFingerprint,
  devinSqliteFingerprint,
  sqliteDbContainsIds,
  sampleRecentKeys,
};
