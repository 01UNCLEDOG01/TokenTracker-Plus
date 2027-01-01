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

// Mock copy helper using real zh strings (raw templates — the house style here
// asserts the template text, not interpolated values)
vi.mock("../lib/copy", () => ({
  copy: vi.fn((key) => zhCore[key] || zhDashboard[key] || key),
  getCopyLocale: vi.fn(() => "zh"),
}));

describe("PerksPage album & vitrine", () => {
  beforeEach(() => {
    localStorage.clear();
    getCopyLocale.mockReturnValue("zh");
    // AIHOT 快照是后台补充：默认给个失败响应，别让 jsdom 真去发请求。
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve({ ok: false })));
  });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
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
    // Qoder CN 新户礼品卡已拆为独立卡 qoder_cn_gift（保持在主卡册、不绝版）；
    // qoder 与 qoder_cn 保留绝版玻璃柜档。
    const sealedMini = [...document.querySelectorAll('.perk-mini[data-perk-id="qoder"]')]
      .find((card) => card.querySelector(".perk-seal"));
    expect(sealedMini).toBeTruthy();
    expect(sealedMini.textContent).toContain("模型限时免费");
    expect(sealedMini.querySelector(".perk-card-aged")).toBeTruthy();
    expect(document.querySelector('.perk-mini[data-perk-id="qoder_cn_gift"] .perk-seal')).toBeNull();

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
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(new Date("2026-12-06T10:00:00+08:00"));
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

  it("独立拆卡后各自可领取：MobileClaw 日/月+新人卡与 CodeArts 日/月+新户/学生卡", async () => {
    localStorage.setItem(PERKS_CLAIMS_KEY, JSON.stringify({ schema: 3, providers: {} }));
    render(
      <ToastProvider>
        <PerksPage />
      </ToastProvider>
    );

    const search = screen.getByPlaceholderText(/搜索服务商/);

    // MobileClaw 主卡：日签 + 月领 2 个周期独立可领（不再卡内叠层）
    fireEvent.change(search, { target: { value: "MobileClaw" } });
    await waitFor(() => expect(document.querySelectorAll('.perk-mini[data-perk-id="mobileclaw"]').length).toBe(2));
    fireEvent.click(document.querySelectorAll('.perk-mini[data-perk-id="mobileclaw"]')[0]);
    let dialog = screen.getByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "今日未领取 · 标记已领取" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    let stored = JSON.parse(localStorage.getItem(PERKS_CLAIMS_KEY));
    expect(stored.providers.mobileclaw.daily.count).toBe(1);

    fireEvent.click(document.querySelectorAll('.perk-mini[data-perk-id="mobileclaw"]')[1]);
    dialog = screen.getByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "本月未领取 · 标记已领取" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    stored = JSON.parse(localStorage.getItem(PERKS_CLAIMS_KEY));
    expect(stored.providers.mobileclaw.daily.count).toBe(1);
    expect(stored.providers.mobileclaw.monthly.count).toBe(1);

    // 主卡日+月均已领后，在「已领取」出现、在「待领取」移出（新人实名另在 mobileclaw_once 卡）。
    fireEvent.click(screen.getByText("已领取").closest("button"));
    expect(screen.getAllByRole("heading", { name: "移动云 MobileClaw" }).length).toBe(1);
    expect(screen.queryByRole("heading", { name: "移动云 MobileClaw（新人实名）" })).toBeNull();
    fireEvent.click(screen.getByText("待领取").closest("button"));
    expect(screen.queryByRole("heading", { name: "移动云 MobileClaw" })).toBeNull();
    expect(screen.getAllByRole("heading", { name: "移动云 MobileClaw（新人实名）" }).length).toBe(1);
    fireEvent.click(screen.getByText("全部").closest("button"));

    // 独立一次性卡：移动云 MobileClaw（新人实名）
    fireEvent.click(document.querySelector('.perk-mini[data-perk-id="mobileclaw_once"]'));
    dialog = screen.getByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "标记已领取" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    stored = JSON.parse(localStorage.getItem(PERKS_CLAIMS_KEY));
    expect(stored.providers.mobileclaw_once.once.count).toBe(1);

    // CodeArts 主卡（恢复 monthly_claim）+ 两张独立一次性卡（新户 / 学生认证）
    fireEvent.change(search, { target: { value: "CodeArts" } });
    await waitFor(() => expect(document.querySelectorAll('.perk-mini[data-perk-id="huawei_codearts"]').length).toBe(2));
    fireEvent.click(document.querySelector('.perk-mini[data-perk-id="huawei_codearts_new"]'));
    dialog = screen.getByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "标记已领取" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    fireEvent.click(document.querySelector('.perk-mini[data-perk-id="huawei_codearts_student"]'));
    dialog = screen.getByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "标记已领取" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    stored = JSON.parse(localStorage.getItem(PERKS_CLAIMS_KEY));
    expect(stored.providers.huawei_codearts_new.once.count).toBe(1);
    expect(stored.providers.huawei_codearts_student.once.count).toBe(1);
  });
});
