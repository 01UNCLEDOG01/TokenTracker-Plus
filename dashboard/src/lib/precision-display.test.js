import { describe, expect, it } from "vitest";
import {
  describePrecisionNotice,
  isEstimatedPrecision,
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
    expect(describePrecisionNotice(null)).toBeNull();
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