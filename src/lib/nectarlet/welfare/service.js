"use strict";

// Nectarlet's authoritative welfare service. One account book + one event
// ledger serve the home shortcut, the honey guide and the adaptive claim
// runner, so a row registered anywhere is visible everywhere and never counted
// twice. Callers reach it through the local HTTP surface (welfare/http.js) or
// directly in tests; every response includes the full snapshot.

const crypto = require("node:crypto");
const {
  loadAccounts, saveAccounts, normalizeAccount, addAccount, renameAccount, removeAccount,
  findAccountForPlatform, MAX_ACCOUNTS, MAX_PER_PLATFORM,
} = require("./accounts");
const {
  validDay, beijingDay, periodOf, normalizeEntry, importEventId, registrationEventId,
  readLedgerEvents, appendLedgerEvents, isClaimed, projectLedger, CYCLES, CYCLE_SET,
} = require("./ledger");

class WelfareError extends Error {
  constructor(code, status = 400) {
    super(code);
    this.name = "WelfareError";
    this.code = code;
    this.status = status;
  }
}

const TARGET_PATTERN = /^[^\u0000-\u001f\u007f]{1,128}$/;
const MAX_BATCH_ROWS = 200;

function safeText(value, max = 160) {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

function targetIdOf(row) {
  if (!row || typeof row !== "object") return "";
  if (typeof row.targetId === "string") return row.targetId.trim();
  if (typeof row.ledgerId === "string") return row.ledgerId.trim();
  if (typeof row.target === "string") return row.target.trim();
  if (row.target && typeof row.target === "object" && typeof row.target.id === "string") {
    return row.target.id.trim();
  }
  return "";
}

function publicAccount(account) {
  return {
    id: account.id,
    platform: account.platform,
    label: account.label,
    addedAt: account.added_at || new Date(0).toISOString(),
    disabled: account.disabled === true,
  };
}

function createWelfareService({
  trackerDir, home, registry = null, now = () => Date.now(), adapters = null,
} = {}) {
  const opts = trackerDir ? { trackerDir } : { home };
  const adapterList = () => {
    if (Array.isArray(adapters)) return adapters;
    if (registry && typeof registry.list === "function") return registry.list();
    return [];
  };
  const nowMs = () => (typeof now === "function" ? Number(now()) : Date.now());

  function snapshot({ day } = {}) {
    const dayKey = validDay(day) ? day : beijingDay(nowMs());
    const accountsState = loadAccounts(opts);
    const events = readLedgerEvents(opts);
    const projected = projectLedger(events, accountsState.accounts);
    return {
      version: 2,
      day: dayKey,
      accounts: accountsState.accounts.map(publicAccount),
      claims: projected.claims,
      history: projected.history.slice(0, 200),
      adapters: adapterList().map((adapter) => ({
        id: adapter.id, label: adapter.label, officialSupport: adapter.officialSupport || null,
      })),
      generatedAt: new Date(nowMs()).toISOString(),
    };
  }

  // Import a browser-side legacy snapshot (accounts + PerkClaims projection).
  // Accounts merge by id / platform+label; each ledger entry becomes one
  // content-addressed import event, so repeating the same sync never duplicates
  // history and a locally changed entry (e.g. unclaim) still wins on recency.
  function sync({ legacy, day } = {}) {
    const eventsToAppend = [];
    if (legacy && typeof legacy === "object") {
      if (Array.isArray(legacy.accounts) && legacy.accounts.length) {
        const candidates = [];
        for (const raw of legacy.accounts.slice(0, MAX_ACCOUNTS * 2)) {
          if (!raw || typeof raw !== "object") continue;
          const account = normalizeAccount({
            id: raw.id,
            platform: raw.platform,
            label: raw.label,
            added_at: raw.addedAt || raw.added_at || null,
            disabled: raw.disabled === true,
          });
          if (account) candidates.push(account);
        }
        if (candidates.length) {
          const state = loadAccounts(opts);
          let changed = false;
          for (const candidate of candidates) {
            if (state.accounts.some((account) => account.id === candidate.id)) continue;
            if (candidate.label && state.accounts.some((account) => (
              account.platform === candidate.platform && account.label === candidate.label
            ))) continue;
            if (state.accounts.length >= MAX_ACCOUNTS) break;
            if (state.accounts.filter((account) => account.platform === candidate.platform).length >= MAX_PER_PLATFORM) continue;
            state.accounts.push(candidate);
            changed = true;
          }
          if (changed) saveAccounts(state, opts);
        }
      }
      const claims = legacy.claims && typeof legacy.claims === "object" ? legacy.claims : null;
      if (claims) {
        const targets = Object.keys(claims).slice(0, 500);
        for (const target of targets) {
          if (!TARGET_PATTERN.test(target)) continue;
          const row = claims[target];
          if (!row || typeof row !== "object" || Array.isArray(row)) continue;
          for (const cycle of Object.keys(row).slice(0, 8)) {
            if (!CYCLE_SET.has(cycle)) continue;
            const entry = normalizeEntry(row[cycle]);
            if (!entry) continue;
            eventsToAppend.push({
              v: 2,
              kind: "import",
              origin: "legacy_import",
              id: importEventId(target, cycle, entry),
              at: new Date(nowMs()).toISOString(),
              target,
              cycle,
              entry,
            });
          }
        }
      }
    }
    if (eventsToAppend.length) appendLedgerEvents(eventsToAppend, opts);
    return snapshot({ day });
  }

  function registerBatch({ rows, day, opId } = {}) {
    if (!validDay(day)) throw new WelfareError("invalid_day");
    if (!Array.isArray(rows) || rows.length === 0) throw new WelfareError("invalid_rows");
    if (rows.length > MAX_BATCH_ROWS) throw new WelfareError("too_many_rows");
    const dayKey = day;
    const accountsState = loadAccounts(opts);
    const events = readLedgerEvents(opts);
    const eventIds = new Set(events.map((event) => event.id));
    const projected = projectLedger(events, accountsState.accounts);
    const nowIso = new Date(nowMs()).toISOString();
    const pending = [];
    const receipts = [];
    for (const raw of rows) {
      if (!raw || typeof raw !== "object") throw new WelfareError("invalid_row");
      const target = targetIdOf(raw);
      if (!TARGET_PATTERN.test(target)) throw new WelfareError("invalid_target");
      const cycle = typeof raw.cycle === "string" ? raw.cycle : "";
      if (!CYCLE_SET.has(cycle)) throw new WelfareError("invalid_cycle");
      const platform = safeText(raw.platform, 64).toLowerCase();
      if (!platform) throw new WelfareError("invalid_platform");
      const name = safeText(raw.name, 160) || target;
      const key = safeText(raw.key || raw.rowKey, 128) || `${target}:${cycle}`;
      const account = findAccountForPlatform(platform, opts);
      const base = {
        key, name, platform, cycle,
        account: account ? account.label : null,
        accountId: account ? account.id : null,
      };
      const current = projected.claims[target]?.[cycle];
      if (isClaimed(current, cycle, dayKey)) {
        receipts.push({ ...base, status: "already", date: current.last || dayKey });
        continue;
      }
      const eventId = registrationEventId(
        typeof opId === "string" && opId ? `${opId}:${target}:${cycle}` : `${nowIso}:${target}:${cycle}`,
        target, cycle,
      );
      if (!eventIds.has(eventId)) {
        eventIds.add(eventId);
        pending.push({
          v: 2, id: eventId, at: nowIso, kind: "registration", origin: "manual_registration",
          account: account ? account.id : null,
          accountLabel: account ? account.label : null,
          platform, target, rowKey: key, name, cycle, day: dayKey, period: periodOf(cycle, dayKey),
          status: "claimed", credit: null,
        });
      }
      receipts.push({ ...base, status: "claimed", date: dayKey });
    }
    if (pending.length) appendLedgerEvents(pending, opts);
    return { receipts, snapshot: snapshot({ day: dayKey }) };
  }

  function addWelfareAccount({ id, platform, label, addedAt } = {}) {
    const accountId = typeof id === "string" && id.trim()
      ? id.trim()
      : crypto.randomUUID().replace(/-/g, "").slice(0, 16);
    let created;
    try {
      created = addAccount({ id: accountId, platform, label, addedAt }, opts);
    } catch (error) {
      if (/Duplicate/.test(error.message)) throw new WelfareError("duplicate_account", 409);
      if (/Too many/.test(error.message)) throw new WelfareError("account_limit", 409);
      throw new WelfareError("invalid_account");
    }
    return { account: publicAccount(created), snapshot: snapshot() };
  }

  function renameWelfareAccount({ id, label } = {}) {
    const clean = safeText(label, 80);
    if (!clean) throw new WelfareError("invalid_label");
    const updated = renameAccount(id, clean, opts);
    if (!updated) throw new WelfareError("account_not_found", 404);
    return { account: publicAccount(updated), snapshot: snapshot() };
  }

  function removeWelfareAccount({ id } = {}) {
    const removed = removeAccount(id, opts);
    return { removed, snapshot: snapshot() };
  }

  return {
    snapshot, sync, registerBatch,
    addAccount: addWelfareAccount,
    renameAccount: renameWelfareAccount,
    removeAccount: removeWelfareAccount,
  };
}

module.exports = {
  WelfareError,
  createWelfareService,
  CYCLES,
};
