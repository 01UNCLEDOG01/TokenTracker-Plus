import React, { useCallback, useEffect, useMemo } from "react";
import { copy } from "../lib/copy";
import { useDashboardDay } from "../hooks/use-dashboard-day";
import { startLocalQueueRevisionWatch } from "../lib/local-queue-revision";
import { useCurrency } from "../hooks/useCurrency.js";
import { useTokenFormat } from "../hooks/useTokenFormat.js";
import { useUsageLimits } from "../hooks/use-usage-limits";
import { useTheme } from "../hooks/useTheme.js";
import { SourceLogo, sourceName } from "./identity";
import { providersFrom, rangeOf, selectPeriod } from "./usage";
import { useOverview } from "./store";
import { Workbench } from "./Workbench";
import { HomeQuick } from "./HomeQuick";
import mark from "./mark.svg";

export { SourceLogo, sourceName };

export default function NectarletPage({ onMainContentVisible }) {
  const [period, setPeriod] = React.useState("week");
  const { todayKey, timeZone, tzOffsetMinutes } = useDashboardDay(null);
  const { from, to } = rangeOf(todayKey, period);
  const limits = useUsageLimits();
  const providers = useMemo(() => providersFrom(limits.data), [limits.data]);
  const { currency, rate } = useCurrency();
  const { formatTokens } = useTokenFormat();
  const { resolvedTheme } = useTheme();
  const overview = useOverview(todayKey, timeZone, tzOffsetMinutes);
  const reload = useCallback(() => overview.reload(), [overview]);
  const selected = useMemo(() => selectPeriod(overview.snapshot, from, to),
    [overview.snapshot, from, to]);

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
    if (!overview.loading) onMainContentVisible?.();
  }, [overview.loading, onMainContentVisible]);

  // The ledger reads the whole 30-day window, not just the selected period, so
  // the honey record does not shrink to seven cells when "this week" is chosen.
  const history = overview.snapshot;
  return <>
    <Workbench {...{ from, to, period, setPeriod, providers, currency, rate, formatTokens,
      mark, sourceName, SourceLogo, reload, history }} theme={resolvedTheme}
      quotaLoading={limits.isLoading} quotaError={Boolean(limits.error)}
      data={selected} refreshing={overview.refreshing}
      failed={overview.failed} refreshFailed={overview.refreshFailed}
    />
    <HomeQuick />
  </>;
}
