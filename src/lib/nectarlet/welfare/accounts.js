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
const MAX_ACCOUNTS = 32;

// Platform ids are data, not code: an id only becomes claimable once an adapter
// is registered for it. Keeping the pattern strict stops a name from being used
// as a path, a flag or a shell token anywhere downstream.
const PLATFORM_PATTERN = /^[a-z0-9][a-z0-9-]{1,31}$/;
const ID_PATTERN = /^[a-z0-9]{6,64}$/;

function accountsPath({ home } = {}) {
  return path.join(resolveTrackerPathsSync({ home }).trackerDir, FILENAME);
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

function loadAccounts({ home, file } = {}) {
  const target = file || accountsPath({ home });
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

function saveAccounts(state, { home, file } = {}) {
  const target = file || accountsPath({ home });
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

function addAccount({ platform, label = "", id = randomUUID().replace(/-/g, "").slice(0, 16), now = new Date() } = {}, opts = {}) {
  const candidate = normalizeAccount({ id, platform, label, added_at: now.toISOString() });
  if (!candidate) throw new Error("Invalid welfare account");
  const state = loadAccounts(opts);
  if (state.accounts.some((account) => account.id === candidate.id)) {
    throw new Error("Duplicate welfare account");
  }
  if (state.accounts.length >= MAX_ACCOUNTS) throw new Error("Too many welfare accounts");
  state.accounts.push(candidate);
  saveAccounts(state, opts);
  return candidate;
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

module.exports = {
  FILENAME,
  PLATFORM_PATTERN,
  accountsPath,
  normalizeAccount,
  loadAccounts,
  saveAccounts,
  addAccount,
  removeAccount,
  activeAccounts,
};
