import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getHeatmapRangeLocal } from "../lib/activity-heatmap";
import { getRangeForPeriod } from "../lib/date-range";
import { useDashboardDay } from "./use-dashboard-day";

import { getUsageHeatmap } from "../lib/api";
import { useActivityHeatmap } from "./use-activity-heatmap";

vi.mock("../lib/api", () => ({ getUsageHeatmap: vi.fn(), getUsageDaily: vi.fn() }));
vi.mock("../lib/auth-token", () => ({
  isAccessTokenReady: () => true,
  resolveAuthAccessToken: async () => "test",
}));
vi.mock("../lib/mock-data", () => ({ isMockEnabled: () => false }));

describe("dashboard local day", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 31, 23, 59, 59, 900));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("advances the day range, daily cutoff and heatmap together", () => {
    const { result, unmount } = renderHook(() => useDashboardDay(null));
    expect(result.current.todayKey).toBe("2026-12-31");
    act(() => vi.advanceTimersByTime(100));
    const { now, todayKey, timeZone, tzOffsetMinutes } = result.current;
    expect(todayKey).toBe("2027-01-01");
    expect(getRangeForPeriod("day", { now, timeZone, offsetMinutes: tzOffsetMinutes }))
      .toEqual({ from: todayKey, to: todayKey });
    expect(getHeatmapRangeLocal({ now }).to).toBe(todayKey);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("requests and displays the new local heatmap cell without manual refresh", async () => {
    vi.mocked(getUsageHeatmap).mockImplementation(async ({ to }: any) => ({
      weeks: [[{ day: to, total_tokens: 42, level: 1 }]],
    }));
    const { result, unmount } = renderHook(() => {
      const { now, timeZone, tzOffsetMinutes } = useDashboardDay(null);
      return useActivityHeatmap({ now, timeZone, tzOffsetMinutes, guestAllowed: true, weeks: 52 });
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(result.current.heatmap.weeks[0][0].day).toBe("2026-12-31");
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    expect(getUsageHeatmap).toHaveBeenCalledTimes(2);
    expect(result.current.heatmap.weeks[0][0].day).toBe("2027-01-01");
    unmount();
  });

  it.each(["focus", "pageshow", "visibilitychange"])("catches up on %s after sleep", (event) => {
    const { result, unmount } = renderHook(() => useDashboardDay(null));
    const target = event === "visibilitychange" ? document : window;
    vi.setSystemTime(new Date(2027, 0, 3, 8));
    act(() => { target.dispatchEvent(new Event(event)); });
    expect(result.current.todayKey).toBe("2027-01-03");
    const snapshot = result.current;
    act(() => { target.dispatchEvent(new Event(event)); });
    expect(result.current).toBe(snapshot);
    unmount();
  });

  it("keeps a pinned demo date", () => {
    const pinned = new Date(2025, 4, 1);
    const { result, unmount } = renderHook(() => useDashboardDay(pinned));
    act(() => vi.advanceTimersByTime(100));
    expect(result.current.todayKey).toBe("2025-05-01");
    unmount();
  });
});
