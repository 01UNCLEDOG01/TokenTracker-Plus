"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { createWelfareService } = require("../src/lib/nectarlet/welfare/service");
const { createWelfareHandler } = require("../src/lib/nectarlet/welfare/http");
const {
  createAdapterRegistry, createClaimRunner, defaultAppendHistory, readHistory,
} = require("../src/lib/nectarlet/welfare/claims");
const { readLedgerEvents } = require("../src/lib/nectarlet/welfare/ledger");

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-welfare-svc-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const DAY = "2027-01-02";

function row(overrides = {}) {
  return {
    key: "alpha:daily", name: "Alpha", platform: "alpha", cycle: "daily",
    ledgerId: "alpha", targetId: "alpha", ...overrides,
  };
}

test("unified service: register batch records per-account receipts and dedupes a repeat", (t) => {
  const trackerDir = tempDir(t);
  const service = createWelfareService({ trackerDir, now: () => Date.parse("2027-01-02T04:00:00Z") });
  const { account } = service.addAccount({ id: "acc_0001", platform: "alpha", label: "主号" });
  assert.equal(account.id, "acc_0001");
  assert.deepEqual(Object.keys(account).sort(), ["addedAt", "disabled", "id", "label", "platform"]);

  const first = service.registerBatch({ rows: [row()], day: DAY, opId: "op-1" });
  assert.deepEqual(first.receipts, [{
    key: "alpha:daily", name: "Alpha", platform: "alpha", cycle: "daily",
    account: "主号", accountId: "acc_0001", status: "claimed", date: DAY,
  }]);
  assert.deepEqual(first.snapshot.claims, { alpha: { daily: { last: DAY, count: 1, monthKey: "2027-01", monthCount: 1, updatedAt: "2027-01-02T04:00:00.000Z" } } });
  assert.equal(first.snapshot.history[0].kind, "registration");
  assert.equal(first.snapshot.history[0].accountId, "acc_0001");
  assert.equal(first.snapshot.history[0].account, "主号");

  const again = service.registerBatch({ rows: [row()], day: DAY, opId: "op-2" });
  assert.equal(again.receipts[0].status, "already");
  assert.equal(again.snapshot.history.length, 1, "a repeat registration adds no history event");
  assert.equal(again.snapshot.claims.alpha.daily.count, 1, "a repeat in the same cycle never double counts");

  const nextDay = service.registerBatch({ rows: [row()], day: "2027-01-03", opId: "op-3" });
  assert.equal(nextDay.receipts[0].status, "claimed");
  assert.equal(nextDay.snapshot.claims.alpha.daily.count, 2);
  assert.equal(nextDay.snapshot.claims.alpha.daily.monthCount, 2);
});

test("unified service: accounts keep their identity across rename/remove without credentials", (t) => {
  const trackerDir = tempDir(t);
  const service = createWelfareService({ trackerDir });
  service.addAccount({ id: "acc_00a1", platform: "alpha", label: "主号", addedAt: "2027-01-01T00:00:00.000Z" });
  const renamed = service.renameAccount({ id: "acc_00a1", label: "小号" });
  assert.equal(renamed.account.label, "小号");
  assert.equal(renamed.account.id, "acc_00a1");
  const raw = fs.readFileSync(path.join(trackerDir, "welfare-accounts.json"), "utf8");
  assert.doesNotMatch(raw, /password|token|cookie|secret/i);
  assert.equal(service.removeAccount({ id: "acc_00a1" }).removed, true);
  assert.deepEqual(service.snapshot().accounts, []);
  assert.throws(() => service.addAccount({ platform: "bad platform", label: "x" }), /invalid_account/);
  assert.throws(() => service.renameAccount({ id: "acc_00a1", label: "x" }), /account_not_found/);
});

test("unified sync imports legacy browser state once, merging without double counting", (t) => {
  const trackerDir = tempDir(t);
  let clock = Date.parse("2027-01-02T01:00:00Z");
  const service = createWelfareService({ trackerDir, now: () => clock });
  const legacy = {
    accounts: [{ id: "acc_00b1", platform: "alpha", label: "主号", addedAt: "2027-01-01T00:00:00.000Z" }],
    claims: { alpha: { daily: { last: DAY, count: 3, monthKey: "2027-01", monthCount: 2, updatedAt: "2027-01-02T00:00:00.000Z" } } },
  };
  const first = service.sync({ legacy, day: DAY });
  assert.equal(first.accounts.length, 1);
  assert.equal(first.accounts[0].id, "acc_00b1");
  assert.equal(first.accounts[0].addedAt, "2027-01-01T00:00:00.000Z");
  assert.equal(first.claims.alpha.daily.count, 3);
  assert.equal(first.claims.alpha.daily.last, DAY);

  clock += 60_000;
  const second = service.sync({ legacy, day: DAY });
  assert.equal(second.claims.alpha.daily.count, 3, "repeating the same legacy sync is idempotent");
  assert.equal(second.claims.alpha.daily.monthCount, 2);
  const events = readLedgerEvents({ trackerDir });
  assert.equal(events.filter((event) => event.kind === "import").length, 1, "content-addressed import written once");

  // A later local unclaim (cleared mark) travels as a newer entry and wins.
  clock += 60_000;
  const cleared = service.sync({
    legacy: {
      accounts: legacy.accounts,
      claims: { alpha: { daily: { last: DAY, count: 3, cleared: DAY, monthKey: "2027-01", monthCount: 2, updatedAt: new Date(clock).toISOString() } } },
    },
    day: DAY,
  });
  assert.equal(cleared.claims.alpha.daily.cleared, DAY);
  assert.equal(cleared.claims.alpha.daily.count, 3, "unclaiming keeps the lifetime count");
});

test("unified ledger: an adapter claim and a manual registration share one ledger and dedupe", async (t) => {
  const trackerDir = tempDir(t);
  const nowMs = Date.parse("2027-01-02T04:00:00Z");
  const registry = createAdapterRegistry([{
    id: "alpha", label: "Alpha", officialSupport: { basis: "simulated" },
    claim: async () => ({ status: "claimed", credit: 20, target: "alpha", cycle: "daily", day: DAY, name: "Alpha" }),
  }]);
  const service = createWelfareService({ trackerDir, now: () => nowMs, registry });
  service.addAccount({ id: "acc_00c1", platform: "alpha", label: "主号" });
  const runner = createClaimRunner({
    registry,
    listAccounts: () => [{ id: "acc_00c1", platform: "alpha", label: "主号", disabled: false }],
    history: {
      read: () => readHistory({ trackerDir }),
      append: (entry) => defaultAppendHistory(entry, { trackerDir }),
    },
    now: () => nowMs,
  });
  const claimed = await runner.runExclusive();
  assert.deepEqual(claimed.results, [{ source: "alpha", accountId: "acc_00c1", status: "claimed", credit: 20 }]);

  const snapshot = service.snapshot({ day: DAY });
  assert.equal(snapshot.claims.alpha.daily.last, DAY);
  const claimEvent = snapshot.history.find((entry) => entry.kind === "claim");
  assert.equal(claimEvent.accountId, "acc_00c1");
  assert.equal(claimEvent.account, "主号");
  assert.equal(claimEvent.credit, 20);
  assert.deepEqual(snapshot.adapters.map((adapter) => adapter.id), ["alpha"]);

  // Manual registration of the same cycle is deduped against the adapter claim.
  const manual = service.registerBatch({ rows: [row()], day: DAY, opId: "op-after-adapter" });
  assert.equal(manual.receipts[0].status, "already");
  assert.equal(manual.snapshot.claims.alpha.daily.count, 1, "one claim per cycle, never two");
});

test("unified ledger keeps reading legacy welfare-claims.jsonl lines for cooldown and history", (t) => {
  const trackerDir = tempDir(t);
  const file = path.join(trackerDir, "welfare-claims.jsonl");
  fs.writeFileSync(file, `${JSON.stringify({
    at: new Date(900).toISOString(), account: "acc0001", platform: "workbuddy", status: "claimed", credit: 10,
  })}\n`);
  const history = readHistory({ trackerDir });
  assert.deepEqual(history, [{
    at: new Date(900).toISOString(), account: "acc0001", platform: "workbuddy", status: "claimed", credit: 10,
  }]);
  const snapshot = createWelfareService({ trackerDir }).snapshot();
  assert.equal(snapshot.history.length, 1);
  assert.equal(snapshot.history[0].platform, "workbuddy");
  assert.equal(snapshot.history[0].accountId, "acc0001");
});

function fakeReq({ method = "GET", headers = {}, body = null } = {}) {
  return {
    method, headers,
    async *[Symbol.asyncIterator]() {
      if (body != null) yield Buffer.from(JSON.stringify(body));
    },
  };
}

function response() {
  const out = {};
  return {
    out,
    writeHead(status, headers) { out.status = status; out.headers = headers; },
    end(value) { out.body = JSON.parse(String(value)); },
  };
}

test("welfare HTTP: loopback-only, same-origin mutations, bounded and validated", async (t) => {
  const trackerDir = tempDir(t);
  const handler = createWelfareHandler({ trackerDir, now: () => Date.parse("2027-01-02T04:00:00Z") });
  const url = new URL("http://127.0.0.1:7680/functions/tokentracker-welfare");
  const headers = {
    host: "127.0.0.1:7680", origin: "http://127.0.0.1:7680",
    "x-nectarlet-action": "welfare", "content-type": "application/json", "sec-fetch-site": "same-origin",
  };

  const res1 = response();
  assert.equal(await handler(fakeReq({ headers: { host: "127.0.0.1:7680" } }), res1, url), true);
  assert.equal(res1.out.status, 200);
  assert.equal(res1.out.body.version, 2);
  assert.deepEqual(res1.out.body.accounts, []);

  const denied = response();
  await handler(fakeReq({
    method: "POST", headers: { ...headers, origin: "http://127.0.0.1:9999" },
    body: { action: "account_add", platform: "alpha", label: "x" },
  }), denied, url);
  assert.equal(denied.out.status, 403);

  const noHeader = response();
  await handler(fakeReq({
    method: "POST", headers: { ...headers, "x-nectarlet-action": "daily-checkin" },
    body: { action: "account_add", platform: "alpha", label: "x" },
  }), noHeader, url);
  assert.equal(noHeader.out.status, 403);

  const added = response();
  await handler(fakeReq({
    method: "POST", headers,
    body: { action: "account_add", id: "acc_00d1", platform: "alpha", label: "主号" },
  }), added, url);
  assert.equal(added.out.status, 200);
  assert.equal(added.out.body.snapshot.accounts[0].id, "acc_00d1");

  const registered = response();
  await handler(fakeReq({
    method: "POST", headers,
    body: { action: "register", day: DAY, opId: "op-http", rows: [row()] },
  }), registered, url);
  assert.equal(registered.out.status, 200);
  assert.equal(registered.out.body.receipts[0].status, "claimed");
  assert.equal(registered.out.body.receipts[0].accountId, "acc_00d1");
  assert.equal(registered.out.body.snapshot.claims.alpha.daily.last, DAY);

  const badAction = response();
  await handler(fakeReq({ method: "POST", headers, body: { action: "nope" } }), badAction, url);
  assert.equal(badAction.out.status, 400);

  const badJsonType = response();
  await handler(fakeReq({ method: "POST", headers: { ...headers, "content-type": "text/plain" }, body: {} }), badJsonType, url);
  assert.equal(badJsonType.out.status, 400);

  const queryOnPost = response();
  await handler(fakeReq({ method: "POST", headers, body: { action: "account_remove", id: "acc_00d1" } }),
    queryOnPost, new URL(url.href + "?x=1"));
  assert.equal(queryOnPost.out.status, 400);
  assert.equal(createWelfareHandler({ trackerDir, disabled: true }) !== null, true);
});

test("local-api mounts the welfare route on its data dir and guards mutations", async (t) => {
  const trackerDir = tempDir(t);
  const queuePath = path.join(trackerDir, "queue.jsonl");
  fs.writeFileSync(queuePath, "");
  const { createLocalApiHandler } = require("../src/lib/local-api");
  const handler = createLocalApiHandler({ queuePath, trackerDataDir: trackerDir });
  const invoke = async (method, headers) => {
    const out = {};
    const url = new URL("http://127.0.0.1:7680/functions/tokentracker-welfare");
    const req = { method, url: url.pathname, headers };
    await handler(req, {
      writeHead(status) { out.status = status; },
      end(value) { out.body = JSON.parse(String(value)); },
    }, url);
    return out;
  };
  const baseHeaders = { host: "127.0.0.1:7680", origin: "http://127.0.0.1:7680", "sec-fetch-site": "same-origin" };
  const get = await invoke("GET", baseHeaders);
  assert.equal(get.status, 200);
  assert.equal(get.body.version, 2);
  assert.deepEqual(get.body.accounts, []);
  const post = await invoke("POST", {
    ...baseHeaders, "content-type": "application/json", "x-nectarlet-action": "welfare",
  });
  assert.equal(post.status, 403, "a mutation without the local auth token is refused");
  assert.equal(post.body.error, "Local authorization required");
});
