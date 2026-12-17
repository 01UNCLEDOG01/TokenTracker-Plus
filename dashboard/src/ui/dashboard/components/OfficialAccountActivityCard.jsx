import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Card, Badge, Button } from "../../components";
import { copy } from "../../../lib/copy";
import { useTokenFormat } from "../../../hooks/useTokenFormat.js";
import { useLocale } from "../../../hooks/useLocale.js";
import { TOKEN_FORMAT_MODES } from "../../../lib/token-format.js";
import {
  fetchOfficialAccountStatus,
  postOfficialAccountAction,
} from "../../../lib/official-account-api";

const EXPAND_KEY = "tt.officialAccount.expanded";
const FULL_INTEGER_KEY = "tt.officialAccount.fullInteger";
const STATUS_POLL_MS = 45_000;

const ERROR_KEYS = {
  codex_not_found: "official_account.error.codex_not_found",
  method_not_found: "official_account.error.method_not_found",
  initialize_failed: "official_account.error.initialize_failed",
  auth_required: "official_account.error.auth_required",
  api_key_account: "official_account.error.api_key_account",
  auth_expired: "official_account.error.auth_expired",
  forbidden: "official_account.error.forbidden",
  rate_limited: "official_account.error.rate_limited",
  timeout: "official_account.error.timeout",
  process_exit: "official_account.error.process_exit",
  invalid_json: "official_account.error.invalid_json",
  schema_mismatch: "official_account.error.schema_mismatch",
  account_context_changed: "official_account.error.account_context_changed",
  disabled: "official_account.error.disabled",
  unknown: "official_account.error.unknown",
};

function errorLabel(category) {
  if (!category) return "";
  return copy(ERROR_KEYS[category] || "official_account.error.unknown");
}

function readStoredBool(key, fallback) {
  if (typeof window === "undefined") return fallback;
  try {
    const raw = window.localStorage.getItem(key);
    if (raw === "1") return true;
    if (raw === "0") return false;
    return fallback;
  } catch {
    return fallback;
  }
}

function writeStoredBool(key, value) {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(key, value ? "1" : "0");
  } catch {
    /* storage unavailable — keep in-memory state */
  }
}

function parseDayMs(dateStr) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateStr || ""));
  if (!m) return null;
  const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return Number.isFinite(ms) ? ms : null;
}

function isoDay(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

function buildTrendDays(buckets) {
  const observed = Array.isArray(buckets) ? buckets : [];
  if (observed.length === 0) return [];
  const valid = observed.filter((b) => parseDayMs(b.date) !== null);
  if (valid.length === 0) return [];
  const sorted = valid.slice().sort((a, b) => String(a.date).localeCompare(String(b.date)));
  const byDate = new Map(sorted.map((b) => [b.date, b]));
  const startMs = parseDayMs(sorted[0].date);
  const endMs = parseDayMs(sorted[sorted.length - 1].date);
  const days = [];
  let max = 0n;
  for (const b of sorted) {
    try {
      const v = BigInt(b.tokens);
      if (max < v) max = v;
    } catch (_) {
      /* malformed fixture token ignored for bar scaling */
    }
  }
  const MAX_DAYS = 3660;
  for (let ms = startMs, count = 0; ms <= endMs && count < MAX_DAYS; ms += 86_400_000, count += 1) {
    const date = isoDay(ms);
    const bucket = byDate.get(date) || null;
    let ratio = 0;
    if (bucket && !(max === 0n)) {
      try {
        ratio = Number((BigInt(bucket.tokens) * 1000n) / max) / 1000;
      } catch (_) {
        ratio = 0;
      }
    }
    days.push({ date, bucket, ratio });
  }
  return days;
}

function formatDurationSeconds(value) {
  if (value === null || value === undefined) return copy("official_account.metric.missing");
  let sec;
  try {
    sec = Number(BigInt(value));
  } catch (_) {
    return copy("official_account.metric.missing");
  }
  if (!Number.isFinite(sec) || sec < 0) return copy("official_account.metric.missing");
  const hours = Math.floor(sec / 3600);
  const minutes = Math.floor((sec % 3600) / 60);
  const seconds = sec % 60;
  if (hours !== 0) return copy("official_account.duration.hours_min", { hours, minutes });
  if (minutes !== 0) return copy("official_account.duration.min_sec", { minutes, seconds });
  return copy("official_account.duration.sec", { seconds });
}

function statusOf(payload) {
  const service = payload?.service || {};
  const current = payload?.current || null;
  if (!service.enabled) return { key: "official_account.sync.status.disabled", variant: "info" };
  if (service.sync_in_progress) return { key: "official_account.sync.status.in_progress", variant: "info" };
  if (
    service.last_error_category &&
    (!current || !current.last_success_at || !service.last_error_at || service.last_error_at.localeCompare(current.last_success_at) === 1)
  ) {
    return { key: "official_account.sync.status.error", variant: "error" };
  }
  if (current?.stale) return { key: "official_account.sync.status.stale", variant: "warning" };
  if (current?.revision?.pending_confirmation) {
    return { key: "official_account.sync.status.pending", variant: "warning" };
  }
  if (current?.data_state && current.data_state !== "complete") {
    return { key: "official_account.sync.status.partial", variant: "warning" };
  }
  if (current) return { key: "official_account.sync.status.current", variant: "success" };
  if (service.capability?.state === "unsupported_client") {
    return { key: "official_account.sync.status.unsupported", variant: "warning" };
  }
  if (service.capability?.state === "not_found") {
    return { key: "official_account.sync.status.not_found", variant: "warning" };
  }
  if (service.capability?.state === "initialize_failed") {
    return { key: "official_account.sync.status.initialize_failed", variant: "warning" };
  }
  return { key: "official_account.sync.status.idle", variant: "info" };
}

function MetricTile({ label, value, title, detail }) {
  return (
    <div className="min-w-0 rounded-lg bg-oai-gray-50 px-3 py-2 dark:bg-oai-gray-800/60">
      <div className="truncate text-[10px] text-oai-gray-500 dark:text-oai-gray-400">{label}</div>
      <div
        className="mt-0.5 truncate text-sm font-semibold tabular-nums text-oai-black dark:text-white"
        title={title || undefined}
      >
        {value}
      </div>
      {detail ? (
        <div className="mt-0.5 truncate text-[10px] tabular-nums text-oai-gray-400 dark:text-oai-gray-500">
          {detail}
        </div>
      ) : null}
    </div>
  );
}

export function OfficialAccountActivityCard({ className = "" }) {
  const { resolvedLocale } = useLocale();
  const { formatTokens, formatTokensTooltip } = useTokenFormat();
  const [payload, setPayload] = useState(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(null);
  const [acting, setActing] = useState(null);
  const [actionNotice, setActionNotice] = useState(null);
  const [expanded, setExpanded] = useState(() => readStoredBool(EXPAND_KEY, false));
  const [fullInteger, setFullInteger] = useState(() => readStoredBool(FULL_INTEGER_KEY, false));
  const [confirmUnbind, setConfirmUnbind] = useState(false);
  const requestSeq = useRef(0);
  const mountedRef = useRef(true);

  const applyPayload = useCallback((next) => {
    if (next && typeof next === "object") setPayload(next);
  }, []);

  const loadStatus = useCallback(
    async ({ silent = false } = {}) => {
      const seq = ++requestSeq.current;
      if (!silent) setLoading(true);
      try {
        const next = await fetchOfficialAccountStatus();
        if (!mountedRef.current || seq !== requestSeq.current) return;
        setPayload(next);
        setLoadError(null);
      } catch (error) {
        if (!mountedRef.current || seq !== requestSeq.current) return;
        if (!silent) setLoadError(error?.code || error?.message || "unknown");
      } finally {
        if (mountedRef.current && seq === requestSeq.current) setLoading(false);
      }
    },
    [],
  );

  useEffect(() => {
    mountedRef.current = true;
    void loadStatus();
    const poll = window.setInterval(() => {
      if (document.visibilityState === "visible") void loadStatus({ silent: true });
    }, STATUS_POLL_MS);
    const onVisible = () => {
      if (document.visibilityState === "visible") void loadStatus({ silent: true });
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      mountedRef.current = false;
      window.clearInterval(poll);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [loadStatus]);

  const runAction = useCallback(
    async (action, extra = {}) => {
      setActing(action);
      setActionNotice(null);
      try {
        const response = await postOfficialAccountAction(action, extra);
        if (!mountedRef.current) return;
        applyPayload(response.payload);
        const result = response.result || null;
        if (action === "sync" && result && !result.ok) {
          setActionNotice({
            variant: "error",
            text: errorLabel(result.error?.category),
          });
        } else if (result && (result.discarded || result.switch_detected)) {
          setActionNotice({ variant: "info", text: copy("official_account.sync.switch_note") });
        } else if (action === "unbind") {
          setConfirmUnbind(false);
          setActionNotice({ variant: "info", text: copy("official_account.identity.workspace_unbound") });
        } else if (action === "rebind") {
          setActionNotice({ variant: "success", text: copy("official_account.action.done") });
        } else {
          setActionNotice({ variant: "success", text: copy("official_account.action.done") });
        }
      } catch (error) {
        if (!mountedRef.current) return;
        setActionNotice({
          variant: "error",
          text: errorLabel(error?.code || "unknown"),
        });
      } finally {
        if (mountedRef.current) {
          setActing(null);
          setConfirmUnbind(false);
        }
      }
    },
    [applyPayload],
  );

  const toggleExpanded = () => {
    setExpanded((prev) => {
      const next = !prev;
      writeStoredBool(EXPAND_KEY, next);
      return next;
    });
  };

  const toggleFullInteger = () => {
    setFullInteger((prev) => {
      const next = !prev;
      writeStoredBool(FULL_INTEGER_KEY, next);
      return next;
    });
  };

  const service = payload?.service || null;
  const current = payload?.current || null;
  const enabled = Boolean(service?.enabled);
  const status = statusOf(payload);
  const trendDays = useMemo(
    () => buildTrendDays(current?.daily || []),
    [current?.daily],
  );

  const formatTokenValue = useCallback(
    (value, presence = "observed") => {
      if (presence !== "observed" || value === null || value === undefined) {
        return copy("official_account.metric.missing");
      }
      const raw = String(value);
      if (fullInteger) return formatTokens(raw, { mode: TOKEN_FORMAT_MODES.FULL });
      return formatTokens(raw, { mode: TOKEN_FORMAT_MODES.COMPACT });
    },
    [formatTokens, fullInteger],
  );

  const formatTokenFull = useCallback(
    (value) => {
      if (value === null || value === undefined) return copy("official_account.metric.missing");
      return formatTokens(String(value), { mode: TOKEN_FORMAT_MODES.FULL });
    },
    [formatTokens],
  );

  const formatDateTime = useCallback(
    (iso) => {
      if (!iso) return copy("official_account.metric.missing");
      const d = new Date(iso);
      if (Number.isNaN(d.getTime())) return copy("official_account.metric.missing");
      try {
        return new Intl.DateTimeFormat(resolvedLocale || undefined, {
          dateStyle: "medium",
          timeStyle: "short",
        }).format(d);
      } catch (_) {
        return d.toISOString();
      }
    },
    [resolvedLocale],
  );

  if (loading && !payload) {
    return (
      <Card className={className}>
        <div className="flex items-center gap-2">
          <h3 className="text-sm font-medium text-oai-black dark:text-white">
            {copy("official_account.card.title")}
          </h3>
        </div>
        <div
          role="status"
          className="mt-3 flex h-20 items-center justify-center rounded-lg bg-oai-gray-50 text-xs text-oai-gray-400 dark:bg-oai-gray-800/50"
        >
          {copy("official_account.card.loading")}
        </div>
      </Card>
    );
  }

  if (!payload) {
    return (
      <Card className={className}>
        <h3 className="text-sm font-medium text-oai-black dark:text-white">
          {copy("official_account.card.title")}
        </h3>
        <p className="mt-2 text-xs text-red-600 dark:text-red-400">
          {copy("official_account.card.unavailable")}
        </p>
      </Card>
    );
  }

  const summary = current?.summary || {};
  const presence = current?.summary_presence || {};
  const latestBucket = current?.daily && current.daily.length !== 0
    ? current.daily[current.daily.length - 1]
    : null;
  const lifetimePresent = presence.lifetimeTokens === "observed";
  const peakPresent = presence.peakDailyTokens === "observed";
  const longestTurnPresent = presence.longestRunningTurnSec === "observed";
  const currentStreakPresent = presence.currentStreakDays === "observed";
  const longestStreakPresent = presence.longestStreakDays === "observed";
  const planLabel = current?.account?.plan_label || copy("official_account.identity.plan_unknown");
  const busy = Boolean(acting) || Boolean(service?.sync_in_progress);
  const capabilityState = service?.capability?.state || "available";
  const missingDays = current?.coverage?.missingDaysWithinWindow;
  const staleHours = service?.stale_threshold_ms
    ? Math.max(1, Math.round(service.stale_threshold_ms / 3_600_000))
    : null;
  const intervalMinutes = service?.auto_sync?.interval_ms
    ? Math.max(1, Math.round(service.auto_sync.interval_ms / 60_000))
    : null;
  const fusion = payload?.fusion || null;
  const fusionStatus = fusion?.status || null;
  const fusionIsExact = fusionStatus === "exact" && fusion?.official_included === true && fusion?.exact_total_tokens !== null && fusion?.exact_total_tokens !== undefined;
  const fusionIsRange =
    !fusionIsExact &&
    fusion?.official_included === true &&
    fusion?.lower_bound_tokens !== null &&
    fusion?.lower_bound_tokens !== undefined &&
    fusion?.upper_bound_tokens !== null &&
    fusion?.upper_bound_tokens !== undefined;
  const fusionReasons = Array.isArray(fusion?.reasons) ? fusion.reasons : [];
  const fusionReasonKeys = [];
  const pushReasonKey = (key) => {
    if (!fusionReasonKeys.includes(key)) fusionReasonKeys.push(key);
  };
  if (fusionReasons.some((r) => typeof r === "string" && r.startsWith("local_rows_with_unverified_overlap"))) {
    pushReasonKey("official_account.fusion.reason.unverified_overlap");
  }
  if (fusionReasons.some((r) => typeof r === "string" && (
    r.startsWith("local_first_party_bound_exceeds_official")
    || r === "local_rows_not_partitioned_by_workspace"
    || r === "local_rows_for_workspace_missing"
  ))) {
    pushReasonKey("official_account.fusion.reason.inconsistent");
  }
  if (fusionReasons.some((r) => typeof r === "string" && (
    r === "official_identity_stability_not_verified"
    || r === "official_identity_merge_blocked"
    || r === "workspace_or_member_identity_not_proven"
  ))) {
    pushReasonKey("official_account.fusion.reason.identity_unverified");
  }
  if (fusionReasons.includes("local_ledger_unavailable")) {
    pushReasonKey("official_account.fusion.reason.local_ledger_unavailable");
  }
  if (fusionReasons.includes("period_outside_official_window")) {
    pushReasonKey("official_account.fusion.reason.outside_official_window");
  }
  if (fusionReasons.includes("invalid_period")) {
    pushReasonKey("official_account.fusion.reason.invalid_period");
  }
  if (fusionReasons.includes("official_revision_pending_confirmation")) {
    pushReasonKey("official_account.fusion.reason.revision_pending");
  }
  if (fusionReasons.some((r) => typeof r === "string" && (
    r.includes("timezone") || r.includes("date_alignment")
  )) || (fusion && current?.official_timezone_status !== "verified")) {
    pushReasonKey("official_account.fusion.reason.timezone");
  }
  if (fusionReasons.includes("official_history_window_coverage_not_guaranteed")) {
    pushReasonKey("official_account.fusion.reason.coverage");
  }
  if (fusionReasons.includes("official_missing_days_within_window")) {
    pushReasonKey("official_account.fusion.reason.missing_days");
  }
  if (fusionReasons.includes("official_snapshot_stale")) {
    pushReasonKey("official_account.fusion.reason.stale");
  }
  if (fusionReasons.some((r) => typeof r === "string" && (
    r === "fusion_preview_failed"
    || r === "official_ledger_unavailable"
    || r.endsWith("_metadata_missing")
    || r.endsWith("_missing")
    || r.includes("lifetime_mismatch")
    || r.includes("trust_state_not_verified")
  ))) {
    pushReasonKey("official_account.fusion.reason.official_data_invalid");
  }
  if (fusion && !fusionIsExact && fusionReasons.length === 0) {
    pushReasonKey("official_account.fusion.reason.unverified_overlap");
  }
  const fusionIsHold = typeof fusionStatus === "string" && fusionStatus.startsWith("hold_");
  const fusionHeadlineKind = fusionIsExact ? "exact" : fusionIsRange ? "range" : "hint";
  const fusionStatusLabelKey = fusionIsExact
    ? "official_account.fusion.status.exact"
    : fusionIsRange
      ? "official_account.fusion.status.bounded"
      : fusionIsHold
        ? "official_account.fusion.status.hold"
        : "official_account.fusion.status.independent";
  const fusionStatusVariant = fusionIsExact ? "success" : fusionIsRange ? "info" : fusionIsHold ? "warning" : "secondary";
  const fusionHeadlineText = fusionIsExact
    ? copy("official_account.fusion.exact_value", {
        tokens: formatTokenValue(fusion.exact_total_tokens, "observed"),
      })
    : fusionIsRange
      ? copy("official_account.fusion.range_value", {
          lower: formatTokenValue(fusion.lower_bound_tokens, "observed"),
          upper: formatTokenValue(fusion.upper_bound_tokens, "observed"),
        })
      : null;
  const fusionHasReasons = fusionReasonKeys.length !== 0 && !fusionIsExact;

  return (
    <Card className={className} data-testid="official-account-activity-card">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-sm font-medium text-oai-black dark:text-white">
              {copy("official_account.card.title")}
            </h3>
            <Badge variant="secondary" size="sm">
              {copy("official_account.card.badge.independent")}
            </Badge>
            <Badge variant={status.variant} size="sm">
              {copy(status.key)}
            </Badge>
          </div>
          <p className="mt-1 text-xs text-oai-gray-500 dark:text-oai-gray-400">
            {copy("official_account.card.subtitle")}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {enabled ? (
            <Button
              variant="secondary"
              size="sm"
              onClick={() => void runAction("sync")}
              disabled={busy}
            >
              {copy("official_account.action.refresh")}
            </Button>
          ) : (
            <Button
              variant="primary"
              size="sm"
              onClick={() => void runAction("enable", { sync: true })}
              disabled={busy}
            >
              {copy("official_account.action.enable")}
            </Button>
          )}
          <Button
            variant="ghost"
            size="sm"
            onClick={toggleExpanded}
            aria-expanded={expanded}
          >
            {expanded ? copy("official_account.action.collapse") : copy("official_account.action.expand")}
          </Button>
        </div>
      </div>

      {actionNotice ? (
        <div
          role="status"
          className={`mt-3 rounded-lg px-3 py-2 text-xs ${
            actionNotice.variant === "error"
              ? "bg-red-50 text-red-600 dark:bg-red-900/20 dark:text-red-400"
              : "bg-oai-gray-50 text-oai-gray-600 dark:bg-oai-gray-800/60 dark:text-oai-gray-300"
          }`}
        >
          {actionNotice.text}
        </div>
      ) : null}

      {!enabled && (
        <div className="mt-3 rounded-lg border border-dashed border-oai-gray-200 px-3 py-3 dark:border-oai-gray-700">
          <div className="text-xs font-medium text-oai-black dark:text-white">
            {copy("official_account.disabled.title")}
          </div>
          <p className="mt-1 text-xs leading-relaxed text-oai-gray-500 dark:text-oai-gray-400">
            {copy("official_account.disabled.body")}
          </p>
          {capabilityState === "unsupported_client" ? (
            <p className="mt-2 text-xs text-amber-600 dark:text-amber-400">
              {copy("official_account.sync.status.unsupported")}
            </p>
          ) : null}
          {capabilityState === "not_found" ? (
            <p className="mt-2 text-xs text-amber-600 dark:text-amber-400">
              {copy("official_account.sync.status.not_found")}
            </p>
          ) : null}
        </div>
      )}

      {enabled && !current && (
        <div className="mt-3 rounded-lg bg-oai-gray-50 px-3 py-3 dark:bg-oai-gray-800/50">
          <div className="text-xs font-medium text-oai-black dark:text-white">
            {copy("official_account.enabled.no_data.title")}
          </div>
          <p className="mt-1 text-xs text-oai-gray-500 dark:text-oai-gray-400">
            {copy("official_account.enabled.no_data.body")}
          </p>
          {service?.last_error_category ? (
            <p className="mt-2 text-xs text-red-600 dark:text-red-400">
              {copy("official_account.sync.last_error", { category: errorLabel(service.last_error_category) })}
            </p>
          ) : null}
          {capabilityState === "unsupported_client" ? (
            <p className="mt-2 text-xs text-amber-600 dark:text-amber-400">
              {copy("official_account.sync.status.unsupported")}
            </p>
          ) : null}
        </div>
      )}

      {enabled && current && (
        <>
          <div className="mt-3 flex flex-wrap items-center gap-2 text-xs">
            <Badge variant="info" size="sm">
              {copy("official_account.identity.account_type", {
                type: current.account?.account_type || copy("official_account.identity.account_type_unknown"),
              })}
            </Badge>
            <Badge variant="info" size="sm">
              {planLabel}
            </Badge>
            <span className="text-oai-gray-600 dark:text-oai-gray-300">
              {copy("official_account.identity.workspace_local", { id: current.workspace_short_id })}
            </span>
            <span className="text-[10px] text-oai-gray-400 dark:text-oai-gray-500">
              {copy("official_account.identity.workspace_state")}
            </span>
          </div>

          {service?.last_error_category &&
          (!service.last_error_at || service.last_error_at.localeCompare(current.last_success_at) === 1) ? (
            <div className="mt-2 rounded-lg bg-red-50 px-3 py-2 text-xs text-red-600 dark:bg-red-900/20 dark:text-red-400">
              {copy("official_account.sync.last_error", { category: errorLabel(service.last_error_category) })}
            </div>
          ) : null}
          {current.stale ? (
            <div className="mt-2 rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-700 dark:bg-amber-900/20 dark:text-amber-400">
              {copy("official_account.sync.status.stale")}
              {staleHours ? ` · ${copy("official_account.sync.stale_threshold", { hours: staleHours })}` : ""}
            </div>
          ) : null}

          <div className="mt-3 grid grid-cols-2 gap-2 lg:grid-cols-4">
            <MetricTile
              label={copy("official_account.metric.lifetime")}
              value={formatTokenValue(summary.lifetime_tokens, presence.lifetimeTokens)}
              title={lifetimePresent ? formatTokensTooltip(String(summary.lifetime_tokens)) : undefined}
            />
            <MetricTile
              label={copy("official_account.metric.latest_day")}
              value={
                latestBucket
                  ? copy("official_account.metric.latest_day_value", {
                      date: latestBucket.date,
                      tokens: formatTokenValue(latestBucket.tokens, "observed"),
                    })
                  : copy("official_account.metric.no_daily")
              }
              title={latestBucket ? formatTokenFull(latestBucket.tokens) : undefined}
            />
            <MetricTile
              label={copy("official_account.metric.peak_day")}
              value={formatTokenValue(summary.peak_daily_tokens, presence.peakDailyTokens)}
              title={peakPresent ? formatTokensTooltip(String(summary.peak_daily_tokens)) : undefined}
            />
            <MetricTile
              label={copy("official_account.metric.active_days")}
              value={
                typeof current.active_observed_days === "number" && current.active_observed_days !== 0
                  ? copy("official_account.metric.days_value", { days: current.active_observed_days })
                  : summary.currentStreakDays === "0"
                    ? copy("official_account.metric.days_value", { days: 0 })
                    : copy("official_account.metric.missing")
              }
            />
          </div>

          {fusion ? (
            <div
              data-testid="official-account-fusion-preview"
              className="mt-3 rounded-lg border border-oai-gray-100 bg-oai-gray-50/60 px-3 py-2.5 text-[11px] leading-relaxed text-oai-gray-500 dark:border-oai-gray-800 dark:bg-oai-gray-800/40 dark:text-oai-gray-400"
            >
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="font-medium text-oai-gray-700 dark:text-oai-gray-200">
                  {copy("official_account.fusion.title")}
                </span>
                <Badge variant={fusionStatusVariant} size="sm">
                  {copy(fusionStatusLabelKey)}
                </Badge>
              </div>
              {fusionIsExact || fusionIsRange ? (
                <div className="mt-1 font-medium tabular-nums text-oai-black dark:text-white">
                  {fusionHeadlineText}
                </div>
              ) : (
                <div className="mt-1">{copy(fusionIsHold ? "official_account.fusion.hold_hint" : "official_account.fusion.independent_hint")}</div>
              )}
              {fusionIsRange ? (
                <>
                  <div className="mt-1">{copy("official_account.fusion.range_hint")}</div>
                  <div className="mt-1">{copy("official_account.fusion.official_included")}</div>
                </>
              ) : null}
              {fusionHasReasons ? (
                <ul className="mt-1 list-disc pl-4">
                  {fusionReasonKeys.map((key) => (
                    <li key={key}>{copy(key)}</li>
                  ))}
                </ul>
              ) : null}
            </div>
          ) : null}

          <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-[11px] text-oai-gray-500 dark:text-oai-gray-400">
            <span className="tabular-nums">
              {copy("official_account.source.last_sync", { time: formatDateTime(current.last_success_at) })}
            </span>
            <button
              type="button"
              onClick={toggleFullInteger}
              className="rounded-md border border-oai-gray-200 px-2 py-0.5 text-[10px] text-oai-gray-600 transition-colors hover:border-oai-brand hover:text-oai-brand dark:border-oai-gray-700 dark:text-oai-gray-300"
            >
              {fullInteger ? copy("official_account.action.compact") : copy("official_account.action.full_integer")}
            </button>
          </div>

          {expanded && (
            <div className="mt-4 space-y-4 border-t border-oai-gray-100 pt-4 dark:border-oai-gray-800">
              {payload.workspaces.length !== 0 && payload.workspaces.length !== 1 ? (
                <div>
                  <div className="mb-1.5 text-[11px] font-medium text-oai-gray-600 dark:text-oai-gray-300">
                    {copy("official_account.workspace.selector_label")}
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {payload.workspaces.map((workspace) => {
                      const active = workspace.workspace_scope_key === current.workspace_scope_key;
                      return (
                        <button
                          key={workspace.workspace_scope_key}
                          type="button"
                          disabled={busy || active}
                          onClick={() =>
                            void runAction("select", { workspaceScopeKey: workspace.workspace_scope_key })
                          }
                          className={`rounded-md px-2 py-1 text-[10px] transition-colors ${
                            active
                              ? "bg-oai-gray-200 text-oai-black dark:bg-oai-gray-700 dark:text-white"
                              : "bg-oai-gray-50 text-oai-gray-600 hover:bg-oai-gray-100 dark:bg-oai-gray-800 dark:text-oai-gray-300"
                          }`}
                        >
                          {copy("official_account.workspace.list_item", {
                            id: workspace.workspace_short_id,
                            plan: workspace.plan_label || copy("official_account.identity.plan_unknown"),
                          })}
                        </button>
                      );
                    })}
                  </div>
                </div>
              ) : null}

              <div className="grid grid-cols-2 gap-2 lg:grid-cols-4">
                <MetricTile
                  label={copy("official_account.metric.longest_turn")}
                  value={formatDurationSeconds(longestTurnPresent ? summary.longest_running_turn_sec : null)}
                />
                <MetricTile
                  label={copy("official_account.metric.current_streak")}
                  value={
                    currentStreakPresent
                      ? copy("official_account.metric.days_value", { days: summary.current_streak_days })
                      : copy("official_account.metric.missing")
                  }
                />
                <MetricTile
                  label={copy("official_account.metric.longest_streak")}
                  value={
                    longestStreakPresent
                      ? copy("official_account.metric.days_value", { days: summary.longest_streak_days })
                      : copy("official_account.metric.missing")
                  }
                />
                <MetricTile
                  label={copy("official_account.metric.active_days")}
                  value={
                    typeof missingDays === "number"
                      ? copy("official_account.daily.missing_days", { count: missingDays })
                      : copy("official_account.metric.missing")
                  }
                />
              </div>

              <div>
                <div className="mb-1 text-xs font-medium text-oai-black dark:text-white">
                  {copy("official_account.trend.title")}
                </div>
                <p className="mb-2 text-[10px] text-oai-gray-400 dark:text-oai-gray-500">
                  {copy("official_account.trend.note")}
                </p>
                {trendDays.length === 0 ? (
                  <div className="rounded-lg bg-oai-gray-50 px-3 py-4 text-center text-xs text-oai-gray-400 dark:bg-oai-gray-800/50">
                    {copy("official_account.trend.empty")}
                  </div>
                ) : (
                  <div className="oai-scrollbar overflow-x-auto pb-1">
                    <div className="flex min-w-full items-end gap-1" style={{ height: 112 }}>
                      {trendDays.map(({ date, bucket, ratio }) => {
                        if (!bucket) {
                          return (
                            <div
                              key={date}
                              className="flex h-full min-w-[10px] flex-1 flex-col items-center justify-end gap-1"
                              title={copy("official_account.trend.missing_title", { date })}
                            >
                              <div className="h-full w-full rounded-t-sm border border-dashed border-oai-gray-200 bg-transparent dark:border-oai-gray-700" />
                              <span className="text-[8px] tabular-nums text-oai-gray-300 dark:text-oai-gray-600">
                                {date.slice(5)}
                              </span>
                            </div>
                          );
                        }
                        const explicitZero = bucket.is_explicit_zero;
                        const heightPct = explicitZero ? 3 : Math.max(4, Math.round(ratio * 100));
                        const title = explicitZero
                          ? copy("official_account.trend.zero_title", { date })
                          : copy("official_account.trend.value_title", {
                              date,
                              tokens: formatTokenFull(bucket.tokens),
                            });
                        return (
                          <div
                            key={date}
                            className="flex h-full min-w-[10px] flex-1 flex-col items-center justify-end gap-1"
                            title={title}
                          >
                            <div className="flex w-full flex-1 items-end">
                              <div
                                className={`w-full rounded-t-sm ${
                                  explicitZero
                                    ? "bg-oai-gray-300 dark:bg-oai-gray-600"
                                    : "bg-oai-brand/80"
                                }`}
                                style={{ height: `${heightPct}%` }}
                              />
                            </div>
                            <span className="text-[8px] tabular-nums text-oai-gray-400">
                              {date.slice(5)}
                            </span>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>

              <div>
                <div className="mb-1 text-xs font-medium text-oai-black dark:text-white">
                  {copy("official_account.daily.title")}
                </div>
                {current.daily.length === 0 ? (
                  <p className="text-xs text-oai-gray-400">{copy("official_account.daily.empty")}</p>
                ) : (
                  <div className="oai-scrollbar max-h-48 overflow-y-auto rounded-lg border border-oai-gray-100 dark:border-oai-gray-800">
                    <table className="w-full text-xs">
                      <thead className="sticky top-0 bg-oai-gray-50 text-[10px] text-oai-gray-500 dark:bg-oai-gray-800 dark:text-oai-gray-400">
                        <tr>
                          <th className="px-3 py-1.5 text-left font-medium">
                            {copy("official_account.daily.date")}
                          </th>
                          <th className="px-3 py-1.5 text-right font-medium">
                            {copy("official_account.daily.tokens")}
                          </th>
                        </tr>
                      </thead>
                      <tbody>
                        {current.daily.slice().reverse().map((bucket) => (
                          <tr
                            key={bucket.date}
                            className="border-t border-oai-gray-100 dark:border-oai-gray-800"
                          >
                            <td className="px-3 py-1.5 tabular-nums text-oai-gray-600 dark:text-oai-gray-300">
                              {bucket.date}
                            </td>
                            <td className="px-3 py-1.5 text-right tabular-nums text-oai-black dark:text-white">
                              <span title={formatTokenFull(bucket.tokens)}>
                                {formatTokenValue(bucket.tokens, "observed")}
                              </span>
                              {bucket.is_explicit_zero ? (
                                <span className="ml-1.5 text-[9px] text-oai-gray-400">
                                  {copy("official_account.daily.zero_badge")}
                                </span>
                              ) : null}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>

              <div className="rounded-lg bg-oai-gray-50 px-3 py-2.5 text-[11px] leading-relaxed text-oai-gray-500 dark:bg-oai-gray-800/50 dark:text-oai-gray-400">
                <div className="font-medium text-oai-gray-700 dark:text-oai-gray-200">
                  {copy("official_account.source.title")}
                </div>
                <div className="mt-1">{copy("official_account.source.official")}</div>
                <div>
                  {copy("official_account.source.protocol", {
                    version: current.source?.protocol_version || service?.protocol_version || "",
                  })}
                </div>
                <div>
                  {copy("official_account.source.client", {
                    kind: current.client?.kind || copy("official_account.metric.missing"),
                    version: current.client?.version || copy("official_account.metric.missing"),
                  })}
                </div>
                <div>
                  {copy("official_account.source.captured", { time: formatDateTime(current.captured_at) })}
                </div>
                <div>
                  {copy("official_account.source.timezone", {
                    status:
                      current.official_timezone_status === "unknown"
                        ? copy("official_account.source.timezone_unknown")
                        : current.official_timezone_status,
                  })}
                </div>
                <div>{copy("official_account.source.identity")}</div>
                <div>{copy("official_account.source.isolation")}</div>
                {service?.sync_in_progress ? (
                  <div className="mt-1">{copy("official_account.sync.status.in_progress")}</div>
                ) : null}
                {service?.auto_sync?.next_at && enabled ? (
                  <div>
                    {copy("official_account.sync.next_auto", {
                      time: formatDateTime(service.auto_sync.next_at),
                    })}
                  </div>
                ) : null}
                {intervalMinutes ? (
                  <div>{copy("official_account.sync.auto_interval", { minutes: intervalMinutes })}</div>
                ) : null}
                {service?.last_attempt_at ? (
                  <div>
                    {copy("official_account.sync.last_attempt", {
                      time: formatDateTime(service.last_attempt_at),
                    })}
                  </div>
                ) : null}
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => void runAction("disable")}
                  disabled={busy}
                >
                  {copy("official_account.action.disable")}
                </Button>
                {confirmUnbind ? (
                  <>
                    <span className="text-[11px] text-amber-700 dark:text-amber-400">
                      {copy("official_account.confirm.unbind_note")}
                    </span>
                    <Button
                      variant="primary"
                      size="sm"
                      onClick={() =>
                        void runAction("unbind", { workspaceScopeKey: current.workspace_scope_key })
                      }
                      disabled={busy}
                    >
                      {copy("official_account.action.confirm_unbind")}
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => setConfirmUnbind(false)}
                      disabled={busy}
                    >
                      {copy("official_account.action.cancel")}
                    </Button>
                  </>
                ) : (
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => setConfirmUnbind(true)}
                    disabled={busy}
                  >
                    {copy("official_account.action.unbind")}
                  </Button>
                )}
              </div>
            </div>
          )}
        </>
      )}
    </Card>
  );
}
