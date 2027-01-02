// Nectarlet welfare — 领取 (one-click / batch / receipts / history).
//
// One shared mechanism serves both surfaces: the shortcut on 总览 and the
// standalone 寻蜜指南 call exactly these functions, on the same ledger, so a row
// registered in one place is already registered in the other.
//
// Honesty rules:
// - Nectarlet never signs in to a provider and never claims on the owner's
//   behalf. Registering a row records "the owner says they claimed it", which is
//   the only thing a purely local ledger can know.
// - A row is only ever "claimed" or "already"; a failure is not invented because
//   no provider call is made. Nothing here retries in the background.
// - Daily rows reset by the Beijing calendar day, monthly rows by month, one-off
//   rows never — the cycle semantics of perks-claims are reused, not re-derived.

import {
  getPerkCycleClaimState, togglePerkClaim, type PerkClaims,
} from "../../lib/perks-claims.mjs";
import { guideRowsOf, type ClaimCycle, type GuideRow } from "./catalog";
import { accountLabel, type WelfareAccount } from "./accounts";

export type ReceiptStatus = "claimed" | "already";

export type Receipt = {
  key: string;
  name: string;
  platform: string;
  cycle: ClaimCycle;
  /** Account name the owner gave this platform, or null when none was recorded. */
  account: string | null;
  status: ReceiptStatus;
  date: string;
};

export type HistoryRow = {
  key: string;
  name: string;
  platform: string;
  cycle: ClaimCycle;
  account: string | null;
  date: string;
  count: number;
};

export function claimDateOf(row: GuideRow, claims: PerkClaims, day: string): string | null {
  return getPerkCycleClaimState(row.target, claims, row.cycle, day).date;
}

/**
 * How many rows the product can actually claim on its own.
 *
 * Zero today on purpose: no platform offers a claim interface this product is
 * allowed to call, and the Windows engine registers no adapters either. Rows are
 * therefore "manual" — the owner claims on the platform and registers it here.
 * The moment an adapter ships, this count comes from the adapter registry rather
 * than from the size of the catalogue, so the shortcut can never advertise the
 * whole catalogue as one-click claimable.
 */
export const AUTO_CLAIM_ADAPTERS: readonly string[] = [];

export type Breakdown = {
  open: number; done: number; auto: number; manual: number;
};

export function breakdown(rows: GuideRow[], claims: PerkClaims, day: string): Breakdown {
  const { open, done } = summary(rows, claims, day);
  const auto = AUTO_CLAIM_ADAPTERS.length ? openRows(rows, claims, day)
    .filter((row) => AUTO_CLAIM_ADAPTERS.includes(row.platform)).length : 0;
  return { open, done, auto, manual: open - auto };
}

export function summary(rows: GuideRow[], claims: PerkClaims, day: string): { open: number; done: number } {
  let open = 0;
  let done = 0;
  for (const row of rows) {
    if (claimDateOf(row, claims, day)) done += 1;
    else open += 1;
  }
  return { open, done };
}

/** Rows the owner can still register in this cycle, in catalogue order. */
export function openRows(rows: GuideRow[], claims: PerkClaims, day: string): GuideRow[] {
  return rows.filter((row) => !claimDateOf(row, claims, day));
}

/**
 * Register every open row for this cycle.
 *
 * Returns the new ledger plus one receipt per row, so the caller can show a
 * per-account result instead of a single opaque "done".
 */
export function batchRegister({ rows, claims, day, accounts = [] }: {
  rows: GuideRow[]; claims: PerkClaims; day: string; accounts?: WelfareAccount[];
}): { claims: PerkClaims; receipts: Receipt[]; changed: number } {
  let next = claims;
  let changed = 0;
  const receipts: Receipt[] = [];
  for (const row of rows) {
    const existing = claimDateOf(row, next, day);
    const base = { key: row.key, name: row.name, platform: row.platform, cycle: row.cycle,
      account: accountLabel(accounts, row.platform) };
    if (existing) {
      receipts.push({ ...base, status: "already", date: existing });
      continue;
    }
    next = togglePerkClaim(next, row.target, row.cycle, day);
    changed += 1;
    receipts.push({ ...base, status: "claimed", date: day });
  }
  return { claims: next, receipts, changed };
}

/** Most recent registrations first, one row per ledger entry. */
export function historyForDay({ rows, claims, accounts = [], day, limit = 20 }: {
  rows: GuideRow[]; claims: PerkClaims; accounts?: WelfareAccount[]; day: string; limit?: number;
}): HistoryRow[] {
  const out: HistoryRow[] = [];
  for (const row of rows) {
    const state = getPerkCycleClaimState(row.target, claims, row.cycle, day);
    if (!state.date) continue;
    out.push({ key: row.key, name: row.name, platform: row.platform, cycle: row.cycle,
      account: accountLabel(accounts, row.platform), date: state.date, count: state.count });
  }
  return out.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : a.name.localeCompare(b.name)))
    .slice(0, limit);
}
