// Nectarlet welfare — 领取 (one-click / batch / receipts / history).
//
// One shared mechanism serves both surfaces: the shortcut on 总览 and the
// standalone 寻蜜指南 call exactly these functions, on one ledger, so a row
// registered in one place is already registered in the other. The ledger is the
// PerkClaims projection of the authoritative local welfare service (see
// bridge.ts); the browser copy is kept only as a synchronous cache and for
// compatibility with existing local registrations.
//
// Honesty rules:
// - Nectarlet never signs in to a provider and never claims on the owner's
//   behalf. Registering a row records "the owner says they claimed it", which is
//   the only thing a purely local ledger can know.
// - A row is only ever "claimed" or "already"; a failure is not invented because
//   no provider call is made. Nothing here retries in the background.
// - Daily rows reset by the Beijing calendar day, monthly rows by month, one-off
//   rows never — the cycle semantics of perks-claims are reused, not re-derived.
// - Automatic claiming by a platform adapter is a separate capability; a manual
//   registration is never presented as an automatic claim.

import {
  getPerkCycleClaimState, togglePerkClaim, type PerkClaims,
} from "../../lib/perks-claims.mjs";
import { guideRowsOf, type ClaimCycle, type GuideRow } from "./catalog";
import { accountFor, accountLabel, type WelfareAccount } from "./accounts";
import { notifyBatchRegistered, startWelfareBridge, supportedAdapters } from "./bridge";
import { AUTO_CLAIM_ADAPTERS } from "./autoadapters";

export type ReceiptStatus = "claimed" | "already";

export type Receipt = {
  key: string;
  name: string;
  platform: string;
  cycle: ClaimCycle;
  /** Account name the owner gave this platform, or null when none was recorded. */
  account: string | null;
  /** Account id behind that name, for per-account history and receipts. */
  accountId?: string | null;
  status: ReceiptStatus;
  date: string;
};

export type HistoryRow = {
  key: string;
  name: string;
  platform: string;
  cycle: ClaimCycle;
  account: string | null;
  accountId?: string | null;
  date: string;
  count: number;
};

export function claimDateOf(row: GuideRow, claims: PerkClaims, day: string): string | null {
  return getPerkCycleClaimState(row.target, claims, row.cycle, day).date;
}

function autoAdapterIds(): readonly string[] {
  const live = supportedAdapters().map((adapter) => adapter.id);
  return live.length ? live : AUTO_CLAIM_ADAPTERS;
}

export type Breakdown = {
  open: number; done: number; auto: number; manual: number;
};

/**
 * `auto` counts open rows whose platform has a registered adapter in the
 * authoritative service; everything else is a manual registration. With no
 * adapters registered this is 0, so the shortcut can never advertise the whole
 * catalogue as auto-claimable.
 */
export function breakdown(rows: GuideRow[], claims: PerkClaims, day: string): Breakdown {
  const { open, done } = summary(rows, claims, day);
  const autoIds = autoAdapterIds();
  const auto = autoIds.length ? openRows(rows, claims, day)
    .filter((row) => autoIds.includes(row.platform)).length : 0;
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
export function batchRegister({ rows, claims, day, accounts = [], owner = null }: {
  rows: GuideRow[]; claims: PerkClaims; day: string; accounts?: WelfareAccount[];
  owner?: string | null;
}): { claims: PerkClaims; receipts: Receipt[]; changed: number } {
  let next = claims;
  let changed = 0;
  const receipts: Receipt[] = [];
  const registered: GuideRow[] = [];
  for (const row of rows) {
    const existing = claimDateOf(row, next, day);
    const account = accountFor(accounts, row.platform);
    const base = { key: row.key, name: row.name, platform: row.platform, cycle: row.cycle,
      account: accountLabel(accounts, row.platform), accountId: account ? account.id : null };
    if (existing) {
      receipts.push({ ...base, status: "already", date: existing });
      continue;
    }
    next = togglePerkClaim(next, row.target, row.cycle, day);
    changed += 1;
    registered.push(row);
    receipts.push({ ...base, status: "claimed", date: day });
  }
  if (registered.length) notifyBatchRegistered(registered, day, owner);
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
    const owner = accountFor(accounts, row.platform);
    out.push({ key: row.key, name: row.name, platform: row.platform, cycle: row.cycle,
      account: accountLabel(accounts, row.platform), accountId: owner ? owner.id : null,
      date: state.date, count: state.count });
  }
  return out.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : a.name.localeCompare(b.name)))
    .slice(0, limit);
}

startWelfareBridge();
