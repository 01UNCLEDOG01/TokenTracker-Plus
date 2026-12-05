"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const ROOT = path.resolve(__dirname, "..");
const MODULE = pathToFileURL(path.join(ROOT, "dashboard", "src", "lib", "perks-sync-queue.mjs")).href;

const PROVIDERS = [
  { id: "a", category: ["daily_claim"] },
  { id: "b", category: ["monthly_claim"] },
  { id: "c", category: ["permanent_free"] },
];

function storage() {
  const map = new Map();
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: (key) => map.delete(key),
    map,
  };
}

function tick() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

test("rapid claims coalesce into one follow-up write with the latest state", async () => {
  const { createPerksSyncController } = await import(MODULE);
  const sent = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const statuses = [];
  const controller = createPerksSyncController({
    send: async (payload) => {
      sent.push(payload);
      if (sent.length === 1) await gate;
    },
    onStatus: (status) => statuses.push(status.state),
  });

  for (let i = 1; i <= 10; i += 1) {
    controller.enqueue({ schema: 3, claims: { a: { daily: { last: "2026-12-05", count: i } } } });
  }
  await tick();
  assert.equal(sent.length, 1, "only one write may be in flight");
  assert.equal(controller.hasPending(), true);

  release();
  await tick();
  await tick();
  assert.equal(sent.length, 2, "the coalesced follow-up must run after the first write");
  assert.equal(sent[1].claims.a.daily.count, 10, "the follow-up carries the latest local state");
  assert.ok(statuses.includes("syncing"));
  assert.equal(statuses.at(-1), "synced");
  assert.equal(controller.hasPending(), false);
});

test("a failed write is kept, retried with backoff, and survives a reload", async () => {
  const { createPerksSyncController, readPendingPerksSync, perksSyncQueueKey } = await import(MODULE);
  const queueKey = perksSyncQueueKey("user-1");
  const store = storage();
  const scheduled = [];
  let attempts = 0;
  const statuses = [];
  const controller = createPerksSyncController({
    storage: store,
    owner: "user-1",
    baseDelayMs: 1000,
    send: async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("HTTP 500");
    },
    onStatus: (status) => statuses.push(status),
    schedule: (fn, ms) => { scheduled.push({ fn, ms }); return scheduled.length; },
    cancel: () => {},
  });
  controller.enqueue({ schema: 3, claims: { b: { monthly: { last: "2026-12-01", count: 2 } } } });
  await tick();
  assert.equal(attempts, 1);
  assert.equal(statuses.at(-1).state, "error");
  assert.equal(scheduled[0].ms, 1000, "first retry uses the base delay");
  assert.ok(store.getItem(queueKey));
  assert.equal(readPendingPerksSync(store, "user-1").claims.b.monthly.count, 2);
  assert.equal(readPendingPerksSync(store, "user-2"), null, "another account cannot replay it");

  scheduled[0].fn();
  await tick();
  await tick();
  assert.equal(attempts, 2);
  assert.equal(statuses.at(-1).state, "synced");
  assert.equal(store.getItem(queueKey), null);
});

test("conflict merge keeps both devices' different perks and the higher count for the same perk", async () => {
  const { mergePerkClaims } = await import(MODULE);
  const local = {
    a: { daily: { last: "2026-12-05", count: 4, monthKey: "2026-12", monthCount: 3 } },
    b: { monthly: { last: "2026-12-01", count: 2 } },
  };
  const remote = {
    a: { daily: { last: "2026-12-04", count: 6, monthKey: "2026-12", monthCount: 5 } },
    c: { once: { last: "2026-11-01", count: 1 } },
  };
  const merged = mergePerkClaims(local, remote, PROVIDERS);
  assert.equal(merged.a.daily.count, 6, "higher lifetime count wins");
  assert.equal(merged.a.daily.last, "2026-12-05", "latest claim date is kept even when the other device has the higher count");
  assert.equal(merged.a.daily.monthCount, 5);
  assert.equal(merged.b.monthly.count, 2, "a perk only edited on one device survives");
  assert.equal(merged.c.once.count, 1);
  // Idempotent: merging the same remote again changes nothing.
  assert.deepEqual(mergePerkClaims(merged, remote, PROVIDERS), merged);
});

test("a fresh cancel is not erased by the server's older claimed row", async () => {
  const { mergePerkClaims } = await import(MODULE);
  const stored = { a: { daily: { last: "2026-12-05", count: 3 } } };
  const incoming = { a: { daily: { last: "2026-12-05", count: 3, cleared: "2026-12-05", updatedAt: "2026-12-05T02:00:00.000Z" } } };
  const merged = mergePerkClaims(incoming, stored, PROVIDERS);
  assert.equal(merged.a.daily.cleared, "2026-12-05");

  // A newer re-claim clears the marker again.
  const reclaimed = { a: { daily: { last: "2026-12-05", count: 3, updatedAt: "2026-12-05T03:00:00.000Z" } } };
  assert.equal(mergePerkClaims(reclaimed, merged, PROVIDERS).a.daily.cleared, undefined);
});

test("backfill keeps the newer event and honours tombstones", async () => {
  const { mergePerkBackfill } = await import(MODULE);
  const merged = mergePerkBackfill(
    { schema: 1, cards: { a: "2026-10-01", b: "2026-09-01" } },
    { schema: 1, cards: { b: "2026-08-15", c: "2026-07-01" } },
  );
  assert.deepEqual(merged.cards, { a: "2026-10-01", b: "2026-09-01", c: "2026-07-01" });

  const tombstone = mergePerkBackfill(
    { schema: 2, cards: { devin: "2026-11-01" }, revisions: { devin: "2026-11-01T00:00:00.000Z" } },
    { schema: 2, cards: {}, removed: { devin: "2026-12-05T02:00:00.000Z" }, revisions: { devin: "2026-12-05T02:00:00.000Z" } },
  );
  assert.equal(tombstone.cards.devin, undefined);
  assert.equal(tombstone.removed.devin, "2026-12-05T02:00:00.000Z");

  // An old client's v1 card cannot resurrect it.
  const oldClient = mergePerkBackfill(tombstone, { schema: 1, cards: { devin: "2026-11-01" } });
  assert.equal(oldClient.cards.devin, undefined);
});
test("merge keeps offer-keyed claims, not just the provider id", async () => {
  const { mergePerkClaims } = await import(MODULE);
  const providers = [{ id: "mobileclaw", offers: [{ offerId: "mc-daily", claimCycle: "daily" }, { offerId: "mc-monthly", claimCycle: "monthly" }] }];
  const merged = mergePerkClaims(
    { "mc-daily": { daily: { last: "2026-12-05", count: 4 } } },
    { "mc-monthly": { monthly: { last: "2026-12-01", count: 1 } } },
    providers,
  );
  assert.equal(merged["mc-daily"].daily.count, 4);
  assert.equal(merged["mc-monthly"].monthly.count, 1);
});
test("an in-flight write is durable and resumes after a page reload", async () => {
  const { createPerksSyncController, readPendingPerksSyncState, perksSyncQueueKey } = await import(MODULE);
  const store = storage();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const sent = [];
  const controller = createPerksSyncController({
    storage: store,
    owner: "user-1",
    send: async (payload) => { sent.push(payload); await gate; },
  });
  controller.enqueue({ schema: 3, providers: { a: { daily: { last: "2026-12-05", count: 1 } } }, backfill: { schema: 2, cards: {}, removed: {}, revisions: {} } });
  await tick();
  const persisted = readPendingPerksSyncState(store, "user-1");
  assert.equal(persisted.state, "inflight");
  assert.equal(persisted.payload.providers.a.daily.count, 1);

  // A new page/controller sees the inflight payload and resends it.
  const resent = [];
  const reloaded = createPerksSyncController({
    storage: store,
    owner: "user-1",
    send: async (payload) => { resent.push(payload); },
  });
  reloaded.resume();
  await tick();
  await tick();
  assert.equal(resent.length, 1);
  assert.equal(resent[0].providers.a.daily.count, 1);
  release();
});

test("a pending write from account A is never replayed to account B", async () => {
  const { createPerksSyncController, writePendingPerksSync, readPendingPerksSyncState, perksSyncQueueKey } = await import(MODULE);
  const store = storage();
  writePendingPerksSync(store, { schema: 3, providers: { a: { daily: { last: "2026-12-05", count: 1 } } } }, "user-a", "inflight");
  assert.ok(store.getItem(perksSyncQueueKey("user-a")));
  assert.equal(readPendingPerksSyncState(store, "user-b"), null);
  const sent = [];
  const controller = createPerksSyncController({
    storage: store,
    owner: "user-b",
    send: async (payload) => { sent.push(payload); },
  });
  controller.resume();
  await tick();
  assert.equal(sent.length, 0, "account A's payload must not be sent as account B");
});
test("a stopped account's late success cannot clear the next account's queue", async () => {
  const { createPerksSyncController, readPendingPerksSyncState } = await import(MODULE);
  const store = storage();
  let releaseA;
  const gateA = new Promise((resolve) => { releaseA = resolve; });
  const a = createPerksSyncController({
    storage: store,
    owner: "user-a",
    send: async () => { await gateA; },
  });
  a.enqueue({ schema: 3, providers: { a: { daily: { last: "2026-12-05", count: 1 } } } });
  await tick();

  let releaseB;
  const gateB = new Promise((resolve) => { releaseB = resolve; });
  const b = createPerksSyncController({
    storage: store,
    owner: "user-b",
    send: async () => { await gateB; },
  });
  b.enqueue({ schema: 3, providers: { b: { daily: { last: "2026-12-05", count: 2 } } } });
  await tick();

  a.stop();
  releaseA();
  await tick();
  await tick();
  const pending = readPendingPerksSyncState(store, "user-b");
  assert.equal(pending.state, "inflight");
  assert.equal(pending.payload.providers.b.daily.count, 2);
  releaseB();
});
test("A's offline queue survives B's successful sync and resumes when A returns", async () => {
  const { createPerksSyncController, writePendingPerksSync, readPendingPerksSyncState, perksSyncQueueKey } = await import(MODULE);
  const store = storage();
  const aPayload = { schema: 3, providers: { a: { daily: { last: "2026-12-05", count: 1 } } }, backfill: { schema: 2, cards: {}, removed: {}, revisions: {} } };
  writePendingPerksSync(store, aPayload, "user-a", "pending");

  const bSent = [];
  const b = createPerksSyncController({ storage: store, owner: "user-b", send: async (payload) => { bSent.push(payload); } });
  b.enqueue({ schema: 3, providers: { b: { daily: { last: "2026-12-05", count: 2 } } }, backfill: { schema: 2, cards: {}, removed: {}, revisions: {} } });
  await tick();
  await tick();
  assert.equal(bSent.length, 1, "B syncs its own queue");
  assert.equal(readPendingPerksSyncState(store, "user-b"), null);
  assert.ok(store.getItem(perksSyncQueueKey("user-a")), "B must not clear A's queue");

  const aSent = [];
  const a = createPerksSyncController({ storage: store, owner: "user-a", send: async (payload) => { aSent.push(payload); } });
  a.resume();
  await tick();
  await tick();
  assert.equal(aSent.length, 1, "A resumes its own queue");
  assert.equal(aSent[0].providers.a.daily.count, 1);
  assert.equal(readPendingPerksSyncState(store, "user-a"), null);
});
test("a duplicate old backfill submit keeps the newer re-add revision", async () => {
  const { mergePerkBackfill } = await import(MODULE);
  const current = {
    schema: 2,
    cards: { devin: "2026-11-01" },
    removed: {},
    revisions: { devin: "2026-12-05T03:00:00.000Z" },
  };
  const merged = mergePerkBackfill(current, { schema: 1, cards: { devin: "2026-11-01" } });
  assert.equal(merged.cards.devin, "2026-11-01");
  assert.equal(merged.revisions.devin, "2026-12-05T03:00:00.000Z");
});
