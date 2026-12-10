#!/usr/bin/env node
/* eslint-disable no-console */

// Offline session-index shadow verifier. Writes only the session shadow file
// and an optional explicitly requested report. It never calls the provider
// session scanners, rebuilds the sidecar, or serves the production API.

const os = require("node:os");
const path = require("node:path");
const fs = require("node:fs");
const cp = require("node:child_process");
const { performance } = require("node:perf_hooks");

const { loadReadModel, defaultReadModelPath } = require("../src/lib/usage-read-model");
const {
  SESSION_INDEX_VERSION,
  defaultSessionIndexPath,
  buildSessionIndexShadow,
  loadSessionIndex,
  compareSessionProjections,
} = require("../src/lib/session-index-shadow");
const {
  listSessionsForBrowser,
  projectMergedSessionIndex,
} = require("../src/lib/session-analytics");

function parseArgs(argv) {
  const home = os.homedir();
  const options = {
    home,
    sidecar: null,
    queueModel: null,
    index: null,
    from: "",
    to: "",
    tz: "Asia/Hong_Kong",
    offset: null,
    report: "",
    json: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = () => {
      if (i + 1 >= argv.length) throw new Error(`missing value for ${arg}`);
      return argv[++i];
    };
    if (arg === "--home") options.home = path.resolve(value());
    else if (arg === "--sidecar") options.sidecar = path.resolve(value());
    else if (arg === "--queue-model") options.queueModel = path.resolve(value());
    else if (arg === "--index") options.index = path.resolve(value());
    else if (arg === "--from") options.from = value();
    else if (arg === "--to") options.to = value();
    else if (arg === "--tz") options.tz = value();
    else if (arg === "--tz-offset-minutes") options.offset = Number(value());
    else if (arg === "--report") options.report = path.resolve(value());
    else if (arg === "--json") options.json = true;
    else if (arg === "--help" || arg === "-h") options.help = true;
    else throw new Error(`unknown argument: ${arg}`);
  }
  if (options.offset != null && !Number.isFinite(options.offset)) throw new Error("--tz-offset-minutes must be numeric");
  options.sidecar ||= path.join(options.home, ".tokentracker", "tracker", "session.queue.jsonl");
  options.queueModel ||= defaultReadModelPath(options.home);
  options.index ||= defaultSessionIndexPath(options.home);
  return options;
}

function help() {
  console.log(`Usage: node scripts/session-index-shadow.cjs [options]

  --home <dir>             sandbox/home root (default: current user's home)
  --sidecar <path>         session.queue.jsonl
  --queue-model <path>     verified read-model shadow-v1.json (Qoder pool)
  --index <path>           output session index
  --from YYYY-MM-DD        first local day
  --to YYYY-MM-DD          last local day
  --tz <IANA zone>         day timezone (default Asia/Hong_Kong)
  --tz-offset-minutes N    fixed offset instead of timezone
  --report <path>          write a sanitized JSON report
  --json                   print the sanitized JSON result
`);
}

function publicDiff(diff) {
  return {
    hashPrefix: typeof diff.hash === "string" ? diff.hash.slice(0, 12) : null,
    field: diff.field,
    fields: diff.fields,
    // Values may include local paths/titles; only numeric/boolean counts are
    // safe to retain in a console report.
    differences: (diff.diffs || []).slice(0, 10).map((entry) => ({
      field: entry.field,
      actualType: Array.isArray(entry.actual) ? "array" : typeof entry.actual,
      expectedType: Array.isArray(entry.expected) ? "array" : typeof entry.expected,
    })),
  };
}

function sanitizeComparison(comparison) {
  return {
    ok: comparison.ok,
    actualCount: comparison.actualCount,
    expectedCount: comparison.expectedCount,
    missingCount: comparison.missingCount,
    extraCount: comparison.extraCount,
    changedCount: comparison.changedCount,
    missingPrefixes: comparison.missing.slice(0, 20).map((hash) => String(hash).slice(0, 12)),
    extraPrefixes: comparison.extra.slice(0, 20).map((hash) => String(hash).slice(0, 12)),
    changed: comparison.changed.slice(0, 20).map(publicDiff),
  };
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    help();
    return;
  }
  const query = {
    from: options.from,
    to: options.to,
    timeZone: options.tz,
    offsetMinutes: options.offset,
  };

  const queueStart = performance.now();
  const queueModel = await loadReadModel(options.queueModel);
  const queueMs = performance.now() - queueStart;

  const buildStart = performance.now();
  const built = await buildSessionIndexShadow({
    sidecarPath: options.sidecar,
    indexPath: options.index,
    queueModel,
    home: options.home,
  });
  const buildMs = performance.now() - buildStart;

  const loadStart = performance.now();
  const loaded = await loadSessionIndex(options.index);
  const loadMs = performance.now() - loadStart;

  const directStart = performance.now();
  const direct = listSessionsForBrowser(built.fragmentRows, query);
  const directMs = performance.now() - directStart;
  const replayStart = performance.now();
  const replayed = projectMergedSessionIndex(loaded.sessions, query);
  const replayMs = performance.now() - replayStart;
  const comparison = compareSessionProjections(replayed, direct);

  let commit = null;
  let dirty = null;
  try {
    const cwd = path.join(__dirname, "..");
    commit = cp.execFileSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    dirty = cp.execFileSync("git", ["status", "--porcelain"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim().length > 0;
  } catch { /* source archive without git metadata */ }
  const result = {
    generatedAt: new Date().toISOString(),
    commit,
    dirty,
    window: { from: options.from || null, to: options.to || null, timeZone: options.tz, offsetMinutes: options.offset },
    version: SESSION_INDEX_VERSION,
    // Deliberately no absolute paths, raw session ids, titles or project refs.
    privacy: { rawSessionIds: false, paths: false, titles: false },
    queueModel: {
      generatedAt: queueModel.payload.generatedAt,
      rows: queueModel.rows.size,
      loadMs: Math.round(queueMs),
    },
    build: {
      fragments: built.fragments,
      mergedSessions: built.mergedSessions,
      legacyRows: built.legacyRows,
      malformed: built.malformed,
      qoderEstimateRows: built.qoderEstimateRows,
      bytes: built.bytes,
      warnings: built.warnings,
      ms: Math.round(buildMs),
    },
    load: { ms: Math.round(loadMs), sessions: loaded.sessions.length },
    projection: { directMs: Math.round(directMs), replayMs: Math.round(replayMs) },
    comparison: sanitizeComparison(comparison),
    httpComparison: { status: "pending", reason: "not requested in this offline stage" },
  };

  if (options.report) {
    fs.mkdirSync(path.dirname(options.report), { recursive: true });
    fs.writeFileSync(options.report, `${JSON.stringify(result, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  }
  if (options.json) console.log(JSON.stringify(result, null, 2));
  else {
    console.log(`session-index shadow: fragments=${built.fragments} merged=${built.mergedSessions} `
      + `legacy=${built.legacyRows} qoderRows=${built.qoderEstimateRows} bytes=${built.bytes}`);
    console.log(`timing: build=${result.build.ms}ms load=${result.load.ms}ms direct=${result.projection.directMs}ms replay=${result.projection.replayMs}ms`);
    console.log(`compare: ok=${comparison.ok} actual=${comparison.actualCount} expected=${comparison.expectedCount} `
      + `missing=${comparison.missingCount} extra=${comparison.extraCount} changed=${comparison.changedCount}`);
    for (const diff of result.comparison.changed.slice(0, 10)) {
      console.log(`  CHANGED ${diff.hashPrefix} ${diff.field} (${(diff.fields || []).slice(0, 5).join(", ")})`);
    }
    for (const warning of built.warnings) console.log(`  WARN ${warning}`);
  }
  if (!comparison.ok) process.exitCode = 2;
}

main().catch((error) => {
  console.error(`session-index shadow failed [${error?.code || "ERROR"}]: ${error.message}`);
  process.exitCode = 1;
});
