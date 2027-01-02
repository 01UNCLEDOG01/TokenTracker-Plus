// Nectarlet first-slice view contract and test data adapter.
//
// The design baseline (Nectarlet-UI-20261230/guide/first-slice.json) defines a
// single set of inputs/context that drives all five first-batch views. Production
// code maps real local data into this contract; tests inject the synthetic slice
// via fromFirstSlice(). The synthetic slice is NEVER bundled into production.

export type Fund = "free" | "subscription" | "api" | "self" | "unknown";

export type Context = {
  localDate: string;
  asOf: string;
  zone: string;
  scope: string;
  displayCurrency: string;
  moneyUnit: string;
  tokenUnit: string;
  historyTokens: number;
  previouslyBilledOutsideDay: { date: string; amount: number; type: string }[];
};

export type SourceInfo = {
  id: string;
  name: string;
  model: string;
  fund: Fund;
  plan: string;
  // First quota window: label, remaining percent, reset hint.
  a: string; p: number | null; r: string;
  // Second quota window.
  b: string; q: number | null; t: string;
};

export type Session = {
  day: string;
  min: number;
  clock: string;
  id: string;
  source: string;
  fund: Fund;
  tokens: number;
  value: number | null;   // reference value, in 分; null = unknown
  paid: number | null;    // evidenced API payment, in 分; null = none
  cache: number;
  write: number;
  input: number;
  output: number;
  reasoning: number;      // subset of output, never added again
  model: string;
  speed: string;
  duration: number;
  req: number;
  wait: number;
  rate: number;
  project: string;
  device: string;
};

export type Slice = {
  context: Context;
  sources: SourceInfo[];
  sessions: Session[];
};

export type Totals = {
  value: number | null;
  tokens: number;
  paid: number | null;
  req: number;
  unknown: number;
  unpriced: number;
  cache: number;
  write: number;
  output: number;
  input: number;
  reasoning: number;
  count: number;
  split: Record<Fund, Totals>;
  totalPaid: number | null;
};

const FUNDS: Fund[] = ["free", "subscription", "api", "self", "unknown"];
const sum = (xs: Session[], key: keyof Session) =>
  xs.reduce((n, x) => n + (Number(x[key]) || 0), 0);
const plus = (a: number | null, b: number | null) =>
  a == null && b == null ? null : (a || 0) + (b || 0);

function leaf(sessions: Session[]): Omit<Totals, "split"> {
  const unpriced = sessions.filter((s) => s.value == null);
  return {
    value: sessions.some((s) => s.value != null)
      ? sessions.reduce((n, s) => n + (s.value || 0), 0) : null,
    tokens: sum(sessions, "tokens"),
    paid: sessions.some((s) => s.paid != null) ? sum(sessions, "paid") : null,
    req: sum(sessions, "req"),
    unknown: sum(unpriced, "tokens"),
    unpriced: sum(unpriced, "tokens"),
    cache: sum(sessions, "cache"),
    write: sum(sessions, "write"),
    output: sum(sessions, "output"),
    input: sum(sessions, "input"),
    reasoning: sum(sessions, "reasoning"),
    count: sessions.length,
    totalPaid: sessions.some((s) => s.paid != null) ? sum(sessions, "paid") : null,
  };
}

export function totalsOf(sessions: Session[]): Totals {
  const t = leaf(sessions);
  const split = {} as Record<Fund, Totals>;
  for (const f of FUNDS) split[f] = { ...leaf(sessions.filter((s) => s.fund === f)), split: {} as Record<Fund, Totals> };
  return { ...t, split };
}

export function bySource(slice: Slice): Record<string, Totals & { name: string }> {
  const out: Record<string, Totals & { name: string }> = {};
  for (const src of slice.sources) {
    const ss = slice.sessions.filter((s) => s.source === src.id);
    out[src.id] = { ...totalsOf(ss), name: src.id };
  }
  return out;
}

// Convert the design's synthetic slice (inputs only) into the view contract.
// `expected` is read by tests for assertions and is never passed here.
export function fromFirstSlice(raw: { inputs: { sources: any[]; sessions: any[] }; context: any }): Slice {
  return {
    context: raw.context,
    sources: raw.inputs.sources.map((s) => ({
      id: s.id, name: s.name, model: s.model, fund: s.fund, plan: s.plan,
      a: s.a ?? "", p: s.p ?? null, r: s.r ?? "", b: s.b ?? "", q: s.q ?? null, t: s.t ?? "",
    })),
    sessions: raw.inputs.sessions.map((s) => ({ ...s })),
  };
}

export function money(fen: number | null, unit = "CNY"): string {
  if (fen == null) return "—";
  return "¥" + (fen / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

export function smallTokens(n: number | null): string {
  if (n == null) return "—";
  if (n >= 1e9) return +(n / 1e9).toFixed(2) + "B";
  if (n >= 1e6) return +(n / 1e6).toFixed(2) + "M";
  if (n >= 1e3) return +(n / 1e3).toFixed(1) + "K";
  return String(n);
}
