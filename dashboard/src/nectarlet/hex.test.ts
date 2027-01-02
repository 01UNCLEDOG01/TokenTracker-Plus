import { describe, expect, it } from "vitest";
import {
  cellState, fillFraction, hexPoints, intensityLevel, ringCoordinates, toneOf, weekGrid, axialToPixel,
} from "./hex";

describe("hive geometry", () => {
  it("draws six vertices at an even radius", () => {
    const points = hexPoints(100, 100, 40).split(" ").map((p) => p.split(",").map(Number));
    expect(points).toHaveLength(6);
    for (const [x, y] of points) {
      expect(Math.hypot(x - 100, y - 100)).toBeCloseTo(40, 2);
    }
    // pointy-top: one vertex straight up, one straight down
    expect(points.some(([x, y]) => Math.abs(x - 100) < 1e-6 && y < 100)).toBe(true);
    expect(points.some(([x, y]) => Math.abs(x - 100) < 1e-6 && y > 100)).toBe(true);
  });

  it("packs rings without overlapping centres", () => {
    for (const rings of [1, 2, 3]) {
      const cells = ringCoordinates(rings);
      expect(cells).toHaveLength(1 + 3 * rings * (rings + 1));
      expect(cells.filter((c) => c.ring === rings)).toHaveLength(6 * rings);
      const radius = 40;
      const centres = cells.map((c) => axialToPixel(c.q, c.r, radius));
      for (let i = 0; i < centres.length; i++) {
        for (let j = i + 1; j < centres.length; j++) {
          const d = Math.hypot(centres[i].x - centres[j].x, centres[i].y - centres[j].y);
          // neighbouring cells are never closer than 2x the apothem
          expect(d).toBeGreaterThanOrEqual(Math.sqrt(3) * radius - 1e-6);
        }
      }
    }
  });

  it("fills relative to the biggest cell in the same cluster", () => {
    expect(fillFraction(0, 100)).toBe(0);
    expect(fillFraction(50, 100)).toBeCloseTo(0.5);
    expect(fillFraction(100, 100)).toBe(1);
    expect(fillFraction(400, 100)).toBe(1);
    expect(fillFraction(-5, 100)).toBe(0);
    expect(fillFraction(50, 0)).toBe(0);
    expect(fillFraction(NaN, 100)).toBe(0);
  });

  it("keeps ledger intensity monotonic and bounded", () => {
    const levels = [1, 10, 100, 1000, 10000].map((v) => intensityLevel(v, 10000));
    expect(levels[0]).toBe(1);
    expect(levels[4]).toBe(4);
    expect([...levels].sort()).toEqual(levels);
    expect(intensityLevel(0, 100)).toBe(0);
    expect(intensityLevel(100, 0)).toBe(0);
  });
});

describe("hive encoding", () => {
  it("separates unpriced, partial, zero and unobserved cells", () => {
    expect(cellState(null)).toBe("unobserved");
    expect(cellState({ tokens: 0, reference: null })).toBe("zero");
    expect(cellState({ tokens: 500, reference: null })).toBe("unpriced");
    expect(cellState({ tokens: 500, reference: 0.12, partial: true })).toBe("partial");
    expect(cellState({ tokens: 500, reference: 0.12 })).toBe("ok");
  });

  it("never gives free value and paid spend the same honey tone", () => {
    expect(toneOf("free")).toBe("free");
    expect(toneOf("api")).toBe("api");
    expect(toneOf("subscription")).toBe("subscription");
    expect(toneOf("self")).toBe("self");
    expect(toneOf("unknown")).toBe("unknown");
    expect(toneOf("free", "zero")).toBe("empty");
    expect(toneOf("api", "unobserved")).toBe("empty");
  });

  it("lays a range out in Monday-first weeks", () => {
    const weeks = weekGrid("2027-01-01", "2027-01-14");
    expect(weeks.every((w) => w.length === 7)).toBe(true);
    // 2027-01-01 is a Friday, so the first week starts with four empty slots
    expect(weeks[0].slice(0, 4)).toEqual([null, null, null, null]);
    expect(weeks[0][4]).toBe("2027-01-01");
    expect(weeks.flat().filter(Boolean)).toHaveLength(14);
    expect(weekGrid("2027-01-14", "2027-01-01")).toEqual([]);
  });
});
