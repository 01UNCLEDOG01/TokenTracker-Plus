// Shared Nectarlet overview store.
//
// The 30-day overview is the single expensive read the hive pages share: the
// home comb, the usage ledger and the quota page all describe the same window.
// Caching the in-flight promise for a short TTL means moving between those
// pages does not pay the full server pass again, while a manual refresh still
// forces a fresh read.

import { useCallback, useEffect, useState } from "react";
import { getNectarletOverview } from "../lib/api";
import { matchesRequest, observationWindow, type Snapshot } from "./usage";

export type OverviewParams = { from: string; to: string; timeZone: string; tzOffsetMinutes: number };

const TTL_MS = 20_000;
const cache = new Map<string, { at: number; promise: Promise<Snapshot> }>();

function keyOf(params: OverviewParams) {
  return JSON.stringify([params.from, params.to, params.timeZone, params.tzOffsetMinutes]);
}

export function loadOverview(params: OverviewParams, force = false): Promise<Snapshot> {
  const key = keyOf(params);
  const hit = cache.get(key);
  if (!force && hit && Date.now() - hit.at < TTL_MS) return hit.promise;
  const promise = Promise.resolve(getNectarletOverview({ ...params, scope: "personal" })).then((data) => {
    const snapshot = data as unknown as Snapshot;
    if (!matchesRequest(snapshot, params.from, params.to)) throw new Error("Invalid usage snapshot");
    return snapshot;
  });
  const entry = { at: Date.now(), promise };
  cache.set(key, entry);
  promise.catch(() => { if (cache.get(key) === entry) cache.delete(key); });
  return promise;
}

/** Drop one cached window (used by tests and by the local queue watcher). */
export function clearOverviewCache() {
  cache.clear();
}

export function useOverview(todayKey: string, timeZone: string, tzOffsetMinutes: number) {
  const { from, to } = observationWindow(todayKey);
  const key = keyOf({ from, to, timeZone, tzOffsetMinutes });
  const [request, setRequest] = useState(0);
  const [state, setState] = useState<{
    key: string; request: number; snapshot: Snapshot | null; failed: boolean; refreshFailed: boolean;
  }>({ key: "", request: -1, snapshot: null, failed: false, refreshFailed: false });
  const reload = useCallback(() => setRequest((n) => n + 1), []);

  useEffect(() => {
    let current = true;
    loadOverview({ from, to, timeZone, tzOffsetMinutes }, request > 0).then((snapshot) => {
      if (current) setState({ key, request, snapshot, failed: false, refreshFailed: false });
    }).catch(() => {
      if (!current) return;
      // Keep the last good snapshot for the same window, but say the refresh
      // failed so a stale figure is never presented as fresh.
      setState((prev) => {
        const keep = prev.key === key ? prev.snapshot : null;
        return { key, request, snapshot: keep, failed: !keep, refreshFailed: Boolean(keep) };
      });
    });
    return () => { current = false; };
  }, [key, request, from, to, timeZone, tzOffsetMinutes]);

  const fresh = state.key === key && state.request === request;
  const snapshot = state.key === key ? state.snapshot : null;
  return {
    from, to, snapshot,
    loading: !snapshot && !(fresh && state.failed),
    failed: fresh && state.failed,
    refreshFailed: fresh && state.refreshFailed,
    refreshing: Boolean(snapshot) && state.request !== request && fresh === false && state.key === key,
    reload,
  };
}
