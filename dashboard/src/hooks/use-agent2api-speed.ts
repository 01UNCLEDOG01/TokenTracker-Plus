import { useCallback, useEffect, useState } from "react";
import { getAgent2ApiSpeed } from "../lib/api";
import { useLatestRequestGuard } from "./use-latest-request-guard";

// Measured per-model token speed, two evidence tiers merged by the server:
// the Agent2API gateway's own request ledger (duration_ms / first_response_ms
// are gateway-native fields) plus the session sidecar's wall-clock estimates
// for models the gateway never sees — so a machine without the gateway at all
// still gets the sessions page's numbers here. Local-only: both data sources
// live on this machine.
//
// Only the visible speed tab needs this query. Keep empty and failed results
// separate so reopening the tab, refreshing, or retrying can recover.
export function useAgent2ApiSpeed({
  from,
  to,
  timeZone,
  tzOffsetMinutes,
  enabled = false,
}: any = {}) {
  const queryKey = JSON.stringify([from, to, timeZone, tzOffsetMinutes]);
  const [result, setResult] = useState<{
    queryKey: string;
    models: any[];
    error: boolean;
    loading: boolean;
  } | null>(null);
  const beginRequest = useLatestRequestGuard([enabled, queryKey]);

  const refresh = useCallback(async () => {
    if (!enabled) return;
    const isCurrent = beginRequest();
    setResult((previous) => ({
      queryKey,
      models: previous?.queryKey === queryKey ? previous.models : [],
      error: false,
      loading: true,
    }));
    try {
      const payload = await getAgent2ApiSpeed({ from, to, timeZone, tzOffsetMinutes });
      if (!isCurrent()) return;
      setResult({
        queryKey,
        models: Array.isArray(payload?.models) ? payload.models : [],
        error: false,
        loading: false,
      });
    } catch {
      if (!isCurrent()) return;
      setResult({ queryKey, models: [], error: true, loading: false });
    }
  }, [beginRequest, enabled, from, to, timeZone, tzOffsetMinutes, queryKey]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  const current = enabled && result?.queryKey === queryKey ? result : null;
  return {
    models: current?.models ?? [],
    error: current?.error ?? false,
    loading: enabled && (current?.loading ?? true),
    refresh,
  };
}
