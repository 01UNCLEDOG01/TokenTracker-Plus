// Hive geometry and encoding rules.
//
// The comb is a data language, not decoration: every cell position, fill height
// and tone is derived from the same snapshot the tables use. Keeping the maths
// here (and tested) lets the chart, the ledger and any future surface agree,
// and stops a visual tweak from quietly changing what a cell means.

export const SQRT3 = Math.sqrt(3);

/** Pointy-top hexagon vertices around (cx, cy) with centre-to-vertex radius r. */
export function hexPoints(cx: number, cy: number, r: number, gap = 0): string {
  const radius = Math.max(0, r - gap);
  const points: string[] = [];
  for (let i = 0; i < 6; i++) {
    const angle = (Math.PI / 180) * (30 + 60 * i);
    points.push(`${(cx + radius * Math.cos(angle)).toFixed(3)},${(cy + radius * Math.sin(angle)).toFixed(3)}`);
  }
  return points.join(" ");
}

/** Centre of an axial coordinate in a pointy-top grid of centre-to-vertex r. */
export function axialToPixel(q: number, r: number, radius: number) {
  return { x: SQRT3 * radius * (q + r / 2), y: 1.5 * radius * r };
}

/**
 * Axial coordinates of every cell up to `rings` rings around the origin.
 * Ring n holds 6n cells; the total is 1 + 3n(n + 1), which is the count the
 * cluster renders and the count the tests assert.
 */
export function ringCoordinates(rings: number): { q: number; r: number; ring: number }[] {
  const out = [{ q: 0, r: 0, ring: 0 }];
  const directions: [number, number][] = [[1, 0], [1, -1], [0, -1], [-1, 0], [-1, 1], [0, 1]];
  for (let n = 1; n <= rings; n++) {
    let q = -n;
    let r = n;
    for (const [dq, dr] of directions) {
      for (let i = 0; i < n; i++) {
        out.push({ q, r, ring: n });
        q += dq;
        r += dr;
      }
    }
  }
  return out;
}

/**
 * Honey fill for a cell, 0..1. `value` is the cell's own measure and `scale` is
 * the largest measure in the same cluster, so a full cell always means "the
 * biggest one here" instead of an absolute total that would make every small
 * day look empty.
 */
export function fillFraction(value: number, scale: number): number {
  const v = Number.isFinite(value) && value > 0 ? value : 0;
  const s = Number.isFinite(scale) && scale > 0 ? scale : 0;
  if (s === 0) return 0;
  return Math.min(1, v / s);
}

/** Four-step intensity used by the ledger, log-scaled so a 10× day still reads. */
export function intensityLevel(value: number, scale: number): 0 | 1 | 2 | 3 | 4 {
  const v = Number.isFinite(value) && value > 0 ? value : 0;
  const s = Number.isFinite(scale) && scale > 0 ? scale : 0;
  if (v === 0 || s === 0) return 0;
  const share = Math.log10(1 + 9 * Math.min(1, v / s)); // 0..1
  if (share < 0.25) return 1;
  if (share < 0.5) return 2;
  if (share < 0.75) return 3;
  return 4;
}

export type CellState = "ok" | "partial" | "unpriced" | "zero" | "unobserved";

/**
 * How a day, source or model cell should be read.
 * - `ok`        priced usage
 * - `partial`   priced, but some rows are estimates
 * - `unpriced`  tokens with no official or comparable price: value unknown
 * - `zero`      a row exists and its token count is zero
 * - `unobserved` nothing recorded for that slot: we cannot claim "no usage"
 * A cell is never promoted from unpriced to a money value by the UI.
 */
export function cellState(entry: { tokens: number; reference: number | null; partial?: boolean } | null): CellState {
  if (!entry) return "unobserved";
  if (!(entry.tokens > 0)) return "zero";
  if (entry.reference == null) return "unpriced";
  if (entry.partial) return "partial";
  return "ok";
}

/** Honey tone by funding class. Free value and paid spend never share a tone. */
export type Tone = "free" | "subscription" | "api" | "self" | "unknown" | "empty";

export function toneOf(funding: string, state: CellState = "ok"): Tone {
  if (state === "unobserved" || state === "zero") return "empty";
  switch (funding) {
    case "free": return "free";
    case "subscription": return "subscription";
    case "api": return "api";
    case "self": return "self";
    default: return "unknown";
  }
}

/** Month grid: weeks of seven days, Monday first, aligned to the first week. */
export function weekGrid(from: string, to: string): (string | null)[][] {
  const dayMs = 86_400_000;
  const start = Date.parse(from);
  const end = Date.parse(to);
  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end) return [];
  const startWeekday = (new Date(start).getUTCDay() + 6) % 7; // Monday = 0
  const cells: (string | null)[] = Array(startWeekday).fill(null);
  for (let t = start; t <= end; t += dayMs) cells.push(new Date(t).toISOString().slice(0, 10));
  while (cells.length % 7 !== 0) cells.push(null);
  const weeks: (string | null)[][] = [];
  for (let i = 0; i < cells.length; i += 7) weeks.push(cells.slice(i, i + 7));
  return weeks;
}
