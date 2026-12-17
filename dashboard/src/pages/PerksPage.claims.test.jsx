import React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, within, act } from "@testing-library/react";
import { PerksPage } from "./PerksPage.jsx";
import { buildPerksFeedbackUrl, albumBrightnessTier, ALBUM_PAGE_SIZE, perkDaysLeft, cardRarity, advertisesClaimCycles, shouldSealByAihotDrop, retiredActivityCount } from "./perks/album-data.js";
import { ToastProvider } from "../ui/components/Toast.jsx";
import zhCore from "../content/i18n/zh/core.json";
import zhDashboard from "../content/i18n/zh/dashboard.json";
import { PERK_PROVIDERS } from "../data/perksData.js";
import { localizePerk } from "../data/perks-i18n-en.js";
import { getCopyLocale } from "../lib/copy";
import { PERKS_CLAIMS_KEY, PERKS_LEGACY_CLAIMS_KEY, PERKS_BACKFILL_KEY, getPerkClaimDay } from "../lib/perks-claims.mjs";
import { ORDERED_IDS } from "./perks/perks-test-fixtures.js";

// Mock copy helper using real zh strings (raw templates — the house style here
// asserts the template text, not interpolated values)
vi.mock("../lib/copy", () => ({
  copy: vi.fn((key) => zhCore[key] || zhDashboard[key] || key),
  getCopyLocale: vi.fn(() => "zh"),
}));

describe("PerksPage claims & provenance", () => {
  beforeEach(() => {
    localStorage.clear();
    getCopyLocale.mockReturnValue("zh");
    // AIHOT 快照是后台补充：默认给个失败响应，别让 jsdom 真去发请求。
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve({ ok: false })));
  });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
  it("每行卡片都标注核对日期与可回原文核对的来源链", () => {
    render(
      <ToastProvider>
        <PerksPage />
      </ToastProvider>
    );

    // 每家收录一行 provenance（数量随 PERK_PROVIDERS 动态）
    expect(screen.getAllByText("核对 {{date}}")).toHaveLength(PERK_PROVIDERS.length);
    const links = screen.getAllByText("来源").map((node) => node.closest("a"));
    links.forEach((link) => {
      expect(link.getAttribute("href")).toMatch(/^https:\/\//);
      expect(link.getAttribute("rel")).toContain("noopener");
      expect(link.getAttribute("target")).toBe("_blank");
    });
  });

  it("每个分类标签均带上数量徽标，与服务商实际统计对齐", () => {
    render(
      <ToastProvider>
        <PerksPage />
      </ToastProvider>
    );

    expect(screen.getByText(/共收录 \{\{count\}\} 家服务商/)).toBeInTheDocument();
    // 分类签文案以 i18n 为准：permanent_free 的现行标签是「长期免费」
    expect(screen.getByText("长期免费")).toBeInTheDocument();
    expect(screen.getByText("每月福利")).toBeInTheDocument();
    expect(screen.getByText("每日可领取积分")).toBeInTheDocument();
    // 2026-11-11：NVIDIA Build 改用「按速率免费的长期免费档」迁入 permanent_free（16→17）。
    // 2026-11-13：端砚免费直用下线（改墨点折扣计费），移出 permanent_free（17→16）。
    // 2026-11-13：opencode 限免模型是每日额度，补 daily_claim 周期（站主定谳，日签 17→18）。
    // 2026-11-23：移动云 MobileClaw 入册（双11 活动，daily_claim 25→26）。
    // 2026-11-24：MonkeyCode 入册（每日签到，daily_claim 26→27）；EKHOS AI + 小红书 Dots 入册
    //   permanent_free（31→33）；Vyce AI 下架进玻璃柜（计数口径不含 retired 过滤，不变）。
    // 2026-11-30：Cerebras 改为 $5 一次性绑卡额度，移出 permanent_free（33→32）；
    //   QwenWork 从月领改日签，daily_claim 27→28。
    expect(screen.getByText("长期免费").closest("button")).toHaveTextContent("31");
    expect(screen.getByText("每日可领取积分").closest("button")).toHaveTextContent("28");
    expect(screen.getByText("个人 AI 助手").closest("button")).toHaveTextContent("3");
  });

  it("所有服务商卡片均包含简明清晰的官网直达入口且文案统一", () => {
    render(
      <ToastProvider>
        <PerksPage />
      </ToastProvider>
    );

    const directLinks = screen.getAllByText("官网直达");
    // 无自定义 officialUrlLabel 的卡都走「官网直达」（44 家动态；自定义标签的另计）
    expect(directLinks).toHaveLength(PERK_PROVIDERS.filter((row) => !row.officialUrlLabel).length);
    // agnes 与 bigmodel 为双站卡：主按钮「中国站直达」×2 + 分站「国际站直达」×2
    expect(screen.getAllByText("中国站直达")).toHaveLength(2);
    expect(screen.getAllByText("国际站直达")).toHaveLength(2);
    expect(screen.queryByText(/官方无邀请/)).not.toBeInTheDocument();
    expect(screen.queryByText(/官网直达通道/)).not.toBeInTheDocument();
  });

  it("领取写入 localStorage；已领取后按钮禁用，再点不能取消或重刷（AIHOT 口径）", () => {
    localStorage.clear();
    render(
      <ToastProvider>
        <PerksPage />
      </ToastProvider>
    );

    const agnesCard = screen.getByRole("heading", { name: "Agnes AI" }).closest(".group");
    fireEvent.click(within(agnesCard).getByRole("button", { name: "标记已领取" }));
    expect(screen.getAllByText("已领取（{{date}}）")).toHaveLength(1);
    // 领取记录绑定卡片 id，卡片排序变化不影响已保存的记录（2026-11-21 起
    // 附带月度计数 monthKey/monthCount，驱动「本月已领到」）。
    expect(JSON.parse(localStorage.getItem(PERKS_CLAIMS_KEY)).providers).toMatchObject({
      agnes: { once: { last: getPerkClaimDay(), count: 1, monthKey: getPerkClaimDay().slice(0, 7), monthCount: 1, updatedAt: expect.any(String) } },
    });

    // 已领取 = 禁用（站主 2026-11-12：点了就不能再点；once 永不刷新）——
    // 重复点击不改状态、不写存储，×N 无法靠来回切换刷次数。
    const claimedButton = screen.getAllByText("已领取（{{date}}）")[0].closest("button");
    expect(claimedButton).toBeDisabled();
    fireEvent.click(claimedButton);
    expect(screen.getAllByText("已领取（{{date}}）")).toHaveLength(1);
    expect(JSON.parse(localStorage.getItem(PERKS_CLAIMS_KEY)).providers)
      .toMatchObject({ agnes: { once: { last: getPerkClaimDay(), count: 1, monthKey: getPerkClaimDay().slice(0, 7), monthCount: 1, updatedAt: expect.any(String) } } });
  });

  it("领取状态筛选按钮能过滤已领取与未标记卡片", () => {
    localStorage.clear();
    render(
      <ToastProvider>
        <PerksPage />
      </ToastProvider>
    );

    // 卡册也会出现服务商名字。用卡片标题确认可见项，隐藏项仍检查整个页面。
    const heading = (name) => screen.getByText(name, { selector: "h3" });
    const agnes = heading("Agnes AI");
    expect(agnes).toHaveAccessibleName("Agnes AI");
    expect(agnes).toBeVisible();
    const agnesCard = agnes.closest(".group");
    fireEvent.click(within(agnesCard).getByRole("button", { name: "标记已领取" }));
    expect(screen.getAllByText("已领取（{{date}}）")).toHaveLength(1);

    // 切到「已领取」：只剩被标记的那张卡（其他卡不可见）
    fireEvent.click(screen.getByText("已领取").closest("button"));
    expect(heading("Agnes AI")).toBeVisible();
    expect(document.body).not.toHaveTextContent(/硅基流动/);

    // 切到「未标记」：标记过的卡隐藏
    fireEvent.click(screen.getByText("待领取").closest("button"));
    expect(screen.queryAllByText("Agnes AI")).toHaveLength(0);
    expect(heading("Agnes AI 网页版")).toBeVisible();
    expect(heading(/硅基流动/)).toBeVisible();

    // 回到「全部」：全量恢复
    fireEvent.click(screen.getByText("全部").closest("button"));
    expect(heading("Agnes AI")).toBeVisible();
    expect(heading(/硅基流动/)).toBeVisible();
  });

  it("keeps daily and monthly marks independent and filters the selected cycle", () => {
    render(<ToastProvider><PerksPage /></ToastProvider>);
    const card = screen.getByRole("heading", { name: "WorkBuddy 国内版" }).closest(".group");
    fireEvent.click(within(card).getByRole("button", { name: "本月未领取 · 标记已领取" }));
    fireEvent.click(within(card).getByRole("button", { name: "今日未领取 · 标记已领取" }));
    // 两个周期各自独立：已领取的禁用（不可取消），另一个仍可点
    expect(within(card).getByRole("button", { name: "今日已领取（{{date}}）" })).toBeDisabled();
    expect(within(card).getByRole("button", { name: "本月已领取（{{date}}）" })).toHaveAttribute("aria-pressed", "true");
    expect(within(card).getByRole("button", { name: "本月已领取（{{date}}）" })).toBeDisabled();
    fireEvent.change(screen.getByPlaceholderText(/搜索服务商/), { target: { value: "WorkBuddy" } });
    fireEvent.click(screen.getByText("每月福利").closest("button"));
    fireEvent.click(screen.getByText("已领取").closest("button"));
    expect(screen.getAllByRole("heading", { name: "WorkBuddy 国内版" }).length).toBeGreaterThanOrEqual(1);
    // daily 也已领取（禁用态）：每日+已领取筛选同样命中——两个周期各自独立记账
    fireEvent.click(screen.getByText("每日可领取积分").closest("button"));
    expect(screen.getAllByRole("heading", { name: "WorkBuddy 国内版" }).length).toBeGreaterThanOrEqual(1);
  });

  it("分类筛选「每日可领取积分」时，卡册条带只出每日周期卡（多周期 provider 的月卡不混入）", () => {
    render(<ToastProvider><PerksPage /></ToastProvider>);
    fireEvent.click(screen.getByText("每日可领取积分").closest("button"));
    const strip = document.querySelector(".perk-binder");
    expect(strip).not.toBeNull();
    // WorkBuddy 同时有日/月/一三张卡：周期锁定后条带只保留每日卡；
    // 详情列表（provider 级）与玻璃柜（独立于筛选）不受影响。
    expect(strip.querySelectorAll('[data-perk-id="workbuddy"]').length).toBe(1);
  });

  it("updates open pages across Beijing midnight without clearing monthly marks", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-03T15:59:59Z"));
    localStorage.setItem(PERKS_LEGACY_CLAIMS_KEY, JSON.stringify({ schema: 2, providers: {
      workbuddy: { daily: "2026-11-03", monthly: "2026-11-01" },
    } }));
    render(<ToastProvider><PerksPage /></ToastProvider>);
    const card = screen.getByRole("heading", { name: "WorkBuddy 国内版" }).closest(".group");
    expect(within(card).getByRole("button", { name: "今日已领取（{{date}}）" })).toBeInTheDocument();
    act(() => { vi.advanceTimersByTime(1_000); });
    expect(within(card).getByRole("button", { name: "今日未领取 · 标记已领取" })).toBeInTheDocument();
    expect(within(card).getByRole("button", { name: "本月已领取（{{date}}）" })).toBeInTheDocument();
  });

  it("refreshes monthly marks on the first and catches up after sleep on focus", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-31T15:59:59Z"));
    localStorage.setItem(PERKS_LEGACY_CLAIMS_KEY, JSON.stringify({ schema: 2, providers: {
      ant_ling: { monthly: "2026-10-10" }, agentrouter: { daily: "2026-10-31" },
    } }));
    render(<ToastProvider><PerksPage /></ToastProvider>);
    const ant = screen.getByRole("heading", { name: "蚂蚁百灵 (Ant Ling)" }).closest(".group");
    expect(within(ant).getByRole("button", { name: "本月已领取（{{date}}）" })).toBeInTheDocument();
    act(() => { vi.advanceTimersByTime(1_000); });
    expect(within(ant).getByRole("button", { name: "本月未领取 · 标记已领取" })).toBeInTheDocument();
    const router = screen.getByRole("heading", { name: "Agent Router" }).closest(".group");
    fireEvent.click(within(router).getByRole("button", { name: "今日未领取 · 标记已领取" }));
    vi.setSystemTime(new Date("2026-11-03T08:00:00Z"));
    act(() => { window.dispatchEvent(new Event("focus")); });
    expect(within(router).getByRole("button", { name: "今日未领取 · 标记已领取" })).toBeInTheDocument();
  });

  it("migrates legacy dates and preserves the original record", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-03T08:00:00Z"));
    const legacy = JSON.stringify({ workbuddy: "2026-11-01", agnes: "2026-10-01", retired: "2026-11-03" });
    localStorage.setItem("tokentracker.perks.claims.v1", legacy);
    render(<ToastProvider><PerksPage /></ToastProvider>);
    const card = screen.getByRole("heading", { name: "WorkBuddy 国内版" }).closest(".group");
    expect(within(card).getByRole("button", { name: "今日未领取 · 标记已领取" })).toBeInTheDocument();
    expect(within(card).getByRole("button", { name: "本月已领取（{{date}}）" })).toBeInTheDocument();
    expect(localStorage.getItem("tokentracker.perks.claims.v1")).toBe(legacy);
    const migrated = JSON.parse(localStorage.getItem(PERKS_CLAIMS_KEY));
    expect(migrated.schema).toBe(3);
    expect(migrated.providers.agnes.once).toEqual({ last: "2026-10-01", count: 1 });
    expect(migrated.providers.retired).toBeUndefined();
  });

  it("observes other windows and keeps unrelated cycle updates", () => {
    render(<ToastProvider><PerksPage /></ToastProvider>);
    localStorage.setItem(PERKS_LEGACY_CLAIMS_KEY, JSON.stringify({ schema: 2, providers: {
      workbuddy: { monthly: getPerkClaimDay() },
    } }));
    act(() => { window.dispatchEvent(new StorageEvent("storage", { key: PERKS_CLAIMS_KEY })); });
    const card = screen.getByRole("heading", { name: "WorkBuddy 国内版" }).closest(".group");
    fireEvent.click(within(card).getByRole("button", { name: "今日未领取 · 标记已领取" }));
    expect(JSON.parse(localStorage.getItem(PERKS_CLAIMS_KEY)).providers.workbuddy).toMatchObject({
      // daily=本次新领取（带月度计数）；monthly=v2 迁移来的旧记录（无月度计数，
      // 本月口径按「last 在本月至少 1 次」兜底，见 本月已领到 用例）
      daily: { last: getPerkClaimDay(), count: 1, monthKey: getPerkClaimDay().slice(0, 7), monthCount: 1, updatedAt: expect.any(String) },
      monthly: { last: getPerkClaimDay(), count: 1 },
    });
  });

  it("preserves both marks in memory when writes are blocked", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("quota reached"); });
    render(<ToastProvider><PerksPage /></ToastProvider>);
    const card = screen.getByRole("heading", { name: "WorkBuddy 国内版" }).closest(".group");
    fireEvent.click(within(card).getByRole("button", { name: "今日未领取 · 标记已领取" }));
    fireEvent.click(within(card).getByRole("button", { name: "本月未领取 · 标记已领取" }));
    act(() => { window.dispatchEvent(new Event("focus")); });
    expect(within(card).getByRole("button", { name: "今日已领取（{{date}}）" })).toHaveAttribute("aria-pressed", "true");
    expect(within(card).getByRole("button", { name: "本月已领取（{{date}}）" })).toHaveAttribute("aria-pressed", "true");
  });

  it("英文界面下国际卡显示英文内容（纯中国卡保持中文）", async () => {
    const { getCopyLocale } = await import("../lib/copy");
    getCopyLocale.mockReturnValue("en");
    render(
      <ToastProvider>
        <PerksPage />
      </ToastProvider>
    );

    // 国际卡（有英文 overlay）：智谱双站卡显示英文卡名与英文描述
    expect(screen.getByText(/Zhipu Open Platform/)).toBeInTheDocument();
    expect(screen.getByText(/An AI-first code editor by Anysphere/)).toBeInTheDocument();
    expect(screen.getByText(/DeepSeek-V4\.1-Flash is free from 2026-12-01 through 2026-12-14/)).toBeInTheDocument();
    expect(screen.getByText(/The Hy4 flash free window is extended through 2026-12-31 23:59/)).toBeInTheDocument();
    // 纯中国卡无 overlay，保持中文
    expect(screen.getByRole("heading", { level: 3, name: /阿里百炼/ })).toBeInTheDocument();
    const names = screen.getAllByRole("heading", { level: 3 }).map((node) => node.textContent);
    expect(names).toEqual(ORDERED_IDS.map((id) => localizePerk(PERK_PROVIDERS.find((row) => row.id === id), "en").name));
    getCopyLocale.mockReturnValue("zh");
  });
});
