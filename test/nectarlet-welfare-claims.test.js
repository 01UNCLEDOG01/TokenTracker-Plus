"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const os = require("node:os");
const fs = require("node:fs");

const { createAdapterRegistry, createClaimRunner, readHistory } = require("../src/lib/nectarlet/welfare/claims");
const {
  addAccount, removeAccount, loadAccounts, activeAccounts,
} = require("../src/lib/nectarlet/welfare/accounts");

function tempHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "tt-welfare-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
}

function memoryHistory(seed = []) {
  const entries = [...seed];
  return {
    entries,
    read: () => entries.slice(),
    append: (entry) => { entries.push(entry); },
  };
}

test("welfare accounts: stored without secrets, deduped, removable", (t) => {
  const home = tempHome(t);
  const account = addAccount({ platform: "workbuddy", label: "primary" }, { home });
  assert.match(account.id, /^[a-z0-9]{6,64}$/);
  assert.equal(loadAccounts({ home }).accounts.length, 1);
  assert.deepEqual(Object.keys(loadAccounts({ home }).accounts[0]).sort(),
    ["added_at", "disabled", "id", "label", "platform"],
    "the store carries no credential field at all");
  assert.throws(() => addAccount({ platform: "Not A Platform" }, { home }), /Invalid welfare account/);
  assert.equal(removeAccount(account.id, { home }), true);
  assert.equal(activeAccounts({ home }).length, 0);
});

test("welfare claims: an unregistered platform is unsupported, never a fake claim", async (t) => {
  const home = tempHome(t);
  const history = memoryHistory();
  const runner = createClaimRunner({
    registry: createAdapterRegistry(),
    listAccounts: () => [{ id: "acc0001", platform: "workbuddy", label: "", disabled: false }],
    history,
    now: () => 1_000,
  });
  assert.equal(runner.state().available, false, "no adapter means the surface reports unavailable");
  const { results } = await runner.run();
  assert.deepEqual(results, [{ source: "workbuddy", accountId: "acc0001", status: "unsupported", credit: null }]);
  assert.equal(history.entries.length, 0, "an unsupported platform is not recorded as an attempt");
});

test("welfare claims: only real adapter grants become credit, and history records them", async (t) => {
  const home = tempHome(t);
  const history = memoryHistory();
  const calls = [];
  const registry = createAdapterRegistry([{
    id: "workbuddy",
    claim: async ({ account }) => { calls.push(account.id); return { status: "claimed", credit: 30 }; },
  }]);
  const runner = createClaimRunner({
    registry,
    listAccounts: () => [{ id: "acc0001", platform: "workbuddy", label: "", disabled: false }],
    history,
    now: () => 1_000,
  });
  assert.deepEqual(runner.state().available, true);
  const { results } = await runner.runExclusive();
  assert.deepEqual(results, [{ source: "workbuddy", accountId: "acc0001", status: "claimed", credit: 30 }]);
  assert.deepEqual(calls, ["acc0001"]);
  assert.equal(history.entries.length, 1);
  assert.equal(history.entries[0].status, "claimed");
  assert.equal(history.entries[0].credit, 30);
});

test("welfare claims: adapter failure is a failure, never a receipt and never a leaked message", async (t) => {
  const home = tempHome(t);
  const history = memoryHistory();
  const registry = createAdapterRegistry([{
    id: "workbuddy",
    claim: async () => { throw new Error("secret-token-abc"); },
  }]);
  const runner = createClaimRunner({
    registry,
    listAccounts: () => [{ id: "acc0001", platform: "workbuddy", label: "", disabled: false }],
    history,
    now: () => 1_000,
  });
  const { results } = await runner.runExclusive();
  assert.deepEqual(results, [{ source: "workbuddy", accountId: "acc0001", status: "failed", credit: null }]);
  assert.doesNotMatch(JSON.stringify(results), /secret/);
  assert.doesNotMatch(JSON.stringify(history.entries), /secret/);
});

test("welfare claims: an adapter cannot smuggle credit through a non-grant status", async (t) => {
  const home = tempHome(t);
  const history = memoryHistory();
  const registry = createAdapterRegistry([{
    id: "workbuddy",
    claim: async () => ({ status: "already", credit: 999 }),
  }]);
  const runner = createClaimRunner({
    registry,
    listAccounts: () => [{ id: "acc0001", platform: "workbuddy", label: "", disabled: false }],
    history,
    now: () => 1_000,
  });
  const { results } = await runner.runExclusive();
  assert.deepEqual(results, [{ source: "workbuddy", accountId: "acc0001", status: "already", credit: null }]);
});

test("welfare claims: per-account cooldown survives a restart through the history file", async (t) => {
  const home = tempHome(t);
  const file = path.join(home, "welfare-claims.jsonl");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify({ at: new Date(900).toISOString(), account: "acc0001", platform: "workbuddy", status: "claimed", credit: 10 })}\n`);
  const registry = createAdapterRegistry([{ id: "workbuddy", claim: async () => ({ status: "claimed", credit: 10 }) }]);
  let clock = 1_000;
  const runner = createClaimRunner({
    registry,
    listAccounts: () => [{ id: "acc0001", platform: "workbuddy", label: "", disabled: false }],
    history: { read: () => readHistory({ file }), append: () => {} },
    now: () => clock,
    cooldownMs: 6 * 60 * 60 * 1000,
  });
  assert.deepEqual((await runner.run()).results, [{ source: "workbuddy", accountId: "acc0001", status: "cooldown", credit: null }]);
  clock = 900 + 6 * 60 * 60 * 1000 + 1;
  assert.deepEqual((await runner.run()).results, [{ source: "workbuddy", accountId: "acc0001", status: "claimed", credit: 10 }]);
});

test("welfare claims: one batch at a time, cool-off after an uncertain batch", async (t) => {
  const home = tempHome(t);
  let release;
  const registry = createAdapterRegistry([{
    id: "workbuddy",
    claim: () => new Promise((resolve) => { release = () => resolve({ status: "already" }); }),
  }]);
  let clock = 1_000;
  const runner = createClaimRunner({
    registry,
    listAccounts: () => [{ id: "acc0001", platform: "workbuddy", label: "", disabled: false }],
    history: memoryHistory(),
    now: () => clock,
  });
  const first = runner.runExclusive();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(runner.state().active, true);
  assert.deepEqual(await runner.runExclusive(), { busy: true, wait: 0 });
  release();
  assert.deepEqual(await first, { results: [{ source: "workbuddy", accountId: "acc0001", status: "already", credit: null }] });
  assert.deepEqual(await runner.runExclusive(), { busy: true, wait: 60 });
  clock += 60_000;
  assert.equal((await runner.runExclusive()).results.length, 1);
});

test("welfare claims: disabled accounts are not listed and not claimed", (t) => {
  const home = tempHome(t);
  const kept = addAccount({ platform: "workbuddy", label: "on" }, { home });
  addAccount({ platform: "qoder", label: "off" }, { home });
  const state = loadAccounts({ home });
  state.accounts[1].disabled = true;
  const { saveAccounts } = require("../src/lib/nectarlet/welfare/accounts");
  saveAccounts(state, { home });
  assert.deepEqual(activeAccounts({ home }).map((a) => a.id), [kept.id]);
});
