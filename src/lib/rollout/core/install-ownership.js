"use strict";
// TT-ENG-V1 E3-A.2 Batch 14e: install-ownership probes (verbatim from rollout.js).
// Detect which provider install owns a cursor by probing its SQLite tables.

const { sqliteDbContainsIds, sampleRecentKeys } = require("./sqlite");

function gooseInstallOwnsCursor(dbPath, flatState, sqliteOptions) {
  return sqliteDbContainsIds(dbPath, "sessions", sampleRecentKeys(flatState?.sessionTotals), sqliteOptions);
}

function zedInstallOwnsCursor(dbPath, flatState, sqliteOptions) {
  return sqliteDbContainsIds(dbPath, "threads", sampleRecentKeys(flatState?.threadTotals), sqliteOptions);
}

module.exports = {
  gooseInstallOwnsCursor,
  zedInstallOwnsCursor,
};
