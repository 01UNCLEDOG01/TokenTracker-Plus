import { getLocalApiAuthHeaders } from "./local-api-auth";

export type OfficialAccountDailyBucket = {
  date: string;
  tokens: string;
  is_explicit_zero: boolean;
  is_positive: boolean;
};

export type OfficialAccountSummary = {
  lifetime_tokens: string | null;
  peak_daily_tokens: string | null;
  longest_running_turn_sec: string | null;
  current_streak_days: string | null;
  longest_streak_days: string | null;
};

export type OfficialAccountCurrent = {
  workspace_scope_key: string;
  workspace_short_id: string;
  stale: boolean;
  stale_threshold_ms: number;
  captured_at: string;
  received_at: string;
  recorded_at: string | null;
  last_success_at: string;
  last_attempt_at: string | null;
  last_error_category: string | null;
  official_timezone_status: string;
  summary: OfficialAccountSummary;
  summary_presence: Record<string, "observed" | "null" | "missing">;
  daily_buckets_state: string;
  daily: OfficialAccountDailyBucket[];
  active_observed_days: number;
  coverage: Record<string, any>;
  consistency: Record<string, any> | null;
  data_state: string | null;
  trust_state: string | null;
  account: {
    account_type: string | null;
    plan_type: string | null;
    plan_label: string | null;
  };
  identity: {
    identity_stability: string;
    merge_eligible: boolean;
    merge_blocked_reason: string;
    workspace_identity_stable: boolean;
  };
  client: {
    kind: string | null;
    version: string | null;
    protocol_version: string;
  };
  source: {
    id: string | null;
    protocol_version: string;
  };
  revision: {
    count: number;
    pending_confirmation: boolean;
    ordering_certainty: string;
    cross_device_consistency: string;
    history_window_guaranteed: boolean;
  };
};

export type OfficialAccountFusionPreview = {
  algorithm_version: string;
  status: "exact" | "bounded" | "independent_only" | "hold_inconsistent" | "hold_boundary_unverified" | string;
  official_included: boolean;
  exact_total_tokens: string | null;
  lower_bound_tokens?: string | null;
  upper_bound_tokens?: string | null;
  official_total_tokens?: string | null;
  local_total_tokens?: string | null;
  unreconciled_tokens?: string | null;
  reasons?: string[];
  mode?: string;
  local_source?: string;
  breakdown?: Record<string, string>;
  local_breakdown?: Record<string, string>;
  coverage?: Record<string, any>;
};

export type OfficialAccountPayload = {
  schema_version: string;
  generated_at: string;
  service: {
    enabled: boolean;
    started: boolean;
    sync_in_progress: boolean;
    last_reason: string | null;
    last_attempt_at: string | null;
    last_error_category: string | null;
    last_error_at: string | null;
    last_sync_result: Record<string, any> | null;
    consecutive_failures: number;
    auto_sync: {
      interval_ms: number;
      next_at: string | null;
      backoff_ms: number;
      max_backoff_ms: number;
    };
    capability: {
      state: string;
      discovered: boolean;
      client_kind: string | null;
      client_version: string | null;
      discovery_source: string | null;
      checked_at: string | null;
      last_error_category: string | null;
    };
    binary_preference: string;
    stale_threshold_ms: number;
    protocol_version: string;
  };
  current: OfficialAccountCurrent | null;
  workspaces: Array<{
    workspace_scope_key: string;
    workspace_short_id: string;
    plan_label: string | null;
    stale: boolean;
    captured_at: string;
    last_success_at: string;
    pending_confirmation: boolean;
  }>;
  active_workspace_scope_key: string | null;
  fusion?: OfficialAccountFusionPreview | null;
  comparison_range?: {
    local_codex_tokens: string;
    official_tokens: string | null;
    official_observed_days: number;
  };
  isolation: Record<string, boolean>;
};

const SLUG = "tokentracker-official-account";

function isLocalhostHost(): boolean {
  return (
    typeof window !== "undefined" &&
    (window.location.hostname === "localhost" || window.location.hostname === "127.0.0.1")
  );
}

async function parseResponse(response: Response): Promise<any> {
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    const error: any = new Error(
      typeof data?.error === "string" ? data.error : `Request failed with HTTP ${response.status}`,
    );
    error.status = response.status;
    error.code = data?.category || data?.error || null;
    throw error;
  }
  return data;
}

export async function fetchOfficialAccountStatus(
  range?: { from?: string; to?: string } | null
): Promise<OfficialAccountPayload> {
  if (!isLocalhostHost()) {
    const error: any = new Error("Local API is unavailable on this host");
    error.status = 404;
    error.code = "LOCAL_API_UNAVAILABLE";
    throw error;
  }
  const query = new URLSearchParams();
  if (range?.from) query.set("from", range.from);
  if (range?.to) query.set("to", range.to);
  // Day buckets must use the same timezone as the aggregate the panel is
  // rendered beside, otherwise the supplement's per-day floor is computed on a
  // different calendar and the two figures disagree by a few percent.
  if (range?.from || range?.to) {
    try {
      const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
      if (zone) query.set("tz", zone);
      query.set("tz_offset_minutes", String(Math.trunc(-new Date().getTimezoneOffset())));
    } catch (_) {
      // Without Intl the server falls back to its own default grouping.
    }
  }
  const suffix = query.toString() ? `?${query.toString()}` : "";
  const response = await fetch(`/functions/${SLUG}${suffix}`, {
    method: "GET",
    headers: { Accept: "application/json" },
    cache: "no-store",
  });
  return parseResponse(response) as Promise<OfficialAccountPayload>;
}

export async function postOfficialAccountAction(
  action: string,
  options: Record<string, any> = {},
): Promise<{ ok: boolean; payload: OfficialAccountPayload; result?: Record<string, any> | null }> {
  if (!isLocalhostHost()) {
    const error: any = new Error("Local API is unavailable on this host");
    error.status = 404;
    error.code = "LOCAL_API_UNAVAILABLE";
    throw error;
  }
  const authHeaders = await getLocalApiAuthHeaders();
  const query = new URLSearchParams();
  const suffix = query.toString() ? `?${query.toString()}` : "";
  const response = await fetch(`/functions/${SLUG}${suffix}`, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      ...authHeaders,
    },
    cache: "no-store",
    body: JSON.stringify({ action, ...options }),
  });
  return parseResponse(response);
}
