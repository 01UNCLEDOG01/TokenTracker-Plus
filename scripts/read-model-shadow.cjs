#!/usr/bin/env node
/* eslint-disable no-console */

// Shadow verifier for the P1 usage read model. It never touches local-api or
// Supabase; it only folds the local queue into a compact shadow file and
// compares the result back to the queue. Safe to run while the app is open.

const os = require("node:os");
const path = require("node:path");
const { performance } = require("node:perf_hooks");

const {
  buildReadModel,
  loadReadModel,
  verifyReadModel,
  defaultReadModelPath,
} = require("../src/lib/usage-read-model");

function parseArgs(argv) {
  const options = {
    queuePath: path.join(os.homedir(), ".tokentracker", "tracker", "queue.jsonl"),
    modelPath: defaultReadModelPath(),
    mode: "build-verify",
    json: false,
    allowUnstable: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--queue") options.queuePath = argv[++i];
    else if (arg === "--model") options.modelPath = argv[++i];
    else if (arg === "--verify-only") options.mode = "verify";
    else if (arg === "--load-only") options.mode = "load";
    else if (arg === "--allow-unstable") options.allowUnstable = true;
    else if (arg === "--json") options.json = true;
    else if (arg === "--help" || arg === "-h") options.mode = "help";
    else throw new Error(`unknown argument: ${arg}`);
  }
  return options;
}

function printHelp() {
  console.log(`Usage: node scripts/read-model-shadow.cjs [options]

  --queue <path>       queue.jsonl (default: ~/.tokentracker/tracker/queue.jsonl)
  --model <path>       shadow file (default: ~/.tokentracker/tracker/read-model/shadow-v1.json)
  --verify-only        load the shadow file and verify it against the queue
  --load-only          only load+checksum the shadow file (cold-start probe)
  --allow-unstable     publish even if the queue changes during the build
  --json               print a JSON result
`);
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.mode === "help") {
    printHelp();
    return;
  }

  const result = { queuePath: options.queuePath, modelPath: options.modelPath };
  let buildMs = null;
  if (options.mode === "build-verify") {
    const start = performance.now();
    const built = await buildReadModel({
      queuePath: options.queuePath,
      modelPath: options.modelPath,
      allowUnstable: options.allowUnstable,
    });
    buildMs = performance.now() - start;
    result.build = { ms: buildMs, rows: built.rows, bytes: built.bytes, counts: built.counts };
  }

  const loadStart = performance.now();
  const loaded = await loadReadModel(options.modelPath);
  result.load = { ms: performance.now() - loadStart, rows: loaded.rows.size };
  result.load.generatedAt = loaded.payload.generatedAt;

  if (options.mode !== "load") {
    const verifyStart = performance.now();
    const verification = await verifyReadModel({
      queuePath: options.queuePath,
      modelPath: options.modelPath,
    });
    result.verify = { ...verification, ms: performance.now() - verifyStart };
  }

  if (options.json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  const parts = [
    `rows=${result.verify?.queueRows ?? result.load.rows}`,
    `model=${result.modelPath}`,
  ];
  if (buildMs != null) parts.push(`build=${buildMs.toFixed(0)}ms`);
  parts.push(`load=${result.load.ms.toFixed(0)}ms`);
  if (result.verify) {
    parts.push(`verify=${result.verify.ms.toFixed(0)}ms`);
    const diffCount = result.verify.missingCount + result.verify.extraCount + result.verify.changedCount;
    parts.push(`diffs=${diffCount}`);
  }
  console.log(`read-model shadow: ${parts.join(" ")}`);
  if (result.verify && !result.verify.ok) {
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(`read-model shadow failed: ${error.message}`);
  process.exitCode = 1;
});
