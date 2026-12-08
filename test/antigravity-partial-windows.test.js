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
