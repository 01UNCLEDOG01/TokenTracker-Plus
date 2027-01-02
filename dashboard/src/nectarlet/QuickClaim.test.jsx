import React from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { QuickClaim } from "./QuickClaim";
import { copy } from "../lib/copy";
import { guideRowsOf } from "./welfare/catalog";

const providers = [
  { id: "alpha", name: "Alpha", provider: "alpha", category: ["daily_claim"], officialUrl: "https://alpha.example" },
  { id: "beta", name: "Beta", provider: "beta", category: ["daily_claim"], officialUrl: "https://beta.example" },
];
const rows = guideRowsOf(providers);
const day = "2027-01-02";

describe("首页每日福利卡（拾蜜自有账本）", () => {
  beforeEach(() => { window.localStorage.clear(); });

  it("counts today's open rows and never claims before the owner confirms", () => {
    const onChange = vi.fn();
    render(<QuickClaim rows={rows} claims={{}} day={day} accounts={[]} onChange={onChange} />);
    expect(screen.getByText(copy("nectarlet.honey.quickLead", { count: rows.length }))).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: copy("nectarlet.honey.claim") }));
    const register = screen.getByRole("button", { name: copy("nectarlet.honey.register", { count: rows.length }) });
    expect(register.disabled).toBe(true);
    fireEvent.click(register);
    expect(onChange).not.toHaveBeenCalled();

    fireEvent.click(screen.getByLabelText(copy("nectarlet.honey.attest")));
    fireEvent.click(register);
    expect(onChange).toHaveBeenCalledTimes(1);
    const ledger = onChange.mock.calls[0][0];
    expect(Object.keys(ledger).sort()).toEqual([...new Set(rows.map((row) => row.ledgerId))].sort());
    expect(screen.getByText(copy("nectarlet.honey.registered", { claimed: rows.length, already: 0 }))).toBeTruthy();
  });

  it("shows an already-registered row as such instead of claiming it twice", () => {
    const claims = Object.fromEntries(rows.map((row) => [row.ledgerId, { daily: { last: day, count: 1 } }]));
    render(<QuickClaim rows={rows} claims={claims} day={day} accounts={[]} />);
    expect(screen.getByText(copy("nectarlet.honey.quickLead", { count: 0 }))).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: copy("nectarlet.honey.claim") }));
    expect(screen.getByText(copy("nectarlet.honey.nothing"))).toBeTruthy();
    expect(screen.queryByRole("button", { name: copy("nectarlet.honey.register", { count: 0 }) })).toBeNull();
  });

  it("attributes each receipt to the account the owner recorded for that platform", () => {
    render(<QuickClaim rows={rows} claims={{}} day={day}
      accounts={[{ id: "acc_0001", platform: "beta", label: "副号", addedAt: "2027-01-01T00:00:00.000Z" }]} />);
    fireEvent.click(screen.getByRole("button", { name: copy("nectarlet.honey.claim") }));
    fireEvent.click(screen.getByLabelText(copy("nectarlet.honey.attest")));
    fireEvent.click(screen.getByRole("button", { name: copy("nectarlet.honey.register", { count: rows.length }) }));
    expect(screen.getByText("副号")).toBeTruthy();
    expect(screen.getByText(copy("nectarlet.honey.accountNone"))).toBeTruthy();
  });

  it("offers no third-party runner: the card only links the guide and the vendors", () => {
    const { container } = render(<QuickClaim rows={rows} claims={{}} day={day} accounts={[]} />);
    const text = container.textContent || "";
    expect(text).not.toMatch(/magpie|CLI/i);
    expect(screen.getByRole("link", { name: copy("nectarlet.honey.quickGuide") }).getAttribute("href")).toBe("/nectarlet/guide");
  });
});
