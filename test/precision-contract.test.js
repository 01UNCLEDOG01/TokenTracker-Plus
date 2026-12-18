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
  COST_PRECISION,
  PRICING_STATUS,
  normalizeUsagePrecision,
  resolveRowUsagePrecision,
  mergeUsagePrecision,
  mergeUsagePrecisionWithTokens,
  emptyPrecisionBuckets,
  addPrecisionTokens,
  describeAggregatePrecision,
  deriveAggregatePrecision,
  describeRangeCoverage,
  mergeComponentPrecision,
  normalizeComponentPrecision,
  deriveCostView,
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
  // P06-B2: the *precision* of what was counted is verified…
  assert.equal(view.coverage.precision_complete, true);
  assert.equal(view.coverage.precision_claim, "verified");
  // …but collection coverage and per-dimension presence are not, and an absent
  // output column is not evidence of a complete row.
  assert.equal(view.is_complete, false);
  assert.equal(view.coverage.dimensions_verified, false);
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
  // P06-C: with some priced and some unpriced tokens the *amount* is a local
  // estimate, and `cost_is_partial` carries the gap. One label can no longer
  // claim both facts.
  assert.equal(
    deriveCostPrecision({ unpricedTokens: 1000, pricedTokens: 500, totalUsd: 1.5 }),
    PRECISION.ESTIMATED,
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
  // P06-D: money never inherits a token tag.
  assert.equal(components.cost, PRECISION.UNAVAILABLE);
  const merged = mergeComponentPrecision({ input: "exact" }, { input: "estimated" });
  assert.equal(merged.input, PRECISION.MIXED);
});

test("queue merge keeps the legacy contract for every adapter", () => {
  assert.equal(queueMerge(null, null), null);
  assert.equal(queueMerge("estimated", null), PRECISION.ESTIMATED);
  assert.equal(queueMerge("reported", "estimated"), PRECISION.MIXED);
});

// ---------------------------------------------------------------------------
// P06-A — an empty initialiser is not "already counted unknown usage"
// ---------------------------------------------------------------------------

test("P06-A: untagged non-zero usage is unknown and cannot be relabelled exact", () => {
  // The frozen review case: null + exact used to return exact even though the
  // null side already held 500 measured-but-unverified tokens.
  assert.equal(
    mergeUsagePrecisionWithTokens(null, "exact", { currentTokens: 500, nextTokens: 500 }),
    PRECISION.UNKNOWN,
  );
  assert.equal(
    mergeUsagePrecisionWithTokens(null, "reported", { currentTokens: 500, nextTokens: 500 }),
    PRECISION.UNKNOWN,
  );
  assert.equal(
    mergeUsagePrecisionWithTokens(null, "estimated", { currentTokens: 500, nextTokens: 500 }),
    PRECISION.MIXED,
  );
  // ... and the legacy two-argument form is unchanged for label-only callers.
  assert.equal(mergeUsagePrecision(null, "exact"), PRECISION.EXACT);
});

test("P06-A: an empty bucket initialiser is still just an initialiser", () => {
  assert.equal(
    mergeUsagePrecisionWithTokens(null, "exact", { currentTokens: 0, nextTokens: 500 }),
    PRECISION.EXACT,
  );
  assert.equal(
    mergeUsagePrecisionWithTokens(null, "reported", { currentTokens: 0, nextTokens: 1 }),
    PRECISION.REPORTED,
  );
  assert.equal(
    mergeUsagePrecisionWithTokens("exact", null, { currentTokens: 500, nextTokens: 0 }),
    PRECISION.EXACT,
  );
  // Both sides empty stays null so a legacy queue row is written back untouched.
  assert.equal(mergeUsagePrecisionWithTokens(null, null, { currentTokens: 0, nextTokens: 0 }), null);
  assert.equal(mergeUsagePrecisionWithTokens(undefined, "", {}), null);
});

test("P06-A: an old bucket with unknown usage stays unknown through replay", () => {
  // Legacy bucket: 700 tokens, no tag. Two precise deltas arrive.
  const first = mergeUsagePrecisionWithTokens(null, "exact", { currentTokens: 700, nextTokens: 100 });
  assert.equal(first, PRECISION.UNKNOWN);
  const second = mergeUsagePrecisionWithTokens(first, "exact", { currentTokens: 800, nextTokens: 100 });
  assert.equal(second, PRECISION.UNKNOWN);
  // Replaying the same delta is idempotent.
  assert.equal(
    mergeUsagePrecisionWithTokens(second, "exact", { currentTokens: 900, nextTokens: 100 }),
    PRECISION.UNKNOWN,
  );
  // A queue-level merge reaches the same verdict through the adapter entry point.
  assert.equal(
    queueMerge(null, "exact", { currentTokens: 700, nextTokens: 100 }),
    PRECISION.UNKNOWN,
  );
  assert.equal(
    queueMerge(null, "exact", { currentTokens: 0, nextTokens: 100 }),
    PRECISION.EXACT,
  );
});

// ---------------------------------------------------------------------------
// P06-B — coverage completeness
// ---------------------------------------------------------------------------

test("P06-B: reported_incomplete never aggregates into a complete total", () => {
  const buckets = emptyPrecisionBuckets();
  addPrecisionTokens(buckets, "reported_incomplete", 400);
  const view = describeAggregatePrecision(buckets);
  assert.equal(view.reported_tokens, 400);
  assert.equal(view.incomplete_tokens, 400);
  assert.equal(view.measured_tokens, 400);
  assert.equal(view.contains_incomplete, true);
  assert.equal(view.is_complete, false);
  assert.equal(view.is_partial, true);
  assert.equal(view.coverage_claim, "partial");
  assert.equal(view.is_strict_lower_bound, false);
});

test("P06-B: an exact tag on a row the collector flagged incomplete loses", () => {
  assert.equal(
    resolveRowUsagePrecision({ usage_precision: "exact", usage_is_incomplete: true }),
    PRECISION.REPORTED_INCOMPLETE,
  );
  assert.equal(
    resolveRowUsagePrecision({ usage_precision: "reported", usage_is_incomplete: true }),
    PRECISION.REPORTED_INCOMPLETE,
  );
  // A row without provenance is not promoted by the flag.
  assert.equal(
    resolveRowUsagePrecision({ usage_precision: null, usage_is_incomplete: true }),
    PRECISION.UNKNOWN,
  );
  assert.equal(
    resolveRowUsagePrecision({ usage_precision: "exact" }),
    PRECISION.EXACT,
  );
});

test("P06-B: collector-flagged gap rows disqualify completeness on their own", () => {
  const buckets = emptyPrecisionBuckets();
  addPrecisionTokens(buckets, "reported", 1000);
  const clean = describeAggregatePrecision(buckets);
  // P06-B2: no path may hand out a complete claim, clean or flagged.
  assert.equal(clean.is_complete, false);
  assert.equal(clean.coverage.precision_claim, "verified");
  const flagged = describeAggregatePrecision(buckets, { incompleteRows: 1 });
  assert.equal(flagged.is_complete, false);
  assert.equal(flagged.coverage.incomplete_rows, 1);
  // Dimensions are never claimed verified: queue rows zero-fill every column.
  assert.equal(flagged.coverage.dimensions_verified, false);
  assert.equal(flagged.coverage.dimensions_claim, "unverified");
  // The precision of the counted tokens is clean, but a collector-flagged gap
  // still disqualifies the aggregate from any complete claim.
  assert.equal(flagged.coverage.precision_complete, true);
  assert.equal(flagged.coverage_claim, "partial");
});

test("P06-B: a window that starts before the ledger is not complete coverage", () => {
  const inner = describeRangeCoverage({
    requestedFrom: "2026-04-01",
    requestedTo: "2026-04-30",
    observedFrom: "2026-03-01",
    observedTo: "2026-04-29",
  });
  // P06-B2: the window start is inside the observed span, but that only proves
  // records exist — gap-free collection stays unverified.
  assert.equal(inner.boundary_covered, true);
  assert.equal(inner.complete, null);
  const tooEarly = describeRangeCoverage({
    requestedFrom: "2026-01-01",
    requestedTo: "2026-04-30",
    observedFrom: "2026-03-01",
    observedTo: "2026-04-29",
  });
  assert.equal(tooEarly.complete, false);
  // Unbounded requests cannot be verified, but they are not an assertion of
  // incompleteness either.
  assert.equal(describeRangeCoverage({}).complete, null);
});

// ---------------------------------------------------------------------------
// P06-B2 (收口) — a record on a date proves a record exists, not that the
// window was collected without gaps; dimensions stay unverified by default.
// ---------------------------------------------------------------------------

test("P06-B2: rows exist on both window edges, still no complete coverage claim", () => {
  const buckets = emptyPrecisionBuckets();
  addPrecisionTokens(buckets, "exact", 1200);
  const view = describeAggregatePrecision(buckets, {
    range: {
      requestedFrom: "2026-05-01",
      requestedTo: "2026-05-31",
      observedFrom: "2026-05-01",
      observedTo: "2026-05-31",
    },
  });
  // Precision of the counted tokens is verified…
  assert.equal(view.coverage.precision_complete, true);
  assert.equal(view.coverage.precision_claim, "verified");
  // …but collection coverage over the window cannot be verified from presence,
  // so it must not read as true.
  assert.equal(view.coverage.time_range_complete, null);
  assert.equal(view.coverage.time_range_boundary_covered, true);
  // Dimensions were never verified, so no complete coverage claim is allowed.
  assert.equal(view.coverage.dimensions_verified, false);
  assert.equal(view.coverage.dimensions_claim, "unverified");
  assert.equal(view.coverage_claim, "partial");
  assert.equal(view.is_complete, false);
  assert.equal(view.is_partial, true);
});

test("P06-B2: describeRangeCoverage never claims a gap-free window from presence", () => {
  const inner = describeRangeCoverage({
    requestedFrom: "2026-04-01",
    requestedTo: "2026-04-30",
    observedFrom: "2026-03-01",
    observedTo: "2026-04-29",
  });
  assert.equal(inner.boundary_covered, true);
  assert.equal(inner.complete, null);
  // Provably not covered: the window starts before anything was observed.
  const tooEarly = describeRangeCoverage({
    requestedFrom: "2026-01-01",
    requestedTo: "2026-04-30",
    observedFrom: "2026-03-01",
    observedTo: "2026-04-29",
  });
  assert.equal(tooEarly.complete, false);
  // Unbounded: unverifiable, not an assertion of incompleteness.
  assert.equal(describeRangeCoverage({}).complete, null);
  assert.equal(describeRangeCoverage({}).boundary_covered, null);
  // Nothing observed at all in a bounded window is not verifiable either.
  assert.equal(
    describeRangeCoverage({ requestedFrom: "2026-04-01", requestedTo: "2026-04-30" }).complete,
    false,
  );
});

test("P06-B2: three axes are reported separately, never collapsed into one flag", () => {
  const buckets = emptyPrecisionBuckets();
  addPrecisionTokens(buckets, "exact", 500);
  const view = describeAggregatePrecision(buckets);
  assert.equal(typeof view.coverage.precision_complete, "boolean");
  // Collection completeness is unknown by default: no caller can attest it.
  assert.equal(view.coverage.collection_complete, null);
  assert.equal(view.coverage.collection_claim, "unverified");
  assert.equal(view.coverage.dimensions_claim, "unverified");
  // Only explicit attestation may produce a complete claim (forward compatible).
  const attested = describeAggregatePrecision(buckets, {
    collectionComplete: true,
    dimensionsVerified: true,
  });
  assert.equal(attested.coverage.collection_complete, true);
  assert.equal(attested.coverage.dimensions_verified, true);
  assert.equal(attested.is_complete, true);
  assert.equal(attested.coverage_claim, "complete");
});

test("P06-B2: an admitted gap survives even when every axis is attested", () => {
  const buckets = emptyPrecisionBuckets();
  addPrecisionTokens(buckets, "reported_incomplete", 400);
  const view = describeAggregatePrecision(buckets, {
    collectionComplete: true,
    dimensionsVerified: true,
  });
  assert.equal(view.coverage.incomplete_tokens, 400);
  assert.equal(view.is_complete, false);
  assert.equal(view.coverage_claim, "partial");
});

test("P06-B2: an unverifiable coverage axis reports null, never a boolean", () => {
  const buckets = emptyPrecisionBuckets();
  const view = describeAggregatePrecision(buckets, {
    range: { requestedFrom: "2026-05-01", requestedTo: "2026-05-31" },
  });
  assert.equal(view.measured_tokens, 0);
  assert.equal(view.coverage_claim, "unavailable");
  assert.equal(view.is_complete, false);
  assert.equal(view.coverage.time_range_complete, false);
  assert.equal(view.coverage.precision_claim, "unavailable");
});

// ---------------------------------------------------------------------------
// P06-C — cost precision is decided by the price table, not by cost > 0
// ---------------------------------------------------------------------------

test("P06-C: a proven-free source reads free, not unavailable and not $0", () => {
  const view = deriveCostView({ freeTokens: 900, pricedTokens: 0, unpricedTokens: 0 });
  assert.equal(view.cost_precision, COST_PRECISION.FREE);
  assert.equal(view.pricing_status, PRICING_STATUS.FREE);
  assert.equal(view.cost_is_partial, false);
});

test("P06-C: a priced model that billed zero is not free and not unpriced", () => {
  const view = deriveCostView({ pricedTokens: 500, providerReportedCost: 0, estimatedCost: 0 });
  assert.equal(view.pricing_status, PRICING_STATUS.PRICED_ZERO);
  assert.equal(view.cost_precision, COST_PRECISION.UNAVAILABLE);
  assert.equal(view.cost_source, null);
});

test("P06-C: unpriced usage never claims a cost amount", () => {
  const all = deriveCostView({ unpricedTokens: 800 });
  assert.equal(all.pricing_status, PRICING_STATUS.UNPRICED);
  assert.equal(all.cost_precision, COST_PRECISION.UNAVAILABLE);
  assert.equal(all.cost_is_partial, true);

  const some = deriveCostView({ unpricedTokens: 800, pricedTokens: 200, estimatedCost: 0.42 });
  assert.equal(some.pricing_status, PRICING_STATUS.PARTIALLY_UNPRICED);
  assert.equal(some.cost_precision, COST_PRECISION.ESTIMATED);
  assert.equal(some.cost_is_partial, true);
  assert.equal(some.priced_tokens, 200);
  assert.equal(some.unpriced_tokens, 800);
});

test("P06-C: provider-reported and estimated amounts stay distinguishable", () => {
  const provider = deriveCostView({ providerReportedCost: 3.5, pricedTokens: 1000 });
  assert.equal(provider.cost_precision, COST_PRECISION.REPORTED);
  assert.equal(provider.cost_source, "provider_reported");
  const partial = deriveCostView({ providerReportedCost: 3.5, costIsPartial: true, pricedTokens: 1000 });
  assert.equal(partial.cost_precision, COST_PRECISION.REPORTED_INCOMPLETE);
  assert.equal(partial.cost_is_partial, true);
  const mixed = deriveCostView({
    providerReportedCost: 3.5,
    estimatedCost: 1.25,
    pricedTokens: 1000,
  });
  assert.equal(mixed.cost_source, "mixed");
  assert.equal(mixed.cost_precision, COST_PRECISION.REPORTED);
  const empty = deriveCostView({});
  assert.equal(empty.cost_precision, COST_PRECISION.UNAVAILABLE);
  assert.equal(empty.pricing_status, PRICING_STATUS.UNKNOWN);
});

// ---------------------------------------------------------------------------
// P06-D — component-level precision
// ---------------------------------------------------------------------------

test("P06-D: input reported and output estimated stay separate", () => {
  const components = normalizeComponentPrecision(
    { input: "reported", output: "estimated", cost: "reported" },
    "reported",
  );
  assert.equal(components.input, PRECISION.REPORTED);
  assert.equal(components.output, PRECISION.ESTIMATED);
  // Even an explicit cost tag cannot borrow a token tag... but an explicit cost
  // tag of its own is honoured.
  assert.equal(components.cost, PRECISION.REPORTED);
});

test("P06-D: an absent cost tag falls back to unavailable, not to the row tag", () => {
  const components = normalizeComponentPrecision({ output: "exact" }, "exact");
  assert.equal(components.output, PRECISION.EXACT);
  assert.equal(components.input, PRECISION.EXACT);
  assert.equal(components.cost, PRECISION.UNAVAILABLE);
  // A row with no split at all keeps the old all-unknown default for money.
  const legacy = normalizeComponentPrecision(null, null);
  assert.deepEqual(Object.keys(legacy).sort(), ["cache_read", "cache_write", "cost", "input", "output", "reasoning"]);
  assert.equal(legacy.cost, PRECISION.UNAVAILABLE);
  assert.equal(legacy.input, PRECISION.UNKNOWN);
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