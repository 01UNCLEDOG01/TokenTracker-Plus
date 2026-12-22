import { act, render, screen , fireEvent} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { copy } from "../../../../lib/copy";
import { applyTraeEstimatedCosts, buildFleetData } from "../../../../lib/model-breakdown";
import { resetLedgerNoticesCacheForTests } from "../LedgerNotices.jsx";
import { UsageOverview } from "../UsageOverview.jsx";

const breakdownProps = [];

vi.mock("../ContextBreakdownPanel.jsx", () => ({
  ContextBreakdownPanel: (props) => {
    breakdownProps.push(props);
    return <div data-testid="context-breakdown">{`${props.source}:${props.from}:${props.to}`}</div>;
  },
}));

vi.mock("../../../../hooks/useTheme.js", () => ({
  useTheme: () => ({ resolvedTheme: "light" }),
}));

describe("UsageOverview", () => {
  it("shows stable hero and provider skeletons while a new range has no matching data", () => {
    render(
      <UsageOverview
        period="day"
        periods={[]}
        summaryLabel="Total"
        summaryValue="0"
        hasSummary={false}
        summaryLoading
        providersLoading
        fleetData={[]}
        from="2026-07-16"
        to="2026-07-16"
      />,
    );

    expect(screen.getByTestId("usage-summary-skeleton")).toBeTruthy();
    expect(screen.getByTestId("usage-provider-skeleton")).toBeTruthy();
    expect(screen.getByTestId("usage-summary-skeleton").closest('[aria-busy="true"]')).toBeTruthy();
  });

  it("announces user-initiated updates while keeping existing data visible", () => {
    render(
      <UsageOverview
        period="day"
        periods={["day", "week"]}
        summaryLabel="Total"
        summaryValue="6.7M"
        hasSummary
        loading
        announceLoading
        fleetData={[
          {
            source: "codex",
            label: "CODEX",
            totalPercent: "100.0",
            usage: 6_700_000,
            usd: 3.68,
            models: [{ id: "gpt-5.6", name: "gpt-5.6", share: 100, usage: 6_700_000, cost: 3.68 }],
          },
        ]}
      />,
    );

    expect(screen.getByRole("status")).toHaveTextContent(copy("qpd.card.updating"));
    expect(document.querySelector("[data-counter-root]")).toHaveTextContent("6.7M");
    expect(document.querySelector("[data-counter-root]").closest('[aria-busy="true"]')).toBeTruthy();
    expect(screen.getByText("CODEX")).toBeVisible();
  });

  it("keeps background updates busy without repeatedly announcing them", () => {
    render(
      <UsageOverview
        period="day"
        periods={["day", "week"]}
        summaryLabel="Total"
        summaryValue="6.7M"
        hasSummary
        loading
        fleetData={[]}
      />,
    );

    expect(screen.getByText("6.7M").closest('[aria-busy="true"]')).toBeTruthy();
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("states the official supplement under the hero total, and stays silent when there is none", () => {
    const { unmount } = render(
      <UsageOverview
        period="total"
        periods={["total"]}
        summaryLabel="Total"
        summaryValue="178.5B"
        hasSummary
        summarySupplementValue="7.2B"
        fleetData={[]}
      />,
    );

    expect(screen.getByTestId("summary-official-supplement")).toHaveTextContent(
      copy("usage.summary.includes_official_supplement", { tokens: "7.2B" }),
    );
    unmount();

    // TT-OAI-V4 × TT-PRECISION-V1: an unverified supplement is a derived
    // estimate. The caption has to say so, or a number this machine never
    // measured would read as measured.
    const estimated = render(
      <UsageOverview
        period="total"
        periods={["total"]}
        summaryLabel="Total"
        summaryValue="178.5B"
        hasSummary
        summarySupplementValue="7.2B"
        summarySupplementEstimated
        fleetData={[]}
      />,
    );

    expect(estimated.getByTestId("summary-official-supplement")).toHaveTextContent(
      copy("usage.summary.includes_official_supplement_estimated", { tokens: "7.2B" }),
    );
    expect(estimated.getByTestId("summary-official-supplement")).toHaveTextContent("~");
    estimated.unmount();

    // Fail-closed supplement (absent) adds nothing to the hero: no fake "0".
    render(
      <UsageOverview
        period="total"
        periods={["total"]}
        summaryLabel="Total"
        summaryValue="178.5B"
        hasSummary
        fleetData={[]}
      />,
    );
    expect(screen.queryByTestId("summary-official-supplement")).toBeNull();
  });

  it("keeps the hero to the bare total when hero notes are turned off", () => {
    // Owner UI order (2026-12-19): the dashboard shows the cumulative number
    // only. The supplement and precision disclosures are not replaced by
    // anything — no placeholder, no substitute label.
    const { container } = render(
      <UsageOverview
        period="total"
        periods={["total"]}
        summaryLabel="Total"
        summaryValue="30.5B"
        hasSummary
        summarySupplementValue="11.9B"
        summarySupplementEstimated
        summaryPrecision={{
          precision: "mixed",
          measured_tokens: 1_000,
          exact_tokens: 900,
          reported_tokens: 0,
          estimated_tokens: 100,
          unknown_tokens: 0,
        }}
        summaryPrecisionFetchState="ok"
        summaryPrecisionTotalTokens={1_000}
        heroNotes={false}
        fleetData={[]}
      />,
    );

    expect(screen.queryByTestId("summary-official-supplement")).toBeNull();
    expect(container.querySelector("[data-precision-details]")).toBeNull();
    expect(screen.getByText("30.5B")).toBeTruthy();
  });

  it("shows the date-unconfirmed history notice only in the all-time total", () => {
    const fleetData = [{
      source: "astudio",
      label: "ASTUDIO",
      totalPercent: "100.0",
      usage: 486,
      usd: 0,
      costPartial: true,
      models: [{
        id: "unknown",
        name: "unknown",
        share: 100,
        usage: 486,
        cost: null,
        costPartial: true,
        requestsUnknown: true,
        dateUnknown: true,
        dateUnknownTokens: 486,
      }],
    }];
    render(
      <UsageOverview
        period="total"
        periods={["day", "total"]}
        summaryLabel="Total"
        summaryValue="517"
        hasSummary
        fleetData={fleetData}
      />,
    );
    expect(screen.getByText(copy("usage.overview.undated_history"))).toBeVisible();
    expect(screen.getByText(copy("usage.overview.undated_history_note"))).toBeVisible();
  });

  it("omits the date-unconfirmed history notice from date ranges", () => {
    const fleetData = [{
      source: "astudio",
      label: "ASTUDIO",
      totalPercent: "100.0",
      usage: 486,
      usd: 0,
      costPartial: true,
      models: [{
        id: "unknown",
        name: "unknown",
        share: 100,
        usage: 486,
        cost: null,
        costPartial: true,
        requestsUnknown: true,
        dateUnknown: true,
        dateUnknownTokens: 486,
      }],
    }];
    render(
      <UsageOverview
        period="day"
        periods={["day", "total"]}
        summaryLabel="Total"
        summaryValue="31"
        hasSummary
        fleetData={fleetData}
      />,
    );
    expect(screen.queryByText(copy("usage.overview.undated_history"))).toBeNull();
  });

  it("supports roving keyboard navigation across period tabs", async () => {
    const user = userEvent.setup();
    const onPeriodChange = vi.fn();
    render(
      <UsageOverview
        period="day"
        periods={["day", "week", "month"]}
        onPeriodChange={onPeriodChange}
        summaryLabel="Total"
        summaryValue="123"
        fleetData={[]}
      />,
    );

    const dayTab = screen.getByRole("tab", { name: "Day" });
    const weekTab = screen.getByRole("tab", { name: "Week" });
    expect(dayTab).toHaveAttribute("tabindex", "0");
    expect(weekTab).toHaveAttribute("tabindex", "-1");

    dayTab.focus();
    await user.keyboard("{ArrowRight}");

    expect(weekTab).toHaveFocus();
    expect(onPeriodChange).toHaveBeenCalledWith("week");
  });

  it("defaults to an all-tools model ranking and combines matching models", async () => {
    const user = userEvent.setup();
    const fleetData = [
      {
        source: "codex",
        label: "CODEX",
        totalPercent: "60.00",
        usage: 90,
        usd: 0.9,
        models: [
          { id: "gpt-5.6", name: "GPT-5.6", share: 77.8, usage: 70, cost: 0.7 },
          { id: "gpt-5.5", name: "gpt-5.5", share: 22.2, usage: 20, cost: 0.2 },
        ],
      },
      {
        source: "cursor",
        label: "CURSOR",
        totalPercent: "40.00",
        usage: 60,
        usd: 0.6,
        models: [
          { id: "gpt-5.6", name: "gpt-5.6", share: 50, usage: 30, cost: 0.3 },
          { id: "claude", name: "claude-sonnet", share: 50, usage: 30, cost: 0.3 },
        ],
      },
    ];

    const { container, rerender } = render(
      <UsageOverview
        period="month"
        periods={["month", "total"]}
        summaryLabel="Total"
        summaryValue="150"
        fleetData={fleetData}
        from="2026-07-01"
        to="2026-07-31"
      />,
    );

    const allButton = screen.getByRole("button", { name: /All tools:/i });
    const codexButton = screen.getByRole("button", { name: /CODEX:/i });

    // Collapsed by default — drill-down is an explicit user action.
    expect(allButton).toHaveAttribute("aria-expanded", "false");
    expect(container.querySelectorAll("[data-model-rank-row]")).toHaveLength(0);

    // Click to expand the combined ranking; click again to collapse it back.
    await act(async () => {
      await user.click(allButton);
    });
    expect(allButton).toHaveAttribute("aria-expanded", "true");
    expect(container.querySelectorAll("[data-model-rank-row]")).toHaveLength(3);
    expect(screen.getByText("66.7%")).toBeVisible();

    await act(async () => {
      await user.click(allButton);
    });
    expect(allButton).toHaveAttribute("aria-expanded", "false");
    expect(container.querySelectorAll("[data-model-rank-row]")).toHaveLength(0);

    // Provider cards toggle the same way.
    await act(async () => {
      await user.click(codexButton);
    });
    expect(codexButton).toHaveAttribute("aria-expanded", "true");
    expect(container.querySelectorAll("[data-model-rank-row]")).toHaveLength(2);

    rerender(
      <UsageOverview
        period="total"
        periods={["month", "total"]}
        summaryLabel="Total"
        summaryValue="150"
        fleetData={fleetData}
        from="2025-01-01"
        to="2026-07-31"
      />,
    );
    // A scope change collapses back to the card grid.
    expect(screen.getByRole("button", { name: /All tools:/i })).toHaveAttribute("aria-expanded", "false");
    expect(container.querySelectorAll("[data-model-rank-row]")).toHaveLength(0);
  });

  it("expands a model row to reveal per-model token-type splits", async () => {
    const user = userEvent.setup();
    const { container } = render(
      <UsageOverview
        period="month"
        periods={["month"]}
        summaryLabel="Total"
        summaryValue="150"
        fleetData={[
          {
            source: "opencode",
            label: "OPENCODE",
            totalPercent: "100.00",
            usage: 150,
            usd: 1.5,
            models: [
              {
                id: "gpt-6.1-sol-fast",
                name: "gpt-6.1-sol-fast",
                share: 80,
                usage: 120,
                cost: 1.2,
                tokens: { input: 100, output: 20, cached: 0, cacheCreate: 0, reasoning: 0 },
              },
              {
                id: "plain-model",
                name: "plain-model",
                share: 20,
                usage: 30,
                cost: 0.3,
              },
            ],
          },
        ]}
        from="2026-09-01"
        to="2026-09-30"
      />,
    );

    await act(async () => {
      await user.click(screen.getByRole("button", { name: /All tools:/i }));
    });

    // Splits are hidden until the row itself is expanded.
    expect(screen.queryByText("Cached input")).toBeNull();

    const rowButton = screen.getByRole("button", { name: /gpt-6\.1-sol-fast/i });
    expect(rowButton).toHaveAttribute("aria-expanded", "false");
    // Expand/collapse is a chevron affordance; the word stays screen-reader-only.
    expect(rowButton.querySelector("svg.lucide-chevron-down")).not.toBeNull();
    expect(rowButton.querySelector("svg.lucide-chevron-down")).not.toHaveClass("rotate-180");
    expect(screen.getByText(copy("usage.overview.expand"))).toHaveClass("sr-only");
    expect(screen.queryByText(copy("usage.overview.collapse"))).toBeNull();

    // Rows without backend splits stay non-interactive.
    expect(screen.getByText("plain-model").parentElement.tagName).toBe("DIV");
    expect(
      screen.queryByRole("button", { name: /plain-model/i }),
    ).toBeNull();

    await act(async () => {
      await user.click(rowButton);
    });
    expect(rowButton).toHaveAttribute("aria-expanded", "true");
    expect(rowButton.querySelector("svg.lucide-chevron-down")).toHaveClass("rotate-180");
    expect(screen.getByText(copy("usage.overview.collapse"))).toHaveClass("sr-only");
    for (const label of ["Input", "Cached input", "Cache write", "Output", "Reasoning"]) {
      expect(screen.getByText(label)).toBeVisible();
    }

    await act(async () => {
      await user.click(rowButton);
    });
    expect(rowButton).toHaveAttribute("aria-expanded", "false");
    expect(rowButton.querySelector("svg.lucide-chevron-down")).not.toHaveClass("rotate-180");
    expect(container.querySelectorAll("[data-model-rank-row]")).toHaveLength(2);
    expect(screen.queryByText("Cached input")).toBeNull();
  });

  it("renders AnythingLLM with its official name, icon, and stable accent", () => {
    const { container } = render(
      <UsageOverview
        period="month"
        periods={[]}
        summaryLabel="Total"
        summaryValue="123"
        fleetData={[
          {
            source: "anythingllm",
            label: "anythingllm",
            totalPercent: "100.0",
            usage: 123,
            usd: 0,
            models: [{ id: "deepseek-v4", name: "deepseek-v4", share: 100, usage: 123, cost: 0 }],
          },
        ]}
        from="2026-07-01"
        to="2026-07-31"
      />,
    );

    expect(screen.getByText("AnythingLLM")).toBeTruthy();
    expect(container.querySelector('img[src="/brand-logos/anythingllm.svg"]')).toHaveClass(
      "brightness-0",
      "dark:brightness-100",
    );
    expect(container.querySelector('[title^="AnythingLLM:"]')).toHaveStyle({
      backgroundColor: "var(--provider-anythingllm)",
    });
  });

  it("shows a less-than label instead of zero for a tiny positive provider share", () => {
    render(
      <UsageOverview
        period="all"
        periods={[]}
        summaryLabel="Total"
        summaryValue="27.8B"
        fleetData={[
          {
            source: "grok",
            label: "GROK",
            totalPercent: "0.00",
            totalPercentValue: 0.0004,
            usage: 111_200,
            usd: 0,
            models: [{ id: "grok-code", name: "grok-code", share: 100, usage: 111_200, cost: 0 }],
          },
        ]}
        from="2025-01-01"
        to="2026-07-16"
      />,
    );

    expect(screen.getByText(`${copy("usage.overview.percent_below_threshold")}%`)).toBeTruthy();
    expect(screen.queryByText("0.00%")).toBeNull();
  });

  it("passes the overview usage range to Codex context breakdown", async () => {
    breakdownProps.length = 0;
    const user = userEvent.setup();

    render(
      <UsageOverview
        period="month"
        periods={[]}
        summaryLabel="Total"
        summaryValue="123"
        fleetData={[
          {
            source: "codex",
            label: "CODEX",
            totalPercent: "100.0",
            usage: 123,
            usd: 0,
            models: [{ id: "gpt-5.5", name: "gpt-5.5", share: 100, usage: 123, cost: 0 }],
          },
        ]}
        from="2026-05-01"
        to="2026-05-31"
      />,
    );

    await act(async () => {
      await user.click(screen.getByRole("button", { name: /CODEX/i }));
    });

    expect(screen.getByTestId("context-breakdown")).toHaveTextContent(
      "codex:2026-05-01:2026-05-31",
    );
    expect(breakdownProps[0]).toMatchObject({
      source: "codex",
      from: "2026-05-01",
      to: "2026-05-31",
      referenceTotalTokens: 123,
    });
  });

  it("keeps large model tokens, cost, and share in independent responsive columns", async () => {
    const user = userEvent.setup();

    render(
      <UsageOverview
        period="month"
        periods={[]}
        summaryLabel="Total"
        summaryValue="4.5B"
        fleetData={[
          {
            source: "claude",
            label: "CLAUDE",
            totalPercent: "100.0",
            usage: 4_495_005_277,
            usd: 8_207.43,
            models: [
              {
                id: "claude-fable-5",
                name: "claude-fable-5",
                share: 34.1,
                usage: 1_544_980_998,
                cost: 8_207.43,
              },
            ],
          },
        ]}
        from="2026-07-01"
        to="2026-07-31"
      />,
    );

    await act(async () => {
      await user.click(screen.getByRole("button", { name: /CLAUDE/i }));
    });

    const row = screen.getByText("claude-fable-5").parentElement;
    expect(row).toHaveClass(
      "grid",
      "grid-cols-[minmax(0,1fr)_auto_auto_auto]",
      "sm:grid-cols-[minmax(0,1fr)_minmax(8rem,max-content)_minmax(5.5rem,max-content)_minmax(4.5rem,max-content)]",
    );
    expect(row.children[1]).toHaveClass("whitespace-nowrap");
    expect(row.children[2]).toHaveClass("whitespace-nowrap");
  });

  it("toggles the summary number format when the hero total is clicked", async () => {
    const user = userEvent.setup();
    const onToggle = vi.fn();

    render(
      <UsageOverview
        period="month"
        periods={[]}
        summaryLabel="Total"
        summaryValue="1.23B"
        summaryFullValue="1,234,567,890"
        onToggleSummaryFormat={onToggle}
        fleetData={[]}
        from="2026-05-01"
        to="2026-05-31"
      />,
    );

    const toggle = screen.getByRole("button", { name: /toggle compact number format/i });
    expect(toggle).toHaveAttribute("title", "1,234,567,890");
    // The compact value renders intact (incl. its unit-letter suffix), not
    // truncated.
    expect(toggle).toHaveTextContent("1.23B");

    await act(async () => {
      await user.click(toggle);
    });

    expect(onToggle).toHaveBeenCalledTimes(1);
  });

  it("labels a hero total that contains estimated usage (TT-PRECISION-V1)", () => {
    render(
      <UsageOverview
        period="month"
        periods={[]}
        summaryLabel="Total"
        summaryValue="1.23B"
        summaryPrecision={{ precision: "estimated", estimated_tokens: 1200 }}
        fleetData={[]}
        from="2026-05-01"
        to="2026-05-31"
      />,
    );
    expect(screen.getByText(copy("usage.precision.notice.estimated"))).toBeTruthy();
  });

  it("stays silent when the hero total is fully measured", () => {
    render(
      <UsageOverview
        period="month"
        periods={[]}
        summaryLabel="Total"
        summaryValue="1.23B"
        summaryPrecision={{ precision: "exact", exact_tokens: 1200 }}
        fleetData={[]}
        from="2026-05-01"
        to="2026-05-31"
      />,
    );
    expect(screen.queryByText(copy("usage.precision.notice.estimated"))).toBeNull();
    expect(screen.queryByText(copy("usage.precision.notice.partial_data"))).toBeNull();
  });

  it("P06-E: an unavailable split is disclosed, not hidden", () => {
    render(
      <UsageOverview
        period="month"
        periods={[]}
        summaryLabel="Total"
        summaryValue="1.23B"
        summaryPrecision={null}
        summaryPrecisionFetchState="endpoint_error"
        summaryTokenTotal={1230000}
        fleetData={[]}
        from="2026-05-01"
        to="2026-05-31"
      />,
    );
    expect(screen.getByText(copy("usage.precision.notice.unverified"))).toBeTruthy();
    // The hero number is untouched by the precision state.
    expect(screen.getByText("1.23B")).toBeTruthy();
  });

  it("P06-E: a split that no longer matches the total degrades to unverified", () => {
    render(
      <UsageOverview
        period="month"
        periods={[]}
        summaryLabel="Total"
        summaryValue="1.23B"
        summaryPrecision={{ precision: "estimated", estimated_tokens: 900, measured_tokens: 900 }}
        summaryPrecisionFetchState="ok"
        summaryTokenTotal={1230000}
        fleetData={[]}
        from="2026-05-01"
        to="2026-05-31"
      />,
    );
    expect(screen.getByText(copy("usage.precision.notice.unverified"))).toBeTruthy();
    expect(screen.queryByText(copy("usage.precision.notice.estimated"))).toBeNull();
  });

  it("P06-E: the breakdown sits behind a tappable disclosure", () => {
    render(
      <UsageOverview
        period="month"
        periods={[]}
        summaryLabel="Total"
        summaryValue="1.23B"
        summaryPrecision={{ precision: "estimated", estimated_tokens: 1200, measured_tokens: 1200 }}
        summaryPrecisionFetchState="ok"
        summaryTokenTotal={1200}
        fleetData={[]}
        from="2026-05-01"
        to="2026-05-31"
      />,
    );
    const details = document.querySelector("details[data-precision-details]");
    expect(details).toBeTruthy();
    // Native details/summary element — a tap opens it, no hover required.
    expect(details.querySelector("summary")).toBeTruthy();
    expect(details.querySelector("[data-precision-breakdown]")).toBeTruthy();
  });

  it("renders the hero total as plain text when no toggle handler is provided", () => {
    render(
      <UsageOverview
        period="month"
        periods={[]}
        summaryLabel="Total"
        summaryValue="1.23B"
        summaryFullValue="1,234,567,890"
        fleetData={[]}
        from="2026-05-01"
        to="2026-05-31"
      />,
    );

    expect(
      screen.queryByRole("button", { name: /toggle compact number format/i }),
    ).toBeNull();
    expect(screen.getByTitle("1,234,567,890")).toHaveTextContent("1.23B");
  });

  it("shows the covered date range and flags a week that spans two calendar months", () => {
    render(
      <UsageOverview
        period="week"
        periods={[]}
        summaryLabel="Total"
        summaryValue="123"
        fleetData={[]}
        from="2026-08-31"
        to="2026-09-06"
      />,
    );

    expect(screen.getByText("Aug 31 — Sep 6")).toBeTruthy();
    expect(screen.getByText(copy("usage.overview.week_cross_month_hint"))).toBeTruthy();
  });

  it("renders Devin with its icon and shows the unpriced-models notice in provider and All views", async () => {
    const user = userEvent.setup();
    const fleetData = [
      {
        source: "devin",
        label: "DEVIN",
        totalPercent: "70.00",
        usage: 72_958,
        usd: 0,
        models: [
          { id: "swe-2-high", name: "swe-2-high", share: 80, usage: 58_366, cost: null },
          { id: "compactor", name: "compactor", share: 20, usage: 14_592, cost: null },
        ],
      },
      {
        source: "codex",
        label: "CODEX",
        totalPercent: "30.00",
        usage: 30_000,
        usd: 0.1,
        models: [{ id: "gpt-5.6", name: "gpt-5.6", share: 100, usage: 30_000, cost: 0.1 }],
      },
    ];
    const { container } = render(
      <UsageOverview
        period="month"
        periods={[]}
        summaryLabel="Total"
        summaryValue="102,958"
        fleetData={fleetData}
        from="2026-07-01"
        to="2026-07-31"
      />,
    );

    expect(screen.getByText("DEVIN")).toBeTruthy();
    const icon = container.querySelector('img[src="/brand-logos/devin.svg"]');
    expect(icon).toBeTruthy();
    expect(icon).toHaveClass("dark:invert");
    // Collapsed view: no notice yet.
    expect(screen.queryByText(copy("usage.overview.devin_notice_body"))).toBeNull();

    // Provider drill-down shows the notice.
    await act(async () => {
      await user.click(screen.getByRole("button", { name: /DEVIN:/i }));
    });
    expect(screen.getByText(copy("usage.overview.devin_notice_body"))).toBeTruthy();
    expect(screen.getByText("swe-2-high")).toBeTruthy();
    expect(screen.getByText("compactor")).toBeTruthy();

    // Codex view does not show Devin's notice.
    await act(async () => {
      await user.click(screen.getByRole("button", { name: /CODEX:/i }));
    });
    expect(screen.queryByText(copy("usage.overview.devin_notice_body"))).toBeNull();

    // The combined All view still warns because Devin contributes to it.
    await act(async () => {
      await user.click(screen.getByRole("button", { name: /All tools:/i }));
    });
    expect(screen.getByText(copy("usage.overview.devin_notice_body"))).toBeTruthy();
  });

  it("omits the cross-month hint when the selected week stays inside one month", () => {
    render(
      <UsageOverview
        period="week"
        periods={[]}
        summaryLabel="Total"
        summaryValue="123"
        fleetData={[]}
        from="2026-09-07"
        to="2026-09-13"
      />,
    );

    expect(screen.getByText("Sep 7 — Sep 13")).toBeTruthy();
    expect(screen.queryByText(copy("usage.overview.week_cross_month_hint"))).toBeNull();
  });

  it("omits the covered date range when the selected period is a single day", () => {
    render(
      <UsageOverview
        period="day"
        periods={[]}
        summaryLabel="Total"
        summaryValue="123"
        fleetData={[]}
        from="2026-10-13"
        to="2026-10-13"
      />,
    );

    expect(screen.queryByText("Oct 13 — Oct 13")).toBeNull();
  });

  it("still shows the covered date range for month", () => {
    render(
      <UsageOverview
        period="month"
        periods={[]}
        summaryLabel="Total"
        summaryValue="123"
        fleetData={[]}
        from="2026-10-01"
        to="2026-10-31"
      />,
    );

    expect(screen.getByText("Oct 1 — Oct 31")).toBeTruthy();
  });

  it("labels the total range from the first recorded day, not the query window", () => {
    render(
      <UsageOverview
        period="total"
        periods={[]}
        summaryLabel="Total"
        summaryValue="500.1B"
        fleetData={[]}
        from="2025-11-01"
        to="2026-10-29"
        totalFrom="2026-06-17"
      />,
    );

    expect(screen.getByText("Jun 17 — Oct 29")).toBeTruthy();
    expect(screen.queryByText("Nov 1 — Oct 29")).toBeNull();
  });

  it("falls back to the query window when no earlier day is known", () => {
    render(
      <UsageOverview
        period="total"
        periods={[]}
        summaryLabel="Total"
        summaryValue="500.1B"
        fleetData={[]}
        from="2025-11-01"
        to="2026-10-29"
      />,
    );

    expect(screen.getByText("Nov 1 — Oct 29")).toBeTruthy();
  });


  it("keeps the TRAE pricing notice out of the combined totals and scoped to the TRAE card", async () => {
    const user = userEvent.setup();
    render(
      <UsageOverview
        period="month"
        periods={[]}
        summaryLabel="Total"
        summaryValue="1,300"
        summaryCostValue="$0.03"
        fleetData={[
          {
            source: "trae",
            label: "TRAE",
            totalPercent: "80.00",
            usage: 1_000,
            usd: 0.02,
            models: [{ id: "gpt-5", name: "gpt-5", share: 100, usage: 1_000, cost: 0.02 }],
          },
          {
            source: "codex",
            label: "CODEX",
            totalPercent: "20.00",
            usage: 300,
            usd: 0.01,
            models: [{ id: "gpt-5.2", name: "gpt-5.2", share: 100, usage: 300, cost: 0.01 }],
          },
        ]}
      />,
    );
    // No traeEstimate on the fixture: the unestimated variant of the notice
    // renders (owner ruling — "cache is estimated" would contradict a card
    // that shows its measured 0%).
    const notice = copy("usage.overview.trae_notice_body_unestimated");
    const hint = copy("usage.overview.trae_card_hint");
    const count = copy("usage.overview.model_count", { count: 1 });
    // The combined-totals panel stays clean.
    expect(screen.queryByText(notice)).toBeNull();
    // The TRAE card carries the hint appended to its model count; exactly one
    // card (CODEX) still shows the bare count.
    expect(screen.getByText(`${count} · ${hint}`)).toBeVisible();
    expect(screen.getAllByText(count)).toHaveLength(1);
    // Expanding the TRAE card shows the full notice; expanding anything else
    // (or collapsing back) does not.
    await act(async () => {
      await user.click(screen.getByRole("button", { name: /TRAE:/i }));
    });
    expect(screen.getByText(notice)).toBeVisible();
    await act(async () => {
      await user.click(screen.getByRole("button", { name: /CODEX:/i }));
    });
    expect(screen.queryByText(notice)).toBeNull();
    await act(async () => {
      await user.click(screen.getByRole("button", { name: /All tools:/i }));
    });
    expect(screen.queryByText(notice)).toBeNull();
  });

  it("does not apply the international TRAE card hint to TRAE-CN or unrelated sources", () => {
    const props = {
      period: "month",
      periods: [],
      summaryLabel: "Total",
      summaryValue: "100",
    };
    const fleet = (source) => [{
      source,
      label: source.toUpperCase(),
      totalPercent: "100.00",
      usage: 100,
      models: [{ id: "gpt-5", name: "gpt-5", share: 100, usage: 100, cost: 0.01 }],
    }];
    const { rerender } = render(<UsageOverview {...props} fleetData={fleet("trae-cn")} />);
    const showSource = (source) => {
      rerender(<UsageOverview {...props} fleetData={fleet(source)} />);
    };
    const hint = copy("usage.overview.trae_card_hint");
    const count = copy("usage.overview.model_count", { count: 1 });
    expect(screen.queryByText(`${count} · ${hint}`)).toBeNull();
    showSource("trae");
    expect(screen.getByText(`${count} · ${hint}`)).toBeVisible();
    showSource("codex");
    expect(screen.queryByText(`${count} · ${hint}`)).toBeNull();
  });

  it("keeps the peer median cache hit rate out of the collapsed TRAE card and shows the folded estimate in the expanded notice", async () => {
    const props = { period: "month", periods: [], summaryLabel: "Total", summaryValue: "100" };
    // TRAE reports no cache fields for DeepSeek; a peer (DSH) observed the same
    // model at 95%. The fixture goes through the REAL production pipeline
    // (buildFleetData -> applyTraeEstimatedCosts) so the provider carries the
    // folded traeEstimate exactly like the dashboard does (owner ruling
    // 2026-11-03: price the model at the owner's own observed hit rate).
    const rawResponse = {
      pricing: { pricing_mode: "usd" },
      sources: [
        {
          source: "trae",
          totals: { total_cost_usd: 10, input_tokens: 1_000, cached_input_tokens: 0, cache_creation_input_tokens: 0, conversation_count: 2 },
          models: [
            { model_id: "deepseek-v4.1-flash", name: "deepseek-v4.1-flash", totals: { total_cost_usd: 10, input_tokens: 1_000, cached_input_tokens: 0, cache_creation_input_tokens: 0, conversation_count: 2 } },
          ],
        },
        {
          source: "deepseek",
          totals: { total_cost_usd: 1, input_tokens: 100_000, cached_input_tokens: 1_900_000, cache_creation_input_tokens: 0, conversation_count: 2 },
          models: [
            { model_id: "deepseek-v4.1-flash", name: "deepseek-v4.1-flash", totals: { total_cost_usd: 1, input_tokens: 100_000, cached_input_tokens: 1_900_000, cache_creation_input_tokens: 0, conversation_count: 2 } },
          ],
        },
      ],
    };
    const fleetData = applyTraeEstimatedCosts(buildFleetData(rawResponse));
    render(<UsageOverview {...props} fleetData={fleetData} />);
    const user = userEvent.setup();
    // Collapsed: the card hint must NOT carry the median.
    expect(
      screen.queryByText((_, el) => /(命中率)[\s%]*95|95[%]\s*(measured cache hit rate|命中率)/.test(el.textContent || "")),
    ).toBeNull();
    await act(async () => {
      await user.click(screen.getByRole("button", { name: /TRAE:/i }));
    });
    // Expanded: the notice must name the median hit rate (95%) — en phrases it
    // "a 95% cache hit rate", zh "缓存命中率 95%", so allow "%" and whitespace.
    expect(
      screen.getAllByText((_, el) => /(命中率)[\s%]*95|95[%]\s*(?:measured\s+)?cache hit rate/.test(el.textContent || "")).length,
    ).toBeGreaterThan(0);
    // The folded model row is explicitly marked as an estimate.
    expect(screen.getAllByText(/（估算）|\(est\.\)/).length).toBeGreaterThan(0);
  });

  it("shows the estimated notice and est hit-rate label on server-folded trae-cn payloads without fabricating a ceiling line", async () => {
    const props = { period: "month", periods: [], summaryLabel: "Total", summaryValue: "100" };
    const rawResponse = {
      trae_estimate_applied: true,
      pricing: { pricing_mode: "usd" },
      sources: [
        {
          source: "trae-cn",
          totals: { total_cost_usd: 50, input_tokens: 100_000_000, cached_input_tokens: 0, cache_creation_input_tokens: 0, conversation_count: 100, cache_observed_input_tokens: 0 },
          models: [
            {
              model_id: "kimi-k3.1-pro",
              name: "kimi-k3.1-pro",
              pricing: { input: 2, output: 10, cache_read: 0.2, cache_write: 2 },
              totals: { total_cost_usd: 50, input_tokens: 100_000_000, cached_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0, conversation_count: 100, cache_observed_input_tokens: 0 },
            },
          ],
        },
      ],
    };
    const fleetData = applyTraeEstimatedCosts(buildFleetData(rawResponse));
    render(<UsageOverview {...props} fleetData={fleetData} />);
    const user = userEvent.setup();
    await act(async () => {
      await user.click(screen.getByRole("button", { name: /TRAE CN:/i }));
    });
    expect(screen.getByText(copy("usage.overview.trae_cn_notice_title"))).toBeVisible();
    expect(screen.getByText(copy("usage.overview.trae_cn_notice_body"))).toBeVisible();
    expect(screen.queryByText(copy("usage.overview.trae_cn_notice_body_unestimated"))).toBeNull();
    expect(screen.getByText(copy("usage.overview.cache_hit_rate_label_est"))).toBeVisible();
    expect(screen.queryByText(/\$0\.00/)).toBeNull();
  });

  it("renders the Codex speed-tier block when the model carries observed subsets", async () => {
    const props = { period: "month", periods: [], summaryLabel: "Total", summaryValue: "100" };
    const fleetData = [
      {
        source: "codex",
        label: "CODEX",
        totalPercent: "100.00",
        usage: 2_400_000,
        usd: 10,
        models: [{
          id: "gpt-6.1-sol",
          name: "gpt-6.1-sol",
          share: 100,
          usage: 2_400_000,
          cost: 10,
          tokens: { input: 2_000_000, output: 400_000, cached: 0, cacheCreate: 0, reasoning: 0 },
          pricing: { priority_multiplier: 2, ultrafast_multiplier: 6 },
          speedTiers: {
            priority: { input_tokens: 1_000_000, output_tokens: 100_000, cost_usd: 4 },
            ultrafast: { input_tokens: 500_000, output_tokens: 50_000, cost_usd: 3 },
          },
        }],
      },
    ];
    render(<UsageOverview {...props} fleetData={fleetData} />);
    const user = userEvent.setup();
    await act(async () => {
      await user.click(screen.getByRole("button", { name: /CODEX:/i }));
    });
    await act(async () => {
      await user.click(screen.getByText("gpt-6.1-sol"));
    });
    // Upstream PR 975: Fast/Ultrafast lines carry the multiplier from pricing.
    expect(screen.getByText(/Fast \(2×\)/)).toBeVisible();
    expect(screen.getByText(/Ultrafast \(6×\)/)).toBeVisible();
  });

  it("renders a Fast tier whose usage consists only of cached input", async () => {
    render(<UsageOverview period="month" periods={[]} summaryLabel="Total" summaryValue="1K" fleetData={[{
      source: "codex", label: "CODEX", totalPercent: "100.00", usage: 1000, usd: 0.0002,
      models: [{ id: "cached-fast", name: "cached-fast", share: 100, usage: 1000, cost: 0.0002,
        tokens: { input: 0, output: 0, cached: 1000, cacheCreate: 0, reasoning: 0 },
        pricing: { priority_multiplier: 2 },
        speedTiers: { priority: { cached_input_tokens: 1000, cost_usd: 0.0002 } },
      }],
    }]} />);
    const user = userEvent.setup();
    await act(async () => { await user.click(screen.getByRole("button", { name: /CODEX:/i })); });
    await act(async () => { await user.click(screen.getByRole("button", { name: /cached-fast/i })); });
    expect(screen.getByText(/Fast \(2×\)/)).toBeVisible();
  });

  it("labels the data scope on the usage header", () => {
    const props = { period: "month", periods: [], summaryLabel: "Total", summaryValue: "100" };
    render(<UsageOverview {...props} fleetData={[{
      source: "codex", label: "CODEX", totalPercent: "100.00", usage: 100, usd: 1,
      models: [{ id: "m", name: "m", share: 100, usage: 100, cost: 1 }],
    }]} />);
    // Without a signed-in localhost provider the switcher degrades to the
    // upstream PR 983 scope badge.
    expect(screen.getByText("This device")).toBeVisible();
  });

  it("shows the cost on a card that has spend but no tokens", async () => {
    const user = userEvent.setup();
    const fleet = [
      {
        source: "qoder",
        label: "QODER",
        totalPercent: "0.00",
        usage: 0,
        // Qoder international bills credits and records conversation_count
        // without tokens. It is NOT request-only: the spend must keep its card
        // instead of being demoted to the request-only notice row.
        requests: 12,
        usd: 3.566868,
        models: [{ id: "cloud", name: "cloud", share: 100, usage: 0, requests: 12, cost: 3.566868 }],
      },
      {
        source: "codex",
        label: "CODEX",
        totalPercent: "100.00",
        usage: 5_000_000,
        usd: 12.5,
        models: [{ id: "gpt-5", name: "gpt-5", share: 100, usage: 5_000_000, cost: 12.5 }],
      },
    ];
    render(
      <UsageOverview
        period="month"
        periods={["month"]}
        summaryLabel="Total"
        summaryValue="5.0M"
        fleetData={fleet}
        from="2026-10-01"
        to="2026-10-31"
      />,
    );
    // jsdom has no innerText, so this reads textContent off the card button.
    const cardText = (label) => {
      const selector = "[aria-controls=\"provider-details-" + label + "\"]";
      const button = document.querySelector(selector);
      return (button ? button.textContent : "").replace(/\s+/g, " ").trim();
    };
    const oneModel = copy("usage.overview.model_count", { count: 1 });
    // Owner ruling 2026-12-13, second pass: the cost variant is BACK on the
    // card — stripping every sub-line variant across the board was
    // over-reach. Only the TRAE CN bill-credits card reads "N models" alone.
    expect(cardText("QODER")).toContain(oneModel);
    expect(cardText("QODER")).toMatch(/\$3\.56/);
    expect(cardText("CODEX")).toContain(oneModel);
    expect(cardText("CODEX")).not.toMatch(/\$/);
    // The money now shows in BOTH places (owner ruling, second pass): the
    // card sub-line variant and the model row's cost column behind the
    // collapsed card (formatCost truncates to cents).
    await act(async () => { await user.click(screen.getByRole("button", { name: /QODER:/i })); });
    expect(screen.getAllByText(/\$3\.56/).length).toBeGreaterThanOrEqual(2);
    // Spend wins over the request-only presentation: no notice row may
    // shadow the QODER card that carries the credit bill.
    expect(screen.queryByText(/Active without token data:/)).toBeNull();
  });

  it("shows the conversation count on a card with neither tokens nor spend", async () => {
    const user = userEvent.setup();
    // Expanding the CN card mounts QoderCnOfficialSpend, which reads the
    // local limits endpoint; stub it so the drill-down renders deterministically.
    // The component memoises that response in a module-level cache — reset it
    // before and after so this fixture's qoderCn=null cannot poison later tests.
    resetLedgerNoticesCacheForTests();
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(() =>
      Promise.resolve({ ok: true, json: () => Promise.resolve({ data: { qoderCn: null } }) }),
    );
    const fleet = [
      {
        source: "qoder-cn",
        label: "QODER-CN",
        totalPercent: "0.00",
        // Qoder CN bills credits: no tokens and, unlike the international
        // edition, no dollar figure either — its only local activity is the
        // conversation count, so the card must carry that instead of a bare
        // "0.00%". Restored 2026-12-13 (second pass) after the uniform
        // "N models" rework stripped it across the board.
        usage: 0,
        requests: 577,
        usd: 0,
        models: [
          { id: "DeepSeek-Flash", name: "DeepSeek-Flash", share: 0, usage: 0, requests: 87, cost: null },
          { id: "Qwen3.8-Flash", name: "Qwen3.8-Flash", share: 0, usage: 0, requests: 490, cost: null },
        ],
      },
    ];
    render(
      <UsageOverview
        period="month"
        periods={["month"]}
        summaryLabel="Total"
        summaryValue="0"
        fleetData={fleet}
        from="2026-11-01"
        to="2026-11-02"
      />,
    );
    const selector = "[aria-controls=\"provider-details-QODER-CN\"]";
    const button = document.querySelector(selector);
    const cardText = (button ? button.textContent : "").replace(/\s+/g, " ").trim();
    expect(cardText).toContain(copy("usage.overview.model_count", { count: 2 }));
    expect(cardText).toContain(copy("usage.overview.request_count", { count: 577 }));
    expect(cardText).not.toMatch(/\$/);
    // The per-model rows keep their own counts too.
    await act(async () => { await user.click(screen.getByRole("button", { name: /QODER-CN:/i })); });
    expect(screen.getByText(copy("usage.overview.request_count", { count: 490 }))).toBeVisible();
    fetchSpy.mockRestore();
    resetLedgerNoticesCacheForTests();
  });

  it("keeps the Qoder CN official-spend banner off the international card", async () => {
    const user = userEvent.setup();
    // The component memoises the limits response in a module-level cache with
    // a 60s TTL — start from a clean cache so this fixture's ledger is the
    // one the banners render (LedgerNotices test convention).
    resetLedgerNoticesCacheForTests();
    const spend = {
      daily: [{ date: "2026-10-09", credits: 120, cost: 1.2, messages: 40 }],
      est_anchor: { messages: 10, tokens: 4000 },
      credits_total: 120,
      cost_total: 1.2,
      messages_total: 40,
      since: "2026-09-01",
    };
    // The banners read the local limits endpoint; without data they render
    // nothing, so a passing "absent" assertion would prove nothing. Stub it with
    // a ledger that exists, then require the banner on the CN card first.
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(() =>
      Promise.resolve({ ok: true, json: () => Promise.resolve({ data: { qoderCn: { spend } } }) }),
    );
    const card = (source, usd) => ({
      source,
      label: source.toUpperCase(),
      totalPercent: "50.00",
      usage: source === "qoder" ? 0 : 4000,
      usd,
      models: [{ id: "m", name: "m", share: 100, usage: source === "qoder" ? 0 : 4000, cost: usd }],
    });
    const props = {
      period: "month",
      periods: ["month"],
      summaryLabel: "Total",
      summaryValue: "4.0K",
      fleetData: [card("qoder-cn", 1.2), card("qoder", 3.57)],
      from: "2026-10-01",
      to: "2026-10-31",
    };
    const { container } = render(<UsageOverview {...props} />);
    // The methodology details collapse behind the 口径说明 toggle since the
    // anchor localization round, and the "locally measured" line only appears
    // for a machine-local anchor — this fixture has none, so the generic
    // model-rows wording is what the CN card shows.
    const staleNote = copy("usage.overview.qoder_cn_model_rows_generic");
    const open = async (source) => {
      const button = container.querySelector(`[aria-controls="provider-details-${source.toUpperCase()}"]`);
      await act(async () => {
        await user.click(button);
      });
    };

    await open("qoder-cn");
    // Methodology details are collapsed by default; open the toggle first.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Methodology details/i }));
    });
    expect((await screen.findAllByText((_, el) => el?.textContent === staleNote)).length).toBe(1);

    await open("qoder");
    // Flush the cached limits promise so a wrongly gated banner has time to
    // render before we call it absent.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(screen.queryByText(staleNote)).toBeNull();
    fetchSpy.mockRestore();
  });

  it("renders request-only providers as cards now that the notice row is retired", () => {
    render(
      <UsageOverview
        period="day"
        periods={[]}
        summaryLabel="Total"
        summaryValue="0"
        hasSummary
        fleetData={[{
          source: "codex",
          label: "CODEX",
          totalPercent: "100.00",
          totalPercentValue: 100,
          usage: 100,
          requests: 0,
          usd: 0,
          models: [{ id: "gpt-5", name: "gpt-5", share: 100, usage: 100, requests: 0, cost: 0 }],
        }, {
          source: "custom_agent",
          label: "CUSTOM_AGENT",
          totalPercent: "0.00",
          totalPercentValue: 0,
          usage: 0,
          requests: 19,
          usd: 0,
          models: [{ id: "qfmodel", name: "qfmodel", share: 0, usage: 0, requests: 19, cost: null }],
        }]}
        from="2026-11-01"
        to="2026-11-01"
      />,
    );

    // The 2026-12-13 batch retired the request-only footnote row: a
    // request-only source renders its own card like every other source, and
    // its request count lives in the model rows behind the collapsed card.
    expect(screen.getByRole("button", { name: /CUSTOM_AGENT/ })).toBeTruthy();
    expect(screen.queryByText(/Active without token data:/)).toBeNull();
  });

  it("keeps the All card reachable when only request-only providers exist", () => {
    render(
      <UsageOverview
        period="day"
        periods={[]}
        summaryLabel="Total"
        summaryValue="0"
        hasSummary
        fleetData={[{
          source: "custom_agent",
          label: "CUSTOM_AGENT",
          totalPercent: "0.00",
          totalPercentValue: 0,
          usage: 0,
          requests: 19,
          usd: 0,
          models: [{ id: "qfmodel", name: "qfmodel", share: 0, usage: 0, requests: 19, cost: null }],
        }]}
        from="2026-11-01"
        to="2026-11-01"
      />,
    );

    expect(screen.getByRole("button", { name: /All tools/ })).toBeTruthy();
    expect(screen.queryByText(/Active without token data:/)).toBeNull();
    // The request-only model row lives in the All-models detail, where its
    // request count stands in for a token total.
    fireEvent.click(screen.getByRole("button", { name: /All tools/ }));
    expect(screen.getByText("qfmodel")).toBeVisible();
    expect(screen.getByText("19 requests")).toBeVisible();
  });

  it("shows both the token total and the request count on a merged model row", () => {
    render(
      <UsageOverview
        period="month"
        periods={["month"]}
        summaryLabel="Total"
        summaryValue="1.2K"
        hasSummary
        fleetData={[{
          source: "codex",
          label: "CODEX",
          totalPercent: "100.00",
          totalPercentValue: 100,
          usage: 1200,
          requests: 5,
          usd: 0,
          models: [{ id: "gpt-5", name: "gpt-5", share: 100, usage: 1200, requests: 5, cost: 0 }],
        }]}
        from="2026-11-01"
        to="2026-11-30"
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /All tools/ }));
    // The positive token total keeps its cell; the request count rides beside it
    // instead of being hidden behind it (issue 948).
    expect(screen.getByText(/· 5 requests/)).toBeVisible();
  });
  it("keeps Qoder CN and Qoder on the card grid even with zero tokens and zero usd", () => {
    render(
      <UsageOverview
        period="day"
        periods={[]}
        summaryLabel="Total"
        summaryValue="0"
        hasSummary
        fleetData={[{
          source: "qoder-cn",
          label: "QODER-CN",
          totalPercent: "0.00",
          totalPercentValue: 0,
          usage: 0,
          requests: 46,
          usd: 0,
          models: [{ id: "qfmodel", name: "qfmodel", share: 0, usage: 0, requests: 46, cost: null }],
        }]}
        from="2026-11-02"
        to="2026-11-02"
      />,
    );

    expect(screen.getByRole("button", { name: /QODER-CN/ })).toBeVisible();
    expect(screen.queryByText(/Active without token data:/)).toBeNull();
  });
});
