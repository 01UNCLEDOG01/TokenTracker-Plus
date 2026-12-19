"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const {
  getZonedParts,
  formatPartsDayKey,
  timestampDayKey,
  isConservativeRangeCandidate,
} = require("../src/lib/codex-rollout-parser");
const { computeCodexContextBreakdown } = require("../src/lib/codex-context-breakdown");
const { computeGrokContextBreakdown } = require("../src/lib/grok-context-breakdown");

// Independent reference: dashboard offsetMinutes is positive east of UTC.
// Local midnight of `day` in UTC milliseconds = UTC midnight - offset.
function localMidnightUtcMs(day, offsetMinutes) {
  return Date.parse(`${day}T00:00:00.000Z`) - offsetMinutes * 60_000;
}

function tokenCount(timestamp, totalInput, cachedInput, output) {
  return {
    timestamp,
    type: "event_msg",
    payload: {
      type: "token_count",
      info: {
        total_token_usage: {
          input_tokens: totalInput,
          cached_input_tokens: cachedInput,
          cache_creation_input_tokens: 0,
          output_tokens: output,
          reasoning_output_tokens: 0,
          total_tokens: totalInput + output,
        },
      },
    },
  };
}

const OFFSET_CASES = [
  { name: "UTC", offset: 0 },
  { name: "UTC+8", offset: 480 },
  { name: "UTC+5:30", offset: 330 },
  { name: "UTC-5", offset: -300 },
];

test("W01-A: local day boundaries honor positive-east offsets without an IANA zone", () => {
  const targetDay = "2026-05-09";
  for (const { name, offset } of OFFSET_CASES) {
    const boundaryMs = localMidnightUtcMs(targetDay, offset);
    // Independently pin the two examples named in the work order.
    if (offset === 480) assert.equal(new Date(boundaryMs).toISOString(), "2026-05-08T16:00:00.000Z");
    if (offset === 330) assert.equal(new Date(boundaryMs).toISOString(), "2026-05-08T18:30:00.000Z");
    if (offset === -300) assert.equal(new Date(boundaryMs).toISOString(), "2026-05-09T05:00:00.000Z");

    const before = new Date(boundaryMs - 1).toISOString();
    const at = new Date(boundaryMs).toISOString();
    const nextDayLate = new Date(boundaryMs + 24 * 60 * 60 * 1000 + 30 * 60_000).toISOString();
    const context = { timeZone: null, offsetMinutes: offset };

    assert.equal(timestampDayKey(before, context), "2026-05-08", `${name} before local midnight`);
    assert.equal(timestampDayKey(at, context), targetDay, `${name} at local midnight`);
    assert.equal(timestampDayKey(nextDayLate, context), "2026-05-10", `${name} next local day`);
    assert.equal(
      formatPartsDayKey(getZonedParts(at, context)),
      targetDay,
      `${name} getZonedParts local date`,
    );
  }
});

test("W01-A: conservative range prefilter keeps previous-day files resumed inside the selected east-of-UTC day", () => {
  const targetDay = "2026-05-09";
  for (const offset of [480, 330]) {
    const boundaryMs = localMidnightUtcMs(targetDay, offset);
    const context = { timeZone: null, offsetMinutes: offset };
    const filePath = path.join("/tmp", "codex", "sessions", "2026", "05", "08", "rollout-prev.jsonl");
    const resumed = isConservativeRangeCandidate(filePath, {
      mtimeMs: boundaryMs + 30 * 60_000,
      ctimeMs: boundaryMs + 30 * 60_000,
    }, {
      from: targetDay,
      to: targetDay,
      timeZoneContext: context,
    });
    assert.equal(resumed, true, `offset ${offset}: 00:30 local resume must not be filtered out`);

    const untouched = isConservativeRangeCandidate(filePath, {
      mtimeMs: boundaryMs - 5 * 60 * 60_000,
      ctimeMs: boundaryMs - 5 * 60 * 60_000,
    }, {
      from: targetDay,
      to: targetDay,
      timeZoneContext: context,
    });
    assert.equal(untouched, false, `offset ${offset}: hours-before-midnight previous-day file stays excluded`);
  }
});

test("W01-A: Codex context breakdown exact local-day delta works across UTC, east and west offsets", async () => {
  const targetDay = "2026-05-09";
  for (const { name, offset } of OFFSET_CASES) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tt-w01a-codex-"));
    try {
      const boundaryMs = localMidnightUtcMs(targetDay, offset);
      const baseline = new Date(boundaryMs - 30 * 60_000).toISOString();
      const inRange = new Date(boundaryMs + 30 * 60_000).toISOString();
      const nextDay = new Date(boundaryMs + 24 * 60 * 60 * 1000 + 30 * 60_000).toISOString();
      const dayDir = path.join(dir, "2026", "05", "08");
      await fs.mkdir(dayDir, { recursive: true });
      const events = [
        tokenCount(baseline, 100, 20, 10),
        tokenCount(inRange, 200, 40, 30),
        tokenCount(nextDay, 300, 60, 50),
      ];
      await fs.writeFile(
        path.join(dayDir, "rollout-w01a.jsonl"),
        `${events.map((event) => JSON.stringify(event)).join("\n")}\n`,
        "utf8",
      );
      const result = await computeCodexContextBreakdown({
        from: targetDay,
        to: targetDay,
        codexDir: dir,
        timeZoneContext: { timeZone: null, offsetMinutes: offset },
      });
      assert.equal(result.totals.input_tokens, 80, `${name} input delta (200-100 minus cached 20)`);
      assert.equal(result.totals.cached_input_tokens, 20, `${name} cached delta`);
      assert.equal(result.totals.output_tokens, 20, `${name} output delta`);
      assert.equal(result.totals.total_tokens, 120, `${name} total delta`);
      assert.equal(result.session_count, 1, `${name} session count`);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

test("W01-A: Grok context breakdown filters offset-only local day including next-day exclusion", async () => {
  const targetDay = "2026-05-09";
  for (const { name, offset } of OFFSET_CASES) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "tt-w01a-grok-"));
    try {
      const sid = `019f-w01a-${name.replaceAll(/[^a-z0-9]/gi, "")}`;
      const dir = path.join(root, "sessions", encodeURIComponent("/tmp/project"), sid);
      await fs.mkdir(dir, { recursive: true });
      const boundaryMs = localMidnightUtcMs(targetDay, offset);
      const turn = (promptId, ms, totalTokens) => JSON.stringify({
        timestamp: Math.floor(ms / 1000),
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "turn_completed",
            prompt_id: promptId,
            stop_reason: "end_turn",
            usage: { inputTokens: totalTokens, outputTokens: 0, totalTokens },
          },
          _meta: {
            promptId,
            turnStartMs: ms,
            agentTimestampMs: ms,
            updateType: "TurnCompleted",
          },
        },
      });
      const lines = [
        turn("before", boundaryMs - 30 * 60_000, 1100),
        turn("inside", boundaryMs + 30 * 60_000, 2200),
        turn("next-day", boundaryMs + 24 * 60 * 60 * 1000 + 30 * 60_000, 3300),
      ];
      await fs.writeFile(path.join(dir, "updates.jsonl"), `${lines.join("\n")}\n`, "utf8");
      const result = await computeGrokContextBreakdown({
        from: targetDay,
        to: targetDay,
        env: { GROK_HOME: root, TOKENTRACKER_GROK_HOME: root },
        timeZoneContext: { timeZone: null, offsetMinutes: offset },
      });
      assert.equal(result.totals.total_tokens, 2200, `${name} includes only the local-day turn`);
      assert.equal(result.session_count, 1, `${name} session count`);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  }
});