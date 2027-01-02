"use strict";

// Welfare accounts — the owner's per-platform accounts, kept by Nectarlet
// itself. Nothing here is a credential: this file stores only a local id, the
// platform id and a label the owner chose. Any secret an adapter needs must come
// from the platform's own local sign-in under the existing authorization, never
// from this store and never copied around by the app.

const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { resolveTrackerPathsSync } = require("../../tracker-paths");

const FILENAME = "welfare-accounts.json";
const VERSION = 1;
const MAX_ACCOUNTS = 40;
const MAX_PER_PLATFORM = 5;

// Platform ids are data, not code: an id only becomes claimable once an adapter
// is registered for it. Keeping the pattern strict stops a name from being used
// as a path, a flag or a shell token anywhere downstream. Real catalogue ids
// include underscores (e.g. ace_music, today_cn), so those are allowed too.
const PLATFORM_PATTERN = /^[a-z0-9][a-z0-9_-]{1,31}$/;
// Backend-generated ids are 16 hex chars; the browser historically issued
// acc_xxxx ids, which must survive migration unchanged.
const ID_PATTERN = /^(?:acc_[a-z0-9]{4,16}|[a-z0-9]{6,64})$/;

function accountsPath({ home, trackerDir, file } = {}) {
  if (typeof file === "string" && file) return file;
  const dir = typeof trackerDir === "string" && trackerDir
    ? trackerDir
    : resolveTrackerPathsSync({ home }).trackerDir;
  return path.join(dir, FILENAME);
}

function normalizeAccount(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const platform = typeof raw.platform === "string" ? raw.platform.trim().toLowerCase() : "";
  if (!PLATFORM_PATTERN.test(platform)) return null;
  const id = typeof raw.id === "string" ? raw.id.trim().toLowerCase() : "";
  if (!ID_PATTERN.test(id)) return null;
  const label = typeof raw.label === "string" ? raw.label.trim().slice(0, 80) : "";
  return {
    id,
    platform,
    label,
    added_at: typeof raw.added_at === "string" ? raw.added_at : null,
    disabled: raw.disabled === true,
  };
}

function loadAccounts(opts = {}) {
  const target = accountsPath(opts);
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(target, "utf8"));
  } catch {
    // Absent or unreadable: no configured accounts, never an error page.
    return { version: VERSION, accounts: [] };
  }
  const list = Array.isArray(parsed?.accounts) ? parsed.accounts : [];
  const seen = new Set();
  const accounts = [];
  for (const item of list) {
    const account = normalizeAccount(item);
    if (!account || seen.has(account.id)) continue;
    seen.add(account.id);
    accounts.push(account);
    if (accounts.length >= MAX_ACCOUNTS) break;
  }
  return { version: VERSION, accounts };
}

function saveAccounts(state, opts = {}) {
  const target = accountsPath(opts);
  const accounts = Array.isArray(state?.accounts) ? state.accounts.map(normalizeAccount).filter(Boolean) : [];
  const payload = { version: VERSION, accounts: accounts.slice(0, MAX_ACCOUNTS) };
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  const temp = `${target}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temp, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(temp, target);
  } catch (error) {
    try { fs.rmSync(temp, { force: true }); } catch { /* best effort */ }
    throw error;
  }
  return payload;
}

function addAccount({ platform, label = "", id = randomUUID().replace(/-/g, "").slice(0, 16), addedAt = null, now = new Date() } = {}, opts = {}) {
  const added = addedAt && Number.isFinite(Date.parse(addedAt)) ? addedAt : now.toISOString();
  const candidate = normalizeAccount({ id, platform, label, added_at: added });
  if (!candidate) throw new Error("Invalid welfare account");
  const state = loadAccounts(opts);
  if (state.accounts.some((account) => account.id === candidate.id)) {
    throw new Error("Duplicate welfare account");
  }
  if (state.accounts.length >= MAX_ACCOUNTS) throw new Error("Too many welfare accounts");
  if (state.accounts.filter((account) => account.platform === candidate.platform).length >= MAX_PER_PLATFORM) {
    throw new Error("Too many welfare accounts for this platform");
  }
  state.accounts.push(candidate);
  saveAccounts(state, opts);
  return candidate;
}

function renameAccount(id, label, opts = {}) {
  const target = String(id || "").trim().toLowerCase();
  const clean = String(label || "").trim().slice(0, 80);
  if (!ID_PATTERN.test(target) || !clean) return null;
  const state = loadAccounts(opts);
  const index = state.accounts.findIndex((account) => account.id === target);
  if (index < 0) return null;
  state.accounts[index] = { ...state.accounts[index], label: clean };
  saveAccounts(state, opts);
  return state.accounts[index];
}

function removeAccount(id, opts = {}) {
  const target = String(id || "").trim().toLowerCase();
  if (!ID_PATTERN.test(target)) return false;
  const state = loadAccounts(opts);
  const before = state.accounts.length;
  state.accounts = state.accounts.filter((account) => account.id !== target);
  if (state.accounts.length === before) return false;
  saveAccounts(state, opts);
  return true;
}

function activeAccounts(opts = {}) {
  return loadAccounts(opts).accounts.filter((account) => !account.disabled);
}

// Import browser-ledger accounts without duplicating or overwriting the label
// of an account this store already knows.
function upsertAccounts(list, opts = {}) {
  if (!Array.isArray(list) || list.length === 0) return loadAccounts(opts);
  const state = loadAccounts(opts);
  let changed = false;
  for (const raw of list) {
    const candidate = normalizeAccount(raw);
    if (!candidate) continue;
    const byId = state.accounts.find((account) => account.id === candidate.id);
    if (byId) {
      if (!byId.added_at && candidate.added_at) {
        byId.added_at = candidate.added_at;
        changed = true;
      }
      continue;
    }
    if (candidate.label && state.accounts.some((account) => (
      account.platform === candidate.platform && account.label === candidate.label
    ))) continue;
    if (state.accounts.length >= MAX_ACCOUNTS) break;
    state.accounts.push(candidate);
    changed = true;
  }
  if (changed) saveAccounts(state, opts);
  return state;
}

function findAccountForPlatform(platform, opts = {}) {
  const normalized = String(platform || "").trim().toLowerCase();
  return activeAccounts(opts).find((account) => account.platform === normalized) || null;
}

module.exports = {
  FILENAME,
  MAX_ACCOUNTS,
  MAX_PER_PLATFORM,
  PLATFORM_PATTERN,
  ID_PATTERN,
  accountsPath,
  normalizeAccount,
  loadAccounts,
  saveAccounts,
  addAccount,
  renameAccount,
  removeAccount,
  activeAccounts,
  upsertAccounts,
  findAccountForPlatform,
};
