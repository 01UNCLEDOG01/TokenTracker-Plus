"use strict";

// Codex human user forks copy parent turns into the child rollout. The copy
// can carry child-local timestamps (so the burst heuristic has no gap signal)
// and a split sync can lose in-memory fork state between copied rows. The
// adapter therefore classifies the active turn by Codex UUIDv7 identity and
// persists that small state in the file cursor while the replay prefix is open.

const assert = require("node:assert/strict");
const os = require("node:os");
const path = require("node:path");
const fs = require("node:fs/promises");
const { test } = require("node:test");

const { parseRolloutIncremental } = require("../src/lib/rollout");

const CHILD = "019e5c03-1e99-7000-8000-000000000001";
const PARENT = "019e5b00-0000-7000-8000-000000000001";
const OLD_TURN = "019e5b00-0001-7000-8000-000000000001";
const OWN_TURN = "019e5c03-6425-7000-8000-000000000001";
const LEGACY_TURN = "12345678-0001-4000-8000-000000000001";
const MODEL = "gpt-5.4";

const line = (obj) => JSON.stringify(obj);
const usage = (input, output = 0, cached = 0) => ({
  input_tokens: input,
  cached_input_tokens: cached,
  output_tokens: output,
  total_tokens: input + output,
});
const tokenCount = (timestamp, last, total) =>
  line({
    timestamp,
    type: "event_msg",
    payload: {
      type: "token_count",
      info: { last_token_usage: last, total_token_usage: total },
    },
  });
const meta = (timestamp, payload) => line({ timestamp, type: "session_meta", payload });
const turnContext = (timestamp, turnId) =>
  line({ timestamp, type: "turn_context", payload: { turn_id: turnId, model: MODEL } });
const taskStarted = (timestamp, turnId, startedAt) =>
  line({
    timestamp,
    type: "event_msg",
    payload: {
      type: "task_started",
      turn_id: turnId,
      ...(startedAt == null ? {} : { started_at: startedAt }),
    },
  });

async function syncTotals(fileName, lines, cuts = []) {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-codex-user-fork-"));
  try {
    const dir = path.join(tmp, "sessions", "2027", "01", "02");
    await fs.mkdir(dir, { recursive: true });
    const rollPath = path.join(dir, fileName);
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };
    await fs.writeFile(rollPath, "");
    let written = 0;
    for (const cut of [...cuts, lines.length]) {
      await fs.appendFile(rollPath, lines.slice(written, cut).join("\n") + "\n");
      written = cut;
      await parseRolloutIncremental({ rolloutFiles: [rollPath], cursors, queuePath: queuePath });
    }
    const latest = new Map();
    let raw = "";
    try {
      raw = await fs.readFile(queuePath, "utf8");
    } catch {
      raw = "";
    }
    for (const row of raw.split("\n")) {
      if (!row.trim()) continue;
      const parsed = JSON.parse(row);
      latest.set(`${parsed.source}|${parsed.model}|${parsed.hour_start}`, parsed);
    }
    const totals = { input: 0, cached: 0, output: 0, total: 0 };
    for (const row of latest.values()) {
      totals.input += row.input_tokens;
      totals.cached += row.cached_input_tokens;
      totals.output += row.output_tokens;
      totals.total += row.total_tokens;
    }
    const storedCursor = cursors.files[rollPath] || null;
    return { totals, storedCursor };
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
}

// Public sample shape from Javis603/tokscale#76 (Token Monitor #2506) as used
// by tokscale's user-fork replay fixture: parent metadata and copied token
// rows are flushed at the fork instant, the child's own turn starts 30s later.
function publicUserForkFixture() {
  const u1 = usage(1000, 100, 400);
  const u2 = usage(200, 20, 50);
  const total2 = usage(1200, 120, 450);
  const u3 = usage(300, 30, 50);
  const total3 = usage(1500, 150, 500);
  const parentLines = [
    meta("2026-01-02T03:04:05Z", {
      id: PARENT,
      source: "vscode",
      thread_source: "user",
      model_provider: "openai",
      cwd: "/repo",
    }),
    turnContext("2026-01-02T03:04:06Z", "11111111-3333-7000-8000-333333333333"),
    tokenCount("2026-01-02T03:04:07Z", u1, u1),
    tokenCount("2026-01-02T03:04:08Z", u2, total2),
  ];
  const childPayload = {
    id: "22222222-2222-7222-8222-222222222222",
    forked_from_id: PARENT,
    source: "vscode",
    thread_source: "user",
    model_provider: "openai",
    cwd: "/repo",
  };
  const forkLines = [
    meta("2026-01-02T03:10:00Z", childPayload),
    meta("2026-01-02T03:10:00Z", {
      id: PARENT,
      source: "vscode",
      thread_source: "user",
      model_provider: "openai",
      cwd: "/repo",
    }),
    turnContext("2026-01-02T03:10:00Z", "11111111-3333-7000-8000-333333333333"),
    tokenCount("2026-01-02T03:10:00Z", u1, u1),
    tokenCount("2026-01-02T03:10:00Z", u2, total2),
    turnContext("2026-01-02T03:10:30Z", "22222222-4444-7444-8444-444444444444"),
    meta("2026-01-02T03:10:30Z", childPayload),
    tokenCount("2026-01-02T03:10:53Z", u3, total3),
  ];
  return { parentLines, forkLines };
}

test("user fork skip: public replay fixture counts parent + own turn only", async () => {
  const { parentLines, forkLines } = publicUserForkFixture();
  const parentName = "rollout-2026-01-02T03-04-05-11111111-1111-7111-8111-111111111111.jsonl";
  const forkName = "rollout-2026-01-02T03-10-00-22222222-2222-7222-8222-222222222222.jsonl";

  const whole = await syncTotals(forkName, forkLines);
  // Fork alone: only its own live turn, no replayed rows (first or later).
  assert.deepEqual(whole.totals, { input: 250, cached: 50, output: 30, total: 330 });

  const withParent = await syncTotals(parentName, parentLines);
  assert.deepEqual(withParent.totals, { input: 750, cached: 450, output: 120, total: 1320 });

  for (let cut = 1; cut < forkLines.length; cut += 1) {
    const split = await syncTotals(forkName, forkLines, [cut]);
    assert.deepEqual(
      split.totals,
      { input: 250, cached: 50, output: 30, total: 330 },
      `fork split at line ${cut}`,
    );
  }
});

test("user fork skip: persisted cursor survives every line-boundary split", async () => {
  const { forkLines } = publicUserForkFixture();
  const name = "rollout-2026-01-02T03-10-00-22222222-2222-7222-8222-222222222222.jsonl";
  // Multiple cuts across the copied rows and through the own turn_context.
  const split = await syncTotals(name, forkLines, [1, 2, 3, 4, 5, 6, 7]);
  assert.deepEqual(split.totals, { input: 250, cached: 50, output: 30, total: 330 });
  // The replay gate closes once the child's own turn is seen; the marker is
  // retained so a later repeated child session_meta cannot re-arm the gate.
  assert.equal(split.storedCursor?.codexForkReplayState?.replayDone, true);
});

// Same identity shape as TM #2506's own test: no embedded parent session_meta,
// copied rows carry child-local timestamps, the second copied task uses a
// legacy v4 turn id with an old started_at, then the child's own turn starts.
function tmUserForkFixture() {
  const pre1 = usage(100, 10);
  const pre2 = usage(20, 2);
  const own = usage(7, 2);
  return [
    meta("2027-01-02T03:10:00.000Z", {
      id: CHILD,
      forked_from_id: PARENT,
      thread_source: "user",
    }),
    taskStarted("2027-01-02T03:10:00.100Z", OLD_TURN),
    turnContext("2027-01-02T03:10:00.150Z", OLD_TURN),
    tokenCount("2027-01-02T03:10:00.200Z", pre1, pre1),
    taskStarted("2027-01-02T03:10:05.000Z", LEGACY_TURN, 1700000000),
    turnContext("2027-01-02T03:10:05.100Z", LEGACY_TURN),
    tokenCount("2027-01-02T03:10:06.000Z", pre2, usage(120, 12)),
    turnContext("2027-01-02T03:10:30.000Z", OWN_TURN),
    tokenCount("2027-01-02T03:10:31.000Z", own, usage(127, 14)),
  ];
}

test("user fork skip: child-local copied turns without parent metadata", async () => {
  const lines = tmUserForkFixture();
  const name = "rollout-2027-01-02T03-10-00-019e5c03-1e99-7000-8000-000000000001.jsonl";
  for (const cuts of [[6], [4], [2], [8], [2, 4, 6, 8]]) {
    const result = await syncTotals(name, lines, cuts);
    assert.deepEqual(result.totals, { input: 7, cached: 0, output: 2, total: 9 }, `cuts ${cuts}`);
  }
});

test("user fork identity fails open without a UUIDv7 child session id", async () => {
  const lines = tmUserForkFixture();
  // Replace the child meta id with a v4 id; nothing can be proven pre-fork.
  lines[0] = meta("2027-01-02T03:10:00.000Z", {
    id: "12345678-1111-4000-8000-000000000001",
    forked_from_id: PARENT,
    thread_source: "user",
  });
  const name = "rollout-2027-01-02T03-10-00-12345678-1111-4000-8000-000000000001.jsonl";
  const result = await syncTotals(name, lines);
  // All three rows counted: pre1 100/10, pre2 20/2, own 7/2.
  assert.deepEqual(result.totals, { input: 127, cached: 0, output: 14, total: 141 });
});

test("user fork identity fails open on same-millisecond turn ties", async () => {
  const lines = tmUserForkFixture();
  // Same first 12 hex as the child session id: the random tail cannot order
  // it, so this must be treated as an own turn rather than dropped, and the
  // replay gate ends there instead of skipping later rows by UUID alone.
  const sameMsTurn = "019e5c03-1e99-7999-8000-000000000099";
  lines[1] = taskStarted("2027-01-02T03:10:00.100Z", sameMsTurn);
  lines[2] = turnContext("2027-01-02T03:10:00.150Z", sameMsTurn);
  lines[7] = turnContext("2027-01-02T03:10:30.000Z", sameMsTurn);
  const name = "rollout-2027-01-02T03-10-00-019e5c03-1e99-7000-8000-000000000001.jsonl";
  const result = await syncTotals(name, lines, [4]);
  // Tie turn (100/10), later legacy turn (20/2), own row (7/2) all count:
  // 127/14. State is cleared once the gate ends, matching a whole-file read.
  assert.deepEqual(result.totals, { input: 127, cached: 0, output: 14, total: 141 });
  const whole = await syncTotals(name, lines);
  assert.deepEqual(whole.totals, { input: 127, cached: 0, output: 14, total: 141 });
});
