import { describe, expect, it, beforeEach } from "vitest";
import { guideItemsOf, guideRowsOf, platformsOf } from "./welfare/catalog";
import {
  ACCOUNTS_KEY, MAX_PER_PLATFORM, addAccount, accountsStorageKey, normalizeAccounts,
  readAccounts, removeAccount, renameAccount, writeAccounts,
} from "./welfare/accounts";
import { batchRegister, claimDateOf, historyForDay, openRows, summary } from "./welfare/claim";

// A tiny catalogue: one daily card, one card with a daily and a monthly cycle,
// one card split into offers, and one card with no claim URL (must drop out).
const providers = [
  { id: "alpha", name: "Alpha", provider: "alpha", category: ["daily_claim"],
    officialUrl: "https://alpha.example/claim", checkedAt: "2027-01-01", badge: "daily badge" },
  { id: "beta", name: "Beta", provider: "beta", category: ["daily_claim", "monthly_claim"],
    officialUrl: "https://beta.example", checkedAt: "2027-01-01" },
  { id: "gamma", name: "Gamma", provider: "gamma", officialUrl: "https://gamma.example",
    offers: [{ offerId: "gamma:daily-a", claimCycle: "daily" }, { offerId: "gamma:daily-b", claimCycle: "daily" }] },
  { id: "delta", name: "Delta", provider: "delta" },
];

const day = "2027-01-02";
const nextDay = "2027-01-03";
const nextMonth = "2027-02-01";

describe("welfare catalogue", () => {
  it("expands each card into its own cycles and drops cards without a claim entry", () => {
    const rows = guideRowsOf(providers as any);
    expect(rows.map((row) => row.key)).toEqual([
      "alpha:daily", "beta:daily", "gamma:daily-a", "gamma:daily-b", "beta:monthly",
    ]);
    expect(rows.map((row) => row.ledgerId)).toEqual(["alpha", "beta", "gamma:daily-a", "gamma:daily-b", "beta"]);
    expect(rows.every((row) => row.claimUrl.startsWith("https://"))).toBe(true);
    expect(rows.some((row) => row.itemId === "delta")).toBe(false);
  });

  it("lists the platform of every card once, for the account picker", () => {
    expect(platformsOf(providers as any)).toEqual(["alpha", "beta", "delta", "gamma"]);
  });

  it("groups the same cards with the cycles they advertise", () => {
    const items = guideItemsOf(providers as any);
    expect(items.map((item) => [item.id, item.cycles])).toEqual([
      ["alpha", ["daily"]], ["beta", ["daily", "monthly"]], ["gamma", ["daily"]],
    ]);
  });
});

describe("welfare accounts", () => {
  beforeEach(() => { window.localStorage.clear(); });

  it("keeps four fields only, so no credential can be stored", () => {
    const [account] = normalizeAccounts([{
      id: "acc_0001", platform: "alpha", label: "主号", addedAt: "2027-01-01T00:00:00.000Z",
      password: "secret", token: "sk-live", cookie: "sid", phone: "13800000000",
    }], ["alpha"]);
    expect(Object.keys(account).sort()).toEqual(["addedAt", "id", "label", "platform"]);
    expect(JSON.stringify(account)).not.toMatch(/secret|sk-live|sid|13800/);
  });

  it("drops rows on an unknown platform and rows without a usable name", () => {
    expect(normalizeAccounts([
      { id: "acc_0001", platform: "nope", label: "x", addedAt: "2027-01-01T00:00:00.000Z" },
      { id: "acc_0002", platform: "alpha", label: "   ", addedAt: "2027-01-01T00:00:00.000Z" },
      { id: "bad", platform: "alpha", label: "x", addedAt: "2027-01-01T00:00:00.000Z" },
    ], ["alpha"])).toEqual([]);
  });

  it("adds, renames, removes and persists under the owner's own key", () => {
    const added = addAccount([], { platform: "alpha", label: " 主号 " }, ["alpha"], Date.parse("2027-01-02T00:00:00Z"));
    expect(added.error).toBeUndefined();
    expect(added.list).toHaveLength(1);
    expect(added.list[0].label).toBe("主号");
    const saved = writeAccounts("owner-1", added.list, ["alpha"]);
    expect(readAccounts("owner-1", ["alpha"])).toEqual(saved);
    expect(readAccounts("owner-2", ["alpha"])).toEqual([]);
    expect(accountsStorageKey("owner-1")).not.toBe(accountsStorageKey(null));
    expect(accountsStorageKey(null)).toBe(ACCOUNTS_KEY);

    const renamed = renameAccount(saved, saved[0].id, "小号");
    expect(renamed.list[0].label).toBe("小号");
    expect(renameAccount(saved, saved[0].id, "").error).toBe("label");
    expect(removeAccount(saved, saved[0].id)).toEqual([]);
  });

  it("caps accounts per platform instead of silently growing", () => {
    let list: any[] = [];
    for (let i = 0; i < MAX_PER_PLATFORM; i += 1) {
      list = addAccount(list, { platform: "alpha", label: "a" + i }, ["alpha"], Date.parse("2027-01-02T00:00:00Z") + i).list;
    }
    expect(addAccount(list, { platform: "alpha", label: "overflow" }, ["alpha"]).error).toBe("limit");
    expect(addAccount(list, { platform: "beta", label: "ok" }, ["alpha", "beta"]).error).toBeUndefined();
    expect(addAccount(list, { platform: "nope", label: "no" }, ["alpha"]).error).toBe("platform");
  });
});

describe("welfare claims", () => {
  const rows = guideRowsOf(providers as any);

  it("registers the whole batch and reports one receipt per row", () => {
    const result = batchRegister({ rows, claims: {}, day });
    expect(result.changed).toBe(rows.length);
    expect(result.receipts.map((row) => row.status)).toEqual(rows.map(() => "claimed"));
    expect(summary(rows, result.claims, day)).toEqual({ open: 0, done: rows.length });
    expect(openRows(rows, result.claims, day)).toEqual([]);
  });

  it("never counts an already-claimed row twice", () => {
    const first = batchRegister({ rows, claims: {}, day });
    const second = batchRegister({ rows, claims: first.claims, day });
    expect(second.changed).toBe(0);
    expect(second.receipts.every((row) => row.status === "already")).toBe(true);
  });

  it("resets daily rows the next day and keeps monthly rows inside their month", () => {
    const result = batchRegister({ rows, claims: {}, day });
    const daily = rows.filter((row) => row.cycle === "daily");
    const monthly = rows.filter((row) => row.cycle === "monthly");
    expect(openRows(daily, result.claims, nextDay)).toHaveLength(daily.length);
    expect(openRows(monthly, result.claims, nextDay)).toEqual([]);
    expect(openRows(monthly, result.claims, nextMonth)).toHaveLength(monthly.length);
  });

  it("dates history from the ledger, newest first, and names the account that owns it", () => {
    const accounts = [{ id: "acc_0001", platform: "beta", label: "副号", addedAt: "2027-01-01T00:00:00.000Z" }];
    const claims = batchRegister({ rows, claims: {}, day }).claims;
    const history = historyForDay({ rows, claims, accounts, day });
    expect(history).toHaveLength(rows.length);
    expect(history.every((row) => row.date === day)).toBe(true);
    expect(history.find((row) => row.platform === "beta")?.account).toBe("副号");
    expect(history.find((row) => row.platform === "alpha")?.account).toBeNull();
    expect(historyForDay({ rows, claims, accounts, day, limit: 2 })).toHaveLength(2);
  });

  it("reads a claim date only for the cycle that owns it", () => {
    const claims = batchRegister({ rows: rows.filter((row) => row.cycle === "monthly"), claims: {}, day }).claims;
    const monthly = rows.find((row) => row.cycle === "monthly")!;
    const daily = rows.find((row) => row.cycle === "daily")!;
    expect(claimDateOf(monthly, claims, day)).toBe(day);
    expect(claimDateOf(daily, claims, day)).toBeNull();
  });
});
