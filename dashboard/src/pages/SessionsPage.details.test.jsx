import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { getSessions } from "../lib/sessions-api";
import { SessionsPage } from "./SessionsPage.jsx";
import { TokenFormatProvider } from "../ui/foundation/TokenFormatProvider.jsx";
import { copy } from "../lib/copy";

vi.mock("../lib/sessions-api", () => ({
  getSessions: vi.fn(),
}));

vi.mock("../lib/mock-data", () => ({
  isMockEnabled: () => true,
}));

vi.mock("../ui/components/Toast.jsx", () => ({
  showToast: vi.fn(),
}));

vi.mock("../hooks/useLocale", () => ({
  useLocale: () => ({ resolvedLocale: "en" }),
}));

import { daysAgo, chooseSelect, response, makeThreadSession } from "./sessions-test-fixtures.js";

describe("SessionsPage details & filtering", () => {
  beforeEach(() => {
    getSessions.mockReset();
    getSessions.mockResolvedValue(response);
    window.localStorage.clear();
    window.sessionStorage.clear();
    window.history.replaceState(null, "", "/sessions");
  });

  it("filters the date range client-side without re-querying", async () => {
    getSessions.mockResolvedValue({
      ...response,
      session_count: 3,
      returned_count: 3,
      sessions: [
        { ...response.sessions[0], started_at: daysAgo(1), ended_at: daysAgo(1) },
        // Started well before a 7d window but ran into it: must stay visible.
        // Filtering on started_at alone used to drop exactly these.
        {
          ...response.sessions[1],
          session_hash: "spanning-row",
          title: "Long running migration",
          started_at: daysAgo(40),
          ended_at: daysAgo(2),
        },
        {
          ...response.sessions[1],
          session_hash: "old-row",
          title: "Ancient session",
          started_at: daysAgo(60),
          ended_at: daysAgo(59),
        },
      ],
    });

    render(<SessionsPage />);
    await screen.findByText("Ancient session");
    expect(getSessions).toHaveBeenCalledTimes(1);

    await chooseSelect("Filter by date range", "7d");

    expect(screen.getByText("Fix authentication flow")).toBeInTheDocument();
    expect(screen.getByText("Long running migration")).toBeInTheDocument();
    expect(screen.queryByText("Ancient session")).not.toBeInTheDocument();
    // Range chips filter what is already loaded — no extra round trip.
    expect(getSessions).toHaveBeenCalledTimes(1);
  });

  it("copies the project path from the project label", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });

    render(<SessionsPage />);
    await screen.findByText("Fix authentication flow");

    // Titled rows expose the path on the project chip; untitled rows put it on
    // the heading (which is the project name). Both must reach the same path.
    fireEvent.click(screen.getByRole("button", { name: "Copy the local path for tokentracker" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("/work/tokentracker"));

    // The tooltip carries the full path plus the click-to-copy hint.
    expect(screen.getAllByRole("tooltip")[0]).toHaveTextContent("/work/tokentracker");
    expect(screen.getAllByRole("tooltip")[0]).toHaveTextContent("Click to copy this path");
  });

  it("reports a truncated list instead of silently dropping sessions", async () => {
    getSessions.mockResolvedValue({ ...response, session_count: 1297, returned_count: 2 });
    render(<SessionsPage />);
    expect(await screen.findByText(/1297/)).toBeInTheDocument();
  });

  it("shows a retryable error instead of the empty state when loading fails", async () => {
    getSessions.mockRejectedValueOnce(new Error("boom"));
    render(<SessionsPage />);

    expect(await screen.findByText("Could not load sessions")).toBeInTheDocument();
    expect(screen.queryByText("No sessions yet")).not.toBeInTheDocument();

    getSessions.mockResolvedValue(response);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Fix authentication flow")).toBeInTheDocument();
  });

  it("keeps the start date on a row that crossed midnight into its date group", async () => {
    // Built in local time so the test means the same thing in every timezone.
    const started = new Date(2026, 6, 23, 23, 30);
    const ended = new Date(2026, 6, 24, 0, 20);
    const sameDay = new Date(2026, 6, 24, 9, 0);
    getSessions.mockResolvedValue({ ...response, sessions: [
      { ...response.sessions[0], session_hash: "overnight", title: "Overnight run", started_at: started.toISOString(), ended_at: ended.toISOString() },
      { ...response.sessions[1], session_hash: "morning", title: "Morning run", started_at: sameDay.toISOString(), ended_at: sameDay.toISOString() },
    ], session_count: 2, returned_count: 2 });
    render(<SessionsPage />);
    const overnight = (await screen.findByRole("button", { name: "View statistics for Overnight run" })).closest("li");
    const morning = screen.getByRole("button", { name: "View statistics for Morning run" }).closest("li");
    // Match the mocked UI locale, rather than the Windows host's default.
    const day = started.toLocaleDateString("en", { day: "numeric" });
    expect(within(overnight).getByText((text) => text.includes(day) && /\d{4}/.test(text))).toBeInTheDocument();
    expect(within(morning).queryByText(/\d{4}/)).not.toBeInTheDocument();
  });

  it("renders no header element, which the macOS app pads by 36px", async () => {
    // DashboardWindowController injects `.native-app header { padding-top: 36px }`,
    // so a header element here sits lower than every other page's title in the app.
    render(<SessionsPage />);
    fireEvent.click(await screen.findByRole("button", { name: "View statistics for Fix authentication flow" }));
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(document.querySelector("header")).toBeNull();
  });

  it("renders a bounded window of rows and extends it on demand", { timeout: 30_000 }, async () => {
    const many = Array.from({ length: 150 }, (_, index) => ({
      ...response.sessions[0],
      session_hash: `row-${index}`,
      title: `Session ${index}`,
    }));
    getSessions.mockResolvedValue({
      ...response,
      session_count: many.length,
      returned_count: many.length,
      sessions: many,
    });

    render(<SessionsPage />);
    await screen.findByText("Session 0");
    expect(screen.getByText("Session 99")).toBeInTheDocument();
    expect(screen.queryByText("Session 100")).not.toBeInTheDocument();

    await chooseSelect("Group sessions", "By project");
    expect(screen.getByRole("heading", { name: "tokentracker" })).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: /View statistics for/ })).toHaveLength(100);
    expect(screen.queryByText("Session 100")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Show more sessions" }));
    expect(await screen.findByText("Session 149")).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: /View statistics for/ })).toHaveLength(150);
  });

  it("applies deep link dates, source, and model together without resetting other filters", async () => {
    window.history.replaceState(null, "", "/sessions?source=codex&model=gpt-5.6-sol&from=2026-07-23&to=2026-07-23");
    render(<SessionsPage />);

    expect(await screen.findByText("Review release")).toBeInTheDocument();
    expect(screen.queryByText("Fix authentication flow")).not.toBeInTheDocument();
    expect(screen.queryByText("Debug local proxy")).not.toBeInTheDocument();
    expect(screen.getByLabelText("Sessions from")).toHaveValue("2026-07-23");
    expect(screen.getByLabelText("Sessions through")).toHaveValue("2026-07-23");
    expect(screen.getByRole("button", { name: "Filter by session model" })).toHaveTextContent("gpt-5.6-sol");
    const summary = screen.getByText("Matching sessions").closest("dl");
    expect(within(summary).getByText("8K")).toBeInTheDocument();
    expect(within(summary).getByText("$0.10")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Filter by project" }));
    fireEvent.click(await screen.findByRole("option", { name: "tokentracker" }));
    expect(screen.getByText("No matching sessions")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Filter by session model" })).toHaveTextContent("gpt-5.6-sol");
    expect(screen.getByLabelText("Sessions from")).toHaveValue("2026-07-23");

    fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
    expect(screen.getByText("Fix authentication flow")).toBeInTheDocument();
    expect(screen.getByText("Debug local proxy")).toBeInTheDocument();
    expect(getSessions).toHaveBeenCalledTimes(1);
  });

  it("filters whole mixed model sessions and recomputes their full own consumption", async () => {
    const mixed = makeThreadSession({
      title: "Mixed models",
      own_total_tokens: 5000,
      total_tokens: 5000,
      own_cost_usd: 0.5,
      model_usage: [{ model: "model-a", total_tokens: 3000 }, { model: "model-b", total_tokens: 2000 }],
    });
    const child = makeThreadSession({
      session_hash: "child-b",
      root_session_hash: mixed.session_hash,
      parent_session_hash: mixed.session_hash,
      thread_kind: "subagent",
      agent_nickname: "Child B",
      title: null,
      model: "model-b",
      own_total_tokens: 1000,
      own_cost_usd: 0.1,
      combined_total_tokens: 4000,
    });
    getSessions.mockResolvedValue({ ...response, sessions: [mixed, child, response.sessions[0]] });
    render(<SessionsPage />);
    await screen.findByText("Mixed models");
    fireEvent.click(screen.getByRole("button", { name: "Filter by session model" }));
    fireEvent.click(await screen.findByRole("option", { name: "model-b" }));
    expect(screen.queryByText("Fix authentication flow")).not.toBeInTheDocument();
    const summary = screen.getByText("Matching sessions").closest("dl");
    expect(within(summary).getByText("2")).toBeInTheDocument();
    expect(within(summary).getByText("6K")).toBeInTheDocument();
    expect(within(summary).getByText("$0.60")).toBeInTheDocument();
    expect(screen.queryByText("Child B")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Expand 1 subagents" }));
    expect(screen.getByText("Child B")).toBeInTheDocument();
  });

  it("groups by project and sorts sessions by cost and tokens", async () => {
    getSessions.mockResolvedValue({ ...response, sessions: response.sessions.map((session) => ({ ...session, ended_at: "2026-07-24T08:30:00Z" })) });
    render(<SessionsPage />);
    await screen.findByText("Fix authentication flow");
    await chooseSelect("Sort sessions", "Most tokens");
    expect(screen.getAllByRole("button", { name: /View statistics for/ }).map((button) => button.getAttribute("aria-label"))).toEqual([
      "View statistics for Debug local proxy", "View statistics for Fix authentication flow", "View statistics for Review release",
    ]);
    await chooseSelect("Sort sessions", "Highest cost");
    expect(screen.getAllByRole("button", { name: /View statistics for/ })[0]).toHaveAccessibleName("View statistics for Fix authentication flow");
    await chooseSelect("Group sessions", "By project");
    expect(screen.getByRole("heading", { name: "tokentracker" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "lumaradio" })).toBeInTheDocument();
  });

  it("opens metadata details with weighted timing, model pricing, keyboard focus, and no message bodies", async () => {
    const performance = {
      estimated_output_tokens: 300,
      estimated_duration_ms: 10000,
      estimated_request_count: 2,
      estimated_tokens_per_second: 30,
      first_response_total_ms: 2500,
      first_response_sample_count: 2,
      first_response_ms: 1250,
    };
    const session = {
      ...response.sessions[0],
      input_tokens: 700,
      output_tokens: 300,
      cached_input_tokens: 100,
      cache_creation_input_tokens: 50,
      reasoning_output_tokens: 0,
      cost_source: "model_pricing",
      cost_is_partial: true,
      tool_calls: 3,
      performance,
      messages: [{ content: "private body must never render" }],
      model_usage: [
        { model: "priced-model", total_tokens: 1100, cost_usd: 0.25, performance, pricing: { status: "priced", source: "curated", input: 2, output: 10, cache_read: 0.2, cache_write: 2.5 } },
        { model: "unpriced-model", total_tokens: 50, cost_usd: 0, pricing: { status: "unpriced", source: null } },
      ],
    };
    getSessions.mockResolvedValue({ ...response, sessions: [session] });
    render(<SessionsPage />);
    const opener = await screen.findByRole("button", { name: "View statistics for Fix authentication flow" });
    opener.focus();
    fireEvent.click(opener);
    const dialog = screen.getByRole("dialog", { name: "Session statistics" });
    const close = within(dialog).getByRole("button", { name: "Close session statistics" });
    expect(close).toHaveFocus();
    expect(within(dialog).getAllByText("≈30 tok/s")).toHaveLength(2);
    expect(within(dialog).getByText("1.25s · 2 samples")).toBeInTheDocument();
    expect(within(dialog).getByText(/No published rate/)).toBeInTheDocument();
    expect(within(dialog).getByText(/Model pricing estimate/)).toBeInTheDocument();
    expect(within(dialog).getByText(/USD \/ million tokens.*Input 2/)).toBeInTheDocument();
    expect(within(dialog).getByText("Tool calls").parentElement).toHaveTextContent("3");
    expect(screen.queryByText("private body must never render")).not.toBeInTheDocument();
    expect(document.body.style.overflow).toBe("hidden");
    const user = userEvent.setup();
    await user.tab();
    const pricingSummary = within(dialog).getAllByText(copy("sessions.detail.pricing_details"))[0].closest("summary");
    expect(pricingSummary).toHaveFocus();
    await user.click(pricingSummary);
    expect(pricingSummary.closest("details")).toHaveAttribute("open");
    const summaries = dialog.querySelectorAll("summary");
    const lastSummary = summaries[summaries.length - 1];
    lastSummary.focus();
    await user.tab();
    expect(close).toHaveFocus();
    await user.tab({ shift: true });
    expect(lastSummary).toHaveFocus();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(opener).toHaveFocus();
    expect(document.body.style.overflow).toBe("");
  });

  it("keeps reported Grok costs when its model has no public rate", async () => {
    const session = {
      ...response.sessions[2],
      model: "unknown-grok-model",
      model_usage: [{ model: "unknown-grok-model", total_tokens: 204293, cost_usd: 0.130486, pricing: { status: "unpriced", source: null } }],
    };
    getSessions.mockResolvedValue({ ...response, sessions: [session] });
    render(<SessionsPage />);
    fireEvent.click(await screen.findByRole("button", { name: "View statistics for Debug local proxy" }));
    const dialog = screen.getByRole("dialog", { name: "Session statistics" });
    const modelRow = within(dialog).getByText("unknown-grok-model").closest("li");
    expect(modelRow).toHaveTextContent("$0.13");
    expect(modelRow).toHaveTextContent("No published rate");
    expect(within(dialog).getByText("Tool calls").parentElement).toHaveTextContent("5");
    expect(within(dialog).getByText("Model calls").parentElement).toHaveTextContent("7");
  });

  it("marks a verified Antigravity session as running before fresh usage arrives", async () => {
    const session = makeThreadSession({
      session_hash: "antigravity-running",
      session_id: "dddddddd-4444-4444-8444-444444444444",
      source: "antigravity",
      title: "Running native task",
      live_status: "running",
      turn_ended: false,
      status_source: "antigravity-conversation-summaries",
      total_tokens: 0,
      own_total_tokens: 0,
      combined_total_tokens: 0,
    });
    getSessions.mockResolvedValue({ ...response, sessions: [session], session_count: 1, returned_count: 1 });
    render(<SessionsPage />);
    await screen.findByText("Running native task");
    expect(screen.getByText("Running")).toBeInTheDocument();
  });

  it("copies each provider resume command from its row action", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    render(<SessionsPage />);
    await screen.findByText("Fix authentication flow");
    for (const session of response.sessions) {
      fireEvent.click(screen.getByRole("button", { name: `Copy resume command: ${session.resume_command}` }));
      await waitFor(() => expect(writeText).toHaveBeenCalledWith(session.resume_command));
    }
  });

  it("shows custom dates on demand and explains totals through the help control", async () => {
    render(<SessionsPage />);
    await screen.findByText("Fix authentication flow");
    expect(screen.queryByLabelText("Sessions from")).not.toBeInTheDocument();
    await chooseSelect("Filter by date range", "Custom");
    expect(screen.getByLabelText("Sessions from")).toHaveValue("");
    expect(screen.getByLabelText("Sessions through")).toHaveValue("");
    const scope = copy("sessions.summary.scope");
    expect(screen.queryByText(scope)).not.toBeInTheDocument();
    const user = userEvent.setup();
    const help = screen.getByRole("button", { name: copy("sessions.summary.scope_help") });
    await user.hover(help);
    expect(await screen.findByText(scope)).toBeInTheDocument();
    await user.unhover(help);
    await waitFor(() => expect(screen.queryByText(scope)).not.toBeInTheDocument());
    await user.click(help);
    expect(await screen.findByText(scope)).toBeInTheDocument();
    expect(getSessions).toHaveBeenCalledTimes(1);
  });

  it("opens the speed explanation on keyboard focus and dismisses it with Escape", async () => {
    render(<SessionsPage />);
    await screen.findByText("Fix authentication flow");
    const user = userEvent.setup();
    const help = screen.getByRole("button", { name: copy("sessions.summary.scope_help") });
    expect(help.closest("dt")).toHaveTextContent(copy("sessions.summary.speed"));

    screen.getByRole("button", { name: copy("sessions.filter.model_aria") }).focus();
    await user.tab(); // lands on the new activity filter select
    await user.tab(); // then reaches the speed help trigger
    expect(help).toHaveFocus();
    expect(await screen.findByText(copy("sessions.summary.scope"))).toHaveAttribute("role", "tooltip");
    expect(help).toHaveAccessibleDescription(copy("sessions.summary.scope"));

    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByText(copy("sessions.summary.scope"))).not.toBeInTheDocument());
    expect(help).toHaveFocus();
    expect(help).not.toHaveAttribute("aria-describedby");

    await user.tab();
    await user.tab({ shift: true });
    expect(help).toHaveFocus();
    expect(await screen.findByText(copy("sessions.summary.scope"))).toHaveAttribute("role", "tooltip");
    expect(getSessions).toHaveBeenCalledTimes(1);
  });
  it("shows cache age then replaces the snapshot when background data becomes fresh", async () => {
    getSessions.mockResolvedValueOnce({ ...response, stale: true, asOf: "2026-11-03T10:00:00Z" }).mockResolvedValue(response);
    render(<TokenFormatProvider><SessionsPage /></TokenFormatProvider>);
    expect(await screen.findByRole("status")).toHaveTextContent("Cached snapshot");
    await waitFor(() => expect(screen.queryByRole("status")).not.toBeInTheDocument(), { timeout: 4500 });
    expect(getSessions).toHaveBeenCalledTimes(2);
    expect(getSessions).toHaveBeenLastCalledWith({ refresh: false });
  });

});
