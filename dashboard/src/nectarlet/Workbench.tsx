import { useMemo, useState } from "react";
import {
  ArrowUpRight, ChevronRight, CircleAlert, FileSearch, Gauge, LoaderCircle, Monitor, RefreshCw, Search,
} from "lucide-react";
import { copy } from "../lib/copy";
import { isNativeWindowsApp } from "../lib/native-bridge";
import { QuickClaim } from "./QuickClaim";
import { DailyHive, HiveLedger, bucketBySource, type LedgerMetric } from "./Hive";
import { Trend } from "./Trend";
import { Trace, fundingNames } from "./Trace";
import { confirmFunding } from "./funding-confirm";
import { assign, formatterOf, groupSources, measure, type Formatter, type Funding, type Period, type Provider,
  type Quota, type Snapshot, type Sources } from "./usage";
import "./workbench.css";

type Props = {
  mark: string; theme: "light" | "dark"; demo?: boolean;
  period: Period; setPeriod: (value: Period) => void; from: string; to: string;
  data: Snapshot | null; failed: boolean; reload: () => void;
  providers: Provider[]; quotaError?: boolean; quotaLoading?: boolean; refreshing?: boolean; demoTime?: number;
  refreshFailed?: boolean;
  sourceName: (id: string) => string; SourceLogo: (props: { source: string }) => JSX.Element;
  formatTokens: (n: number) => string; currency: string; rate: number;
  history?: Snapshot | null;
};

const MONTHS = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];

/** "02 JAN / 2027" — the comb's dateline, matching the approved prototype. */
function dateline(day: string) {
  const [y, m, d] = day.split("-");
  const month = MONTHS[Number(m) - 1];
  return month ? `${d} ${month} / ${y}` : day;
}

function quotaTitle(seconds?: number) {
  if (!seconds) return copy("nectarlet.left");
  if (seconds % 86400 === 0) return copy("nectarlet.daysLeft", { n: seconds / 86400 });
  if (seconds % 3600 === 0) return copy("nectarlet.hoursLeft", { n: seconds / 3600 });
  return copy("nectarlet.left");
}

function WindowBar({ info, now = Date.now() }: { info: Quota; now?: number }) {
  const { remaining, reset, seconds, stale } = info;
  const stamp = reset ? new Date(reset) : null;
  const time = stamp?.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
  const elapsed = reset != null && reset <= now;
  return <span className="nl-window" data-old={stale || elapsed}>
    <span>{quotaTitle(seconds)}</span>
    <span className="nl-meter"><i style={{ width: remaining + "%" }} data-low={remaining < 15} /></span>
    <strong>{remaining}%</strong>
    <span className="nl-window-reset">{stale || elapsed ? copy("nectarlet.stale") : stamp
      ? (stamp.toDateString() === new Date(now).toDateString()
        ? time : (stamp.getMonth() + 1) + "/" + stamp.getDate() + " " + time) : "—"}</span>
  </span>;
}

export function Workbench(props: Props) {
  const { demo = false, theme, period, setPeriod, data, failed, reload, from, to, history,
    providers, quotaError, quotaLoading, sourceName, SourceLogo, currency, rate, formatTokens } = props;
  const [dark] = useState(theme === "dark");
  const [trace, setTrace] = useState<{ source: string | null; free: boolean } | null>(null);
  const close = () => { setTrace(null); };
  const [search, setSearch] = useState("");
  const range = from + "/" + to;
  const [labels, setLabels] = useState<{ range: string; values: Sources }>({ range: "", values: new Map() });
  const [onlyQuota, setOnlyQuota] = useState(false);
  const [metric, setMetric] = useState<LedgerMetric>("tokens");
  const [limit, setLimit] = useState(12);
  const overrides = useMemo(() => {
    return labels.range === range ? labels.values : new Map<string, Funding>();
  }, [range, labels]);
  const entries = useMemo(() => assign(data?.items ?? [], overrides), [data, overrides]);
  const all = useMemo(() => measure(entries), [entries]);
  const sources = useMemo(() => groupSources(entries, providers), [entries, providers]);
  // The comb always shows the last day of the selected range: today for every
  // preset except "yesterday", where it is that day.
  const day = to;
  const dayEntries = useMemo(() => entries.filter((e) => e.day === day), [entries, day]);
  const dayBuckets = useMemo(() => bucketBySource(dayEntries), [dayEntries]);
  const dayTotals = useMemo(() => measure(dayEntries), [dayEntries]);
  const rangeText = from === to ? from : from + " — " + to.slice(5);
  const fmt: Formatter = formatterOf(currency, rate, formatTokens);
  const periods: [Period, string][] = [
    ["today", copy("nectarlet.today")], ["yesterday", copy("nectarlet.yesterday")],
    ["week", copy("nectarlet.week")], ["month", copy("nectarlet.month")], ["thirty", copy("nectarlet.thirty")],
  ];
  const names = fundingNames();
  const filter = search.trim().toLowerCase();
  // Providers with no usage and no visible quota window are noise on a comb page.
  const shown = sources.filter((s) => (s.tokens > 0 || Boolean(s.quota?.windows.length)) &&
    (!onlyQuota || s.quota?.windows.length) &&
    (!filter || [s.source, sourceName(s.source), ...s.items.map((e) => e.model ?? "")]
      .some((v) => v.toLowerCase().includes(filter))));
  const loading = !data && !failed;
  const inspect = (source: string | null = null, free = false) => setTrace({ source, free });
  // Default classification shown in the drawer: uniform funding of the
  // non-official rows for this source (including a persisted owner confirmation).
  const traceFunding = useMemo(() => {
    if (!trace?.source) return undefined;
    const rows = (data?.items ?? []).filter((e) => e.source === trace.source && e.basis !== "official");
    if (!rows.length) return undefined;
    const first = rows[0].funding;
    return rows.every((e) => e.funding === first) ? first : undefined;
  }, [data, trace]);
  const setRange = (value: Period) => {
    if (period !== value) {
      setLabels({ range: "", values: new Map() });
      setTrace(null);
      setPeriod(value);
    }
  };

  return <div className="nl" data-theme={dark ? "dark" : "light"}>
    <div className="nl-wrap nl-main">
      <div className="nl-heading nl-title">
        <div className="nl-title-copy">
          <span className="nl-eyebrow">{copy("nectarlet.harvest.eyebrow")}</span>
          <h1>{copy("nectarlet.harvest")}</h1>
        </div>
        <div className="nl-controls">
          <div className="nl-period" role="group" aria-label={copy("nectarlet.period")}>
            {periods.map(([id, label]) => <button type="button" key={id} aria-pressed={period === id}
              onClick={() => setRange(id)}>{label}</button>)}
          </div>
          <button type="button" className="nl-icon" aria-label={copy("nectarlet.refresh")} title={copy("nectarlet.refresh")}
            onClick={reload} disabled={loading || props.refreshing}><RefreshCw size={16} className={loading || props.refreshing ? "nl-spinning" : ""} /></button>
        </div>
      </div>

      {props.refreshFailed && <div className="nl-refresh-note" role="status">
        <CircleAlert size={15} /><span>{copy("nectarlet.refresh_failed")}</span>
      </div>}

      <QuickClaim titleKey="nectarlet.dailyNectar" />

      {failed || loading
        ? <section className="nl-panel nl-brief-fallback" aria-busy={loading}>
          <div className="nl-fallback" role="status">
            {loading ? <LoaderCircle size={26} className="nl-spinning" /> : <CircleAlert size={24} />}
            <span>{loading ? copy("nectarlet.loading") : copy("nectarlet.error")}</span>
            {failed && <button type="button" onClick={reload}>{copy("nectarlet.retry")}</button>}
          </div>
        </section>
        : <>
          <div className="nl-hero">
            <section className="nl-panel nl-vault">
              <div className="nl-vault-copy">
                <span className="nl-eyebrow">{copy("nectarlet.vault.eyebrow")}</span>
                <p className="nl-vault-label">{copy("nectarlet.reference")}</p>
                <button type="button" className="nl-vault-number" onClick={() => inspect()}>
                  {fmt.money(all.reference)}</button>
                <div className="nl-vault-tokens">
                  <b>{fmt.tokens(all.tokens)}</b><span>{copy("nectarlet.tokens")}</span>
                  {all.partial && <em className="nl-tag">{copy("nectarlet.partial")}</em>}
                </div>
                <div className="nl-mini">
                  <button type="button" onClick={() => inspect(null, true)}>
                    <small>{copy("nectarlet.freeValue")}</small><b>{fmt.money(all.free)}</b>
                  </button>
                  <button type="button" onClick={() => inspect()}>
                    <small>{copy("nectarlet.reported")}</small><b>{fmt.money(all.reported)}</b>
                  </button>
                </div>
                <p className="nl-vault-note">{copy("nectarlet.vault.note")}</p>
              </div>
              <div className="nl-vault-hive">
                <DailyHive entries={entries} day={rangeText} maxSources={3} {...{ fmt, sourceName, SourceLogo }}
                  onOpen={(source) => inspect(source)} />
              </div>
            </section>

            <section className="nl-panel nl-daily">
              <div className="nl-daily-head">
                <div>
                  <span className="nl-eyebrow">{dateline(day)}</span>
                  <h2>{copy("nectarlet.hive.title")}</h2>
                </div>
                <span className="nl-count-pill">{copy("nectarlet.daily.activeCount", { count: String(dayBuckets.length) })}</span>
              </div>
              <div className="nl-daily-body">
                <DailyHive entries={dayEntries} day={day} {...{ fmt, sourceName, SourceLogo }}
                  onOpen={(source) => inspect(source)} />
                <div className="nl-daily-side">
                  <strong className="nl-daily-value">{fmt.money(dayTotals.reference)}</strong>
                  <span className="nl-daily-caption">{copy("nectarlet.daily.value")}</span>
                  {dayBuckets.length > 0
                    ? <ul className="nl-legend-rows">
                      {dayBuckets.slice(0, 6).map((bucket) => <li key={bucket.source}>
                        <span className="nl-legend-name">
                          <span className="nl-legend-logo"><SourceLogo source={bucket.source} /></span>
                          {sourceName(bucket.source)}
                        </span>
                        <b>{fmt.tokens(bucket.tokens)}</b>
                        <span className="nl-legend-bar"><i style={{ width: Math.max(3, Math.round(100 * bucket.tokens / Math.max(1, dayTotals.tokens))) + "%" }} /></span>
                      </li>)}
                    </ul>
                    : <p className="nl-daily-empty">{copy("nectarlet.hive.empty")}</p>}
                </div>
              </div>
              <div className="nl-comb-foot">
                <button type="button" onClick={() => inspect()}>
                  <FileSearch size={14} />{copy("nectarlet.trace")}<ChevronRight size={14} /></button>
              </div>
            </section>
          </div>

          <div className="nl-context">
            <Monitor size={14} /><span>{copy("nectarlet.context")}</span>
            {Boolean(all.official) && <span>{copy("nectarlet.extra", { tokens: fmt.tokens(all.official) })}</span>}
            {Boolean(overrides.size) && <button type="button" onClick={() => setLabels({ range: "", values: new Map() })}>
              {copy("nectarlet.clear", { count: overrides.size })}</button>}
          </div>

          <HiveLedger entries={history?.items ?? entries}
            from={history?.from ?? from} to={history?.to ?? to}
            {...{ fmt, metric, sourceName }} onMetric={setMetric} />

          <section className="nl-trend-card">
            <div className="nl-trend-head"><h2>{copy("nectarlet.trend")}</h2>
              <span>{copy("nectarlet.hourly")} / {copy("nectarlet.daily")}</span></div>
            <Trend key={range} {...{ items: entries, from, to, fmt }} />
          </section>

          <div className="nl-heading nl-sources">
            <h2>{copy("nectarlet.sources")}<span>{shown.length || sources.length}</span></h2>
            <div className="nl-tools">
              <button type="button" aria-pressed={onlyQuota} onClick={() => setOnlyQuota(!onlyQuota)}>
                <Gauge size={15} />{copy("nectarlet.withQuota")}</button>
              <label><Search size={15} /><input type="search" value={search} onChange={(e) => setSearch(e.target.value)}
                placeholder={copy("nectarlet.search")} aria-label={copy("nectarlet.search")} /></label>
            </div>
          </div>
          {(quotaLoading || quotaError) && <p role="status" className="nl-fine">
            {quotaLoading ? copy("nectarlet.quotaLoading") : copy("nectarlet.quotaError")}</p>}
          <div className="nl-list">
            {shown.slice(0, limit).map((s) => {
              const groupLabels = new Set(s.items.map((e) => { return e.funding; }));
              const label = groupLabels.size <= 1 ? names[s.items[0]?.funding ?? "unknown"] : copy("nectarlet.mixed");
              const windows = s.quota?.windows ?? [];
              return <button type="button" key={s.source} className="nl-card" onClick={() => inspect(s.source)}>
                <span className="nl-card-title">
                  <span className="nl-logo" data-logo={s.source}><SourceLogo source={s.source} /></span>
                  <span className="nl-card-name">{sourceName(s.source)}</span>
                  {s.quota?.plan && <span className="nl-plan">{s.quota.plan}</span>}
                  <ArrowUpRight size={16} />
                </span>
                <span className="nl-card-middle">
                  <span><strong>{s.items.length ? fmt.tokens(s.tokens) : "—"}</strong> {copy("nectarlet.tokens")}</span>
                  <span className="nl-price">{fmt.money(s.reference)}</span>
                </span>
                <span className="nl-funding" data-free={s.items[0]?.funding === "free" && groupLabels.size === 1}>
                  {label}{overrides.has(s.source) && " · " + copy("nectarlet.manual")}
                </span>
                <span className="nl-windows">
                  {windows.length ? windows.map((w, i) => <WindowBar key={i} info={w} now={props.demoTime} />)
                    : <span>{s.quota?.error ? copy("nectarlet.quotaError") : copy("nectarlet.noQuota")}</span>}
                </span>
              </button>;
            })}
          </div>
          {!shown.length && <p className="nl-empty">{filter || onlyQuota ? copy("nectarlet.noMatch") : copy("nectarlet.noData")}</p>}
          {limit < shown.length && <button type="button" className="nl-text-btn" onClick={() => setLimit(limit + 12)}>
            {copy("nectarlet.more")}</button>}
        </>}

      <footer className="nl-footer">
        <span>{copy("nectarlet.tagline")}</span>
        {!demo && !isNativeWindowsApp() && <a href="/widgets">{copy("nav.widgets")}<ArrowUpRight size={14} /></a>}
      </footer>
    </div>
    {data && trace && <Trace {...{ data, fmt, sourceName, demo }} items={entries} source={trace.source}
      freeOnly={trace.free} close={close}
      classification={overrides.get(trace.source ?? "") ?? traceFunding}
      change={(value) => {
        if (!trace.source) return;
        const source = trace.source;
        const values = new Map(overrides);
        if (value === "unknown") values.delete(source);
        else values.set(source, value);
        setLabels({ range, values });
        // Persist the owner's confirmation; the server applies it to every
        // future overview, so leaving the page no longer clears the label.
        void confirmFunding(source, value).then((saved) => { if (saved) reload(); });
      }} />}
  </div>;
}
