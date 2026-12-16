// @vitest-environment node
import { describe, it, expect } from "vitest";
import {
  getPerkClaimDay, nextPerkClaimDayDelay, getPerkClaimCycles, getPerkClaimDate,
  getPerkClaimStreak, isPerkClaimed, normalizePerkClaims, migrateLegacyPerkClaims,
  togglePerkClaim, setPerkClaimDate, PERKS_CLAIMS_KEY, PERKS_LEGACY_CLAIMS_KEY, PERKS_V1_CLAIMS_KEY,
} from "./perks-claims.mjs";
import zh from "../content/i18n/zh/core.json";
import zhTw from "../content/i18n/zh-TW/core.json";
import ja from "../content/i18n/ja/core.json";
import ko from "../content/i18n/ko/core.json";
import de from "../content/i18n/de/core.json";

const mixed = { id: "mixed", category: ["daily_claim", "monthly_claim"] };
const once = { id: "once", category: ["permanent_free"] };

describe("perk claim calendar and state (schema 3: {last, count})", () => {
  it("uses Beijing day boundaries and calculates the next midnight", () => {
    const before = Date.parse("2026-10-31T15:59:59.000Z");
    expect(getPerkClaimDay(before)).toBe("2026-10-31");
    expect(nextPerkClaimDayDelay(before)).toBe(1_000);
    expect(getPerkClaimDay(before + 1_000)).toBe("2026-11-01");
    expect(nextPerkClaimDayDelay(before + 1_000)).toBe(86_400_000);
    expect(getPerkClaimDay(Date.parse("2026-12-31T16:00:00Z"))).toBe("2027-01-01");
    expect(getPerkClaimDay(Date.parse("2024-02-29T16:00:00Z"))).toBe("2024-03-01");
  });
  it("resets daily and monthly independently; one-time records stay claimed", () => {
    const claims = {
      mixed: { daily: { last: "2026-11-03", count: 4 }, monthly: { last: "2026-11-01", count: 2 } },
      once: { once: { last: "2026-10-01", count: 1 } },
    };
    expect(getPerkClaimCycles(mixed)).toEqual(["daily", "monthly"]);
    // 显式 claimCycles：一张条目展开 daily+once（ima 每日 50 算力 + 新人 500 算力），
    // 非法值被过滤、非法数组回退 category 推导（2026-11-14）。
    const ima = { id: "tencent_ima", category: ["client", "daily_claim"], claimCycles: ["daily", "once", "bogus"] };
    expect(getPerkClaimCycles(ima)).toEqual(["daily", "once"]);
    expect(getPerkClaimCycles({ id: "bad", category: ["daily_claim"], claimCycles: ["nope"] })).toEqual(["daily"]);
    expect(getPerkClaimCycles({ id: "bad2", claimCycles: "daily" })).toEqual(["once"]);
    expect(getPerkClaimDate(ima, { tencent_ima: { once: { last: "2026-11-14", count: 1 } } }, "once", "2026-11-14")).toBe("2026-11-14");
    expect(getPerkClaimStreak(ima, { tencent_ima: { once: { last: "2026-11-14", count: 1 } } }, "once")).toBe(1);
    expect(isPerkClaimed(mixed, claims, "2026-11-03")).toBe(true);
    expect(getPerkClaimDate(mixed, claims, "daily", "2026-11-04")).toBeNull();
    expect(getPerkClaimDate(mixed, claims, "monthly", "2026-11-30")).toBe("2026-11-01");
    expect(getPerkClaimDate(mixed, claims, "monthly", "2026-12-01")).toBeNull();
    expect(isPerkClaimed(mixed, claims, "2026-11-04", "monthly_claim")).toBe(true);
    expect(isPerkClaimed(once, claims, "2027-01-01")).toBe(true);
    expect(getPerkClaimStreak(mixed, claims, "daily")).toBe(4);
    expect(getPerkClaimStreak(once, claims, "once")).toBe(1);
    expect(getPerkClaimStreak(mixed, claims, "once")).toBe(0);
  });
  it("ignores malformed and future records instead of hiding reminders", () => {
    const raw = { schema: 3, providers: { mixed: { daily: { last: "2026-02-30", count: 3 }, monthly: { last: "2026-11-20", count: 1 } }, unknown: { once: { last: "2026-11-01", count: 1 } } } };
    const claims = normalizePerkClaims(raw, [mixed, once]);
    // A corrupt `last` is dropped as a reminder, but the lifetime count
    // survives as an unclaimed entry — brightness never regresses.
    expect(claims).toEqual({ mixed: { daily: { count: 3 }, monthly: { last: "2026-11-20", count: 1 } } });
    expect(isPerkClaimed(mixed, claims, "2026-11-03", "monthly_claim")).toBe(false);
    expect(normalizePerkClaims({ schema: 2, providers: raw.providers }, [mixed])).toEqual({});
    expect(normalizePerkClaims([], [mixed])).toEqual({});
  });
  it("migrates v2 string entries and v1 whole-card entries into {last, count:1}", () => {
    const v2 = { schema: 2, providers: { mixed: { daily: "2026-11-01", monthly: "2026-11-01" }, once: { once: "2026-10-01" } } };
    expect(migrateLegacyPerkClaims(v2, [mixed, once])).toEqual({
      mixed: { daily: { last: "2026-11-01", count: 1 }, monthly: { last: "2026-11-01", count: 1 } },
      once: { once: { last: "2026-10-01", count: 1 } },
    });
    const v1 = { mixed: "2026-11-01", once: "2026-10-01", unknown: "2026-11-01" };
    expect(migrateLegacyPerkClaims(v1, [mixed, once])).toEqual({
      mixed: { daily: { last: "2026-11-01", count: 1 }, monthly: { last: "2026-11-01", count: 1 } },
      once: { once: { last: "2026-10-01", count: 1 } },
    });
    expect(v1.mixed).toBe("2026-11-01");
    expect(PERKS_LEGACY_CLAIMS_KEY).toContain("v2");
    expect(PERKS_V1_CLAIMS_KEY).toContain("v1");
    expect(PERKS_CLAIMS_KEY).toContain("v3");
  });
  it("toggle counts lifetime claims and never regresses the streak on unclaim", () => {
    const empty = {};
    // First claim: count 1.
    const first = togglePerkClaim(empty, mixed, "daily", "2026-11-01");
    expect(first.mixed.daily).toEqual({ last: "2026-11-01", count: 1, monthKey: "2026-11", monthCount: 1, updatedAt: expect.any(String) });
    // Next day re-claim: count 2.
    const second = togglePerkClaim(first, mixed, "daily", "2026-11-02");
    expect(second.mixed.daily).toEqual({ last: "2026-11-02", count: 2, monthKey: "2026-11", monthCount: 2, updatedAt: expect.any(String) });
    // Unclaim marks the day cleared: reads as not-claimed, lifetime count kept.
    const unclaimed = togglePerkClaim(second, mixed, "daily", "2026-11-02");
    expect(unclaimed.mixed.daily).toEqual({ last: "2026-11-02", count: 2, monthKey: "2026-11", monthCount: 2, cleared: "2026-11-02", updatedAt: expect.any(String) });
    expect(getPerkClaimStreak(mixed, unclaimed, "daily")).toBe(2);
    expect(getPerkClaimDate(mixed, unclaimed, "daily", "2026-11-02")).toBeNull();
    // Same-day re-claim restores the mark WITHOUT bumping count — 领取→取消→领取
    // 不得反复刷 ×N（AIHOT 口径：一天一次，站主 2026-11-12）。
    const reclaimed = togglePerkClaim(unclaimed, mixed, "daily", "2026-11-02");
    expect(reclaimed.mixed.daily).toEqual({ last: "2026-11-02", count: 2, monthKey: "2026-11", monthCount: 2, updatedAt: expect.any(String) });
    // Toggle again → unclaimed again, count still 2.
    const toggledAgain = togglePerkClaim(reclaimed, mixed, "daily", "2026-11-02");
    expect(toggledAgain.mixed.daily.count).toBe(2);
    // Next day is a fresh day: count 3.
    const nextDay = togglePerkClaim(toggledAgain, mixed, "daily", "2026-11-03");
    expect(nextDay.mixed.daily).toEqual({ last: "2026-11-03", count: 3, monthKey: "2026-11", monthCount: 3, updatedAt: expect.any(String) });
    // The other period stays untouched.
    expect(reclaimed.mixed.monthly).toBeUndefined();
    expect(() => togglePerkClaim(empty, mixed, "once", "2026-11-03")).toThrow(TypeError);
  });
  it("tracks the in-month claim count that feeds 本月已领到 (站主 2026-11-21)", () => {
    // 每次领取在当月累加，换月重置为 1；取消不回退、恢复不重复计数（与累计同口径）。
    const nov1 = togglePerkClaim({}, mixed, "daily", "2026-11-01");
    expect(nov1.mixed.daily.monthKey).toBe("2026-11");
    expect(nov1.mixed.daily.monthCount).toBe(1);
    const nov15 = togglePerkClaim(nov1, mixed, "daily", "2026-11-15");
    expect(nov15.mixed.daily.monthCount).toBe(2);
    const unclaimed = togglePerkClaim(nov15, mixed, "daily", "2026-11-15");
    expect(unclaimed.mixed.daily.monthCount).toBe(2);
    const reclaimed = togglePerkClaim(unclaimed, mixed, "daily", "2026-11-15");
    expect(reclaimed.mixed.daily.monthCount).toBe(2);
    const dec1 = togglePerkClaim(reclaimed, mixed, "daily", "2026-12-01");
    expect(dec1.mixed.daily.monthKey).toBe("2026-12");
    expect(dec1.mixed.daily.monthCount).toBe(1);
    // normalize 原样保留月度计数：服务端 blob 采纳走 normalize，丢了就蒸发
    const round = normalizePerkClaims({ schema: 3, providers: { mixed: dec1.mixed } }, [mixed]);
    expect(round.mixed.daily.monthKey).toBe("2026-12");
    expect(round.mixed.daily.monthCount).toBe(1);
    // 非法 monthKey/monthCount 被清洗（旧字段缺失则不出现在结果里）
    const dirty = normalizePerkClaims({ schema: 3, providers: { mixed: { daily: { last: "2026-11-01", count: 2, monthKey: "2026-1", monthCount: 0 } } } }, [mixed]);
    expect(dirty.mixed.daily.monthKey).toBeUndefined();
    expect(dirty.mixed.daily.monthCount).toBeUndefined();
  });
  it("backfilled monthly claim date survives unclaim→reclaim and validates bounds", () => {
    // 月领 11-05 标记 → 补记到真实领取日 11-02（站主 2026-11-13）
    const marked = togglePerkClaim({}, mixed, "monthly", "2026-11-05");
    expect(marked.mixed.monthly).toEqual({ last: "2026-11-05", count: 1, monthKey: "2026-11", monthCount: 1, updatedAt: expect.any(String) });
    const backfilled = setPerkClaimDate(marked, mixed, "monthly", "2026-11-02", "2026-11-13");
    expect(backfilled.mixed.monthly).toEqual({ last: "2026-11-02", count: 1, monthKey: "2026-11", monthCount: 1, updatedAt: expect.any(String) });
    // 取消→同月再标记：恢复标记时保留补记过的原日期（不得被再标记日覆盖）
    const unclaimed = togglePerkClaim(backfilled, mixed, "monthly", "2026-11-13");
    expect(getPerkClaimDate(mixed, unclaimed, "monthly", "2026-11-13")).toBeNull();
    const reclaimed = togglePerkClaim(unclaimed, mixed, "monthly", "2026-11-13");
    expect(reclaimed.mixed.monthly.last).toBe("2026-11-02");
    expect(reclaimed.mixed.monthly.count).toBe(1);
    // 约束：未来日期 / 跨月日期 / 无已领取记录 → 原样返回（引用不变）
    expect(setPerkClaimDate(backfilled, mixed, "monthly", "2026-11-20", "2026-11-13")).toBe(backfilled);
    expect(setPerkClaimDate(backfilled, mixed, "monthly", "2026-10-02", "2026-11-13")).toBe(backfilled);
    expect(setPerkClaimDate({}, mixed, "monthly", "2026-11-02", "2026-11-13")).toEqual({});
    // 一次性卡不受「本月」约束，但同样不得晚于今天
    const onceClaimed = togglePerkClaim({}, once, "once", "2026-10-20");
    expect(setPerkClaimDate(onceClaimed, once, "once", "2026-09-01", "2026-11-13").once.once.last).toBe("2026-09-01");
    expect(setPerkClaimDate(onceClaimed, once, "once", "2026-11-20", "2026-11-13")).toBe(onceClaimed);
  });
  it("defines reminder and album labels in every shipped translation registry", () => {
    for (const locale of [zh, zhTw, ja, ko, de]) {
      for (const key of [
        "perks.claim.daily_mark", "perks.claim.daily_claimed", "perks.claim.monthly_mark", "perks.claim.monthly_claimed",
        "perks.claim.adjust_date",
        "perks.album.title", "perks.album.collected", "perks.album.claimable", "perks.album.month", "perks.album.refresh", "perks.album.prev", "perks.album.next",
      ]) {
        expect(locale[key]).toBeTypeOf("string");
        expect(locale[key].length).toBeGreaterThan(0);
        if (key.endsWith("_claimed")) expect(locale[key]).toContain("{{date}}");
      }
      expect(locale["perks.album.page"]).toContain("{{page}}");
    }
  });
});