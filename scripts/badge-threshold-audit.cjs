"use strict";

/**
 * Read-only audit of all achievement badge thresholds and catalog alignment
 * across:
 *   - src/lib/badge-thresholds.js (authoritative TT-plus thresholds)
 *   - src/lib/local-api.js (runtime consumer)
 *   - scripts/ops/user-badges.sql (cloud catalog seed)
 *   - dashboard/src/ui/achievements/badge-catalog.js (frontend metadata)
 *   - dashboard/src/content/copy.csv (i18n name/desc keys)
 *   - optional --prod-json <path> (live read-only DB catalog snapshot)
 */
const fs = require("node:fs");
const path = require("node:path");
const {
  THRESHOLDS_VERSION,
  LOCAL_BADGE_THRESHOLDS,
  CLOUD_PARITY_BADGE_THRESHOLDS,
  ALL_LOCAL_BADGE_THRESHOLDS,
} = require("../../src/lib/badge-thresholds");

const ROOT = path.resolve(__dirname, "..", "..");

function parseSqlCatalog(sqlText) {
  const out = {};
  const re = /\('([a-z0-9_]+)',\s*\d+,\s*(true|false),\s*(true|false),\s*([0-9.]+),\s*([0-9.]+),\s*([0-9.]+),\s*([0-9.]+)\)/g;
  for (const m of sqlText.matchAll(re)) {
    out[m[1]] = {
      lowerIsBetter: m[2] === "true",
      hidden: m[3] === "true",
      thresholds: [Number(m[4]), Number(m[5]), Number(m[6]), Number(m[7])],
    };
  }
  return out;
}

function parseDashboardCatalog(jsText) {
  const out = {};
  const re = /\{\s*id:\s*"([a-z0-9_]+)"([^}]*)\}/g;
  for (const m of jsText.matchAll(re)) {
    const scopeMatch = m[2].match(/scope:\s*"([^"]+)"/);
    const hiddenMatch = m[2].match(/hidden:\s*(true|false)/);
    out[m[1]] = {
      scope: scopeMatch ? scopeMatch[1] : null,
      hidden: hiddenMatch ? hiddenMatch[1] === "true" : false,
    };
  }
  return out;
}

function runAudit(prodJsonPath) {
  const sqlText = fs.readFileSync(path.join(ROOT, "scripts", "ops", "user-badges.sql"), "utf8");
  const dashText = fs.readFileSync(path.join(ROOT, "dashboard", "src", "ui", "achievements", "badge-catalog.js"), "utf8");
  const copyCsv = fs.readFileSync(path.join(ROOT, "dashboard", "src", "content", "copy.csv"), "utf8");

  const sqlCatalog = parseSqlCatalog(sqlText);
  const dashCatalog = parseDashboardCatalog(dashText);

  let prodCatalog = {};
  if (prodJsonPath && fs.existsSync(prodJsonPath)) {
    const raw = JSON.parse(fs.readFileSync(prodJsonPath, "utf8"));
    for (const row of raw.catalog || []) {
      prodCatalog[row.badge_id] = [
        Number(row.bronze),
        Number(row.silver),
        Number(row.gold),
        Number(row.diamond),
      ];
    }
  }

  const allIds = [...new Set([
    ...Object.keys(ALL_LOCAL_BADGE_THRESHOLDS),
    ...Object.keys(sqlCatalog),
    ...Object.keys(dashCatalog),
    ...Object.keys(prodCatalog),
  ])];

  const rows = [];
  for (const id of allIds) {
    const auth = ALL_LOCAL_BADGE_THRESHOLDS[id] || null;
    const sql = sqlCatalog[id]?.thresholds || null;
    const dash = dashCatalog[id] || null;
    const prod = prodCatalog[id] || null;
    const hasNameKey = copyCsv.includes(`achievements.badge.${id}.name`);
    const hasDescKey = copyCsv.includes(`achievements.badge.${id}.desc`);
    const inLocalOnly = Object.prototype.hasOwnProperty.call(LOCAL_BADGE_THRESHOLDS, id);
    const inCloudParity = Object.prototype.hasOwnProperty.call(CLOUD_PARITY_BADGE_THRESHOLDS, id);

    let status = "ok";
    if (id === "vitrine_collector") {
      status = "browser_only_design";
    } else if (!auth) {
      status = "missing_in_authority";
    } else if (sql && JSON.stringify(auth) !== JSON.stringify(sql)) {
      status = "drift_sql_vs_authority";
    } else if (prod && JSON.stringify(auth) !== JSON.stringify(prod)) {
      status = "drift_prod_vs_authority";
    } else if (!sql && dash?.scope === "local") {
      status = "local_only_by_design";
    } else if (!sql && dash?.scope === "cloud") {
      status = "cloud_scope_in_dash_but_no_sql_row";
    }

    rows.push({
      id,
      dashScope: dash?.scope || null,
      authSource: inLocalOnly ? "local_only" : inCloudParity ? "cloud_parity" : null,
      authority: auth,
      sql,
      prod,
      hasNameKey,
      hasDescKey,
      status,
    });
  }

  const grandSlamCandidates = Object.keys(ALL_LOCAL_BADGE_THRESHOLDS).filter((id) => id !== "grand_slam");
  const grandSlamMaxTier = ALL_LOCAL_BADGE_THRESHOLDS.grand_slam[3];

  return {
    thresholdsVersion: THRESHOLDS_VERSION,
    counts: {
      authorityTotal: Object.keys(ALL_LOCAL_BADGE_THRESHOLDS).length,
      sqlCatalog: Object.keys(sqlCatalog).length,
      dashCatalog: Object.keys(dashCatalog).length,
      prodCatalog: Object.keys(prodCatalog).length,
      grandSlamEligible: grandSlamCandidates.length,
      grandSlamDiamondRequirement: grandSlamMaxTier,
      grandSlamDiamondReachable: grandSlamCandidates.length >= grandSlamMaxTier,
    },
    rows,
  };
}

if (require.main === module) {
  const idx = process.argv.indexOf("--prod-json");
  const prodJsonPath = idx >= 0 ? process.argv[idx + 1] : null;
  const outIdx = process.argv.indexOf("--out");
  const outPath = outIdx >= 0 ? process.argv[outIdx + 1] : null;
  const report = runAudit(prodJsonPath);
  const text = JSON.stringify(report, null, 2);
  if (outPath) {
    fs.writeFileSync(outPath, text, "utf8");
    console.log(`Wrote audit report to ${outPath}`);
  } else {
    console.log(text);
  }
  const blocking = report.rows.filter((r) => r.status === "drift_sql_vs_authority" || r.status === "missing_in_authority");
  if (blocking.length > 0 || !report.counts.grandSlamDiamondReachable) {
    process.exitCode = 1;
  }
}

module.exports = { runAudit, parseSqlCatalog, parseDashboardCatalog };
