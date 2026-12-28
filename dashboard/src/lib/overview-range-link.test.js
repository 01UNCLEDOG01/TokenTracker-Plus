import { describe, expect, it } from "vitest";
import { readOverviewRange, writeOverviewRange } from "./overview-range-link";

describe("overview range links", () => {
  it("round trips a custom date without replacing other parameters", () => {
    const range = { period: "custom", from: "2026-12-26", to: "2026-12-26" };
    const query = writeOverviewRange("?app=1", range);
    expect(new URLSearchParams(query).get("app")).toBe("1");
    expect(readOverviewRange(query)).toEqual(range);
    const week = writeOverviewRange(query, { period: "week" });
    expect(new URLSearchParams(week).has("start")).toBe(false);
    expect(new URLSearchParams(week).has("end")).toBe(false);
    expect(readOverviewRange(week)).toEqual({ period: "week" });
  });

  it("rejects invalid dates, reversed ranges and unsupported periods", () => {
    expect(readOverviewRange("?period=custom&start=2026-02-30&end=2026-03-01")).toBeNull();
    expect(readOverviewRange("?period=custom&start=2026-12-27&end=2026-12-26")).toBeNull();
    expect(readOverviewRange("?period=hour")).toBeNull();
  });
});
