"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");
const {
  discoverTestFiles,
  partitionTestFiles,
  parseArgs,
  verifyRuntimeBinary,
} = require("../scripts/test-shard.cjs");

test("partitionTestFiles covers 100% of test/*.test.js across shards with zero duplicates", () => {
  const allFiles = discoverTestFiles(ROOT);
  assert.ok(allFiles.length > 100);

  for (const totalShards of [2, 3]) {
    const shards = partitionTestFiles(allFiles, totalShards, ROOT);
    assert.equal(shards.length, totalShards);
    const seen = new Set();
    for (const shard of shards) {
      assert.ok(shard.files.length > 0);
      for (const file of shard.files) {
        assert.equal(seen.has(file), false, `duplicate file ${file} across shards`);
        seen.add(file);
      }
    }
    assert.deepEqual([...seen].sort(), [...allFiles].sort());

    const weights = shards.map((s) => s.weight);
    const maxW = Math.max(...weights);
    const minW = Math.min(...weights);
    assert.ok(minW > 0);
    assert.ok(maxW / minW <= 1.25, `shard weight imbalance too high: ${weights.join("/")}`);
  }
});

test("parseArgs validates shard bounds and runtime verification fails closed when missing", () => {
  const parsed = parseArgs(["--shard", "2/2", "--runtime", "TokenTrackerWin/publish/EmbeddedServer/node.exe", "--expect-node-version", "v22.22.2"]);
  assert.equal(parsed.shardIndex, 2);
  assert.equal(parsed.totalShards, 2);
  assert.equal(parsed.expectNodeVersion, "22.22.2");

  assert.throws(() => parseArgs(["--shard", "3/2"]), /out of range/);
  assert.throws(() => verifyRuntimeBinary(path.join(ROOT, "nonexistent-node-binary.exe"), "22.22.2"), /not found/);
});
