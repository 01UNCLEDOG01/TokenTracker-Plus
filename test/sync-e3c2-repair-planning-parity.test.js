"use strict";

// E3-C follow-up C5 parity: repair-planning helpers vs frozen first-stage candidate.
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const Module = require("node:module");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const ROOT = path.resolve(__dirname, "..");
const BASELINE_SHA = "672df1656c7cb5404e35986fcdf59a1302f3a67a";
const REQUIRE_BASELINE = process.env.TOKENTRACKER_E3C2_REQUIRE_BASELINE === "1";
const planning = require("../src/lib/sync/repair-planning");
const codexScan = require("../src/lib/sync/codex-scan");

const NAMES = [
  "codexLegacyUnknownHours", "planCodexLegacyUnknownRetractions", "isCodexHistoryCovered",
  "zcodeHourStartMs", "zcodeHourFromMainBucketKey", "zcodeHourFromProjectBucketKey",
  "zcodeHourFromGroupQueuedKey", "zcodePreserveBeforeMsFromFloor", "zcodeHourIsPreWindow",
  "zcodeTotalsDominate", "zcodeRowTotals",
  "codebuddyZeroUsageRow", "codebuddyUsageRowKey", "isWorkbuddyFamilySource", "isWorkbuddyFamilyBucketKey",
  "buildGrokRepairRowsFromSnapshots", "serializeGrokRepairRow",
  "readCodexFileSnapshot", "sameCodexFileSnapshot", "validateCodexRebuildFileSnapshots",
  "scanCodexUsageLineages", "scanForForkedCodexRollout", "scanForInterleavedCodexUsage",
  "projectUsageKeysFromQueuePath", "countMalformedCodexProjectQueueRows",
];

const parityStats = { passed: 0, dualPassed: 0, mode: "uninitialized" };
let baselineCache;
function loadBaseline() {
  try {
    execFileSync("git", ["cat-file", "-e", `${BASELINE_SHA}:src/commands/sync.js`], { cwd: ROOT, stdio: "ignore" });
  } catch {
    if (REQUIRE_BASELINE) throw new Error(`TOKENTRACKER_E3C2_REQUIRE_BASELINE=1: baseline ${BASELINE_SHA} unavailable`);
    parityStats.mode = "contract-only (shallow git clone)";
    return null;
  }
  const snapDir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-e3c2-snap-"));
  process.once("exit", () => { try { fs.rmSync(snapDir, { recursive: true, force: true }); } catch {} });
  const archive = execFileSync("git", ["archive", "--format=tar", BASELINE_SHA, "src", "package.json"], { cwd: ROOT, maxBuffer: 64 * 1024 * 1024 });
  execFileSync("tar", ["-xf", "-", "-C", snapDir], { input: archive });
  fs.symlinkSync(path.join(ROOT, "node_modules"), path.join(snapDir, "node_modules"), process.platform === "win32" ? "junction" : "dir");
  const probePath = path.join(snapDir, "src", "commands", "__e3c2_probe.js");
  fs.writeFileSync(probePath, fs.readFileSync(path.join(snapDir, "src", "commands", "sync.js"), "utf8") +
    `\nmodule.exports.__e3c2 = { ${NAMES.join(", ")} };\n`, "utf8");
  const internal = require(probePath).__e3c2;
  parityStats.mode = "dual-run-isolated-frozen-snapshot";
  return internal;
}

function compare(name, fn, mod = planning) {
  return async (t) => {
    const base = baselineCache === undefined ? (baselineCache = loadBaseline()) : baselineCache;
    const current = await fn(mod);
    parityStats.passed += 1;
    if (base) {
      const expected = await fn(base);
      assert.deepStrictEqual(current, expected, `baseline mismatch: ${name}`);
      parityStats.dualPassed += 1;
      t.diagnostic(`case=${name} mode=${parityStats.mode}`);
    }
  };
}

const sortedSet = (s) => [...s].sort();
const mapToObj = (m) => Object.fromEntries(m instanceof Map ? [...m.entries()] : []);

test("C5 codex legacy unknown hours + retraction planning", compare("codex-unknown-plan", (p) => {
  const hourly = {
    buckets: {
      "codex|unknown|2026-01-01T00:00:00Z": { totals: { total_tokens: 10 } },
      "codex|m|2026-01-01T00:00:00Z": { totals: { total_tokens: 10 } },
      "codex|unknown|2026-01-02T00:00:00Z": { totals: { total_tokens: 5 } },
      "codex|m|2026-01-02T00:00:00Z": { totals: { total_tokens: 1 } },
      "codex|unknown|2026-01-03T00:00:00Z": { totals: { total_tokens: 3 } },
      "codex|m|2026-01-03T00:00:00Z": { totals: { total_tokens: 1 } },
    },
  };
  const legacyHours = p.codexLegacyUnknownHours(hourly);
  const rowsByHour = new Map([
    ["2026-01-01T00:00:00Z", new Map([["unknown", { total_tokens: 10, input_tokens: 8 }], ["m", { total_tokens: 10, input_tokens: 8 }]])],
    ["2026-01-02T00:00:00Z", new Map([["unknown", { total_tokens: 5, input_tokens: 5 }], ["a", { total_tokens: 3, input_tokens: 3 }], ["b", { total_tokens: 2, input_tokens: 2 }]])],
    ["2026-01-03T00:00:00Z", new Map([["unknown", { total_tokens: 3, input_tokens: 3 }], ["m", { total_tokens: 1, input_tokens: 1 }]])],
  ]);
  return {
    legacy: sortedSet(legacyHours),
    empty: sortedSet(p.codexLegacyUnknownHours({})),
    plan: p.planCodexLegacyUnknownRetractions(legacyHours, rowsByHour),
  };
}));

test("C5 codex history coverage and zcode hour helpers", compare("codex-history-zcode-hours", (p) => ({
  coveredEmpty: p.isCodexHistoryCovered({}, []),
  coveredFiles: p.isCodexHistoryCovered({ files: { "C:/tmp/x.jsonl": {} } }, [{ path: "C:/tmp/x.jsonl" }]),
  zcode: {
    ms: [p.zcodeHourStartMs("2026-01-01T00:30:00Z"), p.zcodeHourStartMs("bad"), p.zcodeHourStartMs("")],
    main: [p.zcodeHourFromMainBucketKey("zcode|m|2026-01-01T00:30:00Z"), p.zcodeHourFromMainBucketKey("x|m|h"), p.zcodeHourFromMainBucketKey(null)],
    project: [p.zcodeHourFromProjectBucketKey("proj|zcode|2026-01-01T00:30:00Z"), p.zcodeHourFromProjectBucketKey("proj|other|h")],
    group: [p.zcodeHourFromGroupQueuedKey("zcode|2026-01-01T00:30:00Z"), p.zcodeHourFromGroupQueuedKey("zcode|")],
    preserveBefore: [p.zcodePreserveBeforeMsFromFloor(1767225600000), p.zcodePreserveBeforeMsFromFloor(null)],
    preWindow: [p.zcodeHourIsPreWindow("2026-01-01T00:00:00Z", 1767225600000), p.zcodeHourIsPreWindow("bad", 1), p.zcodeHourIsPreWindow("2026-01-01T00:00:00Z", NaN)],
    totals: p.zcodeRowTotals({ input_tokens: "1", output_tokens: 2, cached_input_tokens: 3, cache_creation_input_tokens: 4, reasoning_output_tokens: 5, total_tokens: 15 }),
    dominate1: p.zcodeTotalsDominate({ input_tokens: 2, output_tokens: 1 }, { input_tokens: 1, output_tokens: 1 }),
    dominate2: p.zcodeTotalsDominate({ input_tokens: 1, output_tokens: 1 }, { input_tokens: 2, output_tokens: 1 }),
  },
})));

test("C5 workbuddy/codebuddy family helpers", compare("workbuddy-codebuddy", (p) => ({
  zero: p.codebuddyZeroUsageRow("model-x", "2026-01-01T00:00:00Z"),
  key: [p.codebuddyUsageRowKey({ source: " codebuddy ", model: "m", hour_start: "h" }), p.codebuddyUsageRowKey({})],
  family: [p.isWorkbuddyFamilySource("WorkBuddy"), p.isWorkbuddyFamilySource("codebuddy"), p.isWorkbuddyFamilySource("claude")],
  bucket: [p.isWorkbuddyFamilyBucketKey("workbuddy|m|h"), p.isWorkbuddyFamilyBucketKey("codebuddy|m|h"), p.isWorkbuddyFamilyBucketKey("claude|m|h")],
})));

test("C5 Grok repair row builders", compare("grok-repair-rows", (p) => {
  const rows = p.buildGrokRepairRowsFromSnapshots({
    s1: { totalTokens: 1001, conversationCount: 3, model: " grok ", lastEventTimestamp: 1700000000 },
    s2: { totalTokens: 0, conversationCount: 1, model: "grok", updatedAt: "2026-01-01T00:00:00Z" },
    s3: { totalTokens: 50, conversationCount: 1, model: "grok-build", updatedAt: "2026-01-01T00:00:00Z" },
  });
  return {
    rows,
    serialized: rows.map((r) => p.serializeGrokRepairRow(r)),
    empty: p.buildGrokRepairRowsFromSnapshots(null),
  };
}));

test("C6 Codex rollout scan and snapshot helpers", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-e3c2-scan-"));
  try {
    const rollout = path.join(dir, "rollout-2026-01-01-test.jsonl");
    fs.writeFileSync(rollout, '{"type":"session_meta","payload":{"forked_from_id":"parent-1"}}\n');
    const empty = path.join(dir, "empty.jsonl");
    fs.writeFileSync(empty, "");
    const missing = path.join(dir, "missing.jsonl");
    await compare("codex-scan-snapshots", async (p) => {
      const snap = await p.readCodexFileSnapshot(empty);
      return {
        same: [
          p.sameCodexFileSnapshot(snap, { ...snap }),
          p.sameCodexFileSnapshot(snap, { ...snap, size: snap.size + 1 }),
          p.sameCodexFileSnapshot(null, snap),
        ],
        validateEmpty: await p.validateCodexRebuildFileSnapshots({}, new Map()),
        validateMissing: await p.validateCodexRebuildFileSnapshots({}, new Map([[missing, snap]])),
        forkHit: await p.scanForForkedCodexRollout([rollout]),
        forkMissing: await p.scanForForkedCodexRollout([missing]),
        interleavedEmpty: await p.scanForInterleavedCodexUsage([]),
        lineageEmpty: await p.scanCodexUsageLineages(empty),
        lineageMissing: await p.scanCodexUsageLineages(missing),
      };
    }, codexScan)(t);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("C6 Codex project queue scan helpers", compare("codex-queue-scan", async (p) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-e3c2-qscan-"));
  try {
    const queue = path.join(dir, "queue.jsonl");
    const rows = [
      { source: "codex", project_key: "C:/proj", hour_start: "2026-01-01T00:00:00Z", total_tokens: 1 },
      { source: "codex", hour_start: "2026-01-01T00:00:00Z", total_tokens: 2 },
      { source: "claude", project_key: "C:/proj", hour_start: "2026-01-01T00:00:00Z", total_tokens: 3 },
    ];
    fs.writeFileSync(queue, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
    return {
      codexKeys: await p.projectUsageKeysFromQueuePath(queue, "codex"),
      claudeKeys: await p.projectUsageKeysFromQueuePath(queue, "claude"),
      missingKeys: await p.projectUsageKeysFromQueuePath(path.join(dir, "missing.jsonl"), "codex"),
      malformed: await p.countMalformedCodexProjectQueueRows(queue),
      malformedMissing: await p.countMalformedCodexProjectQueueRows(path.join(dir, "missing.jsonl")),
    };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, codexScan));

test("C5 baseline accounting", (t) => {
  const expected = 6;
  t.diagnostic(`mode=${parityStats.mode} contract=${parityStats.passed}/${expected} dualRunBaseline=${parityStats.dualPassed}/${expected}`);
  assert.equal(parityStats.passed, expected);
  if (REQUIRE_BASELINE) assert.equal(parityStats.dualPassed, expected);
});
