import React from "react";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { LocaleProvider } from "../../foundation/LocaleProvider.jsx";
import { OfficialAccountActivityCard } from "./OfficialAccountActivityCard.jsx";
import { copy } from "../../../lib/copy";

vi.mock("../../../lib/official-account-api", () => ({
  fetchOfficialAccountStatus: vi.fn(),
  postOfficialAccountAction: vi.fn(),
}));

import {
  fetchOfficialAccountStatus,
  postOfficialAccountAction,
} from "../../../lib/official-account-api";

function makePayload(overrides = {}) {
  const current = {
    workspace_scope_key: "scope_local_abcdef123456",
    workspace_short_id: "123456",
    stale: false,
    stale_threshold_ms: 86_400_000,
    captured_at: "2026-01-02T00:00:00.000Z",
    received_at: "2026-01-02T00:00:10.000Z",
    recorded_at: "2026-01-02T00:00:11.000Z",
    last_success_at: "2026-01-02T00:00:10.000Z",
    last_attempt_at: "2026-01-02T00:00:10.000Z",
    last_error_category: null,
    official_timezone_status: "unknown",
    summary: {
      lifetime_tokens: "123456789012345678901",
      peak_daily_tokens: "2500",
      longest_running_turn_sec: "3661",
      current_streak_days: "2",
      longest_streak_days: "5",
    },
    summary_presence: {
      lifetimeTokens: "observed",
      peakDailyTokens: "observed",
      longestRunningTurnSec: "observed",
      currentStreakDays: "observed",
      longestStreakDays: "observed",
    },
    daily_buckets_state: "observed",
    daily: [
      { date: "2026-01-01", tokens: "1000", is_explicit_zero: false, is_positive: true },
      { date: "2026-01-02", tokens: "2500", is_explicit_zero: false, is_positive: true },
      { date: "2026-01-04", tokens: "0", is_explicit_zero: true, is_positive: false },
    ],
    active_observed_days: 2,
    coverage: { missingDaysWithinWindow: 1, windowStart: "2026-01-01", windowEnd: "2026-01-04" },
    consistency: null,
    data_state: "complete",
    trust_state: "official_read",
    account: { account_type: "chatgpt", plan_type: "plus", plan_label: "Plus" },
    identity: {
      identity_stability: "unverified",
      merge_eligible: false,
      merge_blocked_reason: "workspace_or_member_identity_not_proven",
      workspace_identity_stable: false,
    },
    client: { kind: "npm-cli", version: "0.165.0", protocol_version: "official-account-protocol/v1" },
    source: { id: "openai-codex-app-server", protocol_version: "official-account-protocol/v1" },
    revision: {
      count: 1,
      pending_confirmation: false,
      ordering_certainty: "server_order_unknown",
      cross_device_consistency: "not_guaranteed_without_server_order",
      history_window_guaranteed: false,
    },
  };
  return {
    schema_version: "official-account-dashboard/v1",
    generated_at: "2026-01-02T00:00:12.000Z",
    service: {
      enabled: true,
      started: true,
      sync_in_progress: false,
      last_reason: "manual",
      last_attempt_at: "2026-01-02T00:00:10.000Z",
      last_error_category: null,
      last_error_at: null,
      last_sync_result: null,
      consecutive_failures: 0,
      auto_sync: {
        interval_ms: 1_800_000,
        next_at: "2026-01-02T00:30:10.000Z",
        backoff_ms: 3_600_000,
        max_backoff_ms: 14_400_000,
      },
      capability: {
        state: "available",
        discovered: true,
        client_kind: "npm-cli",
        client_version: "0.165.0",
        discovery_source: "synthetic-fixture",
        checked_at: "2026-01-02T00:00:00.000Z",
        last_error_category: null,
      },
      binary_preference: "auto",
      stale_threshold_ms: 86_400_000,
      protocol_version: "official-account-protocol/v1",
    },
    current: overrides.current === null ? null : { ...current, ...(overrides.current || {}) },
    workspaces: [
      {
        workspace_scope_key: current.workspace_scope_key,
        workspace_short_id: current.workspace_short_id,
        plan_label: "Plus",
        stale: false,
        captured_at: current.captured_at,
        last_success_at: current.last_success_at,
        pending_confirmation: false,
      },
      {
        workspace_scope_key: "scope_local_second_999999",
        workspace_short_id: "999999",
        plan_label: "Business",
        stale: false,
        captured_at: "2026-01-01T00:00:00.000Z",
        last_success_at: "2026-01-01T00:00:00.000Z",
        pending_confirmation: false,
      },
    ],
    active_workspace_scope_key: current.workspace_scope_key,
    isolation: {
      independent_from_codex_tool_ledger: true,
      included_in_home_total: false,
      raw_payload_stored: false,
      auth_tokens_read: false,
      generation_methods_called: false,
      hourly_data_fabricated: false,
      missing_bucket_treated_as_zero: false,
      cross_device_auto_merge: false,
    },
    ...(overrides.payload || {}),
  };
}

function disabledPayload() {
  const payload = makePayload();
  return {
    ...payload,
    service: {
      ...payload.service,
      enabled: false,
      last_attempt_at: null,
      last_sync_result: null,
      capability: { ...payload.service.capability, state: "available" },
    },
    current: null,
    workspaces: [],
    active_workspace_scope_key: null,
  };
}

function renderCard() {
  return render(
    <LocaleProvider>
      <OfficialAccountActivityCard />
    </LocaleProvider>,
  );
}

describe("OfficialAccountActivityCard", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
  });

  it("is off by default and enables only on explicit click", async () => {
    fetchOfficialAccountStatus.mockResolvedValue(disabledPayload());
    postOfficialAccountAction.mockResolvedValue({
      ok: true,
      payload: makePayload(),
      result: { ok: true, status: "current" },
    });
    renderCard();
    expect(await screen.findByText(copy("official_account.disabled.title"))).toBeInTheDocument();
    expect(screen.getByText(copy("official_account.card.badge.independent"))).toBeInTheDocument();
    expect(screen.queryByText(copy("official_account.metric.lifetime"))).not.toBeInTheDocument();
    expect(postOfficialAccountAction).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: copy("official_account.action.enable") }));
    await waitFor(() => {
      expect(postOfficialAccountAction).toHaveBeenCalledWith("enable", { sync: true });
    });
    expect(await screen.findByText(copy("official_account.metric.lifetime"))).toBeInTheDocument();
    expect(screen.getByText(copy("official_account.action.done"))).toBeInTheDocument();
  });

  it("renders summary metrics, missing-day gaps, explicit zero, and full-integer toggle", async () => {
    fetchOfficialAccountStatus.mockResolvedValue(makePayload());
    const { container } = renderCard();
    expect(await screen.findByText(copy("official_account.metric.lifetime"))).toBeInTheDocument();
    expect(screen.getByText(copy("official_account.identity.workspace_state"))).toBeInTheDocument();
    expect(screen.getByText(copy("official_account.metric.peak_day"))).toBeInTheDocument();
    expect(screen.getByText(copy("official_account.metric.active_days"))).toBeInTheDocument();
    expect(container.textContent).toContain(copy("official_account.source.last_sync", { time: "" }).replace(/\s+$/, ""));

    // Full integer toggle reveals exact arbitrary-precision value with grouping.
    fireEvent.click(screen.getByRole("button", { name: copy("official_account.action.full_integer") }));
    await waitFor(() => {
      expect(screen.getByText("123,456,789,012,345,678,901")).toBeInTheDocument();
    });

    // Expand details: persisted in localStorage and free of raw identity data.
    fireEvent.click(screen.getByRole("button", { name: copy("official_account.action.expand") }));
    expect(localStorage.getItem("tt.officialAccount.expanded")).toBe("1");
    expect(screen.getByText(copy("official_account.trend.title"))).toBeInTheDocument();
    expect(screen.getByText(copy("official_account.trend.note"))).toBeInTheDocument();
    expect(screen.getByText(copy("official_account.daily.title"))).toBeInTheDocument();
    expect(screen.getByText(copy("official_account.source.isolation"))).toBeInTheDocument();
    expect(screen.getByText(copy("official_account.source.identity"))).toBeInTheDocument();
    expect(screen.getByText(copy("official_account.metric.longest_turn"))).toBeInTheDocument();
    expect(screen.getByText(copy("official_account.metric.current_streak"))).toBeInTheDocument();
    expect(screen.getByText(copy("official_account.metric.longest_streak"))).toBeInTheDocument();
    expect(screen.getByText(copy("official_account.daily.missing_days", { count: 1 }))).toBeInTheDocument();
    // Missing date (2026-01-03) has a dashed gap with an explicit "not provided" title; explicit zero is separately labelled.
    const missingEl = container.querySelector('[title="' + copy("official_account.trend.missing_title", { date: "2026-01-03" }) + '"]');
    expect(missingEl).not.toBeNull();
    const zeroEl = container.querySelector('[title="' + copy("official_account.trend.zero_title", { date: "2026-01-04" }) + '"]');
    expect(zeroEl).not.toBeNull();
    const zeroTitle = copy("official_account.trend.zero_title", { date: "2026-01-04" });
    expect(zeroTitle).not.toMatch(/2026-01-04 · [-]?$/);
    // Raw synthetic account identifiers/emails never appear.
    expect(container.textContent).not.toContain("synthetic@example.invalid");
    expect(container.textContent).not.toContain("acct_synthetic_alpha");
  });

  it("restores expanded/full-integer state after remount (auto memory)", async () => {
    fetchOfficialAccountStatus.mockResolvedValue(makePayload());
    const first = renderCard();
    await screen.findByText(copy("official_account.metric.lifetime"));
    fireEvent.click(screen.getByRole("button", { name: copy("official_account.action.expand") }));
    fireEvent.click(screen.getByRole("button", { name: copy("official_account.action.full_integer") }));
    expect(localStorage.getItem("tt.officialAccount.expanded")).toBe("1");
    expect(localStorage.getItem("tt.officialAccount.fullInteger")).toBe("1");
    first.unmount();

    renderCard();
    expect(await screen.findByText(copy("official_account.trend.title"))).toBeInTheDocument();
    expect(screen.getByText("123,456,789,012,345,678,901")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: copy("official_account.action.compact") })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: copy("official_account.action.collapse") })).toBeInTheDocument();
  });

  it("shows stale, error and pending banners without discarding the last snapshot", async () => {
    const payload = makePayload({ current: { stale: true, revision: { pending_confirmation: true } } });
    payload.service.last_error_category = "timeout";
    payload.service.last_error_at = "2026-01-03T00:00:00.000Z";
    payload.service.capability.state = "available";
    fetchOfficialAccountStatus.mockResolvedValue(payload);
    renderCard();
    expect(await screen.findByText(copy("official_account.sync.status.error"))).toBeInTheDocument();
    expect(screen.getByText(copy("official_account.sync.last_error", {
      category: copy("official_account.error.timeout"),
    }))).toBeInTheDocument();
    expect(screen.getByText(
      `${copy("official_account.sync.status.stale")} · ${copy("official_account.sync.stale_threshold", { hours: 24 })}`
    )).toBeInTheDocument();
    // Metrics from the last successful snapshot remain visible.
    expect(screen.getByText(copy("official_account.metric.lifetime"))).toBeInTheDocument();
  });

  it("supports refresh failure notice, workspace switch, disable, and confirmed unbind", async () => {
    fetchOfficialAccountStatus.mockResolvedValue(makePayload());
    postOfficialAccountAction
      .mockResolvedValueOnce({
        ok: true,
        payload: makePayload(),
        result: { ok: false, error: { category: "rate_limited" } },
      })
      .mockResolvedValueOnce({
        ok: true,
        payload: makePayload(),
        result: { ok: true },
      })
      .mockResolvedValueOnce({ ok: true, payload: disabledPayload() });

    renderCard();
    await screen.findByText(copy("official_account.metric.lifetime"));
    fireEvent.click(screen.getByRole("button", { name: copy("official_account.action.refresh") }));
    expect(await screen.findByText(copy("official_account.error.rate_limited"))).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: copy("official_account.action.expand") }));
    const switchButtons = screen.getAllByRole("button");
    const workspaceButton = switchButtons.find((btn) =>
      btn.textContent.includes(copy("official_account.workspace.list_item", { id: "999999", plan: "Business" })),
    );
    expect(workspaceButton).toBeTruthy();
    fireEvent.click(workspaceButton);
    await waitFor(() => {
      expect(postOfficialAccountAction).toHaveBeenCalledWith("select", {
        workspaceScopeKey: "scope_local_second_999999",
      });
    });

    fireEvent.click(screen.getByRole("button", { name: copy("official_account.action.disable") }));
    await waitFor(() => {
      expect(postOfficialAccountAction).toHaveBeenCalledWith("disable", {});
    });
    expect(await screen.findByText(copy("official_account.disabled.title"))).toBeInTheDocument();

    // Re-enable to exercise the unbind confirmation flow.
    postOfficialAccountAction.mockResolvedValueOnce({
      ok: true,
      payload: makePayload(),
      result: { ok: true },
    });
    fireEvent.click(screen.getByRole("button", { name: copy("official_account.action.enable") }));
    await screen.findByText(copy("official_account.metric.lifetime"));
    expect(postOfficialAccountAction).toHaveBeenCalledWith("enable", { sync: true });
    // Expansion is remembered across enable/disable; details are already open.
    expect(screen.getByText(copy("official_account.trend.title"))).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: copy("official_account.action.unbind") }));
    expect(screen.getByText(copy("official_account.confirm.unbind_note"))).toBeInTheDocument();
    postOfficialAccountAction.mockResolvedValueOnce({
      ok: true,
      payload: { ...makePayload(), current: null, workspaces: [], active_workspace_scope_key: null },
      result: { unbound: true },
    });
    fireEvent.click(screen.getByRole("button", { name: copy("official_account.action.confirm_unbind") }));
    await waitFor(() => {
      expect(postOfficialAccountAction).toHaveBeenCalledWith("unbind", {
        workspaceScopeKey: "scope_local_abcdef123456",
      });
    });
    expect(await screen.findByText(copy("official_account.enabled.no_data.title"))).toBeInTheDocument();
  });

  it("renders unsupported Codex graceful degradation copy", async () => {
    const payload = disabledPayload();
    payload.service.capability.state = "unsupported_client";
    fetchOfficialAccountStatus.mockResolvedValue(payload);
    renderCard();
    expect(await screen.findByText(copy("official_account.sync.status.unsupported"))).toBeInTheDocument();
  });

  it("shows a bounded fusion preview with reasons without fabricating attribution", async () => {
    const payload = makePayload({
      payload: {
        fusion: {
          algorithm_version: "official-account-fusion/v1",
          status: "bounded",
          official_included: true,
          exact_total_tokens: null,
          lower_bound_tokens: "137484204251",
          upper_bound_tokens: "150994526715",
          official_total_tokens: "9504951159",
          local_total_tokens: "141489575556",
          unreconciled_tokens: "13510322464",
          reasons: ["local_rows_with_unverified_overlap_reported_as_range"],
          mode: "preview_read_only",
          local_source: "queue_jsonl",
        },
      },
    });
    fetchOfficialAccountStatus.mockResolvedValue(payload);
    renderCard();
    const block = await screen.findByTestId("official-account-fusion-preview");
    expect(within(block).getByText(copy("official_account.fusion.status.bounded"))).toBeInTheDocument();
    expect(within(block).getByText(copy("official_account.fusion.range_hint"))).toBeInTheDocument();
    expect(within(block).getByText(copy("official_account.fusion.reason.unverified_overlap"))).toBeInTheDocument();
    expect(within(block).getByText(copy("official_account.fusion.reason.timezone"))).toBeInTheDocument();
    expect(within(block).queryByText(/2026-01-0[12]/)).not.toBeInTheDocument();
  });

  it("shows independent-only fusion state with safe degradation copy", async () => {
    const payload = makePayload({
      payload: {
        fusion: {
          algorithm_version: "official-account-fusion/v1",
          status: "independent_only",
          official_included: false,
          exact_total_tokens: null,
          reasons: ["workspace_or_member_identity_not_proven"],
          mode: "preview_read_only",
          local_source: "queue_jsonl",
        },
      },
    });
    fetchOfficialAccountStatus.mockResolvedValue(payload);
    renderCard();
    const block = await screen.findByTestId("official-account-fusion-preview");
    expect(within(block).getByText(copy("official_account.fusion.status.independent"))).toBeInTheDocument();
    expect(within(block).getByText(copy("official_account.fusion.independent_hint"))).toBeInTheDocument();
  });

  it("renders a safety-blocked hold state with its blocking reason instead of a fabricated range", async () => {
    const payload = makePayload({
      payload: {
        fusion: {
          algorithm_version: "official-account-fusion/v2",
          status: "hold_workspace_unpartitioned",
          official_included: false,
          exact_total_tokens: null,
          lower_bound_tokens: null,
          upper_bound_tokens: null,
          reasons: ["local_rows_not_partitioned_by_workspace"],
          mode: "preview_read_only",
          local_source: "withheld_unpartitioned_workspaces",
        },
      },
    });
    fetchOfficialAccountStatus.mockResolvedValue(payload);
    renderCard();
    const block = await screen.findByTestId("official-account-fusion-preview");
    expect(within(block).getByText(copy("official_account.fusion.status.hold"))).toBeInTheDocument();
    expect(within(block).getByText(copy("official_account.fusion.hold_hint"))).toBeInTheDocument();
    expect(within(block).getByText(copy("official_account.fusion.reason.inconsistent"))).toBeInTheDocument();
    expect(within(block).queryByText(copy("official_account.fusion.range_hint"))).not.toBeInTheDocument();
  });

  it("renders coverage, missing-day, stale, inconsistency and preview-failure block reasons", async () => {
    const payload = makePayload({
      payload: {
        fusion: {
          algorithm_version: "official-account-fusion/v2",
          status: "independent_only",
          official_included: false,
          exact_total_tokens: null,
          reasons: [
            "official_history_window_coverage_not_guaranteed",
            "official_missing_days_within_window",
            "official_snapshot_stale",
            "local_first_party_bound_exceeds_official_total",
            "fusion_preview_failed",
            "official_workspace_identity_missing",
          ],
          mode: "preview_read_only",
          local_source: "error",
        },
      },
    });
    fetchOfficialAccountStatus.mockResolvedValue(payload);
    renderCard();
    const block = await screen.findByTestId("official-account-fusion-preview");
    expect(within(block).getByText(copy("official_account.fusion.reason.coverage"))).toBeInTheDocument();
    expect(within(block).getByText(copy("official_account.fusion.reason.missing_days"))).toBeInTheDocument();
    expect(within(block).getByText(copy("official_account.fusion.reason.stale"))).toBeInTheDocument();
    expect(within(block).getByText(copy("official_account.fusion.reason.inconsistent"))).toBeInTheDocument();
    expect(within(block).getByText(copy("official_account.fusion.reason.official_data_invalid"))).toBeInTheDocument();
  });

  it("maps identity, ledger-unavailable, outside-window and invalid-period fusion reasons", async () => {
    const payload = makePayload({
      payload: {
        fusion: {
          algorithm_version: "official-account-fusion/v2",
          status: "independent_only",
          official_included: false,
          exact_total_tokens: null,
          reasons: [
            "official_identity_stability_not_verified",
            "official_identity_merge_blocked",
            "local_ledger_unavailable",
            "official_ledger_unavailable",
            "period_outside_official_window",
            "invalid_period",
          ],
          mode: "preview_read_only",
          local_source: "error",
        },
      },
    });
    fetchOfficialAccountStatus.mockResolvedValue(payload);
    renderCard();
    const block = await screen.findByTestId("official-account-fusion-preview");
    expect(within(block).getByText(copy("official_account.fusion.reason.identity_unverified"))).toBeInTheDocument();
    expect(within(block).getByText(copy("official_account.fusion.reason.local_ledger_unavailable"))).toBeInTheDocument();
    expect(within(block).getByText(copy("official_account.fusion.reason.outside_official_window"))).toBeInTheDocument();
    expect(within(block).getByText(copy("official_account.fusion.reason.invalid_period"))).toBeInTheDocument();
    expect(within(block).getByText(copy("official_account.fusion.reason.official_data_invalid"))).toBeInTheDocument();
  });

  it("shows exact fused total only when the engine reports exact status", async () => {
    const payload = makePayload({
      payload: {
        fusion: {
          algorithm_version: "official-account-fusion/v1",
          status: "exact",
          official_included: true,
          exact_total_tokens: "9876543210",
          lower_bound_tokens: "9876543210",
          upper_bound_tokens: "9876543210",
          reasons: [],
          mode: "preview_read_only",
          local_source: "queue_jsonl",
        },
      },
    });
    fetchOfficialAccountStatus.mockResolvedValue(payload);
    renderCard();
    const block = await screen.findByTestId("official-account-fusion-preview");
    expect(within(block).getByText(copy("official_account.fusion.status.exact"))).toBeInTheDocument();
    expect(within(block).queryByText(copy("official_account.fusion.range_hint"))).not.toBeInTheDocument();
  });
});