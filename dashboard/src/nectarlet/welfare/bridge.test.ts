import { describe, expect, it } from "vitest";
import { mergeEntry, notifyAccountChanges, notifyBatchRegistered, welfareBridgeEnabled } from "./bridge";

describe("welfare bridge merge", () => {
  it("keeps counts and dates monotonic and merges month buckets", () => {
    const merged = mergeEntry(
      { last: "2027-01-01", count: 2, monthKey: "2027-01", monthCount: 1, updatedAt: "2027-01-01T00:00:00.000Z" },
      { last: "2027-01-03", count: 3, monthKey: "2027-01", monthCount: 2, updatedAt: "2027-01-03T00:00:00.000Z" },
    );
    expect(merged).toMatchObject({ last: "2027-01-03", count: 3, monthKey: "2027-01", monthCount: 2 });
    // Older side never lowers a count or date.
    const reversed = mergeEntry(
      { last: "2027-01-03", count: 3, monthKey: "2027-01", monthCount: 2 },
      { last: "2027-01-01", count: 2, monthKey: "2027-01", monthCount: 1 },
    );
    expect(reversed).toMatchObject({ last: "2027-01-03", count: 3, monthCount: 2 });
  });

  it("the side with the newer operation timestamp decides whether the mark is cleared", () => {
    const cleared = mergeEntry(
      { last: "2027-01-02", count: 1, updatedAt: "2027-01-02T01:00:00.000Z" },
      { last: "2027-01-02", count: 1, cleared: "2027-01-02", updatedAt: "2027-01-02T02:00:00.000Z" },
    );
    expect(cleared?.cleared).toBe("2027-01-02");
    expect(cleared?.count).toBe(1);
    const reClaimed = mergeEntry(
      { last: "2027-01-02", count: 1, cleared: "2027-01-02", updatedAt: "2027-01-02T02:00:00.000Z" },
      { last: "2027-01-02", count: 1, updatedAt: "2027-01-02T03:00:00.000Z" },
    );
    expect(reClaimed?.cleared).toBeUndefined();
  });

  it("a new month replaces the month counters instead of summing them", () => {
    const merged = mergeEntry(
      { last: "2027-01-31", count: 5, monthKey: "2027-01", monthCount: 4 },
      { last: "2027-02-01", count: 6, monthKey: "2027-02", monthCount: 1 },
    );
    expect(merged).toMatchObject({ count: 6, monthKey: "2027-02", monthCount: 1 });
  });

  it("stays inert during unit tests so local storage remains the only state", () => {
    expect(welfareBridgeEnabled()).toBe(false);
    expect(() => notifyBatchRegistered([], "2027-01-02")).not.toThrow();
    expect(() => notifyAccountChanges([], [], null)).not.toThrow();
  });
});
