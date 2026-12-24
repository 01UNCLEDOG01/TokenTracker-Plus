const test = require("node:test");
const assert = require("node:assert/strict");

// Merge helpers are module-private; exercise them through the same code paths
// the provider uses. The fixtures mirror the live payload seen on 2026-12-08:
// the cloud quota summary came back with only the Claude "3p-*" buckets while
// the local IDE language server still saw the Gemini buckets.
const { normalizeAntigravityQuotaSummary } = require("../src/lib/usage-limits");

const PARTIAL_CLOUD_PAYLOAD = {
  groups: [
    {
      displayName: "Claude and GPT models",
      buckets: [
        { bucketId: "3p-weekly", remainingFraction: 0, resetTime: "2026-12-09T08:34:03Z" },
        { bucketId: "3p-5h", remainingFraction: 1, disabled: true },
      ],
    },
  ],
};

const IDE_COMPLETE_PAYLOAD = {
  groups: [
    {
      displayName: "Gemini Models",
      buckets: [
        { bucketId: "gemini-weekly", remainingFraction: 0.06, resetTime: "2026-12-13T05:23:22Z" },
        { bucketId: "gemini-5h", remainingFraction: 0.96, resetTime: "2026-12-08T16:14:53Z" },
      ],
    },
    {
      displayName: "Claude and GPT models",
      buckets: [
        { bucketId: "3p-weekly", remainingFraction: 0, resetTime: "2026-12-09T08:34:03Z" },
        { bucketId: "3p-5h", remainingFraction: 1 },
      ],
    },
  ],
};

test("Antigravity cloud quota summary with only Claude buckets yields 2 windows", () => {
  const n = normalizeAntigravityQuotaSummary(PARTIAL_CLOUD_PAYLOAD);
  assert.ok(n.primary_window);
  assert.ok(n.secondary_window);
  assert.equal(n.tertiary_window, null);
  assert.equal(n.quaternary_window, null);
});

test("Antigravity IDE payload yields all four windows", () => {
  const n = normalizeAntigravityQuotaSummary(IDE_COMPLETE_PAYLOAD);
  assert.ok(n.primary_window);
  assert.ok(n.secondary_window);
  assert.ok(n.tertiary_window);
  assert.ok(n.quaternary_window);
  // gemini-weekly remaining 0.06 -> used 94
  assert.equal(n.tertiary_window.used_percent, 94);
  assert.equal(n.quaternary_window.used_percent, 4);
});

const WEEKLY_BLOCK_NOTE =
  "You have hit your weekly limit, the 5-hour limit does not currently apply.";

test("Antigravity weekly-blocked 5h bucket renders 100% used and preserves its own resetTime (TM #2193)", () => {
  const n = normalizeAntigravityQuotaSummary({
    groups: [
      {
        displayName: "Claude and GPT models",
        buckets: [
          { bucketId: "3p-weekly", remainingFraction: 0, resetTime: "2026-12-28T00:00:00Z" },
          {
            bucketId: "3p-5h",
            disabled: true,
            description: WEEKLY_BLOCK_NOTE,
            resetTime: "2026-12-23T18:00:00Z",
          },
        ],
      },
      {
        displayName: "Gemini Models",
        buckets: [
          { bucketId: "gemini-weekly", remainingFraction: 0, resetTime: "2026-12-29T00:00:00Z" },
          {
            bucketId: "gemini-5h",
            disabled: true,
            description: WEEKLY_BLOCK_NOTE,
            resetTime: "2026-12-23T19:00:00Z",
          },
        ],
      },
    ],
  });
  assert.deepEqual(n.primary_window, { used_percent: 100, reset_at: "2026-12-28T00:00:00.000Z" });
  assert.deepEqual(n.secondary_window, { used_percent: 100, reset_at: "2026-12-23T18:00:00.000Z" });
  assert.deepEqual(n.tertiary_window, { used_percent: 100, reset_at: "2026-12-29T00:00:00.000Z" });
  assert.deepEqual(n.quaternary_window, { used_percent: 100, reset_at: "2026-12-23T19:00:00.000Z" });
});

test("Antigravity weekly-blocked 5h bucket without resetTime still reports 100% used with reset_at null", () => {
  const n = normalizeAntigravityQuotaSummary({
    groups: [
      {
        displayName: "Claude and GPT models",
        buckets: [
          { bucketId: "3p-weekly", remainingFraction: 0, resetTime: "2026-12-28T00:00:00Z" },
          { bucketId: "3p-5h", disabled: true, description: WEEKLY_BLOCK_NOTE },
        ],
      },
    ],
  });
  assert.deepEqual(n.secondary_window, { used_percent: 100, reset_at: null });
});

test("Antigravity weekly-blocked 5h bucket overrides a stale remainingFraction: 1", () => {
  const n = normalizeAntigravityQuotaSummary({
    groups: [
      {
        displayName: "Claude and GPT models",
        buckets: [
          { bucketId: "3p-weekly", remainingFraction: 0, resetTime: "2026-12-28T00:00:00Z" },
          {
            bucketId: "3p-5h",
            disabled: true,
            remainingFraction: 1,
            description: WEEKLY_BLOCK_NOTE,
            resetTime: "2026-12-23T18:00:00Z",
          },
        ],
      },
    ],
  });
  assert.deepEqual(n.secondary_window, { used_percent: 100, reset_at: "2026-12-23T18:00:00.000Z" });
});

test("Antigravity never turns unknown missing remainingFraction into 100% used", () => {
  // Missing remainingFraction without disabled / weekly-block note -> null.
  const plainMissing = normalizeAntigravityQuotaSummary({
    groups: [
      {
        displayName: "Claude and GPT models",
        buckets: [
          { bucketId: "3p-weekly", remainingFraction: 0, resetTime: "2026-12-28T00:00:00Z" },
          { bucketId: "3p-5h", resetTime: "2026-12-23T18:00:00Z" },
        ],
      },
    ],
  });
  assert.equal(plainMissing.secondary_window, null);

  // disabled + weekly-block note when same-family weekly still has quota -> null.
  const weeklyHasQuota = normalizeAntigravityQuotaSummary({
    groups: [
      {
        displayName: "Claude and GPT models",
        buckets: [
          { bucketId: "3p-weekly", remainingFraction: 0.35, resetTime: "2026-12-28T00:00:00Z" },
          { bucketId: "3p-5h", disabled: true, description: WEEKLY_BLOCK_NOTE, resetTime: "2026-12-23T18:00:00Z" },
        ],
      },
    ],
  });
  assert.equal(weeklyHasQuota.secondary_window, null);

  // Cross-group: gemini-weekly exhausted does NOT mark 3p-5h as exhausted.
  const crossGroup = normalizeAntigravityQuotaSummary({
    groups: [
      {
        displayName: "Gemini Models",
        buckets: [
          { bucketId: "gemini-weekly", remainingFraction: 0, resetTime: "2026-12-29T00:00:00Z" },
        ],
      },
      {
        displayName: "Claude and GPT models",
        buckets: [
          { bucketId: "3p-weekly", remainingFraction: 0.5, resetTime: "2026-12-28T00:00:00Z" },
          { bucketId: "3p-5h", disabled: true, description: WEEKLY_BLOCK_NOTE, resetTime: "2026-12-23T18:00:00Z" },
        ],
      },
    ],
  });
  assert.equal(crossGroup.secondary_window, null);

  // disabled with generic unavailable description (not weekly block) -> null.
  const genericDisabled = normalizeAntigravityQuotaSummary({
    groups: [
      {
        displayName: "Claude and GPT models",
        buckets: [
          { bucketId: "3p-weekly", remainingFraction: 0, resetTime: "2026-12-28T00:00:00Z" },
          { bucketId: "3p-5h", disabled: true, description: "Temporarily unavailable.", resetTime: "2026-12-23T18:00:00Z" },
        ],
      },
    ],
  });
  assert.equal(genericDisabled.secondary_window, null);

  // Weekly at 0.004 remaining (rounds to 100% display) is NOT strictly exhausted -> null.
  const roundedWeekly = normalizeAntigravityQuotaSummary({
    groups: [
      {
        displayName: "Claude and GPT models",
        buckets: [
          { bucketId: "3p-weekly", remainingFraction: 0.004, resetTime: "2026-12-28T00:00:00Z" },
          { bucketId: "3p-5h", disabled: true, description: WEEKLY_BLOCK_NOTE, resetTime: "2026-12-23T18:00:00Z" },
        ],
      },
    ],
  });
  assert.equal(roundedWeekly.primary_window.used_percent, 100);
  assert.equal(roundedWeekly.secondary_window, null);
});

test("Antigravity supports nested remainingFraction shapes, clamping, and whitespace resetTime", () => {
  const n = normalizeAntigravityQuotaSummary({
    groups: [
      {
        displayName: "Claude and GPT models",
        buckets: [
          { bucketId: "3p-weekly", remaining: { remainingFraction: -0.2 }, resetTime: "   " },
          { bucketId: "3p-5h", remaining: { case: "remainingFraction", value: 1.5 }, resetTime: "2026-12-23T18:00:00Z" },
        ],
      },
      {
        displayName: "Gemini Models",
        buckets: [
          { bucketId: "gemini-weekly", remainingFraction: Number.NaN },
          { bucketId: "gemini-5h", remainingFraction: Number.POSITIVE_INFINITY },
        ],
      },
    ],
  });
  assert.deepEqual(n.primary_window, { used_percent: 100, reset_at: null });
  assert.deepEqual(n.secondary_window, { used_percent: 0, reset_at: "2026-12-23T18:00:00.000Z" });
  assert.equal(n.tertiary_window, null);
  assert.equal(n.quaternary_window, null);
});
