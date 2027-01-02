import { useMemo, useState } from "react";
import { LoaderCircle, RefreshCw } from "lucide-react";
import { copy } from "../lib/copy";
import { useDashboardDay } from "../hooks/use-dashboard-day";
import { useCurrency } from "../hooks/useCurrency.js";
import { useTokenFormat } from "../hooks/useTokenFormat.js";
import { useTheme } from "../hooks/useTheme.js";
import { bucketBySource, HiveLedger } from "./Hive";
import { Trend } from "./Trend";
import { useOverview } from "./store";
import { formatterOf, measure, rangeOf, selectPeriod } from "./usage";
import { SourceLogo, sourceName } from "./identity";
import "./pages.css";

// 采蜜账本 — Nectarlet's own usage ledger page. Same overview snapshot as the
// home comb, rendered as the prototype's summary, honeycomb journal, trend,
// breakdown table and gateway note. The classic deep-dive dashboard stays
// reachable through the "Detailed analytics" link for the full filter set.
export default function NativeUsagePage() {
  const { todayKey, timeZone, tzOffsetMinutes } = useDashboardDay(null);
  const overview = useOverview(todayKey, timeZone, tzOffsetMinutes);
  const { currency, rate } = useCurrency();
  const { formatTokens } = useTokenFormat();
  const { resolvedTheme } = useTheme();
  const [period, setPeriod] = useState("week");
  const [metric, setMetric] = useState("tokens");
  const [table, setTable] = useState("daily");
  const { from, to } = rangeOf(todayKey, period);
  const snapshot = overview.snapshot;
  const fmt = useMemo(() => formatterOf(currency, rate, formatTokens), [currency, rate, formatTokens]);

  const selected = useMemo(() => selectPeriod(snapshot, from, to), [snapshot, from, to]);
  const entries = useMemo(() => selected?.items ?? [], [selected]);
  const totals = useMemo(() => measure(entries), [entries]);
  const sources = useMemo(() => bucketBySource(entries), [entries]);
  const activeDays = useMemo(
    () => new Set(entries.filter((e) => e.tokens > 0).map((e) => e.day)).size, [entries]);
  const periods = [["today", "nectarlet.today"], ["week", "nectarlet.week"],
    ["month", "nectarlet.month"], ["thirty", "nectarlet.thirty"]];
  const metrics = [
    ["nectarlet.usage.totalTokens", fmt.tokens(totals.tokens), null],
    ["nectarlet.reference", fmt.money(totals.reference), totals.partial ? "nectarlet.partial" : null],
    ["nectarlet.usage.activeDays", String(activeDays), null],
    ["nectarlet.usage.sourceCount", String(sources.length), null],
  ];
  const shownSources = sources.slice(0, 8);
  const rows = useMemo(() => {
    const map = new Map();
    for (const e of entries) {
      const key = table === "daily" ? e.day : table === "model" ? (e.model || "—") : e.source;
      const cur = map.get(key) || { key, tokens: 0, reference: null, sources: new Set(), count: 0 };
      cur.tokens += e.tokens;
      if (e.referenceUsd != null) cur.reference = (cur.reference ?? 0) + e.referenceUsd;
      cur.sources.add(e.source);
      cur.count += 1;
      map.set(key, cur);
    }
    const list = [...map.values()];
    return table === "daily"
      ? list.sort((a, b) => b.key.localeCompare(a.key)).slice(0, 12)
      : list.sort((a, b) => b.tokens - a.tokens).slice(0, 12);
  }, [entries, table]);
  const excluded = snapshot?.excludedSources ?? [];
  const dark = resolvedTheme === "dark";

  return <div className="nl np" data-theme={dark ? "dark" : "light"}>
    <div className="nl-wrap nl-main">
      <header className="np-head">
        <div>
          <span className="nl-eyebrow">{copy("nectarlet.usage.eyebrow")}</span>
          <h1>{copy("nectarlet.usage.title")}</h1>
          <p className="np-lead">{copy("nectarlet.usage.lead")}</p>
        </div>
        <div className="np-head-actions">
          <a className="np-pill" href="/dashboard">{copy("nectarlet.usage.fullAnalysis")}</a>
          <button type="button" className="np-pill" onClick={() => overview.reload()}>
            <RefreshCw size={14} />{copy("nectarlet.refresh")}</button>
        </div>
      </header>

      {overview.loading
        ? <section className="np-panel"><p className="np-loading"><LoaderCircle size={20} className="nl-spinning" />
          {copy("nectarlet.loading")}</p></section>
        : overview.failed
          ? <section className="np-panel"><p className="np-loading">{copy("nectarlet.error")}
            <button type="button" className="np-pill" onClick={() => overview.reload()}>{copy("nectarlet.retry")}</button></p></section>
          : <>
            <section className="np-panel">
              <div className="np-usage-head">
                <div>
                  <span className="nl-eyebrow">{copy("nectarlet.usage.analytics")}</span>
                  <h2>{copy("nectarlet.usage.overview")}</h2>
                </div>
                <div className="np-usage-controls">
                  <div className="np-seg" role="group" aria-label={copy("nectarlet.period")}>
                    {periods.map(([id, key]) => <button type="button" key={id} aria-pressed={period === id}
                      onClick={() => setPeriod(id)}>{copy(key)}</button>)}
                  </div>
                </div>
              </div>
              <div className="np-metrics">
                {metrics.map(([key, value, note]) => <div className="np-metric" key={key}>
                  <small>{copy(key)}</small><strong>{value}</strong>
                  {note && <em>{copy(note)}</em>}
                </div>)}
              </div>
              {shownSources.length > 0 && <>
                <div className="np-stack" role="img" aria-label={copy("nectarlet.usage.distribution")}>
                  {shownSources.map((s, i) => <i key={s.source} data-i={i}
                    style={{ width: Math.max(1, Math.round(100 * s.tokens / Math.max(1, totals.tokens))) + "%" }} />)}
                </div>
                <div className="np-legend">
                  {shownSources.map((s, i) => <span className="np-chip" data-i={i} key={s.source}>
                    <i /><span className="np-chip-logo"><SourceLogo source={s.source} /></span>
                    {sourceName(s.source)} <b>{Math.round(1000 * s.tokens / Math.max(1, totals.tokens)) / 10}%</b></span>)}
                </div>
              </>}
              {!entries.length && <p className="np-empty">{copy("nectarlet.noData")}</p>}
            </section>

            {snapshot && <HiveLedger entries={snapshot.items} from={snapshot.from} to={snapshot.to}
              metric={metric} onMetric={setMetric} fmt={fmt} sourceName={sourceName} />}

            <section className="np-panel np-section">
              <div className="np-section-head">
                <h2>{copy("nectarlet.trend")}</h2>
                <span className="np-note">{copy("nectarlet.hourly")} / {copy("nectarlet.daily")}</span>
              </div>
              <Trend key={from + to} items={entries} from={from} to={to} fmt={fmt} />
            </section>

            <section className="np-panel np-section">
              <div className="np-section-head">
                <h2>{copy("nectarlet.usage.tableTitle")}</h2>
                <div className="np-seg" role="group" aria-label={copy("nectarlet.usage.tableTitle")}>
                  {["daily", "model", "source"].map((id) => <button type="button" key={id}
                    aria-pressed={table === id} onClick={() => setTable(id)}>
                    {copy(`nectarlet.usage.${id}`)}</button>)}
                </div>
              </div>
              {rows.length === 0
                ? <p className="np-empty">{copy("nectarlet.noData")}</p>
                : <div className="np-table-wrap">
                  <table className="np-table">
                    <thead><tr>
                      <th>{copy(`nectarlet.usage.${table}`)}</th>
                      <th className="np-num">{copy("nectarlet.tokens")}</th>
                      <th className="np-num">{copy("nectarlet.reference")}</th>
                    </tr></thead>
                    <tbody>
                      {rows.map((row) => <tr key={row.key}>
                        <td>
                          {table === "source"
                            ? <span className="np-cell-main">
                              <span className="np-cell-logo"><SourceLogo source={row.key} /></span>
                              {sourceName(row.key)}</span>
                            : row.key}
                        </td>
                        <td className="np-num">{fmt.tokens(row.tokens)}</td>
                        <td className="np-num">{fmt.money(row.reference)}</td>
                      </tr>)}
                    </tbody>
                  </table>
                </div>}
            </section>

            <section className="np-panel np-section np-gateway">
              <h2>{copy("nectarlet.usage.gatewayTitle")}</h2>
              <p className="np-note">{copy("nectarlet.usage.gatewayNote")}</p>
              {excluded.length > 0 && <p className="np-note">
                {copy("nectarlet.usage.excluded", { list: excluded.map((item) => item.source).join(" · ") })}</p>}
              <div className="np-gateway-row">
                <span>{copy("nectarlet.usage.gatewayDetail")}</span>
                <a className="np-pill" href="/dashboard">{copy("nectarlet.usage.fullAnalysis")}</a>
              </div>
            </section>
          </>}
    </div>
  </div>;
}
