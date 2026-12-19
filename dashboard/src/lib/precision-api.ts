// TT-PRECISION-V1 P03/P06 — client for /functions/tokentracker-usage-precision.
//
// The precision split lives on its own endpoint because /usage-summary,
// /usage-daily and the model breakdown are pinned byte-for-byte by the frozen
// E3-D behavioral-parity baseline. Numbers here are the same scoped rows the
// summary uses; only the classification is new.
//
// P06-E: this module never throws. A missing route (older server), a 5xx, a
// timeout or a malformed body all come back as `status: "unavailable"` with a
// reason, because "we could not verify precision" is a state the UI has to show
// — silently hiding it would let the hero total look verified when it is not.

export interface PrecisionCoverage {
  precision: string;
  exact_tokens: number;
  reported_tokens: number;
  estimated_tokens: number;
  unknown_tokens: number;
  incomplete_tokens?: number;
  measured_tokens: number;
  contains_estimated: boolean;
  contains_unknown: boolean;
  contains_incomplete?: boolean;
  is_complete: boolean;
  is_partial: boolean;
  coverage_claim?: "complete" | "partial" | "unavailable";
  is_strict_lower_bound?: boolean;
  coverage?: {
    precision_complete: boolean;
    incomplete_tokens: number;
    incomplete_rows: number;
    time_range_complete: boolean | null;
    observed_from: string | null;
    observed_to: string | null;
    dimensions_verified: boolean;
  };
  scope?: string;
  cloud_verified?: boolean;
  cost_is_partial?: boolean;
  cost_precision?: string;
  pricing_status?: string;
  cost_source?: string | null;
  priced_tokens?: number;
  unpriced_tokens?: number;
  free_tokens?: number;
  unknown_price_rows?: number;
}

export interface PrecisionComponentCoverage extends PrecisionCoverage {
  tokens: number;
  tagged_rows: number;
}

export interface PrecisionReport {
  available: boolean;
  from: string;
  to: string;
  all_time?: boolean;
  scope?: string;
  cloud_verified?: boolean;
  reason?: string;
  totals: PrecisionCoverage;
  components?: Record<string, PrecisionComponentCoverage>;
  by_day?: Array<PrecisionCoverage & { day: string }>;
  by_source?: Array<PrecisionCoverage & { source: string; source_scope?: string }>;
  by_model?: Array<PrecisionCoverage & { source: string; model: string }>;
  error?: string;
}

export interface PrecisionQuery {
  from?: string;
  to?: string;
  allTime?: boolean;
  timeZone?: string;
  tzOffsetMinutes?: number | null;
  accountView?: boolean;
}

export type PrecisionUnavailableReason =
  | "endpoint_missing"
  | "endpoint_error"
  | "timeout"
  | "bad_payload";

export type PrecisionFetch =
  | { status: "ok"; report: PrecisionReport }
  | { status: "unavailable"; reason: PrecisionUnavailableReason };

const PRECISION_TIMEOUT_MS = 8000;

export async function getUsagePrecision(query: PrecisionQuery = {}): Promise<PrecisionFetch> {
  const url = new URL("/functions/tokentracker-usage-precision", window.location.origin);
  if (query.from) url.searchParams.set("from", query.from);
  if (query.to) url.searchParams.set("to", query.to);
  if (query.allTime) url.searchParams.set("all_time", "1");
  if (query.timeZone) url.searchParams.set("tz", query.timeZone);
  if (Number.isFinite(query.tzOffsetMinutes as number)) {
    url.searchParams.set("tz_offset_minutes", String(query.tzOffsetMinutes));
  }
  if (query.accountView) url.searchParams.set("account", "1");

  const controller = typeof AbortController === "function" ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), PRECISION_TIMEOUT_MS) : null;
  let response: Response;
  try {
    response = await fetch(url.toString(), {
      headers: { Accept: "application/json" },
      cache: "no-store",
      signal: controller ? controller.signal : undefined,
    });
  } catch (error) {
    const aborted = (error as { name?: string } | null)?.name === "AbortError";
    return { status: "unavailable", reason: aborted ? "timeout" : "endpoint_error" };
  } finally {
    if (timer) clearTimeout(timer);
  }

  if (response.status === 404) {
    // A server older than this dashboard simply has no precision route. That is
    // still not "verified precision" — the caller shows an unverified notice.
    return { status: "unavailable", reason: "endpoint_missing" };
  }
  const payload = (await response.json().catch(() => null)) as PrecisionReport | null;
  if (!response.ok) {
    return { status: "unavailable", reason: "endpoint_error" };
  }
  if (!payload || typeof payload !== "object" || !payload.totals) {
    return { status: "unavailable", reason: "bad_payload" };
  }
  return { status: "ok", report: payload };
}
