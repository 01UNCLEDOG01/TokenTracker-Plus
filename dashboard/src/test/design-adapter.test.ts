import { describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { fromFirstSlice, totalsOf, bySource, money, smallTokens } from "../nectarlet/design/adapter";
// The synthetic slice lives outside the product bundle and is read at test time
// only, so fictional sessions never enter the shipped client.
//
// It is still an external artifact of the design handoff, so a checkout without
// it must skip the contract instead of failing the whole suite: the fixture path
// can be pointed anywhere with NECTARLET_FIRST_SLICE, and the suite reports
// itself skipped (never silently green) when the file is absent.
const FIXTURE = process.env.NECTARLET_FIRST_SLICE ||
  "D:/TokenTrackerPlus/outputs/Nectarlet-UI-20261230/guide/first-slice.json";
const available = existsSync(FIXTURE);
const raw = available ? JSON.parse(readFileSync(FIXTURE, "utf8")) : null;

const slice = raw ? fromFirstSlice(raw as any) : ({ context: {}, sources: [], sessions: [] } as any);
const expected = raw?.expected;
const suite = available ? describe : describe.skip;

suite(`first-slice view contract${available ? "" : " (skipped: design fixture not on this machine)"}`, () => {
  it("reproduces the P001 overview totals from inputs alone", () => {
    const t = totalsOf(slice.sessions);
    expect(t.tokens).toBe(expected.day.tokens);
    expect(t.value).toBe(expected.day.value);
    expect(t.paid).toBe(expected.day.paid);
    expect(t.unpriced).toBe(expected.day.unpriced);
    expect(t.count).toBe(expected.day.count);
    expect(t.cache).toBe(expected.day.cache);
    expect(t.write).toBe(expected.day.write);
    expect(t.output).toBe(expected.day.output);
    expect(t.input).toBe(expected.day.input);
    expect(t.reasoning).toBe(expected.day.reasoning);
    expect(money(t.value)).toBe("¥1,286.50");
    expect(money(t.paid)).toBe("¥18.30");
    expect(smallTokens(t.tokens)).toBe("12.84M");
  });

  it("reproduces each funding split including P095 free usage", () => {
    const t = totalsOf(slice.sessions);
    for (const f of ["free", "subscription", "api", "self", "unknown"] as const) {
      expect(t.split[f].tokens).toBe(expected.day.split[f].tokens);
      expect(t.split[f].value).toBe(expected.day.split[f].value);
      expect(t.split[f].count).toBe(expected.day.split[f].count);
    }
    expect(t.split.free.count).toBe(7);
    expect(t.split.free.tokens).toBe(3800000);
    expect(money(t.split.free.value)).toBe("¥337.72");
    expect(t.split.unknown.value).toBeNull();
    expect(t.split.unknown.unpriced).toBe(120000);
  });

  it("reproduces P097 Gemini CLI source detail", () => {
    const s = bySource(slice).gemini;
    expect(s.count).toBe(4);
    expect(s.tokens).toBe(2260000);
    expect(money(s.value)).toBe("¥178.60");
  });

  it("reproduces P015 single session S261230-304 without double counting reasoning", () => {
    const e = slice.sessions.find((s) => s.id === expected.trace.sessionId)!;
    expect(e.tokens).toBe(expected.trace.sessionTokens);
    expect(e.value).toBe(expected.trace.sessionValue);
    expect(e.input + e.cache + e.write + e.output).toBe(e.tokens);
    expect(e.reasoning).toBeLessThanOrEqual(e.output);
    expect(money(e.value)).toBe("¥53.58");
  });

  it("keeps unknown value as null, never coerces to zero", () => {
    const unknown = slice.sessions.filter((s) => s.value == null);
    expect(unknown.length).toBeGreaterThan(0);
    expect(unknown.every((s) => s.value === null)).toBe(true);
    expect(money(null)).toBe("—");
  });

  it("is invariant to reverse source order and arbitrary two-part recombination", () => {
    const base = totalsOf(slice.sessions);
    const reversed = totalsOf([...slice.sessions].reverse());
    expect(reversed.value).toBe(base.value);
    expect(reversed.tokens).toBe(base.tokens);
    expect(reversed.paid).toBe(base.paid);
    expect(reversed.unpriced).toBe(base.unpriced);
    expect(reversed.split.free.value).toBe(base.split.free.value);
    // Split into two arbitrary halves and recombine.
    const cut = Math.floor(slice.sessions.length / 3);
    const a = totalsOf(slice.sessions.slice(0, cut));
    const b = totalsOf(slice.sessions.slice(cut));
    expect((a.value ?? 0) + (b.value ?? 0)).toBe(base.value);
    expect(a.tokens + b.tokens).toBe(base.tokens);
    expect((a.paid ?? 0) + (b.paid ?? 0)).toBe(base.paid);
    expect(a.unpriced + b.unpriced).toBe(base.unpriced);
  });

  it("never double counts reasoning or cache beyond the token formula", () => {
    for (const s of slice.sessions) {
      expect(s.input + s.cache + s.write + s.output).toBe(s.tokens);
      expect(s.reasoning).toBeLessThanOrEqual(s.output);
    }
    const t = totalsOf(slice.sessions);
    expect(t.input + t.cache + t.write + t.output).toBe(t.tokens);
    expect(t.reasoning).toBeLessThanOrEqual(t.output);
  });

  it("does not let a subscription billed outside the day enter today's paid", () => {
    // The sample's only subscription charge (¥150) is on 2026-12-01, not today.
    expect(slice.context.previouslyBilledOutsideDay[0].date).not.toBe(slice.context.localDate);
    expect(totalsOf(slice.sessions).totalPaid).toBe(1830); // ¥18.30 API receipt only
  });
});
