// Synchronisation bridge between the browser ledger (PerkClaims + account book,
// kept in localStorage for instant synchronous rendering and offline use) and
// the authoritative local welfare service backed by welfare-claims.jsonl.
//
// Only the anonymous local workbench scope (`owner === null`) is synchronised:
// signed-in cloud user scopes keep their per-owner browser storage untouched.
// The bridge is inert during unit tests and on hosted deployments.

import { PERK_PROVIDERS } from "../../data/perksData.js";
import {
  PERKS_CLAIMS_KEY, perkClaimsStorageKey, normalizePerkClaims, type PerkClaims,
} from "../../lib/perks-claims.mjs";
import { getLocalApiAuthHeaders } from "../../lib/local-api-auth";
import { ACCOUNTS_KEY } from "./keys";

export type BridgeAccount = {
  id: string;
  platform: string;
  label: string;
  addedAt: string;
  disabled?: boolean;
};

type Snapshot = {
  version: number;
  day?: string;
  accounts?: BridgeAccount[];
  claims?: PerkClaims;
  adapters?: { id: string; label?: string }[];
};

type AccountEntry = { last?: string; count: number; cleared?: string; monthKey?: string; monthCount?: number; updatedAt?: string };

const CYCLES = ["daily", "monthly", "once"] as const;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const MONTH_RE = /^\d{4}-\d{2}$/;
const ID_RE = /^(?:acc_[a-z0-9]{4,16}|[a-z0-9]{6,64})$/;

let started = false;
let inFlight: Promise<void> | null = null;
let timer: ReturnType<typeof setTimeout> | null = null;
let cachedAdapters: { id: string; label?: string }[] = [];
let opChain: Promise<void> = Promise.resolve();

function validDay(value: unknown): value is string {
  return typeof value === "string" && DAY_RE.test(value);
}

function validMonth(value: unknown): value is string {
  return typeof value === "string" && MONTH_RE.test(value);
}

function normalizeEntry(value: unknown): AccountEntry | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const last = validDay(raw.last) ? raw.last : undefined;
  const count = Number.isSafeInteger(raw.count) && (raw.count as number) > 0
    ? raw.count as number : (last ? 1 : 0);
  const cleared = validDay(raw.cleared) ? raw.cleared : undefined;
  const monthKey = validMonth(raw.monthKey) ? raw.monthKey : undefined;
  const monthCount = monthKey && Number.isSafeInteger(raw.monthCount) && (raw.monthCount as number) > 0
    ? raw.monthCount as number : (monthKey ? 1 : undefined);
  const updatedAt = typeof raw.updatedAt === "string" && Number.isFinite(Date.parse(raw.updatedAt))
    ? raw.updatedAt : undefined;
  if (!last && count === 0) return null;
  const entry: AccountEntry = last ? { last, count } : { count };
  if (cleared) entry.cleared = cleared;
  if (monthKey) { entry.monthKey = monthKey; entry.monthCount = monthCount; }
  if (updatedAt) entry.updatedAt = updatedAt;
  return entry;
}

// Monotonic merge mirroring the backend projection: counts and dates only move
// forward; the side with the newer operation timestamp decides the clear mark;
// a fresher month wins.
export function mergeEntry(current: unknown, incoming: unknown): AccountEntry | null {
  const cur = normalizeEntry(current);
  const inc = normalizeEntry(incoming);
  if (!cur) return inc;
  if (!inc) return cur;
  const count = Math.max(cur.count || 0, inc.count || 0);
  const last = cur.last && inc.last ? (cur.last > inc.last ? cur.last : inc.last) : (cur.last || inc.last);
  let monthKey: string | undefined;
  let monthCount: number | undefined;
  if (cur.monthKey && inc.monthKey) {
    if (cur.monthKey === inc.monthKey) {
      monthKey = cur.monthKey;
      monthCount = Math.max(cur.monthCount || 1, inc.monthCount || 1);
    } else {
      const winner = cur.monthKey > inc.monthKey ? cur : inc;
      monthKey = winner.monthKey;
      monthCount = winner.monthCount || 1;
    }
  } else if (cur.monthKey || inc.monthKey) {
    const winner = cur.monthKey ? cur : inc;
    monthKey = winner.monthKey;
    monthCount = winner.monthCount || 1;
  }
  const curAt = cur.updatedAt || "";
  const incAt = inc.updatedAt || "";
  let cleared: string | undefined;
  if (curAt && incAt && curAt !== incAt) cleared = incAt > curAt ? inc.cleared : cur.cleared;
  else if (curAt || incAt) cleared = curAt ? cur.cleared : inc.cleared;
  else {
    const candidate = cur.cleared && inc.cleared
      ? (cur.cleared > inc.cleared ? cur.cleared : inc.cleared)
      : (cur.cleared || inc.cleared);
    cleared = candidate && (!last || candidate >= last) ? candidate : undefined;
  }
  const updatedAt = curAt && incAt ? (curAt > incAt ? curAt : incAt) : (curAt || incAt);
  const merged: AccountEntry = last ? { last, count } : { count };
  if (cleared) merged.cleared = cleared;
  if (monthKey) { merged.monthKey = monthKey; merged.monthCount = monthCount; }
  if (updatedAt) merged.updatedAt = updatedAt;
  return merged;
}

function mergeClaims(local: PerkClaims, remote: PerkClaims): PerkClaims {
  const out: Record<string, Record<string, AccountEntry>> = {};
  const targets = new Set([...Object.keys(local || {}), ...Object.keys(remote || {})]);
  for (const target of targets) {
    const cycles = new Set([...Object.keys((local as any)?.[target] || {}), ...Object.keys((remote as any)?.[target] || {})]);
    const row: Record<string, AccountEntry> = {};
    for (const cycle of CYCLES) {
      if (!cycles.has(cycle)) continue;
      const merged = mergeEntry((local as any)?.[target]?.[cycle], (remote as any)?.[target]?.[cycle]);
      if (merged) row[cycle] = merged;
    }
    if (Object.keys(row).length) out[target] = row;
  }
  return out as PerkClaims;
}

function mergeAccounts(local: BridgeAccount[], remote: BridgeAccount[]): BridgeAccount[] {
  const byId = new Map<string, BridgeAccount>();
  for (const account of [...local, ...remote]) {
    if (!account || typeof account !== "object") continue;
    const id = typeof account.id === "string" ? account.id.trim().toLowerCase() : "";
    const platform = typeof account.platform === "string" ? account.platform.trim().toLowerCase() : "";
    const label = typeof account.label === "string" ? account.label.trim() : "";
    if (!ID_RE.test(id) || !platform || !label) continue;
    const addedAt = typeof account.addedAt === "string" && Number.isFinite(Date.parse(account.addedAt))
      ? account.addedAt : new Date(0).toISOString();
    const existing = byId.get(id);
    if (existing) {
      // Remote is merged second and therefore wins on label/timestamp.
      byId.set(id, { ...existing, ...account, id, platform, label, addedAt });
    } else {
      byId.set(id, { id, platform, label, addedAt });
    }
  }
  return [...byId.values()];
}

export function welfareBridgeEnabled(): boolean {
  if (typeof window === "undefined") return false;
  try {
    if ((import.meta as any).env?.MODE === "test") return false;
    if (typeof fetch !== "function") return false;
    return window.location.protocol === "http:"
      && ["127.0.0.1", "localhost"].includes(window.location.hostname);
  } catch {
    return false;
  }
}

/** Adapter ids reported by the authoritative service (empty until one is registered). */
export function supportedAdapters(): { id: string; label?: string }[] {
  return cachedAdapters;
}

function readLocalClaims(): PerkClaims {
  try {
    const raw = window.localStorage.getItem(perkClaimsStorageKey(null))
      ?? window.localStorage.getItem(PERKS_CLAIMS_KEY);
    if (!raw) return {};
    return normalizePerkClaims(JSON.parse(raw), PERK_PROVIDERS) || {};
  } catch {
    return {};
  }
}

function readLocalAccounts(): BridgeAccount[] {
  try {
    const raw = window.localStorage.getItem(ACCOUNTS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.map((account: any) => ({
      id: typeof account?.id === "string" ? account.id : "",
      platform: typeof account?.platform === "string" ? account.platform : "",
      label: typeof account?.label === "string" ? account.label : "",
      addedAt: typeof account?.addedAt === "string" ? account.addedAt : new Date(0).toISOString(),
    })).filter((account) => ID_RE.test(account.id) && account.platform && account.label);
  } catch {
    return [];
  }
}

function writeLocalClaims(claims: PerkClaims) {
  try {
    const payload = JSON.stringify({ schema: 3, providers: claims });
    window.localStorage.setItem(perkClaimsStorageKey(null), payload);
    window.localStorage.setItem(PERKS_CLAIMS_KEY, payload);
  } catch { /* storage unavailable: keep the in-memory view */ }
}

function writeLocalAccounts(accounts: BridgeAccount[]) {
  try {
    window.localStorage.setItem(ACCOUNTS_KEY, JSON.stringify(accounts.map(({ id, platform, label, addedAt }) => ({
      id, platform, label, addedAt,
    }))));
  } catch { /* ignore */ }
}

async function serviceFetch(path: string, init?: RequestInit) {
  return fetch(`${window.location.origin}${path}`, { cache: "no-store", ...init });
}

async function postWelfare(body: Record<string, unknown>) {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "x-nectarlet-action": "welfare",
    ...(await getLocalApiAuthHeaders()),
  };
  const response = await serviceFetch("/functions/tokentracker-welfare", {
    method: "POST", headers, body: JSON.stringify(body),
  });
  const payload = await response.json().catch(() => null);
  return response.ok ? payload : null;
}

async function runSync(): Promise<void> {
  if (!welfareBridgeEnabled()) return;
  let snapshot: Snapshot | null = null;
  try {
    const response = await serviceFetch("/functions/tokentracker-welfare", { headers: { Accept: "application/json" } });
    if (!response.ok) return;
    snapshot = await response.json() as Snapshot;
  } catch {
    return;
  }
  if (!snapshot || snapshot.version !== 2) return;
  const localClaims = readLocalClaims();
  const localAccounts = readLocalAccounts();
  const mergedClaims = mergeClaims(localClaims, (snapshot.claims || {}) as PerkClaims);
  const mergedAccounts = mergeAccounts(localAccounts, snapshot.accounts || []);
  writeLocalClaims(mergedClaims);
  writeLocalAccounts(mergedAccounts);
  try {
    const result = await postWelfare({
      action: "sync",
      legacy: { accounts: mergedAccounts, claims: mergedClaims },
    });
    const canonical = result?.snapshot as Snapshot | undefined;
    if (canonical?.version === 2) {
      cachedAdapters = Array.isArray(canonical.adapters) ? canonical.adapters : [];
      const finalClaims = mergeClaims(mergedClaims, (canonical.claims || {}) as PerkClaims);
      const finalAccounts = mergeAccounts(mergedAccounts, canonical.accounts || []);
      writeLocalClaims(finalClaims);
      writeLocalAccounts(finalAccounts);
    }
  } catch { /* local cache stays usable offline; the next sync reconciles */ }
  window.dispatchEvent(new CustomEvent("nectarlet:welfare-sync", { detail: { adapters: cachedAdapters } }));
}

export function syncWelfare(): Promise<void> {
  if (!welfareBridgeEnabled()) return Promise.resolve();
  if (inFlight) return inFlight;
  inFlight = runSync().finally(() => { inFlight = null; });
  return inFlight;
}

function scheduleSync(delayMs = 80) {
  if (!welfareBridgeEnabled()) return;
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => { timer = null; void syncWelfare(); }, delayMs);
}

export function startWelfareBridge() {
  if (started || !welfareBridgeEnabled()) return;
  started = true;
  scheduleSync(0);
}

/** Called after a local ledger write; pushes the merged snapshot to the service. */
export function notifyWelfareLedgerChanged(owner: string | null = null) {
  if (owner) return;
  scheduleSync();
}

export type RegisteredRow = {
  key: string; name: string; platform: string; cycle: string; ledgerId?: string; rowKey?: string;
};

/**
 * Report the rows a manual batch registration just claimed. The service records
 * them as explicit registration events (with the platform's account identity and
 * cycle/period) so history, receipts and dedupe stay server-authoritative; a
 * follow-up sync reconciles the local projection. Only the ownerless local
 * workbench scope is sent.
 */
export function notifyBatchRegistered(
  rows: RegisteredRow[], day: string, owner: string | null = null,
) {
  if (owner || !welfareBridgeEnabled() || !Array.isArray(rows) || rows.length === 0) return;
  const opId = `op-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  const payloadRows = rows.map((row) => ({
    key: row.key, name: row.name, platform: row.platform, cycle: row.cycle,
    ledgerId: row.ledgerId || row.key, rowKey: row.rowKey || row.key,
  }));
  opChain = opChain.then(async () => {
    try {
      await postWelfare({ action: "register", day, opId, rows: payloadRows });
    } catch { /* the following sync imports the local projection instead */ }
    await syncWelfare();
  }).catch(() => {});
}

type AccountOp =
  | { action: "account_add"; id: string; platform: string; label: string; addedAt: string }
  | { action: "account_rename"; id: string; label: string }
  | { action: "account_remove"; id: string };

/** Called after writeAccounts(): mirrors the diff to the service, then syncs. */
export function notifyAccountChanges(before: BridgeAccount[], after: BridgeAccount[], owner: string | null = null) {
  if (owner || !welfareBridgeEnabled()) return;
  const beforeById = new Map(before.map((account) => [account.id, account]));
  const afterById = new Map(after.map((account) => [account.id, account]));
  const ops: AccountOp[] = [];
  for (const [id] of beforeById) {
    if (!afterById.has(id)) ops.push({ action: "account_remove", id });
  }
  for (const [id, account] of afterById) {
    const previous = beforeById.get(id);
    if (!previous) {
      ops.push({ action: "account_add", id, platform: account.platform, label: account.label, addedAt: account.addedAt });
    } else if (previous.label !== account.label) {
      ops.push({ action: "account_rename", id, label: account.label });
    }
  }
  if (!ops.length) return;
  opChain = opChain.then(async () => {
    for (const op of ops) {
      try { await postWelfare(op); } catch { /* next sync reconciles */ }
    }
    await syncWelfare();
  }).catch(() => {});
}
