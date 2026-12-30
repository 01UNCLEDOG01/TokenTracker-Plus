"use strict";

const fs = require("node:fs");
const { buildSessionAnalytics, summarizeSessions, sessionsToCsv } = require("../lib/session-analytics");
const { buildGitOutcomes } = require("../lib/git-outcomes");

function option(args, name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] || "" : "";
}

async function cmdSessions(args = []) {
  const format = option(args, "--format") || (args.includes("--csv") ? "csv" : "json");
  const out = option(args, "--out");
  const sessions = await buildSessionAnalytics({ force: args.includes("--refresh") });
  // --warm only rebuilds the on-disk session sidecar. serve.js spawns this in a
  // child process so the server's event loop stays free during the restart
  // window; serializing the full summary/CSV here would waste the child's CPU
  // and produce output nobody reads.
  if (args.includes("--warm")) return;
  if (!args.includes("--no-git")) await buildGitOutcomes(sessions);
  const summary = summarizeSessions(sessions, { from: option(args, "--from"), to: option(args, "--to") });
  const content = format === "csv"
    ? sessionsToCsv(summary.sessions, { includePrecision: args.includes("--include-precision") })
    : `${JSON.stringify(summary, null, 2)}\n`;
  if (out) {
    fs.writeFileSync(out, content, { encoding: "utf8", mode: 0o600 });
    process.stdout.write(`${out}\n`);
  } else {
    process.stdout.write(content);
  }
}

module.exports = { cmdSessions };
