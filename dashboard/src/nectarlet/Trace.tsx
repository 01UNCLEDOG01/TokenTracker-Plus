import { useEffect, useRef, useState } from "react";
import { ArrowUpRight, ChevronDown, X } from "lucide-react";
import { copy } from "../lib/copy";
import { measure, type Entry, type Formatter, type Funding, type Snapshot } from "./usage";

export function fundingNames(): Record<Funding, string> {
  return {
    free: copy("nectarlet.free"), subscription: copy("nectarlet.subscription"),
    api: copy("nectarlet.api"), self: copy("nectarlet.self"), unknown: copy("nectarlet.unknown"),
  };
}

type Props = {
  data: Snapshot; items: Entry[]; fmt: Formatter; sourceName: (id: string) => string;
  source: string | null; freeOnly: boolean; close: () => void; demo: boolean;
  classification?: Funding; change: (label: Funding) => void;
};

function EntryDetail({ entry: e, fmt, source }: { entry: Entry; fmt: Formatter; source: string }) {
  const basis = { model: copy("nectarlet.modelPrice"), comparable: copy("nectarlet.comparable"),
    official: copy("nectarlet.official"), unpriced: copy("nectarlet.unpriced") };
  const value = (v?: number) => { return v == null ? "—" : v.toLocaleString(); };
  const time = e.hour == null ? "" : " " + String(e.hour).padStart(2, "0") + ":00";
  return <details className="nl-entry">
    <summary>
      <span>
        <strong>{e.model ?? basis.official}</strong>
        <small>{e.day}{time} · {source} · {fundingNames()[e.funding]}</small>
      </span>
      <span><strong>{fmt.money(e.referenceUsd)}</strong><small>{fmt.tokens(e.tokens)} {copy("nectarlet.tokens")}</small></span>
      <ChevronDown size={15} />
    </summary>
    <div className="nl-entry-body">
      <p>{basis[e.basis]}{e.partial && " · " + copy("nectarlet.costIncomplete")}</p>
      {e.basis === "official" && <p>{copy("nectarlet.utc")}</p>}
      <dl>{[
        [copy("nectarlet.total"), value(e.tokens)],
        [copy("nectarlet.billable"), value(e.billable)],
        ...(e.basis === "official" ? [] : [
          [copy("nectarlet.input"), value(e.input)], [copy("nectarlet.output"), value(e.output)],
          [copy("nectarlet.cache"), value(e.cached)], [copy("nectarlet.write"), value(e.cacheWrite)],
          [copy("nectarlet.reasoning"), value(e.reasoning)],
          [copy("nectarlet.buckets"), value(e.buckets)],
        ]),
        ...(e.reportedUsd == null ? [] : [[copy("nectarlet.reported"), "$" + e.reportedUsd.toFixed(6)]]),
        ...(e.reportedCny == null ? [] : [[copy("nectarlet.reportedCny"), "¥" + e.reportedCny]]),
        ...(e.credits == null ? [] : [[copy("nectarlet.credits"), String(e.credits)]]),
      ].map(([label, n]) => <div key={label}><dt>{label}</dt><dd>{n}</dd></div>)}</dl>
    </div>
  </details>;
}

export function Trace({ data, items, fmt, sourceName, source, freeOnly, close, demo, classification, change }: Props) {
  const ref = useRef<HTMLDialogElement | null>(null);
  const [limit, setLimit] = useState(30);
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState(() => null as Funding | null);
  const labels = fundingNames();
  const query = search.toLowerCase().trim();
  const all = items.filter((e) => (!source || source === e.source) && (!freeOnly || e.funding === "free"));
  const candidates = query ? all.filter((e) => [e.source, sourceName(e.source), e.model, e.day, labels[e.funding]]
    .some((v) => v?.toLowerCase().includes(query))) : all;
  const entries = filter ? candidates.filter((e) => e.funding === filter) : candidates;
  const groups = (["free", "subscription", "api", "self", "unknown"] as const).map((id) => {
    const values = candidates.filter((e) => id === e.funding);
    return { id, present: values.length !== 0, ...measure(values) };
  });
  const totals = measure(entries);
  const assignable = source && data.items.some((e) => e.source === source && e.basis !== "official" && e.funding === "unknown");
  useEffect(() => {
    const node = ref.current!;
    node.showModal();
    return () => node.close();
  }, []);

  const params = new URLSearchParams({ from: data.from, to: data.to });
  if (source) params.set("source", source);
  return <dialog className="nl-trace" ref={ref} aria-labelledby="nl-trace-title"
    onCancel={close} onClick={(event) => { if (event.target === event.currentTarget) close(); }}>
    <div className="nl-drawer">
      <div className="nl-heading">
        <div><small>{data.from} — {data.to}</small>
          <h2 id="nl-trace-title">{source ? sourceName(source) : freeOnly ? copy("nectarlet.freeValue") : copy("nectarlet.trace")}</h2>
        </div>
        <button type="button" className="nl-icon" aria-label={copy("nectarlet.close")} onClick={close}><X size={20} /></button>
      </div>
      <div className="nl-trace-scroll">
        <div className="nl-trace-total">
          <span>{copy("nectarlet.reference")}</span><strong>{fmt.money(totals.reference)}</strong>
          <span>{totals.tokens.toLocaleString()} {copy("nectarlet.tokens")} · {copy("nectarlet.entries",{count: entries.length})}</span>
        </div>
        {!source && !freeOnly && <div className="nl-breakdown">
          {groups.map((g) => <button type="button" key={g.id} aria-pressed={filter === g.id} disabled={!g.present && filter !== g.id}
            onClick={() => { setFilter(filter === g.id ? null : g.id); setLimit(30); }}>
            <span><i data-fund={g.id}/>{labels[g.id]}</span>
            <small>{g.present ? fmt.tokens(g.tokens) : "—"}</small>
            <strong>{fmt.money(g.reference)}</strong>
          </button>)}
        </div>}
        {assignable && <div className="nl-assign">
          <label>{copy("nectarlet.classify")}
            <select value={classification ?? "unknown"} onChange={(e) => change(e.target.value as Funding)}>
              {(["unknown", "free", "subscription", "api", "self"] as const).map((v) =>
                <option key={v} value={v}>{labels[v]}</option>)}
            </select>
          </label>
          <p>{copy("nectarlet.ephemeral")}</p>
        </div>}
        {freeOnly && !all.length &&
          <p className="nl-fine">{copy("nectarlet.freeHelp")}</p>}
        <p className="nl-fine">{copy("nectarlet.explain")}</p>
        {Boolean(totals.official) && <p className="nl-fine">{copy("nectarlet.utc")}</p>}
        {totals.unpriced > 0 && <p className="nl-fine">{copy("nectarlet.unpricedTokens", { count: fmt.tokens(totals.unpriced) })}</p>}
        {totals.partial && <p className="nl-fine">{copy("nectarlet.costIncomplete")}</p>}
        {Boolean(data.excludedSources.length) && <p className="nl-fine">{copy("nectarlet.excluded", {
          sources: data.excludedSources.map((x) => sourceName(x.source)).join(" · "),
        })}</p>}
        <input className="nl-search" type="search" aria-label={copy("nectarlet.findEntry")} placeholder={copy("nectarlet.findEntry")}
          value={search} onChange={(e) => { setSearch(e.target.value); setLimit(30); }} />
        {entries.slice(0, limit).map((e, i) =>
          <EntryDetail key={[e.day, e.hour, e.source, e.model, e.basis, i].join("/")} entry={e} fmt={fmt} source={sourceName(e.source)} />)}
        {!entries.length && (!freeOnly || Boolean(query)) && <p className="nl-fine">{copy("nectarlet.noEvidence")}</p>}
        {limit < entries.length && <button type="button" className="nl-text-btn" onClick={() => setLimit(limit + 30)}>
          {copy("nectarlet.more")}</button>}
      </div>
      {!demo && !freeOnly && <a className="nl-to-sessions" href={"/sessions?" + params}>
        {copy("nectarlet.visitSessions")} <ArrowUpRight size={16} />
      </a>}
    </div>
  </dialog>;
}
