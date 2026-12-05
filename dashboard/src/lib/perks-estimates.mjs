// Perk value statistics (2026-12-05).
//
// Kept as a pure function so the three headline numbers can be tested without
// rendering the page. Rules:
//   - only ACTIVE, UNCLAIMED offers enter "claimable today";
//   - a paid promo has no audited free price and therefore contributes 0;
//   - ended offers never enter today's number;
//   - AIHOT is a reference, not an override: our audited price wins, counted=
//     false / stale / expired deals are ignored, and an unmapped deal is not
//     invented into our totals;
//   - monthly/total read the ledger (including legacy cycles) and multiply the
//     recorded count by the current audited price, so correcting a price
//     re-values history without changing claim counts.

import { getPerkClaimDate } from "./perks-claims.mjs";
import { isPerkDeadlineEnded } from "./perks-time.mjs";

const DEAL_KIND_CYCLE = { daily: "daily", monthly: "monthly", once: "once", limited: "once" };

function priceFor(prices, providerId, cycle) {
  const value = prices?.[providerId]?.[cycle];
  return Number.isFinite(value) && value > 0 ? value : null;
}

function currentCycles(item) {
  const cycles = Array.isArray(item?.claimCycles) ? item.claimCycles : [];
  if (cycles.length) return cycles;
  const derived = [];
  if (item?.category?.includes("daily_claim")) derived.push("daily");
  if (item?.category?.includes("monthly_claim")) derived.push("monthly");
  return derived.length ? derived : ["once"];
}

/**
 * @returns {{claimable:number, monthly:number, totalClaimed:number, claimableOffers:Array}}
 */
export function computePerkEstimates({
  providers = [],
  claims = {},
  claimDay,
  prices = {},
  aihotItems = [],
  droppedProviders = [],
  nowMs = Date.now(),
} = {}) {
  const byId = new Map(providers.map((item) => [item.id, item]));
  const dropped = new Set(droppedProviders);
  const claimedOnce = new Set();
  let claimable = 0;
  const claimableOffers = [];

  const consider = (item, cycle, yuan, source) => {
    if (!item || item.retired) return;
    if (!Number.isFinite(yuan) || yuan <= 0) return;
    if (isPerkDeadlineEnded(item.endsAt, nowMs)) return;
    if (getPerkClaimDate(item, claims, cycle, claimDay)) return;
    const key = item.id + ":" + cycle;
    if (claimedOnce.has(key)) return;
    claimedOnce.add(key);
    claimable += yuan;
    claimableOffers.push({ offerId: item.id, cycle, yuan, source });
  };

  for (const item of providers) {
    for (const cycle of currentCycles(item)) {
      consider(item, cycle, priceFor(prices, item.id, cycle), "audit");
    }
  }

  // AIHOT reference deals: only fill gaps our audit table does not price.
  for (const deal of aihotItems || []) {
    if (!deal || deal.counted === false || deal.stale === true) continue;
    if (deal.provider && dropped.has(deal.provider)) continue;
    if (isPerkDeadlineEnded(deal.ends_at, nowMs)) continue;
    const cardId = deal.cardId || deal.card_id;
    const item = cardId ? byId.get(cardId) : null;
    if (!item) continue;
    const cycles = currentCycles(item);
    let cycle = DEAL_KIND_CYCLE[deal.kind] || "once";
    // A nightly "limited" deal on a daily card is a daily claim, not a
    // separate one-time offer.
    if (deal.kind === "limited" && cycles.includes("daily")) cycle = "daily";
    if (!cycles.includes(cycle)) continue;
    if (priceFor(prices, item.id, cycle) != null) continue; // ours wins
    const yuan = Number(deal.yuan);
    if (!Number.isFinite(yuan) || yuan <= 0) continue;
    consider(item, cycle, yuan, "aihot");
  }

  let monthly = 0;
  let totalClaimed = 0;
  const monthKey = claimDay.slice(0, 7);
  for (const item of providers) {
    const row = claims?.[item.id];
    if (!row) continue;
    for (const [cycle, entry] of Object.entries(row)) {
      if (cycle !== "daily" && cycle !== "monthly" && cycle !== "once") continue;
      const price = priceFor(prices, item.id, cycle);
      if (price == null) continue; // removed/never-audited benefit: keep count, value 0
      const count = Number.isSafeInteger(entry?.count) && entry.count > 0 ? entry.count : 0;
      totalClaimed += price * count;
      const monthCount = entry?.monthKey === monthKey
        ? (entry.monthCount || 1)
        : (!entry?.monthKey && entry?.last && entry.last.slice(0, 7) === monthKey ? 1 : 0);
      monthly += price * monthCount;
    }
  }

  const money = (value) => Math.round(value * 100) / 100;
  return {
    claimable: money(claimable),
    monthly: money(monthly),
    totalClaimed: money(totalClaimed),
    claimableOffers,
  };
}