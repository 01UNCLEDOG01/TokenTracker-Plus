import { formatUsdCurrency } from "../lib/format";

export type Period = "today" | "yesterday" | "week" | "month" | "thirty";export type Funding = "unknown" | "free" | "subscription" | "api" | "self";
export type Entry = {
  day: string;
  hour?: number | null;
  source: string;
  model: string | null;
  funding: Funding;
  /** Evidence kinds behind the attribution (e.g. owner confirmation, machine evidence). */
  fundingBasis?: string[];
  fundingOrigin?: "user_confirmed" | "evidence" | "none";
  basis: "official" | "model" | "comparable" | "unpriced";
  partial: boolean;
  tokens: number;
  billable: number;
  input?: number;
  output?: number;
  cached?: number;
  cacheWrite?: number;
  reasoning?: number;
  requests?: number;
  requestCountUnknown?: boolean;
  buckets?: number;
  referenceUsd: number | null;
  reportedUsd: number | null;
  reportedCny: number | null;
  credits: number | null;
};

export type Snapshot = {
  version: 1;
  scope: "personal";
  from: string;
  to: string;
  items: Entry[];
  revision: number | string;
  excludedSources: { source: string }[];
  // Optional whole-window summary attached by the backend; valid only for the
  // response's own [from, to] and stripped when narrowing to a sub-range.
  dimensions?: unknown;
};
export type Formatter = { money: (n: number | null) => string; tokens: (n: number) => string };
export type Sources = Map<string, Funding>;

const dayMs = 86400000;
const shift = (date: string, days: number) => new Date(Date.parse(date) + dayMs * days).toISOString().slice(0, 10);

export function rangeOf(today: string, period: Period) {
  const to = period === "yesterday" ? shift(today, -1) : today;
  const from = period === "month" ? today.slice(0, 8) + "01" :
    shift(to, period === "week" ? -6 : period === "thirty" ? -29 : 0);
  return { from, to };
}

export function observationWindow(today: string) {
  return { from: shift(today, -30), to: today };
}

export function selectPeriod(snapshot: Snapshot | null, from: string, to: string): Snapshot | null {
  if (!snapshot || from < snapshot.from || to > snapshot.to || from > to) return null;
  const { dimensions: _wholeWindow, ...rest } = snapshot;
  // Drop the whole-window dimensions: they describe the original [snapshot.from,
  // snapshot.to], not this narrowed range. Consumers recompute from items via
  // measure(), so a narrowed result can never carry a stale 30-token summary.
  return { ...rest, from, to, items: snapshot.items.filter((e) => e.day >= from && e.day <= to) };
}

export function matchesRequest(value: Snapshot | null, from: string, to: string) {
  return Boolean(value && value.version === 1 && value.scope === "personal" &&
    value.from === from && value.to === to && Array.isArray(value.items) && Array.isArray(value.excludedSources));
}

export function assign(rows: Entry[], overrides: Sources) {
  return rows.map((entry) => {
    const label = overrides.get(entry.source);
    return label && entry.funding === "unknown" && entry.basis !== "official"
      ? { ...entry, funding: label } : entry;
  });
}

function plus(a: number | null, b: number | null) {
  return b == null ? a : (a ?? 0) + b;
}

export function measure(items: Entry[]) {
  let tokens = 0, unpriced = 0, partial = false;
  let reference: number | null = null, reported: number | null = null, free: number | null = null;
  let freeTokens = 0, official = 0;
  for (const item of items) {
    tokens += item.tokens;
    reference = plus(reference, item.referenceUsd);
    reported = plus(reported, item.reportedUsd);
    // Keep "cost partial" (item.partial) distinct from "reference value
    // coverage incomplete" (unpriced tokens). An unpriced item must not flip
    // the cost-partial flag; it is reported separately via `unpriced`.
    if (item.referenceUsd == null) unpriced += item.tokens;
    if (item.partial) partial = true;
    if (item.funding === "free") {
      free = plus(free, item.referenceUsd);
      freeTokens += item.tokens;
    }
    if (item.basis === "official") official += item.tokens;
  }
  return { tokens, reference, reported, free, freeTokens, unpriced, partial, official };
}

export function timeSeries(entries: Entry[], from: string, to: string) {
  const hours = from === to;
  const slots = Array.from({ length: hours ? 24 : (Date.parse(to) - Date.parse(from)) / dayMs + 1 },
    (_, i) => ({
      label: hours ? String(i).padStart(2, "0") + ":00" : shift(from, i).slice(5).replace("-", "/"),
      tokens: 0, reference: null as number | null, present: false,
    }));
  for (const entry of entries) {
    // A UTC-day supplement has no hour. It remains in the headline and trace.
    if (hours && entry.hour == null) continue;
    const i = hours ? entry.hour! : (Date.parse(entry.day) - Date.parse(from)) / dayMs;
    if (!slots[i]) continue;
    slots[i].tokens += entry.tokens;
    slots[i].reference = plus(slots[i].reference, entry.referenceUsd);
    slots[i].present = true;
  }
  return slots;
}

type LimitWindow = {
  used_percent?: number; utilization?: number; reset_at?: string | number;
  resets_at?: string | number; limit_window_seconds?: number;
};
type LimitProvider = {
  configured?: boolean; error?: string; stale?: boolean; plan_label?: string;
  primary_window?: LimitWindow; secondary_window?: LimitWindow; five_hour?: LimitWindow; seven_day?: LimitWindow;
};
export type Quota = { remaining: number; reset: number | null; seconds?: number; stale: boolean };
export type Provider = { source: string; plan?: string; windows: Quota[]; error: boolean };

function windowInfo(w: LimitWindow | undefined, stale: boolean, seconds?: number): Quota[] {
  if (!w) return [];
  const used = w.used_percent ?? w.utilization;
  if (used == null || !Number.isFinite(used) || used < 0) return [];
  const raw = w.reset_at ?? w.resets_at;
  const at = raw == null ? NaN : typeof raw === "number" ? (raw < 1e12 ? raw * 1000 : raw) : Date.parse(raw);
  return [{ remaining: Math.round(Math.max(0, 100 - used) * 10) / 10,
    reset: Number.isFinite(at) ? at : null, seconds: w.limit_window_seconds ?? seconds, stale }];
}

// Reduce only visible windows from the existing limits hook. The hook owns
// opt-in, refresh cadence and provider hiding. Drop all identity fields.
export function providersFrom(limits: Record<string, unknown> | null): Provider[] {
  const output: Provider[] = [];
  for (const [id, raw] of Object.entries(limits ?? {})) {
    const p = raw as LimitProvider;
    if (!p || p.configured !== true) continue;
    const source = id === "opencodeGo" ? "opencode-go" : id;
    const stale = Boolean(p.stale || p.error);
    const windows = [
      ...windowInfo(p.primary_window ?? p.five_hour, stale, p.five_hour ? 18000 : undefined),
      ...windowInfo(p.secondary_window ?? p.seven_day, stale, p.seven_day ? 604800 : undefined),
    ];
    output.push({ source, windows, plan: p.plan_label || undefined, error: Boolean(p.error) });
  }
  return output;
}

export function groupSources(entries: Entry[], providers: Provider[]) {
  const groups = new Map<string, Entry[]>();
  for (const entry of entries) {
    if (!groups.has(entry.source)) groups.set(entry.source, []);
    groups.get(entry.source)!.push(entry);
  }
  const limits = new Map(providers.map((p) => [p.source, p]));
  for (const p of providers) if (!groups.has(p.source)) groups.set(p.source, []);
  return [...groups].map(([source, items]) => ({ source, items, quota: limits.get(source), ...measure(items) }))
    .sort((a, b) => b.tokens - a.tokens || (b.reference ?? 0) - (a.reference ?? 0) || a.source.localeCompare(b.source));
}

/**
 * The single money/token formatter shared by the home comb and the native
 * pages: same currency rounding, same sub-cent guard as the workbench.
 */
export function formatterOf(currency: string, rate: number, tokens: (n: number) => string): Formatter {
  return {
    money: (n) => {
      if (n == null) return "—";
      const value = formatUsdCurrency(n, { currency, rate, decimals: n * rate < .01 ? 4 : 2 });
      if (n * rate < .0001 && n > 0) {
        return "<" + formatUsdCurrency(.0001 / rate, { currency, rate, decimals: 4 });
      }
      return value;
    },
    tokens,
  };
}
