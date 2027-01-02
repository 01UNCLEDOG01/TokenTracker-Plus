// Type surface for the perks catalogue (plain JS data module).
// Only the fields the welfare domain reads are declared; the data file keeps
// extra documentation fields that no consumer needs at type level.

export type PerkOffer = {
  offerId: string;
  claimCycle: "daily" | "monthly" | "once";
  status?: string;
  label?: string;
  note?: string;
};

export type PerkProvider = {
  id: string;
  name: string;
  provider?: string;
  sortNames?: string[];
  category?: string[];
  badge?: string;
  badgeType?: string;
  tags?: string[];
  description?: string;
  tips?: string;
  officialUrl?: string;
  inviteUrl?: string;
  inviteCode?: string;
  hasInvite?: boolean;
  checkedAt?: string;
  sourceUrl?: string;
  claimCycles?: Array<"daily" | "monthly" | "once">;
  offers?: PerkOffer[];
};

export type PerkCategory = { id: string; label: string };

export declare const PERK_CATEGORIES: PerkCategory[];
export declare const PERK_PROVIDERS: PerkProvider[];
