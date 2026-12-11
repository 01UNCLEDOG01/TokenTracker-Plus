import React from "react";
import { afterEach, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { PerksPage } from "./PerksPage.jsx";
import { ToastProvider } from "../ui/components/Toast.jsx";
import { getPublicVisibility, setPublicVisibility } from "../lib/api";
import { setCopyLocale } from "../lib/copy";
import { getPerkClaimDay } from "../lib/perks-claims.mjs";
import { readPerksClaims } from "./perks/album-data.js";

vi.mock("../contexts/InsforgeAuthContext.jsx", () => ({
  useInsforgeAuth: () => ({ signedIn: true, user: { id: "test-owner" }, getAccessToken: async () => "fixture" }),
}));
vi.mock("../lib/api", async (importOriginal) => ({
  ...await importOriginal(),
  getPublicVisibility: vi.fn(),
  setPublicVisibility: vi.fn(),
}));

afterEach(() => vi.unstubAllGlobals());

it("keeps a newer click when an older cloud sync detects a conflict", { timeout: 30_000 }, async () => {
  localStorage.clear();
  setCopyLocale("zh");
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false })));
  let resolveConflict;
  const conflict = new Promise((resolve) => { resolveConflict = resolve; });
  const remote = { perks_claims: { schema: 3, providers: {
    agentrouter: { daily: { last: getPerkClaimDay(), count: 1 } },
  } } };
  getPublicVisibility.mockResolvedValueOnce({}).mockReturnValueOnce(conflict).mockResolvedValue(remote);
  let finishWrite;
  setPublicVisibility.mockReturnValueOnce(new Promise((resolve) => { finishWrite = resolve; }))
    .mockResolvedValue({});

  const { unmount } = render(<ToastProvider><PerksPage /></ToastProvider>);
  const claim = (name) => {
    const card = screen.getByRole("heading", { name, level: 3 }).closest(".group");
    fireEvent.click(within(card).getByRole("button", { name: "标记已领取" }));
  };
  try {
    await waitFor(() => expect(getPublicVisibility).toHaveBeenCalledTimes(1));
    claim(/讯飞星火/);
    await waitFor(() => expect(getPublicVisibility).toHaveBeenCalledTimes(2));
    claim("Agnes AI");
    await act(async () => { resolveConflict(remote); });
    await waitFor(() => expect(setPublicVisibility).toHaveBeenCalled());
    const ledger = readPerksClaims("test-owner");
    expect(Object.keys(ledger)).toEqual(expect.arrayContaining(["spark", "agnes", "agentrouter"]));
    expect(setPublicVisibility.mock.calls[0][0].perks_claims.providers)
      .toEqual(expect.objectContaining({ spark: expect.any(Object), agnes: expect.any(Object), agentrouter: expect.any(Object) }));
  } finally {
    unmount();
    resolveConflict(remote);
    finishWrite({});
  }
});
