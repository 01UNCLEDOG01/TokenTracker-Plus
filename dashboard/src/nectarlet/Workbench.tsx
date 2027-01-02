import { useMemo, useState } from "react";
import {
  ArrowLeft, ArrowUpRight, CalendarDays, ChevronRight, CircleAlert, CircleHelp, FileSearch,
  Gauge, Gift, History, LoaderCircle, Monitor, Moon, PawPrint, RefreshCw, Search, Sun, Trophy,
} from "lucide-react";
import { copy } from "../lib/copy";
import { formatUsdCurrency } from "../lib/format";
import { isNativeWindowsApp } from "../lib/native-bridge";
import { DailyClaim } from "./DailyClaim";
import { Trend } from "./Trend";
import { Trace, fundingNames } from "./Trace";
import { assign, groupSources, measure, type Formatter, type Funding, type Period, type Provider,
  type Quota, type Snapshot, type Sources } from "./usage";
import type { ClaimDevice } from "./checkin";
import "./workbench.css";

type Props = {
  mark: string; theme: "light" | "dark"; demo?: boolean;
  period: Period; setPeriod: (value: Period) => void; from: string; to: string;
  data: Snapshot | null; failed: boolean; refreshFailed?: boolean; reload: () => void;
  providers: Provider[]; quotaError?: boolean; quotaLoading?: boolean; refreshing?: boolean; demoTime?: number;
  sourceName: (id: string) => string; SourceLogo: (props: { source: string }) => JSX.Element;
  formatTokens: (n: number) => string; currency: string; rate: number; device?: ClaimDevice;
};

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
    <span>{stale || elapsed ? copy("nectarlet.stale") : stamp
      ? copy("nectarlet.reset", { time: (stamp.toDateString() === new Date(now).toDateString()
        ? "" : (stamp.getMonth() + 1) + "/" + stamp.getDate() + " ") + time }) : "—"}</span>
  </span>;
}

export function Workbench(props: Props) {
  const { demo = false, theme, period, setPeriod, mark, data, failed, reload, from, to,
    providers, quotaError, quotaLoading, sourceName, SourceLogo, currency, rate, formatTokens, device } = props;
  const [dark, setDark] = useState(theme === "dark");
  const [trace, setTrace] = useState<{ source: string | null; free: boolean } | null>(null);
  const close = () => { setTrace(null); };
  const [search, setSearch] = useState("");
  const range = from + "/" + to;
  const [labels, setLabels] = useState<{ range: string; values: Sources }>({ range: "", values: new Map() });
  const [onlyQuota, setOnlyQuota] = useState(false);
  const [limit, setLimit] = useState(12);
  const overrides = useMemo(() => {
    return labels.range === range ? labels.values : new Map<string, Funding>();
  }, [range, labels]);
  const entries = useMemo(() => assign(data?.items ?? [], overrides), [data, overrides]);
  const all = useMemo(() => measure(entries), [entries]);
  const sources = useMemo(() => groupSources(entries, providers), [entries, providers]);
  const fmt: Formatter = {
    money: (n) => {
      if (n == null) return "—";
      const value = formatUsdCurrency(n, { currency, rate, decimals: n * rate < .01 ? 4 : 2 });
      if (n * rate < .0001 && n > 0) {
        return "<" + formatUsdCurrency(.0001 / rate, { currency, rate, decimals: 4 });
      }
      return value;
    },
    tokens: formatTokens,
  };
  const periods: [Period, string][] = [
    ["today", copy("nectarlet.today")], ["yesterday", copy("nectarlet.yesterday")],
    ["week", copy("nectarlet.week")], ["month", copy("nectarlet.month")], ["thirty", copy("nectarlet.thirty")],
  ];
  const names = fundingNames();
  const filter = search.trim().toLowerCase();
  const shown = sources.filter((s) => (!onlyQuota || s.quota?.windows.length) &&
    (!filter || [s.source, sourceName(s.source), ...s.items.map((e) => e.model ?? "")]
      .some((v) => v.toLowerCase().includes(filter))));
  const loading = !data && !failed;
  const inspect = (source: string | null = null, free = false) => setTrace({ source, free });
  const setRange = (value: Period) => {
    if (period !== value) {
      setLabels({ range: "", values: new Map() });
      setTrace(null);
      setPeriod(value);
    }
  };
  const links = [
    ["/limits", Gauge, copy("nav.limits")], ["/sessions", History, copy("nav.sessions")],
    ["/perks", Gift, copy("nav.perks")], ["/achievements", Trophy, copy("nav.achievements")],
    ["/pet-settings", PawPrint, copy("nav.pet")],
  ] as const;

  return <div className="nl" data-theme={dark ? "dark" : "light"}>
    <header className="nl-top">
      <div className="nl-wrap nl-bar">
        <div className="nl-brand"><img src={mark} alt="" /><strong>{copy("nectarlet.name")}</strong></div>
        {!demo ? <nav aria-label={copy("nectarlet.navigation")}>
          {links.map(([href, Icon, text]) => <a key={href} href={href}><Icon size={16} />{text}</a>)}
        </nav> : <span className="nl-tagline">{copy("nectarlet.tagline")}</span>}
        <div className="nl-actions">
          <span className="nl-local"><i />{demo ? copy("nectarlet.demo") : copy("nectarlet.local")}</span>
          <button className="nl-icon" type="button" aria-label={copy("nectarlet.theme")} onClick={() => setDark(!dark)}>
            {dark ? <Sun size={18} /> : <Moon size={18} />}
          </button>
          {!demo && <a href="/dashboard" className="nl-classic"><ArrowLeft size={15} />{copy("nectarlet.classic")}</a>}
        </div>
      </div>
    </header>
    <main className="nl-wrap nl-main">
      <div className="nl-heading nl-title">
        <div className="nl-page-title"><h1>{copy("nectarlet.harvest")}</h1>
          <span><CalendarDays size={14} />{from === to ? from : from + " — " + to.slice(5)}</span>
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
      <div className="nl-main-grid">
        <section className="nl-hero" aria-busy={loading}>
          {failed || loading ? <div className="nl-fallback" role="status">
            {loading ? <LoaderCircle size={26} className="nl-spinning" /> : <CircleAlert size={24} />}
            <span>{loading ? copy("nectarlet.loading") : copy("nectarlet.error")}</span>
            {failed && <button type="button" onClick={reload}>{copy("nectarlet.retry")}</button>}
          </div> : <>
            {props.refreshFailed && <div className="nl-refresh-note" role="alert">
              <CircleAlert size={15} />
              <span>{copy("nectarlet.refresh_failed")}</span>
              <button type="button" onClick={reload}>{copy("nectarlet.retry")}</button>
            </div>}
            <div className="nl-hero-upper">
              <div className="nl-figure">
                <button type="button" onClick={() => inspect()} className="nl-guide">
                  {copy("nectarlet.reference")} <CircleHelp size={15} />
                </button>
                <button type="button" className="nl-number" onClick={() => inspect()}>{fmt.money(all.reference)}</button>
                <span className="nl-muted">{all.tokens.toLocaleString()} {copy("nectarlet.tokens")}
                  {all.unpriced > 0 && <em>{copy("nectarlet.partial")}</em>}</span>
              </div>
              <Trend key={range} {...{ items: entries, from, to, fmt }} />
            </div>
            <div className="nl-metrics">
              <button type="button" onClick={() => inspect(null, true)}>
                <span><i />{copy("nectarlet.freeValue")}</span>
                <strong>{fmt.money(all.free)}</strong>
                {all.free != null && all.reference != null && <em>{(100 * all.free / all.reference).toFixed(1)}%</em>}
              </button>
              <button type="button" onClick={() => inspect()}>
                <span>{copy("nectarlet.reported")}</span><strong>{fmt.money(all.reported)}</strong>
                {all.partial && <em>{copy("nectarlet.costIncomplete")}</em>}
              </button>
              <button type="button" className="nl-open-trace" onClick={() => inspect()}>
                <FileSearch size={17} />{copy("nectarlet.trace")}<ChevronRight size={14} />
              </button>
            </div>
          </>}
        </section>
        <DailyClaim device={device} demo={demo} />
      </div>
      <div className="nl-context">
        <Monitor size={14} /><span>{copy("nectarlet.context")}</span>
        {Boolean(all.official) && <span>{copy("nectarlet.extra", { tokens: fmt.tokens(all.official) })}</span>}
        {Boolean(overrides.size) && <button type="button" onClick={() => setLabels({ range: "", values: new Map() })}>
          {copy("nectarlet.clear", { count: overrides.size })}</button>}
      </div>
      <div className="nl-heading nl-sources">
        <h2>{copy("nectarlet.sources")}<span>{sources.length}</span></h2>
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
      {!loading && !shown.length && <p className="nl-empty">{filter || onlyQuota ? copy("nectarlet.noMatch") : copy("nectarlet.noData")}</p>}
      {limit < shown.length && <button type="button" className="nl-text-btn" onClick={() => setLimit(limit + 12)}>
        {copy("nectarlet.more")}</button>}
      <footer className="nl-footer">
        <span>{copy("nectarlet.tagline")}</span>
        {!demo && !isNativeWindowsApp() && <a href="/widgets">{copy("nav.widgets")}<ArrowUpRight size={14} /></a>}
      </footer>
    </main>
    {data && trace && <Trace {...{ data, fmt, sourceName, demo }} items={entries} source={trace.source}
      freeOnly={trace.free} close={close} classification={overrides.get(trace.source ?? "")}
      change={(value) => {
        if (!trace.source) return;
        const values = new Map(overrides);
        if (value === "unknown") values.delete(trace.source);
        else values.set(trace.source, value);
        setLabels({ range, values });
      }} />}
  </div>;
}
