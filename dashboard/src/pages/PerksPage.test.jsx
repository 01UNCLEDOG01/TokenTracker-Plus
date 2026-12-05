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

const ORDERED_IDS = [
  "ace_music", "agent2api", "agentrouter", "agnes", "agnes_web", "qwen", "amd_token_factory", "ant_ling",
  "apigoto", "assemblyai", "autoclaw", "autoclaw_intl", "wenxin", "qianfan", "bigmodel", "catpaw", "cerebras",
  "cloudflare_workers_ai", "huawei_codearts", "cola", "tuanjie_cowork", "cursor", "deepgram", "deepseek", "devin", "dots", "doubaowork",
  "drex", "ekhos", "elevenlabs", "google_ai_studio", "groq", "siliconflow", "scnet", "hark", "officeace", "volcengine",
  "astudio", "spark", "intern_inkstone", "joycode", "tokenrhythm", "juflowai", "livekit", "longcat",
  "loomy", "meoo", "minicpm_ocr", "minimax_code", "minimax", "mobileclaw", "modelscope", "monkeycode", "muse_ai", "nvidia_nim", "opencode",
  "opencode_go", "openrouter", "qwen_work", "qiniu", "qoder_cn", "qoder", "raccoon", "reducto", "rime",
  "sensenova", "somark", "stepaudio", "teleagent", "teleai_open", "telnyx", "tencent_adp", "edgeone", "tencent_ima", "tencent_ima_once", "tokenhub", "today_cn",
  "trae_cn", "trae", "unisound_maas", "vyceai", "wechat_miniprogram", "workbuddy_intl", "workbuddy", "wps_lingxi",
  "zcode", "zcode_intl", "zed",
];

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
    expect(screen.getByRole("heading", { level: 3, name: /千问办公/ })).toBeInTheDocument();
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

    // 标记指定卡片，避免把领取功能与列表位置绑在一起。
    const agnesCard = screen.getByRole("heading", { name: "Agnes AI" }).closest(".group");
    fireEvent.click(within(agnesCard).getByRole("button", { name: "标记已领取" }));
    expect(screen.getAllByText("已领取（{{date}}）")).toHaveLength(1);

    // 切到「已领取」：只剩被标记的那张卡（其他卡不可见）
    fireEvent.click(screen.getByText("已领取").closest("button"));
    expect(screen.getAllByText("Agnes AI").length).toBeGreaterThanOrEqual(1);
    expect(screen.queryAllByText(/硅基流动/).length).toBe(0);

    // 切到「未标记」：标记过的卡隐藏
    fireEvent.click(screen.getByText("待领取").closest("button"));
    expect(screen.queryAllByText("Agnes AI").length).toBe(0);
    expect(screen.getAllByText(/硅基流动/).length).toBeGreaterThanOrEqual(1);

    // 回到「全部」：全量恢复
    fireEvent.click(screen.getByText("全部").closest("button"));
    expect(screen.getAllByText("Agnes AI").length).toBeGreaterThanOrEqual(1);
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

  it("AIHOT 式卡册：常驻页首、统计头、暗卡悬念、收卡进度、圆点翻页", { timeout: 30_000 }, async () => {
    // AIHOT 截止联动（站主 2026-11-14：AIHOT 列表红字「还剩 N 天」同源数据）：
    // mock 一条 2 天后截止的 deal（映射第一页的 ACE Music，从未领取=ghost 正面）
    // → 小卡显示红字「还剩 2 天」
    vi.stubGlobal("fetch", vi.fn((url) => {
      if (String(url).includes("aihot-free-tokens")) {
        const ends = new Date(Date.now() + 2 * 86400000).toISOString();
        return Promise.resolve({
          ok: true,
          json: async () => ({
            schema: 1,
            items: [{ id: "ace-music-invite", kind: "limited", provider: "智谱 ZCode", title: "ZCode 邀请送积分", ends_at: ends, verified_at: "2026-11-14T02:00:00.000Z", counted: true }],
            dropped_providers: [],
          }),
        });
      }
      return Promise.resolve({ ok: false });
    }));
    localStorage.setItem("tokentracker.perks.claims.v3", JSON.stringify({
      schema: 3,
      providers: {
        // minimax_code：连领 31 次（tier 4）且今天领过 → 翻成正面揭示（图3）
        minimax_code: { daily: { last: getPerkClaimDay(), count: 31 } },
        // qoder（国际版）：HungerG 结束且无其它免费领取 → 绝版纸卡 + 章 + ×8
        qoder: { daily: { last: "2020-01-01", count: 8 } },
        // agentrouter：领过 1 次、今天没领 → 青色卡背等待态（图2，×1）
        agentrouter: { daily: { last: "2020-01-01", count: 1 } },
      },
    }));
    render(
      <ToastProvider>
        <PerksPage />
      </ToastProvider>
    );

    // AIHOT 快照异步落地（fetch mock）后才生成截止小字
    await waitFor(() => expect(document.querySelector('[data-perk-id="zcode"] .perk-cd-end')).toBeTruthy());

    // 卡册常驻：不需要切换按钮，页首直接有「我的卡册」+ 统计头
    expect(screen.getByText("我的卡册")).toBeInTheDocument();
    expect(screen.getByText("今日可领取福利估值")).toBeInTheDocument();
    expect(screen.getByText("本月已标记领取估值")).toBeInTheDocument();
    expect(screen.getByText("下次刷新")).toBeInTheDocument();
    expect(screen.getByText(/{{collected}} \/ {{total}} 张已收/)).toBeInTheDocument();
    // qoder_cn retired → 统计行 + 玻璃柜各带一份绝版计数
    expect(screen.getAllByText(/绝版 \{\{count\}\} 张/).length).toBeGreaterThanOrEqual(1);
    // 倒计时按 HH:MM:SS 每秒跳
    expect(document.body.textContent).toMatch(/\d{2}:\d{2}:\d{2}/);

    // 卡牌带：按价值档位色从琥珀排到灰（站主 2026-11-12），不管领取状态；
    // 绝版卡移出主卡册进玻璃柜
    const album = screen.getByText("我的卡册").closest("div.mb-8");
    const cards = [...album.querySelectorAll(".perk-mini")];
    expect(cards.length).toBe(18); // 每页 18 张（两排×9）
    // 拟物吸收（AIHOT .ft-mount 同款）：每张卡底下都有虚线卡座
    for (const card of cards) {
      expect(card.querySelector(".perk-mount")).toBeTruthy();
    }
    // 装订页容器（.ft-pg 同款装订孔在 CSS，容器类挂上即可）
    expect(album.querySelector(".perk-binder")).toBeTruthy();
    // 档位排序不变式：任意相邻两张，前者的档位权重不低于后者（琥珀→灰）
    const TIER_RANK = { amber: 5, rose: 4, purple: 3, blue: 2, success: 1, neutral: 0 };
    const rankOf = (card) => {
      const id = card.getAttribute("aria-label").split(" — ")[0];
      const row = PERK_PROVIDERS.find((r) => r.name === id);
      return TIER_RANK[row?.badgeType] ?? 0;
    };
    for (let idx = 1; idx < cards.length; idx += 1) {
      expect(rankOf(cards[idx - 1])).toBeGreaterThanOrEqual(rankOf(cards[idx]));
    }
    // 琥珀档全部排在页首；Loomy 降 rose 后当前为 6 家（多周期卡会占多个小卡位）
    expect(cards[0].getAttribute("aria-label")).toMatch(/讯飞星火/);
    expect(cards.slice(0, 6).every((card) => rankOf(card) === 5)).toBe(true);
    // 双形态：qoder_cn 日常卡仍在卡册（绝版副本另在玻璃柜）
    // 今天领过 = 翻成正面揭示（AIHOT 图3），×31 画在正面右下
    //（minimax 是蓝档，档位排序后落在后面的页——逐页找）
    const dotsForSearch = [...album.querySelectorAll("button")].filter(function (b) { return b.className.includes("rounded-full") && !b.querySelector("svg"); });
    let minimaxCard = null;
    for (let page = 0; page < dotsForSearch.length && !minimaxCard; page += 1) {
      fireEvent.click(dotsForSearch[page]);
      minimaxCard = [...album.querySelectorAll(".perk-mini")].find(function (card) { return card.textContent.includes("×31"); }) || null;
    }
    expect(minimaxCard).toBeTruthy();
    expect(minimaxCard.className).toContain("is-collected");
    expect(minimaxCard.querySelector(".perk-card-front")).toBeTruthy();
    expect(minimaxCard.querySelector(".perk-card-back")).toBeNull();
    // 卡堆层叠 v2（AIHOT .ft-deck 同款）：streak=31 → 底下 2 张底牌（封顶 2 张），
    // ×N 徽章挂到卡外右下角（.perk-cnt），不再内嵌在卡面里
    expect(minimaxCard.querySelectorAll(".perk-deck").length).toBe(2);
    expect(minimaxCard.querySelector(".perk-cnt")).toBeTruthy();
    expect(minimaxCard.querySelector(".perk-cnt").textContent).toBe("×31");
    // 以前领过、今天没领 = 青色卡背等待态（AIHOT 图2），×N 挂卡外
    //（新口径下 is-uncollected+back 的第一张可能是从未领取的卡——限定带 ×N 徽章）
    const waitingBack = cards.find((card) => card.className.includes("is-uncollected") && card.querySelector(".perk-card-back") && card.querySelector(".perk-cnt"));
    expect(waitingBack).toBeTruthy();
    expect(waitingBack.textContent).toContain("×");
    // streak=1 只有卡本体，不垫底牌（底牌从第 2 次领取开始堆）
    expect(waitingBack.querySelectorAll(".perk-deck").length).toBe(0);
    // 卡背水印字（.ft-cd-back-mark 同款）
    expect(waitingBack.querySelector(".perk-back-mark")?.textContent).toBe("TT PLUS");
    // 站主 2026-11-14 定谳（实扒 AIHOT .ft-cd-ghost）：从没领过的卡 = 灰暗正面
    // （正面挂着 perk-card-ghost：opacity .62 沉底 + 无阴影），不翻背、无 ×N
    const ghostFront = cards.find((card) =>
      card.className.includes("is-uncollected") &&
      card.querySelector(".perk-card-front.perk-card-ghost") &&
      !card.querySelector(".perk-card-back"),
    );
    expect(ghostFront).toBeTruthy();
    expect(ghostFront.textContent).not.toContain("×");
    expect(ghostFront.querySelectorAll(".perk-deck").length).toBe(0);
    // AIHOT 截止联动（站主 2026-11-14）：mock 的 ZCode deal 2 天后截止 →
    // 从未领取（ghost 正面、渲染页内）的 zcode 卡显示红字「还剩 2 天」（≤3 天 hot 类）
    const endBadge = document.querySelector('[data-perk-id="zcode"] .perk-cd-end');
    expect(endBadge).toBeTruthy();
    expect(endBadge.textContent).toBe("还剩 2 天");
    expect(endBadge.className).toContain("perk-cd-end-hot");
    // retired 卡（Qoder 国际版 HungerG 已结束）：玻璃柜里的做旧纸卡 + 绝版章 +
    // 「N 个绝版活动」小字；同一张卡的日常形态仍留在主卡册（两个形态并存）
    const sealedCard = [...document.querySelectorAll(".perk-mini")].find((card) => card.querySelector(".perk-seal"));
    expect(sealedCard).toBeTruthy();
    expect(sealedCard.querySelector(".perk-card-aged")).toBeTruthy();
    expect(sealedCard.closest(".perk-vitrine")).toBeTruthy();
    // 绝版玻璃柜副本恒为单卡，不垫底牌（streak=8 也不堆），角标留在卡内做旧
    expect(sealedCard.querySelectorAll(".perk-deck").length).toBe(0);
    expect(sealedCard.querySelector(".perk-cnt")).toBeNull();
    expect(screen.getAllByText(/{{count}} 个绝版活动/).length).toBeGreaterThanOrEqual(1);
    // 日常形态并存：主卡册里也有 Qoder 国际版（不带章）——档位排序后可能在后面的页，逐页找
    const stripDots = [...document.querySelectorAll("button")].filter(function (b) { return b.className.includes("rounded-full") && !b.querySelector("svg"); });
    let albumQoder = false;
    for (let page = 0; page < stripDots.length && !albumQoder; page += 1) {
      fireEvent.click(stripDots[page]);
      albumQoder = [...document.querySelectorAll(".perk-mini")]
        .some((card) => card.getAttribute("aria-label").startsWith("Qoder (国际版)") && !card.querySelector(".perk-seal"));
    }
    expect(albumQoder).toBe(true);

    // 圆点翻页：每周期独立成卡后总卡数变化（54 家 × 各自周期数），
    // 页数 = ceil(总数 / 18)，圆点数量随总页数动态断言
    const dots = [...album.querySelectorAll("button")].filter(function (b) { return b.className.includes("rounded-full") && !b.querySelector("svg"); });
    expect(dots.length).toBeGreaterThanOrEqual(3);
    fireEvent.click(dots[2]);
    // 翻到第 3 页仍然有小卡（尾页是 A-Z 尾部品牌）
    expect(album.querySelectorAll(".perk-mini").length).toBeGreaterThan(0);
    // KI-092: the album case walks several pages and mounts the full 54-provider
    // card book. Under the full-suite parallel run that exceeds vitest's 5s
    // default wall clock even though the case passes 42/42 on its own. Give
    // this one case a bounded longer budget instead of widening the global
    // timeout for every test.
  });

  it("retiredActivityCount：玻璃柜显示已绝版活动数，缺省至少 1 个", () => {
    expect(retiredActivityCount({ retiredActivityCount: 2 })).toBe(2);
    expect(retiredActivityCount({ retiredActivityCount: 0 })).toBe(1);
    expect(retiredActivityCount({})).toBe(1);
  });

  it("albumBrightnessTier：AIHOT 式 7/15/30 分档，once 领过即亮", () => {
    expect(albumBrightnessTier(0)).toBe(0);
    expect(albumBrightnessTier(1)).toBe(1);
    expect(albumBrightnessTier(6)).toBe(1);
    expect(albumBrightnessTier(7)).toBe(2);
    expect(albumBrightnessTier(14)).toBe(2);
    expect(albumBrightnessTier(15)).toBe(3);
    expect(albumBrightnessTier(29)).toBe(3);
    expect(albumBrightnessTier(30)).toBe(4);
    expect(albumBrightnessTier(999)).toBe(4);
    expect(albumBrightnessTier(-1)).toBe(0);
    expect(albumBrightnessTier(NaN)).toBe(0);
    expect(ALBUM_PAGE_SIZE).toBe(18);
  });

  it("卡册小卡点击弹出详情弹窗（不滚动跳转），弹窗内标记领取后自动关闭并原地翻牌", async () => {
    localStorage.clear();
    render(
      <ToastProvider>
        <PerksPage />
      </ToastProvider>
    );

    // 卡册小卡一律「查看详情」入口（站主 2026-11-13 ②：弹窗替代来回跳转）
    const cards = screen.getAllByTitle("查看详情");
    expect(cards.length).toBeGreaterThanOrEqual(18);
    const firstCard = cards[0];
    const miniName = firstCard.getAttribute("aria-label").split(" — ")[0];
    expect(miniName.length).toBeGreaterThan(0);

    fireEvent.click(firstCard);
    const dialog = screen.getByRole("dialog", { name: miniName });
    expect(dialog).toBeTruthy();
    // 弹窗里可直接标记领取
    fireEvent.click(within(dialog).getByRole("button", { name: /标记已领取/ }));
    // 标记后弹窗自动关闭
    expect(screen.queryByRole("dialog", { name: miniName })).toBeNull();
    // 350ms 后卡册原地翻牌（flip-key 递增）
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 500)); });
    const flipped = [...document.querySelectorAll(".perk-mini")]
      .find((node) => (node.getAttribute("aria-label") || "").startsWith(miniName));
    expect(flipped?.getAttribute("data-flip-key")).toBe("1");
  });

  it("领取翻面：等待态青背（图2）翻成正面揭示（图3），flip-key 递增且按钮禁用", async () => {
    localStorage.setItem("tokentracker.perks.claims.v3", JSON.stringify({
      schema: 3,
      providers: {
        // agentrouter 已收 ×3（daily 今天未领）→ 等待态青背（图2）
        agentrouter: { daily: { last: "2020-01-01", count: 3 } },
      },
    }));
    render(
      <ToastProvider>
        <PerksPage />
      </ToastProvider>
    );

    // 卡册里的等待卡（×3 青背）在第一页，data-flip-key 初始 0
    const album = screen.getByText("我的卡册").closest("div.mb-8");
    // agentrouter 蓝档排在后面页：逐页找到那张等待态（×3 青背）卡
    const pagerDots = [...album.querySelectorAll("button")].filter(function (b) { return b.className.includes("rounded-full") && !b.querySelector("svg"); });
    let miniWithStreak = null;
    for (let page = 0; page < pagerDots.length && !miniWithStreak; page += 1) {
      fireEvent.click(pagerDots[page]);
      miniWithStreak = [...album.querySelectorAll(".perk-mini")]
        .find(function (node) { return node.textContent.includes("×3") && node.className.includes("is-uncollected"); }) || null;
    }
    expect(miniWithStreak).toBeTruthy();
    expect(miniWithStreak.querySelector(".perk-card-back")).toBeTruthy();
    expect(miniWithStreak.getAttribute("data-flip-key")).toBe("0");

    // 明细卡上标记今日已领取 → streak +1 → 正面节点重建（翻面：图2→图3）
    const detail = screen.getByRole("heading", { name: "Agent Router" }).closest(".group");
    fireEvent.click(within(detail).getByRole("button", { name: "今日未领取 · 标记已领取" }));
    // 翻面延迟 900ms 等平滑滚动回卡册到位（站主 2026-11-13：翻面不能抢在
    // 滚动前面放完），断言等它落地
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 1000)); });
    expect(miniWithStreak.getAttribute("data-flip-key")).toBe("1");

    // 已领取按钮禁用（AIHOT 口径：领了就是领了）——streak 不变 → 不重播，
    // 正面保持（今天领过 = 揭示态，直到次日自动翻回等待青背）
    expect(within(detail).getByRole("button", { name: "今日已领取（{{date}}）" })).toBeDisabled();
    fireEvent.click(within(detail).getByRole("button", { name: "今日已领取（{{date}}）" }));
    expect(miniWithStreak.className).toContain("is-collected");
    expect(miniWithStreak.querySelector(".perk-card-front")).toBeTruthy();
    expect(miniWithStreak.getAttribute("data-flip-key")).toBe("1");
  });


  it("统计头：本月已领到/累计领取走自家审计价（AIHOT 未定价也出数）", () => {
    const day = getPerkClaimDay();
    localStorage.setItem(PERKS_CLAIMS_KEY, JSON.stringify({
      schema: 3,
      providers: {
        // minimax_code 日签 31 次 × ¥3.56 = 110.36（审计价，AIHOT 已摘价）
        minimax_code: { daily: { last: "2020-01-01", count: 31 } },
        // ant_ling 月领本月已领 × ¥10
        ant_ling: { monthly: { last: day, count: 1 } },
      },
    }));
    render(
      <ToastProvider>
        <PerksPage />
      </ToastProvider>
    );
    // 累计 = 110.36 + 10 = 120.36 → ¥120；本月已领到 = ¥10（断言收敛到统计行内，
    // 避免和卡片正文里的 ¥120 撞车）
    const totalRow = screen.getByText("累计已标记领取估值").closest("div");
    expect(within(totalRow).getByText("¥120")).toBeInTheDocument();
    const monthRow = screen.getByText("本月已标记领取估值").closest("div");
    expect(within(monthRow).getByText("¥10")).toBeInTheDocument();
  });

  it("补记实际领取日：月领卡把标记日回改到真实领取日，计数不变", () => {
    // 月领只在本月可见（PerkCard 的月领补记限本月内），所以标记日取当前月：
    // 写死 2026-11-05 的话，日历跨月后这张卡就不再是「已领取」，测试必红。
    const today = getPerkClaimDay();
    const monthStart = `${today.slice(0, 7)}-01`;
    localStorage.setItem(PERKS_CLAIMS_KEY, JSON.stringify({
      schema: 3,
      providers: {
        // ant_ling 月领标记（月领卡只有一张有补记入口）
        ant_ling: { monthly: { last: today, count: 1 } },
      },
    }));
    const { container } = render(
      <ToastProvider>
        <PerksPage />
      </ToastProvider>
    );
    fireEvent.click(screen.getByRole("button", { name: "补记实际领取日" }));
    const input = container.querySelector('input[type="date"]');
    expect(input).toBeTruthy();
    expect(input.getAttribute("max")).toBe(getPerkClaimDay());
    fireEvent.change(input, { target: { value: monthStart } });
    const stored = JSON.parse(localStorage.getItem(PERKS_CLAIMS_KEY));
    expect(stored.providers.ant_ling.monthly.last).toBe(monthStart);
    expect(stored.providers.ant_ling.monthly.count).toBe(1);
  });

  it("明细卡行内标记已领取：滚回卡册对应小卡并在到位后翻牌", async () => {
    localStorage.clear();
    render(
      <ToastProvider>
        <PerksPage />
      </ToastProvider>
    );

    // 行内详情卡标记（弹窗之外的入口同样要出翻牌特效，站主 2026-11-13）。
    // 用第一页的讯飞星火（agnes 排在后面的页，卡册只渲染当前页）。
    const detail = screen.getByRole("heading", { name: /讯飞星火/ }).closest(".group");
    fireEvent.click(within(detail).getByRole("button", { name: "标记已领取" }));
    // 行内路径：先滚回卡册小卡，900ms 后翻牌
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 1100)); });
    const card = [...document.querySelectorAll(".perk-mini")]
      .find((node) => node.getAttribute("data-perk-id") === "spark");
    expect(card).toBeTruthy();
    expect(card.getAttribute("data-flip-key")).toBe("1");
  });

  it("「待领取」筛选下从弹窗标记：卡片暂留在卡册里播完翻面再移除", async () => {
    localStorage.clear();
    render(
      <ToastProvider>
        <PerksPage />
      </ToastProvider>
    );
    fireEvent.click(screen.getByText("待领取").closest("button"));
    const album = screen.getByText("我的卡册").closest("div.mb-8");
    const first = [...album.querySelectorAll(".perk-mini")][0];
    expect(first).toBeTruthy();
    const miniName = (first.getAttribute("aria-label") || "").split(" — ")[0];
    fireEvent.click(first);
    const dialog = screen.getByRole("dialog", { name: miniName });
    fireEvent.click(within(dialog).getByRole("button", { name: /标记已领取/ }));
    // 翻面窗口内卡片仍在（不被「待领取」筛选瞬移走）
    const present = () => [...album.querySelectorAll(".perk-mini")]
      .some((node) => (node.getAttribute("aria-label") || "").startsWith(miniName));
    expect(present()).toBe(true);
    // 1.6s 后按筛选规则移除
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 1900)); });
    expect(present()).toBe(false);
  });

  it("绝版卡点击弹窗：展示已下线福利详情（面值条写限时福利，非 faceValue）", async () => {
    localStorage.setItem("tokentracker.perks.claims.v3", JSON.stringify({
      schema: 3,
      providers: {
        qoder: { daily: { last: "2020-01-01", count: 8 } },
      },
    }));
    render(
      <ToastProvider>
        <PerksPage />
      </ToastProvider>
    );

    // 玻璃柜里的绝版卡：面值条显示 retiredDeal.label 而非 AIHOT faceValue。
    // Qoder CN 仍有一个生效中的新户礼品卡（至 2026-12-21），所以整卡不再绝版；
    // 用仍绝版的 Qoder 国际版验证玻璃柜。
    const sealedMini = [...document.querySelectorAll('.perk-mini[data-perk-id="qoder"]')]
      .find((card) => card.querySelector(".perk-seal"));
    expect(sealedMini).toBeTruthy();
    expect(sealedMini.textContent).toContain("模型限时免费");
    expect(sealedMini.querySelector(".perk-card-aged")).toBeTruthy();
    expect(document.querySelector('.perk-mini[data-perk-id="qoder_cn"] .perk-seal')).toBeNull();

    // 初始无弹窗 → 点击绝版卡 → 弹窗出现（标题=卡名 + 详情文案）
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(sealedMini);
    const dialog = screen.getByRole("dialog");
    expect(dialog.textContent).toContain("Qoder (国际版)");
    expect(dialog.textContent).toContain("模型限时免费");
    expect(dialog.textContent).toContain("已下线");

    // 点背景关闭
    fireEvent.click(dialog);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("价值等级筛选：点六色 chip 后只保留该档卡片，计数与数据一致", () => {
    render(
      <ToastProvider>
        <PerksPage />
      </ToastProvider>
    );

    const legendButtons = screen
      .getAllByRole("button")
      .filter((btn) => btn.getAttribute("aria-pressed") !== null && /小额免费|中等免费/.test(btn.textContent));
    expect(legendButtons.length).toBeGreaterThan(0);
    const successChip = legendButtons.find((btn) => btn.textContent.includes("小额免费"));
    fireEvent.click(successChip);

    const expected = PERK_PROVIDERS.filter((row) => row.badgeType === "success").length;
    expect(expected).toBeGreaterThan(0);
    expect(screen.getAllByRole("heading", { level: 3 })).toHaveLength(expected);

    // 再点一次同一 chip 回到全部档位
    fireEvent.click(successChip);
    expect(screen.getAllByRole("heading", { level: 3 })).toHaveLength(PERK_PROVIDERS.length);
  });

  it("卡册小卡带价值等级色条，与六档一一对应", () => {
    render(
      <ToastProvider>
        <PerksPage />
      </ToastProvider>
    );

    const album = screen.getByText("我的卡册").closest("div.mb-8").parentElement;
    const cards = [...album.querySelectorAll(".perk-mini")];
    expect(cards.length).toBe(ALBUM_PAGE_SIZE);
    const strip = [...cards[0].querySelectorAll("span[aria-hidden='true']")].find((node) =>
      node.className.includes("bottom-0"),
    );
    expect(strip).toBeTruthy();
    // 色条只用六档实色之一
    const tiers = ["bg-oai-gray-400", "bg-emerald-500", "bg-sky-500", "bg-purple-500", "bg-rose-500", "bg-amber-500"];
    expect(tiers.some((cls) => strip.className.includes(cls))).toBe(true);
  });

  it("perkDaysLeft：按北京时间自然日算剩余天数，过期判定为已结束", () => {
    const now = Date.parse("2026-11-12T01:00:00+08:00");
    expect(perkDaysLeft(undefined, now)).toBeNull();
    expect(perkDaysLeft("2026-11-13", now)).toMatchObject({ ended: false, days: 2 });
    expect(perkDaysLeft("2026-11-30", now)).toMatchObject({ ended: false, days: 19 });
    expect(perkDaysLeft("2026-11-11", now)).toMatchObject({ ended: true, days: 0 });
    expect(perkDaysLeft("not-a-date", now)).toBeNull();
  });

  it("cardRarity：五档阈值（daily 7/15/30/60/90、monthly 1/2/3/4/5、once ¥1/10/20/50/100 → 蓝/铜/银/金/闪）", () => {
    // 每天能领的
    expect(cardRarity({ daily: 6 })).toBeNull();
    expect(cardRarity({ daily: 7 })).toBe("blue");
    expect(cardRarity({ daily: 15 })).toBe("bronze");
    expect(cardRarity({ daily: 30 })).toBe("silver");
    expect(cardRarity({ daily: 60 })).toBe("gold");
    expect(cardRarity({ daily: 90 })).toBe("holo");
    expect(cardRarity({ daily: 120 })).toBe("holo");
    // 每月能领的
    expect(cardRarity({ monthly: 1 })).toBe("blue");
    expect(cardRarity({ monthly: 2 })).toBe("bronze");
    expect(cardRarity({ monthly: 3 })).toBe("silver");
    expect(cardRarity({ monthly: 4 })).toBe("gold");
    expect(cardRarity({ monthly: 5 })).toBe("holo");
    // 只能领一次的：看这一次价值
    expect(cardRarity({ once: 1 }, 0.5)).toBeNull();
    expect(cardRarity({ once: 1 }, 1)).toBe("blue");
    expect(cardRarity({ once: 1 }, 10)).toBe("bronze");
    expect(cardRarity({ once: 1 }, 20)).toBe("silver");
    expect(cardRarity({ once: 1 }, 50)).toBe("gold");
    expect(cardRarity({ once: 1 }, 100)).toBe("holo");
    // 多周期取最高档
    expect(cardRarity({ daily: 20, monthly: 5 })).toBe("holo");
  });

  it("活动截止日：详情卡渲染「还剩 N 天」，未写截止日的卡不渲染", () => {
    render(
      <ToastProvider>
        <PerksPage />
      </ToastProvider>
    );

    const withDeadline = PERK_PROVIDERS.filter((row) => row.endsAt);
    expect(withDeadline.length).toBeGreaterThan(0);
    // A card whose deadline has passed renders「已结束」instead of the countdown
    // (PerkCard: deadline.ended), so only the live deadlines count. This used
    // to be every endsAt card and broke the day after a deadline passed.
    const live = withDeadline.filter((row) => !perkDaysLeft(row.endsAt).ended);
    // 本文件的 copy mock 返回未插值模板（house style），所以断言模板文本
    expect(screen.getAllByText("还剩 {{days}} 天")).toHaveLength(live.length);

    // 未来截止日的卡（qiniu 2026-11-30、devin 2026-12-05 等）不盖章、不进玻璃柜
    //（连 2026-11-21 起「未收集」切换可见的未收集绝版列表也不进——绝版只认
    // 已过期/retired/下架，未来截止日不误盖）
    expect(document.querySelector('.perk-vitrine .perk-mini[data-perk-id="qiniu"]')).toBeNull();
    expect(document.querySelector('.perk-vitrine .perk-mini[data-perk-id="devin"]')).toBeNull();
  });

  it("稀有度与绝版：等待态卡背按连击挂金档，活动过期即绝版（未领也盖章）并计数", () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(new Date("2026-12-06T10:00:00+08:00"));
    // 先定假时钟再种数据：last=2020 → 等待态青背，金档材质刻在卡背上
    //（qoder_cn 已 retired，换 agentrouter 承载稀有度断言）。
    localStorage.setItem("tokentracker.perks.claims.v3", JSON.stringify({
      schema: 3,
      providers: {
        agentrouter: { daily: { last: "2020-01-01", count: 60 } },
        // devin 限免活动已过期（endsAt 2026-12-05，假时钟 12-06）：领过 → 玻璃柜陈列 + 盖章
        devin: { once: { last: "2026-12-05", count: 1 } },
      },
    }));
    render(
      <ToastProvider>
        <PerksPage />
      </ToastProvider>
    );

    const album = screen.getByText("我的卡册").closest("div.mb-8");
    // 金档：60 次连击的等待卡背挂 perk-rarity-gold（五档：7/15/30/60/90），逐页找
    const rDots = [...album.querySelectorAll("button")].filter(function (b) { return b.className.includes("rounded-full") && !b.querySelector("svg"); });
    let goldBack = album.querySelector(".perk-rarity-gold");
    for (let page = 0; page < rDots.length && !goldBack; page += 1) {
      fireEvent.click(rDots[page]);
      goldBack = album.querySelector(".perk-rarity-gold");
    }
    expect(goldBack).toBeTruthy();

    // autoclaw 的活动 2026-11-15 已结束（站主口径：活动结束即绝版，与领取无关）
    // → 绝版卡移入玻璃柜独立陈列，纸面盖红章；统计头/玻璃柜各有一份计数
    expect(document.querySelector(".perk-seal")).toBeTruthy();
    expect(screen.getAllByText(/绝版 \{\{count\}\} 张/).length).toBeGreaterThanOrEqual(1);
  });

  it("未收集切换：绝版未领的卡默认不陈列，点「未收集 N 张」才出现（站主 2026-11-21 扩口径）", () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(new Date("2026-12-06T10:00:00+08:00"));
    // devin endsAt 2026-12-05（假时钟 12-06 已过期）→ 绝版；不种它的领取记录
    // → 未收集绝版，默认不进玻璃柜网格
    localStorage.setItem("tokentracker.perks.claims.v3", JSON.stringify({
      schema: 3,
      providers: { qoder_cn: { daily: { last: "2026-12-05", count: 1 } } },
    }));
    render(
      <ToastProvider>
        <PerksPage />
      </ToastProvider>
    );

    const vitrine = document.querySelector(".perk-vitrine");
    expect(vitrine).toBeTruthy();
    // 默认：devin 不在玻璃柜网格里
    expect(vitrine.querySelector('.perk-mini[data-perk-id="devin"]')).toBeNull();
    // 点「未收集 {{count}} 张」切换 → devin 出现，小字「未收集」，可点进弹窗
    fireEvent.click(screen.getByText("未收集 {{count}} 张"));
    const devinMini = vitrine.querySelector('.perk-mini[data-perk-id="devin"]');
    expect(devinMini).toBeTruthy();
    expect(devinMini.closest("div").textContent).toContain("未收集");
  });

  it("本月已领到=当月真实领取次数×审计价，日签/月领全参与（站主 2026-11-21 口径修正）", () => {
    const claimDay = getPerkClaimDay();
    const monthKey = claimDay.slice(0, 7);
    localStorage.setItem("tokentracker.perks.claims.v3", JSON.stringify({
      schema: 3,
      providers: {
        // 日签当月 20 次（新口径月度计数：旧版这里永远不动）
        huawei_codearts: { daily: { last: claimDay, count: 20, monthKey, monthCount: 20 } },
        // 月领卡当月 1 次
        workbuddy: { monthly: { last: claimDay, count: 3, monthKey, monthCount: 1 } },
        // 升级前旧记录：last 在本月、无月度计数 → 最少记 1 次
        trae_cn: { daily: { last: claimDay, count: 7 } },
        // 上月记录：不进本月，但进累计
        doubaowork: { daily: { last: claimDay, count: 10, monthKey: "2026-10", monthCount: 9 } },
      },
    }));
    render(
      <ToastProvider>
        <PerksPage />
      </ToastProvider>
    );
    // CodeArts 免费档已改为 2.45/日；20 次 = 49，WorkBuddy 月领 24.75，
    // TRAE 本月 1 次 = 5 → 本月 78.75 → ¥79（doubaowork 上月不进）。
    expect(screen.getByText("¥79")).toBeInTheDocument();
    // 累计 = 2.45×20 + 24.75×3 + 5×7 + 6.48×10 = 223.05 → ¥223。
    expect(screen.getByText("¥223")).toBeInTheDocument();
  });

  it("装机前补录：弹窗标记 → 独立桶落盘 + 玻璃柜移入已收 + 金额口径不动 + 可撤销", () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(new Date("2026-12-06T10:00:00+08:00"));
    localStorage.setItem("tokentracker.perks.claims.v3", JSON.stringify({
      schema: 3,
      providers: { qwen_work: { daily: { last: "2026-12-05", count: 1 } } },
    }));
    render(
      <ToastProvider>
        <PerksPage />
      </ToastProvider>
    );

    // 累计金额 = QwenWork 日签 ¥1 ×1 → 展示 ¥1；补录不得改变它
    expect(screen.getAllByText("¥1").length).toBeGreaterThan(0);

    fireEvent.click(screen.getByText("未收集 {{count}} 张"));
    const devinMini = document.querySelector('.perk-vitrine .perk-mini[data-perk-id="devin"]');
    expect(devinMini).toBeTruthy();
    fireEvent.click(devinMini);
    const dialog = screen.getByRole("dialog");
    expect(dialog.textContent).toContain("装 TT-plus 前领过？标记补录");

    fireEvent.click(screen.getByText("装 TT-plus 前领过？标记补录"));
    // 独立桶落盘（不动 claims 的 v3 桶），带 revision 供跨设备合并
    const stored = JSON.parse(localStorage.getItem(PERKS_BACKFILL_KEY));
    expect(stored.schema).toBe(2);
    expect(stored.cards).toEqual({ devin: "2026-12-06" });
    expect(stored.removed).toEqual({});
    expect(typeof stored.revisions.devin).toBe("string");
    // 弹窗内出现补录 chip + 撤销按钮
    expect(dialog.textContent).toContain("补录");
    expect(screen.getByText("撤销补录")).toBeTruthy();
    // 金额口径不受影响
    expect(screen.getAllByText("¥1").length).toBeGreaterThan(0);

    // 撤销 → 卡片移除并留下 tombstone，别的设备/旧缓存不能把它复活
    fireEvent.click(screen.getByText("撤销补录"));
    const undone = JSON.parse(localStorage.getItem(PERKS_BACKFILL_KEY));
    expect(undone.cards).toEqual({});
    expect(typeof undone.removed.devin).toBe("string");
    expect(undone.revisions.devin).toBe(undone.removed.devin);
    expect(document.querySelector('.perk-vitrine .perk-mini[data-perk-id="devin"]')).toBeTruthy();
  });

  it("弹窗内独立权益可领取：MobileClaw 日/月与 CodeArts 两个一次性权益", async () => {
    localStorage.setItem(PERKS_CLAIMS_KEY, JSON.stringify({ schema: 3, providers: {} }));
    render(
      <ToastProvider>
        <PerksPage />
      </ToastProvider>
    );

    const search = screen.getByPlaceholderText(/搜索服务商/);

    fireEvent.change(search, { target: { value: "MobileClaw" } });
    await waitFor(() => expect(document.querySelector('.perk-mini[data-perk-id="mobileclaw"]')).toBeTruthy());
    fireEvent.click(document.querySelector('.perk-mini[data-perk-id="mobileclaw"]'));
    let dialog = screen.getByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "今日未领取 · 标记已领取" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    let stored = JSON.parse(localStorage.getItem(PERKS_CLAIMS_KEY));
    expect(stored.providers["mobileclaw-daily"].daily.count).toBe(1);

    fireEvent.click(document.querySelector('.perk-mini[data-perk-id="mobileclaw"]'));
    dialog = screen.getByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "本月未领取 · 标记已领取" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    stored = JSON.parse(localStorage.getItem(PERKS_CLAIMS_KEY));
    expect(stored.providers["mobileclaw-daily"].daily.count).toBe(1);
    expect(stored.providers["mobileclaw-monthly"].monthly.count).toBe(1);

    // The album mini for the claimed daily cycle flips (offerId claim must still
    // map back to the provider+cycle mini).
    await waitFor(() => {
      const minis = [...document.querySelectorAll('.perk-mini[data-perk-id="mobileclaw"]')];
      expect(minis.some((mini) => mini.getAttribute("data-flip-key") === "1")).toBe(true);
    }, { timeout: 2500 });

    // Claim the new-user once offer too; only then is the whole card "claimed".
    fireEvent.click(document.querySelector('.perk-mini[data-perk-id="mobileclaw"]'));
    dialog = screen.getByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "标记已领取" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    stored = JSON.parse(localStorage.getItem(PERKS_CLAIMS_KEY));
    expect(stored.providers["mobileclaw-new-user"].once.count).toBe(1);

    fireEvent.click(screen.getByText("已领取").closest("button"));
    expect(screen.getAllByRole("heading", { name: "移动云 MobileClaw" }).length).toBeGreaterThanOrEqual(1);
    fireEvent.click(screen.getByText("待领取").closest("button"));
    expect(screen.queryAllByRole("heading", { name: "移动云 MobileClaw" }).length).toBe(0);
    fireEvent.click(screen.getByText("全部").closest("button"));

    fireEvent.change(search, { target: { value: "CodeArts" } });
    await waitFor(() => expect(document.querySelector('.perk-mini[data-perk-id="huawei_codearts"]')).toBeTruthy());
    fireEvent.click(document.querySelector('.perk-mini[data-perk-id="huawei_codearts"]'));
    dialog = screen.getByRole("dialog");
    let onceButtons = within(dialog).getAllByRole("button", { name: "标记已领取" });
    fireEvent.click(onceButtons[0]);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    stored = JSON.parse(localStorage.getItem(PERKS_CLAIMS_KEY));
    expect(stored.providers["codearts-new-user"].once.count).toBe(1);

    fireEvent.click(document.querySelector('.perk-mini[data-perk-id="huawei_codearts"]'));
    dialog = screen.getByRole("dialog");
    onceButtons = within(dialog).getAllByRole("button", { name: "标记已领取" });
    // The newly claimed offer now reads "已领取（…）", so index 0 is the next
    // unclaimed once offer (student), not the already-claimed new-user one.
    fireEvent.click(onceButtons[0]);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    stored = JSON.parse(localStorage.getItem(PERKS_CLAIMS_KEY));
    expect(stored.providers["codearts-new-user"].once.count).toBe(1);
    expect(stored.providers["codearts-student"].once.count).toBe(1);
  });
});
