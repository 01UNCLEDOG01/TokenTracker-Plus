import { describe, expect, it } from "vitest";
import {
  componentPrecisionLines,
  coveragePrecisionLines,
  describePrecisionNotice,
  isEstimatedPrecision,
  isPrecisionConsistentWithTotal,
  normalizePrecision,
  precisionBreakdownArgs,
  sessionPrecisionBadgeKey,
} from "./precision-display";

describe("normalizePrecision", () => {
  it("reads legacy null as unknown, never as exact", () => {
    expect(normalizePrecision(null)).toBe("unknown");
    expect(normalizePrecision(undefined)).toBe("unknown");
    expect(normalizePrecision("")).toBe("unknown");
    expect(normalizePrecision("EXACT")).toBe("exact");
  });
});

describe("describePrecisionNotice", () => {
  it("stays silent for a fully measured total", () => {
    expect(describePrecisionNotice({ exact_tokens: 100 })).toBeNull();
  });

  it("labels an estimated total and shows the split", () => {
    const notice = describePrecisionNotice({ estimated_tokens: 90, reported_tokens: 10 });
    expect(notice.kind).toBe("mixed");
    expect(notice.labelKey).toBe("usage.precision.notice.mixed");
    expect(notice.detail.estimated_tokens).toBe(90);
  });

  it("labels a pure estimate", () => {
    const notice = describePrecisionNotice({ precision: "estimated", estimated_tokens: 42 });
    expect(notice.kind).toBe("estimated");
    expect(precisionBreakdownArgs(notice.detail).estimated).toBe(42);
  });

  it("marks unknown coverage as partial data, not as zero", () => {
    const notice = describePrecisionNotice({ unknown_tokens: 500 });
    expect(notice.kind).toBe("partial_data");
    expect(notice.detail.unknown_tokens).toBe(500);
  });

  it("flags mixed estimated + unknown as the worst case", () => {
    const notice = describePrecisionNotice({ estimated_tokens: 10, unknown_tokens: 20 });
    expect(notice.kind).toBe("mixed_partial");
  });

  it("never claims measurement for a cloud aggregate", () => {
    const notice = describePrecisionNotice(
      { scope: "cloud", cloud_verified: false, exact_tokens: 10 },
      { accountView: true },
    );
    expect(notice.kind).toBe("cloud_unverified");
    expect(describePrecisionNotice(null, { accountView: true }).kind).toBe("cloud_unverified");
  });

  it("returns null when the payload carries nothing to disclose", () => {
    expect(describePrecisionNotice({})).toBeNull();
    expect(describePrecisionNotice({ exact_tokens: 500, reported_tokens: 200 })).toBeNull();
  });

  // P06-E ------------------------------------------------------------------

  it("P06-E: a missing route, a 5xx and a timeout read as unverified, not silence", () => {
    for (const fetchState of ["endpoint_missing", "endpoint_error", "timeout", "bad_payload"]) {
      const notice = describePrecisionNotice(null, { fetchState });
      expect(notice).not.toBeNull();
      expect(notice.kind).toBe("unverified");
      expect(notice.labelKey).toBe("usage.precision.notice.unverified");
      expect(notice.detail).toBeNull();
    }
  });

  it("P06-E: an in-flight fetch does not flash a notice", () => {
    expect(describePrecisionNotice(null, { fetchState: "loading" })).toBeNull();
  });

  it("P06-E: a local payload that never arrived is unverified, not verified", () => {
    expect(describePrecisionNotice(null).kind).toBe("unverified");
    expect(describePrecisionNotice(null).reason).toBe("no_payload");
  });

  it("P06-E: a split that does not match the hero total is not attached", () => {
    const notice = describePrecisionNotice(
      { estimated_tokens: 90, measured_tokens: 90 },
      { summaryTotalTokens: 120 },
    );
    expect(notice.kind).toBe("stale");
    expect(notice.reason).toBe("total_mismatch");
    expect(notice.detail).toBeNull();
    // Matching numbers keep the disclosure and the split.
    const matched = describePrecisionNotice(
      { estimated_tokens: 90, measured_tokens: 90 },
      { summaryTotalTokens: 90 },
    );
    expect(matched.kind).toBe("estimated");
    expect(matched.detail.estimated_tokens).toBe(90);
  });

  it("P06-E: consistency ignores a total the caller does not have yet", () => {
    expect(isPrecisionConsistentWithTotal({ measured_tokens: 90 }, null)).toBe(true);
    expect(isPrecisionConsistentWithTotal({ measured_tokens: 90 }, 0)).toBe(false);
    expect(isPrecisionConsistentWithTotal(null, 90)).toBe(false);
  });

  it("P06-E: a client-reported gap still discloses reported, with the gap in detail", () => {
    const notice = describePrecisionNotice({
      precision: "reported_incomplete",
      reported_tokens: 400,
      incomplete_tokens: 400,
      measured_tokens: 400,
    });
    expect(notice.kind).toBe("reported_incomplete");
    expect(notice.labelKey).toBe("usage.precision.notice.reported");
    expect(notice.detail.incomplete_tokens).toBe(400);
  });
});

describe("componentPrecisionLines", () => {
  it("P06-E: only components whose provenance differs from the row are listed", () => {
    const lines = componentPrecisionLines(
      {
        input: { tokens: 300, precision: "reported" },
        output: { tokens: 50, precision: "estimated" },
        reasoning: { tokens: 0, precision: "unavailable" },
      },
      { rowPrecision: "reported" },
    );
    expect(lines).toEqual([{ component: "output", precision: "estimated", tokens: 50 }]);
  });

  it("P06-E: no components means no extra panel content", () => {
    expect(componentPrecisionLines(null)).toEqual([]);
    expect(componentPrecisionLines({ input: { tokens: 0, precision: "exact" } })).toEqual([]);
  });
});

describe("sessionPrecisionBadgeKey", () => {
  it("badges estimated and mixed sessions", () => {
    expect(sessionPrecisionBadgeKey({ usage_precision: "estimated" })).toBe("sessions.badge.estimated");
    expect(sessionPrecisionBadgeKey({ usage_precision: "mixed" })).toBe("sessions.badge.estimated_partial");
  });

  it("keeps legacy unknown rows quiet", () => {
    expect(sessionPrecisionBadgeKey({ usage_precision: null })).toBeNull();
    expect(sessionPrecisionBadgeKey({ usage_precision: "unknown" })).toBeNull();
  });

  it("keeps the credit-estimate badge behaviour", () => {
    expect(sessionPrecisionBadgeKey({ usage_precision: null }, { creditEstimate: true })).toBe(
      "sessions.badge.estimated",
    );
    expect(isEstimatedPrecision("mixed")).toBe(true);
  });
});
describe("coveragePrecisionLines (P06-B2)", () => {
  const payload = (coverage) => ({
    precision: "exact",
    exact_tokens: 100,
    measured_tokens: 100,
    coverage,
  });

  it("states collection and dimension axes separately, never as complete by default", () => {
    const lines = coveragePrecisionLines(
      payload({
        precision_complete: true,
        precision_claim: "verified",
        collection_complete: null,
        dimensions_verified: false,
      }),
    );
    // A verified precision axis is already on the one-line notice: no repeat.
    expect(lines).toEqual([
      {
        axis: "collection",
        status: "unverified",
        labelKey: "usage.precision.axis.collection_unverified",
      },
      {
        axis: "dimensions",
        status: "unverified",
        labelKey: "usage.precision.axis.dimensions_unverified",
      },
    ]);
  });

  it("reads an old payload without coverage as unverified, not as verified", () => {
    const lines = coveragePrecisionLines({ precision: "exact", measured_tokens: 100 });
    expect(lines.map((line) => line.status)).toEqual(["unverified", "unverified"]);
  });

  it("only shows a complete claim when the axes were explicitly attested", () => {
    const lines = coveragePrecisionLines(
      payload({ precision_claim: "verified", collection_complete: true, dimensions_verified: true }),
    );
    expect(lines.map((line) => line.labelKey)).toEqual([
      "usage.precision.axis.collection_complete",
      "usage.precision.axis.dimensions_verified",
    ]);
  });

  it("states a limited precision axis and provably incomplete collection", () => {
    const lines = coveragePrecisionLines(
      payload({
        precision_claim: "partial",
        collection_complete: false,
        dimensions_verified: false,
      }),
    );
    expect(lines[0]).toEqual({
      axis: "precision",
      status: "partial",
      labelKey: "usage.precision.axis.precision_partial",
    });
    expect(lines[1].labelKey).toBe("usage.precision.axis.collection_partial");
  });

  it("says unavailable when nothing verified was counted, and never throws", () => {
    const lines = coveragePrecisionLines(
      payload({ precision_claim: "unavailable", collection_complete: null, dimensions_verified: false }),
    );
    expect(lines[0].labelKey).toBe("usage.precision.axis.precision_unavailable");
    expect(coveragePrecisionLines(null)).toEqual([]);
    expect(coveragePrecisionLines("nope")).toEqual([]);
  });
});
