import { describe, expect, it } from "vitest";
import { assign, groupSources, matchesRequest, measure, observationWindow, providersFrom, rangeOf,
  selectPeriod, timeSeries, type Entry, type Snapshot } from "./usage";

const today = "2026-12-31";
const entry: Entry = {
  source: "codex", model: "gpt-5", day: today, hour: 8, tokens: 20, billable: 20, referenceUsd: 12,
  funding: "unknown", basis: "model", reportedUsd: 3, reportedCny: null, credits: null, partial: false,
};
const fixture: Snapshot = {
  version: 1, revision: 1, scope: "personal", excludedSources: [], ...observationWindow(today),
  items: [entry,
    { ...entry, source: "demo", funding: "free", tokens: 30, referenceUsd: 8, reportedUsd: null },
    { ...entry, model: null, basis: "official", hour: null, tokens: 40, referenceUsd: null, reportedUsd: null },
    { ...entry, day: "2026-12-01", tokens: 31 },
    { ...entry, day: "2026-12-30", tokens: 1 },
  ],
};

describe("workbench projection", () => {
  it("all presets fit the shared snapshot, including month end, leap dates and year boundaries", () => {
    const expected = { today: 90, yesterday: 1, week: 91, thirty: 91, month: 122 };
    for (const period of Object.keys(expected) as (keyof typeof expected)[]) {
      const range = rangeOf(today, period);
      const slice = selectPeriod(fixture, range.from, range.to)!;
      expect(measure(slice.items).tokens).toBe(expected[period]);
    }
    expect(rangeOf("2024-03-01", "yesterday").from).toBe("2024-02-29");
    expect(rangeOf("2026-01-01", "week").from).toBe("2025-12-26");
    expect(matchesRequest(fixture, today, today)).toBe(false);
    expect(selectPeriod(fixture, "2026-11-29", today)).toBeNull();
  });

  it("manual labels affect only unassigned rows and never mutate the ledger or official overlay", () => {
    const slice = selectPeriod(fixture, today, today)!;
    const result = measure(slice.items);
    expect(result).toMatchObject({ free: 8, reference: 20, reported: 3, official: 40, unpriced: 40, partial: false });
    const adjusted = assign(slice.items, new Map([["codex", "free"], ["demo", "api"]]));
    expect(measure(adjusted)).toMatchObject({ free: 20, freeTokens: 50, reported: 3 });
    expect(adjusted[2].funding).toBe("unknown");
    expect(entry.funding).toBe("unknown");
    expect(measure([]).free).toBeNull();
  });

  it("the daily chart reconciles to the headline, the hourly chart excludes only undated hours", () => {
    const days = timeSeries(fixture.items, fixture.from, fixture.to);
    expect(days.reduce((n, day) => n + day.tokens, 0)).toBe(measure(fixture.items).tokens);
    const hours = timeSeries(selectPeriod(fixture, today, today)!.items, today, today);
    expect(hours).toHaveLength(24);
    expect(hours[8].tokens).toBe(50);
    expect(hours[0].present).toBe(false);
  });

  it("retains empty quotas and partial evidence without carrying account fields or making up percentages", () => {
    const providers = providersFrom({
      codex: { configured: true, account_email: "must-not-pass", primary_window: { used_percent: 100, reset_at: 1800000000 } },
      hidden: { configured: false, primary_window: { used_percent: 10 } },
      claude: { configured: true, five_hour: { utilization: 0 }, seven_day: { utilization: null } },
      other: { configured: true, error: "private-message", primary_window: { used_percent: 60 } },
    });
    expect(providers).toHaveLength(3);
    expect(providers[0].windows[0]).toMatchObject({ remaining: 0, reset: 1800000000000 });
    expect(providers[1].windows).toHaveLength(1);
    expect(providers[1].windows[0].remaining).toBe(100);
    expect(providers[2].windows[0].stale).toBe(true);
    expect(JSON.stringify(providers)).not.toMatch(/must-not-pass|private-message/);
    const groups = groupSources([entry], providers);
    expect(groups.find((g) => g.source === "claude")?.reference).toBeNull();
    expect(groups[0].source).toBe("codex");
  });

  it("cost-partial and unpriced coverage are distinct, matching the backend flags", () => {
    const priced: Entry = { ...entry, day: "2026-12-30", tokens: 10, referenceUsd: 1, partial: false };
    const unpriced: Entry = { ...entry, day: "2026-12-30", source: "local", tokens: 20, referenceUsd: null, partial: false };
    const day = selectPeriod(fixture, "2026-12-30", "2026-12-30")!;
    const twoDay = selectPeriod(fixture, "2026-12-30", today)!;
    // Narrowing the selection recomputes from the filtered items, never reusing
    // the whole response window's totals.
    expect(measure(day.items).tokens).toBe(1);
    expect(measure(twoDay.items).tokens).toBe(91);
    const withDims = { ...fixture, dimensions: { scope: "response-window", usage: { tokens: 91 } } };
    expect(selectPeriod(withDims, "2026-12-30", "2026-12-30")!.dimensions).toBeUndefined();
    const mixed = measure([priced, unpriced]);
    expect(mixed).toMatchObject({ tokens: 30, unpriced: 20, partial: false });
    const costPartial = measure([{ ...priced, partial: true }]);
    expect(costPartial.partial).toBe(true);
    expect(costPartial.unpriced).toBe(0);
  });
});
