import { useMemo, useState } from "react";
import { ArrowUpRight, LoaderCircle, Search } from "lucide-react";
import { copy } from "../lib/copy";
import { useDashboardDay } from "../hooks/use-dashboard-day";
import { useCurrency } from "../hooks/useCurrency.js";
import { useTokenFormat } from "../hooks/useTokenFormat.js";
import { useTheme } from "../hooks/useTheme.js";
import { useUsageLimits } from "../hooks/use-usage-limits";
import { useOverview } from "./store";
import { formatterOf, groupSources, providersFrom } from "./usage";
import { SourceLogo, sourceName } from "./identity";
import "./pages.css";

function quotaTitle(seconds) {
  if (!seconds) return copy("nectarlet.left");
  if (seconds % 86400 === 0) return copy("nectarlet.daysLeft", { n: seconds / 86400 });
  if (seconds % 3600 === 0) return copy("nectarlet.hoursLeft", { n: seconds / 3600 });
  return copy("nectarlet.left");
}

function lowestRemaining(s) {
  const windows = s.quota?.windows ?? [];
  if (!windows.length) return Infinity;
  return Math.min(...windows.map((w) => w.remaining));
}

// 蜜源 — sources and remaining quota. Reads the same overview window as the
// home comb plus the existing usage-limits hook; quota, reference value and
// reported cost stay in separate lines so they are never conflated.
export default function NativeQuotaPage() {
  const { todayKey, timeZone, tzOffsetMinutes } = useDashboardDay(null);
  const overview = useOverview(todayKey, timeZone, tzOffsetMinutes);
  const limits = useUsageLimits();
  const { currency, rate } = useCurrency();
  const { formatTokens } = useTokenFormat();
  const { resolvedTheme } = useTheme();
  const [search, setSearch] = useState("");
  const [onlyQuota, setOnlyQuota] = useState(false);
  const [sort, setSort] = useState("default");
  const fmt = useMemo(() => formatterOf(currency, rate, formatTokens), [currency, rate, formatTokens]);
  const providers = useMemo(() => providersFrom(limits.data), [limits.data]);
  const sources = useMemo(
    () => groupSources(overview.snapshot?.items ?? [], providers), [overview.snapshot, providers]);

  const filter = search.trim().toLowerCase();
  const shown = useMemo(() => {
    const list = sources.filter((s) => (s.tokens > 0 || Boolean(s.quota?.windows.length)) &&
      (!onlyQuota || s.quota?.windows.length) &&
      (!filter || [s.source, sourceName(s.source), s.quota?.plan ?? ""]
        .some((v) => String(v).toLowerCase().includes(filter))));
    if (sort === "quota") return [...list].sort((a, b) => lowestRemaining(a) - lowestRemaining(b));
    if (sort === "name") return [...list].sort((a, b) => sourceName(a.source).localeCompare(sourceName(b.source)));
    return list;
  }, [sources, onlyQuota, filter, sort]);
  const dark = resolvedTheme === "dark";
  const loading = overview.loading && limits.isLoading;

  return <div className="nl np" data-theme={dark ? "dark" : "light"}>
    <div className="nl-wrap nl-main">
      <header className="np-head">
        <div>
          <span className="nl-eyebrow">{copy("nectarlet.quota.eyebrow")}</span>
          <h1>{copy("nectarlet.quota.title")}</h1>
          <p className="np-lead">{copy("nectarlet.quota.lead")}</p>
        </div>
        <div className="np-head-actions">
          <button type="button" className="np-pill" aria-pressed={onlyQuota}
            onClick={() => setOnlyQuota(!onlyQuota)}>{copy("nectarlet.withQuota")}</button>
        </div>
      </header>

      <section>
        <div className="np-section-head">
          <div>
            <span className="nl-eyebrow">{copy("nectarlet.quota.sourcesEyebrow")}</span>
            <h2>{copy("nectarlet.quota.sourcesTitle")}</h2>
          </div>
        </div>
        <div className="np-controls">
          <label className="np-input-wrap" style={{ flex: "1 1 240px", display: "flex", alignItems: "center", gap: 8 }}>
            <Search size={15} style={{ flex: "none", color: "var(--nl-ink-3)" }} />
            <input className="np-input" type="search" value={search} onChange={(e) => setSearch(e.target.value)}
              placeholder={copy("nectarlet.quota.search")} aria-label={copy("nectarlet.quota.search")}
              style={{ border: 0, paddingLeft: 0, minHeight: 38 }} />
          </label>
          <select className="np-select" value={sort} onChange={(e) => setSort(e.target.value)}
            aria-label={copy("nectarlet.quota.sort")}>
            <option value="default">{copy("nectarlet.quota.sortDefault")}</option>
            <option value="quota">{copy("nectarlet.quota.sortQuota")}</option>
            <option value="name">{copy("nectarlet.quota.sortName")}</option>
          </select>
          <span className="np-note">{copy("nectarlet.quota.count", { count: String(shown.length) })}</span>
        </div>
        <p className="np-note">{copy("nectarlet.quota.notice")}</p>
      </section>

      {(limits.isLoading || overview.loading) && !sources.length
        ? <p className="np-loading"><LoaderCircle size={20} className="nl-spinning" />{copy("nectarlet.loading")}</p>
        : shown.length === 0
          ? <p className="np-empty">{filter || onlyQuota ? copy("nectarlet.noMatch") : copy("nectarlet.noData")}</p>
          : <div className="np-source-grid">
            {shown.map((s) => {
              const windows = s.quota?.windows ?? [];
              return <article className="np-source" key={s.source}>
                <div className="np-source-top">
                  <span className="np-source-logo"><SourceLogo source={s.source} /></span>
                  <div className="np-source-id">
                    <h3>{sourceName(s.source)}</h3>
                    {s.quota?.plan && <small>{s.quota.plan}</small>}
                  </div>
                  <ArrowUpRight size={15} className="np-source-arrow" />
                </div>
                <div className="np-source-value">
                  <strong>{s.tokens > 0 ? fmt.tokens(s.tokens) : "—"}</strong>
                  <small>{copy("nectarlet.tokens")}</small>
                </div>
                <b className="np-source-price">{fmt.money(s.reference)}</b>
                <span className="np-source-funding">
                  {s.quota?.error ? copy("nectarlet.quotaError") : windows.length ? "" : copy("nectarlet.noQuota")}
                </span>
                {windows.length > 0 && <div className="np-source-quota">
                  {windows.map((w, i) => <div className="np-window" key={i} data-old={w.stale || undefined}>
                    <span>{quotaTitle(w.seconds)}</span><b>{w.remaining}%</b>
                    <span className="np-meter"><i style={{ width: w.remaining + "%" }} data-low={w.remaining < 15} /></span>
                  </div>)}
                </div>}
              </article>;
            })}
          </div>}
    </div>
  </div>;
}
