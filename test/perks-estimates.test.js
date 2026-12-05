"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const ROOT = path.resolve(__dirname, "..");
const EST = pathToFileURL(path.join(ROOT, "dashboard", "src", "lib", "perks-estimates.mjs")).href;
const TIME = pathToFileURL(path.join(ROOT, "dashboard", "src", "lib", "perks-time.mjs")).href;

const PROVIDERS = [
  { id: "daily", category: ["daily_claim"] },
  { id: "monthly", category: ["monthly_claim"] },
  { id: "once", category: ["permanent_free"] },
  { id: "ended", category: ["daily_claim"], endsAt: "2026-12-04" },
  { id: "retired", category: ["daily_claim"], retired: true },
];

test("today's number counts only active, unclaimed, audited offers", async () => {
  const { computePerkEstimates } = await import(EST);
  const result = computePerkEstimates({
    providers: PROVIDERS,
    claims: { monthly: { monthly: { last: "2026-12-01", count: 1 } } },
    claimDay: "2026-12-05",
    prices: { daily: { daily: 2 }, monthly: { monthly: 10 }, once: { once: 5 }, ended: { daily: 9 }, retired: { daily: 9 } },
    nowMs: Date.parse("2026-12-05T12:00:00+08:00"),
  });
  assert.equal(result.claimable, 7, "daily 2 + once 5; claimed monthly/ended/retired excluded");
  assert.deepEqual(result.claimableOffers.map((o) => o.offerId).sort(), ["daily", "once"]);
  assert.equal(result.monthly, 10);
  assert.equal(result.totalClaimed, 10);
});

test("AIHOT reference deals never override an audited price and skip counted=false/stale/expired", async () => {
  const { computePerkEstimates } = await import(EST);
  const result = computePerkEstimates({
    providers: [{ id: "audited", category: ["permanent_free"] }, { id: "aihot", category: ["permanent_free"] }],
    claimDay: "2026-12-05",
    prices: { audited: { once: 4 } },
    nowMs: Date.parse("2026-12-05T12:00:00+08:00"),
    aihotItems: [
      { cardId: "audited", provider: "p1", kind: "once", yuan: 99, counted: true },
      { cardId: "aihot", provider: "p2", kind: "once", yuan: 6, counted: true },
      { cardId: "aihot", provider: "p2", kind: "once", yuan: 6, counted: true },
      { cardId: "aihot", provider: "p3", kind: "once", yuan: 50, counted: false },
      { cardId: "aihot", provider: "p4", kind: "once", yuan: 50, stale: true },
      { cardId: "aihot", provider: "p5", kind: "once", yuan: 50, ends_at: "2026-12-04T23:59:59+08:00" },
      { provider: "unmapped", kind: "once", yuan: 80, counted: true },
      { cardId: "aihot", provider: "p6", kind: "once", yuan: Number.NaN, counted: true },
    ],
  });
  assert.equal(result.claimable, 10, "audited 4 + one deduped AIHOT 6; all unsafe deals excluded");
  assert.deepEqual(result.claimableOffers.map((o) => o.source).sort(), ["aihot", "audit"]);
});

test("a removed benefit keeps its claim count but contributes zero value", async () => {
  const { computePerkEstimates } = await import(EST);
  const result = computePerkEstimates({
    providers: [{ id: "codearts", category: ["daily_claim"] }],
    claims: { codearts: { daily: { last: "2026-12-01", count: 3, monthKey: "2026-12", monthCount: 3 }, monthly: { last: "2026-11-01", count: 2 } } },
    claimDay: "2026-12-05",
    prices: { codearts: { daily: 2.45 } },
  });
  assert.equal(result.totalClaimed, 7.35);
  assert.equal(result.monthly, 7.35);
  assert.equal(result.claimable, 2.45, "daily is still claimable today; the removed monthly benefit contributes 0");
});

test("deadline parsing uses Beijing time, including zone-less ISO and exact hour", async () => {
  const { parsePerkDeadline, perkDaysLeft, isPerkDeadlineEnded } = await import(TIME);
  assert.equal(
    parsePerkDeadline("2026-12-05"),
    Date.parse("2026-12-05T23:59:59.999+08:00"),
    "date-only is end of the Beijing day, not the browser day",
  );
  assert.equal(
    parsePerkDeadline("2026-12-05T02:00:00"),
    Date.parse("2026-12-05T02:00:00+08:00"),
    "zone-less ISO is Beijing time",
  );
  assert.equal(
    parsePerkDeadline("2026-12-04T18:00:00Z"),
    Date.parse("2026-12-04T18:00:00Z"),
    "explicit Z is absolute",
  );
  const justAfter = Date.parse("2026-12-05T02:00:01+08:00");
  assert.equal(isPerkDeadlineEnded("2026-12-05T02:00:00+08:00", justAfter), true);
  assert.equal(isPerkDeadlineEnded("2026-12-05T02:00:00+08:00", justAfter - 2000), false);
  const left = perkDaysLeft("2026-12-05T02:00:00+08:00", Date.parse("2026-12-05T00:30:00+08:00"));
  assert.equal(left.ended, false);
  assert.equal(left.hours, 2);
  assert.equal(perkDaysLeft("not-a-date", Date.now()), null);
});
test("offer cards value each offer independently and never assume special eligibility", async () => {
  const { computePerkEstimates } = await import(EST);
  const mobileclaw = {
    id: "mobileclaw",
    offers: [
      { offerId: "m-daily", claimCycle: "daily", kind: "free", eligibility: "real_name", estimateYuan: 1.5, status: "active" },
      { offerId: "m-monthly", claimCycle: "monthly", kind: "free", eligibility: "real_name", estimateYuan: 15, status: "active" },
      { offerId: "m-new", claimCycle: "once", kind: "new_user", eligibility: "new_user", estimateYuan: 37.5, status: "active" },
    ],
  };
  const codearts = {
    id: "codearts",
    offers: [
      { offerId: "c-new", claimCycle: "once", kind: "new_user", eligibility: "new_user", estimateYuan: 14.7, status: "active" },
      { offerId: "c-student", claimCycle: "once", kind: "student", eligibility: "student", estimateYuan: 196, status: "active" },
      { offerId: "c-daily", claimCycle: "daily", kind: "free", eligibility: "none", estimateYuan: 2.45, status: "active" },
      { offerId: "c-contest", claimCycle: "once", kind: "contest", eligibility: "contest", estimateYuan: 245, status: "active" },
      { offerId: "c-paid", claimCycle: "none", kind: "paid_promotion", eligibility: "paid", estimateYuan: null, status: "active" },
    ],
  };
  const fresh = computePerkEstimates({
    providers: [mobileclaw, codearts],
    claimDay: "2026-12-05",
    nowMs: Date.parse("2026-12-05T12:00:00+08:00"),
  });
  assert.equal(fresh.claimable, 18.95, "daily/monthly 16.5 + CodeArts daily 2.45; conditional offers are not assumed");
  assert.deepEqual(fresh.claimableOffers.map((o) => o.offerId).sort(), ["c-daily", "m-daily", "m-monthly"]);

  const claimed = computePerkEstimates({
    providers: [mobileclaw, codearts],
    claimDay: "2026-12-05",
    nowMs: Date.parse("2026-12-05T12:00:00+08:00"),
    claims: {
      "m-daily": { daily: { last: "2026-12-05", count: 3, monthKey: "2026-12", monthCount: 3 } },
      "m-monthly": { monthly: { last: "2026-12-01", count: 1, monthKey: "2026-12", monthCount: 1 } },
      "m-new": { once: { last: "2026-11-20", count: 1 } },
      "c-student": { once: { last: "2026-11-25", count: 1 } },
    },
  });
  assert.equal(claimed.totalClaimed, 253, "3x1.5 + 15 + 37.5 + 196; paid promo contributes 0");
  assert.equal(claimed.monthly, 19.5);
  assert.equal(claimed.claimable, 2.45, "already claimed daily/monthly; CodeArts daily still open");
});
