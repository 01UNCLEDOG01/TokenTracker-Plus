// Type surface for the perks album helpers (plain JS module).
// Only the claim-ledger accessors are declared; the album view code imports the
// rest of the module from .jsx files that do not need types.

import type { PerkClaims } from "../../lib/perks-claims.mjs";

export declare function readPerksClaims(owner?: string | null): PerkClaims;
export declare function writePerksClaims(claims: PerkClaims, owner?: string | null): void;
export declare function readPerkBackfill(): Record<string, string>;
