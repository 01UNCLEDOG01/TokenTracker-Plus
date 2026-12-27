import React from "react";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { LocaleProvider } from "../../foundation/LocaleProvider.jsx";
import { CurrencyContext } from "../../foundation/CurrencyProvider.jsx";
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
    workspace_scope_key: "scope_local_demo",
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

// TT-OAI-V4: the derived official supplement. The panel shows three figures by
// default and folds the account proof chain into the details, so the fixture
// carries the same shapes the engine emits (see src/lib/official-account/supplement.js).
const SUPPLEMENT = {
  schema_version: "official-account-supplement/v1",
  algorithm_version: "official-account-supplement-algorithm/v1",
  status: "computed",
  workspace_scope_key: "scope_local_demo",
  official_total_tokens: "4751845315",
  official_window: { from: "2026-12-04", to: "2026-12-17" },
  local_overlap_tokens: "1000000",
  supplement_tokens: "2000000000",
  days: [],
  days_with_official: 10,
  days_local_exceeds_official: 0,
  excluded_local: { other_account: "0", third_party: "222", other_tools: "0" },
  precision: {
    level: "conservative",
    caveats: [
      "official_day_boundary_unverified",
      "official_merge_blocked:workspace_or_member_identity_not_proven",
    ],
  },
  dedupe_rule: "per_day_floor",
  formula: "sum(max(0, official_day - local_codex_overlap_day))",
  reasons: [],
  included_in_home_total: true,
  other_workspaces: [
    {
      workspace_scope_key: "scope_other_9f10",
      plan_type: "plus",
      official_total_tokens: "9577219960",
      counted: false,
      reason: "official_workspace_overlap_not_excludable",
    },
  ],
};

function makePayload({
  enabled = true,
  current = makeCurrent(),
  fusion = BOUNDED_FUSION,
  syncInProgress = false,
  supplement = SUPPLEMENT,
} = {}) {
  return {
    schema_version: "official-account-dashboard/v1",
    generated_at: "2026-12-18T02:43:31.000Z",
    service: { enabled, sync_in_progress: syncInProgress },
    current,
    fusion,
    supplement,
  };
}

function renderPanel(props = {}) {
  return render(
    <LocaleProvider>
      <CodexOfficialAccountPanel provider={{ source: "codex", usage: 3124172017 }} {...props} />
    </LocaleProvider>,
  );
}

function expandDetails() {
  fireEvent.click(screen.getByRole("button", { name: copy("official_account.codex.expand") }));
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

  it("keeps the default view to three figures: cumulative, local capture, official supplement", async () => {
    fetchOfficialAccountStatus.mockResolvedValue(makePayload({
      fusion: {
        ...BOUNDED_FUSION,
        local_breakdown: {
          ...BOUNDED_FUSION.local_breakdown,
          local_codex_first_party_bound: "1000000000",
          local_codex_third_party: "0",
          local_codex_proxy_unverified: "0",
        },
      },
    }));
    renderPanel();
    await screen.findByText(copy("official_account.codex.section_title"));

    // The local ledger and the supplement stay separate figures, each with its
    // own scope, and the supplement never hides inside the local figure (that
    // was the V1-V3 product mismatch). The panel deliberately shows no pre-summed
    // number: the two scopes differ and any sum was read as a total.
    expect(screen.getByTestId("codex-metric-local").textContent).toBe("1B");
    expect(screen.getByTestId("codex-metric-supplement").textContent).toBe("2B");
    expect(screen.queryByTestId("codex-metric-combined")).toBeNull();

    // Labels are the product's answers, not the fusion vocabulary.
    expect(screen.getByText(copy("official_account.codex.supplement_total"))).toBeTruthy();

    // The card is titled as a supplement, and the badge states how trustworthy
    // that supplement is — not whether the raw fusion engine could merge it.
    expect(screen.queryByText(copy("official_account.fusion.status.bounded"))).toBeNull();
    expect(screen.getByText(copy("official_account.codex.badge.conservative"))).toBeTruthy();

    // One evidence caption: raw official total, coverage and precision.
    const caption = screen.getByTestId("codex-evidence-caption");
    expect(caption.textContent).toContain(copy("official_account.codex.official_raw", { total: "4.8B" }));
    expect(caption.textContent).toContain(copy("official_account.codex.quality.coverage_value", {
      active: "10",
      total: "14",
    }));
    expect(screen.getByTestId("codex-precision").getAttribute("data-level")).toBe("conservative");
    expect(screen.getByTestId("codex-precision").textContent)
      .toBe(copy("official_account.codex.precision.conservative"));
  });

  it("moves the fusion interval, composition, coverage grid and quality chips into the details", async () => {
    fetchOfficialAccountStatus.mockResolvedValue(makePayload());
    renderPanel();
    await screen.findByText(copy("official_account.codex.section_title"));

    // Nothing wide or dense is allowed in the collapsed card any more.
    expect(screen.queryByTestId("codex-fusion")).toBeNull();
    expect(screen.queryByTestId("codex-composition")).toBeNull();
    expect(screen.queryByTestId("codex-coverage")).toBeNull();
    expect(screen.queryByTestId("codex-quality")).toBeNull();
    expect(screen.queryByText(copy("official_account.codex.supplement_formula", {
      official: "4,751,845,315",
      deducted: "2,751,845,315",
      supplement: "2,000,000,000",
    }))).toBeNull();

    expandDetails();

    // Bounds are passed through unchanged once expanded.
    const fusion = screen.getByTestId("codex-fusion");
    expect(within(fusion).getByText("21.4B")).toBeTruthy();
    expect(within(fusion).getByText("23.2B")).toBeTruthy();
    expect(within(fusion).getByText(copy("official_account.codex.unreconciled_value", {
      tokens: "1.8B",
    }))).toBeTruthy();
    expect(screen.getByTestId("codex-composition")).toBeTruthy();
    expect(screen.getByTestId("codex-coverage")).toBeTruthy();
    expect(screen.getByTestId("codex-quality")).toBeTruthy();
  });

  it("explains how the supplement was derived and never overclaims it as Dot usage", async () => {
    fetchOfficialAccountStatus.mockResolvedValue(makePayload());
    renderPanel();
    await screen.findByText(copy("official_account.codex.section_title"));
    expandDetails();

    const detail = screen.getByTestId("codex-supplement-detail");
    expect(within(detail).getByText(copy("official_account.codex.supplement_title"))).toBeTruthy();
    // The subtraction uses the amount actually deducted (official − supplement),
    // never the candidate overlap. Using `local_overlap_tokens` here would print
    // "4,751,845,315 − 1,000,000 = 2,000,000,000", which is arithmetically false.
    expect(detail.textContent).toContain(copy("official_account.codex.supplement_formula", {
      official: "4,751,845,315",
      deducted: "2,751,845,315",
      supplement: "2,000,000,000",
    }));
    // The per-day floor rule and its precision are stated, not implied.
    expect(detail.textContent).toContain(copy("official_account.codex.supplement_rule"));
    expect(within(detail).getByTestId("codex-supplement-precision").getAttribute("data-level")).toBe("conservative");
    // Parameterised caveat keeps the blocking reason visible.
    expect(detail.textContent).toContain(copy("official_account.codex.caveat.official_merge_blocked", {
      reason: "workspace_or_member_identity_not_proven",
    }));

    // Candidate overlap is evidence only: it is rendered separately and must not
    // leak back into the subtraction (regression for the v1.63.0 fix).
    expect(detail.textContent).not.toContain(copy("official_account.codex.supplement_formula", {
      official: "4,751,845,315",
      deducted: "1,000,000",
      supplement: "2,000,000,000",
    }));
    expect(within(detail).getByTestId("codex-supplement-candidate-overlap").textContent)
      .toBe(copy("official_account.codex.supplement_overlap_evidence", { overlap: "1,000,000" }));

    // The second official workspace is listed but explicitly not counted: a
    // Team ledger sitting on a personal Plus account must never be summed.
    const workspaces = within(detail).getByTestId("codex-other-workspaces");
    expect(workspaces.textContent).toContain(copy("official_account.codex.supplement_other_workspace_row", {
      plan: "plus",
      total: "9,577,219,960",
      state: copy("official_account.codex.supplement_not_counted.official_workspace_overlap_not_excludable"),
    }));
  });

  it("fails closed: an unavailable supplement shows no number and no sum", async () => {
    fetchOfficialAccountStatus.mockResolvedValue(makePayload({
      supplement: {
        ...SUPPLEMENT,
        status: "unavailable",
        supplement_tokens: null,
        official_total_tokens: null,
        local_overlap_tokens: null,
        precision: null,
        reasons: ["local_ledger_unavailable"],
        included_in_home_total: false,
        other_workspaces: [],
      },
    }));
    renderPanel();
    await screen.findByText(copy("official_account.codex.section_title"));

    expect(screen.getByTestId("codex-metric-supplement").textContent)
      .toBe(copy("official_account.codex.supplement_unavailable"));
    // No supplement means no total claim: a silent local-only total would look
    // like a complete answer.
    expect(screen.queryByTestId("codex-metric-combined")).toBeNull();
    expect(screen.queryByTestId("codex-precision")).toBeNull();

    expandDetails();
    expect(screen.getByTestId("codex-supplement-detail").textContent)
      .toContain(copy("official_account.codex.supplement_blocked", {
        reason: copy("official_account.codex.supplement_reason.local_ledger_unavailable"),
      }));
  });

  it("renders the six mutually exclusive Codex sources as one composition bar", async () => {
    fetchOfficialAccountStatus.mockResolvedValue(makePayload({
      fusion: { ...BOUNDED_FUSION, local_total_tokens: "1500", local_breakdown: SPLIT_BREAKDOWN },
    }));
    renderPanel();
    await screen.findByText(copy("official_account.codex.section_title"));
    expandDetails();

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
    await screen.findByText(copy("official_account.codex.section_title"));
    expandDetails();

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
    await screen.findByText(copy("official_account.codex.section_title"));
    expandDetails();

    expect(screen.getByText(copy("official_account.codex.composition_missing"))).toBeTruthy();
    expect(screen.queryByTestId("codex-composition-bar")).toBeNull();
    // Falls back to the CODEX provider card's own usage.
    expect(screen.getByTestId("codex-metric-local").textContent).toBe("3.1B");

    expect(screen.getByText(copy("official_account.codex.no_provenance"))).toBeTruthy();
  });

  it("keeps UNKNOWN for the local total when neither breakdown nor provider usage exists", async () => {
    fetchOfficialAccountStatus.mockResolvedValue(makePayload({
      fusion: { ...BOUNDED_FUSION, local_breakdown: null },
    }));
    renderPanel({ provider: null });
    await screen.findByText(copy("official_account.codex.section_title"));
    expect(screen.getByTestId("codex-metric-local").textContent)
      .toBe(copy("official_account.codex.local_total_unknown"));
  });

  it("draws the bounded interval without pretending the midpoint is exact", async () => {
    fetchOfficialAccountStatus.mockResolvedValue(makePayload());
    renderPanel();
    await screen.findByText(copy("official_account.codex.section_title"));
    expandDetails();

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
    await screen.findByText(copy("official_account.codex.section_title"));
    expandDetails();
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
    await screen.findByText(copy("official_account.codex.section_title"));
    expandDetails();
    const fusion = screen.getByTestId("codex-fusion");
    await waitFor(() => expect(within(fusion).getByText(copy("official_account.codex.hold_title"))).toBeTruthy());
    expect(within(fusion).getByText(copy("official_account.fusion.hold_hint"))).toBeTruthy();
    // The chip no longer reports the raw fusion state: it reports how
    // trustworthy the supplement is. The blocked state lives in the details.
    expect(screen.getByText(copy("official_account.codex.badge.conservative"))).toBeTruthy();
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
    await screen.findByText(copy("official_account.codex.section_title"));
    expandDetails();

    const fusion = screen.getByTestId("codex-fusion");
    expect(within(fusion).getByText(copy("official_account.codex.fusion_exact_label"))).toBeTruthy();
    expect(within(fusion).getByText("18B")).toBeTruthy();
    expect(within(fusion).getByText(copy("official_account.codex.exact_note"))).toBeTruthy();
    expect(screen.queryByTestId("codex-fusion-interval")).toBeNull();
  });

  it("draws the daily-bucket coverage grid without inventing tokens for missing days", async () => {
    fetchOfficialAccountStatus.mockResolvedValue(makePayload());
    renderPanel();
    await screen.findByText(copy("official_account.codex.section_title"));
    expandDetails();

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
    await screen.findByText(copy("official_account.codex.section_title"));
    expandDetails();
    expect(screen.getByText(copy("official_account.codex.coverage_unavailable"))).toBeTruthy();
    expect(screen.getByTestId("codex-coverage").querySelectorAll("[data-state]")).toHaveLength(0);
  });

  it("summarises account, workspace, timezone, coverage, UNKNOWN and last sync", async () => {
    fetchOfficialAccountStatus.mockResolvedValue(makePayload());
    renderPanel();
    await screen.findByText(copy("official_account.codex.section_title"));

    // The audit reasons stay behind the expand toggle.
    expect(screen.queryByText(copy("official_account.fusion.reason.missing_days"))).toBeNull();
    expandDetails();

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
  });

  it("keeps every existing detail behind the expand toggle", async () => {
    fetchOfficialAccountStatus.mockResolvedValue(makePayload({
      fusion: { ...BOUNDED_FUSION, local_total_tokens: "1500", local_breakdown: SPLIT_BREAKDOWN },
    }));
    renderPanel();
    await screen.findByText(copy("official_account.codex.section_title"));

    expect(screen.queryByText(copy("official_account.codex.official_ledger"))).toBeNull();
    expect(screen.queryByTestId("codex-supplement-detail")).toBeNull();
    expandDetails();

    expect(screen.getByText(copy("official_account.codex.official_ledger"))).toBeTruthy();
    expect(screen.getByTestId("codex-supplement-detail")).toBeTruthy();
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
    await screen.findByText(copy("official_account.codex.section_title"));
    fireEvent.click(screen.getByRole("button", { name: copy("official_account.action.refresh") }));
    await screen.findByRole("status");
    // A failed refresh must not silently drop the supplement out of the total.
    expect(screen.getByTestId("codex-metric-supplement").textContent).toBe("2B");
  });

  it("shows an unavailable hint when the status request fails", async () => {
    fetchOfficialAccountStatus.mockRejectedValue(new Error("network down"));
    renderPanel();
    await screen.findByText(copy("official_account.codex.unavailable"));
  });

  it("stays fluid: no fixed widths, wrapping summaries and truncating long numbers", async () => {
    fetchOfficialAccountStatus.mockResolvedValue(makePayload());
    const { container } = renderPanel();
    await screen.findByText(copy("official_account.codex.section_title"));
    expandDetails();

    // jsdom has no layout engine, so the responsive contract is asserted on the
    // class contract that Tailwind applies at narrow and wide breakpoints.
    const supplement = screen.getByTestId("codex-metric-supplement");
    expect(supplement.className).toContain("truncate");
    const metricsRow = supplement.parentElement.parentElement;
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

describe("CodexOfficialAccountPanel · range scoping (W11)", () => {
  beforeEach(() => {
    fetchOfficialAccountStatus.mockReset();
    postOfficialAccountAction.mockReset();
  });

  it("keeps refresh in the selected period and displays the separate raw totals", async () => {
    const range = { from: "2026-12-26", to: "2026-12-26" };
    const cached = { ...makePayload(), comparison_range: { local_codex_tokens: "103991985", official_tokens: null } };
    const refreshed = {
      ...cached,
      comparison_range: { local_codex_tokens: "103991985", official_tokens: "1531226970" },
      supplement_range: { ...range, tokens: "90000000", days: 1 },
    };
    fetchOfficialAccountStatus.mockResolvedValueOnce(cached).mockResolvedValueOnce(refreshed);
    postOfficialAccountAction.mockResolvedValue({ ok: true, result: { ok: true }, payload: makePayload() });
    renderPanel({ range });
    expect((await screen.findByTestId("codex-metric-local")).title).toContain("103,991,985");
    expect(screen.getByTestId("codex-metric-supplement").textContent).toBe(copy("official_account.codex.supplement_unavailable"));
    fireEvent.click(screen.getByRole("button", { name: copy("official_account.action.refresh") }));
    await waitFor(() => expect(screen.getByTestId("codex-metric-supplement").title).toContain("90,000,000"));
    expect(screen.getByTestId("codex-metric-official-range").title).toContain("1,531,226,970");
    expect(fetchOfficialAccountStatus.mock.calls).toEqual([[range], [range]]);
  });

  it("reports a provider failure returned inside a successful HTTP request", async () => {
    fetchOfficialAccountStatus.mockResolvedValue(makePayload());
    postOfficialAccountAction.mockResolvedValue({ ok: true, result: { ok: false, error: { category: "timeout" } } });
    renderPanel();
    await screen.findByTestId("codex-metric-supplement");
    fireEvent.click(screen.getByRole("button", { name: copy("official_account.action.refresh") }));
    await screen.findByText(copy("official_account.error.unknown"));
    expect(screen.getByTestId("codex-metric-supplement").textContent).toBe("2B");
  });

  it("prices and scopes the supplement to the page's own window", async () => {
    // A one-day page must never print the lifetime supplement (6 B) beside a
    // one-day total, and the supplement's value has to be visible.
    fetchOfficialAccountStatus.mockResolvedValue({
      ...makePayload(),
      supplement_range: {
        from: "2026-12-18",
        to: "2026-12-18",
        tokens: "1343552537",
        days: 1,
        cost_usd: 2144.667313,
        cost_state: "estimated",
        cost_method: "same_day_local_blend",
        rate_per_million_usd: 1.596266,
      },
    });
    renderPanel({ range: { from: "2026-12-18", to: "2026-12-18" } });
    const metric = await screen.findByTestId("codex-metric-supplement");
    expect(metric.getAttribute("title")).toContain("1,343,552,537");
    expect(metric.getAttribute("title")).not.toContain("6,036,567,886");
    expect(fetchOfficialAccountStatus).toHaveBeenCalledWith({ from: "2026-12-18", to: "2026-12-18" });
  });

  it("shows the estimated value with its day count", async () => {
    fetchOfficialAccountStatus.mockResolvedValue({
      ...makePayload(),
      supplement_range: {
        from: "2026-12-18",
        to: "2026-12-18",
        tokens: "1343552537",
        days: 1,
        cost_usd: 2144.667313,
        cost_state: "estimated",
        cost_method: "same_day_local_blend",
        rate_per_million_usd: 1.596266,
      },
    });
    renderPanel({ range: { from: "2026-12-18", to: "2026-12-18" } });
    await screen.findByTestId("codex-metric-supplement");
    expect(screen.getByText(/This range: 1 day\(s\), est\. \$2,144\.66/)).toBeTruthy();
  });

  it("keeps the subtraction lifetime-scoped even when the page has a window", async () => {
    // Regression (W13 final acceptance): the official total and the actual
    // deduction are lifetime figures, so the equation has to close against the
    // lifetime supplement. Printing the range-scoped supplement here produced
    // "14,679,026,973 − 2,079,197,463 = 2,683,708,650", which is false.
    fetchOfficialAccountStatus.mockResolvedValue({
      ...makePayload(),
      supplement_range: {
        from: "2026-12-18",
        to: "2026-12-18",
        tokens: "1343552537",
        days: 1,
        cost_usd: 2144.667313,
        cost_state: "estimated",
        cost_method: "same_day_local_blend",
        rate_per_million_usd: 1.596266,
      },
    });
    renderPanel({ range: { from: "2026-12-18", to: "2026-12-18" } });
    await screen.findByTestId("codex-metric-supplement");
    expandDetails();
    const detail = screen.getByTestId("codex-supplement-detail");
    expect(detail.textContent).toContain(copy("official_account.codex.supplement_formula", {
      official: "4,751,845,315",
      deducted: "2,751,845,315",
      supplement: "2,000,000,000",
    }));
    expect(detail.textContent).not.toContain(copy("official_account.codex.supplement_formula", {
      official: "4,751,845,315",
      deducted: "2,751,845,315",
      supplement: "1,343,552,537",
    }));

  });

  it("keeps the lifetime reconciliation intact when no window is given", async () => {
    fetchOfficialAccountStatus.mockResolvedValue(makePayload());
    renderPanel();
    const metric = await screen.findByTestId("codex-metric-supplement");
    expect(metric.getAttribute("title")).toContain("2,000,000,000");
    expect(fetchOfficialAccountStatus).toHaveBeenCalledWith(null);
  });

  describe("settlement model", () => {
    const RANGE = { from: "2026-12-18", to: "2026-12-18" };

    function settlementPayload({ rangeSettlement, rules = [], mode = "rules" } = {}) {
      const payload = makePayload();
      return {
        ...payload,
        settlement: {
          schema_version: "official-account-settlement/v1",
          workspace_scope_key: "scope_local_demo",
          mode,
          rules,
          service_tiers: ["auto", "standard", "priority"],
        },
        supplement_range: {
          from: "2026-12-18",
          to: "2026-12-18",
          tokens: "1343552537",
          days: 1,
          cost_usd: 2031.84,
          cost_state: rangeSettlement?.unpriced_days?.length ? "partial" : "estimated",
          cost_method: "settlement_model",
          rate_per_million_usd: 1.512287,
          settlement: rangeSettlement,
          unpriced_days: rangeSettlement?.unpriced_days || [],
        },
      };
    }

    async function openSettlement() {
      await screen.findByText(copy("official_account.codex.section_title"));
      expandDetails();
      fireEvent.click(await screen.findByTestId("codex-settlement-toggle"));
    }

    it("shows which model priced the range and its ratios", async () => {
      fetchOfficialAccountStatus.mockResolvedValue(settlementPayload({
        rangeSettlement: {
          model: "gpt-6.2-astra",
          cache_rate: 0.9591,
          output_share: 0.00369,
          ratios_source: "local_same_model_sample",
          service_tier: "priority",
          multiplier: 2,
          tier_source: "same_model_observed",
          price: { input: 8, output: 40, cache_read: 0.4 },
          rate_per_million_usd: 1.512287,
          days: 1,
        },
      }));
      renderPanel({ range: RANGE });
      await openSettlement();
      const line = await screen.findByTestId("codex-settlement-current");
      expect(line.textContent).toContain("gpt-6.2-astra");
      expect(line.textContent).toContain("95.9");
      expect(line.textContent).toContain("0.4");
      const tier = await screen.findByTestId("codex-settlement-tier-current");
      expect(tier.textContent).toContain("2");
      expect(tier.textContent).toContain(copy("official_account.settlement.tier_source.sample"));
    });

    it("names the workspace-observed tier instead of hiding it in the API", async () => {
      fetchOfficialAccountStatus.mockResolvedValue(settlementPayload({
        rangeSettlement: {
          model: "gpt-6.2-astra",
          cache_rate: 0.9,
          output_share: 0.002,
          ratios_source: "workspace_blend",
          service_tier: "auto",
          multiplier: 2,
          tier_source: "workspace_observed",
          price: { input: 8, output: 40, cache_read: 0.4 },
          rate_per_million_usd: 1.25,
          days: 1,
        },
      }));
      renderPanel({ range: RANGE });
      await openSettlement();
      const tier = await screen.findByTestId("codex-settlement-tier-current");
      expect(tier.textContent).toContain(copy("official_account.settlement.tier_source.workspace"));
      const source = await screen.findByTestId("codex-settlement-source");
      expect(source.textContent).toContain("local Codex sample");
    });

    it("previews the amount for the typed ratios before saving", async () => {
      fetchOfficialAccountStatus.mockResolvedValue(settlementPayload({
        rangeSettlement: {
          model: "gpt-6.2-astra",
          cache_rate: 0.98,
          output_share: 0.002,
          ratios_source: "workspace_blend",
          service_tier: "auto",
          multiplier: 2,
          tier_source: "workspace_observed",
          price: { input: 8, output: 40, cache_read: 0.4 },
          rate_per_million_usd: 1.2608,
          days: 1,
        },
      }));
      renderPanel({ range: RANGE });
      await openSettlement();
      fireEvent.change(screen.getByTestId("codex-settlement-model"), { target: { value: "gpt-6.2-astra" } });
      fireEvent.change(screen.getByTestId("codex-settlement-cache"), { target: { value: "100" } });
      fireEvent.change(screen.getByTestId("codex-settlement-output"), { target: { value: "0" } });
      fireEvent.change(screen.getByTestId("codex-settlement-tier"), { target: { value: "priority" } });
      const preview = await screen.findByTestId("codex-settlement-preview");
      // 100% cache at $0.4/M with the 2x priority tier = $0.8 per 1M tokens.
      expect(preview.textContent).toContain("0.8");
    });

    it("saves a rule with manual ratios converted to fractions", async () => {
      fetchOfficialAccountStatus.mockResolvedValue(settlementPayload({ rangeSettlement: null }));
      postOfficialAccountAction.mockResolvedValue({ ok: true });
      renderPanel({ range: RANGE });
      await openSettlement();
      fireEvent.change(screen.getByTestId("codex-settlement-model"), { target: { value: "gpt-6.2-astra" } });
      fireEvent.change(screen.getByTestId("codex-settlement-from"), { target: { value: "2026-12-18" } });
      fireEvent.change(screen.getByTestId("codex-settlement-cache"), { target: { value: "95" } });
      fireEvent.change(screen.getByTestId("codex-settlement-output"), { target: { value: "2" } });
      fireEvent.click(screen.getByTestId("codex-settlement-save"));
      await waitFor(() => expect(postOfficialAccountAction).toHaveBeenCalledWith("settlementSave", {
        workspaceScopeKey: "scope_local_demo",
        rule: {
          model: "gpt-6.2-astra",
          from: "2026-12-18",
          cache_rate: 0.95,
          output_share: 0.02,
          service_tier: "auto",
        },
      }));
      // A save must refresh the panel so the new money shows immediately.
      await waitFor(() => expect(fetchOfficialAccountStatus).toHaveBeenCalledTimes(2));
    });

    it("deletes a rule and can fall back to automatic pricing", async () => {
      fetchOfficialAccountStatus.mockResolvedValue(settlementPayload({
        rangeSettlement: null,
        rules: [{ id: "rule-1", model: "gpt-6.3-astra", from: "2026-01-01", service_tier: "auto" }],
      }));
      postOfficialAccountAction.mockResolvedValue({ ok: true });
      renderPanel({ range: RANGE });
      await openSettlement();
      fireEvent.click(screen.getByText(copy("official_account.settlement.delete_rule")));
      await waitFor(() => expect(postOfficialAccountAction).toHaveBeenCalledWith("settlementDelete", {
        workspaceScopeKey: "scope_local_demo",
        id: "rule-1",
      }));
      fireEvent.click(screen.getByTestId("codex-settlement-reset"));
      await waitFor(() => expect(postOfficialAccountAction).toHaveBeenCalledWith("settlementReset", {
        workspaceScopeKey: "scope_local_demo",
      }));
    });

    it("says so when a day has no trustworthy price instead of showing zero", async () => {
      const payload = settlementPayload({ rangeSettlement: null });
      payload.supplement_range.cost_state = "partial";
      payload.supplement_range.cost_usd = null;
      payload.supplement_range.unpriced_days = ["2026-12-18"];
      fetchOfficialAccountStatus.mockResolvedValue(payload);
      renderPanel({ range: RANGE });
      await openSettlement();
      expect(await screen.findByTestId("codex-settlement-unpriced")).toBeTruthy();
    });

    it("formats range supplement equivalent cost in the active display currency", async () => {
      fetchOfficialAccountStatus.mockResolvedValue(settlementPayload({
        rangeSettlement: {
          model: "gpt-6.2-astra",
          cache_rate: 0.9,
          output_share: 0.002,
          ratios_source: "workspace_blend",
          service_tier: "auto",
          multiplier: 1,
          tier_source: "standard",
          price: { input: 8, output: 40, cache_read: 0.4 },
          rate_per_million_usd: 1.5,
          days: 1,
        },
      }));
      render(
        <LocaleProvider>
          <CurrencyContext.Provider value={{ currency: "CNY", rate: 7.2, symbol: "¥", rates: { USD: 1, CNY: 7.2 }, setCurrency: () => {}, refreshRates: () => {} }}>
            <CodexOfficialAccountPanel provider={{ source: "codex", usage: 3124172017 }} range={RANGE} />
          </CurrencyContext.Provider>
        </LocaleProvider>,
      );
      await screen.findByText(copy("official_account.codex.section_title"));
      // 2031.84 * 7.2 = 14629.248 -> truncated to ¥14,629.24 by formatUsdCurrency
      expect(screen.getByText(/¥14,629\.24/)).toBeTruthy();
    });
  });
});
