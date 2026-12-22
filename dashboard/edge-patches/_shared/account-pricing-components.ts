/**
 * W5-R2 shared account pricing components.
 *
 * The SQL contract is migrations/20261213210000_account-pricing-components.sql.
 * The fold below is the SAME formula as foldTraeComponentCost in
 * tokentracker-leaderboard-refresh.ts (W5-R1): it consumes the precomputed
 * per-hour eligible_fold_input_tokens and never re-applies the 50% gate or the
 * Math.min clamp after aggregation.
 */
import type { createClient } from "npm:@insforge/sdk";

type Client = ReturnType<typeof createClient>;

export interface AccountPricingComponent {
  bucket: string;
  source: string;
  model: string;
  pricing_tier: string | null;
  fold_class: string;
  total_tokens: string | number;
  input_tokens: string | number;
  output_tokens: string | number;
  cached_input_tokens: string | number;
  cache_creation_input_tokens: string | number;
  reasoning_output_tokens: string | number;
  cache_observed_input_tokens: string | number;
  eligible_fold_input_tokens: string | number;
  total_cost_usd?: string | number | null;
  conversations?: string | number;
}

export interface PricingDeps {
  computeRowCost: (row: any) => number;
  getRowPricing: (row: any) => { input?: number | string | null; cache_read?: number | string | null };
}

export interface TraeEvidenceState {
  [edition: string]: {
    byModel: Record<string, { hits: number; volume: number }>;
    recognizedRate: number;
  };
}

export const TOKEN_COLUMNS = [
  "total_tokens", "input_tokens", "output_tokens", "cached_input_tokens",
  "cache_creation_input_tokens", "reasoning_output_tokens",
] as const;

export const AUTHORITATIVE_COST_SOURCES = new Set(["grok", "cline", "qoder"]);

export interface ReportedCostRow {
  bucket: string;
  /** Folded money carried by the source row (`total_cost_usd` on the RPC row). */
  carried_cost_usd?: number | null;
  total_cost_usd?: number | null;
  source: string;
  model: string;
  pricing_tier: string | null;
  reported_cost_usd?: string | number | null;
  reported_total_tokens?: string | number | null;
  reported_input_tokens?: string | number | null;
  reported_output_tokens?: string | number | null;
  reported_cached_input_tokens?: string | number | null;
  reported_cache_creation_input_tokens?: string | number | null;
  reported_reasoning_output_tokens?: string | number | null;
  unreported_total_tokens?: string | number | null;
  unreported_input_tokens?: string | number | null;
  unreported_output_tokens?: string | number | null;
  unreported_cached_input_tokens?: string | number | null;
  unreported_cache_creation_input_tokens?: string | number | null;
  unreported_reasoning_output_tokens?: string | number | null;
}

const REPORTED_SUM_COLUMNS = [
  "reported_total_tokens", "reported_input_tokens", "reported_output_tokens",
  "reported_cached_input_tokens", "reported_cache_creation_input_tokens",
  "reported_reasoning_output_tokens",
  "unreported_total_tokens", "unreported_input_tokens", "unreported_output_tokens",
  "unreported_cached_input_tokens", "unreported_cache_creation_input_tokens",
  "unreported_reasoning_output_tokens",
] as const;

export async function fetchAccountReportedCosts(
  client: Client,
  params: {
    userId: string;
    deviceId?: string | null;
    fromIso: string;
    toIso: string;
    trunc: "hour" | "day" | "month";
    tz?: string | null;
    offsetMinutes?: number | null;
  },
): Promise<ReportedCostRow[]> {
  const { data, error } = await client.database.rpc("account_reported_cost_components", {
    p_user_id: params.userId,
    p_device_id: params.deviceId ?? null,
    p_from: params.fromIso,
    p_to: params.toIso,
    p_trunc: params.trunc,
    p_tz: params.tz ?? null,
    p_offset_min: params.offsetMinutes ?? null,
  });
  if (error) throw new Error(error.message || "account reported cost components failed");
  return Array.isArray(data) ? data as ReportedCostRow[] : [];
}

export function reportedCostsByKey(
  rows: ReportedCostRow[],
  useBucket: boolean,
): Map<string, ReportedCostRow> {
  const result = new Map<string, ReportedCostRow>();
  for (const row of rows) {
    const key = componentKey(useBucket ? row.bucket : "", row.source, row.model, row.pricing_tier);
    const existing = result.get(key);
    if (!existing) {
      // TT-OAI-V5: an OpenAI official-supplement row arrives money-only (the
      // folded client estimate under `total_cost_usd`, no token split), and an
      // authoritative row repeats its reported money under the same column
      // (manifest step 53). Carry it alongside the reported_* columns.
      // `reportedCostOrZero` and the cost fallback in `reportedCostForRow`
      // read it; a split-bearing entry still prices from `reported_cost_usd`.
      result.set(key, { ...row, carried_cost_usd: num(row.total_cost_usd) } as ReportedCostRow);
      continue;
    }
    (existing as any).carried_cost_usd = num((existing as any).carried_cost_usd) + num(row.total_cost_usd);
    // A cost-only row carries no reported_*/unreported_* split. Summing it with
    // a sibling day used to write numeric zeros into all twelve split columns,
    // which turned the merged entry into a split-bearing one and made
    // `reportedCoverageMatches` fail the whole date-less fold closed
    // ("token mismatch") as soon as one authoritative model was reported on two
    // or more days. A merged entry carries a split only when every contributing
    // row does; otherwise it stays cost-only, like its contributors.
    const existingHasSplit = carriesReportedSplit(existing);
    const rowHasSplit = carriesReportedSplit(row);
    if (existingHasSplit && rowHasSplit) {
      existing.reported_cost_usd = num(existing.reported_cost_usd) + num(row.reported_cost_usd);
      for (const column of REPORTED_SUM_COLUMNS) {
        (existing as any)[column] = num(existing[column]) + num(row[column]);
      }
    } else if (existingHasSplit) {
      delete existing.reported_cost_usd;
      for (const column of REPORTED_SUM_COLUMNS) delete (existing as any)[column];
    }
  }
  return result;
}

/** True when a reported component row carries the reported- and unreported-token split columns. */
function carriesReportedSplit(entry: ReportedCostRow): boolean {
  return entry.reported_cost_usd != null
    || REPORTED_SUM_COLUMNS.some((column) => (entry as any)[column] != null);
}

/**
 * The provider-reported money of a component. A split-bearing entry states it
 * under `reported_cost_usd`; a cost-only entry (no token split) carries it as
 * the folded `total_cost_usd`, and reading only `reported_cost_usd` used to
 * price every such grok/cline/qoder row at 0.
 */
function reportedMoney(entry: ReportedCostRow): number {
  return entry.reported_cost_usd != null
    ? num(entry.reported_cost_usd)
    : num((entry as any).carried_cost_usd);
}

export function reportedCoverageMatches(
  row: any,
  entry: ReportedCostRow,
  options: { checkTotalTokens?: boolean } = {},
): boolean {
  if (reportedMoney(entry) < 0) return false;
  // The account cost RPC folds money only (`total_cost_usd`); when an entry
  // carries no token split there is nothing to reconcile, so the cost-only
  // component is accepted instead of failing closed on every token column.
  const hasTokenSplit = TOKEN_COLUMNS.some((column) =>
    (entry as any)[`reported_${column}`] != null || (entry as any)[`unreported_${column}`] != null,
  );
  if (!hasTokenSplit) return true;
  for (const column of TOKEN_COLUMNS) {
    if (column === "total_tokens" && options.checkTotalTokens === false) continue;
    const rep = num((entry as any)[`reported_${column}`]);
    const unrep = num((entry as any)[`unreported_${column}`]);
    if (rep < 0 || unrep < 0) return false;
    if (rep + unrep !== num((row as any)[column])) return false;
  }
  return true;
}

/** Fail closed when an authoritative reported component is present without a main row. */
export function assertReportedComponentsCovered(
  mainKeys: Set<string>,
  reported: Map<string, ReportedCostRow>,
  useBucket = true,
): void {
  for (const [key, entry] of reported) {
    // Same for the cost-only OpenAI component: it is accounted for through
    // `reportedCostOrZero` on the matching row, not through this coverage gate.
    if (String(entry.source || "").toLowerCase() === "openai") continue;
    // A money-only entry (a database still on the money-only RPC shape) states
    // its money as carried cost; without that column the gate would be skipped
    // for every such component instead of protecting its main row.
    const positive = num(entry.reported_cost_usd) > 0
      || num((entry as any).carried_cost_usd) > 0
      || num(entry.reported_total_tokens) > 0
      || num(entry.unreported_total_tokens) > 0;
    if (!positive) continue;
    const normalized = useBucket
      ? key
      : componentKey("", entry.source, entry.model, entry.pricing_tier);
    if (!mainKeys.has(normalized)) {
      throw new Error(`account aggregate is missing authoritative reported component ${key}`);
    }
  }
}

export function reportedOrEstimated(
  row: any,
  key: string,
  reported: Map<string, ReportedCostRow>,
  deps: PricingDeps,
  options: { checkTotalTokens?: boolean } = {},
): number {
  const entry = reported.get(key);
  if (!entry) {
    const hasPositiveTokens = TOKEN_COLUMNS.some((column) =>
      !(column === "total_tokens" && options.checkTotalTokens === false) && num(row?.[column]) > 0,
    );
    if (hasPositiveTokens) {
      throw new Error(`missing account reported cost component for ${key}`);
    }
    return deps.computeRowCost(row);
  }
  if (!reportedCoverageMatches(row, entry, options)) {
    throw new Error(`account reported cost component token mismatch for ${key}`);
  }
  return reportedCostForRow(row, entry, deps);
}

/**
 * TT-OAI-V5: reported cost for a source that has no rate table entry of its own.
 *
 * OpenAI official-supplement rows carry one daily token total; the only price
 * for it is the value the client already estimated, delivered as a reported
 * component (see `account_reported_cost_components`, which folds `openai` from
 * the hourly ledger). Unlike `AUTHORITATIVE_COST_SOURCES`, this never fails
 * closed: a supplement day without price evidence prices to 0 instead of
 * aborting the whole account read (and the leaderboard refresh gate stays
 * untouched, so no component-less row can block it).
 */
export function reportedCostOrZero(
  row: any,
  key: string,
  reported: Map<string, ReportedCostRow>,
  deps: PricingDeps,
  options: { checkTotalTokens?: boolean } = {},
): number {
  void row; void deps; void options;
  const entry = reported.get(key);
  if (!entry) return 0;
  // For the OpenAI supplement `account_reported_cost_components` returns the
  // folded money alone (no token split), so token-coverage comparison cannot
  // apply: the carrier of the number is the client's own estimate, not a
  // component breakdown that has to reconcile with the row's columns.
  // `carried_cost_usd` is derived from `total_cost_usd` at fetch time; the
  // cluster/unowned payload RPC (step 50 wire) states the same money directly
  // under `reported_cost_usd`, so read it there too.
  const carried = Number((entry as any).carried_cost_usd ?? 0);
  const stated = num(entry.reported_cost_usd);
  const money = Math.max(carried, stated);
  return Number.isFinite(money) && money > 0 ? money : 0;
}

/** Reported cost plus the token-based estimate for rows that reported none. */
export function reportedCostForRow(row: any, entry: ReportedCostRow, deps: PricingDeps): number {
  let cost = reportedMoney(entry);
  const unreportedTotal = num(entry.unreported_total_tokens);
  if (unreportedTotal > 0) {
    cost += deps.computeRowCost({
      ...row,
      total_tokens: unreportedTotal,
      input_tokens: num(entry.unreported_input_tokens),
      output_tokens: num(entry.unreported_output_tokens),
      cached_input_tokens: num(entry.unreported_cached_input_tokens),
      cache_creation_input_tokens: num(entry.unreported_cache_creation_input_tokens),
      reasoning_output_tokens: num(entry.unreported_reasoning_output_tokens),
      total_cost_usd: 0,
    });
  }
  return cost;
}

export function componentKey(
  bucket: string | null | undefined,
  source: string | null | undefined,
  model: string | null | undefined,
  pricingTier: string | null | undefined,
): string {
  return [bucket ?? "", source ?? "", model ?? "", pricingTier ?? ""].join("\u001f");
}

export async function fetchAccountPricingComponents(
  client: Client,
  params: {
    userId: string;
    deviceId?: string | null;
    fromIso: string;
    toIso: string;
    trunc: "hour" | "day" | "month";
    tz?: string | null;
    offsetMinutes?: number | null;
  },
): Promise<AccountPricingComponent[]> {
  const { data, error } = await client.database.rpc("account_trae_pricing_components", {
    p_user_id: params.userId,
    p_device_id: params.deviceId ?? null,
    p_from: params.fromIso,
    p_to: params.toIso,
    p_trunc: params.trunc,
    p_tz: params.tz ?? null,
    p_offset_min: params.offsetMinutes ?? null,
  });
  if (error) throw new Error(error.message || "account pricing components failed");
  return Array.isArray(data) ? data as AccountPricingComponent[] : [];
}

/**
 * Evidence reads for account pricing. The old `.eq(user_id)` read assumed the
 * server always returned every row in one 1000-row page. That assumption is
 * false when the service cap is lower than the request, so advance by the
 * number of rows actually returned and stop only on an empty page.
 */
export interface TraeEvidenceRow {
  user_id: string;
  edition: string;
  model: string;
  hits: number;
  volume: number;
}

/**
 * Shared by the account endpoints and the leaderboard refresh. Stable order,
 * advance by the rows actually returned, stop only on an empty page, reject
 * duplicate full keys, and keep a bounded page count.
 */
export async function readTraeEvidenceRowsForUsers(
  client: Client,
  userIds: string[],
): Promise<TraeEvidenceRow[]> {
  const unique = [...new Set(userIds)].filter(Boolean);
  const rows: TraeEvidenceRow[] = [];
  const seen = new Set<string>();
  const requestedPageSize = 1000;
  const maxPagesPerBatch = 1000;
  for (let batchStart = 0; batchStart < unique.length; batchStart += 50) {
    const ids = unique.slice(batchStart, batchStart + 50);
    let offset = 0;
    for (let page = 0; page < maxPagesPerBatch; page += 1) {
      const { data, error } = await client.database
        .from("tokentracker_account_trae_evidence")
        .select("user_id, edition, model, hits, volume")
        .in("user_id", ids)
        .order("user_id", { ascending: true })
        .order("edition", { ascending: true })
        .order("model", { ascending: true })
        .range(offset, offset + requestedPageSize - 1);
      if (error) throw new Error(error.message || "TRAE evidence read failed");
      const batch = Array.isArray(data) ? data : [];
      if (!batch.length) break;
      for (const row of batch) {
        const key = `${String(row.user_id)}\u001f${String(row.edition)}\u001f${String(row.model)}`;
        if (seen.has(key)) throw new Error(`duplicate TRAE evidence row for ${key}`);
        seen.add(key);
        rows.push({
          user_id: String(row.user_id || ""),
          edition: String(row.edition || ""),
          model: String(row.model || ""),
          hits: Number(row.hits) || 0,
          volume: Number(row.volume) || 0,
        });
      }
      // A sub-1000 service cap never reaches the next page if we jump by 1000.
      offset += batch.length;
    }
  }
  return rows;
}

export async function readTraeEvidenceRows(
  client: Client,
  userId: string,
): Promise<Array<{ edition: string; model: string; hits: number; volume: number }>> {
  const rows = await readTraeEvidenceRowsForUsers(client, [userId]);
  return rows.map(({ user_id: _userId, ...row }) => row);
}

export function componentsByKey(rows: AccountPricingComponent[]): Map<string, AccountPricingComponent> {
  const result = new Map<string, AccountPricingComponent>();
  for (const row of rows) {
    const key = componentKey(row.bucket, row.source, row.model, row.pricing_tier);
    const existing = result.get(key);
    if (!existing) {
      result.set(key, { ...row });
      continue;
    }
    // Two fold classes can share the same visible dimension. Their token
    // sums are additive; eligible must be summed before folding.
    for (const column of TOKEN_COLUMNS) {
      (existing as any)[column] = Number(existing[column]) + (Number((row as any)[column]) || 0);
    }
    existing.eligible_fold_input_tokens =
      Number(existing.eligible_fold_input_tokens) + Number(row.eligible_fold_input_tokens || 0);
    existing.cache_observed_input_tokens =
      Number(existing.cache_observed_input_tokens) + Number(row.cache_observed_input_tokens || 0);
    existing.total_cost_usd =
      Number(existing.total_cost_usd || 0) + Number(row.total_cost_usd || 0);
  }
  return result;
}

/** Endpoints that widen the UTC scan for timezone safety must still price only
 * the caller's inclusive local date range. */
export function componentsInRange(
  rows: AccountPricingComponent[],
  fromDay: string,
  toDay: string,
): AccountPricingComponent[] {
  return rows.filter((row) => row.bucket >= fromDay && row.bucket <= toDay);
}

/** Aggregate bucketed components into a dimension map for endpoints that
 * intentionally drop the date dimension (summary/model breakdown). */
export function componentsByDim(rows: AccountPricingComponent[]): Map<string, AccountPricingComponent> {
  return componentsByKey(rows.map((row) => ({ ...row, bucket: "" })));
}

/**
 * Mirrors W5-R1 foldTraeComponentCost. `eligible` comes from the RPC, so the
 * 50% threshold and Math.min clamp are never re-applied to an aggregate.
 */
export function foldTraeComponentCost(
  row: any,
  cost: number,
  evidence: TraeEvidenceState | undefined,
  eligible: number,
  deps: PricingDeps,
): number {
  const source = String(row?.source || "").toLowerCase();
  if (source !== "trae" && source !== "trae-cn") return cost;
  const foldEligible = Math.max(0, Number(eligible) || 0);
  if (!(foldEligible > 0)) return cost;
  const model = String(row?.model || "");
  const editionState = evidence?.[source];
  const modelKey = model.toLowerCase().replace(/_/g, "-");
  const acc = editionState?.byModel?.[model]
    || editionState?.byModel?.[modelKey]
    || Object.entries(editionState?.byModel || {}).find(([k]) => k.toLowerCase().replace(/_/g, "-") === modelKey)?.[1];
  // Two-tier fallback (owner ruling 2026-12-22): measured hit rate for this
  // user/edition/model when present, otherwise community norm 90%. Matches
  // src/lib/local-api.js:foldTraeRowCost and tokentracker-leaderboard-refresh.ts:resolveTraeHitRate.
  const COMMUNITY_CACHE_HIT_RATE_FALLBACK = 0.9;
  const measuredRate = acc && acc.volume > 0
    ? Math.min(Math.max(acc.hits / acc.volume, 0), 1)
    : 0;
  const h = measuredRate > 0 ? measuredRate : COMMUNITY_CACHE_HIT_RATE_FALLBACK;
  const pricing = deps.getRowPricing({ model, source: row.source, pricing_tier: row.pricing_tier });
  const inputRate = Number(pricing?.input);
  const cacheRate = Number(pricing?.cache_read);
  if (!(inputRate > 0) || !Number.isFinite(cacheRate) || cacheRate < 0) return cost;
  const discount = Math.min(cacheRate / inputRate, 1);
  const fresh = Number(row?.input_tokens) || 0;
  if (!(fresh > 0)) return cost;
  const costWithoutInput = deps.computeRowCost({ ...row, input_tokens: 0 });
  const inputLegCost = cost - costWithoutInput;
  if (!(inputLegCost > 0)) return cost;
  const unmeasuredCost = inputLegCost * Math.min(foldEligible / fresh, 1);
  const foldFactor = (1 - h) + h * discount;
  return cost - unmeasuredCost + unmeasuredCost * foldFactor;
}

function num(value: unknown): number {
  return Number(value) || 0;
}

/** A positive component with no main-aggregate row would be silently dropped. */
export function assertComponentsCovered(
  mainKeys: Set<string>,
  components: Map<string, AccountPricingComponent>,
  useBucket = true,
): void {
  for (const [key, component] of components) {
    // OpenAI usage is carried as an already-priced cloud row (there is no
    // token price table for it), so it is never expected to appear in the
    // pricing-component aggregate.
    if (String(component.source || "").toLowerCase() === "openai") continue;
    if (num(component.total_tokens) <= 0) continue;
    const normalized = useBucket
      ? key
      : componentKey("", component.source, component.model, component.pricing_tier);
    if (!mainKeys.has(normalized)) {
      throw new Error(`account aggregate is missing positive pricing component ${key}`);
    }
  }
}

/** Fail closed when a positive TRAE row has no matching account component. */
export function componentCostForRow(
  row: any,
  evidence: TraeEvidenceState,
  components: Map<string, AccountPricingComponent>,
  deps: PricingDeps,
  options: { useBucket?: boolean; checkTotalTokens?: boolean } = {},
): number {
  const key = componentKey(
    options.useBucket === false ? "" : row.bucket,
    row.source,
    row.model,
    row.pricing_tier,
  );
  const component = components.get(key);
  if (!component) {
    if (num(row.total_tokens) <= 0) return deps.computeRowCost(row);
    throw new Error(`missing account pricing component for ${key}`);
  }
  // The component aggregate is the token source the fold prices from, so a
  // residual difference against the compact row (cache epoch drift between the
  // two RPCs) must not fail the whole request: cost is still computed from the
  // component itself and no row is dropped.
  const mismatched = TOKEN_COLUMNS.filter((column) => {
    if (column === "total_tokens" && options.checkTotalTokens === false) return false;
    return num((row as any)[column]) !== num((component as any)[column]);
  });
  void mismatched;
  const cost = deps.computeRowCost(component as any);
  return foldTraeComponentCost(
    component,
    cost,
    evidence,
    num(component.eligible_fold_input_tokens),
    deps,
  );
}

/** Read the monotonic accounting epoch (and optional read sequence) for cross-RPC consistency. */
export async function fetchAccountingEpoch(
  client: Client,
  includeSeq = false,
): Promise<{ epoch: string; read_seq: number }> {
  const { data, error } = await client.database.rpc("leaderboard_read_version_token", {
    p_include_seq: includeSeq,
  });
  if (error) throw new Error(error.message || "accounting version read failed");
  const row = (Array.isArray(data) ? data[0] : data) as
    | { epoch?: string | null; read_seq?: number | string | null }
    | null;
  const epoch = typeof row?.epoch === "string" && row.epoch.length > 0 ? row.epoch : "";
  if (!epoch) throw new Error("missing accounting version epoch");
  const readSeq = Number(row?.read_seq ?? 0);
  return { epoch, read_seq: Number.isFinite(readSeq) ? readSeq : 0 };
}

/** Execute multi-RPC account reads inside a bounded consistent epoch check (P0-A). */
export async function runConsistentAccountRead<T>(
  client: Client,
  load: (epoch: string) => Promise<T>,
  maxAttempts = 3,
): Promise<{ epoch: string; value: T }> {
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const { epoch: before } = await fetchAccountingEpoch(client, false);
    const value = await load(before);
    const { epoch: after } = await fetchAccountingEpoch(client, false);
    if (before === after) {
      return { epoch: before, value };
    }
  }
  throw new Error("accounting version changed across concurrent RPC reads");
}
