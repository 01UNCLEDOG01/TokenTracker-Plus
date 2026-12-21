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

test("persist emits the operand row once, then revokes it with an operand-free tombstone", async () => {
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

    // The zero-supplement day disappears from the scope → W03-A tombstone
    // revokes THIS DEVICE's record only: no official bucket, no overlap
    // operands, space hash kept so the cloud recomputes the space-day.
    const second = buildSupplementScope(view([
      { date: "2026-12-11", official: 1000, overlap: 400 },
    ]));
    const r3 = await persistOpenAiSupplementCloudRows({ queuePath, statePath, supplementScope: second, costPlan: null });
    assert.equal(r3.removed, 1);
    const lines3 = (await fs.promises.readFile(queuePath, "utf8")).trim().split("\n").map((l) => JSON.parse(l));
    const tomb = lines3.filter((r) => r.hour_start.startsWith("2026-12-10")).at(-1);
    assert.equal(tomb.official_record_state, "tombstone");
    assert.equal(tomb.official_day_tokens, null, "tombstone makes no official-bucket claim");
    assert.equal(tomb.official_overlap_tokens, null, "tombstone removes this device's overlap operand");
    assert.equal(tomb.official_space_hash, SPACE);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("W03-D: tracker wrapped CLI excludes the upload projection and appends the supplement once under codex", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "src", "commands", "wrapped.js"), "utf8");
  assert.match(src, /isOfficialSupplementRow\(row\)/);
  assert.match(src, /if \(!isOfficialSupplementRow\(row\)\) rows\.push\(row\)/);
  assert.match(src, /officialSupplementRowsForWrapped/);
  assert.match(src, /officialSupplementRows\(queuePath\)/);
  // And the dashboard endpoint keeps the same rule through scopedQueueRows.
  const localApi = fs.readFileSync(path.join(__dirname, "..", "src", "lib", "local-api.js"), "utf8");
  assert.match(localApi, /filter\(\(row\) => !isOfficialSupplementRow\(row\)\)/);
});
test("W03-C: active rows carry the priced unit rate + snapshot observation time; cloud applies them linearly", () => {
  const scope = buildSupplementScope({
    ...view([{ date: "2026-12-11", official: 1000, overlap: 400 }]),
    observed_at: "2026-12-21T10:00:00.000Z",
  });
  const costPlan = {
    available: true,
    by_day: new Map([["2026-12-11", { usd: 0.329, rate_per_million_usd: 548.053, method: "settlement_model" }]]),
  };
  const rows = buildOpenAiSupplementRows({ supplementScope: scope, costPlan });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].official_rate_usd_per_million, 548.053);
  assert.equal(rows[0].official_observed_at, "2026-12-21T10:00:00.000Z");
  assert.equal(rows[0].official_record_state, "active");
  assert.equal(rows[0].official_day_tokens, 1000);
  assert.equal(rows[0].official_overlap_tokens, 400);
});

test("R3: v1 -> v2 state upgrade retires legacy day-only entry cleanly when space-scoped row appears", async () => {
  const tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), "tt-r3-v1-"));
  try {
    const queuePath = path.join(tmp, "queue.jsonl");
    const statePath = path.join(tmp, "state.json");
    await fs.promises.writeFile(statePath, JSON.stringify({
      version: 1,
      days: {
        "2026-12-10": "legacy-digest-no-space",
        "2026-12-09": { digest: "legacy-digest-old-day", spaceHash: null },
      },
    }), "utf8");
    const scope = buildSupplementScope({
      ...view([{ date: "2026-12-10", official: 1000, overlap: 400 }]),
      observed_at: "2026-12-21T10:00:00.000Z",
    });
    const res = await persistOpenAiSupplementCloudRows({ queuePath, statePath, supplementScope: scope, costPlan: null });
    assert.equal(res.appended, 1);
    assert.equal(res.removed, 1, "only legacy day no longer present emits a retirement row");
    const lines = (await fs.promises.readFile(queuePath, "utf8")).trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(lines.length, 2);
    assert.equal(lines.some((r) => r.hour_start.startsWith("2026-12-10") && r.official_record_state === "tombstone"), false);
    const active = lines.find((r) => r.hour_start.startsWith("2026-12-10"));
    assert.equal(active.official_space_hash, SPACE);
    assert.equal(active.official_record_state, "active");
    const nextState = JSON.parse(await fs.promises.readFile(statePath, "utf8"));
    assert.equal(nextState.version, 2);
    assert.ok(nextState.entries[`2026-12-10|${SPACE}`]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("R3: same-day space switch S1 -> S2 emits monotonic tombstone for S1 and active row for S2", async () => {
  const tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), "tt-r3-switch-"));
  const SPACE_2 = "e0c821ed82ddfbc1";
  try {
    const queuePath = path.join(tmp, "queue.jsonl");
    const statePath = path.join(tmp, "state.json");
    const s1 = buildSupplementScope({
      ...view([{ date: "2026-12-18", official: 1000, overlap: 200 }]),
      observed_scope_hash: SPACE,
      observed_at: "2026-12-21T10:00:00.000Z",
    });
    await persistOpenAiSupplementCloudRows({ queuePath, statePath, supplementScope: s1, costPlan: null });
    const s2 = buildSupplementScope({
      ...view([{ date: "2026-12-18", official: 500, overlap: 100 }]),
      observed_scope_hash: SPACE_2,
      observed_at: "2026-12-21T10:00:00.000Z",
    });
    const r2 = await persistOpenAiSupplementCloudRows({ queuePath, statePath, supplementScope: s2, costPlan: null });
    assert.equal(r2.appended, 1);
    assert.equal(r2.removed, 1);
    const lines = (await fs.promises.readFile(queuePath, "utf8")).trim().split("\n").map((l) => JSON.parse(l));
    const s2Active = lines.find((r) => r.official_space_hash === SPACE_2 && r.official_record_state === "active");
    const s1Tomb = lines.find((r) => r.official_space_hash === SPACE && r.official_record_state === "tombstone");
    assert.ok(s2Active);
    assert.equal(s2Active.total_tokens, 400);
    assert.ok(s1Tomb);
    assert.ok(Date.parse(s1Tomb.official_observed_at) > Date.parse("2026-12-21T10:00:00.000Z"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("R3: explicit-0 withdrawal emits active zero-token row; explicitlyCleared emits tombstones only when true", async () => {
  const tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), "tt-r3-clear-"));
  try {
    const queuePath = path.join(tmp, "queue.jsonl");
    const statePath = path.join(tmp, "state.json");
    const explicitZero = buildSupplementScope({
      ...view([{ date: "2026-12-18", official: 0, overlap: 0 }]),
      observed_at: "2026-12-21T10:00:00.000Z",
    });
    assert.ok(explicitZero);
    assert.equal(explicitZero.officialDays.get("2026-12-18"), 0n);
    const r1 = await persistOpenAiSupplementCloudRows({ queuePath, statePath, supplementScope: explicitZero, costPlan: null });
    assert.equal(r1.appended, 1);
    let lines = (await fs.promises.readFile(queuePath, "utf8")).trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(lines[0].official_record_state, "active");
    assert.equal(lines[0].official_day_tokens, 0);
    assert.equal(lines[0].total_tokens, 0);

    // Transient failure (supplementScope: null, explicitlyCleared: false) emits nothing.
    const rTransient = await persistOpenAiSupplementCloudRows({ queuePath, statePath, supplementScope: null, costPlan: null, explicitlyCleared: false });
    assert.equal(rTransient.removed, 0);
    lines = (await fs.promises.readFile(queuePath, "utf8")).trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(lines.length, 1);

    // Explicit unbind/disable emits a monotonic tombstone.
    const rCleared = await persistOpenAiSupplementCloudRows({ queuePath, statePath, supplementScope: null, costPlan: null, explicitlyCleared: true });
    assert.equal(rCleared.removed, 1);
    lines = (await fs.promises.readFile(queuePath, "utf8")).trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(lines.length, 2);
    assert.equal(lines[1].official_record_state, "tombstone");
    assert.equal(lines[1].official_space_hash, SPACE);
    assert.ok(Date.parse(lines[1].official_observed_at) > Date.parse("2026-12-21T10:00:00.000Z"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("R3: upload-queue compactPendingQueue & queue-upload readQueueBatch preserve spaces and monotonic order", async () => {
  const { compactPendingQueue } = require("../src/lib/upload-queue");
  const { readQueueBatch } = require("../src/lib/sync/queue-upload");
  const SPACE_2 = "e0c821ed82ddfbc1";
  const tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), "tt-r3-queue-"));
  try {
    const queuePath = path.join(tmp, "queue.jsonl");
    const rows = [
      // S1: newer downward revision arrives BEFORE stale larger snapshot.
      { source: "openai", model: "OpenAI", hour_start: "2026-12-18T00:00:00.000Z", total_tokens: 100, official_space_hash: SPACE, official_record_state: "active", official_observed_at: "2026-12-21T11:00:00.000Z" },
      { source: "openai", model: "OpenAI", hour_start: "2026-12-18T00:00:00.000Z", total_tokens: 900, official_space_hash: SPACE, official_record_state: "active", official_observed_at: "2026-12-21T10:00:00.000Z" },
      // S2: newer tombstone followed by stale active retry.
      { source: "openai", model: "OpenAI", hour_start: "2026-12-18T00:00:00.000Z", total_tokens: 0, official_space_hash: SPACE_2, official_record_state: "tombstone", official_observed_at: "2026-12-21T12:00:00.000Z" },
      { source: "openai", model: "OpenAI", hour_start: "2026-12-18T00:00:00.000Z", total_tokens: 500, official_space_hash: SPACE_2, official_record_state: "active", official_observed_at: "2026-12-21T11:30:00.000Z" },
    ];
    await fs.promises.writeFile(queuePath, `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");

    const batch = await readQueueBatch(queuePath, 0, 50);
    assert.equal(batch.buckets.length, 2, "distinct spaces must not collide in readQueueBatch");
    const b1 = batch.buckets.find((r) => r.official_space_hash === SPACE);
    const b2 = batch.buckets.find((r) => r.official_space_hash === SPACE_2);
    assert.equal(b1.total_tokens, 100);
    assert.equal(b2.official_record_state, "tombstone");

    const compacted = await compactPendingQueue({ queuePath, offset: 0, minPendingBytes: 1 });
    assert.equal(compacted.compacted, true);
    assert.equal(compacted.removedRecords, 2);
    const kept = (await fs.promises.readFile(queuePath, "utf8")).trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(kept.length, 2);
    assert.equal(kept.find((r) => r.official_space_hash === SPACE).total_tokens, 100);
    assert.equal(kept.find((r) => r.official_space_hash === SPACE_2).official_record_state, "tombstone");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("R3: tokentracker-ingest edge patch keys openai by space hash and dedupes monotonically", () => {
  const ingestSrc = fs.readFileSync(path.join(__dirname, "..", "dashboard/edge-patches/tokentracker-ingest.ts"), "utf8");
  const genIngest = fs.readFileSync(path.join(__dirname, "..", "supabase/functions/tokentracker-ingest/index.ts"), "utf8");
  for (const src of [ingestSrc, genIngest]) {
    assert.match(src, /\$\{r\.hour_start\}\|openai\|\$\{r\.model\}\|\$\{r\.official_space_hash \?\? ""\}/);
    assert.match(src, /!Number\.isFinite\(prevMs\) \|\| \(Number\.isFinite\(nextMs\) && nextMs >= prevMs\)/);
  }
});
