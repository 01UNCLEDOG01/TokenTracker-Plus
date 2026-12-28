import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { copy, setCopyLocale } from "../../../lib/copy";
import { DE_LOCALE, EN_LOCALE, JA_LOCALE, KO_LOCALE, ZH_CN_LOCALE, ZH_TW_LOCALE } from "../../../lib/locale";
import { UsageLimitsPanel } from "./UsageLimitsPanel.jsx";

// The credential POSTs are local mutations: the loopback server rejects them
// without the per-process token, so the panel asks this helper for it. Stub the
// helper (not /api/local-auth) so the fetch mocks stay about one request.
vi.mock("../../../lib/local-api-auth", () => ({
  getLocalApiAuthHeaders: async () => ({ "x-tokentracker-local-auth": "test-token" }),
  clearLocalApiAuthToken: () => {},
}));

function formatExpiry(iso) {
  return new Intl.DateTimeFormat(EN_LOCALE, {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(new Date(iso));
}

function formatAmount(value) {
  return new Intl.NumberFormat(undefined, {
    minimumFractionDigits: 0,
    maximumFractionDigits: value >= 100 ? 0 : 2,
  }).format(value);
}

function unmountPanel() {
  cleanup();
}

function credit(granted_at, expires_at) {
  return { status: "available", reset_type: "weekly", granted_at, expires_at };
}

let getContextSpy;

beforeEach(() => {
  getContextSpy = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
    font: "",
    measureText: (text) => ({ width: String(text).length * 6 }),
  });
});

afterEach(() => {
  getContextSpy?.mockRestore();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("UsageLimitsPanel", () => {
  afterEach(() => {
    setCopyLocale(EN_LOCALE);
  });

  it("keeps the Gemini brand and labels desktop windows by duration", () => {
    setCopyLocale(EN_LOCALE);
    render(<UsageLimitsPanel
      order={["gemini"]}
      gemini={{
        configured: true,
        plan_label: "Pro",
        account_plan: "Pro",
        source: "gemini-desktop-uia",
        primary_window: { used_percent: 20, reset_at: "2026-11-25T21:55:00.000Z" },
        secondary_window: { used_percent: 21, reset_at: "2026-11-28T13:55:00.000Z" },
      }}
    />);
    expect(screen.getByRole("button", { name: /^Gemini(?! Pro)/ })).toBeInTheDocument();
    expect(screen.queryByText("Gemini Pro")).not.toBeInTheDocument();
    expect(screen.getByText("5h")).toBeInTheDocument();
    expect(screen.getByText("7d")).toBeInTheDocument();
    expect(screen.getByText("UIA")).toBeInTheDocument();
    expect(screen.queryByText("Flash")).not.toBeInTheDocument();
  });

  it("marks a Gemini desktop cache fallback as stale instead of live", () => {
    setCopyLocale(EN_LOCALE);
    render(<UsageLimitsPanel
      order={["gemini"]}
      gemini={{
        configured: true,
        source: "gemini-desktop-cache",
        stale: true,
        cached_at: "2026-11-25T17:00:00.000Z",
        provenance: { source: "gemini-desktop-cache", confidence: "observed", stale: true, captured_at: "2026-11-25T17:00:00.000Z" },
        primary_window: { used_percent: 20 },
        secondary_window: { used_percent: 21 },
      }}
    />);
    expect(screen.getByText(/stale/i)).toBeInTheDocument();
    expect(screen.queryByText("UIA")).not.toBeInTheDocument();
  });

  it("labels the Gemini web GraphQL source as an API read", () => {
    setCopyLocale(EN_LOCALE);
    render(<UsageLimitsPanel
      order={["gemini"]}
      gemini={{
        configured: true,
        source: "gemini-web-graphql",
        primary_window: { used_percent: 20 },
        secondary_window: { used_percent: 21 },
      }}
    />);
    expect(screen.getByRole("button", { name: /^Gemini(?! Pro)/ })).toBeInTheDocument();
    expect(screen.getByText("API")).toBeInTheDocument();
    expect(screen.getByText("5h")).toBeInTheDocument();
    expect(screen.getByText("7d")).toBeInTheDocument();
  });

  it("saves a Gemini web cookie through the authenticated local endpoint", async () => {
    setCopyLocale(EN_LOCALE);
    const fetchMock = vi.fn(async (url) => (
      url === "/functions/tokentracker-gemini-web-cookie"
        ? { ok: true, status: 200, json: async () => ({ saved: true }) }
        : { ok: true, status: 200, json: async () => ({ limitRows: [] }) }
    ));
    vi.stubGlobal("fetch", fetchMock);
    render(<UsageLimitsPanel order={["gemini"]} gemini={{ configured: false }} />);
    const input = screen.getByLabelText("Paste Cookie header from gemini.google.com/usage");
    fireEvent.change(input, { target: { value: "SID=abc; NID=def" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      "/functions/tokentracker-gemini-web-cookie",
      expect.objectContaining({ method: "POST", body: JSON.stringify({ cookie: "SID=abc; NID=def" }) }),
    ));
    await waitFor(() => expect(input).toHaveValue(""));
  });

  it("retains model-scoped labels for the legacy Gemini CLI payload", () => {
    setCopyLocale(EN_LOCALE);
    render(<UsageLimitsPanel
      order={["gemini"]}
      gemini={{
        configured: true,
        primary_window: { used_percent: 20 },
        secondary_window: { used_percent: 21 },
        tertiary_window: { used_percent: 10 },
      }}
    />);
    expect(screen.getByText("Pro")).toBeInTheDocument();
    expect(screen.getByText("Flash")).toBeInTheDocument();
    expect(screen.getByText("Lite")).toBeInTheDocument();
  });

  it("shows one WorkBuddy row with exact credit amounts on hover and keyboard expansion in Chinese", async () => {
    setCopyLocale(ZH_CN_LOCALE);
    render(<UsageLimitsPanel order={["workbuddy", "workbuddyAi"]}
      displayMode="remaining"
      workbuddy={{ configured: true, plan_label: "Free", primary_window: {
        used_percent: 50.586, used_credits: 252.92999996, limit_credits: 500, remaining_credits: 247.07000004,
      } }}
    />);
    // Fork: two editions, two cards. The fixture only carries CN data, so
    // the AI card renders its header with no windows rather than folding
    // into the CN row.
    expect(screen.getByRole("button", { name: /^WorkBuddy Free/ })).toBeInTheDocument();
    expect(screen.getByText("WorkBuddy AI")).toBeInTheDocument();
    expect(screen.getByRole("tooltip")).toHaveTextContent("已用 252.93 / 500 点额度 · 剩余 247.07");
    expect(screen.getByText("49%")).toBeInTheDocument();
    expect(screen.queryByText(/体验版/)).not.toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole("button", { name: /^WorkBuddy Free/ }), { key: "Enter" });
    // 展开也不再重复这段文字：它只在进度条的悬浮提示里。
    await waitFor(() => expect(screen.queryByText("已用 252.93 / 500 点额度 · 剩余 247.07")).toBeNull());
  });

  it("renders both editions as separate cards with plan and reward windows", () => {
    setCopyLocale(EN_LOCALE);
    render(<UsageLimitsPanel
      order={["workbuddy", "workbuddyAi"]}
      workbuddy={{ configured: true, plan_label: "Free", primary_window: { used_percent: 100, used_credits: 500, limit_credits: 500, remaining_credits: 0 },
        reward_window: { used_percent: 25, used_credits: 12, limit_credits: 48, remaining_credits: 36, reset_at: "2030-11-01T00:00:00Z" } }}
      workbuddyAi={{ configured: true, plan_label: "Pro-Trial", primary_window: { used_percent: 20, used_credits: 10, limit_credits: 50, remaining_credits: 40 } }}
    />);
    expect(screen.getByRole("button", { name: /^WorkBuddy Free/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^WorkBuddy AI Pro-Trial/ })).toBeInTheDocument();
    expect(screen.getByText("100%")).toBeInTheDocument();
    expect(screen.getByText("20%")).toBeInTheDocument();
    // The reward pool renders as its own window row on the CN card only.
    expect(screen.getByText("Reward credits")).toBeInTheDocument();
    expect(screen.getByText("25%")).toBeInTheDocument();
  });

  it("keeps the international English plan name in the single WorkBuddy row", () => {
    render(<UsageLimitsPanel workbuddy={{ configured: true, plan_label: "Pro-Trial", primary_window: { used_percent: 20 } }} />);
    expect(screen.getByRole("button", { name: /^WorkBuddy Pro-Trial/ })).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: /^WorkBuddy/ })).toHaveLength(1);
  });

  it("shows one green account summary for Trae and no grant list", () => {
    render(
      <UsageLimitsPanel
        order={["trae"]}
        trae={{
          configured: true,
          trae_available_points: 1835.48,
          trae_total_points: 3950,
          trae_used_points: 2114.52,
          trae_nearest_points: 35.48,
          trae_nearest_expire_at: "2030-11-04T17:45:01.000Z",
          trae_grants: [
            { name: "签到奖励", remain: 35.48, total: 100, expire_at: "2030-11-04T17:45:01.000Z" },
            { name: "签到奖励", remain: 100, total: 100, expire_at: "2030-11-05T17:45:01.000Z" },
          ],
        }}
      />,
    );

    // 余额 / 总额 / 已用 / 最近到期都只在进度条的悬浮提示里，卡片上不再写一遍。
    expect(screen.queryByText(copy("limits.label.trae_balance", { credits: "1,835.48" }))).toBeNull();
    expect(screen.queryByText(copy("limits.label.trae_usage", {
      total: "3,950", used: "2,114.52",
    }))).toBeNull();
    // Default (used) mode: 1,835.48 of 3,950 left -> 53.5% used, still green.
    expect(screen.getByText("54%")).toBeInTheDocument();
    const greenBars = document.querySelectorAll(".bg-emerald-500");
    expect(greenBars).toHaveLength(1);
    expect(greenBars[0].getAttribute("style")).toContain("53.5");
    const trackTitle = greenBars[0].closest(".group").querySelector('[role="tooltip"]').textContent;
    expect(trackTitle).toContain("1,835.48");
    expect(trackTitle).toContain("3,950");
    expect(trackTitle).toContain("2,114.52");
    expect(trackTitle).toContain("35.48");
    // The per-grant array is data only; listing it was the previous design.
    expect(screen.queryByText("签到奖励")).not.toBeInTheDocument();
    expect(screen.queryByText("每月登录赠送")).not.toBeInTheDocument();
  });

  it("reads a spent wallet as 100% red in used mode instead of 0% green", () => {
    render(
      <UsageLimitsPanel
        order={["trae", "agentRouter"]}
        displayMode="used"
        trae={{
          configured: true,
          trae_available_points: 0,
          trae_total_points: 2900,
          trae_used_points: 2900,
        }}
        agentRouter={{
          configured: true,
          agentrouter_balance_usd: 49.77907,
          agentrouter_used_usd: 2375.22093,
        }}
      />,
    );
    // Trae: 0 of 2,900 left -> the used bar must read 100% in red.
    expect(screen.getByText("100%")).toBeInTheDocument();
    const redBar = document.querySelector(".bg-red-500");
    expect(redBar).not.toBeNull();
    expect(redBar.getAttribute("style")).toContain("100%");
    // AgentRouter: $49.78 of $2,425 left -> 98% used, red too.
    expect(screen.getByText("98%")).toBeInTheDocument();
    expect(document.querySelectorAll(".bg-red-500")).toHaveLength(2);
    expect(document.querySelectorAll(".bg-emerald-500")).toHaveLength(0);
  });

  it("reads nearly spent wallets amber in used mode", () => {
    render(
      <UsageLimitsPanel
        order={["traeMain", "codearts"]}
        displayMode="used"
        traeMain={{
          configured: true,
          trae_available_points: 679,
          trae_total_points: 3600,
          trae_used_points: 2921.39,
        }}
        codearts={{
          configured: true,
          codearts_available_credits: 2143.2,
          codearts_package: { remaining: 2143.2, total: 14600 },
        }}
      />,
    );
    // Trae main: 679/3600 left -> 81% used, amber; CodeArts: 2143.2/14600 -> 85%, amber.
    expect(screen.getByText("81%")).toBeInTheDocument();
    expect(screen.getByText("85%")).toBeInTheDocument();
    const ambers = document.querySelectorAll(".bg-amber-500");
    expect(ambers).toHaveLength(2);
    expect(ambers[0].getAttribute("style")).toContain("81.1");
  });

  it("mirrors wallet colors in remaining mode: 19% left reads amber, not green", () => {
    render(
      <UsageLimitsPanel
        order={["traeMain"]}
        displayMode="remaining"
        traeMain={{
          configured: true,
          trae_available_points: 679,
          trae_total_points: 3600,
          trae_used_points: 2921.39,
        }}
      />,
    );
    // Remaining orientation shows the 19% share, but 19% left is amber under
    // the mirrored thresholds — a reassuring green here hid real exhaustion.
    expect(screen.getByText("19%")).toBeInTheDocument();
    expect(document.querySelector(".bg-amber-500")).not.toBeNull();
    expect(document.querySelector(".bg-emerald-500")).toBeNull();
  });

  it("renders the raccoon daily bar mode-aware instead of a balance-only line", () => {
    const raccoonPayload = {
      configured: true,
      raccoon_wallets: [{ type: "daily_points", name: "每日积分", balance: 2100 }],
      raccoon_available_credits: 9516,
      raccoon_unit: "积分",
      raccoon_daily_usage: {
        date: "2026-11-09",
        grant_points: 300,
        used_points: 270,
        daily_balance: 2100,
        source: "office-raccoon-desktop",
        captured_at: "2026-11-09T16:30:00.000Z",
      },
      // reset_at omitted: the pace marker has its own suite (pace.test.js).
      raccoon_daily_usage_window: {
        kind: "daily",
        used: 270,
        limit: 300,
        remaining: 30,
        used_credits: 270,
        limit_credits: 300,
        remaining_credits: 30,
        unit: "points",
        used_percent: 90,
        limit_window_seconds: 86400,
      },
    };
    render(<UsageLimitsPanel order={["raccoon"]} displayMode="used" raccoon={raccoonPayload} />);
    // Used mode: 270 of 300 spent -> 90% red, not a green balance-only card.
    expect(screen.getByText("90%")).toBeInTheDocument();
    const reds = document.querySelectorAll(".bg-red-500");
    expect(reds).toHaveLength(1);
    const tooltip = reds[0].closest(".group").querySelector('[role="tooltip"]').textContent;
    expect(tooltip).toContain("270");
    expect(tooltip).toContain("300");
    // The wallet balances keep rendering as the status line under the bar.
    expect(screen.getByText(/2,100/)).toBeInTheDocument();
  });

  it("mirrors the raccoon daily bar in remaining mode: 10% left reads red", () => {
    render(
      <UsageLimitsPanel
        order={["raccoon"]}
        displayMode="remaining"
        raccoon={{
          configured: true,
          raccoon_wallets: [{ type: "daily_points", name: "每日积分", balance: 2100 }],
          raccoon_available_credits: 9516,
          raccoon_unit: "积分",
          raccoon_daily_usage_window: {
            kind: "daily",
            used: 270,
            limit: 300,
            remaining: 30,
            used_credits: 270,
            limit_credits: 300,
            remaining_credits: 30,
            unit: "points",
            used_percent: 90,
            limit_window_seconds: 86400,
          },
        }}
      />,
    );
    // Remaining orientation shows the 10% share, but 10% left is red under the
    // mirrored thresholds.
    expect(screen.getByText("10%")).toBeInTheDocument();
    expect(document.querySelector(".bg-red-500")).not.toBeNull();
    expect(document.querySelector(".bg-emerald-500")).toBeNull();
  });

  it("renders Qoder's three credit pools instead of one summed bar", () => {
    render(
      <UsageLimitsPanel
        order={["qoder"]}
        qoder={{
          configured: true,
          primary_window: { used_percent: 52, used_credits: 2060, limit_credits: 4000, remaining_credits: 1940 },
          pools: [
            { key: "plan", used: 0, limit: 0, remaining: 0, percent: 0, unit: "credits", expires_at: null },
            { key: "resourcePackage", used: 2000, limit: 2000, remaining: 0, percent: 100, unit: "credits", expires_at: null },
            { key: "dedicated", used: 60, limit: 2000, remaining: 1940, percent: 4, unit: "credits", expires_at: "2026-10-29T00:00:00.000Z" },
          ],
        }}
      />,
    );

    // 0/0 的套餐内不画空条，剩下的两池各占一行。
    expect(screen.getByText(copy("limits.label.qoder_pool_resource"))).toBeInTheDocument();
    expect(screen.getByText(copy("limits.label.qoder_pool_dedicated"))).toBeInTheDocument();
    expect(screen.queryByText(copy("limits.label.qoder_pool_plan"))).toBeNull();
    expect(screen.getByText("100%")).toBeInTheDocument();
    expect(screen.getByText("4%")).toBeInTheDocument();
    expect(screen.queryByText("52%")).toBeNull();
  });

  it("keeps Start grants collapsed inside the Pro row and expands them independently", () => {
    render(
      <UsageLimitsPanel
        order={["zcode"]}
        displayMode="remaining"
        zcode={{
          configured: true, plan_label: "Pro", plan_kind: "coding-plan",
          primary_window: { used_percent: 2 },
          secondary_window: { used_percent: 30 },
          tertiary_window: { used_percent: 15 },
          start_plan: {
            configured: true, plan_label: "Start",
            buckets: [{
              label: "GLM-5.3-Flash · ZCode Trust Build", plan_name: "ZCode Trust Build", period: "one_time",
              remaining_units: 100000000, total_units: 100000000,
              window: { used_percent: 0, reset_at: "2030-10-07T16:00:00.000Z" },
            }],
          },
        }}
      />,
    );
    const main = screen.getByRole("button", { name: /^ZCode Pro/ });
    const grants = screen.getByRole("button", { name: "ZCode Trust Build" });
    expect(grants).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("GLM-5.3-Flash · ZCode Trust Build")).not.toBeInTheDocument();
    expect(screen.getByText("98%")).toBeInTheDocument();

    fireEvent.click(grants);
    expect(grants).toHaveAttribute("aria-expanded", "true");
    expect(main).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByText("GLM-5.3-Flash · ZCode Trust Build")).toBeInTheDocument();
    expect(screen.getByText("100%")).toBeInTheDocument();
    expect(screen.getByText(copy("limits.zcode.grant_amount", { remaining: "100,000,000", total: "100,000,000" }))).toBeInTheDocument();
    expect(main.parentElement).toHaveTextContent(copy("limits.hover.expires_at", { time: formatExpiry("2030-10-07T16:00:00.000Z") }));
    fireEvent.click(screen.getByText("GLM-5.3-Flash · ZCode Trust Build"));
    expect(main).toHaveAttribute("aria-expanded", "false");
    fireEvent.keyDown(grants, { key: "Enter" });
    expect(main).toHaveAttribute("aria-expanded", "false");

    fireEvent.click(main);
    expect(main).toHaveAttribute("aria-expanded", "true");
    expect(grants).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(grants);
    expect(main).toHaveAttribute("aria-expanded", "true");
    expect(screen.queryByText("GLM-5.3-Flash · ZCode Trust Build")).not.toBeInTheDocument();
    expect(screen.getByText("98%")).toBeInTheDocument();
  });

  it("shows separate usable 5h and weekly reset counts with their earliest expiries", () => {
    render(<UsageLimitsPanel order={["zcode"]} zcode={{
      configured: true, plan_label: "Pro", plan_kind: "coding-plan",
      primary_window: { used_percent: 2 },
      reset_credits: {
        five_hour: [
          { expires_at: "2030-10-19T10:00:00Z" }, { expires_at: "2030-10-18T10:00:00Z" },
          { expires_at: "2000-01-01T00:00:00Z" },
        ],
        weekly: [{ expires_at: "2030-10-20T09:00:00Z" }],
      },
    }} />);
    expect(screen.getByText(copy("limits.zcode.reset_bank.title"))).toBeInTheDocument();
    expect(screen.getByText(copy("limits.zcode.reset_bank.count", { count: 2 }))).toBeInTheDocument();
    expect(screen.getByText(copy("limits.zcode.reset_bank.count", { count: 1 }))).toBeInTheDocument();
    expect(screen.getByText(copy("limits.zcode.reset_bank.earliest", {
      time: formatExpiry("2030-10-18T10:00:00Z"),
    }))).toBeInTheDocument();
    expect(screen.getByText(copy("limits.zcode.reset_bank.earliest", {
      time: formatExpiry("2030-10-20T09:00:00Z"),
    }))).toBeInTheDocument();
    expect(screen.getByText("2%")).toBeInTheDocument();
  });

  it("keeps reset inventory failures separate from normal Pro quota bars", () => {
    render(<UsageLimitsPanel order={["zcode"]} zcode={{
      configured: true, plan_label: "Pro", plan_kind: "coding-plan",
      primary_window: { used_percent: 2 },
      reset_credits: { error: "Reset status unavailable" },
    }} />);
    expect(screen.getByText("2%")).toBeInTheDocument();
    expect(screen.getByText(/Reset status unavailable/)).toBeInTheDocument();
    expect(screen.queryByText(copy("limits.zcode.reset_bank.count", { count: 0 }))).not.toBeInTheDocument();
  });

  it("hides the whole zcode reset bank when every card has expired", () => {
    render(<UsageLimitsPanel order={["zcode"]} zcode={{
      configured: true, plan_label: "Pro", plan_kind: "coding-plan",
      reset_credits: {
        five_hour: [{ expires_at: "2000-01-01T00:00:00Z" }],
        weekly: [{ expires_at: "2000-01-02T00:00:00Z" }],
      },
    }} />);
    expect(screen.queryByText(copy("limits.zcode.reset_bank.title"))).not.toBeInTheDocument();
    // A spent bank passes a real null through, so the no-data placeholder renders.
    expect(screen.getByText(copy("limits.status.no_data"))).toBeInTheDocument();
  });

  it("keeps a live weekly window visible while expired siblings drop out", () => {
    render(<UsageLimitsPanel order={["zcode"]} zcode={{
      configured: true, plan_label: "Pro", plan_kind: "coding-plan",
      primary_window: { used_percent: 2 },
      reset_credits: {
        five_hour: [{ expires_at: "2000-01-01T00:00:00Z" }],
        weekly: [
          { expires_at: "2030-10-20T09:00:00Z" },
          { expires_at: "2000-01-02T00:00:00Z" },
        ],
      },
    }} />);
    expect(screen.getByText(copy("limits.zcode.reset_bank.title"))).toBeInTheDocument();
    expect(screen.getByText(copy("limits.zcode.reset_bank.count", { count: 1 }))).toBeInTheDocument();
    expect(screen.queryByText(copy("limits.zcode.reset_bank.count", { count: 0 }))).not.toBeInTheDocument();
  });

  it("shows provider status rows instead of hiding configured providers with errors", () => {
    render(
      <UsageLimitsPanel
        claude={{ configured: true, error: "Claude API returned 403" }}
        codex={{ configured: false }}
        cursor={{
          configured: true,
          error: null,
          primary_window: { used_percent: 50, reset_at: "2026-05-10T10:39:54.000Z" },
        }}
        order={["claude", "codex", "cursor"]}
      />,
    );

    expect(screen.getByText("Claude")).toBeInTheDocument();
    expect(screen.getByText("Codex")).toBeInTheDocument();
    expect(screen.getByText(copy("limits.provider.cursor"))).toBeInTheDocument();
    expect(screen.getByText(/Claude API returned 403/)).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("Claude API returned 403");
    expect(screen.getByText("Not connected")).toBeInTheDocument();
    expect(screen.getByText("Plan")).toBeInTheDocument();
  });

  it("renders Claude model-scoped weekly windows with their server-provided labels", () => {
    render(
      <UsageLimitsPanel
        claude={{
          configured: true,
          error: null,
          five_hour: { utilization: 42, resets_at: "2026-07-02T05:29:59.000Z" },
          seven_day: { utilization: 5, resets_at: "2026-07-05T14:59:59.000Z" },
          seven_day_opus: null,
          weekly_scoped: [
            { label: "Fable", utilization: 8, resets_at: "2026-07-05T14:59:59.000Z" },
          ],
        }}
        order={["claude"]}
      />,
    );

    expect(screen.getByText("Claude")).toBeInTheDocument();
    expect(screen.getByText("Fable")).toBeInTheDocument();
    expect(screen.getByText("8%")).toBeInTheDocument();
  });

  it("renders Kimi quota windows and not-connected state", () => {
    const { rerender } = render(
      <UsageLimitsPanel
        kimi={{
          configured: true,
          error: null,
          parallel_limit: 20,
          primary_window: { used_percent: 64, reset_at: "2026-05-04T06:02:56.054Z" },
          secondary_window: { used_percent: 4, reset_at: "2026-05-02T05:02:56.054Z" },
          tertiary_window: { used_percent: 1, reset_at: null },
        }}
        order={["kimi"]}
      />,
    );

    expect(screen.getByText("Kimi")).toBeInTheDocument();
    expect(screen.getByText("Weekly")).toBeInTheDocument();
    expect(screen.getByText("5h")).toBeInTheDocument();
    expect(screen.getByText("Total")).toBeInTheDocument();
    expect(screen.getByText("Parallel: 20")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: /Usage Limits\s*·\s*Used/ })).toBeInTheDocument();
    expect(screen.getByText("64%")).toBeInTheDocument();
    expect(screen.getByText("4%")).toBeInTheDocument();
    expect(screen.getByText("1%")).toBeInTheDocument();

    rerender(<UsageLimitsPanel kimi={{ configured: false }} order={["kimi"]} />);

    expect(screen.getByText("Kimi")).toBeInTheDocument();
    expect(screen.getByText("Not connected")).toBeInTheDocument();
  });

  it("shows Kiro credits observed from local usage_summary records", () => {
    const { rerender } = render(
      <UsageLimitsPanel
        kiro={{
          configured: true,
          error: null,
          tracked_credits: 1796.45,
          tracked_credit_records: 193,
          tracked_credit_sessions: 19,
          primary_window: { used_percent: 25, reset_at: "2026-08-01T00:00:00.000Z" },
        }}
        order={["kiro"]}
      />,
    );

    expect(screen.getByText("Kiro")).toBeInTheDocument();
    expect(
      screen.getByText(
        copy("limits.label.kiro_tracked_credits", {
          credits: "1,796.45",
          count: 193,
        }),
      ),
    ).toBeInTheDocument();

    rerender(
      <UsageLimitsPanel
        kiro={{
          configured: true,
          error: "Kiro CLI timed out.",
          tracked_credits: 1796.45,
          tracked_credit_records: 193,
          tracked_credit_sessions: 19,
        }}
        order={["kiro"]}
      />,
    );
    expect(screen.getByText(/Kiro CLI timed out/)).toBeInTheDocument();
    expect(
      screen.getByText(
        copy("limits.label.kiro_tracked_credits", {
          credits: "1,796.45",
          count: 193,
        }),
      ),
    ).toBeInTheDocument();
  });

  it("renders OpenCode Go 5h / Weekly / Monthly windows", () => {
    const { rerender } = render(
      <UsageLimitsPanel
        opencodeGo={{
          configured: true,
          error: null,
          primary_window: { used_percent: 12, reset_at: "2026-06-24T20:00:00.000Z" },
          secondary_window: { used_percent: 30, reset_at: "2026-06-28T00:00:00.000Z" },
          tertiary_window: { used_percent: 60, reset_at: "2026-07-01T00:00:00.000Z" },
        }}
        order={["opencodeGo"]}
      />,
    );

    // Brand name only — no plan_label suffix to avoid "OpenCode Go Go".
    expect(screen.getByText("OpenCode Go")).toBeInTheDocument();
    expect(screen.getByText("5h")).toBeInTheDocument();
    expect(screen.getByText("Weekly")).toBeInTheDocument();
    expect(screen.getByText("Monthly")).toBeInTheDocument();
    expect(screen.getByText("12%")).toBeInTheDocument();
    expect(screen.getByText("30%")).toBeInTheDocument();
    expect(screen.getByText("60%")).toBeInTheDocument();

    // Not-configured fallback.
    rerender(<UsageLimitsPanel opencodeGo={{ configured: false }} order={["opencodeGo"]} />);
    expect(screen.getByText("OpenCode Go")).toBeInTheDocument();
    expect(screen.getByText("Not connected")).toBeInTheDocument();

    // Setup hint teaches the official API key flow (follow-up to the closed
    // PR about OpenCode Go direct fill). The key is pasted into the card and
    // saved locally — the command line is only the optional second path.
    expect(screen.getByText("Connect OpenCode Go")).toBeInTheDocument();
    expect(screen.getByText(/Sign in at opencode.ai and subscribe to Go\./)).toBeInTheDocument();
    expect(screen.getByText(/Create and copy an API key in the console\./)).toBeInTheDocument();
    expect(screen.getByText(/Paste the key here/)).toBeInTheDocument();
    expect(screen.getByLabelText(/paste api key/i)).toBeInTheDocument();
    expect(screen.getByText(/Or set it from a terminal/)).toBeInTheDocument();
  });

  it("cancels the OpenCode Go copied hint when its card unmounts", async () => {
    vi.useFakeTimers();
    const schedule = vi.spyOn(globalThis, "setTimeout");
    const cancel = vi.spyOn(globalThis, "clearTimeout");
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText: vi.fn().mockResolvedValue(undefined) } });
    try {
      const { unmount } = render(<UsageLimitsPanel opencodeGo={{ configured: false }} order={["opencodeGo"]} />);
      fireEvent.click(screen.getByRole("button", { name: "Copy" }));
      await act(async () => { await Promise.resolve(); });
      expect(screen.getByRole("button", { name: "Copied" })).toBeInTheDocument();
      const timerIndex = schedule.mock.calls.findIndex((args) => args[1] === 1600);
      expect(timerIndex).toBeGreaterThanOrEqual(0);
      const copiedTimer = schedule.mock.results[timerIndex].value;
      unmount();
      expect(cancel).toHaveBeenCalledWith(copiedTimer);
    } finally { schedule.mockRestore(); cancel.mockRestore(); vi.useRealTimers(); vi.unstubAllGlobals(); }
  });

  it("copies an API-key setup snippet without sending the key anywhere", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });

    render(<UsageLimitsPanel opencodeGo={{ configured: false }} order={["opencodeGo"]} />);

    await fireEvent.click(screen.getByRole("button", { name: "Copy" }));

    await vi.waitFor(() => {
      expect(writeText).toHaveBeenCalledTimes(1);
    });
    const snippet = writeText.mock.calls[0][0];
    // jsdom reports neither Windows nor Linux, so this is the macOS branch:
    // launchctl is what a GUI app actually reads. It is a template only — the
    // placeholder is never a real key and nothing is sent anywhere.
    expect(snippet).toContain('launchctl setenv OPENCODE_GO_API_KEY "sk-..."');
    expect(snippet).not.toMatch(/sk-[A-Za-z0-9]{20,}/);
    expect(screen.getByRole("button", { name: "Copied" })).toBeInTheDocument();
  });

  it("copies a Windows setx line on Windows instead of the macOS launchctl line", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", {
      ...navigator,
      userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) TokenTracker",
      clipboard: { writeText },
    });

    render(<UsageLimitsPanel opencodeGo={{ configured: false }} order={["opencodeGo"]} />);

    await fireEvent.click(screen.getByRole("button", { name: "Copy" }));
    await vi.waitFor(() => {
      expect(writeText).toHaveBeenCalledTimes(1);
    });
    const snippet = writeText.mock.calls[0][0];
    expect(snippet).toBe('setx OPENCODE_GO_API_KEY "sk-..."');
    expect(snippet).not.toContain("launchctl");
    vi.unstubAllGlobals();
  });

  it("renders Command Code 5h / Weekly / Monthly windows with the plan tier", () => {
    render(
      <UsageLimitsPanel
        commandCode={{
          configured: true,
          error: null,
          plan_label: "GOAT",
          primary_window: {
            used_percent: 32,
            reset_at: "2026-09-06T20:00:00.000Z",
          },
          secondary_window: {
            used_percent: 41,
            reset_at: "2026-09-13T00:00:00.000Z",
          },
          tertiary_window: {
            used_percent: 38.5,
            reset_at: "2026-10-09T15:50:11.000Z",
            used_credits: 26.98,
            limit_credits: 70,
            remaining_credits: 43.02,
            unit: "credits",
          },
        }}
        order={["commandCode"]}
      />,
    );

    expect(screen.getByText("Command Code GOAT")).toBeInTheDocument();
    expect(screen.getByText("5h")).toBeInTheDocument();
    expect(screen.getByText("Weekly")).toBeInTheDocument();
    const monthlyRow = screen.getByText("Monthly").closest("div");
    expect(within(monthlyRow).getByText("39%")).toBeInTheDocument();
    expect(within(monthlyRow).getByRole("tooltip")).toHaveTextContent(
      /26\.98 \/ 70 credits used · 43\.02 left/,
    );
    expect(screen.getByText("32%")).toBeInTheDocument();
    expect(screen.getByText("41%")).toBeInTheDocument();
  });

  it("shows the two-option Command Code setup hint when not connected", () => {
    render(
      <UsageLimitsPanel commandCode={{ configured: false }} order={["commandCode"]} />,
    );

    expect(screen.getByText("Command Code")).toBeInTheDocument();
    expect(screen.getByText("Not connected")).toBeInTheDocument();
    expect(screen.getByText("Connect Command Code")).toBeInTheDocument();
    expect(screen.getByText("cmd login")).toBeInTheDocument();
    expect(screen.getByText(/COMMAND_CODE_API_KEY/)).toBeInTheDocument();
  });

  it("copies the Command Code API-key snippet without sending the key anywhere", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });

    render(<UsageLimitsPanel commandCode={{ configured: false }} order={["commandCode"]} />);

    await fireEvent.click(screen.getByRole("button", { name: "Copy" }));

    await vi.waitFor(() => {
      expect(writeText).toHaveBeenCalledTimes(1);
    });
    const snippet = writeText.mock.calls[0][0];
    // The snippet reads the key interactively (`read -r -s`) so it never lands
    // in shell history, then exports it for both the shell profile path and
    // the macOS app (launchctl) path. It is a template only: no real key.
    expect(snippet).toContain("read -r -s COMMAND_CODE_API_KEY");
    expect(snippet).toContain("export COMMAND_CODE_API_KEY");
    expect(snippet).toContain('launchctl setenv COMMAND_CODE_API_KEY "$COMMAND_CODE_API_KEY"');
    expect(snippet).not.toMatch(/sk-/);
    expect(screen.getByRole("button", { name: "Copied" })).toBeInTheDocument();
  });

  it("uses Command Code's Windows binary and PowerShell setup", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)", clipboard: { writeText } });
    render(<UsageLimitsPanel commandCode={{ configured: false }} order={["commandCode"]} />);
    expect(screen.getByText("cmdc auth login")).toBeInTheDocument();
    await fireEvent.click(screen.getByRole("button", { name: "Copy" }));
    expect(writeText.mock.calls[0][0]).toContain("Read-Host -AsSecureString\n");
    expect(writeText.mock.calls[0][0]).toContain("SetEnvironmentVariable");
    expect(writeText.mock.calls[0][0]).not.toMatch(/launchctl|read -r/);
  });

  it("omits macOS launchctl from the Command Code Linux setup", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0 (X11; Linux x86_64)", clipboard: { writeText } });
    render(<UsageLimitsPanel commandCode={{ configured: false }} order={["commandCode"]} />);
    expect(screen.getByText("cmd login")).toBeInTheDocument();
    await fireEvent.click(screen.getByRole("button", { name: "Copy" }));
    expect(writeText.mock.calls[0][0]).toContain("export COMMAND_CODE_API_KEY");
    expect(writeText.mock.calls[0][0]).not.toContain("launchctl");
  });

  it("does not describe a pace marker when the provider cannot render one (issue 445)", () => {
    render(
      <UsageLimitsPanel
        opencodeGo={{
          configured: true,
          error: null,
          primary_window: { used_percent: 12, reset_at: "2026-08-12T20:00:00.000Z" },
          secondary_window: { used_percent: 30, reset_at: "2026-08-16T00:00:00.000Z" },
          tertiary_window: { used_percent: 60, reset_at: "2026-09-01T00:00:00.000Z" },
        }}
        order={["opencodeGo"]}
      />,
    );

    const group = screen.getByText("OpenCode Go").closest("[role='button']");
    expect(group).not.toBeNull();
    fireEvent.click(group);

    expect(within(group).queryByText(copy("limits.explain.body"))).not.toBeInTheDocument();
  });

  it("renders Cursor pace markers from the exact billing-cycle duration (issue 445)", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-20T03:32:21.000Z"));
    render(
      <UsageLimitsPanel
        cursor={{
          configured: true,
          error: null,
          primary_window: {
            used_percent: 42.4,
            reset_at: "2026-09-04T03:32:21.000Z",
            limit_window_seconds: 31 * 24 * 60 * 60,
          },
          quaternary_window: {
            used_percent: 0,
            reset_at: "2026-08-31T10:37:44.547Z",
            limit_window_seconds: 407741,
          },
        }}
        order={["cursor"]}
      />,
    );

    const group = screen.getByText(copy("limits.provider.cursor")).closest("[role='button']");
    expect(group).not.toBeNull();
    expect(within(group).getByText(copy("limits.label.cursor_grok_bot"))).toBeInTheDocument();
    expect(within(group).getByText("0%")).toBeInTheDocument();
    expect(group.querySelectorAll("div.absolute.top-0.h-full")).toHaveLength(2);
    fireEvent.click(group);
    expect(within(group).getByText(copy("limits.explain.body"))).toBeInTheDocument();
  });

  it("shows Grok's weekly pace marker below 5% usage in remaining mode", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-25T00:00:00.000Z"));
    const grok = {
      configured: true,
      error: null,
      period_type: "weekly",
      primary_window: { used_percent: 3, reset_at: "2026-10-01T00:00:00.000Z" },
    };
    const { rerender } = render(createElement(UsageLimitsPanel, {
      grok,
      order: ["grok"],
      displayMode: "remaining",
    }));

    const group = screen.getByText(copy("limits.provider.grok")).closest("[role='button']");
    // The pool row follows the selected display mode (upstream PR 904): the
    // headline is the remaining share, and the pace marker flips orientation.
    expect(within(group).getByText("97%")).toBeInTheDocument();
    const markers = group.querySelectorAll("div.absolute.top-0.h-full");
    expect(markers).toHaveLength(2);
    expect(markers[1].style.left).toContain("85.714");
    fireEvent.click(group);
    expect(within(group).getByText(copy("limits.explain.body_remaining"))).toBeInTheDocument();

    rerender(createElement(UsageLimitsPanel, {
      grok: { ...grok, primary_window: { ...grok.primary_window, used_percent: 0 } },
      order: ["grok"],
      displayMode: "remaining",
    }));
    expect(group.querySelectorAll("div.absolute.top-0.h-full")).toHaveLength(0);
  });

  it("shows Grok's whole pool collapsed and keeps product shares legend-only in remaining mode", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-25T00:00:00.000Z"));
    const resetAt = "2026-10-01T00:00:00.000Z";
    render(createElement(UsageLimitsPanel, {
      grok: {
        configured: true,
        error: null,
        period_type: "weekly",
        primary_window: { used_percent: 62, reset_at: resetAt },
        products: [
          { product: "GrokBuild", label: "Grok Build", window: { used_percent: 45, reset_at: resetAt } },
          { product: "GrokChat", label: "Chat", window: { used_percent: 13, reset_at: resetAt } },
          { product: "GrokVoice", label: "Voice", window: { used_percent: 3, reset_at: resetAt } },
          { product: "GrokNew", label: "Grok New", window: { used_percent: 0.4, reset_at: resetAt } },
        ],
      },
      order: ["grok"],
      displayMode: "remaining",
    }));

    // Collapsed: one whole-pool bar, no slices or legend yet.
    expect(document.querySelector("[data-limit-legend]")).toBeNull();
    expect(document.querySelectorAll("[data-limit-segment]")).toHaveLength(0);
    const group = screen.getByText("38%").closest("[role='button']");
    // The pool follows the selected display mode now: the headline is the
    // remaining share, not the slices' sum (upstream PR 904).
    expect(within(group).queryByText("62%")).toBeNull();
    const rowLabels = [...group.querySelectorAll("[data-limit-label]")].map((el) => el.textContent);
    expect(rowLabels).toEqual([copy("limits.label.grok_week")]);
    expect(group.querySelectorAll("div.absolute.top-0.h-full")).toHaveLength(2);

    // Clicking the group reveals the legend with each product's share, but the
    // bar itself stays one remaining fill — shares are portions of the used
    // amount, so they only sum to the headline in used mode.
    fireEvent.click(group);
    const legend = group.querySelector("[data-limit-legend]");
    expect(legend).not.toBeNull();
    expect(group.querySelectorAll("[data-limit-segment]")).toHaveLength(0);
    expect(within(legend).getByText("Grok Build")).toBeInTheDocument();
    expect(within(legend).getByText("45%")).toBeInTheDocument();
    expect(within(group).getByText(copy("limits.grok.shares_are_used"))).toBeInTheDocument();
    expect(within(group).getByText("38%")).toBeInTheDocument();
  });

  it.each([[], [{ product: "GrokBuild", window: { used_percent: 0 } }]])("follows remaining mode after reset with products %j", (products) => {
    render(<UsageLimitsPanel order={["grok"]} displayMode="remaining" grok={{
      configured: true, period_type: "weekly",
      primary_window: { used_percent: 0 },
      secondary_window: { used_percent: 20 },
      products,
    }} />);
    const group = screen.getByRole("button", { name: new RegExp(`^${copy("limits.provider.grok")}`) });
    expect(within(group).getByText("100%")).toBeInTheDocument();
    expect(within(group).getByText("80%")).toBeInTheDocument();
    fireEvent.click(group);
    expect(group.querySelector("[data-limit-segment]")).toBeNull();
  });

  it.each([98, 97])("budgets near-full Grok slices with %s percent in the first product", (first) => {
    render(<UsageLimitsPanel order={["grok"]} displayMode="used" grok={{
      configured: true, primary_window: { used_percent: first + 2 },
      products: [
        { product: "GrokBuild", window: { used_percent: first } },
        { product: "GrokChat", window: { used_percent: 1 } },
        { product: "GrokVoice", window: { used_percent: 1 } },
      ],
    }} />);
    fireEvent.click(screen.getByRole("button", { name: new RegExp(`^${copy("limits.provider.grok")}`) }));
    const slices = [...document.querySelectorAll("[data-limit-segment]")];
    expect(slices.map((slice) => Number(slice.style.flexGrow))).toEqual([first, 1, 1]);
    for (const slice of slices) {
      expect(slice.style.flexBasis).toBe("0px");
      expect(slice).toHaveClass("min-w-0");
      expect(slice.style.width).toBe("");
      expect(slice.style.minWidth).toBe("");
    }
    const remainder = document.querySelector("[data-limit-remainder]");
    if (first === 98) expect(remainder).toBeNull();
    else expect(remainder.style.flexGrow).toBe("1");
  });

  it("opens and closes Grok's product breakdown from the keyboard", () => {
    const resetAt = "2026-10-01T00:00:00.000Z";
    render(createElement(UsageLimitsPanel, {
      grok: {
        configured: true,
        error: null,
        period_type: "weekly",
        primary_window: { used_percent: 58, reset_at: resetAt },
        products: [
          { product: "GrokBuild", label: "Grok Build", window: { used_percent: 45, reset_at: resetAt } },
          { product: "GrokChat", label: "Chat", window: { used_percent: 13, reset_at: resetAt } },
        ],
      },
      order: ["grok"],
    }));

    const group = screen.getByText("58%").closest("[role='button']");
    // Reachable by Tab, with a visible focus ring like the card's other toggles.
    expect(group).toHaveAttribute("tabindex", "0");
    expect(group.className).toContain("focus-visible:ring-2");
    expect(group).toHaveAttribute("aria-expanded", "false");

    group.focus();
    fireEvent.keyDown(group, { key: "Enter" });
    expect(group).toHaveAttribute("aria-expanded", "true");
    const legend = group.querySelector("[data-limit-legend]");
    expect(legend).not.toBeNull();
    expect(group.querySelectorAll("[data-limit-segment]")).toHaveLength(2);
    expect(within(legend).getByText("Grok Build")).toBeInTheDocument();
    expect(within(legend).getByText("45%")).toBeInTheDocument();

    fireEvent.keyDown(group, { key: " " });
    expect(group).toHaveAttribute("aria-expanded", "false");
    expect(group.querySelector("[data-limit-legend]")).toBeNull();
    expect(group.querySelectorAll("[data-limit-segment]")).toHaveLength(0);
  });

  it("surfaces a configured OpenCode Go error instead of rendering bars", () => {
    render(
      <UsageLimitsPanel
        opencodeGo={{
          configured: true,
          error: "Could not parse any known OpenCode Go dashboard usage windows",
        }}
        order={["opencodeGo"]}
      />,
    );

    expect(screen.getByText("OpenCode Go")).toBeInTheDocument();
    expect(
      screen.getByText(/Could not parse any known OpenCode Go dashboard usage windows/),
    ).toBeInTheDocument();
  });

  it("collapses the OpenCode Go setup hint until clicked", () => {
    render(
      <UsageLimitsPanel
        order={["opencodeGo"]}
        opencodeGo={{ configured: true, error: "OpenCode Go subscription required for this API key." }}
      />,
    );
    const toggle = screen.getByRole("button", { name: copy("limits.opencodeGo.setupHint.toggle") });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText(copy("limits.opencodeGo.setupHint.title"))).toBeNull();
    fireEvent.click(toggle);
    expect(screen.getByRole("button", { name: copy("limits.opencodeGo.setupHint.toggle") }).getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText(copy("limits.opencodeGo.setupHint.title"))).toBeInTheDocument();
  });

  it("re-collapses the OpenCode Go hint when an unlinked card becomes an error card", () => {
    const { rerender } = render(<UsageLimitsPanel order={["opencodeGo"]} opencodeGo={{ configured: false }} />);
    const initial = screen.getByRole("button", { name: copy("limits.opencodeGo.setupHint.toggle") });
    expect(initial.getAttribute("aria-expanded")).toBe("true");
    rerender(
      <UsageLimitsPanel
        order={["opencodeGo"]}
        opencodeGo={{ configured: true, error: "OpenCode Go subscription required for this API key." }}
      />,
    );
    expect(screen.getByRole("button", { name: copy("limits.opencodeGo.setupHint.toggle") }).getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText(copy("limits.opencodeGo.setupHint.title"))).toBeNull();
  });

  it("shows an inactive OpenCode Go status without rendering historical bars", () => {
    render(
      <UsageLimitsPanel
        opencodeGo={{
          configured: true,
          error: null,
          subscription_status: "inactive",
          primary_window: { used_percent: 12, reset_at: "2026-06-24T20:00:00.000Z" },
        }}
        order={["opencodeGo"]}
      />,
    );

    expect(screen.getByText("OpenCode Go")).toBeInTheDocument();
    expect(screen.getByText("OpenCode Go subscription is inactive")).toBeInTheDocument();
    expect(screen.queryByText("5h")).not.toBeInTheDocument();
    expect(screen.queryByText("12%")).not.toBeInTheDocument();
  });

  it("renders Ark Coding Plan 5h / Weekly / Monthly windows", () => {
    const { rerender } = render(
      <UsageLimitsPanel
        codingPlan={{
          configured: true,
          error: null,
          plan_label: "Lite",
          primary_window: { used_percent: 33, reset_at: "2026-08-11T09:42:00.000Z" },
          secondary_window: { used_percent: 16, reset_at: "2026-08-16T16:00:00.000Z" },
          tertiary_window: { used_percent: 9, reset_at: "2026-09-09T15:59:59.000Z" },
        }}
        order={["codingPlan"]}
      />,
    );

    // Brand + tier, without repeating "Coding Plan" (title: "Ark Coding Plan Lite").
    expect(screen.getByText("Ark Coding Plan Lite")).toBeInTheDocument();
    expect(screen.getByText("5h")).toBeInTheDocument();
    expect(screen.getByText("Weekly")).toBeInTheDocument();
    expect(screen.getByText("Monthly")).toBeInTheDocument();
    expect(screen.getByText("33%")).toBeInTheDocument();
    expect(screen.getByText("16%")).toBeInTheDocument();
    expect(screen.getByText("9%")).toBeInTheDocument();

    // Not-configured fallback shows the Ark CLI setup guide.
    rerender(<UsageLimitsPanel codingPlan={{ configured: false }} order={["codingPlan"]} />);
    expect(screen.getByText("Ark Coding Plan")).toBeInTheDocument();
    expect(screen.getByText("Not connected")).toBeInTheDocument();
    expect(screen.getByText(copy("limits.codingPlan.setupHint.title"))).toBeInTheDocument();
  });

  it("renders Qoder credits with exact amounts in the hover detail", () => {
    render(
      <UsageLimitsPanel
        qoder={{
          configured: true,
          error: null,
          primary_window: {
            used_percent: 25,
            used_credits: 25,
            limit_credits: 100,
            remaining_credits: 75,
            reset_at: "2026-08-01T00:00:00.000Z",
          },
        }}
        order={["qoder"]}
      />,
    );

    expect(screen.getByText("Qoder")).toBeInTheDocument();
    expect(screen.getByText("Credits")).toBeInTheDocument();
    expect(screen.getByText("25%")).toBeInTheDocument();
    expect(screen.getByRole("tooltip")).toHaveTextContent(/25.*100.*75/);
  });

  it("renders Qoder Ultimate Free Calls separately from Plan Credits", () => {
    render(
      <UsageLimitsPanel
        qoder={{
          configured: true,
          error: null,
          // An empty 0/0 plan bucket would be dropped by the spec; this plan
          // has quota, so both the Credits and add-on rows render.
          primary_window: {
            used_percent: 0,
            used_credits: 0,
            limit_credits: 2100,
            remaining_credits: 2100,
            reset_at: null,
          },
          tertiary_window: {
            used_percent: 40,
            used_credits: 40,
            limit_credits: 100,
            remaining_credits: 60,
            reset_at: null,
          },
          secondary_window: {
            used_percent: 65.75,
            used_credits: 789,
            limit_credits: 1200,
            remaining_credits: 411,
            reset_at: "2026-07-30T13:19:00.000Z",
            unit: "calls",
          },
        }}
        order={["qoder"]}
      />,
    );

    expect(screen.getByText("Credits")).toBeInTheDocument();
    expect(screen.getByText("Add-on Credits")).toBeInTheDocument();
    expect(screen.getByText("Ultimate Free Calls")).toBeInTheDocument();
    expect(screen.getByText("66%")).toBeInTheDocument();
    expect(screen.getAllByRole("tooltip").some((tip) => /789[\s\S]*1200[\s\S]*411/.test(tip.textContent))).toBe(true);
  });

  it("drops Qoder's empty 0/0 windows instead of drawing a full remaining bar", () => {
    render(
      <UsageLimitsPanel
        qoder={{
          configured: true,
          error: null,
          primary_window: {
            used_percent: 0,
            used_credits: 0,
            limit_credits: 0,
            remaining_credits: 0,
            reset_at: null,
          },
          secondary_window: {
            used_percent: 65.75,
            used_credits: 789,
            limit_credits: 1200,
            remaining_credits: 411,
            reset_at: "2026-07-30T13:19:00.000Z",
            unit: "calls",
          },
        }}
        order={["qoder"]}
      />,
    );

    expect(screen.queryByText("Credits")).not.toBeInTheDocument();
    expect(screen.queryByText("Add-on Credits")).not.toBeInTheDocument();
    expect(screen.getByText("Ultimate Free Calls")).toBeInTheDocument();
  });

  it("marks Qoder last-good limits as cached with their capture age", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-26T10:10:00.000Z"));
    render(
      <UsageLimitsPanel
        qoder={{
          configured: true,
          error: null,
          cached: true,
          stale: true,
          cached_at: "2026-07-26T10:00:00.000Z",
          secondary_window: {
            used_percent: 75,
            used_credits: 900,
            limit_credits: 1200,
            remaining_credits: 300,
            reset_at: "2026-07-30T15:59:00.000Z",
            unit: "calls",
          },
        }}
        order={["qoder"]}
      />,
    );

    const badge = screen.getAllByText(/^cached/i).find((node) => /10m/i.test(node.textContent));
    expect(badge).toHaveTextContent(/10m/i);
    expect(screen.getByText("Cached limits. Run Qoder to refresh.")).toBeInTheDocument();
  });

  it("renders Qoder CN plan, add-on credits and Ultimate calls as separate buckets", () => {
    const data = {
      configured: true,
      primary_window: { used_percent: 25, used_credits: 25, limit_credits: 100, remaining_credits: 75 },
      secondary_window: { used_percent: 40, used_credits: 80, limit_credits: 200, remaining_credits: 120, unit: "calls" },
      tertiary_window: { used_percent: 7, used_credits: 35, limit_credits: 500, remaining_credits: 465, unit: "credits" },
    };
    const { rerender } = render(<UsageLimitsPanel qoderCn={data} order={["qoderCn"]} />);
    expect(screen.getByText(copy("limits.label.qoder_cn_credits"))).toBeInTheDocument();
    expect(screen.getByText(copy("limits.label.qoder_cn_addon_credits"))).toBeInTheDocument();
    expect(screen.getByText(copy("limits.label.qoder_cn_ultimate"))).toBeInTheDocument();
    expect(screen.getByText("7%")).toBeInTheDocument();
    const details = screen.getAllByRole("tooltip").map((tip) => tip.textContent);
    expect(details.some((text) => /25[\s\S]*100[\s\S]*75/.test(text))).toBe(true);
    expect(details.some((text) => /35[\s\S]*500[\s\S]*465/.test(text))).toBe(true);
    expect(details.some((text) => /80[\s\S]*200[\s\S]*120/.test(text))).toBe(true);
    rerender(<UsageLimitsPanel qoderCn={{ ...data, tertiary_window: undefined }} order={["qoderCn"]} />);
    expect(screen.queryByText(copy("limits.label.qoder_cn_addon_credits"))).not.toBeInTheDocument();
  });

  it("keeps the official pool and legacy Cursor source distinct without membership suffixes", () => {
    render(
      <UsageLimitsPanel
        cursor={{
          configured: true,
          error: null,
          plan_label: "Premium",
          primary_window: { used_percent: 0, reset_at: "2026-05-10T10:39:54.000Z" },
          secondary_window: { used_percent: 0, reset_at: "2026-05-10T10:39:54.000Z" },
          tertiary_window: { used_percent: 0, reset_at: "2026-05-10T10:39:54.000Z" },
          quaternary_window: { used_percent: 100, reset_at: "2026-05-06T10:39:54.000Z" },
        }}
        grok={{
          configured: true, error: null, plan_label: "Premium", period_type: "weekly",
          primary_window: { used_percent: 42, reset_at: "2026-05-10T10:39:54.000Z" },
        }}
        order={["cursor", "grok"]}
      />,
    );

    const official = screen.getByText("Grok Build").closest("[role='button']");
    const legacy = screen.getByText(copy("limits.provider.cursor")).closest("[role='button']");
    expect(official.querySelectorAll("[data-limit-label]")).toHaveLength(1);
    expect(within(official).getByText(copy("limits.label.grok_week"))).toBeInTheDocument();
    expect(within(legacy).getByText(copy("limits.cursor.source_note"))).toBeInTheDocument();
    expect(legacy.querySelectorAll("[data-limit-label]")).toHaveLength(4);
    expect(within(legacy).getByText("100%")).toBeInTheDocument();
    expect(screen.queryByText("Grok Build Premium")).not.toBeInTheDocument();
  });

  it("renders just the provider name when plan_label is null or absent", () => {
    const { rerender } = render(
      <UsageLimitsPanel
        cursor={{
          configured: true,
          error: null,
          plan_label: null,
          primary_window: { used_percent: 50, reset_at: "2026-05-10T10:39:54.000Z" },
        }}
        order={["cursor"]}
      />,
    );

    expect(screen.getByText(copy("limits.provider.cursor"))).toBeInTheDocument();

    rerender(
      <UsageLimitsPanel
        cursor={{
          configured: true,
          error: null,
          primary_window: { used_percent: 50, reset_at: "2026-05-10T10:39:54.000Z" },
        }}
        order={["cursor"]}
      />,
    );

    expect(screen.getByText(copy("limits.provider.cursor"))).toBeInTheDocument();
  });

  it("does not duplicate Antigravity cached status with the generic provenance badge", () => {
    render(
      <UsageLimitsPanel
        antigravity={{
          configured: true,
          error: null,
          cached: true,
          cached_at: "2026-07-17T12:00:00.000Z",
          provenance: {
            source: "disk-cache",
            confidence: "observed",
            stale: true,
            captured_at: "2026-07-17T12:00:00.000Z",
          },
          primary_window: { used_percent: 24, reset_at: "2026-07-24T12:00:00.000Z" },
        }}
        order={["antigravity"]}
      />,
    );

    const group = screen.getByText("Antigravity").closest("[role='button']");
    expect(group).not.toBeNull();
    expect(within(group).getByText(/cached\s*·/i)).toBeInTheDocument();
    expect(group.querySelector("span.bg-amber-500")).not.toBeNull();
    expect(within(group).queryByText(/^Stale/i)).not.toBeInTheDocument();
  });

  it("flags Antigravity reauth ahead of the cached badge", () => {
    render(
      <UsageLimitsPanel
        antigravity={{
          configured: true,
          error: null,
          cached: true,
          cached_at: "2026-07-17T12:00:00.000Z",
          auth_action_required: "reauth",
          primary_window: { used_percent: 24, reset_at: "2026-07-24T12:00:00.000Z" },
        }}
        order={["antigravity"]}
      />,
    );

    const group = screen.getByText("Antigravity").closest("[role='button']");
    expect(group).not.toBeNull();
    expect(within(group).getByText(new RegExp(copy("limits.reauth.badge")))).toBeInTheDocument();
    expect(within(group).getByText(/run `agy`/)).toBeInTheDocument();
    expect(within(group).queryByText(/cached/i)).not.toBeInTheDocument();
  });

  it("renders a weekly-blocked Antigravity 5h window at 100% with its own reset tooltip", () => {
    const fiveHourReset = "2026-12-23T18:00:00.000Z";
    const weeklyReset = "2026-12-28T00:00:00.000Z";
    const fmt = (iso) => new Intl.DateTimeFormat("en", {
      month: "numeric",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(new Date(iso));

    render(
      <UsageLimitsPanel
        antigravity={{
          configured: true,
          error: null,
          primary_window: { used_percent: 100, reset_at: weeklyReset },
          secondary_window: { used_percent: 100, reset_at: fiveHourReset },
        }}
        order={["antigravity"]}
      />,
    );

    const fiveHourRow = screen.getByText("Cl 5h").closest("div");
    expect(within(fiveHourRow).getByText("100%")).toBeInTheDocument();
    expect(within(fiveHourRow).getByRole("tooltip")).toHaveTextContent(/100% used/);
    expect(within(fiveHourRow).getByRole("tooltip")).toHaveTextContent(fmt(fiveHourReset));
    expect(within(fiveHourRow).getByRole("tooltip")).not.toHaveTextContent(fmt(weeklyReset));

    const weeklyRow = screen.getByText("Cl 7d").closest("div");
    expect(within(weeklyRow).getByRole("tooltip")).toHaveTextContent(fmt(weeklyReset));
  });

  it("flags an expired Claude sign-in on cached bars instead of the generic stale badge", () => {
    render(
      <UsageLimitsPanel
        claude={{
          configured: true,
          error: null,
          five_hour: { utilization: 41, resets_at: "2026-07-24T12:00:00.000Z" },
          stale: true,
          cached_at: "2026-07-17T12:00:00.000Z",
          auth_action_required: "reauth",
          provenance: {
            source: "disk-cache",
            confidence: "observed",
            stale: true,
            captured_at: "2026-07-17T12:00:00.000Z",
          },
        }}
        order={["claude"]}
      />,
    );

    const group = screen.getByText("Claude").closest("[role='button']");
    expect(group).not.toBeNull();
    expect(within(group).getByText(new RegExp(copy("limits.reauth.badge")))).toBeInTheDocument();
    expect(within(group).queryByText(/^Stale/i)).not.toBeInTheDocument();
  });

  it("sources the Command Code reauth command from the copy registry into the tooltip (review 594)", () => {
    render(
      <UsageLimitsPanel
        commandCode={{
          configured: true,
          error: null,
          primary_window: { used_percent: 41, reset_at: "2026-07-24T12:00:00.000Z" },
          stale: true,
          cached_at: "2026-07-17T12:00:00.000Z",
          auth_action_required: "reauth",
          provenance: {
            source: "disk-cache",
            confidence: "observed",
            stale: true,
            captured_at: "2026-07-17T12:00:00.000Z",
          },
        }}
        order={["commandCode"]}
      />,
    );

    const group = screen.getByText("Command Code").closest("[role='button']");
    expect(group).not.toBeNull();
    expect(within(group).getByText(new RegExp(copy("limits.reauth.badge")))).toBeInTheDocument();
    expect(within(group).getByText(/run `cmd login`/)).toBeInTheDocument();
    expect(within(group).queryByText(/^Stale/i)).not.toBeInTheDocument();
  });

  it.each([
    [ZH_CN_LOCALE, "实时", "过期"],
    [ZH_TW_LOCALE, "即時", "過期"],
    [JA_LOCALE, "最新", "古い"],
    [KO_LOCALE, "실시간", "오래됨"],
    [DE_LOCALE, "Live", "Veraltet"],
  ])("localizes live and stale status labels for %s", (locale, liveLabel, staleLabel) => {
    setCopyLocale(locale);

    expect(copy("limits.provenance.fresh")).toBe(liveLabel);
    expect(copy("limits.provenance.stale")).toBe(staleLabel);
  });

  it("renders Codex Spark quota windows through compact copy labels", () => {
    function expectLimitRow(label, value) {
      const row = screen.getByText(label).closest("div");
      expect(row).not.toBeNull();
      expect(within(row).getByText(value)).toBeInTheDocument();
    }

    setCopyLocale(ZH_CN_LOCALE);
    render(
      <UsageLimitsPanel
        codex={{
          configured: true,
          error: null,
          primary_window: { used_percent: 12, reset_at: 1_800_000_000, limit_window_seconds: 18000 },
          secondary_window: { used_percent: 30, reset_at: 1_800_604_800, limit_window_seconds: 604800 },
          spark_primary_window: { used_percent: 4, reset_at: 1_800_000_001, limit_window_seconds: 18000 },
          spark_secondary_window: { used_percent: 18, reset_at: 1_800_604_801, limit_window_seconds: 604800 },
        }}
        order={["codex"]}
      />,
    );

    expect(screen.getByText("Codex")).toBeInTheDocument();
    expectLimitRow("5h", "12%");
    expectLimitRow("7d", "30%");
    expectLimitRow("Spark 5h", "4%");
    expectLimitRow("Spark 7d", "18%");
  });

  it("renders Codex credit usage from spend controls", () => {
    render(
      <UsageLimitsPanel
        codex={{
          configured: true,
          error: null,
          credit_window: {
            used_percent: 0.136091596921285,
            remaining_percent: 99.86390840307871,
            reset_at: 1_785_542_400,
            limit_credits: 37_500,
            used_credits: 51.03434884548187,
            remaining_credits: 37_448.96565115452,
          },
        }}
        order={["codex"]}
      />,
    );

    expect(screen.getByText("Codex")).toBeInTheDocument();
    const row = screen.getByText("Credits").closest("div");
    expect(within(row).getByText("<1%")).toBeInTheDocument();
    // Amounts show in the hover tooltip, not as an always-visible line.
    expect(within(row).getByRole("tooltip")).toHaveTextContent(
      `${formatAmount(51.03434884548187)} / ${formatAmount(37_500)} credits used · ${formatAmount(37_448.96565115452)} left`,
    );
  });

  it("renders Codex Reset rows after quota rows without years, collapsed labels, or quota percentages", () => {
    const expiry = "2030-01-11T10:45:00.000Z";
    render(
      <UsageLimitsPanel
        codex={{
          configured: true,
          error: null,
          primary_window: { used_percent: 12, reset_at: 1_800_000_000, limit_window_seconds: 18000 },
          secondary_window: { used_percent: 30, reset_at: 1_800_604_800, limit_window_seconds: 604800 },
          spark_primary_window: { used_percent: 4, reset_at: 1_800_000_001, limit_window_seconds: 18000 },
          spark_secondary_window: { used_percent: 18, reset_at: 1_800_604_801, limit_window_seconds: 604800 },
          reset_credits: {
            available_count: 1,
            total_earned_count: 1,
            credits: [credit("2030-01-01T10:45:00.000Z", expiry)],
          },
        }}
        order={["codex"]}
      />,
    );

    const codexGroupElement = screen.getByText("Codex").closest("[role='button']");
    expect(codexGroupElement).not.toBeNull();
    const codexGroup = within(codexGroupElement);
    expect(codexGroup.getByText("5h")).toBeInTheDocument();
    expect(codexGroup.getByText("7d")).toBeInTheDocument();
    expect(codexGroup.getByText("Spark 5h")).toBeInTheDocument();
    const sparkSevenDay = codexGroup.getByText("Spark 7d");
    const resetsTitle = codexGroup.getByText(copy("limits.codex_reset_bank.title"));
    expect(sparkSevenDay.compareDocumentPosition(resetsTitle) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    const resetRows = codexGroupElement.querySelectorAll("[data-reset-bank-row]");
    expect(resetRows).toHaveLength(1);
    const resetRow = within(resetRows[0]);
    expect(resetRow.getByText(copy("limits.codex_reset_bank.row_label", { index: 1 }))).toBeInTheDocument();
    const expiryText = formatExpiry(expiry);
    const expiryElement = resetRow.getByText(expiryText);
    expect(expiryElement).toBeInTheDocument();
    expect(expiryElement).toHaveClass("tabular-nums", "w-[4.25rem]");
    expect(expiryText).toMatch(/\d{1,2}:\d{2}/);
    expect(expiryText).not.toMatch(/\b2030\b/);
    expect(resetRow.queryByText(/\b2030\b/)).not.toBeInTheDocument();
    expect(resetRow.queryByText(/\d+%/)).not.toBeInTheDocument();
  });

  it("renders Codex count-only Reset state as muted text without a fake row", () => {
    render(
      <UsageLimitsPanel
        codex={{
          configured: true,
          error: null,
          primary_window: { used_percent: 12, reset_at: 1_800_000_000, limit_window_seconds: 18000 },
          reset_credits: {
            available_count: 2,
            total_earned_count: 2,
            credits: [credit("2030-01-01T10:45:00.000Z", "not-a-date")],
          },
        }}
        order={["codex"]}
      />,
    );

    const codexGroupElement = screen.getByText("Codex").closest("[role='button']");
    expect(codexGroupElement).not.toBeNull();
    const section = codexGroupElement.querySelector("[data-reset-bank-section='count_only']");
    expect(section).not.toBeNull();
    const fallback = within(section).getByText(copy("limits.codex_reset_bank.count_only", { count: 2 }));
    expect(fallback).toHaveClass("text-oai-gray-500");
    expect(section.querySelector("[data-reset-bank-row]")).toBeNull();
    expect(within(section).queryByText(copy("limits.codex_reset_bank.row_label", { index: 1 }))).not.toBeInTheDocument();
  });

  it("does not render Codex Reset Bank when available count is zero", () => {
    render(
      <UsageLimitsPanel
        codex={{
          configured: true,
          error: null,
          primary_window: { used_percent: 12, reset_at: 1_800_000_000, limit_window_seconds: 18000 },
          reset_credits: {
            available_count: 0,
            total_earned_count: 2,
            credits: [credit("2030-01-01T10:45:00.000Z", "2030-01-11T10:45:00.000Z")],
          },
        }}
        order={["codex"]}
      />,
    );

    const codexGroupElement = screen.getByText("Codex").closest("[role='button']");
    expect(codexGroupElement).not.toBeNull();
    expect(codexGroupElement.querySelector("[data-reset-bank-section]")).toBeNull();
    expect(within(codexGroupElement).queryByText(copy("limits.codex_reset_bank.title"))).not.toBeInTheDocument();
    expect(within(codexGroupElement).queryByText(copy("limits.codex_reset_bank.row_label", { index: 1 }))).not.toBeInTheDocument();
  });

  it("renders Devin Daily / Weekly windows with the plan label", () => {
    render(
      <UsageLimitsPanel
        devin={{
          configured: true,
          error: null,
          plan_label: "Pro",
          primary_window: {
            used_percent: 40,
            reset_at: "2026-09-13T08:00:00.000Z",
            limit_window_seconds: 86400,
          },
          secondary_window: {
            used_percent: 90,
            reset_at: "2026-09-20T08:00:00.000Z",
            limit_window_seconds: 604800,
          },
        }}
        order={["devin"]}
      />,
    );

    expect(screen.getByText("Devin Pro")).toBeInTheDocument();
    expect(screen.getByText("Daily")).toBeInTheDocument();
    expect(screen.getByText("Weekly")).toBeInTheDocument();
    expect(screen.getByText("40%")).toBeInTheDocument();
    expect(screen.getByText("90%")).toBeInTheDocument();
  });

  it("flips Devin percentages to remaining in remaining display mode", () => {
    render(
      <UsageLimitsPanel
        devin={{
          configured: true,
          error: null,
          primary_window: {
            used_percent: 40,
            reset_at: "2026-09-13T08:00:00.000Z",
            limit_window_seconds: 86400,
          },
        }}
        order={["devin"]}
        displayMode="remaining"
      />,
    );

    expect(screen.getByText("60%")).toBeInTheDocument();
    expect(screen.queryByText("40%")).not.toBeInTheDocument();
  });

  it("renders no bogus Daily bar when Devin reports only the weekly window", () => {
    render(
      <UsageLimitsPanel
        devin={{
          configured: true,
          error: null,
          primary_window: null,
          secondary_window: {
            used_percent: 25,
            reset_at: "2026-09-20T08:00:00.000Z",
            limit_window_seconds: 604800,
          },
        }}
        order={["devin"]}
      />,
    );

    expect(screen.getByText("Devin")).toBeInTheDocument();
    expect(screen.getByText("Weekly")).toBeInTheDocument();
    expect(screen.getByText("25%")).toBeInTheDocument();
    expect(screen.queryByText("Daily")).not.toBeInTheDocument();
  });

  it("shows the Devin CLI setup hint when not connected", () => {
    render(
      <UsageLimitsPanel devin={{ configured: false }} order={["devin"]} />,
    );

    expect(screen.getByText("Devin")).toBeInTheDocument();
    expect(screen.getByText("Not connected")).toBeInTheDocument();
    expect(screen.getByText("Connect Devin")).toBeInTheDocument();
    expect(screen.getByText("devin auth login")).toBeInTheDocument();
  });
});

describe("ZcodeOtherRegionSection (absorbed from upstream PR 942)", () => {
  const otherRegionData = {
    configured: true,
    error: null,
    provider_key: "builtin:zai-coding-plan",
    primary_window: { used_percent: 20, reset_at: "2026-11-02T00:00:00.000Z" },
    secondary_window: null,
    tertiary_window: null,
    other_region: {
      source: "zcode-log",
      region: "bigmodel",
      provider_key: "builtin:bigmodel-start-plan",
      plan_kind: "start-plan",
      plan_label: "Start",
      log_timestamp: "2026-11-01T01:08:30.077Z",
      buckets: [
        { show_name: "GLM Coding", label: "GLM Coding", entitlement_id: "ent-1",
          window: { used_percent: 20, reset_at: "2026-11-02T00:00:00.000Z" } },
      ],
      primary_window: { used_percent: 20, reset_at: "2026-11-02T00:00:00.000Z" },
    },
  };

  it("renders the other-region section collapsed behind a toggle and hides without a snapshot", () => {
    setCopyLocale(EN_LOCALE);
    const view = render(<UsageLimitsPanel zcode={otherRegionData} order={["zcode"]} displayMode="used" />);
    expect(screen.getByText("BigModel · Start")).toBeTruthy();
    expect(view.queryByText(/Snapshot taken/)).toBeNull();
    fireEvent.click(screen.getByText("BigModel · Start"));
    expect(screen.getByText(/Snapshot taken/)).toBeTruthy();
    unmountPanel();
    const bare = render(<UsageLimitsPanel zcode={{ ...otherRegionData, other_region: undefined }} order={["zcode"]} displayMode="used" />);
    expect(bare.queryByText("BigModel · Start")).toBeNull();
  });

  it("renders the region title with localized snapshot text", () => {
    setCopyLocale(ZH_CN_LOCALE);
    render(<UsageLimitsPanel zcode={otherRegionData} order={["zcode"]} displayMode="used" />);
    expect(screen.getByText("BigModel · Start")).toBeTruthy();
    fireEvent.click(screen.getByText("BigModel · Start"));
    expect(screen.getByText(/快照时间/)).toBeTruthy();
    unmountPanel();
  });
});

describe("OpenCodeGoSetupHint", () => {
  beforeEach(() => {
    setCopyLocale(EN_LOCALE);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("offers a paste box that saves the key to the local backend and refreshes", async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({ saved: true }) }));
    vi.stubGlobal("fetch", fetchMock);
    const onProviderKeySaved = vi.fn();

    render(
      <UsageLimitsPanel
        order={["opencodeGo"]}
        opencodeGo={{ configured: false }}
        onProviderKeySaved={onProviderKeySaved}
      />,
    );

    // The card is unlinked, so the setup guide (and its paste box) is shown.
    expect(screen.getByText("Connect OpenCode Go")).toBeTruthy();
    const input = screen.getByLabelText(/paste api key/i);
    fireEvent.change(input, { target: { value: "sk-go-key" } });
    fireEvent.click(screen.getByText("Save key").closest("button"));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "/functions/tokentracker-opencode-go-key",
        expect.objectContaining({ method: "POST" }),
      );
    });
    const keyCall = fetchMock.mock.calls.find(([url]) => url === "/functions/tokentracker-opencode-go-key");
    expect(JSON.parse(keyCall[1].body)).toEqual({ apiKey: "sk-go-key" });
    expect(await screen.findByText("Saved")).toBeTruthy();
    // Saving must drive a refresh, otherwise the card stays "not connected".
    await waitFor(() => expect(onProviderKeySaved).toHaveBeenCalled());
  });

  it("surfaces a rejected key instead of pretending it was stored", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({
      ok: false,
      status: 400,
      json: async () => ({ error: "invalid_api_key" }),
    })));
    const onProviderKeySaved = vi.fn();

    render(
      <UsageLimitsPanel
        order={["opencodeGo"]}
        opencodeGo={{ configured: false }}
        onProviderKeySaved={onProviderKeySaved}
      />,
    );

    fireEvent.change(screen.getByLabelText(/paste api key/i), { target: { value: "sk-bad" } });
    fireEvent.click(screen.getByText("Save key").closest("button"));

    // The backend's reason must be visible, not a generic "failed" the user
    // cannot act on.
    expect(await screen.findByText(/could not save: invalid_api_key/i)).toBeTruthy();
    expect(onProviderKeySaved).not.toHaveBeenCalled();
  });

  it("saves a browser cookie when the user has no API key", async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({ saved: true }) }));
    vi.stubGlobal("fetch", fetchMock);
    const onProviderKeySaved = vi.fn();

    render(
      <UsageLimitsPanel
        order={["opencodeGo"]}
        opencodeGo={{ configured: false }}
        onProviderKeySaved={onProviderKeySaved}
      />,
    );

    // The cookie box is the secondary path and starts collapsed.
    fireEvent.click(screen.getByText(/use a cookie instead/i));
    fireEvent.change(screen.getByLabelText(/auth cookie value/i), {
      target: { value: "auth=session-value; other=1" },
    });
    fireEvent.click(screen.getByText("Save cookie").closest("button"));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "/functions/tokentracker-opencode-go-key",
        expect.objectContaining({ method: "POST" }),
      );
    });
    const call = fetchMock.mock.calls.find(([url]) => url === "/functions/tokentracker-opencode-go-key");
    expect(JSON.parse(call[1].body)).toEqual({ cookie: "auth=session-value; other=1" });
    await waitFor(() => expect(onProviderKeySaved).toHaveBeenCalled());
  });
});

describe("QoderCookieInput", () => {
  beforeEach(() => {
    setCopyLocale(EN_LOCALE);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("renders on the Qoder CN card and saves the pasted cookie to the local API", async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({ ok: true }) }));
    vi.stubGlobal("fetch", fetchMock);

    render(
      <UsageLimitsPanel
        order={["qoderCn"]}
        qoderCn={{
          configured: true,
          primary_window: { used_percent: 10, used_credits: 10, limit_credits: 100, remaining_credits: 90 },
        }}
      />,
    );

    // The box collapses by default; expand it before pasting.
    fireEvent.click(document.querySelector('[data-credential-toggle]'));

    // The manual-entry note explains why the cookie cannot be auto-collected.
    expect(screen.getByText(/manual entry required/i)).toBeTruthy();

    const input = screen.getByLabelText(/paste the qoder website cookie/i);
    fireEvent.change(input, { target: { value: "qoder_session_cookie=abc; yunpk=1" } });
    // The card header is a role=button too, so filter to the real submit.
    const saveButton = screen.getAllByText("Save cookie")[0].closest("button");
    fireEvent.click(saveButton);

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "/functions/tokentracker-qoder-cookie",
        expect.objectContaining({ method: "POST" }),
      );
    });
    const cookieCall = fetchMock.mock.calls.find(([url]) => url === "/functions/tokentracker-qoder-cookie");
    expect(JSON.parse(cookieCall[1].body)).toEqual({ namespace: "cn", cookie: "qoder_session_cookie=abc; yunpk=1" });
    expect(screen.getByText(/saved/i)).toBeTruthy();
  });

  it("surfaces a save failure without pretending the cookie was stored", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false })));

    render(
      <UsageLimitsPanel
        order={["qoderCn"]}
        qoderCn={{
          configured: true,
          primary_window: { used_percent: 10, used_credits: 10, limit_credits: 100, remaining_credits: 90 },
        }}
      />,
    );

    fireEvent.click(document.querySelector('[data-credential-toggle]'));
    const input = screen.getByLabelText(/paste the qoder website cookie/i);
    fireEvent.change(input, { target: { value: "qoder_session_cookie=bad" } });
    fireEvent.click(screen.getAllByText("Save cookie")[0].closest("button"));

    await waitFor(() => {
      expect(screen.getByText(/could not save the cookie/i)).toBeTruthy();
    });
  });

  it("collapses the credential box on a configured card until toggled", () => {
    render(
      <UsageLimitsPanel
        order={["qoderCn"]}
        qoderCn={{
          configured: true,
          primary_window: { used_percent: 10, used_credits: 10, limit_credits: 100, remaining_credits: 90 },
        }}
      />,
    );
    // Default collapsed: five always-open paste boxes buried the quota bars.
    const toggle = document.querySelector('[data-credential-toggle]');
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByLabelText(/paste the qoder website cookie/i)).toBeNull();
    fireEvent.click(toggle);
    expect(document.querySelector('[data-credential-toggle]').getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByLabelText(/paste the qoder website cookie/i)).toBeTruthy();
    fireEvent.click(document.querySelector('[data-credential-toggle]'));
    expect(screen.queryByLabelText(/paste the qoder website cookie/i)).toBeNull();
  });

  it("expands the credential box by default on an unlinked card, where it is the setup action", () => {
    render(<UsageLimitsPanel order={["qoderCn"]} qoderCn={{ configured: false }} />);
    expect(document.querySelector('[data-credential-toggle]').getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByLabelText(/paste the qoder website cookie/i)).toBeTruthy();
  });

  it("keeps picked rows for a provider with a transient error", async () => {
    // A failed refresh (timeout, 429, expired SSO) is not proof that the row
    // is gone. Pruning on it silently ate the user's pet picks on every
    // partial refresh — only configured:false is positive evidence.
    const fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({ ok: true }) }));
    vi.stubGlobal("fetch", fetchMock);
    const picks = [
      "antigravity::gemini-weekly",
      "antigravity::gemini-5h",
      "apigoto::weekly",
    ];
    window.localStorage.setItem("tt.pet.limitRows", JSON.stringify(picks));

    render(
      <UsageLimitsPanel
        order={["antigravity", "apigoto"]}
        antigravity={{ configured: true, error: "refresh failed" }}
        apigoto={{ configured: true, primary_window: { used_percent: 10 } }}
      />,
    );

    // Let the prune effect (if any) run, then assert both the stored picks and
    // the absence of a rewrite. Healthy apigoto has nothing to prune here.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(JSON.parse(window.localStorage.getItem("tt.pet.limitRows"))).toEqual(picks);
    // A normal remote save on mount is fine; what must not happen is a prune
    // that drops the provider's keys because its refresh returned an error.
    const savePosts = fetchMock.mock.calls.filter(
      ([url, options]) => url === "/functions/tokentracker-pet-prefs" && options?.method === "POST",
    );
    for (const [, options] of savePosts) {
      expect(JSON.parse(options.body).limitRows).toEqual(picks);
    }
    window.localStorage.removeItem("tt.pet.limitRows");
  });

  it("auto-unchecks a hard auth failure while protecting a transient error", async () => {
    // 003f85d72 pruned on any error; 12c8a1647 narrowed it to configured=false,
    // which left 403/subscription failures silently occupying picker slots.
    const fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({ ok: true }) }));
    vi.stubGlobal("fetch", fetchMock);
    const picks = ["opencodeGo::5h", "opencodeGo::monthly", "codex::5h", "antigravity::gemini-5h"];
    window.localStorage.setItem("tt.pet.limitRows", JSON.stringify(picks));
    render(
      <UsageLimitsPanel
        order={["opencodeGo", "codex", "antigravity"]}
        opencodeGo={{ configured: true, error: "OpenCode Go subscription required for this API key.", auth_error: true }}
        codex={{ configured: true, primary_window: { used_percent: 10 }, secondary_window: { used_percent: 20 } }}
        antigravity={{ configured: true, error: "refresh failed", quaternary_window: { used_percent: 30 } }}
      />,
    );

    await waitFor(() => {
      const posts = fetchMock.mock.calls.filter(
        ([url, options]) => url === "/functions/tokentracker-pet-prefs" && options?.method === "POST",
      );
      expect(posts.length).toBeGreaterThan(0);
      const rows = JSON.parse(posts[posts.length - 1][1].body).limitRows;
      expect(rows).not.toContain("opencodeGo::5h");
      expect(rows).not.toContain("opencodeGo::monthly");
      expect(rows).toContain("codex::5h");
      expect(rows).toContain("antigravity::gemini-5h");
    });
    // Stale hard-failure picks no longer eat slots, so the picker stays usable.
    const checked = screen.getAllByRole("checkbox").filter((box) => box.checked);
    const unchecked = screen.getAllByRole("checkbox").filter((box) => !box.checked);
    expect(checked).toHaveLength(1);
    expect(unchecked.length).toBeGreaterThan(0);
    for (const box of unchecked) expect(box).not.toBeDisabled();
    window.localStorage.removeItem("tt.pet.limitRows");
  });

  it("prunes an explicit 403 message even without a structured auth flag", async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({ ok: true }) }));
    vi.stubGlobal("fetch", fetchMock);
    window.localStorage.setItem("tt.pet.limitRows", JSON.stringify(["opencodeGo::5h"]));
    render(
      <UsageLimitsPanel
        order={["opencodeGo"]}
        opencodeGo={{ configured: true, error: "OpenCode Go usage API error 403" }}
      />,
    );
    await waitFor(() => {
      const posts = fetchMock.mock.calls.filter(
        ([url, options]) => url === "/functions/tokentracker-pet-prefs" && options?.method === "POST",
      );
      expect(posts.length).toBeGreaterThan(0);
      expect(JSON.parse(posts[posts.length - 1][1].body).limitRows).toEqual([]);
    });
    window.localStorage.removeItem("tt.pet.limitRows");
  });

  it("keeps picks for a 429 error even when the card renders no rows", async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({ ok: true }) }));
    vi.stubGlobal("fetch", fetchMock);
    const picks = ["opencodeGo::5h", "codex::5h"];
    window.localStorage.setItem("tt.pet.limitRows", JSON.stringify(picks));
    render(
      <UsageLimitsPanel
        order={["opencodeGo", "codex"]}
        opencodeGo={{ configured: true, error: "OpenCode Go usage API error 429" }}
        codex={{ configured: true, primary_window: { used_percent: 10 } }}
      />,
    );
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
    const savePosts = fetchMock.mock.calls.filter(
      ([url, options]) => url === "/functions/tokentracker-pet-prefs" && options?.method === "POST",
    );
    expect(savePosts.length).toBeGreaterThan(0);
    for (const [, options] of savePosts) {
      expect(JSON.parse(options.body).limitRows).toEqual(picks);
    }
    expect(screen.getAllByRole("checkbox").filter((box) => box.checked)).toHaveLength(1);
    window.localStorage.removeItem("tt.pet.limitRows");
  });

  it("prunes explicitly unconnected providers and frees their six-row slots", async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({ ok: true }) }));
    vi.stubGlobal("fetch", fetchMock);
    window.localStorage.setItem("tt.pet.limitRows", JSON.stringify([
      "codex::5h",
      "codex::7d",
      "opencodeGo::5h",
      "opencodeGo::weekly",
      "opencodeGo::monthly",
      "antigravity::gemini-weekly",
    ]));

    render(
      <UsageLimitsPanel
        order={["codex", "opencodeGo", "antigravity"]}
        codex={{ configured: false }}
        opencodeGo={{
          configured: true,
          error: null,
          primary_window: { used_percent: 12, reset_at: "2026-06-24T20:00:00.000Z" },
          secondary_window: { used_percent: 30, reset_at: "2026-06-28T00:00:00.000Z" },
          tertiary_window: { used_percent: 60, reset_at: "2026-07-01T00:00:00.000Z" },
        }}
        antigravity={{
          configured: true,
          error: null,
          primary_window: { used_percent: 25, reset_at: "2026-12-02T00:00:00.000Z" },
          secondary_window: { used_percent: 0, reset_at: "2026-11-25T06:00:00.000Z" },
          tertiary_window: { used_percent: 0, reset_at: "2026-12-02T00:00:00.000Z" },
          quaternary_window: { used_percent: 0, reset_at: "2026-11-25T05:00:00.000Z" },
        }}
      />,
    );

    await waitFor(() => {
      const prunePosts = fetchMock.mock.calls.filter(
        ([url, options]) => url === "/functions/tokentracker-pet-prefs" && options?.method === "POST",
      );
      expect(prunePosts.length).toBeGreaterThanOrEqual(1);
      const rows = JSON.parse(prunePosts[prunePosts.length - 1][1].body).limitRows;
      expect(rows).not.toContain("codex::5h");
      expect(rows).not.toContain("codex::7d");
      expect(rows).toHaveLength(4);
    });

    const unchecked = screen.getAllByRole("checkbox").filter((box) => !box.checked);
    expect(unchecked.length).toBeGreaterThan(0);
    for (const box of unchecked) expect(box).not.toBeDisabled();
    window.localStorage.removeItem("tt.pet.limitRows");
  });

  it("resets every pet pick only after the confirm dialog is accepted", async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({ limitRows: ["codex::5h", "codex::7d", "antigravity::gemini-5h"] }),
    }));
    vi.stubGlobal("fetch", fetchMock);
    const picks = ["codex::5h", "codex::7d", "antigravity::gemini-5h"];
    window.localStorage.setItem("tt.pet.limitRows", JSON.stringify(picks));
    render(
      <UsageLimitsPanel
        order={["codex", "antigravity"]}
        codex={{ configured: true, primary_window: { used_percent: 10 }, secondary_window: { used_percent: 20 } }}
        antigravity={{ configured: true, quaternary_window: { used_percent: 30 } }}
      />,
    );
    const checked = () => screen.getAllByRole("checkbox").filter((box) => box.checked);
    expect(checked()).toHaveLength(3);

    const resetButton = screen.getByRole("button", { name: copy("limits.pet.reset_button") });
    fireEvent.click(resetButton);
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText(copy("limits.pet.reset_title"))).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: copy("shared.action.cancel") }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(JSON.parse(window.localStorage.getItem("tt.pet.limitRows"))).toEqual(picks);
    expect(checked()).toHaveLength(3);

    fireEvent.click(screen.getByRole("button", { name: copy("limits.pet.reset_button") }));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: copy("limits.pet.reset_confirm") }));
    await waitFor(() => {
      expect(JSON.parse(window.localStorage.getItem("tt.pet.limitRows"))).toEqual([]);
      expect(checked()).toHaveLength(0);
    });
    const clearedPosts = fetchMock.mock.calls.filter(
      ([url, options]) => url === "/functions/tokentracker-pet-prefs"
        && options?.method === "POST"
        && JSON.parse(options.body).limitRows.length === 0,
    );
    expect(clearedPosts.length).toBeGreaterThan(0);
    window.localStorage.removeItem("tt.pet.limitRows");
  });

  it("still prunes a picked key that a healthy provider no longer renders", async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({ ok: true }) }));
    vi.stubGlobal("fetch", fetchMock);
    window.localStorage.setItem("tt.pet.limitRows", JSON.stringify(["antigravity::gemini-weekly"]));

    render(
      <UsageLimitsPanel
        order={["antigravity"]}
        antigravity={{
          configured: true,
          primary_window: { used_percent: 10 },
        }}
      />,
    );

    // The healthy antigravity card renders windows but not gemini-weekly —
    // positive evidence that the picked row is gone; the prune may run.
    await waitFor(() => {
      const prunePosts = fetchMock.mock.calls.filter(
        ([url, options]) => url === "/functions/tokentracker-pet-prefs" && options?.method === "POST",
      );
      expect(prunePosts.length).toBeGreaterThanOrEqual(1);
      const lastPost = prunePosts[prunePosts.length - 1];
      expect(JSON.parse(lastPost[1].body).limitRows).not.toContain("antigravity::gemini-weekly");
    });
    window.localStorage.removeItem("tt.pet.limitRows");
  });
});

it("retains a cached quota card and renders only a known safe fallback reason", () => {
  setCopyLocale(EN_LOCALE);
  const quota = {
    configured: true,
    stale: true,
    stale_reason: "request_timeout",
    provenance: { source: "local-database", confidence: "observed", stale: true, captured_at: null },
    astudio_points_balance: 780,
    astudio_points_total: 1200,
    astudio_consumed_points: 118,
    astudio_consumed_turns: 3,
  };
  const { rerender } = render(createElement(UsageLimitsPanel, { order: ["astudio"], astudio: quota }));
  expect(screen.getByText(/Balance: 780/)).toBeInTheDocument();
  expect(screen.getByText("Stale")).toBeInTheDocument();
  expect(screen.getByText("Refresh timed out")).toBeInTheDocument();
  rerender(createElement(UsageLimitsPanel, { order: ["astudio"], astudio: { ...quota, stale_reason: "SENSITIVE-FIXTURE" } }));
  expect(screen.queryByText("SENSITIVE-FIXTURE")).not.toBeInTheDocument();
  expect(screen.queryByText("Refresh timed out")).not.toBeInTheDocument();
  rerender(createElement(UsageLimitsPanel, { order: ["astudio"], astudio: { ...quota, stale: false, provenance: { ...quota.provenance, stale: false } } }));
  expect(screen.queryByText("Refresh timed out")).not.toBeInTheDocument();
});

it.each([
  ["TeleAgent HTTP 401", true],
  ["TeleAgent HTTP 403", true],
  ["TeleAgent request failed", false],
])("retains the TeleAgent hard-authorization vs transient-error picker contract: %s", async (error, hard) => {
  setCopyLocale(EN_LOCALE);
  const fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({ ok: true }) }));
  vi.stubGlobal("fetch", fetchMock);
  const picks = ["teleagent::pool-0", "codex::5h"];
  window.localStorage.setItem("tt.pet.limitRows", JSON.stringify(picks));
  try {
    render(createElement(UsageLimitsPanel, {
      order: ["teleagent", "codex"],
      codex: { configured: true, primary_window: { used_percent: 10 } },
      teleagent: {
        configured: true,
        error,
        stale_reason: "request_failed",
        stale: true,
        teleagent_points_windows: [{ label: "Fixture pool", limit_credits: 100, used_percent: 20 }],
      },
    }));
    const expected = hard ? ["codex::5h"] : picks;
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
    const posts = fetchMock.mock.calls.filter(
      ([url, options]) => url === "/functions/tokentracker-pet-prefs" && options?.method === "POST",
    );
    expect(posts.length).toBeGreaterThan(0);
    expect(JSON.parse(posts[posts.length - 1][1].body).limitRows).toEqual(expected);
    expect(screen.getByText("Refresh request failed")).toBeInTheDocument();
    expect(screen.queryByText("Fixture pool")).not.toBeInTheDocument();
  } finally {
    window.localStorage.removeItem("tt.pet.limitRows");
  }
});
