// Perk value statistics (2026-12-05).
//
// Kept as a pure function so the three headline numbers can be tested without
// rendering the page. Rules:
//   - only ACTIVE, UNCLAIMED, COUNTABLE offers enter "claimable today";
//   - a paid promo / discount / invite has no audited free price and therefore
//     contributes 0;
//   - ended offers never enter today's number;
//   - AIHOT is a reference, not an override: our audited price wins, counted=
//     false / stale / expired deals are ignored, and an unmapped deal is not
//     invented into our totals;
//   - monthly/total read the ledger (including legacy cycles) and multiply the
//     recorded count by the current audited price, so correcting a price
//     re-values history without changing claim counts.

import {
  getPerkClaimDate, perkOfferTarget, getClaimableOffers, getPerkClaimCycles,
} from "./perks-claims.mjs";
import { isPerkDeadlineEnded } from "./perks-time.mjs";

const DEAL_KIND_CYCLE = { daily: "daily", monthly: "monthly", once: "once", limited: "once" };
const NON_FREE_KINDS = new Set(["paid_promotion", "discount", "invite", "paid"]);
// Do not assume the visitor qualifies. "Today's claimable" counts offers with
// no extra gate (or only real-name verification, which is a normal account
// prerequisite); new-user/student/contest/paid/invite offers are shown on the
// card but never added by default.
const CONDITIONAL_ELIGIBILITY = new Set(["new_user", "student", "contest", "paid", "paid_or_trial", "invite"]);

function priceFor(prices, providerId, cycle) {
  const value = prices?.[providerId]?.[cycle];
  return Number.isFinite(value) && value > 0 ? value : null;
}

function currentCycles(item) {
  return getPerkClaimCycles(item);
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
  const seen = new Set();
  let claimable = 0;
  const claimableOffers = [];

  const consider = ({ targetId, target, cycle, yuan, source, endsAt }) => {
    if (!target || !Number.isFinite(yuan) || yuan <= 0) return;
    if (isPerkDeadlineEnded(endsAt, nowMs)) return;
    if (getPerkClaimDate(target, claims, cycle, claimDay)) return;
    const key = targetId + ":" + cycle;
    if (seen.has(key)) return;
    seen.add(key);
    claimable += yuan;
    claimableOffers.push({ offerId: targetId, cycle, yuan, source });
  };

  for (const item of providers) {
    if (item.retired) continue;
    const offers = Array.isArray(item.offers) ? item.offers : null;
    if (offers && offers.length) {
      for (const offer of getClaimableOffers(item)) {
        if (NON_FREE_KINDS.has(offer.kind)) continue;
        if (CONDITIONAL_ELIGIBILITY.has(offer.eligibility)) continue;
        consider({
          targetId: offer.offerId,
          target: perkOfferTarget(offer),
          cycle: offer.claimCycle,
          yuan: Number(offer.estimateYuan),
          source: "offer",
          endsAt: offer.endsAt || item.endsAt,
        });
      }
      continue;
    }
    for (const cycle of currentCycles(item)) {
      consider({
        targetId: item.id,
        target: item,
        cycle,
        yuan: priceFor(prices, item.id, cycle),
        source: "audit",
        endsAt: item.endsAt,
      });
    }
  }

  // AIHOT reference deals: only fill gaps for cards without our own offer list.
  for (const deal of aihotItems || []) {
    if (!deal || deal.counted === false || deal.stale === true) continue;
    if (deal.provider && dropped.has(deal.provider)) continue;
    if (isPerkDeadlineEnded(deal.ends_at, nowMs)) continue;
    const cardId = deal.cardId || deal.card_id;
    const item = cardId ? byId.get(cardId) : null;
    if (!item || item.retired) continue;
    if (Array.isArray(item.offers) && item.offers.length) continue;
    const cycles = currentCycles(item);
    let cycle = DEAL_KIND_CYCLE[deal.kind] || "once";
    if (deal.kind === "limited" && cycles.includes("daily")) cycle = "daily";
    if (!cycles.includes(cycle)) continue;
    if (priceFor(prices, item.id, cycle) != null) continue; // ours wins
    consider({
      targetId: item.id,
      target: item,
      cycle,
      yuan: Number(deal.yuan),
      source: "aihot",
      endsAt: deal.ends_at || item.endsAt,
    });
  }

  let monthly = 0;
  let totalClaimed = 0;
  const monthKey = claimDay.slice(0, 7);
  const addEntry = (price, entry) => {
    if (!Number.isFinite(price) || price <= 0 || !entry) return;
    const count = Number.isSafeInteger(entry.count) && entry.count > 0 ? entry.count : 0;
    totalClaimed += price * count;
    const monthCount = entry.monthKey === monthKey
      ? (entry.monthCount || 1)
      : (!entry.monthKey && entry.last && entry.last.slice(0, 7) === monthKey ? 1 : 0);
    monthly += price * monthCount;
  };

  for (const item of providers) {
    const offers = Array.isArray(item.offers) ? item.offers : null;
    if (offers && offers.length) {
      for (const offer of offers) {
        addEntry(Number(offer.estimateYuan), claims?.[offer.offerId]?.[offer.claimCycle]);
      }
      // Pre-offer leftovers that could not be mapped to an offer keep their
      // count; their value is 0 unless the card still has an audited price.
      const leftover = claims?.[item.id];
      if (leftover) {
        for (const [cycle, entry] of Object.entries(leftover)) {
          if (!getPerkClaimCycles(item).includes(cycle)) addEntry(priceFor(prices, item.id, cycle), entry);
        }
      }
      continue;
    }
    const row = claims?.[item.id];
    if (!row) continue;
    for (const [cycle, entry] of Object.entries(row)) {
      if (cycle !== "daily" && cycle !== "monthly" && cycle !== "once") continue;
      addEntry(priceFor(prices, item.id, cycle), entry);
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