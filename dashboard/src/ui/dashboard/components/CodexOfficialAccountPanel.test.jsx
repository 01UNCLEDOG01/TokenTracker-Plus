import React from "react";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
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

// Ten positive daily buckets inside a 14-day official window (2026-12-04 ..
// 2026-12-17), so the coverage grid must show 10 observed + 4 missing days and
// must never invent tokens for the missing ones.
const DAILY = Array.from({ length: 10 }, (_, index) => {
  const day = String(8 + index).padStart(2, "0");
  return { date: `2026-12-${day}`, tokens: String(1000 + index), is_positive: true };
});

function makeCurrent(overrides = {}) {
  return {
    workspace_scope_key: "scope_local_3d331896",
    workspace_short_id: "ws42ab",
    stale: false,
    captured_at: "2026-12-18T02:43:30.952Z",
    last_success_at: "2026-12-18T02:43:30.952Z",
    last_error_category: null,
    official_timezone_status: "unknown",
    summary: { lifetime_tokens: "4751845315" },
    daily: DAILY,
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

// Reverse-order fixture: every position in the six-segment bar must be driven
// by its own key, and OTHER_TOOLS must stay outside the Codex composition.
const SPLIT_BREAKDOWN = {
  local_codex_first_party_bound: "111",
  local_codex_first_party_unbound: "0",
  local_codex_third_party: "222",
  local_codex_proxy_unverified: "0",
  local_codex_other_account: "0",
  local_codex_unknown: "333",
  local_other_tools: "444",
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

function legendByKey(key) {
  return screen.getAllByTestId("codex-composition-legend")
    .find((node) => node.getAttribute("data-key") === key);
}

describe("CodexOfficialAccountPanel (TT-OAI-V3 W10 visual rework)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("shows enable prompt when the official service is disabled and starts it on click", async () => {
    fetchOfficialAccountStatus.mockResolvedValue(makePayload({ enabled: false, current: null, fusion: null }));
    postOfficialAccountAction.mockResolvedValue({ payload: makePayload(), result: { ok: true } });
    renderPanel();
    const enableButton = await screen.findByRole("button", { name: copy("official_account.codex.enable") });
    expect(screen.getByText(copy("official_account.codex.not_enabled_body"))).toBeTruthy();
    // A disabled ledger keeps the whole metric/composition surface out of view.
    expect(screen.queryByTestId("codex-metric-official")).toBeNull();
    expect(screen.queryByTestId("codex-composition")).toBeNull();
    fireEvent.click(enableButton);
    await waitFor(() => expect(postOfficialAccountAction).toHaveBeenCalledWith("enable", { sync: true }));
  });

  it("keeps the four headline figures identical after the visual rework", async () => {
    fetchOfficialAccountStatus.mockResolvedValue(makePayload());
    renderPanel();
    await screen.findByText(copy("official_account.fusion.status.bounded"));

    // Official lifetime: 4,751,845,315 → 4.8B.
    expect(screen.getByTestId("codex-metric-official").textContent).toBe("4.8B");
    // Local Codex total: third-party 1200 + proxy 300 = 1.5K (never fusion.local_total_tokens 18.5B).
    expect(screen.getByTestId("codex-metric-local").textContent).toBe("1.5K");
    expect(screen.queryByText("18.5B")).toBeNull();

    // Fusion bounds are passed through unchanged.
    const fusion = screen.getByTestId("codex-fusion");
    expect(within(fusion).getByText("21.4B")).toBeTruthy();
    expect(within(fusion).getByText("23.2B")).toBeTruthy();
    expect(within(fusion).getByText(copy("official_account.codex.unreconciled_value", {
      tokens: "1.8B",
    }))).toBeTruthy();

    // Third-party stays an auxiliary figure, not a headline card.
    expect(screen.getByText(copy("official_account.codex.third_party"))).toBeTruthy();
    expect(screen.getAllByText("1.5K").length).toBeGreaterThanOrEqual(2);
  });

  it("renders the six mutually exclusive Codex sources as one composition bar", async () => {
    fetchOfficialAccountStatus.mockResolvedValue(makePayload({
      fusion: { ...BOUNDED_FUSION, local_total_tokens: "1500", local_breakdown: SPLIT_BREAKDOWN },
    }));
    renderPanel();
    await screen.findByText(copy("official_account.fusion.status.bounded"));

    // Codex total (111 + 222 + 333 = 666) excludes other tools (444).
    expect(screen.getByTestId("codex-metric-local").textContent).toBe("666");
    const bar = screen.getByTestId("codex-composition-bar");
    expect(bar.getAttribute("data-total")).toBe("666");

    // Every non-zero segment is present exactly once, with BigInt-derived bp.
    const segments = Array.from(bar.querySelectorAll("[data-key]"));
    expect(segments.map((node) => node.getAttribute("data-key"))).toEqual([
      "local_codex_first_party_bound",
      "local_codex_third_party",
      "local_codex_unknown",
    ]);
    const bpByKey = new Map(segments.map((node) => [node.getAttribute("data-key"), Number(node.getAttribute("data-bp"))]));
    // 111/666 = 16.66%, 222/666 = 33.33%, 333/666 = 50.00%
    expect(bpByKey.get("local_codex_first_party_bound")).toBe(1666);
    expect(bpByKey.get("local_codex_third_party")).toBe(3333);
    expect(bpByKey.get("local_codex_unknown")).toBe(5000);
    // Shares stay inside the Codex total instead of the all-row total.
    expect(segments.every((node) => !node.getAttribute("data-key").includes("other_tools"))).toBe(true);

    // Zero categories keep a legend row but no coloured block.
    const zeroKeys = ["local_codex_first_party_unbound", "local_codex_other_account", "local_codex_proxy_unverified"];
    for (const key of zeroKeys) {
      const legend = legendByKey(key);
      expect(legend).toBeTruthy();
      expect(legend.getAttribute("data-bp")).toBe("0");
      expect(bar.querySelector(`[data-key="${key}"]`)).toBeNull();
    }

    // Other tools stay outside the Codex bar but remain visible as their own line.
    const otherToolsLine = screen.getByText(copy("official_account.codex.composition_other_tools")).parentElement;
    expect(within(otherToolsLine).getByText("444")).toBeTruthy();
    expect(bar.querySelector('[data-key="local_other_tools"]')).toBeNull();

    // Legend shares reproduce the same numbers.
    expect(within(legendByKey("local_codex_first_party_bound")).getByText("16.7%")).toBeTruthy();
    expect(within(legendByKey("local_codex_unknown")).getByText("50.0%")).toBeTruthy();
  });

  it("marks UNKNOWN ownership in the composition legend and the quality summary", async () => {
    fetchOfficialAccountStatus.mockResolvedValue(makePayload({
      fusion: { ...BOUNDED_FUSION, local_total_tokens: "1500", local_breakdown: SPLIT_BREAKDOWN },
    }));
    renderPanel();
    await screen.findByText(copy("official_account.fusion.status.bounded"));

    const legend = legendByKey("local_codex_unknown");
    expect(within(legend).getByText(copy("official_account.codex.breakdown.unknown"))).toBeTruthy();
    expect(within(legend).getByText("333")).toBeTruthy();

    const quality = screen.getByTestId("codex-quality");
    const unknownChip = within(quality).getAllByTestId("codex-quality-chip")
      .find((chip) => chip.textContent.includes(copy("official_account.codex.breakdown.unknown")));
    expect(unknownChip.textContent).toContain("333");
  });

  it("states missing source breakdown explicitly instead of drawing a fake composition", async () => {
    fetchOfficialAccountStatus.mockResolvedValue(makePayload({
      fusion: { ...BOUNDED_FUSION, local_breakdown: null },
    }));
    renderPanel();
    await screen.findByText(copy("official_account.fusion.status.bounded"));

    expect(screen.getByText(copy("official_account.codex.composition_missing"))).toBeTruthy();
    expect(screen.queryByTestId("codex-composition-bar")).toBeNull();
    // Falls back to the CODEX provider card's own usage.
    expect(screen.getByTestId("codex-metric-local").textContent).toBe("3.1B");

    fireEvent.click(screen.getByRole("button", { name: copy("official_account.codex.expand") }));
    expect(screen.getByText(copy("official_account.codex.no_provenance"))).toBeTruthy();
  });

  it("keeps UNKNOWN for the local total when neither breakdown nor provider usage exists", async () => {
    fetchOfficialAccountStatus.mockResolvedValue(makePayload({
      fusion: { ...BOUNDED_FUSION, local_breakdown: null },
    }));
    renderPanel({ provider: null });
    await screen.findByText(copy("official_account.fusion.status.bounded"));
    expect(screen.getByTestId("codex-metric-local").textContent)
      .toBe(copy("official_account.codex.local_total_unknown"));
  });

  it("draws the bounded interval without pretending the midpoint is exact", async () => {
    fetchOfficialAccountStatus.mockResolvedValue(makePayload());
    renderPanel();
    await screen.findByText(copy("official_account.fusion.status.bounded"));

    const interval = screen.getByTestId("codex-fusion-interval");
    const confirmed = interval.querySelector('[data-segment="confirmed"]');
    const unconfirmed = interval.querySelector('[data-segment="unconfirmed"]');
    // 21432073137 / 23240629691 = 92.21% confirmed, the remainder is unconfirmed.
    expect(Number(confirmed.getAttribute("data-bp"))).toBe(9221);
    expect(Number(unconfirmed.getAttribute("data-bp"))).toBe(779);
    expect(Number(confirmed.getAttribute("data-bp")) + Number(unconfirmed.getAttribute("data-bp"))).toBe(10000);
    expect(screen.getByText(copy("official_account.codex.interval_confirmed"))).toBeTruthy();
    expect(screen.getByText(copy("official_account.codex.interval_unconfirmed"))).toBeTruthy();
    // No average is ever printed as if it were a measured value.
    expect(screen.queryByText("22.3B")).toBeNull();
  });

  it("explains independent_only instead of drawing an interval", async () => {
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
    expect(screen.getByText(copy("official_account.codex.independent_title"))).toBeTruthy();
    expect(screen.getByText(copy("official_account.codex.independent_body"))).toBeTruthy();
    expect(screen.queryByTestId("codex-fusion-interval")).toBeNull();
  });

  it("explains a safety-blocked fusion with the hold copy", async () => {
    fetchOfficialAccountStatus.mockResolvedValue(makePayload({
      fusion: {
        ...BOUNDED_FUSION,
        status: "hold_safety",
        official_included: false,
        lower_bound_tokens: null,
        upper_bound_tokens: null,
        unreconciled_tokens: null,
        local_breakdown: null,
      },
    }));
    renderPanel();
    const fusion = await screen.findByTestId("codex-fusion");
    await waitFor(() => expect(within(fusion).getByText(copy("official_account.codex.hold_title"))).toBeTruthy());
    expect(within(fusion).getByText(copy("official_account.fusion.hold_hint"))).toBeTruthy();
    // The status chip carries the blocked state once; the block explains it.
    expect(screen.getByText(copy("official_account.fusion.status.hold"))).toBeTruthy();
    expect(within(fusion).queryByText(copy("official_account.codex.independent_title"))).toBeNull();
    expect(screen.queryByTestId("codex-fusion-interval")).toBeNull();
  });

  it("shows the exact total only when the exact guard is satisfied", async () => {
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

    const fusion = screen.getByTestId("codex-fusion");
    expect(within(fusion).getByText(copy("official_account.codex.fusion_exact_label"))).toBeTruthy();
    expect(within(fusion).getByText("18B")).toBeTruthy();
    expect(within(fusion).getByText(copy("official_account.codex.exact_note"))).toBeTruthy();
    expect(screen.queryByTestId("codex-fusion-interval")).toBeNull();
  });

  it("draws the daily-bucket coverage grid without inventing tokens for missing days", async () => {
    fetchOfficialAccountStatus.mockResolvedValue(makePayload());
    renderPanel();
    await screen.findByText(copy("official_account.fusion.status.bounded"));

    const coverage = screen.getByTestId("codex-coverage");
    const cells = Array.from(coverage.querySelectorAll("[data-state]"));
    expect(cells).toHaveLength(14);
    expect(cells.filter((cell) => cell.getAttribute("data-state") === "active")).toHaveLength(10);
    expect(cells.filter((cell) => cell.getAttribute("data-state") === "missing")).toHaveLength(4);
    // Missing days carry a "not provided" label, never a fabricated amount.
    const missingCell = cells.find((cell) => cell.getAttribute("data-state") === "missing");
    expect(missingCell.getAttribute("aria-label"))
      .toBe(copy("official_account.trend.missing_title", { date: "2026-12-04" }));
    expect(screen.getByTestId("codex-coverage-summary").textContent)
      .toBe(copy("official_account.codex.coverage_summary", {
        start: "2026-12-04",
        end: "2026-12-17",
        active: "10",
        missing: "4",
      }));
  });

  it("omits the coverage grid when the snapshot carries no daily buckets", async () => {
    fetchOfficialAccountStatus.mockResolvedValue(makePayload({
      current: makeCurrent({ daily: [], active_observed_days: 0 }),
    }));
    renderPanel();
    await screen.findByText(copy("official_account.fusion.status.bounded"));
    expect(screen.getByText(copy("official_account.codex.coverage_unavailable"))).toBeTruthy();
    expect(screen.getByTestId("codex-coverage").querySelectorAll("[data-state]")).toHaveLength(0);
  });

  it("summarises account, workspace, timezone, coverage, UNKNOWN and last sync", async () => {
    fetchOfficialAccountStatus.mockResolvedValue(makePayload());
    renderPanel();
    await screen.findByText(copy("official_account.fusion.status.bounded"));

    const quality = screen.getByTestId("codex-quality");
    expect(within(quality).getByText(copy("official_account.codex.quality_summary_title"))).toBeTruthy();
    const chips = within(quality).getAllByTestId("codex-quality-chip");
    expect(chips).toHaveLength(6);
    expect(quality.textContent).toContain(copy("official_account.codex.quality.state_unverified"));
    expect(quality.textContent).toContain("#ws42ab");
    expect(quality.textContent).toContain(copy("official_account.codex.quality.coverage_value", {
      active: "10",
      total: "14",
    }));
    // The audit reasons stay behind the expand toggle.
    expect(screen.queryByText(copy("official_account.fusion.reason.missing_days"))).toBeNull();
  });

  it("keeps every existing detail behind the expand toggle", async () => {
    fetchOfficialAccountStatus.mockResolvedValue(makePayload({
      fusion: { ...BOUNDED_FUSION, local_total_tokens: "1500", local_breakdown: SPLIT_BREAKDOWN },
    }));
    renderPanel();
    await screen.findByText(copy("official_account.fusion.status.bounded"));

    expect(screen.queryByText(copy("official_account.codex.official_ledger"))).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: copy("official_account.codex.expand") }));

    expect(screen.getByText(copy("official_account.codex.official_ledger"))).toBeTruthy();
    expect(screen.getAllByText(copy("official_account.codex.local_ledger")).length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText(copy("official_account.codex.breakdown.bound")).length).toBeGreaterThanOrEqual(2);
    expect(screen.getAllByText(copy("official_account.codex.breakdown.other_tools")).length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText(copy("official_account.codex.third_party_subtotal", { total: "222" }))).toBeTruthy();
    expect(screen.getByText(copy("official_account.codex.data_quality"))).toBeTruthy();
    expect(screen.getByText(copy("official_account.fusion.reason.missing_days"))).toBeTruthy();
    expect(screen.getByText(copy("official_account.fusion.reason.identity_unverified"))).toBeTruthy();
    expect(screen.queryByText(copy("official_account.codex.no_provenance"))).toBeNull();
  });

  it("reports a failed official sync without losing the summary", async () => {
    fetchOfficialAccountStatus.mockResolvedValue(makePayload());
    postOfficialAccountAction.mockRejectedValue(new Error("sync failed"));
    renderPanel();
    await screen.findByText(copy("official_account.fusion.status.bounded"));
    fireEvent.click(screen.getByRole("button", { name: copy("official_account.action.refresh") }));
    await screen.findByRole("status");
    expect(screen.getByTestId("codex-metric-official").textContent).toBe("4.8B");
  });

  it("shows an unavailable hint when the status request fails", async () => {
    fetchOfficialAccountStatus.mockRejectedValue(new Error("network down"));
    renderPanel();
    await screen.findByText(copy("official_account.codex.unavailable"));
  });

  it("stays fluid: no fixed widths, wrapping summaries and truncating long numbers", async () => {
    fetchOfficialAccountStatus.mockResolvedValue(makePayload());
    const { container } = renderPanel();
    await screen.findByText(copy("official_account.fusion.status.bounded"));

    // jsdom has no layout engine, so the responsive contract is asserted on the
    // class contract that Tailwind applies at narrow and wide breakpoints.
    const official = screen.getByTestId("codex-metric-official");
    expect(official.className).toContain("truncate");
    const metricsRow = official.parentElement.parentElement;
    expect(metricsRow.className).toContain("flex-wrap");
    expect(screen.getByTestId("codex-composition").className).not.toContain("w-[");
    const legend = screen.getAllByTestId("codex-composition-legend");
    expect(legend[0].parentElement.className).toContain("grid-cols-2");
    expect(legend[0].parentElement.className).toContain("sm:grid-cols-2");
    // Quality chips wrap instead of pushing the row wider than the card.
    expect(screen.getByTestId("codex-quality").querySelector(".flex-wrap")).toBeTruthy();
    // No inline pixel widths on the bars either.
    expect(container.querySelector('[style*="px"]')).toBeNull();
  });
});
