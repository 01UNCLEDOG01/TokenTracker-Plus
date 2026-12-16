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

import { daysAgo, chooseSelect, response, zcodeRow, makeThreadSession } from "./sessions-test-fixtures.js";

describe("SessionsPage", () => {
  it("shows a reported zero first-response wait as a measured sample", async () => {
    const row = makeThreadSession({ title: "Instant response", performance: {
      estimated_request_count: 0, estimated_tokens_per_second: null,
      first_response_sample_count: 1, first_response_total_ms: 0, first_response_ms: 0,
    } });
    getSessions.mockResolvedValue({ ...response, sessions: [row], session_count: 1, returned_count: 1 });
    render(<SessionsPage />);
    fireEvent.click(await screen.findByRole("button", { name: "View statistics for Instant response" }));
    expect(within(screen.getByRole("dialog")).getByText("0.00s · 1 sample")).toBeInTheDocument();
  });
  it("follows the Chinese token-unit setting on rows and on the summary", async () => {
    window.localStorage.setItem("tt.tokenUnitSystem", "chinese");
    const row = makeThreadSession({
      session_hash: "yi-row",
      title: "A hundred million tokens",
      total_tokens: 123_456_789,
      own_total_tokens: 123_456_789,
      combined_total_tokens: 123_456_789,
    });
    getSessions.mockResolvedValue({ ...response, sessions: [row], session_count: 1, returned_count: 1 });
    render(
      <TokenFormatProvider>
        <SessionsPage />
      </TokenFormatProvider>,
    );
    await screen.findByText("A hundred million tokens");
    // The usage page honours 万/亿; the sessions surface used to print K/M/B
    // regardless of the setting, so assert the unit actually reaches both places.
    expect(screen.getAllByText(/亿/).length).toBeGreaterThanOrEqual(2);
    expect(document.body.textContent).not.toMatch(/123\.5M/);
  });

  it("shows WorkBuddy credits per conversation with the number interpolated", async () => {
    const row = makeThreadSession({
      session_hash: "workbuddy-row",
      title: "Sync the ledger copy",
      source: "workbuddy",
      project_key: "acme-web",
      model: "hy3",
      credits: 1234,
      total_tokens: 45_000,
      cost_usd: 2.5,
    });
    getSessions.mockResolvedValue({ ...response, sessions: [row], session_count: 1, returned_count: 1 });
    render(<SessionsPage />);
    expect(await screen.findByText("Sync the ledger copy")).toBeInTheDocument();
    // The copy layer substitutes {{name}}. A row that renders the template
    // literally means the key and the params object disagree, and no test read
    // the sentence back — so assert both the value and the absence of braces.
    expect(document.body.textContent).not.toContain("{{");
    expect(screen.getByText("1.2K credits")).toBeInTheDocument();
    expect(screen.getByText(/transcript is still on this machine/)).toBeInTheDocument();
  });
  it("marks Qoder credit-estimated tokens as estimates and leaves the cost unmarked", async () => {
    const row = makeThreadSession({
      session_hash: "qoder-estimate-row",
      title: "Qoder credit estimate",
      source: "qoder",
      usage_source: "qoder-credit-estimate",
      usage_is_incomplete: true,
      total_tokens: 10_000,
      own_total_tokens: 10_000,
      combined_total_tokens: 10_000,
      cost_usd: 1.23,
    });
    getSessions.mockResolvedValue({ ...response, sessions: [row], session_count: 1, returned_count: 1 });
    render(<SessionsPage />);

    expect(await screen.findByText("Qoder credit estimate")).toBeInTheDocument();
    expect(document.body.textContent).toContain(copy("sessions.badge.estimated"));
    expect(screen.queryByText(copy("sessions.badge.partial_usage"))).toBeNull();
    expect(screen.getByText(/^≈10K$/)).toBeInTheDocument();
    // The money is real credits converted at the published rate, so the cost
    // cell must not carry the ≈ marker - only the token column does.
    expect(screen.getByText(/^\$1\.23/)).toBeInTheDocument();
    expect(screen.queryByText(/^≈\$/)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "View statistics for Qoder credit estimate" }));
    expect(within(screen.getByRole("dialog")).getByText(
      (_, element) => element?.textContent === ` · ${copy("sessions.badge.estimated")}`,
    )).toBeInTheDocument();
    expect(within(screen.getByRole("dialog")).queryByText(/^≈\$/)).toBeNull();
  });

  beforeEach(() => {
    getSessions.mockReset();
    getSessions.mockResolvedValue(response);
    window.localStorage.clear();
    window.sessionStorage.clear();
    window.history.replaceState(null, "", "/sessions");
  });

  it("shows a metadata snapshot without a resume command after the source was removed", async () => {
    getSessions.mockResolvedValue({
      ...response, session_count: 1, returned_count: 1,
      sessions: [{ ...response.sessions[0], archived: true, resume_command: null }],
    });
    render(<SessionsPage />);
    expect(await screen.findByText("Metadata snapshot · source removed")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: copy("sessions.resume.unavailable") })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "View statistics for Fix authentication flow" }));
    expect(screen.getByRole("dialog", { name: "Session statistics" })).toBeInTheDocument();
  });

  it("loads local sessions and filters them by source and search", { timeout: 30_000 }, async () => {
    getSessions.mockResolvedValue({
      ...response,
      session_count: 5,
      returned_count: 5,
      sessions: [...response.sessions, zcodeRow, { ...zcodeRow, session_hash: "opencode-row", source: "opencode", title: "Browse OpenCode history", resume_command: "opencode --session ses_opencode", session_id: "ses_opencode" }],
    });
    render(<SessionsPage />);

    expect(await screen.findByText("Fix authentication flow")).toBeInTheDocument();
    expect(screen.getByText("Review release")).toBeInTheDocument();
    expect(screen.getByText("Debug local proxy")).toBeInTheDocument();
    expect(screen.getByText("Reported cost")).toBeInTheDocument();
    expect(screen.queryByLabelText("Sessions from")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "View statistics for Debug local proxy" }));
    const grokDetails = screen.getByRole("dialog", { name: "Session statistics" });
    expect(within(grokDetails).getByText("Input").parentElement).toHaveTextContent("8.6K");
    expect(within(grokDetails).getByText("Cached input").parentElement).toHaveTextContent("192.9K");
    expect(within(grokDetails).getByText("Cache write").parentElement).toHaveTextContent("0");
    expect(within(grokDetails).getByText("Output").parentElement).toHaveTextContent("1.4K");
    expect(within(grokDetails).getByText("Reasoning").parentElement).toHaveTextContent("1.4K");
    await userEvent.click(within(grokDetails).getByText("Observed activity"));
    expect(within(grokDetails).getByText("Model calls 7 · API 55.9s · Tools 5 · Errors 1")).toBeInTheDocument();
    expect(within(grokDetails).getByText("Context 31.4K / 500K (6%)")).toBeInTheDocument();
    await userEvent.click(within(grokDetails).getByRole("button", { name: "Close session statistics" }));
    // The whole list is fetched once; no row cap and no server-side window.
    expect(getSessions).toHaveBeenCalledWith({ refresh: false });

    await chooseSelect("Filter by session source", "Codex");
    expect(screen.queryByText("Fix authentication flow")).not.toBeInTheDocument();
    expect(screen.getByText("Review release")).toBeInTheDocument();
    expect(screen.queryByText("Debug local proxy")).not.toBeInTheDocument();

    await chooseSelect("Filter by session source", "Grok");
    expect(screen.queryByText("Review release")).not.toBeInTheDocument();
    expect(screen.getByText("Debug local proxy")).toBeInTheDocument();

    await chooseSelect("Filter by session source", "OpenCode");
    expect(screen.getByText("Browse OpenCode history")).toBeInTheDocument();
    expect(screen.queryByText("Debug local proxy")).not.toBeInTheDocument();

    await chooseSelect("Filter by session source", "ZCode");
    expect(screen.getByText("Ship zcode support")).toBeInTheDocument();
    expect(screen.queryByText("Debug local proxy")).not.toBeInTheDocument();

    await chooseSelect("Filter by session source", "All tools");
    fireEvent.change(screen.getByRole("searchbox", { name: "Search sessions" }), {
      target: { value: "auth" },
    });
    expect(screen.getByText("Fix authentication flow")).toBeInTheDocument();
    expect(screen.queryByText("Review release")).not.toBeInTheDocument();
    expect(screen.queryByText("Debug local proxy")).not.toBeInTheDocument();
  });

  it("lists MiniMax, CodeArts and TRAE CN in the source picker", async () => {
    render(<SessionsPage />);
    expect(await screen.findByText("Fix authentication flow")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("combobox", { name: "Filter by session source" }));
    expect(await screen.findByRole("option", { name: "MiniMax Code" })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: "CodeArts Agent" })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: "TRAE CN" })).toBeInTheDocument();
  });

  it("filters Kimi sessions from the source picker and URL", async () => {
    const kimi = { ...zcodeRow, session_hash: "kimi-row", source: "kimi", title: "Kimi session", model: "k3-256k" };
    getSessions.mockResolvedValue({ ...response, sessions: [...response.sessions, kimi] });
    window.history.replaceState(null, "", "/sessions?source=kimi");
    render(<SessionsPage />);
    expect(await screen.findByText("Kimi session")).toBeInTheDocument();
    expect(screen.queryByText("Review release")).not.toBeInTheDocument();
    await chooseSelect("Filter by session source", "All tools");
    expect(screen.getByText("Review release")).toBeInTheDocument();
    await chooseSelect("Filter by session source", "Kimi Code");
    expect(screen.getByText("Kimi session")).toBeInTheDocument();
    expect(screen.queryByText("Review release")).not.toBeInTheDocument();
  });


  it("filters oh-my-pi sessions from the source picker and URL", async () => {
    const omp = {
      ...zcodeRow,
      session_hash: "omp-row",
      source: "omp",
      title: "OMP session",
      model: "claude-sonnet-4-5",
      resume_command: "omp --resume 019c625b-b900-7000-8000-000000000001",
    };
    getSessions.mockResolvedValue({ ...response, sessions: [...response.sessions, omp] });
    window.history.replaceState(null, "", "/sessions?source=omp");
    render(<SessionsPage />);
    expect(await screen.findByText("OMP session")).toBeInTheDocument();
    expect(screen.queryByText("Review release")).not.toBeInTheDocument();
    await chooseSelect("Filter by session source", "All tools");
    expect(screen.getByText("Review release")).toBeInTheDocument();
    await chooseSelect("Filter by session source", "oh-my-pi");
    expect(screen.getByText("OMP session")).toBeInTheDocument();
    expect(screen.queryByText("Review release")).not.toBeInTheDocument();
  });
  it("renders and searches every observed model in a mixed Codex session", async () => {
    const mixed = {
      ...response.sessions[1],
      session_hash: "mixed-codex-row",
      title: "Mixed model work",
      model: "mixed",
      own_total_tokens: 8_000,
      cost_usd: 0.1,
      cost_is_partial: true,
      model_usage: [
        { model: "gpt-5.6-sol", total_tokens: 6_000 },
        { model: "gpt-5.6-terra", total_tokens: 2_000 },
      ],
    };
    getSessions.mockResolvedValue({
      ...response,
      session_count: 1,
      returned_count: 1,
      sessions: [mixed],
    });

    render(<SessionsPage />);
    expect(await screen.findByText("Mixed model work")).toBeInTheDocument();
    expect(screen.getByText(/gpt-5\.6-sol 6K.*gpt-5\.6-terra 2K/)).toBeInTheDocument();
    // A Codex session priced from an unrated model must explain itself: the
    // marker alone used to be the only signal and carried no label at all.
    const partialCost = screen.getAllByText(/^≥\$/).find((element) => element.closest("li"));
    expect(partialCost).toBeInTheDocument();
    expect(partialCost).toHaveAttribute("title", expect.stringContaining("Lower bound"));
    expect(screen.getByText("Partial cost")).toBeInTheDocument();

    fireEvent.change(screen.getByRole("searchbox", { name: "Search sessions" }), {
      target: { value: "terra" },
    });
    expect(screen.getByText("Mixed model work")).toBeInTheDocument();
  });

  it("folds direct and nested subagents under their root session", async () => {
    const root = makeThreadSession({
      session_hash: "root-hash",
      session_id: "10000000-0000-4000-8000-000000000000",
      root_session_hash: "root-hash",
      title: "Root session",
      direct_subagent_count: 1,
      descendant_subagent_count: 2,
      subagent_total_tokens: 500,
      combined_total_tokens: 1_500,
    });
    const child = makeThreadSession({
      session_hash: "child-hash",
      session_id: "20000000-0000-4000-8000-000000000000",
      parent_session_id: root.session_id,
      parent_session_hash: root.session_hash,
      root_session_hash: root.session_hash,
      thread_kind: "subagent",
      agent_nickname: "Direct child",
      agent_role: "luna",
      model: "gpt-5.6-luna",
      own_total_tokens: 300,
      total_tokens: 300,
      combined_total_tokens: 300,
    });
    const grandchild = makeThreadSession({
      session_hash: "grandchild-hash",
      session_id: "30000000-0000-4000-8000-000000000000",
      parent_session_id: child.session_id,
      parent_session_hash: child.session_hash,
      root_session_hash: root.session_hash,
      thread_kind: "subagent",
      agent_nickname: "Grandchild agent",
      agent_role: "spark",
      model: "gpt-5.3-codex-spark",
      own_total_tokens: 200,
      total_tokens: 200,
      combined_total_tokens: 200,
    });
    getSessions.mockResolvedValue({
      ...response,
      session_count: 3,
      returned_count: 3,
      sessions: [root, child, grandchild],
    });

    render(<SessionsPage />);

    expect(await screen.findByText("Root session")).toBeInTheDocument();
    expect(screen.queryByText("Direct child")).not.toBeInTheDocument();
    expect(screen.queryByText("Grandchild agent")).not.toBeInTheDocument();
    expect(screen.getByText(/1 root sessions.*2 subagents collapsed/)).toBeInTheDocument();

    const expand = screen.getByRole("button", { name: "Expand 2 subagents" });
    expect(expand).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(expand);

    expect(screen.getByRole("button", { name: "Collapse 2 subagents" })).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("Subagent model usage")).toBeInTheDocument();
    expect(screen.getByText("Direct child")).toBeInTheDocument();
    expect(screen.getByText("Grandchild agent")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Collapse 2 subagents" }));
    expect(screen.queryByText("Direct child")).not.toBeInTheDocument();
    expect(screen.queryByText("Grandchild agent")).not.toBeInTheDocument();
  });

  it("filters subagents by model within only the selected root", async () => {
    const rootA = makeThreadSession({
      session_hash: "root-a",
      session_id: "40000000-0000-4000-8000-000000000000",
      root_session_hash: "root-a",
      title: "Root A",
    });
    const rootB = makeThreadSession({
      session_hash: "root-b",
      session_id: "50000000-0000-4000-8000-000000000000",
      root_session_hash: "root-b",
      title: "Root B",
    });
    const child = (overrides) => makeThreadSession({
      thread_kind: "subagent",
      title: null,
      ...overrides,
    });
    getSessions.mockResolvedValue({
      ...response,
      session_count: 5,
      returned_count: 5,
      sessions: [
        rootA,
        child({
          session_hash: "root-a-sol",
          session_id: "60000000-0000-4000-8000-000000000000",
          parent_session_id: rootA.session_id,
          parent_session_hash: rootA.session_hash,
          root_session_hash: rootA.session_hash,
          agent_nickname: "A keep",
          agent_role: "sol",
          model: "gpt-5.6-sol",
          own_total_tokens: 300,
          total_tokens: 300,
        }),
        child({
          session_hash: "root-a-luna",
          session_id: "70000000-0000-4000-8000-000000000000",
          parent_session_id: rootA.session_id,
          parent_session_hash: rootA.session_hash,
          root_session_hash: rootA.session_hash,
          agent_nickname: "A hide",
          agent_role: "luna",
          model: "gpt-5.6-luna",
          own_total_tokens: 200,
          total_tokens: 200,
        }),
        rootB,
        child({
          session_hash: "root-b-spark",
          session_id: "80000000-0000-4000-8000-000000000000",
          parent_session_id: rootB.session_id,
          parent_session_hash: rootB.session_hash,
          root_session_hash: rootB.session_hash,
          agent_nickname: "B child",
          agent_role: "spark",
          model: "gpt-5.3-codex-spark",
          own_total_tokens: 100,
          total_tokens: 100,
        }),
      ],
    });

    render(<SessionsPage />);
    expect(await screen.findByText("Root A")).toBeInTheDocument();
    expect(screen.getByText("Root B")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Expand 2 subagents" }));
    fireEvent.click(screen.getByRole("button", { name: "Expand 1 subagents" }));
    expect(screen.getByText("A keep")).toBeInTheDocument();
    expect(screen.getByText("A hide")).toBeInTheDocument();
    expect(screen.getByText("B child")).toBeInTheDocument();

    const solFilter = screen.getByRole("button", { name: /gpt-5\.6-sol/ });
    fireEvent.click(solFilter);
    expect(solFilter).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByText("A keep")).toBeInTheDocument();
    expect(screen.queryByText("A hide")).not.toBeInTheDocument();
    expect(screen.getByText("B child")).toBeInTheDocument();
  });

  it("keeps a matching child visible when its root is filtered out", async () => {
    const root = makeThreadSession({
      session_hash: "filtered-root",
      session_id: "90000000-0000-4000-8000-000000000000",
      root_session_hash: "filtered-root",
      title: "Root hidden by search",
    });
    const child = makeThreadSession({
      session_hash: "filtered-child",
      session_id: "a0000000-0000-4000-8000-000000000000",
      title: null,
      parent_session_id: root.session_id,
      parent_session_hash: root.session_hash,
      root_session_hash: root.session_hash,
      thread_kind: "subagent",
      agent_nickname: "Visible child only",
      agent_role: "luna",
      model: "gpt-5.6-luna",
    });
    getSessions.mockResolvedValue({
      ...response,
      session_count: 2,
      returned_count: 2,
      sessions: [root, child],
    });

    render(<SessionsPage />);
    expect(await screen.findByText("Root hidden by search")).toBeInTheDocument();

    fireEvent.change(screen.getByRole("searchbox", { name: "Search sessions" }), {
      target: { value: "Visible child only" },
    });

    await waitFor(() => {
      expect(screen.getByText("Visible child only")).toBeInTheDocument();
      expect(screen.queryByText("Root hidden by search")).not.toBeInTheDocument();
    });
    expect(screen.getByText("1 of 2")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Expand .* subagents/ })).not.toBeInTheDocument();
  });
});
