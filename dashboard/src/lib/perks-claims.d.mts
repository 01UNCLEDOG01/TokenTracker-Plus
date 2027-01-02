// Type surface for the perks claim ledger (plain .mjs module).
// The stored payload is intentionally loose (v1→v3 migration chain keeps unknown
// cycles for history), so `PerkClaims` stays an open record here.

export type ClaimCycle = "daily" | "monthly" | "once";
export type PerkClaims = Record<string, Record<string, any>>;

export declare const PERKS_CLAIMS_KEY: string;
export declare function perkClaimsStorageKey(owner?: string | null): string;
export declare function normalizePerkClaims(value: unknown, providers: any): PerkClaims;
export declare function getPerkClaimDay(nowMs?: number): string;
export declare function getPerkClaimCycles(item: any): ClaimCycle[];
export declare function perkOfferTarget(offer: any): any;
export declare function getClaimableOffers(item: any): any[];
export declare function getPerkClaimDate(item: any, claims: PerkClaims, cycle: ClaimCycle, day: string): string | null;
export declare function getPerkClaimStreak(item: any, claims: PerkClaims, cycle: ClaimCycle): number;
export declare function getPerkCycleClaimState(item: any, claims: PerkClaims, cycle: ClaimCycle, day: string):
  { claimed: boolean; count: number; date: string | null };
export declare function isPerkClaimed(item: any, claims: PerkClaims, day: string, category?: string): boolean;
export declare function togglePerkClaim(claims: PerkClaims, item: any, cycle: ClaimCycle, day: string): PerkClaims;
export declare function setPerkClaimDate(claims: PerkClaims, item: any, cycle: ClaimCycle, date: string, today: string): PerkClaims;
