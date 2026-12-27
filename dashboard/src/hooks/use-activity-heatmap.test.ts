import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fetchCloudUsageDaily, fetchCloudUsageHeatmap } from "../lib/api";
import { useActivityHeatmap } from "./use-activity-heatmap";

vi.mock("../lib/api", () => ({
  fetchCloudUsageDaily: vi.fn(),
  fetchCloudUsageHeatmap: vi.fn(),
  getUsageDaily: vi.fn(),
  getUsageHeatmap: vi.fn(),
}));
vi.mock("../lib/auth-token", () => ({
  isAccessTokenReady: () => true,
  resolveAuthAccessToken: async (token: any) => token || "test-token",
}));
vi.mock("../lib/mock-data", () => ({ isMockEnabled: () => false }));

describe("useActivityHeatmap request ordering", () => {
  beforeEach(() => {
    vi.mocked(fetchCloudUsageHeatmap).mockReset();
    vi.mocked(fetchCloudUsageDaily).mockReset();
    window.localStorage.clear();
  });

  it("ignores a late response from a previous device scope", async () => {
    let resolveOld: (value: any) => void = () => {};
    let resolveNew: (value: any) => void = () => {};
    vi.mocked(fetchCloudUsageHeatmap).mockImplementation(({ device }: any) =>
      new Promise((resolve) => {
        if (device === "old-device") resolveOld = resolve;
        else resolveNew = resolve;
      }),
    );

    const { result, rerender } = renderHook(
      ({ deviceId }) =>
        useActivityHeatmap({
          baseUrl: "https://app.example-dashboard.com",
          cacheKey: "heatmap-race",
          weeks: 4,
          timeZone: "UTC",
          accountView: true,
          accountAccessToken: "jwt-token",
          deviceId,
          now: new Date("2026-08-20T12:00:00Z"),
        }),
      { initialProps: { deviceId: "old-device" } },
    );

    await waitFor(() => expect(fetchCloudUsageHeatmap).toHaveBeenCalledTimes(1));
    rerender({ deviceId: "new-device" });
    await waitFor(() => expect(fetchCloudUsageHeatmap).toHaveBeenCalledTimes(2));

    await act(async () =>
      resolveNew({
        weeks: [[{ day: "2026-08-20", level: 2, total_tokens: 200 }]],
        active_days: 1,
        marker: "new",
      }),
    );
    await waitFor(() => expect(result.current.heatmap?.marker).toBe("new"));

    await act(async () =>
      resolveOld({
        weeks: [[{ day: "2026-08-20", level: 1, total_tokens: 100 }]],
        active_days: 1,
        marker: "old",
      }),
    );
    expect(result.current.heatmap?.marker).toBe("new");
    expect(result.current.loading).toBe(false);
  });

  it("uses account daily rows when the heatmap response falls back to this device", async () => {
    vi.mocked(fetchCloudUsageHeatmap).mockResolvedValue({
      account_view_fallback: "transient-timeout",
      weeks: [[{ day: "2026-12-26", level: 1, total_tokens: 100 }]],
    });
    vi.mocked(fetchCloudUsageDaily).mockResolvedValue({
      data: [{ day: "2026-12-26", total_tokens: 500, total_cost_usd: 3,
        models: { openai: 400 } }],
    });
    const { result } = renderHook(() => useActivityHeatmap({
      accountView: true, accountAccessToken: "jwt-token", weeks: 4,
      now: new Date("2026-12-27T12:00:00Z"),
    }));

    await waitFor(() => expect(result.current.daily).toHaveLength(1));
    expect(result.current.heatmap.weeks.flat().find((cell: any) => cell?.day === "2026-12-26"))
      .toMatchObject({ value: 500, cost: 3, models: { openai: 400 } });
  });

  it("only applies the newest of overlapping manual refreshes", async () => {
    const resolvers: Array<(value: any) => void> = [];
    vi.mocked(fetchCloudUsageHeatmap).mockImplementation(
      () => new Promise((resolve) => resolvers.push(resolve)),
    );

    const { result } = renderHook(() =>
      useActivityHeatmap({
        baseUrl: "https://app.example-dashboard.com",
        cacheKey: "heatmap-manual-race",
        weeks: 4,
        timeZone: "UTC",
        accountView: true,
        accountAccessToken: "jwt-token",
        now: new Date("2026-08-20T12:00:00Z"),
      }),
    );
    await waitFor(() => expect(fetchCloudUsageHeatmap).toHaveBeenCalledTimes(1));

    let firstRefresh: Promise<void> = Promise.resolve();
    let secondRefresh: Promise<void> = Promise.resolve();
    await act(async () => {
      firstRefresh = result.current.refresh();
    });
    await waitFor(() => expect(fetchCloudUsageHeatmap).toHaveBeenCalledTimes(2));

    await act(async () => {
      secondRefresh = result.current.refresh();
    });
    await waitFor(() => expect(fetchCloudUsageHeatmap).toHaveBeenCalledTimes(3));

    await act(async () =>
      resolvers[2]?.({
        weeks: [[{ day: "2026-08-20", level: 2, total_tokens: 200 }]],
        marker: "latest",
      }),
    );
    await waitFor(() => expect(result.current.heatmap?.marker).toBe("latest"));
    await act(async () =>
      resolvers[1]?.({
        weeks: [[{ day: "2026-08-20", level: 1, total_tokens: 100 }]],
        marker: "stale",
      }),
    );
    await firstRefresh;
    await secondRefresh;

    // Release the mount request as well so the test leaves no pending work.
    await act(async () =>
      resolvers[0]?.({
        weeks: [[{ day: "2026-08-20", level: 1, total_tokens: 100 }]],
        marker: "mount",
      }),
    );

    expect(result.current.heatmap?.marker).toBe("latest");
    expect(result.current.loading).toBe(false);
  });
});

describe("useActivityHeatmap 数据快照时间（2026-11-16：跨设备数据落库后数字会变，快照必须可对账）", () => {
  beforeEach(() => {
    vi.mocked(fetchCloudUsageHeatmap).mockReset();
    vi.mocked(fetchCloudUsageDaily).mockReset();
    window.localStorage.clear();
  });

  it("成功抓取后暴露 fetchedAt（ISO 可解析）", async () => {
    vi.mocked(fetchCloudUsageHeatmap).mockResolvedValue({
      weeks: [[{ day: "2026-08-20", level: 2, total_tokens: 200 }]],
      active_days: 1,
    });
    const { result } = renderHook(() =>
      useActivityHeatmap({
        baseUrl: "https://app.example-dashboard.com",
        cacheKey: "heatmap-ts-ok",
        weeks: 4,
        timeZone: "UTC",
        accountView: true,
        accountAccessToken: "jwt-token",
        now: new Date("2026-08-20T12:00:00Z"),
      }),
    );
    await waitFor(() => expect(result.current.fetchedAt).toBeTruthy());
    expect(Number.isFinite(Date.parse(result.current.fetchedAt as string))).toBe(true);
    expect(result.current.source).toBe("edge");
  });

  it("热力图+日账双失败回落缓存时保留快照时间且不冒充新数据", async () => {
    vi.mocked(fetchCloudUsageHeatmap).mockResolvedValueOnce({
      weeks: [[{ day: "2026-08-20", level: 2, total_tokens: 200 }]],
      active_days: 1,
    });
    const { result } = renderHook(() =>
      useActivityHeatmap({
        baseUrl: "https://app.example-dashboard.com",
        cacheKey: "heatmap-ts-cache",
        weeks: 4,
        timeZone: "UTC",
        accountView: true,
        accountAccessToken: "jwt-token",
        now: new Date("2026-08-20T12:00:00Z"),
      }),
    );
    await waitFor(() => expect(result.current.fetchedAt).toBeTruthy());

    vi.mocked(fetchCloudUsageHeatmap).mockRejectedValueOnce(new Error("heatmap busy"));
    vi.mocked(fetchCloudUsageDaily).mockRejectedValueOnce(new Error("daily busy"));
    await act(async () => {
      await result.current.refresh();
    });
    await waitFor(() => expect(result.current.source).toBe("cache"));
    expect(result.current.fetchedAt).toBeTruthy();
    expect(Number.isFinite(Date.parse(result.current.fetchedAt as string))).toBe(true);
    expect(result.current.error).toBe(null);
  });

  it("hides and never caches local figures when both account endpoints fall back", async () => {
    vi.mocked(fetchCloudUsageHeatmap).mockResolvedValueOnce({
      weeks: [[{ day: "2026-08-20", level: 1, total_tokens: 100 }]],
      active_days: 1,
      account_view_fallback: true,
    });
    vi.mocked(fetchCloudUsageDaily).mockResolvedValueOnce({
      account_view_fallback: true,
      data: [{ day: "2026-08-20", total_tokens: 100 }],
    });
    const { result } = renderHook(() =>
      useActivityHeatmap({
        baseUrl: "https://app.example-dashboard.com",
        cacheKey: "heatmap-fallback-nocache",
        weeks: 4,
        timeZone: "UTC",
        accountView: true,
        accountAccessToken: "jwt-token",
        now: new Date("2026-08-20T12:00:00Z"),
      }),
    );
    await waitFor(() => expect(result.current.error).toBeTruthy());
    expect(result.current.heatmap).toBeNull();
    expect(result.current.daily).toEqual([]);
    const cachedKeys = Object.keys(window.localStorage).filter((k) => k.includes("heatmap-fallback-nocache"));
    expect(cachedKeys).toHaveLength(0);
  });
});
