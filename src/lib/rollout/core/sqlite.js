"use strict";

const fssync = require("node:fs");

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
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    const filePath = `${dbPath}${suffix}`;
    try {
      const stat = fssync.statSync(filePath, { bigint: true });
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
  const fingerprint = sqliteSidecarFingerprint(dbPath);
  delete fingerprint["-shm"];
  return fingerprint;
}

module.exports = {
  isUncPath,
  snapshotSqliteDb,
  sqliteStringLiteral,
  formatCopilotStatScalar,
  sqliteSidecarFingerprint,
  sameSqliteFingerprint,
  devinSqliteFingerprint,
};
