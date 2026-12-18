import React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { LocaleProvider } from "../../foundation/LocaleProvider.jsx";
import { CodexOfficialAccountPanel } from "./CodexOfficialAccountPanel.jsx";
import { copy } from "../../../lib/copy";

vi.mock("../../../lib/official-account-api", () => ({
  fetchOfficialAccountStatus: vi.fn(),
  postOfficialAccountAction: vi.fn(),
}));

import {
  fetchOfficialAccountStatus,
  postOfficialAccountAction,
} from "../../../lib/official-account-api";

function makeCurrent(overrides = {}) {
  return {
    workspace_scope_key: "scope_local_3d331896",
    workspace_short_id: "3d33",
    stale: false,
    captured_at: "2026-12-18T02:43:30.952Z",
    last_success_at: "2026-12-18T02:43:30.952Z",
    last_error_category: null,
    official_timezone_status: "unknown",
    summary: { lifetime_tokens: "4751845315" },
    daily: [{ date: "2026-12-17", tokens: "58079497" }],
    active_observed_days: 10,
    coverage: { windowStart: "2026-12-04", windowEnd: "2026-12-17", missingDaysWithinWindow: 4 },
    account: { account_type: "chatgpt", plan_type: "team", plan_label: "Team" },
    identity: {
      identity_stability: "unverified",
      merge_eligible: false,
      merge_blocked_reason: "workspace_or_member_identity_not_proven",
    },
    client: { kind: "desktop-builtin", version: "0.179.0-alpha.5.1" },
    ...overrides,
  };
}

const BOUNDED_FUSION = {
  algorithm_version: "official-account-fusion/v5",
  status: "bounded",
  official_included: true,
  exact_total_tokens: null,
  lower_bound_tokens: "21432073137",
  upper_bound_tokens: "23240629691",
  official_total_tokens: "4751845315",
  local_total_tokens: "18488784376",
  unreconciled_tokens: "1808556554",
  local_source: "local_queue",
  reasons: [
    "official_history_window_coverage_not_guaranteed",
    "official_missing_days_within_window",
    "official_timezone_unverified_exact_withheld",
    "official_date_alignment_unverified_exact_withheld",
    "official_identity_stability_not_verified",
    "local_rows_with_unverified_overlap_reported_as_range",
  ],
  local_breakdown: {
    local_codex_first_party_bound: "0",
    local_codex_first_party_unbound: "0",
    local_codex_third_party: "1200",
    local_codex_proxy_unverified: "300",
    local_codex_other_account: "0",
    local_codex_unknown: "0",
    local_other_tools: "0",
  },
};

function makePayload({ enabled = true, current = makeCurrent(), fusion = BOUNDED_FUSION, syncInProgress = false } = {}) {
  return {
    schema_version: "official-account-dashboard/v1",
    generated_at: "2026-12-18T02:43:31.000Z",
    service: { enabled, sync_in_progress: syncInProgress },
    current,
    fusion,
  };
}

function renderPanel(props = {}) {
  return render(
    <LocaleProvider>
      <CodexOfficialAccountPanel provider={{ source: "codex", usage: 3124172017 }} {...props} />
    </LocaleProvider>,
  );
}

describe("CodexOfficialAccountPanel (TT-OAI-V3 W04)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("shows enable prompt when the official service is disabled and starts it on click", async () => {
    fetchOfficialAccountStatus.mockResolvedValue(makePayload({ enabled: false, current: null, fusion: null }));
    postOfficialAccountAction.mockResolvedValue({ payload: makePayload(), result: { ok: true } });
    renderPanel();
    const enableButton = await screen.findByRole("button", { name: copy("official_account.codex.enable") });
    expect(screen.getByText(copy("official_account.codex.not_enabled_body"))).toBeTruthy();
    fireEvent.click(enableButton);
    await waitFor(() => expect(postOfficialAccountAction).toHaveBeenCalledWith("enable", { sync: true }));
  });

  it("renders a bounded fusion with official + local + third-party figures and expandable audit details", async () => {
    fetchOfficialAccountStatus.mockResolvedValue(makePayload());
    renderPanel();
    await screen.findByText(copy("official_account.fusion.status.bounded"));

    // Compact summary row: official total, local total, fusion range, third-party sum (1200 + 300 = 1500).
    expect(screen.getByText(copy("official_account.codex.official_total"))).toBeTruthy();
    expect(screen.getByText(copy("official_account.codex.local_total"))).toBeTruthy();
    expect(screen.getByText(copy("official_account.codex.fusion_result"))).toBeTruthy();
    expect(screen.getByText("1.5K")).toBeTruthy();

    // Details are collapsed until the user expands.
    expect(screen.queryByText(copy("official_account.codex.official_ledger"))).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: copy("official_account.codex.expand") }));

    expect(screen.getByText(copy("official_account.codex.official_ledger"))).toBeTruthy();
    expect(screen.getAllByText(copy("official_account.codex.local_ledger")).length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText(copy("official_account.codex.data_quality"))).toBeTruthy();
    expect(screen.getByText(copy("official_account.codex.breakdown.bound"))).toBeTruthy();
    expect(screen.getByText(copy("official_account.codex.breakdown.other_tools"))).toBeTruthy();
    expect(screen.getByText(copy("official_account.fusion.reason.missing_days"))).toBeTruthy();
    expect(screen.getByText(copy("official_account.fusion.reason.identity_unverified"))).toBeTruthy();
    expect(screen.queryByText(copy("official_account.codex.no_provenance"))).toBeNull();
    expect(screen.queryByText(copy("official_account.codex.status.independent"))).toBeNull();
  });

  it("notes missing local provenance when the fusion has no local breakdown", async () => {
    fetchOfficialAccountStatus.mockResolvedValue(makePayload({
      fusion: { ...BOUNDED_FUSION, local_breakdown: null },
    }));
    renderPanel();
    await screen.findByText(copy("official_account.fusion.status.bounded"));
    fireEvent.click(screen.getByRole("button", { name: copy("official_account.codex.expand") }));
    expect(screen.getByText(copy("official_account.codex.no_provenance"))).toBeTruthy();
  });

  it("renders an exact fused total with a success badge", async () => {
    fetchOfficialAccountStatus.mockResolvedValue(makePayload({
      current: makeCurrent({
        official_timezone_status: "utc_verified",
        identity: { identity_stability: "verified", merge_eligible: true, merge_blocked_reason: "" },
      }),
      fusion: {
        ...BOUNDED_FUSION,
        status: "exact",
        exact_total_tokens: "18000000000",
        lower_bound_tokens: "18000000000",
        upper_bound_tokens: "18000000000",
        unreconciled_tokens: "0",
        reasons: [],
        local_source: "provenance",
        local_breakdown: {
          ...BOUNDED_FUSION.local_breakdown,
          local_codex_first_party_bound: "1600000000",
          local_codex_third_party: "0",
          local_codex_proxy_unverified: "0",
        },
      },
    }));
    renderPanel();
    await screen.findByText(copy("official_account.fusion.status.exact"));
    fireEvent.click(screen.getByRole("button", { name: copy("official_account.codex.expand") }));
    expect(screen.getByText(copy("official_account.codex.breakdown.bound"))).toBeTruthy();
    expect(screen.queryByText(copy("official_account.codex.no_provenance"))).toBeNull();
  });

  it("shows the independent status when official data is not merged into the total", async () => {
    fetchOfficialAccountStatus.mockResolvedValue(makePayload({
      fusion: {
        ...BOUNDED_FUSION,
        status: "independent_only",
        official_included: false,
        lower_bound_tokens: "3124172017",
        upper_bound_tokens: "3124172017",
        local_total_tokens: "3124172017",
        unreconciled_tokens: "3124172017",
        local_breakdown: null,
        reasons: ["official_identity_stability_not_verified"],
      },
    }));
    renderPanel();
    await screen.findByText(copy("official_account.fusion.status.independent"));
  });

  it("shows an unavailable hint when the status request fails", async () => {
    fetchOfficialAccountStatus.mockRejectedValue(new Error("network down"));
    renderPanel();
    await screen.findByText(copy("official_account.codex.unavailable"));
  });
});