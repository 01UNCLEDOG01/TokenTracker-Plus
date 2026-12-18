// TT-PRECISION-V1 P03 — client for /functions/tokentracker-usage-precision.
//
// The precision split lives on its own endpoint because /usage-summary,
// /usage-daily and the model breakdown are pinned byte-for-byte by the frozen
// E3-D behavioral-parity baseline. Numbers here are the same scoped rows the
// summary uses; only the classification is new.

export interface PrecisionCoverage {
  precision: string;
  exact_tokens: number;
  reported_tokens: number;
  estimated_tokens: number;
  unknown_tokens: number;
  measured_tokens: number;
  contains_estimated: boolean;
  contains_unknown: boolean;
  is_complete: boolean;
  is_partial: boolean;
  scope?: string;
  cloud_verified?: boolean;
  cost_is_partial?: boolean;
  cost_precision?: string;
}

export interface PrecisionReport {
  available: boolean;
  from: string;
  to: string;
  scope?: string;
  cloud_verified?: boolean;
  reason?: string;
  totals: PrecisionCoverage;
  by_day?: Array<PrecisionCoverage & { day: string }>;
  by_source?: Array<PrecisionCoverage & { source: string; source_scope?: string }>;
  by_model?: Array<PrecisionCoverage & { source: string; model: string }>;
  error?: string;
}

export interface PrecisionQuery {
  from?: string;
  to?: string;
  timeZone?: string;
  tzOffsetMinutes?: number | null;
  accountView?: boolean;
}

export async function getUsagePrecision(query: PrecisionQuery = {}): Promise<PrecisionReport | null> {
  const url = new URL("/functions/tokentracker-usage-precision", window.location.origin);
  if (query.from) url.searchParams.set("from", query.from);
  if (query.to) url.searchParams.set("to", query.to);
  if (query.timeZone) url.searchParams.set("tz", query.timeZone);
  if (Number.isFinite(query.tzOffsetMinutes as number)) {
    url.searchParams.set("tz_offset_minutes", String(query.tzOffsetMinutes));
  }
  if (query.accountView) url.searchParams.set("account", "1");
  const response = await fetch(url.toString(), {
    headers: { Accept: "application/json" },
    cache: "no-store",
  });
  const payload = (await response.json().catch(() => null)) as PrecisionReport | null;
  if (!response.ok) {
    // A server older than this dashboard simply has no precision route. That is
    // "unknown precision", not an error the user must act on.
    if (response.status === 404) return null;
    const err = new Error(payload?.error || `Request failed with HTTP ${response.status}`) as Error & {
      status?: number;
    };
    err.status = response.status;
    throw err;
  }
  return payload;
}