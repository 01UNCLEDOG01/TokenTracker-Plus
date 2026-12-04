import { useEffect, useRef, useState } from "react";
import { useLocation } from "react-router-dom";
import { useInsforgeAuth } from "../contexts/InsforgeAuthContext";
import {
  acceptNativeCloudUsageReceipt,
  getCloudSyncEnabled,
  getCloudUsageReady,
  getCurrentDeviceId,
  getLastCloudSyncTs,
  getNativeCloudUsageReceiptCutoff,
  isLocalDashboardHost,
} from "../lib/cloud-sync-prefs";
import { runCloudUsageSyncIfDue, runCloudUsageSyncNow } from "../lib/cloud-sync";
import { getInsforgeRemoteUrl } from "../lib/insforge-config";
import { ownsNativeAutomaticSync, onNativeCloudUsageReceipt, requestNativeCloudUsageReceipt } from "../lib/native-bridge.js";

// Opening (or returning to) the dashboard is the cross-device freshness
// trigger, mirroring the Mac popover: a due-only check would leave the panel
// showing the pre-upload aggregate for up to 15 minutes after the user opened
// the page. The 5-minute guard keeps tab switches from re-running the full
// local scan; the tray/native host still owns the background cadence.
const ON_OPEN_SYNC_MIN_INTERVAL_MS = 5 * 60 * 1000;
const PERIODIC_SYNC_INTERVAL_MS = 15 * 60 * 1000;
// A no-op sync (nothing pending) does not always advance the persisted
// cloud-sync timestamp, so the on-open guard also tracks the last attempt in
// this page session; otherwise every tab switch would re-run the full scan.
let lastOnOpenAttemptMs = 0;

// Test seam: the on-open guard is module-level so route changes cannot bypass
// it, which means tests need an explicit reset between cases.
export function __resetCloudUsageSyncOnOpenGuardForTests(): void {
  lastOnOpenAttemptMs = 0;
}

function isSharePath(pathname: string): boolean {
  const p = pathname.replace(/\/+$/, "") || "/";
  return p === "/share" || p === "/share.html" || p.startsWith("/share/");
}

function isCloudSyncRoute(pathname: string): boolean {
  const p = pathname.replace(/\/+$/, "") || "/";
  if (p === "/login" || p === "/landing") return false;
  if (isSharePath(p)) return false;
  return p === "/" || p === "/dashboard" || p.startsWith("/leaderboard");
}

/**
 * 在 localhost 且处于仪表盘/排行榜路由、已登录、用户未关闭「同步到云端」时，节流触发本地 sync → 云端 ingest。
 */
export function useCloudUsageSync(): void {
  const location = useLocation();
  const insforge = useInsforgeAuth();
  const runRef = useRef<symbol | null>(null);
  const lastNativeReceiptMs = useRef(0);
  const autoSyncRoute = isCloudSyncRoute(location.pathname || "/");
  // The on-open guard must not leak across accounts: a different user opening
  // the dashboard within five minutes still needs a forced sync, otherwise the
  // panel could show the previous account's aggregate.
  const ownerKey = insforge?.user?.id || insforge?.user?.email || "";
  const ownerKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (ownerKeyRef.current !== null && ownerKeyRef.current !== ownerKey) {
      lastOnOpenAttemptMs = 0;
    }
    ownerKeyRef.current = ownerKey;
  }, [ownerKey]);
  const [syncEnabled, setSyncEnabled] = useState(getCloudSyncEnabled);
  useEffect(() => {
    const update = () => setSyncEnabled(getCloudSyncEnabled());
    window.addEventListener("tt.cloudSyncChanged", update);
    window.addEventListener("storage", update);
    return () => { window.removeEventListener("tt.cloudSyncChanged", update); window.removeEventListener("storage", update); };
  }, []);

  useEffect(() => {
    if (!isLocalDashboardHost() || !ownsNativeAutomaticSync() || !syncEnabled ||
        !insforge.enabled || !insforge.signedIn || insforge.loading || !insforge.user?.id) return;
    const ownerId = insforge.user.id;
    const readReceipt = () => { requestNativeCloudUsageReceipt(); };
    const unsubscribe = onNativeCloudUsageReceipt((receipt) => {
      if (receipt.ownerId !== ownerId || !receipt.baseUrl ||
          receipt.baseUrl !== getInsforgeRemoteUrl().replace(/\/+$/, "") ||
          typeof receipt.deviceId !== "string" || typeof receipt.startedAtMs !== "number" ||
          receipt.startedAtMs <= lastNativeReceiptMs.current) return;
      if (acceptNativeCloudUsageReceipt(receipt.deviceId, receipt.startedAtMs)) {
        lastNativeReceiptMs.current = receipt.startedAtMs;
      }
    });
    // Host sync can complete before WebView creation or account restoration.
    // A fresh sign-in or opt-in can ask the host to bring its next sync
    // forward. Only the host can launch the scanner in Windows native mode.
    const baseUrl = getInsforgeRemoteUrl().replace(/\/+$/, "");
    // Settings keeps its explicit opt-in/upload action. Limit the automatic
    // host nudge to the same routes used by the browser's sync schedule.
    if (autoSyncRoute && !getCloudUsageReady() && baseUrl) {
      requestNativeCloudUsageReceipt({
        ownerId,
        baseUrl,
        deviceId: getCurrentDeviceId(),
        cutoffAtMs: getNativeCloudUsageReceiptCutoff(),
      });
    } else {
      readReceipt();
    }
    window.addEventListener("focus", readReceipt);
    return () => {
      unsubscribe();
      window.removeEventListener("focus", readReceipt);
    };
  }, [autoSyncRoute, syncEnabled, insforge.enabled, insforge.signedIn, insforge.loading, insforge.user?.id]);

  useEffect(() => {
    // The Windows tray already runs the automatic publisher for this host.
    // Normal browser tabs and the macOS dashboard still own this schedule.
    if (!isLocalDashboardHost() || ownsNativeAutomaticSync()) return;
    if (!autoSyncRoute) return;
    if (!insforge.enabled || !insforge.signedIn || insforge.loading) return;
    if (!syncEnabled) return;

    let cancelled = false;
    let timer: number;
    const run = async (force: boolean) => {
      if (cancelled || runRef.current || document.visibilityState === "hidden" || !getCloudSyncEnabled()) return;
      window.clearTimeout(timer);
      const task = Symbol("cloud-sync");
      runRef.current = task;
      try {
        if (force) {
          const last = Math.max(getLastCloudSyncTs(), lastOnOpenAttemptMs);
          if (last > 0 && Date.now() - last < ON_OPEN_SYNC_MIN_INTERVAL_MS) return;
          lastOnOpenAttemptMs = Date.now();
          await runCloudUsageSyncNow(() => insforge.getAccessToken());
        } else {
          await runCloudUsageSyncIfDue(() => insforge.getAccessToken());
        }
      } catch (e) {
        console.warn("[tokentracker] cloud usage sync:", e);
      } finally {
        if (runRef.current === task) runRef.current = null;
        if (!cancelled) {
          const remaining = getLastCloudSyncTs() + PERIODIC_SYNC_INTERVAL_MS - Date.now();
          const delay = remaining > 0 ? remaining + 1000 : PERIODIC_SYNC_INTERVAL_MS;
          timer = window.setTimeout(() => void run(false), delay);
        }
      }
    };
    timer = window.setTimeout(() => void run(true), 2500);
    const onVisible = () => { if (document.visibilityState === "visible") void run(true); };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      cancelled = true;
      runRef.current = null;
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [
    location.pathname,
    autoSyncRoute,
    syncEnabled,
    insforge.enabled,
    insforge.signedIn,
    insforge.loading,
    insforge.getAccessToken,
  ]);
}
