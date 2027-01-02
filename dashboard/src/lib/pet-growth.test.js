import { describe, expect, it } from "vitest";
import {
  GROWTH_STEPS, GROWTH_SIZES, BEE_STAGES, PET_STAGES,
  growthOf, stageNames, stageOf, tokensToNextStage, effectiveTally,
  applyHighWater, reconcileTally, unlockedOrnaments, formatGrowthTokens,
} from "./pet-growth";

describe("pet growth", () => {
  it("uses the Codex stage thresholds and display sizes", () => {
    expect(GROWTH_STEPS).toEqual([0, 1e6, 1e8, 1e9, 1e10, 1e11]);
    expect(GROWTH_SIZES).toEqual([44, 60, 80, 100, 120, 140]);
    expect(stageNames(true)).toEqual(BEE_STAGES);
    expect(stageNames(false)).toEqual(PET_STAGES);
    expect(stageOf(true, 5)).toBe("蜂王");
    expect(stageOf(false, 5)).toBe("传奇");
  });

  it("maps cumulative tokens to the exact stage at each threshold", () => {
    GROWTH_STEPS.forEach((step, k) => {
      expect(growthOf(step).k).toBe(k);
      expect(growthOf(step).size).toBeGreaterThanOrEqual(GROWTH_SIZES[k]);
      expect(growthOf(step).size).toBeLessThanOrEqual(GROWTH_SIZES[Math.min(5, k + 1)]);
    });
    expect(growthOf(GROWTH_STEPS[5]).k).toBe(5);
    expect(growthOf(GROWTH_STEPS[5]).p).toBe(1);
    expect(growthOf(GROWTH_STEPS[5]).size).toBe(140);
    expect(growthOf(GROWTH_STEPS[5] * 10).size).toBe(140);
  });

  it("never shrinks with zero, negative or NaN tokens", () => {
    expect(growthOf(0).k).toBe(0);
    expect(growthOf(0).size).toBe(44);
    expect(growthOf(-5).k).toBe(0);
    expect(growthOf(NaN).k).toBe(0);
    expect(growthOf(1e9).k).toBe(3);
    expect(growthOf(1e9 - 1).k).toBe(2);
  });

  it("computes progress toward the next stage", () => {
    expect(tokensToNextStage(0)).toBe(1e6);
    expect(tokensToNextStage(1e6)).toBe(1e8 - 1e6);
    expect(tokensToNextStage(1e11)).toBe(0);
    expect(tokensToNextStage(1e12)).toBe(0);
  });

  it("keeps shared and solo tallies independent and never sums them", () => {
    const base = { sharedTally: 2e8, soloTally: 3e6 };
    expect(effectiveTally({ ...base, mode: "shared" })).toBe(2e8);
    expect(effectiveTally({ ...base, mode: "solo" })).toBe(3e6);
    expect(effectiveTally({ mode: "solo" })).toBe(0);
    expect(effectiveTally({ mode: "shared", sharedTally: -10 })).toBe(0);
    expect(effectiveTally({ mode: "solo", soloTally: 1e6, highWater: 1e9 })).toBe(1e9);
  });

  it("preserves unlocked high-water marks after corrections", () => {
    expect(applyHighWater(1e6, 1e9)).toBe(1e9);
    expect(applyHighWater(1e10, 1e9)).toBe(1e10);
    expect(growthOf(applyHighWater(1e6, 1e9)).k).toBe(3);
  });

  it("unlocks ornaments from interaction flags", () => {
    expect(unlockedOrnaments()).toEqual(["auto", "none"]);
    expect(unlockedOrnaments({ greeted: 1, greetedDistinct: 3, imported: 1, sourcesSeen: 4 }))
      .toEqual(["auto", "none", "sun", "rain", "rose", "orbit"]);
  });

  it("reconciles a lower ledger reading without rolling the stage back", () => {
    expect(reconcileTally({ reported: 2e8, highWater: 0 })).toEqual({ tally: 2e8, highWater: 2e8, lowered: false });
    const lowered = reconcileTally({ reported: 5e6, highWater: 2e8 });
    expect(lowered).toEqual({ tally: 2e8, highWater: 2e8, lowered: true });
    expect(growthOf(lowered.tally).k).toBe(growthOf(2e8).k);
    expect(reconcileTally({ reported: -1, highWater: 1e9 }).tally).toBe(1e9);
    expect(reconcileTally({ reported: NaN, highWater: NaN })).toEqual({ tally: 0, highWater: 0, lowered: false });
  });

  it("formats token counts in the prototype's Chinese units", () => {
    expect(formatGrowthTokens(0)).toBe("0");
    expect(formatGrowthTokens(12345)).toBe("1.23 万");
    expect(formatGrowthTokens(386000000)).toBe("3.86 亿");
  });
});
