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

describe("PerksPage", () => {
  beforeEach(() => {
    localStorage.clear();
    getCopyLocale.mockReturnValue("zh");
    // AIHOT 快照是后台补充：默认给个失败响应，别让 jsdom 真去发请求。
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve({ ok: false })));
  });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
  it("renders all providers in bilingual A-Z order including usable Agent cards", () => {
    render(
      <ToastProvider>
        <PerksPage />
      </ToastProvider>
    );

    const names = screen.getAllByRole("heading", { level: 3 }).map((node) => node.textContent);
    expect(names).toEqual(ORDERED_IDS.map((id) => PERK_PROVIDERS.find((row) => row.id === id).name));
    expect(names.filter((name) => name === "Agent Router")).toHaveLength(1);
    expect(names.filter((name) => name === "Agent2API (开源本地网关)")).toHaveLength(1);
  });

  it("renders page header and provider cards", () => {
    render(
      <ToastProvider>
        <PerksPage />
      </ToastProvider>
    );

    expect(screen.getByText("福利指南")).toBeInTheDocument();
    expect(screen.getByText("全部服务商")).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 3, name: /智谱开放平台/ })).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 3, name: /硅基流动/ })).toBeInTheDocument();
  });

  it("shows the AIHOT freshness badge once the snapshot arrives, and a delisting hint when dropped", async () => {
    fetch.mockImplementation((url) => {
      if (String(url).includes("aihot-free-tokens")) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            schema: 1,
            items: [
              { id: "doubao-daily-200", provider: "豆包", verified_at: "2026-11-10T02:00:00.000Z" },
              { id: "trae-cn-monthly", provider: "字节 TRAE", verified_at: "2026-11-09T02:00:00.000Z" },
            ],
            dropped_providers: [],
          }),
        });
      }
      return Promise.resolve({ ok: false });
    });
    render(
      <ToastProvider>
        <PerksPage />
      </ToastProvider>
    );
    // 豆包工作 + TRAE CN + TRAE 国际版 三张卡拿到角标（copy 模板原文断言）
    await waitFor(() => expect(screen.getAllByText("AIHOT 核对 {{date}}").length).toBe(3));
    // 没覆盖的卡（如 Agent2API）不打角标 —— 缺席不算下架，不误报
    const agent2apiCard = screen.getByRole("heading", { level: 3, name: "Agent2API (开源本地网关)" }).closest("div.group");
    expect(agent2apiCard.textContent).not.toContain("AIHOT 核对");
  });

  it("flags a delisted provider only when AIHOT covered it last snapshot and not now", async () => {
    fetch.mockImplementation((url) => {
      if (String(url).includes("aihot-free-tokens")) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            schema: 1,
            items: [
              { id: "doubao-daily-200", provider: "豆包", verified_at: "2026-11-10T02:00:00.000Z" },
            ],
            dropped_providers: ["字节 TRAE"],
          }),
        });
      }
      return Promise.resolve({ ok: false });
    });
    render(
      <ToastProvider>
        <PerksPage />
      </ToastProvider>
    );
    // 字节 TRAE 上轮在架本轮消失 → TRAE 两张卡出下架提示；豆包还在架不出
    await waitFor(() => expect(screen.getAllByText("AIHOT 最新快照已无此家福利").length).toBe(2));
    const doubaoCard = screen.getByRole("heading", { name: "豆包工作 (Doubao Work)" }).closest("div.group");
    expect(doubaoCard.textContent).not.toContain("AIHOT 最新快照已无此家福利");
  });

  it("AIHOT 下架→绝版联动守卫：声明周期卡盖章 + AIHOT 出身卡白名单豁免（站主 2026-11-16）", () => {
    const aihotIndex = { byProvider: new Map(), dropped: new Set(["字节 TRAE", "腾讯 WorkBuddy", "Devin Desktop"]) };
    // 声明了领取周期（category 或 claimCycles）→ AIHOT 下架照常盖章
    expect(shouldSealByAihotDrop({ id: "trae_cn", category: ["client", "daily_claim"] }, aihotIndex)).toBe(true);
    expect(shouldSealByAihotDrop({ id: "workbuddy_intl", claimCycles: ["daily", "monthly"] }, aihotIndex)).toBe(true);
    // 白名单豁免（站主拍板）：AIHOT 出身卡主体就是活动，未声明周期也下架即盖章
    expect(shouldSealByAihotDrop({ id: "devin", category: ["featured"] }, aihotIndex)).toBe(true);
    // 白名单豁免也只对「真的被下架」生效
    expect(shouldSealByAihotDrop({ id: "devin", category: ["featured"] }, { byProvider: new Map(), dropped: new Set() })).toBe(false);
    // 信息位平台卡（deepseek 2026-11-16 已解除映射）：AIHOT 条目只是注脚，下架不盖章
    expect(shouldSealByAihotDrop({ id: "deepseek", category: ["featured"] }, aihotIndex)).toBe(false);
    // 守卫判据本身：未声明周期卡不算（getPerkClaimCycles 的 ["once"] 兜底不是声明）
    expect(advertisesClaimCycles({ category: ["featured"] })).toBe(false);
    expect(advertisesClaimCycles({ category: ["client", "daily_claim"] })).toBe(true);
    expect(advertisesClaimCycles({ claimCycles: ["once"] })).toBe(true);
    expect(advertisesClaimCycles({ claimCycles: ["bogus"] })).toBe(false);
    expect(advertisesClaimCycles({ claimCycles: [] })).toBe(false);
  });

  it("builds a prefilled GitHub issue URL for a perk card", () => {
    const url = buildPerksFeedbackUrl({
      id: "apigoto",
      name: "APIGOTO",
      badge: "订阅制改版：PLUS 约6折 / PROX10 约5折",
      checkedAt: "2026-11-02",
      sourceUrl: "https://www.apigoto.com",
    });
    expect(url.startsWith("https://github.com/01UNCLEDOG01/TokenTracker-Plus/issues/new?title=")).toBe(true);
    expect(url).toContain(encodeURIComponent("[福利口径反馈] APIGOTO（apigoto）"));
    expect(url).toContain(encodeURIComponent("- 当前徽标：订阅制改版：PLUS 约6折 / PROX10 约5折"));
    expect(url).toContain(encodeURIComponent("- 卡片核对日期：2026-11-02"));
  });

  it("renders a per-card feedback link that opens a prefilled issue", () => {
    render(
      <ToastProvider>
        <PerksPage />
      </ToastProvider>
    );
    const links = screen.getAllByText(zhCore["perks.card.feedback"]).map((node) => node.closest("a"));
    expect(links.length).toBeGreaterThanOrEqual(1);
    expect(links[0].getAttribute("href")).toContain("github.com/01UNCLEDOG01/TokenTracker-Plus/issues/new");
    expect(links[0].getAttribute("href")).toContain(encodeURIComponent("id: "));
  });

  it("filters providers by search query", () => {
    render(
      <ToastProvider>
        <PerksPage />
      </ToastProvider>
    );

    const input = screen.getByPlaceholderText(/搜索服务商/);
    fireEvent.change(input, { target: { value: "硅基流动" } });

    expect(screen.getByRole("heading", { level: 3, name: /硅基流动/ })).toBeInTheDocument();
    expect(screen.queryByText(/智谱开放平台/)).not.toBeInTheDocument();
  });

  it("短 ASCII 查询只搜名称（站主 2026-11-14：\"ag\" 不该撞 AutoClaw 的「一键安装Agent」徽章）", () => {
    render(
      <ToastProvider>
        <PerksPage />
      </ToastProvider>
    );

    const input = screen.getByPlaceholderText(/搜索服务商/);
    // 名称含 ag 的卡命中
    fireEvent.change(input, { target: { value: "ag" } });
    expect(screen.getByRole("heading", { level: 3, name: /Agent Router/ })).toBeInTheDocument();
    expect(screen.getAllByRole("heading", { level: 3, name: /Agnes AI/ }).length).toBe(2);
    // AutoClaw 名称无 ag——徽章「一键安装Agent」的词内子串不算命中
    expect(screen.queryByRole("heading", { level: 3, name: /AutoClaw 国内版/ })).not.toBeInTheDocument();
    // "to"：名称含 to（Today/APIGOTO/AutoClaw）命中
    fireEvent.change(input, { target: { value: "to" } });
    expect(screen.getByRole("heading", { level: 3, name: /Today \(中国版\)/ })).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 3, name: /AutoClaw 国内版/ })).toBeInTheDocument();
    // 中文 2 字查询保持全字段召回（CJK 无词内子串噪音）：「签到」命中 tags
    fireEvent.change(input, { target: { value: "签到" } });
    expect(screen.getByRole("heading", { level: 3, name: /Agent2API/ })).toBeInTheDocument();
    // ≥3 字符 ASCII 恢复全字段（描述参与）
    fireEvent.change(input, { target: { value: "agent" } });
    expect(screen.getByRole("heading", { level: 3, name: /Agent Router/ })).toBeInTheDocument();
  });

  it("搜索「千问」命中千问办公，但不再误命中已下架千问模型的 Loomy", () => {
    render(<ToastProvider><PerksPage /></ToastProvider>);
    fireEvent.change(screen.getByPlaceholderText(/搜索服务商/), { target: { value: "千问" } });
    expect(screen.getByRole("heading", { level: 3, name: "千问办公 (QwenWork)" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 3, name: "千问办公（新人福利）" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { level: 3, name: /讯飞 Loomy/ })).not.toBeInTheDocument();
  });

  it("applies search and claimed state together", () => {
    localStorage.setItem("tokentracker.perks.claims.v1", JSON.stringify({ agentrouter: getPerkClaimDay() }));
    render(<ToastProvider><PerksPage /></ToastProvider>);
    fireEvent.click(screen.getByText("已领取").closest("button"));
    expect(screen.queryByRole("heading", { name: "Agent2API (开源本地网关)" })).not.toBeInTheDocument();
    fireEvent.change(screen.getByPlaceholderText(/搜索服务商/), { target: { value: "Agent" } });
    expect(screen.getByRole("heading", { name: "Agent Router" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Agent2API (开源本地网关)" })).not.toBeInTheDocument();
    localStorage.clear();
  });

  it("filters providers by category tab", () => {
    render(
      <ToastProvider>
        <PerksPage />
      </ToastProvider>
    );

    const clientTab = screen.getByText("客户端/工作台");
    fireEvent.click(clientTab);

    expect(screen.getAllByText(/WorkBuddy/)[0]).toBeInTheDocument();
    expect(screen.queryByText(/DeepSeek 官方开放平台/)).not.toBeInTheDocument();
  });
});
