import { useEffect, useMemo, useRef, useState } from "react";
import { copy } from "../lib/copy";
import { measure, type Entry, type Formatter } from "./usage";
import {
  axialToPixel, cellState, fillFraction, intensityLevel, ringCoordinates, toneOf, weekGrid,
  type CellState,
} from "./hex";
import "./hive.css";

// Two shapes of the same language:
//   DailyHive   — today's comb: a centre cell for the day total and one cell per
//                 source around it, sized and filled from real token counts.
//   HiveLedger  — the same cells repeated over time, one comb per day, so the
//                 history reads as stored honey instead of a GitHub grid.
// Both are HTML+clip-path so source logos, text and focus order behave like the
// rest of the page; the geometry and encoding come from hex.ts.

const HEX_CLIP = "polygon(50% 0,100% 25%,100% 75%,50% 100%,0 75%,0 25%)";

type SourceBucket = {
  source: string;
  tokens: number;
  reference: number | null;
  funding: string;
  state: CellState;
};

export function bucketBySource(entries: Entry[]): SourceBucket[] {
  const map = new Map<string, Entry[]>();
  for (const entry of entries) {
    if (!map.has(entry.source)) map.set(entry.source, []);
    map.get(entry.source)!.push(entry);
  }
  return [...map].map(([source, items]) => {
    const totals = measure(items);
    const funds = new Set(items.map((i) => i.funding));
    return {
      source,
      tokens: totals.tokens,
      reference: totals.reference,
      funding: funds.size === 1 ? items[0].funding : "unknown",
      state: cellState({ tokens: totals.tokens, reference: totals.reference, partial: totals.partial }),
    };
  }).sort((a, b) => b.tokens - a.tokens || a.source.localeCompare(b.source));
}

function dayTotals(entries: Entry[]) {
  const totals = measure(entries);
  return { ...totals, state: cellState({ tokens: totals.tokens, reference: totals.reference, partial: totals.partial }) };
}

type HiveCellProps = {
  x: number; y: number; w: number; h: number;
  fill: number; tone: string; state: CellState;
  label: string; value: string; sub?: string; title: string;
  centre?: boolean; onClick?: () => void;
  logo?: React.ReactNode; share?: number;
};

function HiveCell({ x, y, w, h, fill, tone, state, label, value, sub, title, centre, onClick, logo, share }: HiveCellProps) {
  return <button type="button" className="hv-cell" data-tone={tone} data-state={state} data-centre={centre ? "1" : undefined}
    style={{ left: x, top: y, width: w, height: h, ["--hv-r" as string]: Math.round(Math.min(w, h / 1.1547) / 2) + "px" }}
    onClick={onClick} aria-label={title} title={title}>
    <span className="hv-honey" style={{ height: `${Math.round(Math.max(0, Math.min(1, fill)) * 100)}%` }} />
    <span className="hv-body">
      {logo && <span className="hv-logo">{logo}</span>}
      <span className="hv-label">{label}</span>
      <span className="hv-value">{value}</span>
      {sub && <span className="hv-sub">{sub}</span>}
      {share != null && <span className="hv-share" style={{ width: Math.round(share * 100) + "%" }} />}
    </span>
  </button>;
}

export type DailyHiveProps = {
  entries: Entry[]; day: string; fmt: Formatter;
  sourceName: (id: string) => string;
  SourceLogo?: (props: { source: string }) => JSX.Element;
  onOpen: (source: string | null) => void;
  /** Keep the comb compact: only the largest N sources get a ring cell. */
  maxSources?: number;
};

/**
 * The day's comb. The centre cell is the day; each ring cell is one source, and
 * the ring count follows the data (1 ring holds 6 sources, 2 rings hold 18)
 * instead of a fixed seven. The stage is measured, not fixed: the comb grows to
 * fill the card it sits in, so two sources read as one compact cluster and a
 * dozen sources fill the same card without shrinking into a corner.
 */
export function DailyHive({ entries, day, fmt, sourceName, SourceLogo, onOpen, maxSources }: DailyHiveProps) {
  const buckets = useMemo(() => {
    const all = bucketBySource(entries);
    return maxSources && maxSources > 0 ? all.slice(0, maxSources) : all;
  }, [entries, maxSources]);
  const total = useMemo(() => dayTotals(entries), [entries]);
  const rings = buckets.length <= 6 ? 1 : buckets.length <= 18 ? 2 : 3;
  const stageRef = useRef<HTMLDivElement | null>(null);
  const [stage, setStage] = useState({ w: 0, h: 0 });

  useEffect(() => {
    const node = stageRef.current;
    if (!node) return;
    const sync = () => setStage({ w: node.clientWidth, h: node.clientHeight });
    sync();
    const observer = new ResizeObserver(sync);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  // Pointy-top packing: width sqrt3*r*(2n+1), height r*(3n+2) for n rings.
  // Fill sideways first: with one or two sources the cluster reads as a row
  // around the day cell instead of a diagonal sliver in one corner.
  const slots = useMemo(() => {
    const ring = ringCoordinates(rings).filter((c) => c.ring > 0);
    const key = (c: { q: number; r: number }) => {
      const p = axialToPixel(c.q, c.r, 1);
      return [Math.round(Math.abs(p.y) * 100), -Math.round(Math.abs(p.x) * 100), p.x];
    };
    return [...ring].sort((a, b) => {
      const ka = key(a); const kb = key(b);
      return ka[0] - kb[0] || ka[1] - kb[1] || ka[2] - kb[2];
    });
  }, [rings]);
  const visible = buckets.slice(0, slots.length);
  // Fit the real cluster, not a full ring: three cells in a row must be allowed
  // to grow past the radius a complete ring would force them into.
  const unit = visible.map((_, i) => axialToPixel(slots[i].q, slots[i].r, 1));
  const halfW1 = Math.max(Math.sqrt(3) / 2, ...unit.map((p) => Math.abs(p.x) + Math.sqrt(3) / 2));
  const halfH1 = Math.max(1, ...unit.map((p) => Math.abs(p.y) + 1));
  const availW = stage.w || 640;
  const availH = stage.h || 340;
  // A narrow column (the vault's side comb on phones) needs a smaller floor,
  // otherwise the cluster cannot fit and cells would overlap the panel edge.
  const floor = availW < 300 ? 20 : availW < 420 ? 28 : 34;
  const cellR = Math.max(floor, Math.min(96, Math.floor(Math.min(
    (availW / 2 - 6) / halfW1,
    (availH / 2 - 6) / halfH1,
  ))));
  const w = Math.round(cellR * Math.sqrt(3));
  const h = Math.round(cellR * 2);
  const cw = w;
  const ch = h;
  const placed = visible.map((bucket, i) => ({ bucket, pixel: axialToPixel(slots[i].q, slots[i].r, cellR) }));
  const maxX = Math.max(cw / 2, ...placed.map(({ pixel }) => Math.abs(pixel.x) + w / 2));
  const maxY = Math.max(ch / 2, ...placed.map(({ pixel }) => Math.abs(pixel.y) + h / 2));
  const stageW = Math.round(maxX * 2 + 8);
  const stageH = Math.round(maxY * 2 + 8);
  const ox = stageW / 2;
  const oy = stageH / 2;
  const maxTokens = Math.max(1, ...visible.map((b) => b.tokens));
  const totalTokens = Math.max(1, total.tokens);

  return <div className="hv" data-rings={rings} data-size={visible.length ? "data" : "empty"}>
    <div className="hv-stage-box" ref={stageRef}>
      <div className="hv-stage" style={{ width: stageW, height: stageH }}>
        <HiveCell x={ox - cw / 2} y={oy - ch / 2} w={cw} h={ch} fill={1}
          tone={toneOf(buckets[0]?.funding ?? "unknown", total.state)} state={total.state}
          label={copy("nectarlet.hive.total")} value={fmt.tokens(total.tokens)}
          sub={total.reference == null ? undefined : fmt.money(total.reference)}
          title={`${day} · ${fmt.tokens(total.tokens)} · ${fmt.money(total.reference)}`} centre
          onClick={() => onOpen(null)} />
        {placed.map(({ bucket, pixel }) => <HiveCell key={bucket.source}
          x={Math.round(ox + pixel.x - w / 2)} y={Math.round(oy + pixel.y - h / 2)}
          w={w} h={h} fill={Math.max(0.16, fillFraction(bucket.tokens, maxTokens))}
          tone={toneOf(bucket.funding, bucket.state)} state={bucket.state}
          label={sourceName(bucket.source)}
          value={fmt.tokens(bucket.tokens)}
          sub={bucket.reference == null ? copy("nectarlet.hive.unpriced") : fmt.money(bucket.reference)}
          title={`${sourceName(bucket.source)} · ${fmt.tokens(bucket.tokens)}`}
          share={bucket.tokens / totalTokens}
          logo={SourceLogo ? <SourceLogo source={bucket.source} /> : undefined}
          onClick={() => onOpen(bucket.source)} />)}
        {!visible.length && <p className="hv-empty" style={{ left: ox, top: oy }}>
          {copy("nectarlet.hive.empty")}</p>}
      </div>
    </div>
    <p className="hv-hint">{copy("nectarlet.hive.hint", { count: String(visible.length), day })}</p>
  </div>;
}

export type LedgerMetric = "tokens" | "value";

export type HiveLedgerProps = {
  entries: Entry[]; from: string; to: string; fmt: Formatter; metric: LedgerMetric;
  onMetric: (value: LedgerMetric) => void; sourceName: (id: string) => string;
};

/**
 * The history ledger. One comb per day on a Monday-first week grid; intensity is
 * log-scaled tokens (or reference value), and the four states the data can
 * actually distinguish are drawn differently rather than averaged into one
 * colour.
 */
export function HiveLedger({ entries, from, to, fmt, metric, onMetric, sourceName }: HiveLedgerProps) {
  const [picked, setPicked] = useState<string | null>(null);
  const byDay = useMemo(() => {
    const map = new Map<string, Entry[]>();
    for (const entry of entries) {
      if (!map.has(entry.day)) map.set(entry.day, []);
      map.get(entry.day)!.push(entry);
    }
    return map;
  }, [entries]);
  const days = useMemo(() => weekGrid(from, to), [from, to]);
  const scale = useMemo(() => {
    let max = 0;
    for (const [, items] of byDay) {
      const totals = measure(items);
      const value = metric === "tokens" ? totals.tokens : (totals.reference ?? 0);
      if (value > max) max = value;
    }
    return max;
  }, [byDay, metric]);

  const detail = useMemo(() => {
    if (!picked) return null;
    const items = byDay.get(picked) ?? [];
    const totals = measure(items);
    const top = bucketBySource(items).slice(0, 4);
    return { totals, top, state: cellState({ tokens: totals.tokens, reference: totals.reference, partial: totals.partial }) };
  }, [picked, byDay]);

  // Narrow phones get smaller cells so the whole month still fits one column
  // width without horizontal scrolling.
  const [narrow, setNarrow] = useState(() => window.matchMedia("(max-width: 560px)").matches);
  useEffect(() => {
    const query = window.matchMedia("(max-width: 560px)");
    const sync = () => setNarrow(query.matches);
    query.addEventListener("change", sync);
    return () => query.removeEventListener("change", sync);
  }, []);
  const size = narrow ? 20 : 30;
  const w = Math.round(size * Math.sqrt(3));
  const h = size * 2;
  const stats = useMemo(() => {
    let days = 0, active = 0, peak = 0, peakDay: string | null = null, sum = 0;
    for (const [, items] of byDay) {
      const totals = measure(items);
      const value = metric === "tokens" ? totals.tokens : (totals.reference ?? 0);
      if (!totals.tokens && totals.reference == null) continue;
      days += 1; sum += value;
      if (totals.tokens) active += 1;
      if (value > peak) { peak = value; peakDay = items[0].day; }
    }
    return { days, active, peak, peakDay, sum };
  }, [byDay, metric]);
  const show = (n: number) => metric === "tokens" ? fmt.tokens(n) : fmt.money(n);

  return <section className="hv-ledger" aria-label={copy("nectarlet.hive.ledger")}>
    <div className="hv-ledger-head">
      <div>
        <h2>{copy("nectarlet.hive.ledger")}<span>{from} — {to.slice(5)}</span></h2>
        <p className="hv-legend">
          <i data-tone="free" />{copy("nectarlet.hive.legend.ok")}
          <i data-state="unpriced" />{copy("nectarlet.hive.legend.unpriced")}
          <i data-state="partial" />{copy("nectarlet.hive.legend.partial")}
          <i data-state="unobserved" />{copy("nectarlet.hive.legend.none")}
        </p>
      </div>
      <div className="hv-metric" role="group" aria-label={copy("nectarlet.hive.metric")}>
        {(["tokens", "value"] as const).map((id) => <button type="button" key={id}
          aria-pressed={metric === id} onClick={() => onMetric(id)}>
          {copy(id === "tokens" ? "nectarlet.hive.metricTokens" : "nectarlet.hive.metricValue")}</button>)}
      </div>
    </div>
    <div className="hv-ledger-body">
    <div className="hv-weeks" style={{ gridAutoColumns: w }}>
      {days.map((week, i) => <div className="hv-week" key={i} style={{ width: w, marginTop: i % 2 ? size : 0 }}>
        {week.map((day, j) => {
          if (!day) return <span key={j} style={{ width: w, height: h, marginTop: j ? -h / 4 + 2 : 0 }} />;
          const items = byDay.get(day) ?? [];
          const totals = measure(items);
          const state = cellState({ tokens: totals.tokens, reference: totals.reference, partial: totals.partial });
          const value = metric === "tokens" ? totals.tokens : (totals.reference ?? 0);
          const level = state === "unobserved" || state === "zero" ? 0 : intensityLevel(value, scale);
          return <button type="button" key={day} className="hv-day" data-state={state} data-level={level}
            data-picked={picked === day ? "1" : undefined} style={{ width: w, height: h, marginTop: j ? -h / 4 + 2 : 0 }}
            onClick={() => setPicked(picked === day ? null : day)}
            aria-label={`${day} · ${state} · ${fmt.tokens(totals.tokens)} · ${fmt.money(totals.reference)}`}
            title={`${day} · ${fmt.tokens(totals.tokens)} · ${fmt.money(totals.reference)}`} />;
        })}
      </div>)}
    </div>
      <dl className="hv-sum">
        <div><dt>{copy("nectarlet.hive.days")}</dt><dd>{stats.days}<em>/ {days.reduce((n, wk) => n + wk.filter(Boolean).length, 0)}</em></dd></div>
        <div><dt>{copy("nectarlet.hive.active")}</dt><dd>{stats.active}</dd></div>
        <div><dt>{copy("nectarlet.hive.peak")}</dt><dd>{stats.peak ? show(stats.peak) : "—"}
          {stats.peakDay && <em>{stats.peakDay.slice(5)}</em>}</dd></div>
        <div><dt>{copy("nectarlet.hive.sum")}</dt><dd>{stats.sum ? show(stats.sum) : "—"}</dd></div>
      </dl>
    </div>
    {detail && <div className="hv-detail" role="status">
      <strong>{picked}</strong>
      <span>{fmt.tokens(detail.totals.tokens)} {copy("nectarlet.tokens")}</span>
      <span>{fmt.money(detail.totals.reference)}</span>
      <span data-state={detail.state}>{copy(`nectarlet.hive.state.${detail.state}`)}</span>
      {detail.top.map((b) => <span key={b.source} className="hv-detail-source" data-tone={toneOf(b.funding, b.state)}>
        <i />{sourceName(b.source)} {fmt.tokens(b.tokens)}</span>)}
      {!detail.top.length && <span data-state="unobserved">{copy("nectarlet.hive.legend.none")}</span>}
    </div>}
  </section>;
}

export { HEX_CLIP };
