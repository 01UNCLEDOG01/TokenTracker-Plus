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
): Promise<Array<{ bucket: string; source: string; model: string; pricing_tier: string | null; total_cost_usd: string | number }>> {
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
  return Array.isArray(data) ? data as any[] : [];
}

export function reportedCostsByKey(
  rows: Array<{ bucket: string; source: string; model: string; pricing_tier: string | null; total_cost_usd: string | number }>,
  useBucket: boolean,
): Map<string, number> {
  const result = new Map<string, number>();
  for (const row of rows) {
    const key = componentKey(useBucket ? row.bucket : "", row.source, row.model, row.pricing_tier);
    result.set(key, (result.get(key) || 0) + num(row.total_cost_usd));
  }
  return result;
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
export async function readTraeEvidenceRows(
  client: Client,
  userId: string,
): Promise<Array<{ edition: string; model: string; hits: number; volume: number }>> {
  const rows: Array<{ edition: string; model: string; hits: number; volume: number }> = [];
  const seen = new Set<string>();
  const requestedPageSize = 1000;
  const maxPages = 1000;
  let offset = 0;
  for (let page = 0; page < maxPages; page += 1) {
    const { data, error } = await client.database
      .from("tokentracker_account_trae_evidence")
      .select("edition, model, hits, volume")
      .eq("user_id", userId)
      .order("edition", { ascending: true })
      .order("model", { ascending: true })
      .range(offset, offset + requestedPageSize - 1);
    if (error) throw new Error(error.message || "TRAE evidence read failed");
    const batch = Array.isArray(data) ? data : [];
    if (!batch.length) return rows;
    for (const row of batch) {
      const key = `${String(row.edition)}\u001f${String(row.model)}`;
      if (seen.has(key)) throw new Error(`duplicate TRAE evidence row for ${key}`);
      seen.add(key);
      rows.push({
        edition: String(row.edition || ""),
        model: String(row.model || ""),
        hits: Number(row.hits) || 0,
        volume: Number(row.volume) || 0,
      });
    }
    // Advance by actual rows: a service with a sub-1000 cap can never reach
    // the next page using the requested offset if we jump by 1000 blindly.
    offset += batch.length;
  }
  throw new Error("TRAE evidence pagination exceeded its bounded page count");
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
  const acc = editionState?.byModel?.[model];
  const h = acc && acc.volume > 0
    ? Math.min(Math.max(acc.hits / acc.volume, 0), 1)
    : (editionState && editionState.recognizedRate > 0
        ? Math.min(Math.max(editionState.recognizedRate, 0), 1)
        : 0);
  if (!(h > 0)) return cost;
  const pricing = deps.getRowPricing({ model, source: row.source, pricing_tier: row.pricing_tier });
  const inputRate = Number(pricing?.input);
  const cacheRate = Number(pricing?.cache_read);
  if (!(inputRate > 0) || !(cacheRate > 0)) return cost;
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

/** Fail closed when a positive TRAE row has no matching account component. */
export function componentCostForRow(
  row: any,
  evidence: TraeEvidenceState,
  components: Map<string, AccountPricingComponent>,
  deps: PricingDeps,
  options: { useBucket?: boolean } = {},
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
  for (const column of TOKEN_COLUMNS) {
    if (column === "total_tokens" && options.checkTotalTokens === false) continue;
    if (num((row as any)[column]) !== num((component as any)[column])) {
      throw new Error(`account pricing component token mismatch for ${key}.${column}`);
    }
  }
  const cost = deps.computeRowCost(component as any);
  return foldTraeComponentCost(
    component,
    cost,
    evidence,
    num(component.eligible_fold_input_tokens),
    deps,
  );
}
