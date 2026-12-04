import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useCloudUsageSync, __resetCloudUsageSyncOnOpenGuardForTests } from "./use-cloud-usage-sync";
const state = vi.hoisted(() => ({
  path: "/dashboard",
  lastSync: 0,
  enabled: true,
  signedIn: true,
  loading: false,
  local: true,
  ownerId: "account-a",
  baseUrl: "https://cloud.example",
  ready: false,
  acceptReceipt: vi.fn(() => true),
  getAccessToken: vi.fn(async () => "jwt"),
  syncNow: vi.fn(async () => { state.lastSync = Date.now(); }),
  syncDue: vi.fn(async () => { state.lastSync = Date.now(); }),
}));
vi.mock("react-router-dom", () => ({ useLocation: () => ({ pathname: state.path }) }));
vi.mock("../contexts/InsforgeAuthContext", () => ({ useInsforgeAuth: () => ({
  enabled: true, signedIn: state.signedIn, loading: state.loading,
  user: state.signedIn ? { id: state.ownerId } : null, getAccessToken: state.getAccessToken,
}) }));
vi.mock("../lib/cloud-sync-prefs", () => ({
  acceptNativeCloudUsageReceipt: state.acceptReceipt,
  getCloudSyncEnabled: () => state.enabled,
  getCloudUsageReady: () => state.ready,
  getCurrentDeviceId: () => "",
  getLastCloudSyncTs: () => state.lastSync,
  getNativeCloudUsageReceiptCutoff: () => 42,
  isLocalDashboardHost: () => state.local,
}));
vi.mock("../lib/insforge-config", () => ({ getInsforgeRemoteUrl: () => state.baseUrl }));
vi.mock("../lib/cloud-sync", () => ({ runCloudUsageSyncIfDue: state.syncDue, runCloudUsageSyncNow: state.syncNow }));
beforeEach(() => {
  vi.useFakeTimers(); state.path = "/dashboard"; state.enabled = true; state.signedIn = true; state.loading = false; state.local = true;
  state.lastSync = 0;
  state.ownerId = "account-a"; state.baseUrl = "https://cloud.example"; state.ready = false;
  state.acceptReceipt.mockReset().mockReturnValue(true);
  __resetCloudUsageSyncOnOpenGuardForTests();
  state.syncNow.mockReset().mockImplementation(async () => { state.lastSync = Date.now(); });
  state.syncDue.mockReset().mockImplementation(async () => { state.lastSync = Date.now(); });
  Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers(); });
describe("Cloud automatic sync timer", () => {
  it("forces a sync on entry, then runs the due check every fifteen minutes and clears its timers on unmount", async () => {
    const { unmount } = renderHook(useCloudUsageSync);
    await act(() => vi.advanceTimersByTimeAsync(2500));
    expect(state.syncNow).toHaveBeenCalledTimes(1);
    expect(state.syncDue).not.toHaveBeenCalled();
    await act(() => vi.advanceTimersByTimeAsync(15 * 60_000 + 5000));
    expect(state.syncDue).toHaveBeenCalledTimes(1);
    unmount(); await act(() => vi.advanceTimersByTimeAsync(30 * 60_000));
    expect(state.syncDue).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });
  it("pauses for hidden pages and forces a sync when the page becomes visible", async () => {
    renderHook(useCloudUsageSync);
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    await act(() => vi.advanceTimersByTimeAsync(16 * 60_000)); expect(state.syncNow).not.toHaveBeenCalled();
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(state.syncNow).toHaveBeenCalledTimes(1);
  });
  it("respects the five-minute on-open guard before forcing another sync", async () => {
    renderHook(useCloudUsageSync);
    await act(() => vi.advanceTimersByTimeAsync(2500));
    expect(state.syncNow).toHaveBeenCalledTimes(1);
    // A tab switch one minute later must not re-run the full local scan.
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(state.syncNow).toHaveBeenCalledTimes(1);
    // Past the guard it syncs again.
    await act(() => vi.advanceTimersByTimeAsync(4 * 60_000));
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(state.syncNow).toHaveBeenCalledTimes(2);
  });
  it("clears timers when disabled, restarts when enabled, and stops on sign-out", async () => {
    const { rerender } = renderHook(useCloudUsageSync);
    await act(() => vi.advanceTimersByTimeAsync(2500));
    state.enabled = false; act(() => { window.dispatchEvent(new Event("tt.cloudSyncChanged")); });
    expect(vi.getTimerCount()).toBe(0); await act(() => vi.advanceTimersByTimeAsync(30 * 60_000)); expect(state.syncNow).toHaveBeenCalledTimes(1);
    state.lastSync = 0; __resetCloudUsageSyncOnOpenGuardForTests(); state.enabled = true; act(() => { window.dispatchEvent(new Event("tt.cloudSyncChanged")); });
    await act(() => vi.advanceTimersByTimeAsync(2500)); expect(state.syncNow).toHaveBeenCalledTimes(2);
    state.signedIn = false; rerender(); expect(vi.getTimerCount()).toBe(0);
  });
  for (const route of ["/login", "/cloud", "/share/123"]) {
    it(`does not create a sync timer on ${route}`, async () => {
      state.path = route; renderHook(useCloudUsageSync); await act(() => vi.advanceTimersByTimeAsync(30 * 60_000));
      expect(state.syncNow).not.toHaveBeenCalled(); expect(vi.getTimerCount()).toBe(0);
    });
  }
  it("remote web pages do not attempt to launch a local sync", async () => {
    state.local = false; renderHook(useCloudUsageSync); await act(() => vi.advanceTimersByTimeAsync(30 * 60_000)); expect(state.syncNow).not.toHaveBeenCalled();
  });
  it("leaves automatic sync to the Windows tray only inside its WebView", async () => {
    const appKey = "tokentracker_native_app";
    const previous = window.localStorage.getItem(appKey);
    window.localStorage.setItem(appKey, "1");
    try {
      vi.stubGlobal("chrome", { webview: { postMessage: vi.fn() } });
      vi.stubGlobal("__ttNativeAutomaticSync", true);
      const { unmount } = renderHook(useCloudUsageSync);
      await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
      await act(() => vi.advanceTimersByTimeAsync(30 * 60_000));
      expect(state.syncNow).not.toHaveBeenCalled();
      expect(state.syncDue).not.toHaveBeenCalled();
      unmount();

      vi.stubGlobal("__ttNativeAutomaticSync", undefined);
      const oldHost = renderHook(useCloudUsageSync);
      await act(() => vi.advanceTimersByTimeAsync(2500));
      expect(state.syncNow).toHaveBeenCalledTimes(1);
      oldHost.unmount();

      vi.stubGlobal("__ttNativeAutomaticSync", true);
      vi.stubGlobal("chrome", undefined);
      state.lastSync = 0;
      __resetCloudUsageSyncOnOpenGuardForTests();
      renderHook(useCloudUsageSync);
      await act(() => vi.advanceTimersByTimeAsync(2500));
      expect(state.syncNow).toHaveBeenCalledTimes(2);
    } finally {
      if (previous === null) window.localStorage.removeItem(appKey);
      else window.localStorage.setItem(appKey, previous);
    }
  });
  it("asks the Windows host after sign-in and accepts only the current account and instance", () => {
    const appKey = "tokentracker_native_app";
    const previous = window.localStorage.getItem(appKey);
    window.localStorage.setItem(appKey, "1");
    const webview = Object.assign(new EventTarget(), { postMessage: vi.fn() });
    vi.stubGlobal("chrome", { webview });
    vi.stubGlobal("__ttNativeAutomaticSync", true);
    const receipt = {
      type: "cloudUsageReceipt", ownerId: state.ownerId, baseUrl: state.baseUrl,
      deviceId: "device-a", startedAtMs: 43,
    };
    const report = (value = receipt) => act(() => {
      webview.dispatchEvent(new MessageEvent("message", { data: value }));
    });
    try {
      state.signedIn = false;
      const { rerender } = renderHook(useCloudUsageSync);
      report();
      expect(state.acceptReceipt).not.toHaveBeenCalled();
      expect(webview.postMessage).not.toHaveBeenCalled();

      state.signedIn = true;
      rerender();
      expect(JSON.parse(webview.postMessage.mock.calls[0][0])).toEqual({
        type: "getCloudUsageReceipt",
        syncIntent: { ownerId: "account-a", baseUrl: "https://cloud.example", deviceId: "", cutoffAtMs: 42 },
      });
      report({ ...receipt, ownerId: "other-account" });
      report({ ...receipt, baseUrl: "https://other.example" });
      expect(state.acceptReceipt).not.toHaveBeenCalled();

      report();
      report();
      expect(state.acceptReceipt).toHaveBeenCalledExactlyOnceWith("device-a", 43);
      state.ownerId = "other-account";
      rerender();
      report({ ...receipt, startedAtMs: 44 });
      expect(state.acceptReceipt).toHaveBeenCalledTimes(1);
      expect(state.syncNow).not.toHaveBeenCalled();
    } finally {
      if (previous === null) window.localStorage.removeItem(appKey);
      else window.localStorage.setItem(appKey, previous);
    }
  });
  it("schedules the returned jitter deadline without waiting for another fifteen-minute tick", async () => {
    state.syncNow.mockImplementation(async () => { state.lastSync = Date.now() + 30_000; });
    renderHook(useCloudUsageSync);
    await act(() => vi.advanceTimersByTimeAsync(2500)); expect(state.syncNow).toHaveBeenCalledTimes(1);
    await act(() => vi.advanceTimersByTimeAsync(15 * 60_000)); expect(state.syncDue).not.toHaveBeenCalled();
    await act(() => vi.advanceTimersByTimeAsync(31_000)); expect(state.syncDue).toHaveBeenCalledTimes(1);
  });
  it("a failed due probe without a future deadline retries after fifteen minutes", async () => {
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    state.syncDue.mockRejectedValue(new Error("temporarily unavailable"));
    renderHook(useCloudUsageSync);
    await act(() => vi.advanceTimersByTimeAsync(2500)); expect(state.syncNow).toHaveBeenCalledTimes(1);
    // The forced entry sync schedules the first due probe at ~15 minutes.
    await act(() => vi.advanceTimersByTimeAsync(15 * 60_000 + 5000)); expect(state.syncDue).toHaveBeenCalledTimes(1);
    await act(() => vi.advanceTimersByTimeAsync(60_000)); expect(state.syncDue).toHaveBeenCalledTimes(1);
    await act(() => vi.advanceTimersByTimeAsync(14 * 60_000)); expect(state.syncDue).toHaveBeenCalledTimes(2);
    warning.mockRestore();
  });

});
