#!/usr/bin/env node
"use strict";

/**
 * TT-TRUST-V1 P0-B: AStudio historical cloud ledger reconciliation.
 *
 * Default mode is a read-only dry-run that prints the audit plan. `--apply`
 * requires explicit queue/state/audit paths, writes the audit record first,
 * appends only source="astudio" aggregate records, and updates the producer
 * digest state. It never touches other sources, production credentials, or
 * any database directly. Run with the tracker stopped so queue/state writes do
 * not race the live sync loop.
 */

const fs = require("node:fs");
const path = require("node:path");
const { buildAstudioReconcilePlan } = require("../src/lib/astudio-history-reconcile");

function usage() {
  return [
    "Usage: node scripts/ops/astudio-history-reconcile.cjs --cloud-snapshot <file> (--sidecar <file> | --home <dir>) [options]",
    "",
    "  --cloud-snapshot <file>  Read-only JSON export: {hourly:[...], undated:[...]} (preferred),",
    "                           or {rows:[...], astudio_undated:[...]}, or an array of hourly rows.",
    "  --sidecar <file>         Local AStudio session sidecar JSONL (or JSON array).",
    "  --home <dir>             User home containing token-tracker session sidecar (read-only).",
    "  --user-id <uuid>         Scope check for cloud export user_id.",
    "  --device-id <uuid>       Scope check for cloud export device_id.",
    "  --from <YYYY-MM-DD>      Scope check lower date bound (UTC).",
    "  --to <YYYY-MM-DD>        Scope check upper date bound (UTC).",
    "  --apply                  Enable mutation (otherwise dry-run only).",
    "  --queue <file>           queue.jsonl path (required with --apply).",
    "  --state <file>           astudio-cloud-sync-state.json path (required with --apply).",
    "  --audit-out <file>       Audit + rollback JSON output (required with --apply).",
    "",
  ].join("\n");
}

function parseArgs(argv) {
  const args = { apply: false };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--apply") { args.apply = true; continue; }
    if (token === "--help" || token === "-h") { args.help = true; continue; }
    if (!token.startsWith("--")) throw new Error(`Unknown argument: ${token}`);
    const key = token.slice(2);
    const value = argv[i + 1];
    if (value === undefined || value.startsWith("--")) throw new Error(`Missing value for ${token}`);
    i += 1;
    args[key.replaceAll("-", "_")] = value;
  }
  return args;
}

function readJsonFile(filePath) {
  const text = fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
  return JSON.parse(text);
}

function readSidecarSessions(filePath) {
  const text = fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
  let entries;
  try {
    const whole = JSON.parse(text);
    entries = Array.isArray(whole) ? whole : [whole];
  } catch {
    entries = text.split(/\r?\n/).filter((line) => line.trim()).map((line) => JSON.parse(line));
  }
  return entries
    .map((entry) => (entry && typeof entry === "object" && entry.row ? entry.row : entry))
    .filter((entry) => entry && typeof entry === "object" && String(entry.source || "").toLowerCase() === "astudio");
}

function readCloudSnapshot(filePath) {
  const parsed = readJsonFile(filePath);
  if (Array.isArray(parsed)) return { hourly: parsed, undated: [] };
  if (!parsed || typeof parsed !== "object") throw new Error("cloud snapshot must be an object or array");
  return {
    hourly: parsed.hourly || parsed.rows || [],
    undated: parsed.undated || parsed.astudio_undated || [],
  };
}

function appendJsonLines(filePath, records) {
  if (!records.length) return;
  fs.mkdirSync(path.dirname(path.resolve(filePath)), { recursive: true });
  const fd = fs.openSync(filePath, "a");
  try {
    fs.writeSync(fd, `${records.map((record) => JSON.stringify(record)).join("\n")}\n`, null, "utf8");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function writeJsonAtomic(filePath, value) {
  const resolved = path.resolve(filePath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  const tmp = `${resolved}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  fs.renameSync(tmp, resolved);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || (!args.cloud_snapshot && !args.command)) {
    process.stdout.write(usage());
    process.exitCode = args.help ? 0 : 2;
    return;
  }
  if (!args.cloud_snapshot) throw new Error("--cloud-snapshot is required");
  if (!args.sidecar && !args.home) throw new Error("either --sidecar or --home is required");
  const scope = {
    userId: args.user_id || null,
    deviceId: args.device_id || null,
    from: args.from || null,
    to: args.to || null,
  };
  let sessions;
  if (args.sidecar) {
    sessions = readSidecarSessions(args.sidecar);
  } else {
    const { readAstudioSessions } = require("../src/lib/astudio-sessions");
    const entries = await readAstudioSessions({ home: args.home });
    sessions = (Array.isArray(entries) ? entries : [])
      .map((entry) => (entry && typeof entry === "object" && entry.row ? entry.row : entry))
      .filter((entry) => entry && typeof entry === "object");
  }
  const cloud = readCloudSnapshot(args.cloud_snapshot);
  const plan = buildAstudioReconcilePlan({
    sessions,
    cloudHourly: cloud.hourly,
    cloudUndated: cloud.undated,
    scope,
  });

  if (!args.apply) {
    process.stdout.write(`${JSON.stringify({ mode: "dry-run", ...plan }, null, 2)}\n`);
    return;
  }
  for (const required of ["queue", "state", "audit_out"]) {
    if (!args[required]) throw new Error(`--${required.replaceAll("_", "-")} is required with --apply`);
  }
  const queuePath = path.resolve(args.queue);
  const statePath = path.resolve(args.state);
  const auditPath = path.resolve(args.audit_out);
  if (auditPath === queuePath || auditPath === statePath) {
    throw new Error("--audit-out must be distinct from --queue and --state");
  }
  const report = { mode: "apply", ...plan, appliedAt: new Date().toISOString() };
  writeJsonAtomic(auditPath, report);
  appendJsonLines(queuePath, plan.queueRecords);
  writeJsonAtomic(statePath, {
    version: 1,
    updated_at: new Date().toISOString(),
    dated: plan.nextProducerState.dated,
    undatedDigest: plan.nextProducerState.undatedDigest,
  });
  process.stdout.write(`${JSON.stringify({
    mode: "apply",
    runId: plan.runId,
    auditOut: auditPath,
    appended: plan.queueRecords.length,
    summary: plan.summary,
    conservation: plan.conservation,
  }, null, 2)}\n`);
}

if (require.main === module) {
  main().catch((error) => {
    process.stderr.write(`astudio-history-reconcile failed: ${error && error.message ? error.message : error}\n`);
    process.exitCode = 1;
  });
}

module.exports = { parseArgs, readSidecarSessions, readCloudSnapshot };