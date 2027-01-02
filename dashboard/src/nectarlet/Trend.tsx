import { useState } from "react";
import { copy } from "../lib/copy";
import { timeSeries, type Entry, type Formatter } from "./usage";

// The x axis is calendar time, including empty intervals. Scale tokens
// linearly, with no smoothing that could create unobserved peaks.
export function Trend({ items, from, to, fmt }: { items: Entry[]; from: string; to: string; fmt: Formatter }) {
  const id = "nectarlet-volume";
  const points = timeSeries(items, from, to);
  const [hover, setHover] = useState<number | null>(null);
  const max = Math.max(1, ...points.map((p) => p.tokens));
  const x = (i: number) => (i / (points.length - 1)) * 100;
  const y = (v: number) => 95 - v / max * 82;
  const coords = points.map((p, i) => x(i) * 5 + "," + y(p.tokens));
  const sel = hover == null ? null : points[hover];
  const focus = sel && hover != null ? hover : points.reduce((a, p, i) => {
    return p.tokens > points[a].tokens ? i : a;
  }, 0);
  const ticks = points.filter((_, i) => {
    return i === points.length - 1 || i === 0 || (points.length === 7 ? i % 2 === 0 : i === Math.floor(points.length / 2));
  });

  return <div className="nl-plot">
    <div className="nl-chart-label">
      <span>{from === to ? copy("nectarlet.hourly") : copy("nectarlet.daily")}</span>
      <span>{sel ? sel.label + " · " + (sel.present ? fmt.tokens(sel.tokens) : "—")
        : copy("nectarlet.peak", { value: fmt.tokens(Math.max(...points.map((p) => p.tokens))) })}</span>
    </div>
    <div className="nl-chart" onMouseLeave={() => setHover(null)} onBlur={(e) => {
      if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setHover(null);
    }}>
      <svg viewBox="0 0 500 100" preserveAspectRatio="none" aria-hidden="true">
        <defs>
          <linearGradient id={id} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" className="nl-fill" stopOpacity=".54" />
            <stop offset=".99" className="nl-fade" stopOpacity=".02" />
          </linearGradient>
        </defs>
        {[13,54,95].map((level) => <path key={level} d={"M0," + level + "H500"}
          className="nl-rule" strokeOpacity=".13" strokeDasharray="3 5" vectorEffect="non-scaling-stroke" />)}
        <polygon points={"0,100 " + coords.join(" ") + " 500,100"} fill={"url(#" + id + ")"} />
        <polyline points={coords.join(" ")} fill="none" className="nl-line" strokeWidth="2.5"
          strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
      </svg>
      <i className="nl-peak" style={{ left: x(focus) + "%", top: y(points[focus].tokens) + "%" }} />
      <input type="range" min={0} max={points.length - 1} step={1} value={focus}
        aria-label={copy("nectarlet.inspect")}
        aria-valuetext={points[focus].label + " · " + fmt.tokens(points[focus].tokens)}
        onFocus={() => setHover(focus)}
        onPointerMove={(event) => {
          const box = event.currentTarget.getBoundingClientRect();
          setHover(Math.min(points.length - 1, Math.max(0,
            Math.round((event.clientX - box.left) * (points.length - 1) / box.width))));
        }} onChange={(event) => setHover(Number(event.target.value))} />
    </div>
    <div className="nl-ticks" aria-hidden="true">
      {ticks.map((p) => <span key={p.label}>{p.label}</span>)}
    </div>
  </div>;
}
