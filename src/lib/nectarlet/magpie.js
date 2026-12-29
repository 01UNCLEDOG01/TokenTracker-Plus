"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { execFile } = require("node:child_process");

const COMMAND = Object.freeze(["accounts", "checkin", "--json"]);
const PROVIDERS = new Map([
  ["", "workbuddy"], ["trae", "trae_cn"], ["minimax", "minimax_code"], ["qoder", "qoder"],
]);
const OUTCOMES = new Set(["ineligible", "inactive", "captcha", "action_required", "own-app", "failed"]);

// Resolve only installed executables on the local process's absolute PATH.
// No shell, no cwd lookup, no HTTP-supplied filenames, flags or account IDs.
function findMagpie() {
  const windows = process.platform === "win32";
  for (const dir of (process.env.PATH || "").split(path.delimiter)) {
    if (!path.isAbsolute(dir) || path.resolve(dir) === process.cwd()) continue;
    if (windows && !/^[a-z]:[\\/]/i.test(dir)) continue;
    const file = path.join(dir, windows ? "magpie.com" : "magpie");
    try {
      if (windows && !fs.statSync(path.join(dir, "magpie.exe")).isFile()) continue;
      if (!fs.statSync(file).isFile()) continue;
      fs.accessSync(file, fs.constants.X_OK);
      return file;
    } catch { /* continue looking for an installed CLI */ }
  }
  return null;
}

// Contract: yetone/magpie v0.1.6650 internal/cli/accounts_cli.go and
// internal/provider/workbuddy_checkin.go. Never return account names, raw
// provider messages, paths, history or arbitrary plugin names to the browser.
function parseResults(stdout) {
  const rows = JSON.parse(stdout);
  if (!Array.isArray(rows) || rows.length > 4096) throw new Error("Invalid check-in result");
  return rows.map((row) => {
    if (!row || typeof row !== "object" || Array.isArray(row)) throw new Error("Invalid account result");
    const source = PROVIDERS.get(row.by ?? "") || "plugin";
    let status = "unconfirmed";
    if (row.again === true) status = "pending";
    else if (row.outcome === "claimed") status = row.asked === true ? "claimed" : "already";
    else if (row.outcome === "done") status = "already";
    else if (OUTCOMES.has(row.outcome)) status = row.outcome;
    const credit = status === "claimed" && Number.isFinite(row.credit) && row.credit > 0 ? row.credit : null;
    return { source, status, credit };
  });
}

function collectMagpie(file, run = execFile) {
  return new Promise((resolve, reject) => {
    // The upstream command may return a non-zero exit with valid JSON on
    // partial failure. A timeout or malformed output is never a receipt.
    run(file, COMMAND, { shell: false, windowsHide: true, timeout: 130_000, maxBuffer: 2 * 1024 * 1024,
      encoding: "utf8" }, (error, stdout) => {
      if (error && (error.killed || error.signal || typeof error.code !== "number")) {
        reject(new Error("Check-in interrupted"));
        return;
      }
      try {
        const results = parseResults(stdout);
        if (error && !results.length) throw new Error();
        resolve(results);
      } catch {
        reject(new Error("Unconfirmed check-in result"));
      }
    });
  });
}

module.exports = { findMagpie, parseResults, collectMagpie };
