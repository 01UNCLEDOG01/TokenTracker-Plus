// Nectarlet welfare catalogue — 福利发现.
//
// The guide is Nectarlet's own curated list: which platforms hand out recurring
// credit, on what cycle, and where the owner claims it. It is derived from the
// perks catalogue that the 福利 page already ships, so the home shortcut and the
// standalone guide can never disagree about what is claimable today.
//
// Nothing here talks to a provider. A row says "you can claim this on cycle X",
// never "Nectarlet claimed it for you".

import { PERK_PROVIDERS, type PerkProvider } from "../../data/perksData.js";
import {
  getPerkClaimCycles, getClaimableOffers, perkOfferTarget, type ClaimCycle,
} from "../../lib/perks-claims.mjs";

export type { ClaimCycle };

export type GuideRow = {
  /** Unique row key for lists and receipts (offer id, or card id plus cycle). */
  key: string;
  /** Id the claim ledger indexes this row by: the offer id, or the card id. */
  ledgerId: string;
  itemId: string;
  name: string;
  /** Account bookkeeping key — the platform the owner keeps an account on. */
  platform: string;
  cycle: ClaimCycle;
  /** Where the owner claims it, on the vendor's own site. */
  claimUrl: string;
  badge: string;
  tips: string;
  checkedAt: string;
  /** Ledger target understood by perks-claims: the card itself or one offer. */
  target: any;
};

export type GuideItem = {
  id: string;
  name: string;
  platform: string;
  claimUrl: string;
  badge: string;
  tips: string;
  checkedAt: string;
  cycles: ClaimCycle[];
};

const CYCLES: ClaimCycle[] = ["daily", "monthly", "once"];

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function byName(a: { name: string }, b: { name: string }): number {
  return a.name.localeCompare(b.name, "zh-Hans-CN");
}

export function platformsOf(providers: PerkProvider[] = PERK_PROVIDERS): string[] {
  const seen = new Set<string>();
  for (const item of providers) {
    const platform = text(item.provider) || text(item.id);
    if (platform) seen.add(platform);
  }
  return [...seen].sort((a, b) => a.localeCompare(b));
}

/** Claim rows of one card: one per offer when the card splits a product, else one per cycle. */
export function guideRows(item: PerkProvider): GuideRow[] {
  const name = text(item.name) || text(item.id);
  const platform = text(item.provider) || text(item.id);
  const claimUrl = text(item.officialUrl);
  if (!claimUrl) return [];
  const base = { itemId: text(item.id), name, platform, claimUrl,
    badge: text(item.badge), tips: text(item.tips), checkedAt: text(item.checkedAt) };
  const offers = getClaimableOffers(item);
  if (offers.length) {
    return offers.map((offer) => ({
      ...base, key: String(offer.offerId), ledgerId: String(offer.offerId),
      cycle: offer.claimCycle as ClaimCycle, target: perkOfferTarget(offer),
    }));
  }
  return getPerkClaimCycles(item).map((cycle) => ({
    ...base, key: `${base.itemId}:${cycle}`, ledgerId: base.itemId, cycle, target: item,
  }));
}

/** Every claimable row of the catalogue: daily → monthly → once, then by name. */
export function guideRowsOf(providers: PerkProvider[] = PERK_PROVIDERS): GuideRow[] {
  const rows: GuideRow[] = [];
  for (const item of providers) rows.push(...guideRows(item));
  return rows.sort((a, b) => CYCLES.indexOf(a.cycle) - CYCLES.indexOf(b.cycle) || byName(a, b));
}

/** Card-level view for the guide list, with the cycles that card advertises. */
export function guideItemsOf(providers: PerkProvider[] = PERK_PROVIDERS): GuideItem[] {
  const items: GuideItem[] = [];
  for (const item of providers) {
    const rows = guideRows(item);
    if (!rows.length) continue;
    items.push({
      id: rows[0].itemId, name: rows[0].name, platform: rows[0].platform,
      claimUrl: rows[0].claimUrl, badge: rows[0].badge, tips: rows[0].tips,
      checkedAt: rows[0].checkedAt,
      cycles: CYCLES.filter((cycle) => rows.some((row) => row.cycle === cycle)),
    });
  }
  return items.sort((a, b) => CYCLES.indexOf(a.cycles[0]) - CYCLES.indexOf(b.cycles[0]) || byName(a, b));
}
