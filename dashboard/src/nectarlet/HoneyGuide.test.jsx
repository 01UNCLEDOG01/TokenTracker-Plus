import React from "react";
import { beforeEach, describe, expect, it } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { HoneyGuide } from "./HoneyGuide";
import { copy } from "../lib/copy";
import { getPerkClaimDay } from "../lib/perks-claims.mjs";
import { guideItemsOf, guideRowsOf } from "./welfare/catalog";
import { summary } from "./welfare/claim";

const items = guideItemsOf();
const rows = guideRowsOf();
const today = getPerkClaimDay();
const dailyOpen = summary(rows.filter((row) => row.cycle === "daily"), {}, today).open;

describe("寻蜜指南（独立福利页）", () => {
  beforeEach(() => { window.localStorage.clear(); });

  it("starts from Nectarlet's own catalogue: daily rows open, no accounts, no history", () => {
    render(<HoneyGuide />);
    expect(screen.getByRole("heading", { level: 1, name: copy("nectarlet.honey.title") })).toBeTruthy();
    expect(screen.getAllByText(copy("nectarlet.honey.open", { count: dailyOpen })).length).toBeGreaterThan(0);
    expect(screen.getByText(copy("nectarlet.honey.accountEmpty"))).toBeTruthy();
    expect(screen.getByText(copy("nectarlet.honey.historyEmpty"))).toBeTruthy();
    // The offer wall opens compact (nine cards) and the show-all control
    // reveals every catalogue offer with its own site link.
    const offers = () => screen.getAllByRole("link", { name: new RegExp(copy("nectarlet.honey.visit")) }).length;
    expect(offers()).toBeLessThan(items.length);
    fireEvent.click(screen.getByRole("button", { name: copy("nectarlet.honey.showAll", { count: items.length }) }));
    expect(offers()).toBeGreaterThanOrEqual(items.length);
  });

  it("registers a batch only after the owner confirms, then shows receipts and history", () => {
    render(<HoneyGuide />);
    fireEvent.click(screen.getByRole("button", { name: copy("nectarlet.honey.claim") }));
    const register = screen.getByRole("button", { name: copy("nectarlet.honey.register", { count: dailyOpen }) });
    expect(register.disabled).toBe(true);
    fireEvent.click(screen.getByLabelText(copy("nectarlet.honey.attest")));
    fireEvent.click(register);

    expect(screen.getByText(copy("nectarlet.honey.receipt"))).toBeTruthy();
    expect(screen.getByText(copy("nectarlet.honey.registered", { claimed: dailyOpen, already: 0 }))).toBeTruthy();
    expect(screen.queryByText(copy("nectarlet.honey.historyEmpty"))).toBeNull();
    // 登记后日报周期不再有可领项：账本已落盘，再摊开清单就是「没有了」。
    fireEvent.click(screen.getByRole("button", { name: copy("nectarlet.honey.claim") }));
    expect(screen.getByText(copy("nectarlet.honey.nothing"))).toBeTruthy();
  });

  it("records an account, renames it and removes it without any credential field", () => {
    render(<HoneyGuide />);
    const form = screen.getByRole("button", { name: copy("nectarlet.honey.accountAdd") }).closest("div");
    fireEvent.change(within(form).getByLabelText(copy("nectarlet.honey.accountLabel")), { target: { value: "主号" } });
    fireEvent.click(screen.getByRole("button", { name: copy("nectarlet.honey.accountAdd") }));

    const book = screen.getByRole("region", { name: copy("nectarlet.honey.accountTitle") });
    expect(within(book).getByText("主号")).toBeTruthy();
    expect(book.querySelector('input[type="password"]')).toBeNull();
    expect(within(book).getByText(copy("nectarlet.honey.accountHint"))).toBeTruthy();

    const row = within(book).getByText("主号").closest("li");
    fireEvent.click(within(row).getByRole("button", { name: copy("nectarlet.honey.accountRename") }));
    fireEvent.change(within(row).getByLabelText(copy("nectarlet.honey.accountLabel")), { target: { value: "小号" } });
    fireEvent.click(within(row).getByRole("button", { name: copy("nectarlet.honey.accountSave") }));
    expect(within(book).getByText("小号")).toBeTruthy();

    fireEvent.click(within(book).getByRole("button", { name: new RegExp(copy("nectarlet.honey.accountRemove")) }));
    expect(within(book).getByText(copy("nectarlet.honey.accountEmpty"))).toBeTruthy();
  });
});
