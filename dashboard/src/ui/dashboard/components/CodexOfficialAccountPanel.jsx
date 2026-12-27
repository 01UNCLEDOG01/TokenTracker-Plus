import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Badge, Button } from "../../components";
import { copy } from "../../../lib/copy";
import { formatUsdCurrency } from "../../../lib/format";
import { useTokenFormat } from "../../../hooks/useTokenFormat.js";
import { useCurrency } from "../../../hooks/useCurrency.js";
import { TOKEN_FORMAT_MODES } from "../../../lib/token-format.js";
import {
  fetchOfficialAccountStatus,
  postOfficialAccountAction,
} from "../../../lib/official-account-api";

/**
 * TT-OAI-V3 W04: OpenAI official account ledger + local Codex ledger panel
 * rendered inside the CODEX provider card's expanded region.
 *
 * W10 视觉重整 keeps every figure and every guard from W04/W09 intact and only
 * changes how the same numbers are presented:
 *   1. primary metrics (official lifetime > local Codex > fusion state),
 *      third-party usage demoted to an auxiliary caption;
 *   2. a six-segment local Codex source bar (mutually exclusive keys);
 *   3. fusion visualisation: interval bar for bounded, explicit copy for
 *      independent_only, plain exact total for exact;
 *   4. a compact official daily-bucket coverage grid;
 *   5. data-quality summary chips, with the audit reasons kept in the
 *      expandable detail region.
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

// Trust gradient: verified first-party (deep brand green) → identified but not
// official (amber) → unverified/unknown (neutral gray). The legend carries the
// same colour, so a segment always means the same thing in every render.
const COMPOSITION_DEFS = [
  {
    key: "local_codex_first_party_bound",
    labelKey: "official_account.codex.breakdown.bound",
    dotClass: "bg-oai-brand-600",
    barClass: "bg-oai-brand-600",
  },
  {
    key: "local_codex_first_party_unbound",
    labelKey: "official_account.codex.breakdown.unbound",
    dotClass: "bg-oai-brand-300",
    barClass: "bg-oai-brand-300",
  },
  {
    key: "local_codex_other_account",
    labelKey: "official_account.codex.breakdown.other_account",
    dotClass: "bg-oai-amber-light",
    barClass: "bg-oai-amber-light",
  },
  {
    key: "local_codex_third_party",
    labelKey: "official_account.codex.breakdown.third_party",
    dotClass: "bg-oai-amber-dark",
    barClass: "bg-oai-amber-dark",
  },
  {
    key: "local_codex_proxy_unverified",
    labelKey: "official_account.codex.breakdown.proxy",
    dotClass: "bg-oai-gray-400",
    barClass: "bg-oai-gray-400",
  },
  {
    key: "local_codex_unknown",
    labelKey: "official_account.codex.breakdown.unknown",
    dotClass: "bg-oai-gray-300",
    barClass: "bg-oai-gray-300",
  },
];

const DAY_MS = 86400000;
const MAX_COVERAGE_DAYS = 200;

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

// Basis points (1/100 of a percent) so a segment width can never contradict the
// legend: both read the same BigInt division result.
// Non-negative BigInt amount check kept free of ">" literals: the UI-hardcode
// guardrail scans raw JSX-looking text and would flag an inline comparison.
function hasPositiveAmount(value) {
  if (value === null || value === undefined) return false;
  const amount = parseBreakdownAmount(value);
  return amount !== null && amount !== 0n;
}

function shareBasisPoints(value, total) {
  if (!total || total <= 0n) return 0;
  return Number((value * 10000n) / total);
}

// Supplement caveats carry one parameterised form (`official_merge_blocked:<id>`)
// so the audit line can name the blocking reason without one key per reason.
function caveatText(key) {
  const raw = String(key || "");
  const prefix = "official_merge_blocked:";
  if (raw.startsWith(prefix)) {
    return copy("official_account.codex.caveat.official_merge_blocked", {
      reason: raw.slice(prefix.length),
    });
  }
  return copy(`official_account.codex.caveat.${raw}`);
}

function formatShare(bp) {
  return `${(bp / 100).toFixed(1)}%`;
}

function isoDayToMs(day) {
  if (typeof day !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  const ms = Date.parse(`${day}T00:00:00Z`);
  return Number.isFinite(ms) ? ms : null;
}

// Builds the day-by-day coverage grid from the official window and the daily
// buckets the snapshot actually returned. A day is never invented: when the
// snapshot carries no daily bucket at all we return null and the panel says so
// instead of painting a full grid of "missing" days.
function buildCoverageDays(coverage, daily) {
  const startMs = isoDayToMs(coverage?.windowStart);
  const endMs = isoDayToMs(coverage?.windowEnd);
  if (startMs === null || endMs === null || endMs < startMs) return null;
  const buckets = Array.isArray(daily) ? daily : [];
  if (!buckets.length) return null;
  const dayCount = Math.round((endMs - startMs) / DAY_MS) + 1;
  if (dayCount <= 0 || dayCount > MAX_COVERAGE_DAYS) return null;
  const byDate = new Map();
  for (const bucket of buckets) {
    if (bucket && typeof bucket.date === "string") byDate.set(bucket.date, bucket);
  }
  const days = [];
  for (let ms = startMs; ms <= endMs; ms += DAY_MS) {
    const date = new Date(ms).toISOString().slice(0, 10);
    const bucket = byDate.get(date);
    if (!bucket) {
      days.push({ date, state: "missing", tokens: null });
      continue;
    }
    const amount = parseBreakdownAmount(bucket.tokens);
    const positive = bucket.is_positive === true || (amount !== null && amount !== 0n);
    days.push({ date, state: positive ? "active" : "zero", tokens: bucket.tokens ?? null });
  }
  return days;
}

function formatSyncTime(value) {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  const pad = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} `
    + `${pad(date.getHours())}:${pad(date.getMinutes())}`;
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

/**
 * The badge answers one question: how trustworthy is the number the card shows
 * as "official supplement"? It used to report the raw fusion state, which
 * contradicted the card itself — the supplement is already folded into the home
 * total while the badge said "fusion blocked". The fusion state and its
 * technical reasons are still available in the expanded details.
 */
function StatusBadge({ fusion, enabled, current, supplementTotal, supplementPrecision }) {
  if (!enabled) {
    return <Badge variant="secondary" size="sm">{copy("official_account.codex.status.disabled")}</Badge>;
  }
  if (!current && !fusion) {
    return <Badge variant="secondary" size="sm">{copy("official_account.codex.status.no_data")}</Badge>;
  }
  if (supplementTotal == null) {
    return <Badge variant="secondary" size="sm">{copy("official_account.codex.badge.unavailable")}</Badge>;
  }
  if (supplementPrecision === "verified") {
    return <Badge variant="success" size="sm">{copy("official_account.codex.badge.verified")}</Badge>;
  }
  if (supplementPrecision === "degraded") {
    return <Badge variant="warning" size="sm">{copy("official_account.codex.badge.degraded")}</Badge>;
  }
  return <Badge variant="info" size="sm">{copy("official_account.codex.badge.conservative")}</Badge>;
}

function QualityChip({ label, value, tone = "neutral" }) {
  const valueClass = tone === "warning"
    ? "text-oai-amber-dark dark:text-oai-amber-light"
    : "text-oai-gray-700 dark:text-oai-gray-200";
  return (
    <div
      className="flex min-w-0 items-baseline gap-1 rounded-md bg-oai-gray-50 px-2 py-1 dark:bg-oai-gray-800/60"
      data-testid="codex-quality-chip"
    >
      <span className="shrink-0 text-oai-gray-400 dark:text-oai-gray-500">{label}</span>
      <span className={`truncate font-medium tabular-nums ${valueClass}`}>{value}</span>
    </div>
  );
}

export function CodexOfficialAccountPanel({ provider = null, range = null, className = "" }) {
  const { formatTokens, formatTokensTooltip } = useTokenFormat();
  const { currency, rate } = useCurrency();
  const formatMoney = useCallback(
    (value) => formatUsdCurrency(value, { currency, rate }),
    [currency, rate],
  );
  const [payload, setPayload] = useState(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [acting, setActing] = useState(null);
  const [actionNotice, setActionNotice] = useState(null);
  const [refreshRevision, setRefreshRevision] = useState(0);
  const [settlementOpen, setSettlementOpen] = useState(false);
  const [settlementForm, setSettlementForm] = useState({
    model: "",
    from: "",
    cache: "",
    output: "",
    tier: "auto",
  });
  const requestSeq = useRef(0);

  const rangeFrom = range?.from || "";
  const rangeTo = range?.to || "";

  const loadStatus = useCallback(async () => {
    const seq = ++requestSeq.current;
    setLoading(true);
    try {
      const next = await fetchOfficialAccountStatus(
        rangeFrom || rangeTo ? { from: rangeFrom, to: rangeTo } : null
      );
      if (seq !== requestSeq.current) return;
      setPayload(next);
      setFailed(false);
    } catch (_) {
      if (seq !== requestSeq.current) return;
      setFailed(true);
    } finally {
      if (seq === requestSeq.current) setLoading(false);
    }
  }, [rangeFrom, rangeTo]);

  useEffect(() => {
    void loadStatus();
  }, [loadStatus, refreshRevision]);

  const runAction = useCallback(async (action, options = {}) => {
    setActing(action);
    setActionNotice(null);
    try {
      const result = await postOfficialAccountAction(action, options);
      // POST returns the unscoped service status. Re-read the active range,
      // including any range the user selected while the refresh was in flight.
      setRefreshRevision((revision) => revision + 1);
      if (result?.result?.ok === false) {
        setActionNotice({ variant: "error", text: copy("official_account.error.unknown") });
      }
    } catch (error) {
      setActionNotice({
        variant: "error",
        text: copy("official_account.error.unknown"),
      });
    } finally {
      setActing(null);
    }
  }, []);

  const settlement = payload?.settlement || null;
  const settlementRange = payload?.supplement_range?.settlement || null;
  const settlementUnpricedDays = (settlementRange?.unpriced_days
    || payload?.supplement_range?.unpriced_days
    || []).length;
  const settlementRules = Array.isArray(settlement?.rules) ? settlement.rules : [];
  const settlementScopeKey = settlement?.workspace_scope_key || "";

  const submitSettlement = useCallback(async (action, options = {}) => {
    setActing(action);
    setActionNotice(null);
    try {
      await postOfficialAccountAction(action, {
        workspaceScopeKey: settlementScopeKey,
        ...options,
      });
      await loadStatus();
    } catch (error) {
      setActionNotice({
        variant: "error",
        text: error?.message === "workspace_mismatch"
          ? copy("official_account.settlement.error.mismatch")
          : copy("official_account.settlement.error.invalid"),
      });
    } finally {
      setActing(null);
    }
  }, [settlementScopeKey, loadStatus]);

  const saveSettlement = useCallback(() => {
    const rule = { model: settlementForm.model.trim(), from: settlementForm.from };
    if (settlementForm.cache !== "") rule.cache_rate = Number(settlementForm.cache) / 100;
    if (settlementForm.output !== "") rule.output_share = Number(settlementForm.output) / 100;
    if (settlementForm.tier) rule.service_tier = settlementForm.tier;
    return submitSettlement("settlementSave", { rule });
  }, [settlementForm, submitSettlement]);

  const pct = (value) => (value == null ? copy("official_account.metric.missing") : (value * 100).toFixed(1));
  const perMillion = (value) => (value == null ? copy("official_account.metric.missing") : `${formatMoney(value)}`);
  // Where the service-tier multiplier came from: the rule the user set, this
  // workspace's own billed rows, a same-model sample, or plain standard.
  const settlementTierSourceKey = (source) => {
    if (source === "service_tier_rule") return "rule";
    if (source === "workspace_observed") return "workspace";
    if (source === "same_model_observed") return "sample";
    return "standard";
  };

  const service = payload?.service || {};
  const enabled = Boolean(service.enabled);
  const current = payload?.current || null;
  const fusion = payload?.fusion || null;
  const summary = current?.summary || {};
  const coverage = current?.coverage || {};
  const daily = current?.daily || [];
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
  // A safety-blocked fusion reports its own status so the panel can explain the
  // block instead of claiming "fusion conditions not met yet".
  const fusionIsHold = typeof fusionStatus === "string" && fusionStatus.startsWith("hold_");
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
  // The fusion breakdown describes the whole ledger. The selected range
  // instead uses the folded Codex rows returned by the local API.
  const rangeScoped = Boolean(rangeFrom || rangeTo);
  const comparisonRange = rangeScoped ? payload?.comparison_range : null;
  const lifetimeLocalTotal = breakdownTotals.codexTotal != null
    ? breakdownTotals.codexTotal
    : (provider?.localTokens != null
      ? String(provider.localTokens)
      : (provider?.usage != null ? String(provider.usage) : null));
  const localTotal = rangeScoped
    ? (comparisonRange?.local_codex_tokens ?? null)
    : lifetimeLocalTotal;
  const officialTotal = fusion?.official_total_tokens != null
    ? fusion.official_total_tokens
    : (summary.lifetime_tokens != null ? String(summary.lifetime_tokens) : null);
  const thirdPartyTotal = breakdownTotals.thirdPartyTotal;

  // --- official supplement (V4) -----------------------------------------
  // Usage the local ledger can never see (other devices, cloud tasks, Dot and
  // other official surfaces). The engine is fail-closed: `status` is only
  // "computed" when every guard passed, so a missing supplement renders as
  // "unavailable" instead of a silent zero.
  const supplement = payload?.supplement && typeof payload.supplement === "object"
    ? payload.supplement
    : null;
  const supplementComputed = supplement?.status === "computed" && supplement?.supplement_tokens != null;
  const supplementLifetime = supplementComputed ? String(supplement.supplement_tokens) : null;
  // The ledger's own supplement is a lifetime number. Printing it next to a
  // one-day total is what made "today" read as 6 B tokens, so any page that
  // states a window gets the window's supplement from the API and the lifetime
  // value survives only inside the ledger reconciliation block below.
  const supplementRange = rangeScoped && payload?.supplement_range
    && payload.supplement_range.tokens != null
    ? payload.supplement_range
    : null;
  const supplementTotal = rangeScoped
    ? (supplementRange ? String(supplementRange.tokens) : null)
    : supplementLifetime;
  const supplementCostUsd = supplementRange && supplementRange.cost_usd != null
    ? Number(supplementRange.cost_usd)
    : null;
  const supplementRangeDays = supplementRange ? Number(supplementRange.days) || 0 : 0;
  // Light preview for the settlement form. It reuses the price the range already
  // resolved for the *same* model, so a typed model we have no price for never
  // shows a made-up figure — it just asks the user to save and let the backend
  // recalculate.
  const settlementPreview = (() => {
    const price = settlementRange?.price;
    const typedModel = settlementForm.model.trim();
    if (!price || !typedModel || typedModel !== settlementRange?.model) return null;
    const cache = settlementForm.cache !== "" ? Number(settlementForm.cache) / 100 : settlementRange.cache_rate;
    const output = settlementForm.output !== "" ? Number(settlementForm.output) / 100 : settlementRange.output_share;
    if (!Number.isFinite(cache) || !Number.isFinite(output)) return null;
    if (cache < 0 || output < 0 || cache > 1 || output > 1 || cache + output > 1) return null;
    const inputShare = 1 - output;
    const tier = settlementForm.tier;
    const multiplier = tier === "standard"
      ? 1
      : tier === "priority" ? Math.max(2, Number(settlementRange.multiplier) || 1) : (Number(settlementRange.multiplier) || 1);
    const ratePerMillion = (
      inputShare * (1 - cache) * Number(price.input || 0)
      + inputShare * cache * Number(price.cache_read || 0)
      + output * Number(price.output || 0)
    ) * multiplier;
    const tokens = Number(supplementRange?.tokens) || 0;
    return {
      ratePerMillion,
      amount: tokens > 0 ? (ratePerMillion * tokens) / 1e6 : null,
    };
  })();
  const supplementPrecision = supplementComputed && supplement?.precision?.level
    ? String(supplement.precision.level)
    : "";
  const supplementCaveats = supplementComputed && Array.isArray(supplement?.precision?.caveats)
    ? supplement.precision.caveats
    : [];
  // `local_overlap_tokens` is the *candidate* overlap: the local Codex usage
  // that falls on days the official ledger also covers. It is an upper bound
  // for deduplication, not the amount actually subtracted — days where the
  // local ledger exceeds the official bucket keep their local usage and take a
  // zero supplement, so the real deduction is the per-day floor sum. The
  // formula therefore uses `official − supplement` and the candidate overlap is
  // shown only as separate evidence.
  const supplementCandidateOverlap = supplementComputed && supplement?.local_overlap_tokens != null
    ? String(supplement.local_overlap_tokens)
    : null;
  const supplementDeducted = useMemo(() => {
    if (!supplementComputed) return null;
    const official = supplement?.official_total_tokens;
    const supplementTokens = supplement?.supplement_tokens;
    if (official == null || supplementTokens == null) return null;
    try {
      const deducted = BigInt(official) - BigInt(supplementTokens);
      return deducted >= 0n ? deducted.toString() : null;
    } catch {
      return null;
    }
  }, [supplementComputed, supplement?.official_total_tokens, supplement?.supplement_tokens]);
  const supplementWindow = supplement?.official_window || {};
  const supplementWorkspaces = Array.isArray(supplement?.other_workspaces) ? supplement.other_workspaces : [];
  // Cumulative total = everything the local ledger measured + the official
  // supplement. Only ever computed from two verified numbers.
  // --- composition -------------------------------------------------------
  const composition = useMemo(() => {
    if (!localBreakdown || typeof localBreakdown !== "object") return null;
    let total = 0n;
    const rows = COMPOSITION_DEFS.map((def) => {
      const amount = parseBreakdownAmount(localBreakdown[def.key]);
      if (amount === null) return null;
      total += amount;
      return { ...def, amount };
    });
    if (rows.some((row) => row === null)) return null;
    return { total, rows };
  }, [localBreakdown]);

  // --- coverage ----------------------------------------------------------
  const coverageDays = useMemo(() => buildCoverageDays(coverage, daily), [coverage, daily]);
  const coverageCounts = useMemo(() => {
    if (!coverageDays) {
      // No grid: fall back to the snapshot's own counters for the summary chips.
      return {
        active: typeof current?.active_observed_days === "number" ? current.active_observed_days : null,
        missing: typeof coverage.missingDaysWithinWindow === "number" ? coverage.missingDaysWithinWindow : null,
        total: null,
        hasZero: false,
      };
    }
    let active = 0;
    let zero = 0;
    let missing = 0;
    for (const day of coverageDays) {
      if (day.state === "active") active += 1;
      else if (day.state === "zero") zero += 1;
      else missing += 1;
    }
    return { active, missing, total: coverageDays.length, hasZero: zero > 0 };
  }, [coverageDays, coverage.missingDaysWithinWindow, current?.active_observed_days]);

  // --- fusion interval geometry -----------------------------------------
  const fusionInterval = useMemo(() => {
    if (!fusionIsRange) return null;
    const lower = parseBreakdownAmount(fusion?.lower_bound_tokens);
    const upper = parseBreakdownAmount(fusion?.upper_bound_tokens);
    if (lower === null || upper === null || upper === 0n) return null;
    const safeLower = lower > upper ? upper : lower;
    const lowerBp = shareBasisPoints(safeLower, upper);
    const unreconciled = parseBreakdownAmount(fusion?.unreconciled_tokens);
    return {
      lowerBp,
      upperBp: 10000 - lowerBp,
      unreconciled: unreconciled !== null ? unreconciled.toString() : (upper - safeLower).toString(),
    };
  }, [fusionIsRange, fusion?.lower_bound_tokens, fusion?.upper_bound_tokens, fusion?.unreconciled_tokens]);

  // --- quality summary ---------------------------------------------------
  const quality = useMemo(() => {
    const identityState = current?.identity?.identity_stability;
    const timezoneStatus = current?.official_timezone_status;
    const timezoneVerified = timezoneStatus === "verified" || timezoneStatus === "utc_verified";
    const activeDays = coverageCounts.active;
    const totalDays = coverageCounts.total != null
      ? coverageCounts.total
      : (typeof activeDays === "number" && typeof coverageCounts.missing === "number"
        ? activeDays + coverageCounts.missing
        : null);
    const unknownAmount = localBreakdown ? parseBreakdownAmount(localBreakdown.local_codex_unknown) : null;
    return {
      identityVerified: identityState === "verified",
      identityUnknown: !identityState,
      timezoneVerified,
      timezoneUnknown: !timezoneStatus,
      activeDays,
      totalDays,
      unknownAmount: unknownAmount === null ? null : unknownAmount.toString(),
      lastSync: formatSyncTime(current?.last_success_at),
    };
  }, [current?.identity?.identity_stability, current?.official_timezone_status, current?.last_success_at, coverageCounts, localBreakdown]);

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
            <StatusBadge
              fusion={fusion}
              enabled={enabled}
              current={current}
              supplementTotal={supplementTotal}
              supplementPrecision={supplementPrecision}
            />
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
          {/* Keep the local ledger, official ledger and supplement distinct. */}
          <div className="mt-2.5 flex flex-wrap items-end gap-x-6 gap-y-3">
            <div className="min-w-0">
              <div className="text-[11px] font-medium text-oai-gray-500 dark:text-oai-gray-400">
                {copy("official_account.codex.local_total")}
              </div>
              <div
                className="mt-0.5 truncate text-lg font-semibold leading-none tabular-nums text-oai-gray-800 dark:text-oai-gray-100"
                data-testid="codex-metric-local"
                title={localTotal ? formatTokensTooltip(String(localTotal)) : undefined}
              >
                {localTotal != null ? fmtCompact(localTotal) : copy("official_account.codex.local_total_unknown")}
              </div>
              <div className="mt-1 text-[10px] text-oai-gray-400 dark:text-oai-gray-500">
                {copy("official_account.codex.local_hint")}
              </div>
            </div>

            <div className="hidden h-11 w-px self-stretch bg-oai-gray-200 dark:bg-oai-gray-700 sm:block" aria-hidden="true" />

            <div className="min-w-0">
              <div className="text-[11px] font-medium text-oai-gray-500 dark:text-oai-gray-400">
                {copy("official_account.codex.supplement_total")}
              </div>
              <div
                className="mt-0.5 truncate text-lg font-semibold leading-none tabular-nums text-oai-gray-800 dark:text-oai-gray-100"
                data-testid="codex-metric-supplement"
                title={supplementTotal ? formatTokensTooltip(String(supplementTotal)) : undefined}
              >
                {supplementTotal != null
                  ? fmtCompact(supplementTotal)
                  : copy("official_account.codex.supplement_unavailable")}
              </div>
              <div className="mt-1 text-[10px] text-oai-gray-400 dark:text-oai-gray-500">
                {rangeScoped && supplementRange
                  ? copy("official_account.codex.supplement_range_hint", {
                    days: String(supplementRangeDays),
                    cost: supplementCostUsd != null ? formatMoney(supplementCostUsd) : copy("official_account.metric.missing"),
                  })
                  : copy("official_account.codex.supplement_hint")}
              </div>
            </div>
          </div>

          {/* 2. One compact evidence line — everything else moved into details. */}
          <div
            className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[10px] text-oai-gray-400 dark:text-oai-gray-500"
            data-testid="codex-evidence-caption"
          >
            <span
              className="tabular-nums"
              data-testid={rangeScoped ? "codex-metric-official-range" : undefined}
              title={rangeScoped && comparisonRange?.official_tokens != null
                ? formatTokensTooltip(comparisonRange.official_tokens)
                : undefined}
            >
              {copy("official_account.codex.official_raw", {
                total: fmtCompact(rangeScoped ? comparisonRange?.official_tokens : officialTotal),
              })}
            </span>
            {rangeScoped && current && current.official_timezone_status !== "verified" ? (
              <span>{copy("official_account.fusion.reason.timezone")}</span>
            ) : null}
            {supplementPrecision ? (
              <span data-testid="codex-precision" data-level={supplementPrecision}>
                {copy(`official_account.codex.precision.${supplementPrecision}`)}
              </span>
            ) : null}
            {coverageCounts.total != null ? (
              <span className="tabular-nums">
                {copy("official_account.codex.quality.coverage_value", {
                  active: String(coverageCounts.active ?? 0),
                  total: String(coverageCounts.total),
                })}
              </span>
            ) : null}
            <span>{copy("official_account.codex.details_hint")}</span>
          </div>

          {expanded ? (
            <>
          {/* 2. Fusion result: interval for bounded, explicit state otherwise. */}
          <div
            className="mt-3 rounded-lg border border-oai-gray-100 bg-oai-gray-50/60 px-3 py-2 dark:border-oai-gray-800 dark:bg-oai-gray-800/40"
            data-testid="codex-fusion"
          >
            {fusionIsExact ? (
              <div>
                <div className="text-[11px] font-medium text-oai-gray-500 dark:text-oai-gray-400">
                  {copy("official_account.codex.fusion_exact_label")}
                </div>
                <div className="mt-0.5 truncate text-base font-semibold tabular-nums text-oai-black dark:text-white">
                  {fmtCompact(fusion.exact_total_tokens)}
                </div>
                <div className="mt-0.5 text-[10px] text-oai-gray-400 dark:text-oai-gray-500">
                  {copy("official_account.codex.exact_note")}
                </div>
              </div>
            ) : null}

            {fusionIsRange ? (
              <div>
                <div className="flex flex-wrap items-baseline justify-between gap-x-3">
                  <span className="text-[11px] font-medium text-oai-gray-500 dark:text-oai-gray-400">
                    {copy("official_account.codex.fusion_bounded_label")}
                  </span>
                  {fusionInterval && fusion.unreconciled_tokens != null ? (
                    <span className="text-[10px] tabular-nums text-oai-gray-400 dark:text-oai-gray-500">
                      {copy("official_account.codex.unreconciled_value", {
                        tokens: fmtCompact(fusion.unreconciled_tokens),
                      })}
                    </span>
                  ) : null}
                </div>
                <div className="mt-1 flex flex-wrap items-baseline gap-x-2 tabular-nums">
                  <span className="text-base font-semibold text-oai-black dark:text-white">
                    {fmtCompact(fusion.lower_bound_tokens)}
                  </span>
                  <span className="text-[11px] text-oai-gray-400 dark:text-oai-gray-500">→</span>
                  <span className="text-base font-semibold text-oai-gray-600 dark:text-oai-gray-300">
                    {fmtCompact(fusion.upper_bound_tokens)}
                  </span>
                  <span className="text-[10px] text-oai-gray-400 dark:text-oai-gray-500">
                    {copy("official_account.codex.range_axis")}
                  </span>
                </div>
                {fusionInterval ? (
                  <div
                    className="mt-1.5 flex h-1.5 w-full overflow-hidden rounded-full bg-oai-gray-200 dark:bg-oai-gray-700"
                    data-testid="codex-fusion-interval"
                    role="img"
                    aria-label={copy("official_account.codex.range_compact", {
                      lower: fmtCompact(fusion.lower_bound_tokens),
                      upper: fmtCompact(fusion.upper_bound_tokens),
                    })}
                  >
                    <span
                      className="h-full bg-oai-brand-600"
                      style={{ width: `${fusionInterval.lowerBp / 100}%` }}
                      data-segment="confirmed"
                      data-bp={String(fusionInterval.lowerBp)}
                    />
                    <span
                      className="h-full bg-oai-amber-light"
                      style={{ width: `${fusionInterval.upperBp / 100}%` }}
                      data-segment="unconfirmed"
                      data-bp={String(fusionInterval.upperBp)}
                    />
                  </div>
                ) : null}
                <div className="mt-1 flex flex-wrap items-center gap-x-3 text-[10px] text-oai-gray-400 dark:text-oai-gray-500">
                  <span className="inline-flex items-center gap-1">
                    <span className="inline-block h-1.5 w-2.5 rounded-full bg-oai-brand-600" aria-hidden="true" />
                    {copy("official_account.codex.interval_confirmed")}
                  </span>
                  <span className="inline-flex items-center gap-1">
                    <span className="inline-block h-1.5 w-2.5 rounded-full bg-oai-amber-light" aria-hidden="true" />
                    {copy("official_account.codex.interval_unconfirmed")}
                  </span>
                </div>
              </div>
            ) : null}

            {!fusionIsExact && !fusionIsRange ? (
              <div>
                <div className="text-[11px] font-medium text-oai-gray-500 dark:text-oai-gray-400">
                  {copy("official_account.codex.fusion_result")}
                </div>
                <div className="mt-0.5 text-sm font-medium text-oai-gray-800 dark:text-oai-gray-100">
                  {fusionIsHold
                    ? copy("official_account.codex.hold_title")
                    : copy("official_account.codex.independent_title")}
                </div>
                <div className="mt-0.5 text-[10px] leading-relaxed text-oai-gray-500 dark:text-oai-gray-400">
                  {fusionIsHold
                    ? copy("official_account.fusion.hold_hint")
                    : copy("official_account.codex.independent_body")}
                </div>
              </div>
            ) : null}
          </div>

          {/* 3. Local Codex source composition (six mutually exclusive keys). */}
          <div className="mt-3" data-testid="codex-composition">
            <div className="flex flex-wrap items-baseline justify-between gap-x-3">
              <span className="text-[11px] font-medium text-oai-gray-500 dark:text-oai-gray-400">
                {copy("official_account.codex.composition_title")}
              </span>
              {composition ? (
                <span className="text-[10px] tabular-nums text-oai-gray-400 dark:text-oai-gray-500">
                  {copy("official_account.codex.composition_total", { total: fmt(lifetimeLocalTotal) })}
                </span>
              ) : null}
            </div>

            {composition ? (
              <>
                <div
                  className="mt-1.5 flex h-2 w-full overflow-hidden rounded-full bg-oai-gray-100 dark:bg-oai-gray-800"
                  data-total={composition.total.toString()}
                  data-testid="codex-composition-bar"
                >
                  {composition.rows.map((row) => {
                    if (row.amount === 0n) return null;
                    const bp = shareBasisPoints(row.amount, composition.total);
                    if (bp <= 0) return null;
                    return (
                      <span
                        key={row.key}
                        className={`h-full ${row.barClass}`}
                        style={{ width: `${bp / 100}%` }}
                        data-key={row.key}
                        data-bp={String(bp)}
                        title={`${copy(row.labelKey)} ${fmt(row.amount.toString())} · ${formatShare(bp)}`}
                      />
                    );
                  })}
                </div>
                <ul className="mt-1.5 grid grid-cols-1 gap-x-4 gap-y-1 text-[10px] sm:grid-cols-2">
                  {composition.rows.map((row) => {
                    const bp = shareBasisPoints(row.amount, composition.total);
                    return (
                      <li
                        key={row.key}
                        className="flex min-w-0 items-baseline gap-1.5"
                        data-testid="codex-composition-legend"
                        data-key={row.key}
                        data-bp={String(bp)}
                      >
                        <span
                          className={`mt-0.5 inline-block h-1.5 w-1.5 shrink-0 rounded-full ${row.dotClass} ${
                            row.amount === 0n ? "opacity-40" : ""
                          }`}
                          aria-hidden="true"
                        />
                        <span className="truncate text-oai-gray-500 dark:text-oai-gray-400">{copy(row.labelKey)}</span>
                        <span className="ml-auto shrink-0 font-medium tabular-nums text-oai-gray-700 dark:text-oai-gray-200">
                          {fmt(row.amount.toString())}
                        </span>
                        <span className="w-9 shrink-0 text-right tabular-nums text-oai-gray-400 dark:text-oai-gray-500">
                          {formatShare(bp)}
                        </span>
                      </li>
                    );
                  })}
                </ul>
                {hasPositiveAmount(breakdownTotals.otherToolsTotal) ? (
                    <div className="mt-1 text-[10px] text-oai-gray-400 dark:text-oai-gray-500">
                      {copy("official_account.codex.composition_other_tools")}
                      <span className="ml-1 tabular-nums">{fmt(breakdownTotals.otherToolsTotal)}</span>
                    </div>
                  ) : null}
              </>
            ) : (
              <p className="mt-1 text-[10px] leading-relaxed text-oai-gray-400 dark:text-oai-gray-500">
                {copy("official_account.codex.composition_missing")}
              </p>
            )}
          </div>

          {/* 4. Official daily bucket coverage. */}
          <div className="mt-3" data-testid="codex-coverage">
            <div className="flex flex-wrap items-baseline justify-between gap-x-3">
              <span className="text-[11px] font-medium text-oai-gray-500 dark:text-oai-gray-400">
                {copy("official_account.codex.coverage_title")}
              </span>
              {coverageDays ? (
                <span
                  className="text-[10px] tabular-nums text-oai-gray-400 dark:text-oai-gray-500"
                  data-testid="codex-coverage-summary"
                >
                  {copy("official_account.codex.coverage_summary", {
                    start: coverage.windowStart,
                    end: coverage.windowEnd,
                    active: String(coverageCounts.active ?? 0),
                    missing: String(coverageCounts.missing ?? 0),
                  })}
                </span>
              ) : null}
            </div>
            {coverageDays ? (
              <>
                <div className="mt-1.5 flex flex-wrap gap-[3px]" role="list">
                  {coverageDays.map((day) => {
                    const stateClass = day.state === "active"
                      ? "bg-oai-brand-500"
                      : day.state === "zero"
                        ? "bg-oai-brand-200 dark:bg-oai-brand-800"
                        : "bg-oai-gray-200 dark:bg-oai-gray-700";
                    const label = day.state === "missing"
                      ? copy("official_account.trend.missing_title", { date: day.date })
                      : day.state === "zero"
                        ? copy("official_account.trend.zero_title", { date: day.date })
                        : copy("official_account.trend.value_title", { date: day.date, tokens: fmt(day.tokens) });
                    return (
                      <span
                        key={day.date}
                        role="listitem"
                        className={`h-3 w-3 rounded-[2px] ${stateClass}`}
                        data-state={day.state}
                        title={label}
                        aria-label={label}
                      />
                    );
                  })}
                </div>
                <div className="mt-1 flex flex-wrap items-center gap-x-3 text-[10px] text-oai-gray-400 dark:text-oai-gray-500">
                  <span className="inline-flex items-center gap-1">
                    <span className="inline-block h-2 w-2 rounded-[2px] bg-oai-brand-500" aria-hidden="true" />
                    {copy("official_account.codex.coverage_active")}
                  </span>
                  {coverageCounts.hasZero ? (
                    <span className="inline-flex items-center gap-1">
                      <span className="inline-block h-2 w-2 rounded-[2px] bg-oai-brand-200 dark:bg-oai-brand-800" aria-hidden="true" />
                      {copy("official_account.codex.coverage_zero")}
                    </span>
                  ) : null}
                  <span className="inline-flex items-center gap-1">
                    <span className="inline-block h-2 w-2 rounded-[2px] bg-oai-gray-200 dark:bg-oai-gray-700" aria-hidden="true" />
                    {copy("official_account.codex.coverage_missing")}
                  </span>
                </div>
              </>
            ) : (
              <p className="mt-1 text-[10px] leading-relaxed text-oai-gray-400 dark:text-oai-gray-500">
                {copy("official_account.codex.coverage_unavailable")}
              </p>
            )}
          </div>

          {/* 5. Data quality: summary first, audit reasons live in the details. */}
          <div className="mt-3" data-testid="codex-quality">
            <div className="text-[11px] font-medium text-oai-gray-500 dark:text-oai-gray-400">
              {copy("official_account.codex.quality_summary_title")}
            </div>
            <div className="mt-1 flex flex-wrap gap-1.5 text-[10px]">
              <QualityChip
                label={copy("official_account.codex.quality.identity")}
                value={quality.identityVerified
                  ? copy("official_account.codex.quality.state_verified")
                  : copy("official_account.codex.quality.state_unverified")}
                tone={quality.identityVerified ? "neutral" : "warning"}
              />
              <QualityChip
                label={copy("official_account.codex.quality.workspace")}
                value={current?.workspace_short_id ? `#${current.workspace_short_id}` : copy("official_account.metric.missing")}
              />
              <QualityChip
                label={copy("official_account.codex.quality.timezone")}
                value={quality.timezoneVerified
                  ? copy("official_account.codex.quality.state_verified")
                  : copy("official_account.codex.quality.state_unknown")}
                tone={quality.timezoneVerified ? "neutral" : "warning"}
              />
              <QualityChip
                label={copy("official_account.codex.quality.coverage")}
                value={quality.totalDays != null
                  ? copy("official_account.codex.quality.coverage_value", {
                      active: String(quality.activeDays ?? 0),
                      total: String(quality.totalDays),
                    })
                  : copy("official_account.metric.missing")}
              />
              <QualityChip
                label={copy("official_account.codex.breakdown.unknown")}
                value={quality.unknownAmount != null
                  ? fmtCompact(quality.unknownAmount)
                  : copy("official_account.metric.missing")}
                tone={hasPositiveAmount(quality.unknownAmount) ? "warning" : "neutral"}
              />
              <QualityChip
                label={copy("official_account.codex.quality.last_sync")}
                value={quality.lastSync || copy("official_account.metric.missing")}
              />
            </div>
          </div>
            </>
          ) : null}

          {/* Expanded detail stays unchanged apart from the supplement section:
              the account proof chain, source taxonomy, coverage grid and audit
              reasons are evidence, not the answer, so they live here. */}
          {expanded ? (
            <div className="mt-3 space-y-3 border-t border-oai-gray-100 pt-3 text-[11px] leading-relaxed text-oai-gray-600 dark:border-oai-gray-800 dark:text-oai-gray-300">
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

              {/* Official supplement: how the derived number was reached, and
                  what it explicitly does not claim. */}
              <div data-testid="codex-supplement-detail">
                <div className="mb-1 font-medium text-oai-gray-700 dark:text-oai-gray-200">
                  {copy("official_account.codex.supplement_title")}
                </div>
                {supplementComputed ? (
                  <div className="space-y-0.5 tabular-nums">
                    <div>{copy("official_account.codex.supplement_formula", {
                      official: fmt(supplement.official_total_tokens),
                      deducted: fmt(supplementDeducted),
                      /* Lifetime on purpose: official/deducted above are lifetime
                         figures, so the equation must close against the lifetime
                         supplement. The range-scoped number is rendered
                         separately ("本区间 N 天") and must never be mixed into
                         this line. */
                      supplement: fmt(supplementLifetime),
                    })}</div>
                    {supplementCandidateOverlap != null ? (
                      <div data-testid="codex-supplement-candidate-overlap">
                        {copy("official_account.codex.supplement_overlap_evidence", {
                          overlap: fmt(supplementCandidateOverlap),
                        })}
                      </div>
                    ) : null}
                    <div>{copy("official_account.codex.supplement_rule")}</div>
                    {supplementWindow.from || supplementWindow.to ? (
                      <div>{copy("official_account.codex.supplement_window", {
                        start: supplementWindow.from || copy("official_account.metric.missing"),
                        end: supplementWindow.to || copy("official_account.metric.missing"),
                      })}</div>
                    ) : null}
                    {supplementPrecision ? (
                      <div data-testid="codex-supplement-precision" data-level={supplementPrecision}>
                        {copy("official_account.codex.supplement_precision_value", {
                          level: copy(`official_account.codex.precision.${supplementPrecision}`),
                          count: String(supplementCaveats.length),
                        })}
                      </div>
                    ) : null}
                    {supplementCaveats.length ? (
                      <ul className="mt-1 list-disc pl-4 text-oai-gray-500 dark:text-oai-gray-400">
                        {supplementCaveats.map((key) => (
                          <li key={key}>{caveatText(key)}</li>
                        ))}
                      </ul>
                    ) : null}
                  </div>
                ) : (
                  <div className="text-oai-gray-500 dark:text-oai-gray-400">
                    {copy("official_account.codex.supplement_blocked", {
                      reason: supplement?.reasons && supplement.reasons.length
                        ? copy(`official_account.codex.supplement_reason.${supplement.reasons[0]}`)
                        : copy("official_account.metric.missing"),
                    })}
                  </div>
                )}
                {supplementWorkspaces.length ? (
                  <div className="mt-1 space-y-0.5" data-testid="codex-other-workspaces">
                    <div className="font-medium text-oai-gray-700 dark:text-oai-gray-200">
                      {copy("official_account.codex.supplement_other_workspaces_title")}
                    </div>
                    {supplementWorkspaces.map((ws) => (
                      <div key={ws.workspace_scope_key || "unknown"} className="tabular-nums">
                        {copy("official_account.codex.supplement_other_workspace_row", {
                          plan: ws.plan_type || copy("official_account.identity.plan_unknown"),
                          total: fmt(ws.official_total_tokens),
                          state: ws.counted
                            ? copy("official_account.codex.supplement_counted")
                            : copy(`official_account.codex.supplement_not_counted.${ws.reason || "unknown"}`),
                        })}
                      </div>
                    ))}
                  </div>
                ) : null}
              </div>

              {/* Local ledger + full seven-key breakdown */}
              <div>
                <div className="mb-1 font-medium text-oai-gray-700 dark:text-oai-gray-200">
                  {copy("official_account.codex.local_ledger")}
                </div>
                {localBreakdown ? (
                  <ul className="grid grid-cols-1 gap-x-6 gap-y-0.5 tabular-nums sm:grid-cols-2">
                    {BREAKDOWN_DEFS.map((def) => (
                      <li key={def.key} className="flex min-w-0 items-baseline gap-2">
                        <span className="truncate text-oai-gray-500 dark:text-oai-gray-400">{def.label()}</span>
                        <span className="shrink-0 font-medium tabular-nums text-oai-gray-700 dark:text-oai-gray-200">
                          {fmt(localBreakdown[def.key] ?? null)}
                        </span>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <div className="tabular-nums">
                    {lifetimeLocalTotal != null
                      ? copy("official_account.codex.local_total_value", { total: fmt(lifetimeLocalTotal) })
                      : copy("official_account.codex.local_total_unknown")}
                  </div>
                )}
                {fusion?.local_source === "local_queue" && !localBreakdown ? (
                  <p className="mt-1 text-oai-gray-400 dark:text-oai-gray-500">
                    {copy("official_account.codex.no_provenance")}
                  </p>
                ) : null}
                {/* The auxiliary figure at the top is the sum of two rows above, so the
                    detail view states the subtotal instead of listing them again. */}
                {thirdPartyTotal != null ? (
                  <p className="mt-1 tabular-nums text-oai-gray-400 dark:text-oai-gray-500">
                    {copy("official_account.codex.third_party_subtotal", { total: fmt(thirdPartyTotal) })}
                  </p>
                ) : null}
              </div>

              {/* Settlement model: explain and edit how the supplement is priced. */}
              <div data-testid="codex-settlement">
                <div className="mb-1 flex flex-wrap items-center gap-x-2 font-medium text-oai-gray-700 dark:text-oai-gray-200">
                  <span>{copy("official_account.settlement.title")}</span>
                  <span className="rounded bg-oai-gray-100 px-1.5 py-0.5 text-[10px] font-normal text-oai-gray-600 dark:bg-oai-gray-800 dark:text-oai-gray-300">
                    {settlement?.mode === "rules"
                      ? copy("official_account.settlement.mode_rules")
                      : copy("official_account.settlement.mode_auto")}
                  </span>
                  {settlementScopeKey ? (
                    <button
                      type="button"
                      className="ml-auto text-[10px] font-normal text-oai-gray-500 underline-offset-2 hover:underline dark:text-oai-gray-400"
                      data-testid="codex-settlement-toggle"
                      onClick={() => setSettlementOpen((v) => !v)}
                    >
                      {copy("official_account.settlement.configure")}
                    </button>
                  ) : null}
                </div>
                {settlementUnpricedDays ? (
                  <div className="text-oai-amber-600 dark:text-oai-amber-400" data-testid="codex-settlement-unpriced">
                    {copy("official_account.settlement.unpriced", { days: String(settlementUnpricedDays) })}
                  </div>
                ) : null}
                {settlementRange && !settlementUnpricedDays ? (
                  settlementRange.model ? (
                    <div className="tabular-nums text-oai-gray-600 dark:text-oai-gray-300" data-testid="codex-settlement-current">
                      {copy("official_account.settlement.current_model", {
                        model: settlementRange.model,
                        cache: pct(settlementRange.cache_rate),
                        output: pct(settlementRange.output_share),
                        rate: perMillion(settlementRange.rate_per_million_usd),
                      })}
                    </div>
                  ) : settlementRange.rate_per_million_usd != null ? (
                    <div className="tabular-nums text-oai-gray-600 dark:text-oai-gray-300" data-testid="codex-settlement-current">
                      {copy("official_account.settlement.current_auto", {
                        rate: perMillion(settlementRange.rate_per_million_usd),
                      })}
                    </div>
                  ) : null
                ) : null}
                {settlementRange?.ratios_source ? (
                  <div className="text-[10px] text-oai-gray-400 dark:text-oai-gray-500" data-testid="codex-settlement-source">
                    {settlementRange.ratios_source === "manual"
                      ? copy("official_account.settlement.source.manual")
                      : settlementRange.ratios_source.indexOf("workspace_blend") !== -1
                        ? copy("official_account.settlement.source.workspace")
                        : copy("official_account.settlement.source.sample")}
                  </div>
                ) : null}
                {settlementRange?.multiplier != null ? (
                  <div className="text-[10px] text-oai-gray-400 dark:text-oai-gray-500" data-testid="codex-settlement-tier-current">
                    {copy("official_account.settlement.tier_current", {
                      multiplier: `${settlementRange.multiplier}\u00d7`,
                      source: copy(`official_account.settlement.tier_source.${settlementTierSourceKey(settlementRange.tier_source)}`),
                    })}
                  </div>
                ) : null}
                <div className="mt-0.5 text-oai-gray-400 dark:text-oai-gray-500">
                  {copy("official_account.settlement.hint")}
                </div>
                {settlementOpen && settlementScopeKey ? (
                  <div className="mt-2 space-y-2 rounded-md border border-oai-gray-200 p-2 dark:border-oai-gray-700" data-testid="codex-settlement-form">
                    <div className="text-oai-gray-400 dark:text-oai-gray-500">
                      {copy("official_account.settlement.ratios_note")}
                    </div>
                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                      <label className="flex min-w-0 flex-col gap-0.5">
                        <span className="text-oai-gray-500 dark:text-oai-gray-400">{copy("official_account.settlement.model_label")}</span>
                        <input
                          type="text"
                          list="codex-settlement-models"
                          className="rounded border border-oai-gray-300 bg-transparent px-1.5 py-0.5 tabular-nums dark:border-oai-gray-600"
                          data-testid="codex-settlement-model"
                          value={settlementForm.model}
                          onChange={(e) => setSettlementForm((f) => ({ ...f, model: e.target.value }))}
                        />
                      </label>
                      <datalist id="codex-settlement-models">
                        {settlementRules.map((rule) => (
                          <option key={`opt-${rule.model}`} value={rule.model} />
                        ))}
                      </datalist>
                      <label className="flex min-w-0 flex-col gap-0.5">
                        <span className="text-oai-gray-500 dark:text-oai-gray-400">{copy("official_account.settlement.from_label")}</span>
                        <input
                          type="date"
                          className="rounded border border-oai-gray-300 bg-transparent px-1.5 py-0.5 tabular-nums dark:border-oai-gray-600"
                          data-testid="codex-settlement-from"
                          value={settlementForm.from}
                          onChange={(e) => setSettlementForm((f) => ({ ...f, from: e.target.value }))}
                        />
                      </label>
                      <label className="flex min-w-0 flex-col gap-0.5">
                        <span className="text-oai-gray-500 dark:text-oai-gray-400">{copy("official_account.settlement.cache_label")}</span>
                        <input
                          type="number"
                          min="0"
                          max="100"
                          step="0.1"
                          placeholder={copy("official_account.settlement.mode_auto")}
                          className="rounded border border-oai-gray-300 bg-transparent px-1.5 py-0.5 tabular-nums dark:border-oai-gray-600"
                          data-testid="codex-settlement-cache"
                          value={settlementForm.cache}
                          onChange={(e) => setSettlementForm((f) => ({ ...f, cache: e.target.value }))}
                        />
                      </label>
                      <label className="flex min-w-0 flex-col gap-0.5">
                        <span className="text-oai-gray-500 dark:text-oai-gray-400">{copy("official_account.settlement.output_label")}</span>
                        <input
                          type="number"
                          min="0"
                          max="100"
                          step="0.1"
                          placeholder={copy("official_account.settlement.mode_auto")}
                          className="rounded border border-oai-gray-300 bg-transparent px-1.5 py-0.5 tabular-nums dark:border-oai-gray-600"
                          data-testid="codex-settlement-output"
                          value={settlementForm.output}
                          onChange={(e) => setSettlementForm((f) => ({ ...f, output: e.target.value }))}
                        />
                      </label>
                      <label className="flex min-w-0 flex-col gap-0.5">
                        <span className="text-oai-gray-500 dark:text-oai-gray-400">{copy("official_account.settlement.tier_label")}</span>
                        <select
                          className="rounded border border-oai-gray-300 bg-transparent px-1.5 py-0.5 dark:border-oai-gray-600"
                          data-testid="codex-settlement-tier"
                          value={settlementForm.tier}
                          onChange={(e) => setSettlementForm((f) => ({ ...f, tier: e.target.value }))}
                        >
                          <option value="auto">{copy("official_account.settlement.tier_auto")}</option>
                          <option value="standard">{copy("official_account.settlement.tier_standard")}</option>
                          <option value="priority">{copy("official_account.settlement.tier_priority")}</option>
                        </select>
                      </label>
                    </div>
                    {settlementPreview ? (
                      <div className="tabular-nums text-oai-gray-500 dark:text-oai-gray-400" data-testid="codex-settlement-preview">
                        {copy("official_account.settlement.preview", {
                          rate: perMillion(settlementPreview.ratePerMillion),
                          amount: settlementPreview.amount != null
                            ? formatMoney(settlementPreview.amount)
                            : copy("official_account.metric.missing"),
                        })}
                      </div>
                    ) : (
                      <div className="text-oai-gray-400 dark:text-oai-gray-500" data-testid="codex-settlement-preview-hint">
                        {copy("official_account.settlement.preview_unavailable")}
                      </div>
                    )}
                    <div className="flex flex-wrap gap-2">
                      <button
                        type="button"
                        className="rounded border border-oai-gray-300 px-2 py-0.5 dark:border-oai-gray-600"
                        data-testid="codex-settlement-save"
                        disabled={busy || !settlementForm.model.trim() || !settlementForm.from}
                        onClick={() => void saveSettlement()}
                      >
                        {copy("official_account.settlement.save")}
                      </button>
                      <button
                        type="button"
                        className="rounded border border-oai-gray-300 px-2 py-0.5 dark:border-oai-gray-600"
                        data-testid="codex-settlement-reset"
                        disabled={busy}
                        onClick={() => void submitSettlement("settlementReset")}
                      >
                        {copy("official_account.settlement.reset")}
                      </button>
                    </div>
                    {settlementRules.length ? (
                      <ul className="space-y-0.5" data-testid="codex-settlement-rules">
                        {settlementRules.map((rule) => (
                          <li key={rule.id || `${rule.model}-${rule.from}`} className="flex items-center gap-2 tabular-nums">
                            <span className="min-w-0 truncate">
                              {rule.model} · {rule.from}
                              {rule.cache_rate != null ? ` · ${(rule.cache_rate * 100).toFixed(1)}%` : ""}
                              {rule.output_share != null ? ` / ${(rule.output_share * 100).toFixed(1)}%` : ""}
                            </span>
                            <button
                              type="button"
                              className="ml-auto text-oai-gray-400 hover:text-oai-red-500"
                              disabled={busy}
                              onClick={() => void submitSettlement("settlementDelete", { id: rule.id })}
                            >
                              {copy("official_account.settlement.delete_rule")}
                            </button>
                          </li>
                        ))}
                      </ul>
                    ) : (
                      <div className="text-oai-gray-400 dark:text-oai-gray-500">{copy("official_account.settlement.no_rules")}</div>
                    )}
                  </div>
                ) : null}
              </div>

              {/* Fusion result */}
              <div>
                <div className="mb-1 font-medium text-oai-gray-700 dark:text-oai-gray-200">
                  {copy("official_account.codex.fusion_basis")}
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

              {/* Data quality: full audit trail */}
              <div>
                <div className="mb-1 font-medium text-oai-gray-700 dark:text-oai-gray-200">
                  {copy("official_account.codex.data_quality")}
                </div>
                <div className="tabular-nums">
                  {copy("official_account.codex.last_sync", { time: quality.lastSync || current?.last_success_at || copy("official_account.metric.missing") })}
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


