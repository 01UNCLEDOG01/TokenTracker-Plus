"use strict";

// TT-PRECISION-V1 P05 — counter-example suite for the frozen precision contract.
// Every case here is a failure mode the owner named: null read as exact,
// reported+estimated collapsing, missing output shown as 0, an estimated total
// sold as a strict lower bound, an unpriced model shown as free, and precision
// drifting on replay/restart.

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  PRECISION,
  normalizeUsagePrecision,
  mergeUsagePrecision,
  emptyPrecisionBuckets,
  addPrecisionTokens,
  describeAggregatePrecision,
  deriveAggregatePrecision,
  mergeComponentPrecision,
  normalizeComponentPrecision,
  deriveCostPrecision,
} = require("../src/lib/precision-contract");
const { snapshotSession } = require("../src/lib/session-archive");
const { mergeUsagePrecision: queueMerge } = require("../src/lib/rollout/core/queue");

test("legacy null is unknown — never exact, never reported", () => {
  assert.equal(normalizeUsagePrecision(null), PRECISION.UNKNOWN);
  assert.equal(normalizeUsagePrecision(undefined), PRECISION.UNKNOWN);
  assert.equal(normalizeUsagePrecision(""), PRECISION.UNKNOWN);
  assert.equal(normalizeUsagePrecision("EXACT "), PRECISION.EXACT);
  assert.equal(normalizeUsagePrecision("not-a-precision"), PRECISION.UNKNOWN);
});

test("both-untagged rows stay null; one explicit tag survives", () => {
  assert.equal(mergeUsagePrecision(null, null), null);
  assert.equal(mergeUsagePrecision(undefined, null), null);
  assert.equal(mergeUsagePrecision(null, "reported"), PRECISION.REPORTED);
  assert.equal(mergeUsagePrecision("exact", null), PRECISION.EXACT);
});

test("merging never upgrades an unknown into a precise claim", () => {
  assert.equal(mergeUsagePrecision("unknown", "exact"), PRECISION.UNKNOWN);
  assert.equal(mergeUsagePrecision("reported", "unknown"), PRECISION.UNKNOWN);
  assert.equal(mergeUsagePrecision("unknown", "estimated"), PRECISION.MIXED);
  assert.equal(mergeUsagePrecision("exact", "reported"), PRECISION.MIXED);
  assert.equal(mergeUsagePrecision("exact", "exact"), PRECISION.EXACT);
});

test("unavailable contributes nothing to a merge", () => {
  assert.equal(mergeUsagePrecision("unavailable", "estimated"), PRECISION.ESTIMATED);
  assert.equal(mergeUsagePrecision("reported", "unavailable"), PRECISION.REPORTED);
  assert.equal(mergeUsagePrecision("unavailable", "unavailable"), PRECISION.UNAVAILABLE);
});

test("reported + estimated aggregation keeps both buckets", () => {
  const buckets = emptyPrecisionBuckets();
  addPrecisionTokens(buckets, "reported", 100);
  addPrecisionTokens(buckets, "estimated", 25);
  const view = describeAggregatePrecision(buckets);
  assert.equal(view.precision, PRECISION.MIXED);
  assert.equal(view.reported_tokens, 100);
  assert.equal(view.estimated_tokens, 25);
  assert.equal(view.measured_tokens, 125);
  assert.equal(view.is_complete, false);
  assert.equal(view.is_partial, true);
});

test("missing tokens are not zeros: an empty bucket is unavailable, not reported 0", () => {
  const buckets = emptyPrecisionBuckets();
  assert.equal(deriveAggregatePrecision(buckets), PRECISION.UNAVAILABLE);
  addPrecisionTokens(buckets, "reported", 0);
  assert.equal(deriveAggregatePrecision(buckets), PRECISION.UNAVAILABLE);
  // A row-level "reported" with no tokens must not become a measured zero.
  const summary = describeAggregatePrecision(buckets);
  assert.equal(summary.measured_tokens, 0);
  assert.equal(summary.is_complete, false);
});

test("input-only rows still describe themselves; absent output is not invented", () => {
  const buckets = emptyPrecisionBuckets();
  addPrecisionTokens(buckets, "reported", 1000);
  const view = describeAggregatePrecision(buckets);
  assert.equal(view.precision, PRECISION.REPORTED);
  assert.equal(view.reported_tokens, 1000);
  assert.equal(view.is_complete, true);
});

test("an estimated total is never a strict lower bound", () => {
  const buckets = emptyPrecisionBuckets();
  addPrecisionTokens(buckets, "estimated", 500);
  const view = describeAggregatePrecision(buckets);
  assert.equal(view.precision, PRECISION.ESTIMATED);
  assert.equal(view.contains_estimated, true);
  assert.equal(view.is_complete, false);
  assert.equal(view.is_partial, true);
});

test("unknown coverage alongside measured rows is partial data", () => {
  const buckets = emptyPrecisionBuckets();
  addPrecisionTokens(buckets, "exact", 300);
  addPrecisionTokens(buckets, "unknown", 100);
  const view = describeAggregatePrecision(buckets);
  assert.equal(view.precision, PRECISION.MIXED);
  assert.equal(view.contains_unknown, true);
  assert.equal(view.is_partial, true);
});

test("mixed rows are booked as estimated, so they can never inflate a precise total", () => {
  const buckets = emptyPrecisionBuckets();
  addPrecisionTokens(buckets, "mixed", 800);
  addPrecisionTokens(buckets, "exact", 200);
  const view = describeAggregatePrecision(buckets);
  assert.equal(view.estimated_tokens, 800);
  assert.equal(view.exact_tokens, 200);
  assert.equal(view.is_complete, false);
});

test("unpriced usage is unavailable, never a $0 free reading", () => {
  assert.equal(
    deriveCostPrecision({ unpricedTokens: 1000, pricedTokens: 0, totalUsd: 0 }),
    PRECISION.UNAVAILABLE,
  );
  assert.equal(
    deriveCostPrecision({ unpricedTokens: 1000, pricedTokens: 500, totalUsd: 1.5 }),
    PRECISION.REPORTED_INCOMPLETE,
  );
  assert.equal(
    deriveCostPrecision({ costSource: "provider_reported", totalUsd: 4 }),
    PRECISION.REPORTED,
  );
});

test("replay and restart are idempotent", () => {
  assert.equal(mergeUsagePrecision("estimated", "estimated"), PRECISION.ESTIMATED);
  assert.equal(mergeUsagePrecision("mixed", "mixed"), PRECISION.MIXED);
  assert.equal(mergeUsagePrecision(PRECISION.UNKNOWN, PRECISION.UNKNOWN), PRECISION.UNKNOWN);
  const a = mergeComponentPrecision(
    { input: "exact", output: "estimated" },
    { input: "exact", output: "estimated" },
  );
  assert.deepEqual(a, { input: "exact", output: "estimated" });
});

test("component precision defaults to the row precision and merges per key", () => {
  const components = normalizeComponentPrecision({ output: "estimated" }, "reported");
  assert.equal(components.input, PRECISION.REPORTED);
  assert.equal(components.output, PRECISION.ESTIMATED);
  assert.equal(components.cost, PRECISION.REPORTED);
  const merged = mergeComponentPrecision({ input: "exact" }, { input: "estimated" });
  assert.equal(merged.input, PRECISION.MIXED);
});

test("queue merge keeps the legacy contract for every adapter", () => {
  assert.equal(queueMerge(null, null), null);
  assert.equal(queueMerge("estimated", null), PRECISION.ESTIMATED);
  assert.equal(queueMerge("reported", "estimated"), PRECISION.MIXED);
});

test("archiving keeps tokens byte-identical and the optional split optional", () => {
  const row = {
    session_hash: "h1",
    source: "claude",
    total_tokens: 1234,
    tokens: { total_tokens: 1234, input_tokens: 1000, output_tokens: 234 },
    usage_precision: "estimated",
  };
  const withoutSplit = snapshotSession({ ...row });
  assert.equal(withoutSplit.tokens.total_tokens, 1234);
  assert.equal(withoutSplit.usage_precision, "estimated");
  assert.equal(withoutSplit.usage_precision_by_component, undefined);

  const withSplit = snapshotSession({
    ...row,
    usage_precision_by_component: { input: "exact", output: "estimated", junk: "exact" },
  });
  assert.equal(withSplit.tokens.total_tokens, 1234);
  assert.deepEqual(withSplit.usage_precision_by_component, {
    input: "exact",
    output: "estimated",
  });
});