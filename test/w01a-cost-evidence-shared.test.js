"use strict";

// TT-OAI-V5 R3 W01-A: one shared cost-evidence row set for both chains.
//
// Frozen queue on this machine 2026-12-21 (5,389,242 bytes):
//   upload chain (old, raw lines)  1,851 codex lines -> 26,400,377,050 sample tokens
//     -> $7,526.462662 / $0.5525884354 per M
//   dashboard chain (folded)       1,547 codex rows  -> 23,930,758,714 sample tokens
//     -> $7,464.688332 / $0.5480530006 per M
//   Δ $61.77433052728338 (0.821% of chain A), caused 100% by 78 fold keys
//   carrying 304 stale cumulative revisions of the same hour bucket.
//
// This file pins the shared contract so the two chains cannot fork again:
//   * the whitelist is codex / trae / trae-cn only (openai output never feeds back)
//   * the TRAE double-count guard drops a `trae` row only when a positive
//     `trae-cn` row exists for the same model inside [H, H+1h)
//   * readCostEvidenceRows folds duplicate hour keys (newest revision wins)
//   * the uploader's loadCostEvidenceRows and the dashboard path resolve to the
//     same rows
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const ROOT = path.resolve(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

const {
  COST_EVIDENCE_SOURCES,
  isCostEvidenceSource,
  applyTraeDoubleCountGuard,
  readCostEvidenceRows,
} = require("../src/lib/cost-evidence");
const { loadCostEvidenceRows } = require("../src/lib/sync/openai-supplement-cloud");

function queueRow(source, model, hour, totalTokens, extra = {}) {
  return {
    source,
    model,
    hour_start: hour,
    input_tokens: Math.max(0, totalTokens - 10),
    cached_input_tokens: 0,
    cache_creation_input_tokens: 0,
    output_tokens: 10,
    reasoning_output_tokens: 0,
    total_tokens: totalTokens,
    billable_total_tokens: totalTokens,
    conversation_count: 1,
    total_cost_usd: 0,
    ...extra,
  };
}

test("W01-A whitelist: only codex / trae / trae-cn carry cost evidence", () => {
  assert.deepEqual([...COST_EVIDENCE_SOURCES].sort(), ["codex", "trae", "trae-cn"]);
  assert.equal(isCostEvidenceSource({ source: "codex" }), true);
  assert.equal(isCostEvidenceSource({ source: "Trae-CN" }), true);
  assert.equal(isCostEvidenceSource({ source: "openai" }), false, "the estimator's own output must not feed back");
  assert.equal(isCostEvidenceSource({ source: "claude" }), false);
  assert.equal(isCostEvidenceSource({ source: "trae-cn2" }), false);
  assert.equal(isCostEvidenceSource(null), false);
});

test("W01-A TRAE guard: same model inside [H, H+1h) with a positive trae-cn row is a copy; trae-only hours stay", () => {
  const H = "2026-07-17T02:00:00.000Z";
  const rows = [
    queueRow("trae", "kimi-k2.7-code", H, 1000), // copy of trae-cn below
    queueRow("trae-cn", "kimi-k2.7-code", H, 1000),
    queueRow("trae", "deepseek-v4-flash", H, 500), // trae-only → kept
    queueRow("trae", "glm-5.2", "2026-07-17T04:00:00.000Z", 400), // 30-min tolerance: trae-cn at +30min
    queueRow("trae-cn", "glm-5.2", "2026-07-17T04:30:00.000Z", 400),
    queueRow("trae", "GLM-5.2", "2026-07-17T05:00:00.000Z", 600), // case-insensitive model match
    queueRow("trae-cn", "glm-5.2", "2026-07-17T05:00:00.000Z", 600),
    queueRow("trae", "kimi-k2.7-code", "2026-07-17T06:00:00.000Z", 0), // zero-token row is never dropped
    queueRow("trae-cn", "kimi-k2.7-code", "2026-07-17T06:00:00.000Z", 0), // zero-token trae-cn is not evidence of overlap
  ];
  const kept = applyTraeDoubleCountGuard(rows);
  const keyOf = (r) => `${r.source}|${r.model}|${r.hour_start}`;
  assert.deepEqual(kept.map(keyOf), [
    "trae-cn|kimi-k2.7-code|2026-07-17T02:00:00.000Z",
    "trae|deepseek-v4-flash|2026-07-17T02:00:00.000Z",
    "trae-cn|glm-5.2|2026-07-17T04:30:00.000Z",
    "trae-cn|glm-5.2|2026-07-17T05:00:00.000Z",
    "trae|kimi-k2.7-code|2026-07-17T06:00:00.000Z",
    "trae-cn|kimi-k2.7-code|2026-07-17T06:00:00.000Z",
  ]);
});

test("W01-A shared evidence: folded newest revision wins and both chains read the same rows", async () => {
  const tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), "tt-w01a-evidence-"));
  const queuePath = path.join(tmp, "queue.jsonl");
  const hour = "2026-12-11T15:00:00.000Z";
  try {
    const lines = [
      // The same codex hour bucket appended three times as a cumulative snapshot
      // (growing 50,201 -> 120,000 -> 32,661,846, mirroring the frozen queue).
      queueRow("codex", "gpt-6.2-sol", hour, 50201),
      queueRow("codex", "gpt-6.2-sol", hour, 120000),
      queueRow("codex", "gpt-6.2-sol", hour, 32661846),
      // A second, single-revision codex bucket.
      queueRow("codex", "gpt-6.2-sol", "2026-12-11T16:00:00.000Z", 900000),
      // TRAE overlap: trae row is a copy of trae-cn and must not enter evidence.
      queueRow("trae", "kimi-k2.7-code", "2026-07-17T02:00:00.000Z", 7000),
      queueRow("trae-cn", "kimi-k2.7-code", "2026-07-17T02:00:00.000Z", 7000),
      // TRAE-only row survives.
      queueRow("trae", "deepseek-v4-flash", "2026-07-17T05:00:00.000Z", 800),
      // Non-evidence sources are excluded from the shared set.
      queueRow("openai", "OpenAI", "2026-12-10T01:00:00.000Z", 1000000),
      queueRow("claude", "claude-sonnet-4-5", "2026-12-10T02:00:00.000Z", 600000),
    ];
    await fs.promises.writeFile(queuePath, lines.map((r) => JSON.stringify(r)).join("\n") + "\n");

    const shared = await readCostEvidenceRows(queuePath);
    const uploader = await loadCostEvidenceRows(queuePath);

    // Both chains are literally the same row set.
    assert.deepEqual(uploader, shared);

    const codex = shared.filter((r) => r.source === "codex");
    assert.equal(codex.length, 2, "three raw codex lines fold to one bucket + one single bucket");
    const folded = codex.find((r) => r.hour_start === hour);
    assert.equal(Number(folded.total_tokens), 32661846, "the newest revision of the bucket wins, not the sum of revisions");
    const rawSum = lines
      .filter((r) => r.source === "codex" && r.hour_start === hour)
      .reduce((sum, r) => sum + r.total_tokens, 0);
    assert.equal(rawSum, 50201 + 120000 + 32661846, "raw sum would have added two stale revisions");

    const trae = shared.filter((r) => r.source === "trae");
    assert.deepEqual(trae.map((r) => `${r.model}|${r.total_tokens}`), ["deepseek-v4-flash|800"]);
    assert.equal(shared.some((r) => r.source === "openai" || r.source === "claude"), false);
  } finally {
    await fs.promises.rm(tmp, { recursive: true, force: true });
  }
});

test("W01-A wiring: local-api uses the shared guard and the uploader delegates to cost-evidence", () => {
  const localApi = read("src/lib/local-api.js");
  assert.match(localApi, /require\("\.\/cost-evidence"\)/);
  assert.match(localApi, /applyTraeDoubleCountGuard\(allRows\)/);
  assert.doesNotMatch(localApi, /function applyTraeDoubleCountGuard\(/, "the inline copy must stay gone — one guard, one place");
  const uploader = read("src/lib/sync/openai-supplement-cloud.js");
  assert.match(uploader, /const \{ readCostEvidenceRows \} = require\('\.\.\/cost-evidence'\);/);
  assert.match(uploader, /async function loadCostEvidenceRows\(queuePath\)\s*\{\s*const \{ readCostEvidenceRows \} = require\('\.\.\/cost-evidence'\);\s*return readCostEvidenceRows\(queuePath\);/);
  assert.doesNotMatch(uploader, /function loadCostEvidenceRows\(queuePath\)\s*\{[\s\S]{0,400}readFileSync\(queuePath/, "the uploader must not read raw queue lines again");
});