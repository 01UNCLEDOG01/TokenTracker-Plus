import React from "react";
import { describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { DailyClaim } from "./DailyClaim";
import { copy } from "../lib/copy";

describe("user-triggered daily rewards", () => {
  it("checks capabilities on mount but only executes the batch on a click", async () => {
    let resolve;
    const device = {
      check: vi.fn().mockResolvedValue({ available: true, wait: 0, active: false }),
      claim: vi.fn(() => new Promise((finish) => { resolve = finish; })),
    };
    render(<DailyClaim device={device} demo />);
    const button = await screen.findByRole("button", { name: copy("nectarlet.claim.demo") });
    expect(device.claim).not.toHaveBeenCalled();
    fireEvent.click(button);
    fireEvent.click(button);
    expect(device.claim).toHaveBeenCalledTimes(1);
    await act(async () => resolve({ wait: 60, results: [
      { source: "trae_cn", status: "claimed", credit: 50 },
      { source: "workbuddy", status: "already" },
      { source: "minimax_code", status: "captcha" },
    ] }));
    expect(screen.getByText(copy("nectarlet.claim.summary", { received: 1, previous: 1, other: 1 }))).toBeTruthy();
    expect(screen.getByText(copy("nectarlet.claim.captcha"))).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: copy("nectarlet.close") }));
    expect(screen.getByRole("button", { name: copy("nectarlet.claim.wait") }).disabled).toBe(true);
  });

  it("never substitutes a live runner for a missing demo device", () => {
    const { container } = render(<DailyClaim demo />);
    expect(container.firstChild).toBeNull();
  });

  it("does not present a disabled integration as a working claim action", async () => {
    const device = { check: vi.fn().mockResolvedValue({ available: false, wait: 0, active: false }), claim: vi.fn() };
    render(<DailyClaim device={device} demo />);
    await waitFor(() => expect(screen.getByText(copy("nectarlet.claim.missing"))).toBeTruthy());
    expect(screen.queryByRole("button")).toBeNull();
    expect(device.claim).not.toHaveBeenCalled();
  });

  it("does not automatically replay an uncertain request", async () => {
    const device = { check: vi.fn().mockResolvedValue({ available: true, wait: 0, active: false }),
      claim: vi.fn().mockRejectedValue(new Error("unknown")) };
    render(<DailyClaim device={device} demo />);
    fireEvent.click(await screen.findByRole("button", { name: copy("nectarlet.claim.demo") }));
    await screen.findByText(copy("nectarlet.claim.error"));
    expect(device.claim).toHaveBeenCalledTimes(1);
  });
});
