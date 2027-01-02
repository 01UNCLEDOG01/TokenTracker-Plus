import React, { useCallback, useEffect, useMemo, useState } from "react";
import { getNectarletOverview } from "../lib/api";
import { copy } from "../lib/copy";
import { useDashboardDay } from "../hooks/use-dashboard-day";
import { startLocalQueueRevisionWatch } from "../lib/local-queue-revision";
import { useCurrency } from "../hooks/useCurrency.js";
import { useTokenFormat } from "../hooks/useTokenFormat.js";
import { useUsageLimits } from "../hooks/use-usage-limits";
import { useTheme } from "../hooks/useTheme.js";
import { ProviderIcon } from "../ui/dashboard/components/ProviderIcon.jsx";
import { SESSION_SOURCE_LABELS } from "../lib/session-source-labels";
import { matchesRequest, observationWindow, providersFrom, rangeOf, selectPeriod } from "./usage";
import { Workbench } from "./Workbench";
import { HomeQuick } from "./HomeQuick";
import mark from "./mark.svg";

export function SourceLogo({ source }) {
  return <ProviderIcon provider={source} size={26} />;
}
export function sourceName(id) {
  if (Object.hasOwn(SESSION_SOURCE_LABELS, id)) return SESSION_SOURCE_LABELS[id];
  const other = { cursor: "Cursor", gemini: "Gemini", lmstudio: "LM Studio", "pi-copilot": "Pi · Copilot",
    "opencode-go": "OpenCode Go", "kimi-cli": "Kimi CLI" };
  return Object.hasOwn(other, id) ? other[id] : id;
}

export default function NectarletPage({ onMainContentVisible }) {
  const [period, setPeriod] = useState("week");
  const [request, setRequest] = useState(0);
  const { todayKey, timeZone, tzOffsetMinutes } = useDashboardDay(null);
  const { from, to } = rangeOf(todayKey, period);
  const { from: start, to: end } = observationWindow(todayKey);
  const limits = useUsageLimits();
  const providers = useMemo(() => providersFrom(limits.data), [limits.data]);
  const { currency, rate } = useCurrency();
  const { formatTokens } = useTokenFormat();
  const { resolvedTheme } = useTheme();
  const [view, setView] = useState({ key: "", data: null, failed: false });
  const key = JSON.stringify([start, end, timeZone, tzOffsetMinutes]);
  const selected = useMemo(() => view.key === key ? selectPeriod(view.data, from, to) : null,
    [view, key, from, to]);
  const reload = useCallback(() => setRequest((n) => n + 1), []);

  useEffect(() => {
    const watch = startLocalQueueRevisionWatch({ onChange: reload, shouldPoll: () => !document.hidden });
    const onFocus = () => void watch.poll();
    document.addEventListener("visibilitychange", onFocus);
    return () => {
      watch.stop();
      document.removeEventListener("visibilitychange", onFocus);
    };
  }, [reload]);

  useEffect(() => {
    const old = document.title;
    document.title = copy("nectarlet.title");
    return () => { document.title = old; };
  }, []);
  useEffect(() => {
    if (view.key === key) onMainContentVisible?.();
  }, [view.key, key, onMainContentVisible]);

  useEffect(() => {
    let current = true;
    getNectarletOverview({ from: start, to: end, timeZone, tzOffsetMinutes }).then((data) => {
      if (!matchesRequest(data, start, end)) throw new Error("Invalid usage snapshot");
      if (current) setView({ key, request, data, failed: false, refreshFailed: false });
    }).catch(() => {
      // Keep the last good snapshot for the same observation window, but tell
      // the user the refresh failed so a stale figure is never shown silently.
      if (current) setView((prev) => {
        const keep = prev.key === key ? prev.data : null;
        return { key, request, data: keep, failed: !keep, refreshFailed: Boolean(keep) };
      });
    });
    return () => { current = false; };
  }, [start, end, timeZone, tzOffsetMinutes, key, request]);

  // The ledger reads the whole 30-day window, not just the selected period, so
  // the honey record does not shrink to seven cells when "this week" is chosen.
  const history = view.key === key ? view.data : null;
  return <>
    <Workbench {...{ from, to, period, setPeriod, providers, currency, rate, formatTokens,
    mark, sourceName, SourceLogo, reload, history }} theme={resolvedTheme}
    quotaLoading={limits.isLoading} quotaError={Boolean(limits.error)}
    data={selected} refreshing={view.request !== request}
    failed={view.key === key && view.failed && view.request === request && !selected}
      refreshFailed={view.key === key && view.refreshFailed && view.request === request && Boolean(selected)}
    />
    <HomeQuick />
  </>;
}
