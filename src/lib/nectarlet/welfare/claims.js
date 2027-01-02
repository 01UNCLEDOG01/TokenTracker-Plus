"use strict";

// Welfare claim engine — Nectarlet's own. Platform support arrives only through
// an adapter that is registered here, and an adapter exists only once the
// platform actually offers a supported way to claim (its own API under the
// owner's existing authorization). No external executable is ever invoked, so a
// platform without an adapter honestly reports `unsupported` instead of
// pretending the feature works.

const path = require("node:path");
const { resolveTrackerPathsSync } = require("../../tracker-paths");
const {
  ledgerPath, appendLedgerEvents, readClaimAttempts, CLAIM_STATUSES,
} = require("./ledger");

const HISTORY_FILENAME = "welfare-claims.jsonl";
const HISTORY_LIMIT = 1000;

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

function claimsPath({ home, trackerDir, file } = {}) {
  if (typeof file === "string" && file) return file;
  const dir = typeof trackerDir === "string" && trackerDir
    ? trackerDir
    : resolveTrackerPathsSync({ home }).trackerDir;
  return path.join(dir, HISTORY_FILENAME);
}

// Reading claim attempts keeps accepting legacy lines and the unified v2 log.
function readHistory({ home, trackerDir, file, limit = HISTORY_LIMIT } = {}) {
  const target = file || claimsPath({ home, trackerDir });
  return readClaimAttempts({ file: target, limit });
}

// A runner history append is one adapter claim fact in the unified ledger.
function defaultAppendHistory(entry, { home, trackerDir, file } = {}) {
  const target = file || claimsPath({ home, trackerDir });
  const status = typeof entry?.status === "string" && CLAIM_STATUSES.has(entry.status)
    ? entry.status : null;
  if (!status) return;
  appendLedgerEvents([{
    v: 2,
    kind: "claim",
    origin: "adapter",
    id: typeof entry.id === "string" && entry.id
      ? entry.id
      : `clm_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`,
    at: entry.at,
    account: entry.account,
    accountLabel: entry.accountLabel || null,
    platform: entry.platform,
    status,
    credit: entry.credit,
    target: entry.target || null,
    rowKey: entry.rowKey || null,
    name: entry.name || null,
    cycle: entry.cycle || null,
    day: entry.day || null,
  }], { file: target });
}

// Adapters are declared in code, one per platform, each with the smallest
// surface that can be honest about its own limits. `officialSupport` records
// the public/official basis an adapter was built on; the default registry is
// empty because none of the candidate platforms document a public check-in API.
function createAdapterRegistry(adapters = []) {
  const byId = new Map();
  const registry = {
    register(adapter) {
      const id = typeof adapter?.id === "string" ? adapter.id.trim().toLowerCase() : "";
      if (!/^[a-z0-9][a-z0-9_-]{1,31}$/.test(id)) throw new Error("Invalid adapter id");
      if (typeof adapter.claim !== "function") throw new Error("Adapter needs a claim function");
      if (byId.has(id)) throw new Error(`Duplicate adapter ${id}`);
      byId.set(id, {
        id,
        label: String(adapter.label || id),
        claim: adapter.claim,
        readQuota: adapter.readQuota,
        officialSupport: adapter.officialSupport || null,
      });
      return registry;
    },
    get(id) { return byId.get(String(id || "").trim().toLowerCase()) || null; },
    list() {
      return [...byId.values()].map(({ id, label, officialSupport }) => ({ id, label, officialSupport }));
    },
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
        results.push({ source: account.platform, accountId: account.id, status: "unsupported", credit: null });
        continue;
      }
      if (now() < dueAt(account.id)) {
        results.push({ source: account.platform, accountId: account.id, status: "cooldown", credit: null });
        continue;
      }
      let status = "failed";
      let credit = null;
      let extra = {};
      try {
        const outcome = await adapter.claim({ account });
        const reported = typeof outcome?.status === "string" ? outcome.status : "";
        status = ADAPTER_STATUS_SET.has(reported) ? reported : "failed";
        if (status === "claimed" && Number.isFinite(outcome?.credit) && outcome.credit > 0) {
          credit = outcome.credit;
        }
        // Optional claim-row mapping so a granted benefit can mark the award
        // row in the unified ledger; invalid values are dropped, never coerced.
        if (status === "claimed" || status === "already") {
          if (typeof outcome?.target === "string" && outcome.target.trim()) extra.target = outcome.target.trim().slice(0, 128);
          if (["daily", "monthly", "once"].includes(outcome?.cycle)) extra.cycle = outcome.cycle;
          if (typeof outcome?.day === "string" && /^\d{4}-\d{2}-\d{2}$/.test(outcome.day)) extra.day = outcome.day;
          if (typeof outcome?.name === "string" && outcome.name.trim()) extra.name = outcome.name.trim().slice(0, 160);
          if (typeof outcome?.rowKey === "string" && outcome.rowKey.trim()) extra.rowKey = outcome.rowKey.trim().slice(0, 128);
        }
      } catch {
        // An adapter failure is reported as a failure, never as a receipt and
        // never with the adapter's own message attached.
        status = "failed";
        credit = null;
        extra = {};
      }
      const entry = {
        at: new Date(now()).toISOString(),
        account: account.id,
        accountLabel: typeof account.label === "string" ? account.label : null,
        platform: account.platform,
        status,
        credit,
        ...extra,
      };
      lastAttempt.set(account.id, entry.at);
      try { history.append(entry); } catch { /* history is evidence, not a gate */ }
      results.push({ source: account.platform, accountId: account.id, status, credit });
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
  defaultAppendHistory,
  ledgerPath,
  createAdapterRegistry,
  createClaimRunner,
};
