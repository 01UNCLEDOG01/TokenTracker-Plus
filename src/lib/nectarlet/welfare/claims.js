"use strict";

// Welfare claim engine — Nectarlet's own. Platform support arrives only through
// an adapter that is registered here, and an adapter exists only once the
// platform actually offers a supported way to claim (its own API under the
// owner's existing authorization). No external executable is ever invoked, so a
// platform without an adapter honestly reports `unsupported` instead of
// pretending the feature works.

const fs = require("node:fs");
const path = require("node:path");
const { resolveTrackerPathsSync } = require("../../tracker-paths");

const HISTORY_FILENAME = "welfare-claims.jsonl";
const HISTORY_LIMIT = 1000;
const HISTORY_MAX_BYTES = 1 << 20;

// What an adapter may report about one account.
const ADAPTER_STATUSES = Object.freeze([
  "claimed",        // a reward was actually granted in this run
  "already",        // the platform says it was already taken for this period
  "ineligible",     // not entitled this period, and the platform said so
  "inactive",       // account needs the owner to sign in / activate again
  "captcha",        // the platform demands a human check
  "action_required",// the platform wants an explicit confirmation step
]);

// What the batch can additionally report.
const QUEUE_STATUSES = Object.freeze([...ADAPTER_STATUSES, "unsupported", "cooldown", "failed"]);

const ADAPTER_STATUS_SET = new Set(ADAPTER_STATUSES);
const QUEUE_STATUS_SET = new Set(QUEUE_STATUSES);

function claimsPath({ home } = {}) {
  return path.join(resolveTrackerPathsSync({ home }).trackerDir, HISTORY_FILENAME);
}

function normalizeEntry(raw) {
  if (!raw || typeof raw !== "object") return null;
  const at = typeof raw.at === "string" ? raw.at : null;
  const account = typeof raw.account === "string" ? raw.account : null;
  const platform = typeof raw.platform === "string" ? raw.platform : null;
  const status = typeof raw.status === "string" && QUEUE_STATUS_SET.has(raw.status) ? raw.status : null;
  if (!at || !account || !platform || !status) return null;
  const credit = Number.isFinite(raw.credit) && raw.credit > 0 ? raw.credit : null;
  return { at, account, platform, status, credit };
}

function readHistory({ home, file, limit = HISTORY_LIMIT } = {}) {
  const target = file || claimsPath({ home });
  let text;
  try {
    text = fs.readFileSync(target, "utf8");
  } catch {
    return [];
  }
  const entries = [];
  for (const line of text.split("\n")) {
    if (!line) continue;
    try {
      const entry = normalizeEntry(JSON.parse(line));
      if (entry) entries.push(entry);
    } catch { /* a torn line is skipped, never fatal */ }
  }
  entries.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
  return entries.slice(-limit);
}

function defaultAppendHistory(entry, { home, file } = {}) {
  const target = file || claimsPath({ home });
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  fs.appendFileSync(target, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
  try {
    if (fs.statSync(target).size > HISTORY_MAX_BYTES) {
      const kept = readHistory({ file: target, limit: HISTORY_LIMIT });
      const temp = `${target}.${process.pid}.tmp`;
      fs.writeFileSync(temp, kept.map((row) => `${JSON.stringify(row)}\n`).join(""), { mode: 0o600 });
      fs.renameSync(temp, target);
    }
  } catch { /* trimming is housekeeping, never a failed claim */ }
}

// Adapters are declared in code, one per platform, each with the smallest
// surface that can be honest about its own limits.
function createAdapterRegistry(adapters = []) {
  const byId = new Map();
  const registry = {
    register(adapter) {
      const id = typeof adapter?.id === "string" ? adapter.id.trim().toLowerCase() : "";
      if (!/^[a-z0-9][a-z0-9-]{1,31}$/.test(id)) throw new Error("Invalid adapter id");
      if (typeof adapter.claim !== "function") throw new Error("Adapter needs a claim function");
      if (byId.has(id)) throw new Error(`Duplicate adapter ${id}`);
      byId.set(id, { id, label: String(adapter.label || id), claim: adapter.claim, readQuota: adapter.readQuota });
      return registry;
    },
    get(id) { return byId.get(String(id || "").trim().toLowerCase()) || null; },
    list() { return [...byId.values()].map(({ id, label }) => ({ id, label })); },
  };
  for (const adapter of adapters) registry.register(adapter);
  return registry;
}

// One batch at a time, per-account cooldown, and no automatic replay: a run is
// always an explicit owner action.
function createClaimRunner({
  registry,
  listAccounts,
  history = { read: readHistory, append: defaultAppendHistory },
  now = Date.now,
  cooldownMs = 6 * 60 * 60 * 1000,
  batchCooldownMs = 60_000,
} = {}) {
  if (!registry || typeof registry.get !== "function") throw new TypeError("registry is required");
  if (typeof listAccounts !== "function") throw new TypeError("listAccounts is required");

  let active = false;
  let availableAt = 0;
  const lastAttempt = new Map();

  const seed = () => {
    if (lastAttempt.size) return;
    for (const entry of history.read()) {
      if (entry.status === "unsupported") continue;
      const previous = lastAttempt.get(entry.account);
      if (!previous || entry.at > previous) lastAttempt.set(entry.account, entry.at);
    }
  };

  function dueAt(accountId) {
    seed();
    const last = lastAttempt.get(accountId);
    if (!last) return 0;
    const at = Date.parse(last);
    return Number.isFinite(at) ? at + cooldownMs : 0;
  }

  function state() {
    const accounts = listAccounts();
    const supported = accounts.filter((account) => registry.get(account.platform));
    const wait = Math.max(0, Math.ceil((availableAt - now()) / 1000));
    return { available: supported.length > 0, active, wait, accounts: accounts.length, supported: supported.length };
  }

  async function run() {
    const accounts = listAccounts();
    const results = [];
    for (const account of accounts) {
      const adapter = registry.get(account.platform);
      if (!adapter) {
        // Honest by construction: no adapter, no claim, and nothing recorded.
        results.push({ source: account.platform, status: "unsupported", credit: null });
        continue;
      }
      if (now() < dueAt(account.id)) {
        results.push({ source: account.platform, status: "cooldown", credit: null });
        continue;
      }
      let status = "failed";
      let credit = null;
      try {
        const outcome = await adapter.claim({ account });
        const reported = typeof outcome?.status === "string" ? outcome.status : "";
        status = ADAPTER_STATUS_SET.has(reported) ? reported : "failed";
        if (status === "claimed" && Number.isFinite(outcome?.credit) && outcome.credit > 0) {
          credit = outcome.credit;
        }
      } catch {
        // An adapter failure is reported as a failure, never as a receipt and
        // never with the adapter's own message attached.
        status = "failed";
        credit = null;
      }
      const entry = { at: new Date(now()).toISOString(), account: account.id, platform: account.platform, status, credit };
      lastAttempt.set(account.id, entry.at);
      try { history.append(entry); } catch { /* history is evidence, not a gate */ }
      results.push({ source: account.platform, status, credit });
    }
    return { results };
  }

  // Same concurrency contract the HTTP surface relies on: one batch, then a
  // short cool-off that also applies after an uncertain failure.
  async function runExclusive() {
    const wait = Math.max(0, Math.ceil((availableAt - now()) / 1000));
    if (active) return { busy: true, wait };
    if (wait) return { busy: true, wait };
    if (!state().available) return { unavailable: true };
    active = true;
    try {
      return { results: (await run()).results };
    } finally {
      availableAt = now() + batchCooldownMs;
      active = false;
    }
  }

  return { state, run, runExclusive };
}

module.exports = {
  HISTORY_FILENAME,
  ADAPTER_STATUSES,
  QUEUE_STATUSES,
  claimsPath,
  readHistory,
  createAdapterRegistry,
  createClaimRunner,
};
