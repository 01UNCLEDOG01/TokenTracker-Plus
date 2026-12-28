import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { GatewayObservationCard } from "./GatewayObservationCard";
import { getGatewayObservations } from "../../../lib/api";

vi.mock("../../../lib/api", () => ({ getGatewayObservations: vi.fn() }));

describe("gateway observations are not aggregated usage", () => {
  it("shows two independent observations without adding them together and preserves historical disclaimer", async () => {
    const segment = { overlap_unknown: false, invalid_records: 0, reasons: [{ reason: "tracked_client_unverified", observed_tokens: 110 }] };
    getGatewayObservations.mockResolvedValueOnce({ available: true, included_in_totals: false,
      claude_output_only: {requests:1, output_tokens:10},
      claude_unattributed_output: {requests:1, output_tokens:17},
      gateways: ["agent2api", "magpie"].map(gateway => ({ gateway, status: "observed", segments: [segment] })) });
    render(<GatewayObservationCard from="2026-12-03" to="2026-12-03" />);
    expect(await screen.findAllByText("110 tokens")).toHaveLength(2);
    expect(screen.queryByText("220 tokens")).toBeNull();
    expect(screen.getByText("Agent2API")).toBeTruthy();
    expect(screen.getByText("Magpie")).toBeTruthy();
    expect(screen.getByText(/Previously booked usage is retained/)).toBeTruthy();
    expect(screen.getByText(/Measured output is already in usage; input remains unknown/)).toBeTruthy();
    expect(screen.getByText(/17 output tokens without a reliable request identity.*excluded from totals/)).toBeTruthy();
  });
  it("does not portray an unobserved source as zero", async () => {
    getGatewayObservations.mockResolvedValueOnce({ available: true, included_in_totals: false,
      gateways: [{ gateway: "magpie", status: "not_observed", segments: [] }] });
    render(<GatewayObservationCard />);
    expect(await screen.findByText("Not observed yet; usage is unknown.")).toBeTruthy();
    expect(screen.queryByText("0 tokens")).toBeNull();
  });
  it("shows read failure instead of an invented count", async () => {
    getGatewayObservations.mockRejectedValueOnce(new Error("fixture unavailable"));
    render(<GatewayObservationCard />);
    expect(await screen.findByText("Current readings unavailable. This is not zero usage.")).toBeTruthy();
    expect(screen.queryByText("0 tokens")).toBeNull();
  });
});
