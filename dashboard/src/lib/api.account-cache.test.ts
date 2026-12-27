import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  fetchCloudUsageSummary, fetchCloudUsageDaily, fetchCloudUsageHeatmap,
  getUsageHeatmap, getUsageLimits, getUserStatus, getUsageSummary, invalidateAccountResponseCache,
  invalidateLocalUsageResponseCache,
} from "./api";
import { expandHeatmapCompact } from "./heatmap-compact";

vi.mock("./insforge-config", () => ({
  // Local-first fork: an explicitly configured instance, not a bundled
  // official backend.
  getInsforgeRemoteUrl: () => "https://config.example.insforge.app",
  getInsforgeAnonKey: () => "anon-key",
}));
vi.mock("./mock-data", () => ({ isMockEnabled: () => false }));
vi.mock("./local-api-auth", () => ({
  getLocalApiAuthHeaders: async () => ({ "x-tokentracker-local-auth": "local-token" }),
}));

function jwt(sub = "one", nonce = 1, exp = Date.now() / 1000 + 3600) {
  const encode = (value: any) => btoa(JSON.stringify(value)).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
  return `${encode({ alg: "HS256" })}.${encode({ sub, exp, nonce })}.signature`;
}
const json = (value: any, status = 200) => new Response(JSON.stringify(value), {
  status, headers: { "Content-Type": "application/json" },
});
const compact = {
  format: "compact", from: "2026-09-28", to: "2026-10-04", week_starts_on: "mon",
  active_days: 2, streak_days: 0, max_value: 100,
  model_names: ["gpt-5.4", "claude-opus-5"],
  days: [["2026-09-28", 25, [0, 10, 1, 15]], ["2026-10-01", 100, [1, 100]], ["2026-10-02", 0, []]],
};

beforeEach(() => {
  invalidateAccountResponseCache();
  // The local usage aggregate GETs carry their own 30s TTL cache; without this
  // a localhost fetch from an earlier case would satisfy a later one and the
  // fetch spy would see zero calls.
  invalidateLocalUsageResponseCache();
});
afterEach(() => {
  invalidateAccountResponseCache();
  invalidateLocalUsageResponseCache();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("account response cache", () => {
  // These cases assert the cloud fast path. jsdom defaults `location.hostname`
  // to "localhost", where api.ts now routes the same reads to the local CLI
  // server instead (it folds in the Qoder merges, which the cloud aggregate
  // cannot hold). Pin a public host so each of them really measures the cloud
  // path rather than the localhost one.
  beforeEach(() => {
    vi.stubGlobal("window", {
      location: { hostname: "www.example-dashboard.com", origin: "https://www.example-dashboard.com" },
    });
  });

  it("uses 120s for summary and 300s for chart reads, while invalidation forces a fetch", async () => {
    vi.useFakeTimers();
    let count = 0;
    const fetch = vi.fn(async () => json({ value: ++count }));
    vi.stubGlobal("fetch", fetch);
    const args = { accessToken: jwt(), from: "2026-10-01", to: "2026-10-02" };
    expect(await fetchCloudUsageSummary(args)).toEqual({ value: 1 });
    expect(await fetchCloudUsageDaily(args)).toEqual({ value: 2 });
    vi.advanceTimersByTime(60_000);
    expect(await fetchCloudUsageSummary(args)).toEqual({ value: 1 });
    expect(await fetchCloudUsageDaily(args)).toEqual({ value: 2 });
    vi.advanceTimersByTime(60_000);
    expect(await fetchCloudUsageSummary(args)).toEqual({ value: 3 });
    expect(await fetchCloudUsageDaily(args)).toEqual({ value: 2 });
    invalidateAccountResponseCache();
    expect(await fetchCloudUsageDaily(args)).toEqual({ value: 4 });
    expect(fetch).toHaveBeenCalledTimes(4);
    vi.advanceTimersByTime(300_000);
    expect(await fetchCloudUsageDaily(args)).toEqual({ value: 5 });
  });

  it("validates rotated tokens before sharing the account cache and never shares users", async () => {
    let count = 0;
    vi.stubGlobal("fetch", vi.fn(async () => json({ value: ++count })));
    const token = jwt();
    const rotated = jwt("one", 2);
    expect(await fetchCloudUsageSummary({ accessToken: token })).toEqual({ value: 1 });
    expect(await fetchCloudUsageSummary({ accessToken: rotated })).toEqual({ value: 2 });
    expect(await fetchCloudUsageSummary({ accessToken: token })).toEqual({ value: 2 });
    expect(await fetchCloudUsageSummary({ accessToken: jwt("two") })).toEqual({ value: 3 });
  });

  it("rejects an unverified JWT with the same sub and evicts old data after 401", async () => {
    const fetch = vi.fn().mockResolvedValueOnce(json({ value: 1 }))
      .mockResolvedValueOnce(json({}, 401)).mockResolvedValueOnce(json({ value: 3 }));
    vi.stubGlobal("fetch", fetch);
    const valid = jwt();
    await fetchCloudUsageSummary({ accessToken: valid });
    await expect(fetchCloudUsageSummary({ accessToken: jwt("one", 666) })).rejects.toMatchObject({ status: 401 });
    expect(await fetchCloudUsageSummary({ accessToken: valid })).toEqual({ value: 3 });
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("does not fall back to stale data for an expired JWT", async () => {
    vi.useFakeTimers();
    const token = jwt("one", 1, Date.now() / 1000 + 1);
    const fetch = vi.fn(async () => json({ value: 1 }));
    vi.stubGlobal("fetch", fetch);
    await fetchCloudUsageSummary({ accessToken: token });
    vi.advanceTimersByTime(1000);
    await expect(fetchCloudUsageSummary({ accessToken: token })).rejects.toMatchObject({ status: 401 });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("an old in-flight request cannot repopulate an invalidated session", async () => {
    let release!: (value: Response) => void;
    const first = new Promise<Response>((resolve) => { release = resolve; });
    const fetch = vi.fn().mockReturnValueOnce(first).mockResolvedValueOnce(json({ value: 2 }));
    vi.stubGlobal("fetch", fetch);
    const args = { accessToken: jwt() };
    const old = fetchCloudUsageSummary(args);
    invalidateAccountResponseCache();
    expect(await fetchCloudUsageSummary(args)).toEqual({ value: 2 });
    release(json({ value: 1 }));
    await old;
    expect(await fetchCloudUsageSummary(args)).toEqual({ value: 2 });
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});

describe("compact heatmap browser routes", () => {
  beforeEach(() => {
    vi.stubGlobal("window", {
      location: { hostname: "www.example-dashboard.com", origin: "https://www.example-dashboard.com" },
    });
  });

  it("both cloud routes request compact and return the complete rendering schema", async () => {
    const fetch = vi.fn(async (_url: string) => json(compact));
    vi.stubGlobal("fetch", fetch);
    const args = { accessToken: jwt(), weeks: 52, to: "2026-10-04", timeZone: "UTC", device: "dev-1" };
    expect(await fetchCloudUsageHeatmap(args)).toEqual(expandHeatmapCompact(compact));
    expect(new URL(fetch.mock.calls[0][0]).searchParams.get("format")).toBe("compact");
    invalidateAccountResponseCache();
    expect(await getUsageHeatmap(args)).toEqual(expandHeatmapCompact(compact));
    const url = new URL(fetch.mock.calls.at(-1)![0]);
    expect(url.searchParams.get("format")).toBe("compact");
    expect(url.searchParams.get("device_id")).toBe("dev-1");
    const dense = expandHeatmapCompact(compact);
    expect(dense.weeks[0][0]).toEqual({ day: "2026-09-28", total_tokens: 25, billable_total_tokens: 25, level: 1, models: { "gpt-5.4": 10, "claude-opus-5": 15 } });
    expect(dense.weeks[0][1].models).toBeNull();
    expect(dense.weeks[0][4].models).toEqual({});
    expect(dense.weeks[0][3].level).toBe(4);
  });

  it("keeps per-day cost when expanding the compact account heatmap", () => {
    const dense = expandHeatmapCompact({
      ...compact,
      days: [
        ["2026-09-28", 25, [0, 25], 1.25],
        ["2026-09-29", 10, [0, 10], 0],
        ["2026-09-30", 9, [0, 9]],
      ],
    });
    expect(dense.weeks[0][0].total_cost_usd).toBe(1.25);
    expect(dense.weeks[0][1].total_cost_usd).toBe(0);
    expect(dense.weeks[0][2].total_cost_usd).toBeUndefined();
  });

  it("an older edge's dense heatmap remains compatible", async () => {
    const dense = expandHeatmapCompact(compact);
    vi.stubGlobal("fetch", vi.fn(async () => json(dense)));
    expect(await fetchCloudUsageHeatmap({ accessToken: jwt(), weeks: 52 })).toEqual(dense);
  });
});


describe("local API host boundary", () => {
  it.each(["www.example-dashboard.com", "preview.example.test"])("rejects local-only reads on %s before any network request", async (hostname) => {
    vi.stubGlobal("window", { location: { hostname, origin: `https://${hostname}` } });
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    await expect(getUsageLimits()).rejects.toMatchObject({ status: 404, code: "LOCAL_API_UNAVAILABLE" });
    await expect(getUserStatus()).rejects.toMatchObject({ status: 404, code: "LOCAL_API_UNAVAILABLE" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("keeps authenticated public account reads on the explicitly configured cloud origin", async () => {
    vi.stubGlobal("window", { location: { hostname: "www.example-dashboard.com", origin: "https://www.example-dashboard.com" } });
    const fetch = vi.fn(async (_url: string) => json({ totals: { total_tokens: 42 } }));
    vi.stubGlobal("fetch", fetch);
    const token = jwt("cloud-owner");
    expect(await getUsageSummary({ accessToken: token, from: "2026-10-01", to: "2026-10-02" })).toEqual({ totals: { total_tokens: 42 } });
    expect(fetch).toHaveBeenCalledTimes(1);
    const url = new URL(fetch.mock.calls[0][0]);
    expect(url.origin).toBe("https://config.example.insforge.app");
    expect(url.pathname).toBe("/functions/tokentracker-account-summary");
    expect((fetch.mock.calls[0] as any)[1]?.headers.Authorization).toBe(`Bearer ${token}`);
  });

  it.each(["localhost", "127.0.0.1"])("attaches local auth to forced limit refreshes on %s", async (hostname) => {
    vi.stubGlobal("window", { location: { hostname, origin: `http://${hostname}:7680` } });
    const fetch = vi.fn(async (_url: string, _init?: RequestInit) => json({ data: [] }));
    vi.stubGlobal("fetch", fetch);
    await getUsageLimits({ refresh: true });
    expect(fetch).toHaveBeenCalledTimes(1);
    const [input, init] = fetch.mock.calls[0];
    expect(new URL(input).searchParams.get("refresh")).toBe("1");
    expect((init as any).headers["x-tokentracker-local-auth"]).toBe("local-token");
  });

  it.each(["localhost", "127.0.0.1"])("preserves unsigned-out local reads on %s", async (hostname) => {
    vi.stubGlobal("window", { location: { hostname, origin: `http://${hostname}:7680` } });
    const fetch = vi.fn(async (_url: string) => json({ data: [], totals: { total_tokens: 42 } }));
    vi.stubGlobal("fetch", fetch);
    await getUsageLimits();
    await getUserStatus();
    await getUsageSummary({ from: "2026-10-01", to: "2026-10-02" });
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(fetch.mock.calls.map(([input]) => new URL(input).origin)).toEqual(Array(3).fill(`http://${hostname}:7680`));
    expect(fetch.mock.calls.map(([input]) => new URL(input).pathname)).toEqual([
      "/functions/tokentracker-usage-limits", "/functions/tokentracker-user-status", "/functions/tokentracker-usage-summary",
    ]);
  });

  it.each(["localhost", "127.0.0.1"])("keeps signed-in per-device reads on the local CLI server at %s", async (hostname) => {
    vi.stubGlobal("window", { location: { hostname, origin: `http://${hostname}:7680` } });
    const fetch = vi.fn(async (_url: string) => json({ data: [], totals: { total_tokens: 42 } }));
    vi.stubGlobal("fetch", fetch);
    // A signed-in token must not push this read off the local server: the
    // per-device view is what the caller asked for, and the local server is
    // where the Qoder merges live.
    await getUsageSummary({ accessToken: jwt(), from: "2026-10-01", to: "2026-10-02" });
    expect(fetch).toHaveBeenCalledTimes(1);
    const url = new URL(fetch.mock.calls[0][0]);
    expect(url.origin).toBe(`http://${hostname}:7680`);
    expect(url.pathname).toBe("/functions/tokentracker-usage-summary");
    // Per-device, so it must not ask for the cross-device aggregate.
    expect(url.searchParams.get("account")).toBeNull();
  });

  it.each(["localhost", "127.0.0.1"])("asks the local server for the account view on %s", async (hostname) => {
    vi.stubGlobal("window", { location: { hostname, origin: `http://${hostname}:7680` } });
    const fetch = vi.fn(async (_url: string) => json({ data: [], totals: { total_tokens: 42 } }));
    vi.stubGlobal("fetch", fetch);
    await fetchCloudUsageSummary({ accessToken: jwt(), from: "2026-10-01", to: "2026-10-02" });
    expect(fetch).toHaveBeenCalledTimes(1);
    const url = new URL(fetch.mock.calls[0][0]);
    expect(url.origin).toBe(`http://${hostname}:7680`);
    expect(url.pathname).toBe("/functions/tokentracker-usage-summary");
    expect(url.searchParams.get("account")).toBe("1");
  });
});
