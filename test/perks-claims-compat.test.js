"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const ROOT = path.resolve(__dirname, "..");
const CLAIMS = pathToFileURL(path.join(ROOT, "dashboard", "src", "lib", "perks-claims.mjs")).href;

test("changing a card's claim cycle keeps the old cycle's claim history", async () => {
  const { normalizePerkClaims, migrateLegacyPerkClaims } = await import(CLAIMS);
  // ZCode used to be recorded as once; it is now daily.
  const zcode = { id: "zcode", claimCycles: ["daily"] };
  const blob = {
    schema: 3,
    providers: {
      zcode: {
        once: { last: "2026-11-12", count: 9, monthKey: "2026-11", monthCount: 9 },
        daily: { last: "2026-12-05", count: 2, monthKey: "2026-12", monthCount: 2 },
      },
    },
  };
  const normalized = normalizePerkClaims(blob, [zcode]);
  assert.equal(normalized.zcode.once.count, 9, "the old once count is not dropped");
  assert.equal(normalized.zcode.daily.count, 2);
  // The UI still only advertises daily, so a toggle cannot resurrect once.
  const { getPerkClaimCycles } = await import(CLAIMS);
  assert.deepEqual(getPerkClaimCycles(zcode), ["daily"]);

  // v2 data for a card whose monthly cycle was removed keeps the monthly record.
  const codearts = { id: "huawei_codearts", category: ["daily_claim"] };
  const v2 = { huawei_codearts: { daily: "2026-11-30", monthly: "2026-11-01" } };
  const migrated = migrateLegacyPerkClaims(v2, [codearts]);
  assert.equal(migrated.huawei_codearts.daily.count, 1);
  assert.equal(migrated.huawei_codearts.monthly.count, 1, "removed monthly record survives for audit");
});

test("MobileClaw history is re-valued at the corrected price, not the stored amount", async () => {
  const { computePerkEstimates } = await import(pathToFileURL(path.join(ROOT, "dashboard", "src", "lib", "perks-estimates.mjs")).href);
  const result = computePerkEstimates({
    providers: [{ id: "mobileclaw", claimCycles: ["daily", "monthly", "once"] }],
    claims: {
      mobileclaw: {
        daily: { last: "2026-12-05", count: 10, monthKey: "2026-12", monthCount: 10 },
        monthly: { last: "2026-12-01", count: 1, monthKey: "2026-12", monthCount: 1 },
        once: { last: "2026-11-20", count: 1 },
      },
    },
    claimDay: "2026-12-05",
    prices: { mobileclaw: { daily: 1.5, monthly: 15, once: 37.5 } },
  });
  assert.equal(result.totalClaimed, 67.5, "10 x 1.50 + 1 x 15 + 1 x 37.50");
  assert.equal(result.monthly, 30, "10 x 1.50 + 1 x 15");
});
test("offer ids are independent claim targets and legacy cycles fold into them", async () => {
  const {
    normalizePerkClaims, isPerkClaimed, perkOfferTarget, togglePerkClaim,
  } = await import(CLAIMS);
  const mobileclaw = {
    id: "mobileclaw",
    offers: [
      { offerId: "mobileclaw-daily", claimCycle: "daily", status: "active" },
      { offerId: "mobileclaw-monthly", claimCycle: "monthly", status: "active" },
      { offerId: "mobileclaw-new-user", claimCycle: "once", status: "active", eligibility: "new_user" },
    ],
  };
  const normalized = normalizePerkClaims({
    schema: 3,
    providers: {
      // Pre-offer history lives under the provider id.
      mobileclaw: { daily: { last: "2026-12-04", count: 5 } },
      "mobileclaw-daily": { daily: { last: "2026-12-05", count: 2 } },
      "mobileclaw-new-user": { once: { last: "2026-11-20", count: 1 } },
    },
  }, [mobileclaw]);
  assert.equal(normalized["mobileclaw-daily"].daily.count, 5, "provider history folds into the matching offer, not double-counted");
  assert.equal(normalized.mobileclaw, undefined, "matched provider cycles move to their offer");
  assert.equal(normalized["mobileclaw-new-user"].once.count, 1);

  const claims = {
    "mobileclaw-daily": { daily: { last: "2026-12-05", count: 1 } },
    "mobileclaw-monthly": { monthly: { last: "2026-12-01", count: 1 } },
  };
  assert.equal(isPerkClaimed(mobileclaw, claims, "2026-12-05"), false, "the new-user once offer is still unclaimed");

  const target = perkOfferTarget(mobileclaw.offers[2]);
  const next = togglePerkClaim(claims, target, "once", "2026-12-05");
  assert.equal(next["mobileclaw-new-user"].once.count, 1);
  assert.equal(next["mobileclaw-daily"].daily.count, 1, "claiming one offer does not touch another");
});
test("backfill normalization uses the revision time, not the claim date", async () => {
  const { normalizePerkBackfill } = await import(CLAIMS);
  const providers = [{ id: "devin" }];
  const readded = normalizePerkBackfill({
    schema: 2,
    cards: { devin: "2026-11-01" },
    removed: { devin: "2026-12-05T02:00:00.000Z" },
    revisions: { devin: "2026-12-05T03:00:00.000Z" },
  }, providers);
  assert.equal(readded.cards.devin, "2026-11-01");
  assert.equal(readded.revisions.devin, "2026-12-05T03:00:00.000Z");

  const removed = normalizePerkBackfill({
    schema: 2,
    cards: { devin: "2026-11-01" },
    removed: { devin: "2026-12-05T04:00:00.000Z" },
    revisions: { devin: "2026-12-05T03:00:00.000Z" },
  }, providers);
  assert.equal(removed.cards.devin, undefined);
  assert.equal(removed.removed.devin, "2026-12-05T04:00:00.000Z");
});
test("legacy provider history cannot erase a newer offer cancel/re-claim", async () => {
  const { normalizePerkClaims } = await import(CLAIMS);
  const { mergePerkClaims } = await import(pathToFileURL(path.join(ROOT, "dashboard", "src", "lib", "perks-sync-queue.mjs")).href);
  const mobileclaw = {
    id: "mobileclaw",
    offers: [{ offerId: "mobileclaw-daily", claimCycle: "daily", status: "active" }],
  };
  const legacy = { last: "2026-12-04", count: 10, monthKey: "2026-12", monthCount: 8 };
  const cloud = {
    schema: 3,
    providers: {
      mobileclaw: { daily: legacy },
      "mobileclaw-daily": {
        daily: {
          last: "2026-12-05", count: 2, cleared: "2026-12-05",
          monthKey: "2026-12", monthCount: 2, updatedAt: "2026-12-05T03:00:00.000Z",
        },
      },
    },
  };
  const normalized = normalizePerkClaims(cloud, [mobileclaw]);
  const merged = normalized["mobileclaw-daily"].daily;
  assert.equal(merged.count, 10, "legacy history still contributes the higher lifetime count");
  assert.equal(merged.cleared, "2026-12-05", "new offer cancel is preserved");
  assert.equal(merged.updatedAt, "2026-12-05T03:00:00.000Z");
  assert.equal(merged.monthCount, 8, "month history is kept without double-counting");

  // Same-day re-claim on the new offer: no cleared, newer updatedAt. The old
  // legacy cancel must not come back.
  const reclaim = normalizePerkClaims({
    schema: 3,
    providers: {
      mobileclaw: { daily: { last: "2026-12-05", count: 10, cleared: "2026-12-05", updatedAt: "2026-12-05T02:00:00.000Z" } },
      "mobileclaw-daily": { daily: { last: "2026-12-05", count: 10, updatedAt: "2026-12-05T04:00:00.000Z" } },
    },
  }, [mobileclaw]);
  assert.equal(reclaim["mobileclaw-daily"].daily.cleared, undefined, "re-claim stays un-cleared");

  // A genuine newer legacy write still wins the operation state (version time).
  const legacyNewer = normalizePerkClaims({
    schema: 3,
    providers: {
      mobileclaw: { daily: { last: "2026-12-05", count: 10, cleared: "2026-12-05", updatedAt: "2026-12-05T05:00:00.000Z" } },
      "mobileclaw-daily": { daily: { last: "2026-12-05", count: 10, updatedAt: "2026-12-05T04:00:00.000Z" } },
    },
  }, [mobileclaw]);
  assert.equal(legacyNewer["mobileclaw-daily"].daily.cleared, "2026-12-05");

  // Multi-device merge after download: the cancel survives a second device's
  // older claimed row and the count is not doubled.
  const remote = normalizePerkClaims({
    schema: 3,
    providers: {
      mobileclaw: { daily: { last: "2026-12-04", count: 10, monthKey: "2026-12", monthCount: 8 } },
      "mobileclaw-daily": { daily: { last: "2026-12-04", count: 9, monthKey: "2026-12", monthCount: 8 } },
    },
  }, [mobileclaw]);
  const multi = mergePerkClaims(normalized, remote, [mobileclaw]);
  assert.equal(multi["mobileclaw-daily"].daily.cleared, "2026-12-05");
  assert.equal(multi["mobileclaw-daily"].daily.count, 10);
  assert.equal(multi["mobileclaw-daily"].daily.monthCount, 8);

  // Re-normalizing the merged output is idempotent.
  const again = normalizePerkClaims({ schema: 3, providers: multi }, [mobileclaw]);
  assert.deepEqual(again["mobileclaw-daily"].daily, multi["mobileclaw-daily"].daily);
});
test("cancel from the offer survives a full download + legacy fold, and same-day re-claim clears it", async () => {
  const { normalizePerkClaims, togglePerkClaim, perkOfferTarget } = await import(CLAIMS);
  const mobileclaw = {
    id: "mobileclaw",
    offers: [{ offerId: "mobileclaw-daily", claimCycle: "daily", status: "active" }],
  };
  const day = "2026-12-05";
  const legacy = { last: "2026-12-04", count: 10, monthKey: "2026-12", monthCount: 8 };
  const cloud = {
    schema: 3,
    providers: {
      mobileclaw: { daily: legacy },
      "mobileclaw-daily": { daily: { last: day, count: 2, monthKey: "2026-12", monthCount: 2 } },
    },
  };
  const downloaded = normalizePerkClaims(cloud, [mobileclaw]);
  const target = perkOfferTarget(mobileclaw.offers[0]);
  const canceled = togglePerkClaim(downloaded, target, "daily", day);
  assert.equal(canceled["mobileclaw-daily"].daily.cleared, day);

  // Simulate the next download: the old provider row is still present.
  const redownloaded = normalizePerkClaims({
    schema: 3,
    providers: { ...canceled, mobileclaw: { daily: legacy } },
  }, [mobileclaw]);
  assert.equal(redownloaded["mobileclaw-daily"].daily.cleared, day, "cancel survives re-download");
  assert.equal(redownloaded["mobileclaw-daily"].daily.count, 10);

  const reclaimed = togglePerkClaim(redownloaded, target, "daily", day);
  assert.equal(reclaimed["mobileclaw-daily"].daily.cleared, undefined);
  const afterReclaim = normalizePerkClaims({
    schema: 3,
    providers: { ...reclaimed, mobileclaw: { daily: legacy } },
  }, [mobileclaw]);
  assert.equal(afterReclaim["mobileclaw-daily"].daily.cleared, undefined, "same-day re-claim survives re-download");
});

test("reverted offerId claims fold losslessly into standalone card ids and cycles", async () => {
  const { normalizePerkClaims } = await import(CLAIMS);
  const providers = [
    { id: "huawei_codearts", category: ["daily_claim", "monthly_claim"] },
    { id: "huawei_codearts_new", category: ["client"] },
    { id: "huawei_codearts_student", category: ["client"] },
    { id: "mobileclaw", category: ["daily_claim", "monthly_claim"] },
    { id: "mobileclaw_once", category: ["big_quota"] },
    { id: "monkeycode", category: ["client", "daily_claim"] },
    { id: "monkeycode_once", category: ["client"] },
    { id: "qoder_cn", category: ["client", "daily_claim"] },
    { id: "qoder_cn_gift", category: ["client"] },
    { id: "qoder", category: ["client", "daily_claim"] },
    { id: "qwen_work", category: ["client", "daily_claim"] },
    { id: "qwen_work_once", category: ["client"] },
    { id: "teleagent", category: ["client", "daily_claim", "monthly_claim"] },
    { id: "teleagent_once", category: ["client"] },
    { id: "zcode", category: ["client"] },
  ];
  const blob = {
    schema: 3,
    providers: {
      huawei_codearts: {
        daily: { last: "2026-12-04", count: 30, monthKey: "2026-12", monthCount: 2 },
        monthly: { last: "2026-12-01", count: 3, monthKey: "2026-12", monthCount: 1 },
      },
      "codearts-daily": {
        daily: { last: "2026-12-08", count: 32, monthKey: "2026-12", monthCount: 4, updatedAt: "2026-12-08T15:54:00.000Z" },
      },
      "codearts-new-user": { once: { last: "2026-12-06", count: 1 } },
      "qoder-cn-daily-credits": { daily: { last: "2026-12-08", count: 76 } },
      "qoder-cn-new-gift": { once: { last: "2026-12-06", count: 1 } },
      "teleagent-daily": { daily: { last: "2026-12-08", count: 34 } },
      "teleagent-monthly": { monthly: { last: "2026-12-01", count: 2 } },
      "teleagent-first-login": { once: { last: "2026-12-06", count: 1 } },
      zcode: { once: { last: "2026-11-13", count: 48 }, daily: { last: "2026-12-08", count: 1 } },
    },
  };
  const out = normalizePerkClaims(blob, providers);
  assert.equal(out.huawei_codearts.daily.count, 32, "offer daily folds into card and takes higher count");
  assert.equal(out.huawei_codearts.monthly.count, 3, "restored monthly_claim keeps old monthly count");
  assert.equal(out.huawei_codearts_new.once.count, 1);
  assert.equal(out.qoder_cn.daily.count, 76);
  assert.equal(out.qoder_cn_gift.once.count, 1);
  assert.equal(out.teleagent.daily.count, 34);
  assert.equal(out.teleagent.monthly.count, 2);
  assert.equal(out.teleagent_once.once.count, 1);
  assert.equal(out.zcode.once.count, 48, "restored once count returns");
  assert.equal(out.zcode.daily.count, 1, "daily record is preserved alongside restored once");
});
