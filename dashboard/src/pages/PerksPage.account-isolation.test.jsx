import React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import { PerksPage } from "./PerksPage.jsx";
import { ToastProvider } from "../ui/components/Toast.jsx";
import zhCore from "../content/i18n/zh/core.json";
import zhDashboard from "../content/i18n/zh/dashboard.json";

vi.mock("../lib/copy", () => ({
  copy: vi.fn((key) => zhCore[key] || zhDashboard[key] || key),
  getCopyLocale: vi.fn(() => "zh"),
}));
vi.mock("../contexts/InsforgeAuthContext.jsx", () => ({
  useInsforgeAuth: () => globalThis.__perksAuth,
}));
vi.mock("../lib/api", () => ({
  getPublicVisibility: vi.fn(async () => ({ perks_claims: null })),
  setPublicVisibility: vi.fn(async () => ({})),
}));

function authFor(owner) {
  if (!owner) {
    return { signedIn: false, user: null, getAccessToken: async () => null };
  }
  return {
    signedIn: true,
    user: { id: owner, email: owner + "@example.test" },
    getAccessToken: async () => "token-" + owner,
  };
}

function claimsKey(owner) {
  return "tokentracker.perks.claims.v3:user:" + owner;
}

function stored(owner) {
  const raw = localStorage.getItem(claimsKey(owner));
  return raw ? JSON.parse(raw) : null;
}

describe("PerksPage account isolation", () => {
  beforeEach(() => {
    localStorage.clear();
    globalThis.__perksAuth = authFor(null);
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve({ ok: false })));
  });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

  it("A -> B -> A keeps each account's local ledger separate", async () => {
    const { rerender } = render(<ToastProvider><PerksPage /></ToastProvider>);
    const switchTo = async (owner) => {
      globalThis.__perksAuth = authFor(owner);
      rerender(<ToastProvider><PerksPage /></ToastProvider>);
      await waitFor(() => expect(screen.getByPlaceholderText(/搜索服务商/)).toBeInTheDocument());
    };

    // A signs in and claims MobileClaw's daily offer.
    await switchTo("user-a");
    fireEvent.change(screen.getByPlaceholderText(/搜索服务商/), { target: { value: "MobileClaw" } });
    await waitFor(() => expect(document.querySelector('.perk-mini[data-perk-id="mobileclaw"]')).toBeTruthy());
    fireEvent.click(document.querySelector('.perk-mini[data-perk-id="mobileclaw"]'));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "今日未领取 · 标记已领取" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(stored("user-a")?.providers["mobileclaw-daily"].daily.count).toBe(1);

    // Log out: A's in-memory state must be cleared before B signs in.
    await switchTo(null);
    expect(document.querySelector('.perk-mini[data-perk-id="mobileclaw"]')).toBeTruthy();

    // B signs in: A's claim must not be in B's state or storage.
    await switchTo("user-b");
    await waitFor(() => expect(document.querySelector('.perk-mini[data-perk-id="mobileclaw"]')).toBeTruthy());
    expect(stored("user-b")?.providers?.["mobileclaw-daily"]).toBeUndefined();
    fireEvent.click(document.querySelector('.perk-mini[data-perk-id="mobileclaw"]'));
    expect(within(screen.getByRole("dialog")).getByRole("button", { name: "今日未领取 · 标记已领取" })).toBeTruthy();
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "今日未领取 · 标记已领取" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(stored("user-b")?.providers["mobileclaw-daily"].daily.count).toBe(1);
    expect(stored("user-a")?.providers["mobileclaw-daily"].daily.count).toBe(1);

    // A returns: A's own mark is restored, B's claim is not merged in.
    await switchTo("user-a");
    await waitFor(() => expect(document.querySelector('.perk-mini[data-perk-id="mobileclaw"]')).toBeTruthy());
    fireEvent.click(document.querySelector('.perk-mini[data-perk-id="mobileclaw"]'));
    expect(within(screen.getByRole("dialog")).getByRole("button", { name: "今日已领取（{{date}}）" })).toBeDisabled();
    expect(stored("user-a")?.providers["mobileclaw-daily"].daily.count).toBe(1);
    expect(stored("user-b")?.providers["mobileclaw-daily"].daily.count).toBe(1);
    // The legacy global key is not the account ledger.
    expect(localStorage.getItem("tokentracker.perks.claims.v3")).toBeNull();
  });
});
