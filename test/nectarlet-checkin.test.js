"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createCheckinHandler } = require("../src/lib/nectarlet/checkin");
const { createAdapterRegistry, createClaimRunner } = require("../src/lib/nectarlet/welfare/claims");

const url = new URL("http://127.0.0.1:7680/functions/tokentracker-perks-checkin");
const trusted = { host: url.host, origin: url.origin, "x-nectarlet-action": "daily-checkin", "sec-fetch-site": "same-origin" };
async function request(handler, method = "POST", headers = {}, search = "") {
  let status, payload;
  const result = await handler({ method, headers: { ...trusted, ...headers } }, {
    writeHead(code, values) {
      status = code;
      assert.equal(values["Cache-Control"], "no-store");
    },
    end(value) { payload = JSON.parse(value); },
  }, new URL(url.href + search));
  assert.equal(result, true);
  return { status, payload };
}

function runnerWith(adapter, accounts = [{ id: "acc0001", platform: "workbuddy", label: "", disabled: false }], now = () => 10, extra = {}) {
  return createClaimRunner({
    registry: createAdapterRegistry(adapter ? [adapter] : []),
    listAccounts: () => accounts,
    history: { read: () => [], append: () => {} },
    now,
    ...extra,
  });
}

test("daily claim results are per-account and only real grants carry credit", async () => {
  const runner = runnerWith({
    id: "workbuddy",
    claim: async ({ account }) => (account.id === "acc0001"
      ? { status: "claimed", credit: 30 }
      : { status: "already", credit: 999 }),
  }, [
    { id: "acc0001", platform: "workbuddy", label: "", disabled: false },
    { id: "acc0002", platform: "workbuddy", label: "", disabled: false },
  ]);
  const { status, payload } = await request(createCheckinHandler({ runner }));
  assert.equal(status, 200);
  assert.deepEqual(payload.results, [
    { source: "workbuddy", accountId: "acc0001", status: "claimed", credit: 30 },
    { source: "workbuddy", accountId: "acc0002", status: "already", credit: null },
  ]);
});

test("a platform without an adapter reports unsupported and keeps the surface unavailable", async () => {
  const runner = runnerWith(null);
  assert.deepEqual((await request(createCheckinHandler({ runner }), "GET")).payload,
    { available: false, active: false, wait: 0 });
  assert.equal((await request(createCheckinHandler({ runner }))).status, 409);
});

test("render, invalid origin, foreign input and non-actions cannot launch a claim", async () => {
  let runs = 0;
  const adapter = { id: "workbuddy", claim: async () => { runs += 1; return { status: "already" }; } };
  const handler = createCheckinHandler({ runner: runnerWith(adapter) });
  assert.deepEqual((await request(handler, "GET")).payload, { available: true, active: false, wait: 0 });
  for (const headers of [{ origin: undefined }, { origin: "http://localhost:7680" }, { host: "elsewhere.invalid" },
    { "sec-fetch-site": "cross-site" }, { "x-nectarlet-action": undefined }]) {
    assert.equal((await request(handler, "POST", headers)).status, 403);
  }
  assert.equal((await request(handler, "POST", { "content-length": "10" })).status, 400);
  assert.equal((await request(handler, "POST", {}, "?account=1")).status, 400);
  assert.equal((await request(handler, "DELETE")).status, 405);
  assert.equal(runs, 0);
  assert.equal((await request(createCheckinHandler({ disabled: true }))).status, 409);
});

test("only one run at a time, cooldown applies even after uncertain failures", async () => {
  let now = 10, finish, calls = 0;
  const adapter = {
    id: "workbuddy",
    claim: () => {
      if (++calls > 1) throw new Error("private");
      return new Promise((resolve) => { finish = () => resolve({ status: "claimed", credit: 5 }); });
    },
  };
  const handler = createCheckinHandler({
    runner: runnerWith(adapter, undefined, () => now, { cooldownMs: 0 }),
  });
  const initial = request(handler);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal((await request(handler)).status, 409);
  assert.equal((await request(handler, "GET")).payload.active, true);
  finish();
  assert.equal((await initial).status, 200);
  assert.equal((await request(handler)).status, 409);
  assert.equal(calls, 1);
  now += 60_000;
  // An adapter that throws is reported as a per-account failure with the failure
  // visible in the batch result, not as an opaque 502: the owner needs to know
  // which account failed and why the next attempt is throttled.
  assert.deepEqual(await request(handler), {
    status: 200,
    payload: { results: [{ source: "workbuddy", accountId: "acc0001", status: "failed", credit: null }], wait: 60 },
  });
  assert.equal(calls, 2);
});
