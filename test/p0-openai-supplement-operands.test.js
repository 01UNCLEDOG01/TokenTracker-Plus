"use strict";

/**
 * TT-OAI-V5 P0 independent-review fixes (2026-12-21).
 *
 * 1. Zero-supplement day operand row: a device whose local overlap covers the
 *    whole official bucket uploads supplement 0, but the cloud needs its
 *    overlap to compute `official − Σ overlaps` for the space. Such days now
 *    emit a zero-token row carrying the operands.
 * 2. Tombstones keep the last emitted operands from the state file instead of
 *    falling back to 0/0 (which used to zero a same-space day still in force).
 * 3. `tracker wrapped` (CLI) skips the `source='openai'` upload projection like
 *    the dashboard /wrapped endpoint does.
 */

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const { buildSupplementScope } = require("../src/lib/official-account/supplement-scope");
const {
  buildOpenAiSupplementRows,
  persistOpenAiSupplementCloudRows,
} = require("../src/lib/sync/openai-supplement-cloud");

const SPACE = "cfbe4dbca6a2e64c";

function view(days) {
  return {
    status: "computed",
    workspace_scope_key: "ws-test",
    observed_scope_hash: SPACE,
    official_window: { from: days[0].date, to: days[days.length - 1].date },
    days: days.map((d) => ({
      date: d.date,
      official_tokens: String(d.official),
      local_overlap_tokens: String(d.overlap),
      supplement_tokens: String(Math.max(0, d.official - d.overlap)),
    })),
  };
}

test("zero-supplement day with overlap keeps operands and emits a zero-token operand row", () => {
  const scope = buildSupplementScope(view([
    { date: "2026-12-10", official: 1000, overlap: 1000 }, // supplement 0, overlap 1000
    { date: "2026-12-11", official: 1000, overlap: 400 },  // supplement 600
  ]));
  assert.equal(scope.officialDays.get("2026-12-10"), 1000n);
  assert.equal(scope.overlapDays.get("2026-12-10"), 1000n);
  assert.equal(scope.days.has("2026-12-10"), false, "zero-supplement day stays out of local totals");
  assert.equal(scope.days.get("2026-12-11"), 600n);

  const rows = buildOpenAiSupplementRows({ supplementScope: scope, costPlan: null });
  assert.equal(rows.length, 2);
  const zero = rows.find((r) => r.hour_start.startsWith("2026-12-10"));
  assert.equal(zero.total_tokens, 0);
  assert.equal(zero.total_cost_usd, 0);
  assert.equal(zero.official_space_hash, SPACE);
  assert.equal(zero.official_day_tokens, 1000);
  assert.equal(zero.official_overlap_tokens, 1000);
  const positive = rows.find((r) => r.hour_start.startsWith("2026-12-11"));
  assert.equal(positive.total_tokens, 600);
  assert.equal(positive.official_day_tokens, 1000);
  assert.equal(positive.official_overlap_tokens, 400);
});

test("an all-overlap window (supplement 0 on every day) still yields operand rows", () => {
  const scope = buildSupplementScope(view([
    { date: "2026-12-10", official: 1000, overlap: 1000 },
    { date: "2026-12-11", official: 500, overlap: 500 },
  ]));
  assert.ok(scope, "operand-only scope must not be dropped as null");
  assert.equal(scope.days.size, 0);
  assert.equal(scope.total, 0n);
  const rows = buildOpenAiSupplementRows({ supplementScope: scope, costPlan: null });
  assert.equal(rows.length, 2);
  assert.ok(rows.every((r) => r.total_tokens === 0 && r.total_cost_usd === 0));
  assert.deepEqual(rows.map((r) => r.official_overlap_tokens), [1000, 500]);
});

test("persist emits the operand row once, then tombstones it with its last operands", async () => {
  const tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), "tt-p0-operands-"));
  try {
    const queuePath = path.join(tmp, "queue.jsonl");
    const statePath = path.join(tmp, "state.json");
    const first = buildSupplementScope(view([
      { date: "2026-12-10", official: 1000, overlap: 1000 },
      { date: "2026-12-11", official: 1000, overlap: 400 },
    ]));
    const r1 = await persistOpenAiSupplementCloudRows({ queuePath, statePath, supplementScope: first, costPlan: null });
    assert.equal(r1.appended, 2);
    const lines1 = (await fs.promises.readFile(queuePath, "utf8")).trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(lines1.length, 2);
    assert.ok(lines1.some((r) => r.total_tokens === 0 && r.official_overlap_tokens === 1000));

    // Same scope again: nothing new.
    const r2 = await persistOpenAiSupplementCloudRows({ queuePath, statePath, supplementScope: first, costPlan: null });
    assert.equal(r2.appended, 0);
    assert.equal(r2.unchanged, 2);

    // The zero-supplement day disappears from the scope → tombstone must carry
    // the operands it had (official 1000 / overlap 1000), not 0/0.
    const second = buildSupplementScope(view([
      { date: "2026-12-11", official: 1000, overlap: 400 },
    ]));
    const r3 = await persistOpenAiSupplementCloudRows({ queuePath, statePath, supplementScope: second, costPlan: null });
    assert.equal(r3.removed, 1);
    const lines3 = (await fs.promises.readFile(queuePath, "utf8")).trim().split("\n").map((l) => JSON.parse(l));
    const tomb = lines3.find((r) => r.hour_start.startsWith("2026-12-10") && r.total_tokens === 0);
    assert.equal(tomb.official_day_tokens, 1000);
    assert.equal(tomb.official_overlap_tokens, 1000);
    assert.equal(tomb.official_space_hash, SPACE);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("tracker wrapped CLI skips the openai upload projection row", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "src", "commands", "wrapped.js"), "utf8");
  assert.match(src, /isOfficialSupplementRow\(row\)/);
  assert.match(src, /if \(!isOfficialSupplementRow\(row\)\) rows\.push\(row\)/);
  // And the dashboard endpoint keeps the same rule through scopedQueueRows.
  const localApi = fs.readFileSync(path.join(__dirname, "..", "src", "lib", "local-api.js"), "utf8");
  assert.match(localApi, /filter\(\(row\) => !isOfficialSupplementRow\(row\)\)/);
});