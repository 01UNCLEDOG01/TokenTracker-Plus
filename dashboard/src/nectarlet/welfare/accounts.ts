// Nectarlet welfare — 账户管理.
//
// The account book records which platforms the owner holds an account on, under
// a name the owner recognises, so every claim receipt can say which account it
// belongs to. It deliberately has no credential field: no password, token,
// cookie, phone number or e-mail ever reaches this store, and the normaliser
// drops any field that is not one of the four below.
//
// The browser copy is a synchronous cache of the authoritative local welfare
// service (`/functions/tokentracker-welfare`); writes mirror their diff to the
// service through the bridge.

import { platformsOf } from "./catalog";
import { ACCOUNTS_KEY } from "./keys";
import { notifyAccountChanges, startWelfareBridge } from "./bridge";

export { ACCOUNTS_KEY };

export type WelfareAccount = {
  id: string;
  platform: string;
  label: string;
  addedAt: string;
};

export const LABEL_MAX = 40;
export const MAX_ACCOUNTS = 40;
export const MAX_PER_PLATFORM = 5;

const FIELDS = ["id", "platform", "label", "addedAt"] as const;
const ID_PATTERN = /^(?:acc_[a-z0-9]{4,16}|[a-z0-9]{6,64})$/;

export function accountsStorageKey(owner: string | null = null): string {
  return owner ? `${ACCOUNTS_KEY}::${owner}` : ACCOUNTS_KEY;
}

function clone(account: WelfareAccount): WelfareAccount {
  return { id: account.id, platform: account.platform, label: account.label, addedAt: account.addedAt };
}

/** Keep only well-formed rows on a known platform, and only the declared fields. */
export function normalizeAccounts(value: unknown, platforms: string[] = platformsOf()): WelfareAccount[] {
  if (!Array.isArray(value)) return [];
  const known = new Set(platforms);
  const seen = new Set<string>();
  const out: WelfareAccount[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const row = raw as Record<string, unknown>;
    const id = typeof row.id === "string" ? row.id.trim().toLowerCase() : "";
    const platform = typeof row.platform === "string" ? row.platform.trim().toLowerCase() : "";
    const label = typeof row.label === "string" ? row.label.trim() : "";
    if (!ID_PATTERN.test(id) || seen.has(id) || !known.has(platform) || !label || label.length > LABEL_MAX) continue;
    const addedAt = typeof row.addedAt === "string" && Number.isFinite(Date.parse(row.addedAt))
      ? row.addedAt : new Date(0).toISOString();
    seen.add(id);
    out.push(clone({ id, platform, label, addedAt }));
    if (out.length >= MAX_ACCOUNTS) break;
  }
  return out;
}

function readRawAccounts(owner: string | null, platforms: string[]): WelfareAccount[] {
  try {
    const raw = typeof window !== "undefined" ? window.localStorage.getItem(accountsStorageKey(owner)) : null;
    return raw == null ? [] : normalizeAccounts(JSON.parse(raw), platforms);
  } catch {
    return [];
  }
}

export function readAccounts(owner: string | null = null, platforms: string[] = platformsOf()): WelfareAccount[] {
  return readRawAccounts(owner, platforms);
}

export function writeAccounts(owner: string | null, list: WelfareAccount[],
  platforms: string[] = platformsOf()): WelfareAccount[] {
  const before = readRawAccounts(owner, platforms);
  const safe = normalizeAccounts(list, platforms);
  try {
    if (typeof window !== "undefined") {
      window.localStorage.setItem(accountsStorageKey(owner), JSON.stringify(safe));
    }
  } catch { /* a full or blocked store must not break the page */ }
  notifyAccountChanges(before, safe, owner);
  return safe;
}

export type AccountProblem = "platform" | "label" | "limit";

function nextId(taken: Set<string>, seed: number): string {
  let n = seed;
  for (let i = 0; i < 64; i += 1) {
    const id = "acc_" + (n + i).toString(36).padStart(4, "0").slice(-8);
    if (!taken.has(id)) return id;
  }
  return "acc_" + Math.random().toString(36).slice(2, 10);
}

export function addAccount(list: WelfareAccount[], input: { platform: string; label: string },
  platforms: string[] = platformsOf(), now: number = Date.now()):
  { list: WelfareAccount[]; error?: AccountProblem } {
  const platform = String(input.platform || "").trim().toLowerCase();
  const label = String(input.label || "").trim();
  if (!platforms.includes(platform)) return { list, error: "platform" };
  if (!label || label.length > LABEL_MAX) return { list, error: "label" };
  if (list.length >= MAX_ACCOUNTS) return { list, error: "limit" };
  if (list.filter((account) => account.platform === platform).length >= MAX_PER_PLATFORM) {
    return { list, error: "limit" };
  }
  const taken = new Set(list.map((account) => account.id));
  const next = clone({ id: nextId(taken, now), platform, label, addedAt: new Date(now).toISOString() });
  return { list: [...list, next] };
}

export function renameAccount(list: WelfareAccount[], id: string, label: string):
  { list: WelfareAccount[]; error?: AccountProblem } {
  const clean = String(label || "").trim();
  if (!clean || clean.length > LABEL_MAX) return { list, error: "label" };
  if (!list.some((account) => account.id === id)) return { list, error: "label" };
  return { list: list.map((account) => account.id === id ? { ...account, label: clean } : account) };
}

export function removeAccount(list: WelfareAccount[], id: string): WelfareAccount[] {
  return list.filter((account) => account.id !== id);
}

/** Name shown on a receipt for this platform, or null when the owner kept no account there. */
export function accountLabel(list: WelfareAccount[], platform: string): string | null {
  return list.find((account) => account.platform === platform)?.label ?? null;
}

/** Account that owns a platform's receipt (first match, same rule as accountLabel). */
export function accountFor(list: WelfareAccount[], platform: string): WelfareAccount | null {
  return list.find((account) => account.platform === platform) ?? null;
}

export function declaredFields(): readonly string[] {
  return FIELDS;
}

startWelfareBridge();
