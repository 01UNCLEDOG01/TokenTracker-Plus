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
  const { createPerksSyncController, readPendingPerksSync, PERKS_SYNC_PENDING_KEY } = await import(MODULE);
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
  assert.ok(store.getItem(PERKS_SYNC_PENDING_KEY));
  assert.equal(readPendingPerksSync(store, "user-1").claims.b.monthly.count, 2);
  assert.equal(readPendingPerksSync(store, "user-2"), null, "another account cannot replay it");

  scheduled[0].fn();
  await tick();
  await tick();
  assert.equal(attempts, 2);
  assert.equal(statuses.at(-1).state, "synced");
  assert.equal(store.getItem(PERKS_SYNC_PENDING_KEY), null);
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
  assert.equal(merged.a.daily.last, "2026-12-04");
  assert.equal(merged.a.daily.monthCount, 5);
  assert.equal(merged.b.monthly.count, 2, "a perk only edited on one device survives");
  assert.equal(merged.c.once.count, 1);
  // Idempotent: merging the same remote again changes nothing.
  assert.deepEqual(mergePerkClaims(merged, remote, PROVIDERS), merged);
});

test("a same-day unclaim on one device does not erase a claim from another", async () => {
  const { mergePerkClaims } = await import(MODULE);
  const local = { a: { daily: { last: "2026-12-05", count: 3, cleared: "2026-12-05" } } };
  const remote = { a: { daily: { last: "2026-12-05", count: 3 } } };
  const merged = mergePerkClaims(local, remote, PROVIDERS);
  assert.equal(merged.a.daily.cleared, undefined);
});

test("backfill merges by union and keeps the earliest actual claim date", async () => {
  const { mergePerkBackfill } = await import(MODULE);
  const merged = mergePerkBackfill(
    { schema: 1, cards: { a: "2026-10-01", b: "2026-09-01" } },
    { schema: 1, cards: { b: "2026-08-15", c: "2026-07-01" } },
  );
  assert.deepEqual(merged.cards, { a: "2026-10-01", b: "2026-08-15", c: "2026-07-01" });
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
