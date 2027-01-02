import { useEffect, useMemo, useState } from "react";
import { LoaderCircle, RefreshCw, Search } from "lucide-react";
import { copy } from "../lib/copy";
import { useDashboardDay } from "../hooks/use-dashboard-day";
import { useLocale } from "../hooks/useLocale.js";
import { useTokenFormat } from "../hooks/useTokenFormat.js";
import { useTheme } from "../hooks/useTheme.js";
import { getSessions } from "../lib/sessions-api";
import { formatWhen } from "../lib/session-format";
import { rangeOf } from "./usage";
import { SourceLogo, sourceName } from "./identity";
import "./pages.css";

function localDay(iso) {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, "0"),
    String(date.getDate()).padStart(2, "0")].join("-");
}

// 采蜜足迹 — session archive. Reads the local sessions endpoint (metadata only,
// no prompts or replies) and renders the prototype's tiles + search + table.
// The full session browser (filters, detail drawer, resume) stays one click
// away through the header action.
export default function NativeSessionsPage() {
  const { todayKey } = useDashboardDay(null);
  const { resolvedLocale } = useLocale();
  const { formatTokens } = useTokenFormat();
  const { resolvedTheme } = useTheme();
  const [request, setRequest] = useState(0);
  const [state, setState] = useState({ status: "loading", data: null });
  const [search, setSearch] = useState("");
  const [limit, setLimit] = useState(25);
  const { from, to } = rangeOf(todayKey, "week");
  const dark = resolvedTheme === "dark";

  useEffect(() => {
    let current = true;
    setState((prev) => ({ status: prev.data ? "refreshing" : "loading", data: prev.data }));
    getSessions({ from, to, limit: 200 }).then((data) => {
      if (current) setState({ status: "ready", data });
    }).catch(() => {
      if (current) setState((prev) => ({ status: prev.data ? "ready" : "error", data: prev.data }));
    });
    return () => { current = false; };
  }, [from, to, request]);

  const sessions = useMemo(() => state.data?.sessions ?? [], [state.data]);
  const todayCount = useMemo(() => sessions.filter((s) =>
    localDay(s.started_at) === todayKey || localDay(s.last_used_at) === todayKey).length, [sessions, todayKey]);
  const activeSources = useMemo(() => new Set(sessions.map((s) => s.source)).size, [sessions]);
  const filter = search.trim().toLowerCase();
  const rows = useMemo(() => sessions.filter((s) => !filter ||
    [s.title ?? "", s.project_ref ?? "", s.project_key ?? "", s.model ?? "", s.source, sourceName(s.source)]
      .some((v) => String(v).toLowerCase().includes(filter))), [sessions, filter]);
  const visible = rows.slice(0, limit);

  return <div className="nl np" data-theme={dark ? "dark" : "light"}>
    <div className="nl-wrap nl-main">
      <header className="np-head">
        <div>
          <span className="nl-eyebrow">{copy("nectarlet.sessions.eyebrow")}</span>
          <h1>{copy("nectarlet.sessions.title")}</h1>
          <p className="np-lead">{copy("nectarlet.sessions.lead")}</p>
        </div>
        <div className="np-head-actions">
          <a className="np-pill" href="/sessions">{copy("nectarlet.sessions.full")}</a>
          <button type="button" className="np-pill" onClick={() => setRequest((n) => n + 1)}>
            <RefreshCw size={14} />{copy("nectarlet.refresh")}</button>
        </div>
      </header>

      <section className="np-panel">
        <div className="np-section-head">
          <h2>{copy("nectarlet.sessions.archive")}</h2>
          <span className="np-note">{from} — {to.slice(5)}</span>
        </div>
        {state.status === "loading"
          ? <p className="np-loading"><LoaderCircle size={20} className="nl-spinning" />{copy("nectarlet.loading")}</p>
          : state.status === "error"
            ? <p className="np-loading">{copy("nectarlet.error")}
              <button type="button" className="np-pill" onClick={() => setRequest((n) => n + 1)}>{copy("nectarlet.retry")}</button></p>
            : <>
              <div className="np-metrics">
                <div className="np-metric">
                  <small>{copy("nectarlet.sessions.today")}</small>
                  <strong>{todayCount}</strong>
                  <em>{copy("nectarlet.sessions.all")}</em>
                </div>
                <div className="np-metric">
                  <small>{copy("nectarlet.sessions.activeSources")}</small>
                  <strong>{activeSources}</strong>
                  <em>{copy("nectarlet.sessions.bySource")}</em>
                </div>
              </div>
              <label className="np-search-row">
                <Search size={15} aria-hidden="true" />
                <input className="np-input" type="search" value={search} onChange={(e) => setSearch(e.target.value)}
                  placeholder={copy("nectarlet.sessions.search")} aria-label={copy("nectarlet.sessions.search")} />
              </label>
              {rows.length === 0
                ? <p className="np-empty">{copy("nectarlet.sessions.empty")}</p>
                : <div className="np-table-wrap">
                  <table className="np-table">
                    <thead><tr>
                      <th>{copy("nectarlet.usage.source")}</th>
                      <th>{copy("nectarlet.sessions.colSession")}</th>
                      <th className="np-num">{copy("nectarlet.tokens")}</th>
                      <th className="np-num">{copy("nectarlet.sessions.colTime")}</th>
                    </tr></thead>
                    <tbody>
                      {visible.map((s) => <tr key={s.session_hash || s.session_id || s.started_at + s.source}>
                        <td><span className="np-cell-main">
                          <span className="np-cell-logo"><SourceLogo source={s.source} /></span>
                          {sourceName(s.source)}</span></td>
                        <td>{s.title || s.project_ref || s.project_key || "—"}</td>
                        <td className="np-num">{formatTokens(s.total_tokens ?? s.combined_total_tokens ?? 0)}</td>
                        <td className="np-num">{formatWhen(s.last_used_at || s.started_at || s.ended_at, resolvedLocale)}</td>
                      </tr>)}
                    </tbody>
                  </table>
                </div>}
              {limit < rows.length && <button type="button" className="np-pill np-offer-more"
                onClick={() => setLimit(limit + 25)}>{copy("nectarlet.more")}</button>}
            </>}
      </section>
    </div>
  </div>;
}
