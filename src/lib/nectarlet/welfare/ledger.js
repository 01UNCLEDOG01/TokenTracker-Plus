"use strict";

// Unified welfare ledger — one append-only event log for every claim fact:
//   * manual registrations made in the home shortcut / honey guide,
//   * legacy browser-ledger snapshots imported on first sync,
//   * adapter claim attempts recorded by the autonomous claim runner.
//
// The file keeps its historical name (`welfare-claims.jsonl`) so older claims
// and cooldown seeding survive the upgrade. Legacy lines (at/account/platform/
// status/credit) stay readable; every new line carries `v: 2` and an explicit
// `kind`. The browser's PerkClaims-shaped ledger is a projection of this log,
// never a second source of truth.

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { resolveTrackerPathsSync } = require("../../tracker-paths");

const LEDGER_FILENAME = "welfare-claims.jsonl";
const LEDGER_VERSION = 2;
const LEDGER_MAX_BYTES = 1 << 20;
const LEDGER_MAX_EVENTS = 2000;

const CYCLES = Object.freeze(["daily", "monthly", "once"]);
const CYCLE_SET = new Set(CYCLES);
const CLAIM_STATUSES = new Set([
  "claimed", "already", "ineligible", "inactive", "captcha", "action_required",
  "unsupported", "cooldown", "failed",
]);
const EVENT_KINDS = new Set(["registration", "clear", "claim", "import"]);
const EVENT_ORIGINS = new Set(["manual_registration", "adapter", "legacy_import"]);

const TARGET_PATTERN = /^[^\u0000-\u001f\u007f]{1,128}$/;
const ID_PATTERN = /^[a-zA-Z0-9_.:-]{1,80}$/;

function ledgerPath({ home, trackerDir, file } = {}) {
  if (typeof file === "string" && file) return file;
  const dir = typeof trackerDir === "string" && trackerDir
    ? trackerDir
    : resolveTrackerPathsSync({ home }).trackerDir;
  return path.join(dir, LEDGER_FILENAME);
}

function validDay(value) {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)
    && new Date(Date.parse(`${value}T00:00:00Z`)).toISOString().slice(0, 10) === value;
}

function beijingDay(nowMs = Date.now()) {
  return new Date(nowMs + 8 * 3_600_000).toISOString().slice(0, 10);
}

function validMonth(value) {
  return typeof value === "string" && /^\d{4}-\d{2}$/.test(value);
}

function periodOf(cycle, day) {
  if (cycle === "daily") return day;
  if (cycle === "monthly") return day.slice(0, 7);
  return "once";
}

function hashParts(parts) {
  return crypto.createHash("sha1").update(JSON.stringify(parts)).digest("hex").slice(0, 24);
}

/** Deterministic id so a retried client operation is written exactly once. */
function registrationEventId(opId, target, cycle) {
  return "reg_" + hashParts(["reg", String(opId || ""), String(target || ""), String(cycle || "")]);
}

function importEventId(target, cycle, entry) {
  return "imp_" + hashParts(["import", String(target || ""), String(cycle || ""), normalizeEntry(entry)]);
}

function clearEventId(target, cycle, day, at) {
  return "clr_" + hashParts(["clear", String(target || ""), String(cycle || ""), String(day || ""), String(at || "")]);
}

function normalizeEntry(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const last = validDay(value.last) ? value.last : undefined;
  const count = Number.isSafeInteger(value.count) && value.count > 0
    ? value.count : (last ? 1 : 0);
  const cleared = validDay(value.cleared) ? value.cleared : undefined;
  const monthKey = validMonth(value.monthKey) ? value.monthKey : undefined;
  const monthCount = monthKey && Number.isSafeInteger(value.monthCount) && value.monthCount > 0
    ? value.monthCount : (monthKey ? 1 : undefined);
  const updatedAt = typeof value.updatedAt === "string" && Number.isFinite(Date.parse(value.updatedAt))
    ? value.updatedAt : undefined;
  if (!last && count === 0) return null;
  const entry = last ? { last, count } : { count };
  if (cleared) entry.cleared = cleared;
  if (monthKey) { entry.monthKey = monthKey; entry.monthCount = monthCount; }
  if (updatedAt) entry.updatedAt = updatedAt;
  return entry;
}

function text(value, max = 160) {
  return typeof value === "string" ? value.trim().slice(0, max) : null;
}

function sanitizeCredit(value) {
  return Number.isFinite(value) && value > 0 ? value : null;
}

function normalizeEvent(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  if (raw.v === 2) {
    const kind = typeof raw.kind === "string" && EVENT_KINDS.has(raw.kind) ? raw.kind : null;
    if (!kind) return null;
    const at = typeof raw.at === "string" && Number.isFinite(Date.parse(raw.at)) ? raw.at : null;
    if (!at) return null;
    const origin = typeof raw.origin === "string" && EVENT_ORIGINS.has(raw.origin) ? raw.origin : null;
    const event = {
      v: 2,
      id: typeof raw.id === "string" && ID_PATTERN.test(raw.id) ? raw.id : "ev_" + hashParts([raw]),
      at,
      kind,
      origin,
      account: typeof raw.account === "string" && raw.account ? raw.account : null,
      accountLabel: text(raw.accountLabel, 80),
      platform: text(raw.platform, 64),
      target: typeof raw.target === "string" && TARGET_PATTERN.test(raw.target) ? raw.target : null,
      rowKey: text(raw.rowKey, 128),
      name: text(raw.name, 160),
      cycle: typeof raw.cycle === "string" && CYCLE_SET.has(raw.cycle) ? raw.cycle : null,
      day: validDay(raw.day) ? raw.day : null,
      period: null,
      status: typeof raw.status === "string" ? raw.status.slice(0, 40) : null,
      credit: sanitizeCredit(Number(raw.credit)),
      entry: kind === "import" ? normalizeEntry(raw.entry) : null,
    };
    if (event.day && event.cycle) event.period = periodOf(event.cycle, event.day);
    if (kind === "import" && (!event.target || !event.cycle || !event.entry)) return null;
    return event;
  }
  // Legacy claim attempt line: { at, account, platform, status, credit }.
  const at = typeof raw.at === "string" && Number.isFinite(Date.parse(raw.at)) ? raw.at : null;
  const account = text(raw.account, 80);
  const platform = text(raw.platform, 64);
  const status = text(raw.status, 40);
  if (!at || !account || !platform || !status || !CLAIM_STATUSES.has(status)) return null;
  return {
    v: 2, id: "leg_" + hashParts([at, account, platform, status, raw.credit ?? null]),
    at, kind: "claim", origin: "adapter", legacy: true,
    account, accountLabel: null, platform, target: null, rowKey: null, name: null,
    cycle: null, day: null, period: null, status, credit: sanitizeCredit(Number(raw.credit)), entry: null,
  };
}

function readLedgerEvents(opts = {}) {
  const target = ledgerPath(opts);
  let raw;
  try { raw = fs.readFileSync(target, "utf8"); } catch { return []; }
  const events = [];
  const seen = new Set();
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed;
    try { parsed = JSON.parse(trimmed); } catch { continue; }
    const event = normalizeEvent(parsed);
    if (!event || seen.has(event.id)) continue;
    seen.add(event.id);
    events.push(event);
  }
  return events;
}

function appendLedgerEvents(events, opts = {}) {
  if (!Array.isArray(events) || events.length === 0) return [];
  const existing = readLedgerEvents(opts);
  const seen = new Set(existing.map((event) => event.id));
  const accepted = [];
  for (const raw of events) {
    const event = normalizeEvent(raw);
    if (!event || seen.has(event.id)) continue;
    seen.add(event.id);
    accepted.push(event);
  }
  if (!accepted.length) return [];
  const target = ledgerPath(opts);
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  fs.appendFileSync(target, accepted.map((event) => JSON.stringify(event)).join("\n") + "\n", { mode: 0o600 });
  try {
    if (fs.statSync(target).size > LEDGER_MAX_BYTES) {
      const all = readLedgerEvents(opts);
      const kept = all.slice(-LEDGER_MAX_EVENTS);
      const temp = `${target}.${process.pid}.tmp`;
      fs.writeFileSync(temp, kept.map((event) => JSON.stringify(event)).join("\n") + "\n", { mode: 0o600 });
      fs.renameSync(temp, target);
    }
  } catch { /* compaction is housekeeping, never a failed write */ }
  return accepted;
}

function isClaimed(entry, cycle, day) {
  if (!entry) return false;
  const cleared = entry.cleared;
  if (cleared === day) return false;
  if (cycle === "monthly" && cleared && cleared.slice(0, 7) === day.slice(0, 7)) return false;
  const last = entry.last;
  if (!validDay(last) || last > day) return false;
  if (cycle === "daily" && last !== day) return false;
  if (cycle === "monthly" && last.slice(0, 7) !== day.slice(0, 7)) return false;
  return true;
}

function mergeEntries(current, incoming) {
  if (!current) return normalizeEntry(incoming);
  if (!incoming) return normalizeEntry(current);
  const cur = normalizeEntry(current);
  const inc = normalizeEntry(incoming);
  if (!cur) return inc;
  if (!inc) return cur;
  const count = Math.max(cur.count || 0, inc.count || 0);
  const last = cur.last && inc.last ? (cur.last > inc.last ? cur.last : inc.last) : (cur.last || inc.last);
  let monthKey; let monthCount;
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
  let cleared;
  const curAt = cur.updatedAt || "";
  const incAt = inc.updatedAt || "";
  if (curAt && incAt && curAt !== incAt) cleared = incAt > curAt ? inc.cleared : cur.cleared;
  else if (curAt || incAt) cleared = curAt ? cur.cleared : inc.cleared;
  else {
    const candidate = cur.cleared && inc.cleared
      ? (cur.cleared > inc.cleared ? cur.cleared : inc.cleared)
      : (cur.cleared || inc.cleared);
    cleared = candidate && (!last || candidate >= last) ? candidate : undefined;
  }
  const updatedAt = curAt && incAt ? (curAt > incAt ? curAt : incAt) : (curAt || incAt || undefined);
  const merged = last ? { last, count } : { count };
  if (cleared) merged.cleared = cleared;
  if (monthKey) { merged.monthKey = monthKey; merged.monthCount = monthCount; }
  if (updatedAt) merged.updatedAt = updatedAt;
  return merged;
}

// Project the event log into the PerkClaims-shaped ledger the UI already reads
// plus a normalized per-event history. State transitions mirror perks-claims:
// daily resets by day, monthly by month, one-off never; cancelling keeps the
// lifetime count; re-claiming the same period restores the mark without
// counting twice; an imported snapshot merges monotonically.
function projectLedger(rawEvents, accounts = []) {
  const events = rawEvents
    .map((event, index) => ({ event, index }))
    .sort((a, b) => (a.event.at < b.event.at ? -1 : a.event.at > b.event.at ? 1 : a.index - b.index))
    .map((item) => item.event);
  const claims = {};
  const claimedPeriods = new Map(); // `${target}\0${cycle}` -> Set(period)
  const accountLabels = new Map();
  for (const account of Array.isArray(accounts) ? accounts : []) {
    if (account && typeof account.id === "string" && typeof account.label === "string") {
      accountLabels.set(account.id, account.label);
    }
  }
  const history = [];

  const periodsOf = (target, cycle) => {
    const key = `${target}\u0000${cycle}`;
    let set = claimedPeriods.get(key);
    if (!set) { set = new Set(); claimedPeriods.set(key, set); }
    return set;
  };

  const markClaim = (target, cycle, day, at) => {
    if (!claims[target]) claims[target] = {};
    const row = claims[target];
    const entry = row[cycle] ? normalizeEntry(row[cycle]) : null;
    if (isClaimed(entry, cycle, day)) return;
    const periods = periodsOf(target, cycle);
    const period = periodOf(cycle, day);
    if (periods.has(period)) {
      // Already counted in this period (e.g. cleared then re-registered, or a
      // platform reported "already"): restore the mark without bumping count.
      if (entry && (entry.cleared === day
        || (cycle === "monthly" && entry.cleared && entry.cleared.slice(0, 7) === day.slice(0, 7)))) {
        const restored = { ...entry, last: entry.last || day, updatedAt: at };
        delete restored.cleared;
        row[cycle] = normalizeEntry(restored);
      }
      return;
    }
    const monthKey = day.slice(0, 7);
    const monthCount = entry && entry.monthKey === monthKey ? (entry.monthCount || 0) + 1 : 1;
    row[cycle] = normalizeEntry({
      last: day,
      count: (entry?.count || 0) + 1,
      monthKey,
      monthCount,
      updatedAt: at,
    });
    periods.add(period);
  };

  const markCleared = (target, cycle, day, at) => {
    const entry = claims[target]?.[cycle] ? normalizeEntry(claims[target][cycle]) : null;
    if (!entry || !isClaimed(entry, cycle, day)) return;
    claims[target][cycle] = normalizeEntry({ ...entry, cleared: day, updatedAt: at });
  };

  const mergeImport = (target, cycle, incoming) => {
    if (!claims[target]) claims[target] = {};
    const had = claims[target][cycle] ? normalizeEntry(claims[target][cycle]) : null;
    const merged = mergeEntries(had, incoming);
    if (!merged) return;
    claims[target][cycle] = merged;
    const periods = periodsOf(target, cycle);
    if (merged.last) periods.add(periodOf(cycle, merged.last));
    if (had?.last) periods.add(periodOf(cycle, had.last));
  };

  for (const event of events) {
    const accountLabel = event.accountLabel
      || (event.account ? accountLabels.get(event.account) || null : null);
    if (event.kind === "import") {
      mergeImport(event.target, event.cycle, event.entry);
      continue;
    }
    if (event.kind === "clear") {
      if (event.target && event.cycle && event.day) markCleared(event.target, event.cycle, event.day, event.at);
      continue;
    }
    if (event.kind === "registration") {
      if (event.target && event.cycle && event.day) markClaim(event.target, event.cycle, event.day, event.at);
      history.push({
        id: event.id, at: event.at, kind: "registration", origin: event.origin || "manual_registration",
        accountId: event.account, account: accountLabel, platform: event.platform,
        target: event.target, rowKey: event.rowKey, name: event.name,
        cycle: event.cycle, day: event.day, status: "registered", credit: null,
      });
      continue;
    }
    if (event.kind === "claim") {
      if (event.target && event.cycle && event.day
        && (event.status === "claimed" || event.status === "already")) {
        markClaim(event.target, event.cycle, event.day, event.at);
      }
      history.push({
        id: event.id, at: event.at, kind: "claim", origin: event.origin || "adapter",
        accountId: event.account, account: accountLabel, platform: event.platform,
        target: event.target, rowKey: event.rowKey, name: event.name,
        cycle: event.cycle, day: event.day, status: event.status, credit: event.credit,
      });
    }
  }
  history.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : String(b.id).localeCompare(String(a.id))));
  return { claims, history, events };
}

// Legacy claim-attempt view used by the cooldown seeding in claims.js.
function readClaimAttempts({ home, trackerDir, file, limit = 2000 } = {}) {
  const events = readLedgerEvents({ home, trackerDir, file });
  const attempts = events
    .filter((event) => event.kind === "claim")
    .map((event) => ({
      at: event.at, account: event.account, platform: event.platform,
      status: event.status, credit: event.credit,
    }));
  attempts.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
  return limit > 0 ? attempts.slice(-limit) : attempts;
}

module.exports = {
  LEDGER_FILENAME,
  LEDGER_VERSION,
  LEDGER_MAX_EVENTS,
  CYCLES,
  CYCLE_SET,
  CLAIM_STATUSES,
  ledgerPath,
  validDay,
  validMonth,
  beijingDay,
  periodOf,
  normalizeEntry,
  normalizeEvent,
  registrationEventId,
  importEventId,
  clearEventId,
  readLedgerEvents,
  appendLedgerEvents,
  isClaimed,
  mergeEntries,
  projectLedger,
  readClaimAttempts,
};
