#!/usr/bin/env node
"use strict";

const { spawnSync, execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");

// Weight hints (measured seconds class) for LPT greedy shard balancing.
// Heavy files are distributed evenly across shards without altering test coverage.
const HEAVY_WEIGHT_PATTERNS = [
  [/^(w7-.*|w8-parity-and-triggers|self-host-backend|rollout-parser|copilot-session-store-parser)\.test\.js$/, 120],
  [/^(w5-.*|w6-.*|w9-.*|leaderboard-.*|notify-.*|init-local-runtime-reinstall|scan-roots-sync|init-spawn-error|legacy-baseurl-migration|init-uninstall|status-json-light|codex-source-scoped-cache|vite-pet-api|cline-cli)\.test\.js$/, 60],
  [/^(badge-candidate-migration-impact|migration-.*|platform-migration.*|self-host-.*|local-api-.*|sync-.*|serve-port-hint|copilot-app-parser|pglite-.*)\.test\.js$/, 35],
];

function discoverTestFiles(root = ROOT) {
  const testDir = path.join(root, "test");
  return fs.readdirSync(testDir)
    .filter((name) => name.endsWith(".test.js"))
    .sort()
    .map((name) => `test/${name}`);
}

function estimateWeight(relPath, root = ROOT) {
  const base = path.basename(relPath);
  for (const [pattern, weight] of HEAVY_WEIGHT_PATTERNS) {
    if (pattern.test(base)) return weight;
  }
  try {
    const sizeKb = Math.ceil(fs.statSync(path.join(root, relPath)).size / 1024);
    return Math.max(1, Math.min(20, sizeKb));
  } catch {
    return 1;
  }
}

function partitionTestFiles(files, totalShards, root = ROOT) {
  const shardsCount = Number(totalShards);
  if (!Number.isInteger(shardsCount) || shardsCount < 1) {
    throw new Error(`Invalid shard count: ${totalShards}`);
  }
  const buckets = Array.from({ length: shardsCount }, (_, i) => ({
    index: i + 1,
    weight: 0,
    files: [],
  }));

  const weighted = files
    .map((file) => ({ file, weight: estimateWeight(file, root) }))
    .sort((a, b) => b.weight - a.weight || a.file.localeCompare(b.file));

  for (const item of weighted) {
    buckets.sort((a, b) => a.weight - b.weight || a.index - b.index);
    buckets[0].files.push(item.file);
    buckets[0].weight += item.weight;
  }

  buckets.sort((a, b) => a.index - b.index);
  for (const b of buckets) b.files.sort();
  return buckets;
}

function parseArgs(argv) {
  let shardIndex = 1;
  let totalShards = 1;
  let runtime = process.execPath;
  let expectNodeVersion = null;
  let concurrency = 4;
  let timeoutMs = 120000;
  let dryRun = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--shard" && argv[i + 1]) {
      const m = argv[++i].match(/^(\d+)\/(\d+)$/);
      if (!m) throw new Error(`Invalid --shard format: expected index/total (e.g. 1/2)`);
      shardIndex = Number(m[1]);
      totalShards = Number(m[2]);
    } else if (arg === "--runtime" && argv[i + 1]) {
      runtime = path.resolve(ROOT, argv[++i]);
    } else if (arg === "--expect-node-version" && argv[i + 1]) {
      expectNodeVersion = argv[++i].replace(/^v/, "");
    } else if (arg === "--concurrency" && argv[i + 1]) {
      concurrency = Number(argv[++i]);
    } else if (arg === "--timeout" && argv[i + 1]) {
      timeoutMs = Number(argv[++i]);
    } else if (arg === "--dry-run") {
      dryRun = true;
    }
  }

  if (shardIndex < 1 || shardIndex > totalShards) {
    throw new Error(`Shard index ${shardIndex} out of range 1..${totalShards}`);
  }
  return { shardIndex, totalShards, runtime, expectNodeVersion, concurrency, timeoutMs, dryRun };
}

function verifyRuntimeBinary(runtimePath, expectVersion) {
  if (!fs.existsSync(runtimePath)) {
    throw new Error(`Required test runtime not found: ${runtimePath}`);
  }
  if (expectVersion) {
    const actual = execFileSync(runtimePath, ["-v"], { encoding: "utf8" }).trim().replace(/^v/, "");
    if (actual !== expectVersion) {
      throw new Error(`Runtime version mismatch at ${runtimePath}: expected v${expectVersion}, got v${actual}`);
    }
  }
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const allFiles = discoverTestFiles(ROOT);
  const buckets = partitionTestFiles(allFiles, opts.totalShards, ROOT);
  const chosen = buckets[opts.shardIndex - 1];

  console.log(`[test-shard] shard ${opts.shardIndex}/${opts.totalShards}: ${chosen.files.length}/${allFiles.length} files (estimated weight ${chosen.weight})`);
  if (opts.dryRun) {
    for (const f of chosen.files) console.log(`  - ${f}`);
    return;
  }

  verifyRuntimeBinary(opts.runtime, opts.expectNodeVersion);

  const res = spawnSync(opts.runtime, [
    "--test",
    `--test-timeout=${opts.timeoutMs}`,
    `--test-concurrency=${opts.concurrency}`,
    ...chosen.files,
  ], {
    cwd: ROOT,
    stdio: "inherit",
  });

  if (res.error) {
    console.error(`[test-shard] failed to spawn runtime: ${res.error.message}`);
    process.exit(1);
  }
  process.exit(res.status ?? 1);
}

module.exports = {
  discoverTestFiles,
  estimateWeight,
  partitionTestFiles,
  parseArgs,
  verifyRuntimeBinary,
};

if (require.main === module) main();
