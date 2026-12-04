import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { vi } from "vitest";
import { copy } from "../../../../lib/copy";
import { getAgent2ApiSpeed } from "../../../../lib/api";
import { useAgent2ApiSpeed } from "../../../../hooks/use-agent2api-speed";
import { DataDetails } from "../DataDetails.jsx";

// Same stub as DataDetailsProjects.test.jsx: never rendered here, but the
// import graph can't resolve its .js specifier.
vi.mock("../TrendMonitorZoomModal", () => ({ TrendMonitorZoomModal: () => null }));
vi.mock("../../../../lib/api", async (importOriginal) => ({
  ...(await importOriginal()),
  getAgent2ApiSpeed: vi.fn(),
}));

const baseProps = {
  copy,
  dailyBreakdownRows: [],
  dailyBreakdownColumns: [],
  toggleSort: () => {},
  renderDetailDate: () => null,
  renderDetailCell: () => null,
  DETAILS_PAGED_PERIODS: new Set(),
  period: "month",
  detailsPageCount: 0,
  detailsPage: 0,
  setDetailsPage: () => {},
};

function openSpeedTab(props = {}) {
  render(<DataDetails {...baseProps} {...props} />);
  fireEvent.click(screen.getByRole("tab", { name: copy("dashboard.speed.title") }));
}

function InteractiveSpeed({ available = true, from = "2026-12-04" }) {
  const [tab, setTab] = useState("daily");
  const speed = useAgent2ApiSpeed({
    enabled: available && tab === "speed",
    from,
    to: "2026-12-04",
    timeZone: "Asia/Shanghai",
  });
  return (
    <DataDetails
      {...baseProps}
      selectedTab={tab}
      onTabChange={setTab}
      speedTabAvailable={available}
      agent2ApiSpeedLoading={speed.loading}
      agent2ApiSpeedModels={speed.models}
      agent2ApiSpeedError={speed.error}
      onAgent2ApiSpeedRetry={speed.refresh}
    />
  );
}

it("waits for the speed tab, retries a failed load, and follows the visible range", async () => {
  getAgent2ApiSpeed.mockReset()
    .mockRejectedValueOnce(new Error("temporary failure"))
    .mockResolvedValue({ models: [] });
  const { rerender } = render(<InteractiveSpeed />);

  expect(screen.getByRole("tab", { name: copy("dashboard.daily.title") })).toHaveAttribute("aria-selected", "true");
  expect(getAgent2ApiSpeed).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("tab", { name: copy("dashboard.speed.title") }));
  expect(await screen.findByText(copy("dashboard.speed.fetch_failed"))).toBeInTheDocument();
  expect(getAgent2ApiSpeed).toHaveBeenCalledTimes(1);

  fireEvent.click(screen.getByRole("button", { name: copy("dashboard.speed.retry") }));
  expect(await screen.findByText(copy("dashboard.speed.empty"))).toBeInTheDocument();
  expect(getAgent2ApiSpeed).toHaveBeenCalledTimes(2);

  rerender(<InteractiveSpeed from="2026-12-01" />);
  await waitFor(() => expect(getAgent2ApiSpeed).toHaveBeenCalledTimes(3));
  expect(getAgent2ApiSpeed).toHaveBeenLastCalledWith(expect.objectContaining({
    from: "2026-12-01", to: "2026-12-04", timeZone: "Asia/Shanghai",
  }));

  rerender(<InteractiveSpeed available={false} from="2026-11-01" />);
  expect(screen.queryByRole("tab", { name: copy("dashboard.speed.title") })).not.toBeInTheDocument();
  expect(getAgent2ApiSpeed).toHaveBeenCalledTimes(3);
});

it("shows a retry-able failure line, not the gateway-blame copy, when the fetch fails", () => {
  const onRetry = vi.fn();
  openSpeedTab({
    agent2ApiSpeedModels: [],
    agent2ApiSpeedError: true,
    onAgent2ApiSpeedRetry: onRetry,
  });
  expect(screen.getByText(copy("dashboard.speed.fetch_failed"))).toBeInTheDocument();

  // The retry button rides the same refresh cycle the other aggregates use;
  // clicking it re-runs the hook's refresh.
  fireEvent.click(screen.getByRole("button", { name: copy("dashboard.speed.retry") }));
  expect(onRetry).toHaveBeenCalledTimes(1);
});

it("renders the failure line without a retry button when no retry is wired", () => {
  openSpeedTab({ agent2ApiSpeedModels: [], agent2ApiSpeedError: true });
  expect(screen.getByText(copy("dashboard.speed.fetch_failed"))).toBeInTheDocument();
  expect(
    screen.queryByRole("button", { name: copy("dashboard.speed.retry") }),
  ).not.toBeInTheDocument();
});

it("shows the honest no-data empty copy (not gateway-only wording) when nothing is measured", () => {
  openSpeedTab({ agent2ApiSpeedModels: [], agent2ApiSpeedError: false });
  expect(screen.getByText(copy("dashboard.speed.empty"))).toBeInTheDocument();
});

it("renders session-tier rows with the session badge and gateway rows without one", () => {
  openSpeedTab({
    agent2ApiSpeedError: false,
    agent2ApiSpeedModels: [
      {
        model: "glm-5.3-flash",
        requests: 12,
        output_tokens: 40597,
        tokens_per_second: 28.4,
        avg_first_response_ms: 8109,
        speed_source: "gateway",
      },
      {
        model: "deepseek-flash",
        requests: 844,
        output_tokens: 1109201,
        tokens_per_second: 101.2,
        avg_first_response_ms: null,
        speed_source: "session",
      },
    ],
  });
  expect(screen.getByText("glm-5.3-flash")).toBeInTheDocument();
  const sessionBadge = screen.getByText(copy("dashboard.speed.session_badge"));
  // The badge sits inside the session row only — the gateway row stays unlabelled.
  expect(sessionBadge.closest("tr").textContent).toContain("deepseek-flash");
  expect(sessionBadge.closest("tr").textContent).not.toContain("glm-5.3-flash");
  expect(screen.getByText("101.2 tok/s")).toBeInTheDocument();
  expect(screen.getByText("28.4 tok/s")).toBeInTheDocument();
});
