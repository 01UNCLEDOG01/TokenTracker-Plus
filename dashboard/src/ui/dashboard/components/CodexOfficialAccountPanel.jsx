import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Badge, Button } from "../../components";
import { copy } from "../../../lib/copy";
import { useTokenFormat } from "../../../hooks/useTokenFormat.js";
import { TOKEN_FORMAT_MODES } from "../../../lib/token-format.js";
import {
  fetchOfficialAccountStatus,
  postOfficialAccountAction,
} from "../../../lib/official-account-api";

/**
 * TT-OAI-V3 W04: OpenAI official account ledger + local Codex ledger panel
 * rendered inside the CODEX provider card's expanded region.
 *
 * The standalone OfficialAccountActivityCard exits the default dashboard
 * layout; this panel exposes the same evidence in one place:
 *   official ledger / local ledger / third-party & other sources /
 *   fusion result / data-quality notes.
 */

const BREAKDOWN_DEFS = [
  { key: "local_codex_first_party_bound", label: () => copy("official_account.codex.breakdown.bound") },
  { key: "local_codex_other_account", label: () => copy("official_account.codex.breakdown.other_account") },
  { key: "local_codex_third_party", label: () => copy("official_account.codex.breakdown.third_party") },
  { key: "local_codex_proxy_unverified", label: () => copy("official_account.codex.breakdown.proxy") },
  { key: "local_other_tools", label: () => copy("official_account.codex.breakdown.other_tools") },
  { key: "local_codex_unknown", label: () => copy("official_account.codex.breakdown.unknown") },
  { key: "local_codex_first_party_unbound", label: () => copy("official_account.codex.breakdown.unbound") },
];

// Codex-specific local usage is the sum of every local Codex provenance
// component. `local_other_tools` is a separate local-tool bucket produced by
// fusion-input.js for queue rows whose source is not `codex`; adding it here
// would mislabel other tools as Codex tokens. Keep these key sets disjoint.
const CODEX_BREAKDOWN_KEYS = [
  "local_codex_first_party_bound",
  "local_codex_first_party_unbound",
  "local_codex_other_account",
  "local_codex_third_party",
  "local_codex_proxy_unverified",
  "local_codex_unknown",
];
const OTHER_TOOLS_KEY = "local_other_tools";
const THIRD_PARTY_KEYS = ["local_codex_third_party", "local_codex_proxy_unverified"];
const OTHER_SOURCE_DEFS = [
  { key: "local_codex_third_party", label: () => copy("official_account.codex.breakdown.third_party") },
  { key: "local_codex_proxy_unverified", label: () => copy("official_account.codex.breakdown.proxy") },
  { key: "local_codex_other_account", label: () => copy("official_account.codex.breakdown.other_account") },
  { key: OTHER_TOOLS_KEY, label: () => copy("official_account.codex.breakdown.other_tools") },
  { key: "local_codex_unknown", label: () => copy("official_account.codex.breakdown.unknown") },
];

function parseBreakdownAmount(value) {
  if (typeof value === "string" && /^\d+$/.test(value)) {
    try { return BigInt(value); } catch (_) { return null; }
  }
  if (typeof value === "bigint" && value >= 0n) return value;
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  return null;
}

function sumBreakdownKeys(breakdown, keys) {
  if (!breakdown || typeof breakdown !== "object") return null;
  let total = 0n;
  for (const key of keys) {
    const value = parseBreakdownAmount(breakdown[key]);
    if (value === null) return null;
    total += value;
  }
  return total.toString();
}

function mapFusionReasons(fusion, current) {
  const keys = [];
  const push = (key) => {
    if (!keys.includes(key)) keys.push(key);
  };
  const reasons = Array.isArray(fusion?.reasons) ? fusion.reasons : [];
  if (reasons.some((r) => typeof r === "string" && r.startsWith("local_rows_with_unverified_overlap"))) {
    push("official_account.fusion.reason.unverified_overlap");
  }
  if (reasons.some((r) => typeof r === "string" && (
    r.startsWith("local_first_party_bound_exceeds_official")
    || r === "local_rows_not_partitioned_by_workspace"
    || r === "local_rows_for_workspace_missing"
  ))) {
    push("official_account.fusion.reason.inconsistent");
  }
  if (reasons.some((r) => typeof r === "string" && (
    r === "official_identity_stability_not_verified"
    || r === "official_identity_merge_blocked"
    || r === "workspace_or_member_identity_not_proven"
  ))) {
    push("official_account.fusion.reason.identity_unverified");
  }
  if (reasons.includes("local_ledger_unavailable")) push("official_account.fusion.reason.local_ledger_unavailable");
  if (reasons.includes("period_outside_official_window")) push("official_account.fusion.reason.outside_official_window");
  if (reasons.includes("invalid_period")) push("official_account.fusion.reason.invalid_period");
  if (reasons.includes("official_revision_pending_confirmation")) push("official_account.fusion.reason.revision_pending");
  if (reasons.some((r) => typeof r === "string" && (r.includes("timezone") || r.includes("date_alignment")))
    || (fusion && current?.official_timezone_status !== "verified")) {
    push("official_account.fusion.reason.timezone");
  }
  if (reasons.includes("official_history_window_coverage_not_guaranteed")) push("official_account.fusion.reason.coverage");
  if (reasons.includes("official_missing_days_within_window")) push("official_account.fusion.reason.missing_days");
  if (reasons.includes("official_snapshot_stale")) push("official_account.fusion.reason.stale");
  if (reasons.some((r) => typeof r === "string" && (
    r === "fusion_preview_failed"
    || r === "official_ledger_unavailable"
    || r.endsWith("_metadata_missing")
    || r.endsWith("_missing")
    || r.includes("lifetime_mismatch")
    || r.includes("trust_state_not_verified")
  ))) {
    push("official_account.fusion.reason.official_data_invalid");
  }
  return keys;
}

function StatusBadge({ fusion, enabled, current }) {
  if (!enabled) {
    return <Badge variant="secondary" size="sm">{copy("official_account.codex.status.disabled")}</Badge>;
  }
  if (!current && !fusion) {
    return <Badge variant="secondary" size="sm">{copy("official_account.codex.status.no_data")}</Badge>;
  }
  const status = fusion?.status || "";
  const exact = status === "exact" && fusion?.official_included === true
    && fusion?.exact_total_tokens !== null && fusion?.exact_total_tokens !== undefined;
  const range = !exact && fusion?.official_included === true && fusion?.lower_bound_tokens != null && fusion?.upper_bound_tokens != null;
  let variant = "secondary";
  let label = copy("official_account.fusion.status.independent");
  if (exact) {
    variant = "success";
    label = copy("official_account.fusion.status.exact");
  } else if (range) {
    variant = "info";
    label = copy("official_account.fusion.status.bounded");
  } else if (typeof status === "string" && status.startsWith("hold_")) {
    variant = "warning";
    label = copy("official_account.fusion.status.hold");
  }
  return <Badge variant={variant} size="sm">{label}</Badge>;
}

export function CodexOfficialAccountPanel({ provider = null, className = "" }) {
  const { formatTokens, formatTokensTooltip } = useTokenFormat();
  const [payload, setPayload] = useState(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [acting, setActing] = useState(null);
  const [actionNotice, setActionNotice] = useState(null);
  const requestSeq = useRef(0);

  const loadStatus = useCallback(async () => {
    const seq = ++requestSeq.current;
    setLoading(true);
    try {
      const next = await fetchOfficialAccountStatus();
      if (seq !== requestSeq.current) return;
      setPayload(next);
      setFailed(false);
    } catch (_) {
      if (seq !== requestSeq.current) return;
      setFailed(true);
    } finally {
      if (seq === requestSeq.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadStatus();
  }, [loadStatus]);

  const runAction = useCallback(async (action, options = {}) => {
    setActing(action);
    setActionNotice(null);
    try {
      const result = await postOfficialAccountAction(action, options);
      if (result?.payload) setPayload(result.payload);
      setFailed(false);
    } catch (error) {
      setActionNotice({
        variant: "error",
        text: copy("official_account.error.unknown"),
      });
    } finally {
      setActing(null);
    }
  }, []);

  const service = payload?.service || {};
  const enabled = Boolean(service.enabled);
  const current = payload?.current || null;
  const fusion = payload?.fusion || null;
  const summary = current?.summary || {};
  const coverage = current?.coverage || {};
  const localBreakdown = fusion?.local_breakdown || null;
  const fusionReasons = useMemo(() => mapFusionReasons(fusion, current), [fusion, current]);
  const hasReasons = fusionReasons.length !== 0;
  const busy = Boolean(acting) || Boolean(service.sync_in_progress);

  const fmt = useCallback((value) => {
    if (value === null || value === undefined) return copy("official_account.metric.missing");
    return formatTokens(String(value), { mode: TOKEN_FORMAT_MODES.FULL });
  }, [formatTokens]);
  const fmtCompact = useCallback((value) => {
    if (value === null || value === undefined) return copy("official_account.metric.missing");
    return formatTokens(String(value), { mode: TOKEN_FORMAT_MODES.COMPACT });
  }, [formatTokens]);

  const fusionStatus = fusion?.status || "";
  const fusionIsExact = fusionStatus === "exact" && fusion?.official_included === true
    && fusion?.exact_total_tokens != null;
  const fusionIsRange = !fusionIsExact && fusion?.official_included === true
    && fusion?.lower_bound_tokens != null && fusion?.upper_bound_tokens != null;
  const breakdownTotals = useMemo(() => {
    const codexTotal = sumBreakdownKeys(localBreakdown, CODEX_BREAKDOWN_KEYS);
    const otherTools = localBreakdown && typeof localBreakdown === "object"
      ? parseBreakdownAmount(localBreakdown[OTHER_TOOLS_KEY])
      : null;
    return {
      codexTotal,
      otherToolsTotal: otherTools === null ? null : otherTools.toString(),
      thirdPartyTotal: sumBreakdownKeys(localBreakdown, THIRD_PARTY_KEYS),
    };
  }, [localBreakdown]);
  // Codex-only total: prefer the fused breakdown's Codex components and never
  // use `fusion.local_total_tokens` (that is all local rows, including
  // OTHER_TOOLS). `provider.usage` is the CODEX provider card's own local
  // usage, so it is the only fallback when source breakdown is unavailable.
  const localTotal = breakdownTotals.codexTotal != null
    ? breakdownTotals.codexTotal
    : (provider?.usage != null ? String(provider.usage) : null);
  const officialTotal = fusion?.official_total_tokens != null
    ? fusion.official_total_tokens
    : (summary.lifetime_tokens != null ? String(summary.lifetime_tokens) : null);
  const thirdPartyTotal = breakdownTotals.thirdPartyTotal;

  return (
    <div
      className={`mt-4 border-t border-oai-gray-100 pt-3 dark:border-oai-gray-800 ${className}`}
      data-testid="codex-official-account-panel"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-xs font-medium text-oai-gray-700 dark:text-oai-gray-200">
            {copy("official_account.codex.section_title")}
          </span>
          {loading && !payload ? (
            <Badge variant="secondary" size="sm">{copy("official_account.card.loading")}</Badge>
          ) : (
            <StatusBadge fusion={fusion} enabled={enabled} current={current} />
          )}
        </div>
        <div className="flex items-center gap-1.5">
          {enabled ? (
            <Button variant="secondary" size="sm" onClick={() => void runAction("sync")} disabled={busy}>
              {copy("official_account.action.refresh")}
            </Button>
          ) : null}
          {payload ? (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => setExpanded((v) => !v)}
              aria-expanded={expanded}
            >
              {expanded ? copy("official_account.codex.collapse") : copy("official_account.codex.expand")}
            </Button>
          ) : null}
        </div>
      </div>

      {actionNotice ? (
        <div
          role="status"
          className={`mt-2 rounded-lg px-3 py-2 text-xs ${
            actionNotice.variant === "error"
              ? "bg-red-50 text-red-600 dark:bg-red-900/20 dark:text-red-400"
              : "bg-oai-gray-50 text-oai-gray-600 dark:bg-oai-gray-800/60 dark:text-oai-gray-300"
          }`}
        >
          {actionNotice.text}
        </div>
      ) : null}

      {!payload && failed ? (
        <p className="mt-2 text-[11px] text-oai-gray-500 dark:text-oai-gray-400">
          {copy("official_account.codex.unavailable")}
        </p>
      ) : null}

      {payload && !enabled ? (
        <div className="mt-2 rounded-lg border border-dashed border-oai-gray-200 px-3 py-2 dark:border-oai-gray-700">
          <p className="text-[11px] leading-relaxed text-oai-gray-500 dark:text-oai-gray-400">
            {copy("official_account.codex.not_enabled_body")}
          </p>
          <div className="mt-2">
            <Button
              variant="primary"
              size="sm"
              onClick={() => void runAction("enable", { sync: true })}
              disabled={busy}
            >
              {copy("official_account.codex.enable")}
            </Button>
          </div>
        </div>
      ) : null}

      {payload && enabled && (current || fusion) ? (
        <>
          <div className="mt-2 grid grid-cols-2 gap-2 lg:grid-cols-4">
            <div className="min-w-0 rounded-lg bg-oai-gray-50 px-3 py-2 dark:bg-oai-gray-800/60">
              <div className="truncate text-[10px] text-oai-gray-500 dark:text-oai-gray-400">
                {copy("official_account.codex.official_total")}
              </div>
              <div className="mt-0.5 truncate text-sm font-semibold tabular-nums text-oai-black dark:text-white" title={officialTotal ? formatTokensTooltip(String(officialTotal)) : undefined}>
                {fmtCompact(officialTotal)}
              </div>
            </div>
            <div className="min-w-0 rounded-lg bg-oai-gray-50 px-3 py-2 dark:bg-oai-gray-800/60">
              <div className="truncate text-[10px] text-oai-gray-500 dark:text-oai-gray-400">
                {copy("official_account.codex.local_total")}
              </div>
              <div className="mt-0.5 truncate text-sm font-semibold tabular-nums text-oai-black dark:text-white" title={localTotal ? formatTokensTooltip(String(localTotal)) : undefined}>
                {localTotal != null ? fmtCompact(localTotal) : copy("official_account.codex.local_total_unknown")}
              </div>
            </div>
            <div className="min-w-0 rounded-lg bg-oai-gray-50 px-3 py-2 dark:bg-oai-gray-800/60">
              <div className="truncate text-[10px] text-oai-gray-500 dark:text-oai-gray-400">
                {copy("official_account.codex.fusion_result")}
              </div>
              <div className="mt-0.5 truncate text-sm font-semibold tabular-nums text-oai-black dark:text-white">
                {fusionIsExact
                  ? fmtCompact(fusion.exact_total_tokens)
                  : fusionIsRange
                    ? copy("official_account.codex.range_compact", {
                        lower: fmtCompact(fusion.lower_bound_tokens),
                        upper: fmtCompact(fusion.upper_bound_tokens),
                      })
                    : copy("official_account.codex.status.independent")}
              </div>
            </div>
            <div className="min-w-0 rounded-lg bg-oai-gray-50 px-3 py-2 dark:bg-oai-gray-800/60">
              <div className="truncate text-[10px] text-oai-gray-500 dark:text-oai-gray-400">
                {copy("official_account.codex.third_party")}
              </div>
              <div className="mt-0.5 truncate text-sm font-semibold tabular-nums text-oai-black dark:text-white">
                {thirdPartyTotal != null ? fmtCompact(thirdPartyTotal) : copy("official_account.metric.missing")}
              </div>
            </div>
          </div>

          {expanded ? (
            <div className="mt-3 space-y-3 text-[11px] leading-relaxed text-oai-gray-600 dark:text-oai-gray-300">
              {/* Official ledger */}
              <div>
                <div className="mb-1 font-medium text-oai-gray-700 dark:text-oai-gray-200">
                  {copy("official_account.codex.official_ledger")}
                </div>
                <div className="tabular-nums">
                  {copy("official_account.codex.official_summary", {
                    total: fmt(officialTotal),
                    start: coverage.windowStart || copy("official_account.metric.missing"),
                    end: coverage.windowEnd || copy("official_account.metric.missing"),
                    active: String(current?.active_observed_days ?? 0),
                    missing: String(coverage.missingDaysWithinWindow ?? 0),
                  })}
                </div>
                <div>
                  {copy("official_account.codex.official_meta", {
                    plan: current?.account?.plan_label || copy("official_account.identity.plan_unknown"),
                    client: current?.client?.kind
                      ? `${current.client.kind}${current.client.version ? ` ${current.client.version}` : ""}`
                      : copy("official_account.metric.missing"),
                  })}
                </div>
              </div>

              {/* Local ledger + breakdown */}
              <div>
                <div className="mb-1 font-medium text-oai-gray-700 dark:text-oai-gray-200">
                  {copy("official_account.codex.local_ledger")}
                </div>
                {localBreakdown ? (
                  <ul className="grid grid-cols-2 gap-x-3 gap-y-0.5 tabular-nums lg:grid-cols-3">
                    {BREAKDOWN_DEFS.map((def) => (
                      <li key={def.key} className="flex items-baseline justify-between gap-2">
                        <span className="text-oai-gray-500 dark:text-oai-gray-400">{def.label()}</span>
                        <span>{fmt(localBreakdown[def.key] ?? null)}</span>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <div className="tabular-nums">
                    {localTotal != null
                      ? copy("official_account.codex.local_total_value", { total: fmt(localTotal) })
                      : copy("official_account.codex.local_total_unknown")}
                  </div>
                )}
                {fusion?.local_source === "local_queue" && !localBreakdown ? (
                  <p className="mt-1 text-oai-gray-400 dark:text-oai-gray-500">
                    {copy("official_account.codex.no_provenance")}
                  </p>
                ) : null}
              </div>

              {/* Other sources: each category stays a separate figure. */}
              <div>
                <div className="mb-1 font-medium text-oai-gray-700 dark:text-oai-gray-200">
                  {copy("official_account.codex.third_party_sources")}
                </div>
                <ul className="grid grid-cols-2 gap-x-3 gap-y-0.5 tabular-nums lg:grid-cols-3">
                  {OTHER_SOURCE_DEFS.map((def) => (
                    <li key={def.key} className="flex items-baseline justify-between gap-2">
                      <span className="text-oai-gray-500 dark:text-oai-gray-400">{def.label()}</span>
                      <span>{fmt(localBreakdown?.[def.key] ?? null)}</span>
                    </li>
                  ))}
                </ul>
              </div>

              {/* Fusion result */}
              <div>
                <div className="mb-1 font-medium text-oai-gray-700 dark:text-oai-gray-200">
                  {copy("official_account.codex.fusion_result")}
                </div>
                {fusionIsExact ? (
                  <div className="tabular-nums">{copy("official_account.fusion.exact_value", { tokens: fmt(fusion.exact_total_tokens) })}</div>
                ) : null}
                {!fusionIsExact && fusionIsRange ? (
                  <>
                    <div className="tabular-nums">{copy("official_account.fusion.range_value", { lower: fmt(fusion.lower_bound_tokens), upper: fmt(fusion.upper_bound_tokens) })}</div>
                    <div>{copy("official_account.fusion.range_hint")}</div>
                    <div>{copy("official_account.fusion.official_included")}</div>
                    {fusion.unreconciled_tokens != null ? (
                      <div className="tabular-nums">{copy("official_account.codex.unreconciled_value", { tokens: fmt(fusion.unreconciled_tokens) })}</div>
                    ) : null}
                  </>
                ) : null}
                {!fusionIsExact && !fusionIsRange ? (
                  <div>{copy("official_account.fusion.independent_hint")}</div>
                ) : null}
              </div>

              {/* Data quality */}
              <div>
                <div className="mb-1 font-medium text-oai-gray-700 dark:text-oai-gray-200">
                  {copy("official_account.codex.data_quality")}
                </div>
                <div className="tabular-nums">
                  {copy("official_account.codex.last_sync", { time: current?.last_success_at || copy("official_account.metric.missing") })}
                </div>
                {hasReasons ? (
                  <ul className="mt-1 list-disc pl-4">
                    {fusionReasons.map((key) => (
                      <li key={key}>{copy(key)}</li>
                    ))}
                  </ul>
                ) : null}
              </div>
            </div>
          ) : null}
        </>
      ) : null}
    </div>
  );
}

export default CodexOfficialAccountPanel;