// 卡册数据层（从 PerksPage.jsx 拆出的纯逻辑，2026-11-14）：
// 领取账本的 localStorage 读写/迁移链、AIHOT 快照信号、卡册排序权重与
// 稀有度/亮度档。只放可独立测试的纯函数与常量；卡片 UI 留在 PerksPage.jsx。
import {
  PERKS_CLAIMS_KEY, PERKS_LEGACY_CLAIMS_KEY, PERKS_V1_CLAIMS_KEY, PERKS_BACKFILL_KEY,
  normalizePerkClaims, migrateLegacyPerkClaims, normalizePerkBackfill, getPerkClaimCycles, getPerkClaimStreak,
  perkClaimsStorageKey, vitrineTierKey, getStoredVitrineTier, VITRINE_THRESHOLDS,
} from "../../lib/perks-claims.mjs";
import { PERK_PROVIDERS } from "../../data/perksData.js";
import { PERKS_AIHOT_PROVIDERS, AIHOT_DROP_SEAL_ALWAYS } from "../../data/perks-aihot-map.js";
import { perkDaysLeft } from "../../lib/perks-time.mjs";

export { perkDaysLeft };

// Per-account storage (2026-12-05 review J). A shared browser must never
// merge account A's local ledger into account B. Signed-in writes go only to
// the scoped key; the legacy global key is treated as anonymous/unassigned and
// is never adopted by a signed-in account.
export { perkClaimsStorageKey };

function archiveLegacyClaimsForAnonymous() {
  try {
    const legacy = window?.localStorage?.getItem(PERKS_CLAIMS_KEY);
    const anonymousKey = perkClaimsStorageKey(null);
    if (legacy == null || window?.localStorage?.getItem(anonymousKey) != null) return;
    const parsed = normalizePerkClaims(JSON.parse(legacy), PERK_PROVIDERS);
    if (Object.keys(parsed).length) writePerksClaims(parsed, null);
  } catch { /* best-effort archive */ }
}

export function readPerksClaims(owner = null) {
  try {
    archiveLegacyClaimsForAnonymous();
    // Anonymous scope prefers the legacy global key (which is also mirrored on
    // every anonymous write) so existing installs and tests keep reading the
    // same record. Signed-in accounts never look at it.
    if (!owner) {
      const raw = window?.localStorage?.getItem(PERKS_CLAIMS_KEY);
      if (raw != null) {
        const parsed = normalizePerkClaims(JSON.parse(raw), PERK_PROVIDERS);
        if (Object.keys(parsed).length) {
          writePerksClaims(parsed, null);
          return parsed;
        }
      }
    }
    const scopedKey = perkClaimsStorageKey(owner);
    const scopedRaw = window?.localStorage?.getItem(scopedKey);
    if (scopedRaw != null) {
      const parsed = normalizePerkClaims(JSON.parse(scopedRaw), PERK_PROVIDERS);
      // 损坏的 v3 载荷解析为空时仍尝试迁移链，别把旧记录静默清掉。
      if (Object.keys(parsed).length) return parsed;
      return {};
    }
    // Only the anonymous scope may inherit the legacy global key. A signed-in
    // account's ownership is unknown, so it must not claim that history.
    if (owner) return null;
    const raw = window?.localStorage?.getItem(PERKS_CLAIMS_KEY);
    if (raw != null) {
      const parsed = normalizePerkClaims(JSON.parse(raw), PERK_PROVIDERS);
      if (Object.keys(parsed).length) {
        writePerksClaims(parsed, null);
        return parsed;
      }
    }
    // Migration chain: v2 ({cycle: date}) first, then the older v1 ({id: date}).
    for (const legacyKey of [PERKS_LEGACY_CLAIMS_KEY, PERKS_V1_CLAIMS_KEY]) {
      const legacy = window?.localStorage?.getItem(legacyKey);
      if (legacy != null) {
        const migrated = migrateLegacyPerkClaims(JSON.parse(legacy), PERK_PROVIDERS);
        if (Object.keys(migrated).length) {
          writePerksClaims(migrated, null);
          return migrated;
        }
      }
    }
    return raw != null ? {} : null;
  } catch {
    return null;
  }
}

export function writePerksClaims(claims, owner = null) {
  try {
    const payload = JSON.stringify({ schema: 3, providers: claims });
    window?.localStorage?.setItem(perkClaimsStorageKey(owner), payload);
    // Keep the legacy key as the anonymous mirror so existing unsigned-in
    // installs and older builds still see their data. Never write it for a
    // signed-in account.
    if (!owner) window?.localStorage?.setItem(PERKS_CLAIMS_KEY, payload);
    return true;
  } catch {
    // 私密模式等存储不可用时静默降级：标记仅本次会话生效
    return false;
  }
}

// 装机前补录桶读写（{ schema: 1, cards: { [cardId]: "YYYY-MM-DD"(补录日) } }，
// 语义与口径见 perks-claims.mjs）。损坏/异形载荷按空桶处理——补录只是收集
// 标记，丢了不伤账本。归一化（剔除未知 id/未来日期）由调用方做。
export function perkBackfillStorageKey(owner = null) {
  const scope = owner ? "user:" + encodeURIComponent(String(owner)) : "anonymous";
  return PERKS_BACKFILL_KEY + ":" + scope;
}

function archiveLegacyBackfillForAnonymous() {
  try {
    const legacy = window?.localStorage?.getItem(PERKS_BACKFILL_KEY);
    const anonymousKey = perkBackfillStorageKey(null);
    if (legacy == null || window?.localStorage?.getItem(anonymousKey) != null) return;
    const parsed = JSON.parse(legacy);
    if (parsed && typeof parsed === "object" && parsed.cards) writePerkBackfill(parsed, null);
  } catch { /* best-effort archive */ }
}

export function readPerkBackfill(owner = null) {
  try {
    archiveLegacyBackfillForAnonymous();
    const scopedKey = perkBackfillStorageKey(owner);
    let raw = owner ? window?.localStorage?.getItem(scopedKey) : window?.localStorage?.getItem(PERKS_BACKFILL_KEY);
    if (!raw) raw = window?.localStorage?.getItem(scopedKey);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    const ok = parsed && typeof parsed === "object" && !Array.isArray(parsed)
      && (parsed.schema === 1 || parsed.schema === 2)
      && parsed.cards && typeof parsed.cards === "object" && !Array.isArray(parsed.cards);
    if (!ok) return null;
    if (!owner && !window?.localStorage?.getItem(scopedKey)) writePerkBackfill(parsed, null);
    return parsed;
  } catch {
    return null;
  }
}

export function writePerkBackfill(backfill, owner = null) {
  try {
    const payload = JSON.stringify(backfill);
    window?.localStorage?.setItem(perkBackfillStorageKey(owner), payload);
    if (!owner) window?.localStorage?.setItem(PERKS_BACKFILL_KEY, payload);
    return true;
  } catch {
    // 存储不可用时静默降级：标记仅本次会话生效
    return false;
  }
}

// 「反馈口径变动」一键 Issue：把卡片现口径预填进 GitHub new-issue，让社区用户
// 发现福利变了能一键上报（站主逐张端内实测的维护负担太重，需要社区帮盯）。
// 用裸 new-issue + title/body 预填（不用 YAML 表单模板——表单不吃 URL 预填）。
export function buildPerksFeedbackUrl(item) {
  const title = `[福利口径反馈] ${item.name}（${item.id}）`;
  const body = [
    "## 卡片口径反馈",
    "",
    `- 卡片：${item.name}（id: ${item.id}）`,
    `- 当前徽标：${item.badge || "（无）"}`,
    `- 卡片核对日期：${item.checkedAt || "未标注"}`,
    `- 卡片来源页：${item.sourceUrl || "未标注"}`,
    "",
    "### 你核实到的现行口径",
    "",
    "（请填写你在官方页面或端内看到的现状）",
    "",
    "### 证据",
    "",
    "（请附官方页面链接或端内截图，感谢！）",
  ].join("\n");
  return `https://github.com/01UNCLEDOG01/TokenTracker-Plus/issues/new?title=${encodeURIComponent(title)}&body=${encodeURIComponent(body)}`;
}

export function beijingDate(iso) {
  try {
    return new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", month: "2-digit", day: "2-digit" }).format(new Date(iso));
  } catch {
    return "";
  }
}

// AIHOT 快照 → 卡片角标信号：日期取该卡映射的所有 AIHOT provider 里最新一次
// 核对；「已无在架」要求映射的全部 provider 都从最新快照消失且出现在
// dropped_providers（快照里上一轮还在、这一轮没了）——缺席本身不算下架，
// AIHOT 没覆盖的家不打任何标。
export function buildAihotSignal(item, aihotIndex) {
  const providers = PERKS_AIHOT_PROVIDERS[item.id];
  if (!providers || !aihotIndex) return null;
  let latest = "";
  let endsAt = "";
  for (const provider of providers) {
    const deal = aihotIndex.byProvider.get(provider);
    if (deal && (deal.verified_at || "") > latest) latest = deal.verified_at || "";
    // 截止日取映射 deals 里**最早**的非空 ends_at（最先失效的那个福利决定卡面警示）
    if (deal?.ends_at) {
      const t = Date.parse(deal.ends_at);
      if (Number.isFinite(t) && (!endsAt || t < Date.parse(endsAt))) endsAt = deal.ends_at;
    }
  }
  // 下架提示独立于在架日期：全部 provider 上轮在架、本轮消失也要出信号。
  const dropped = providers.every((provider) => !aihotIndex.byProvider.has(provider)) && providers.every((provider) => aihotIndex.dropped.has(provider));
  if (!latest && !dropped) return null;
  return { date: latest ? beijingDate(latest) : "", dropped, endsAt };
}

// 站主 2026-11-16 守卫：「AIHOT 下架 → 绝版章」只对声明了领取周期的卡生效
// （category 含 daily_claim/monthly_claim，或显式 claimCycles）。AIHOT 对平台卡
// 常常只是一条「信息位条目」，它下架 ≠ 卡主体福利死亡——deepseek 的 DSH ¥6
// 新户额度被 AIHOT 无声移除（未进其 ended 名单、无下架原因），dropped 联动却给
// 官方低价 API 平台卡盖了整卡绝版章（2026-11-16 站主拍板清章后立此守卫）。
// 注意 getPerkClaimCycles 对未声明周期卡兜底返回 ["once"]，不能拿它当判据；
// 显式 claimCycles 也要过滤非法周期值（与 CLAIM_CYCLES 口径一致）。
const SEAL_CLAIM_CYCLES = new Set(["daily", "monthly", "once"]);

export function advertisesClaimCycles(item) {
  return Boolean(
    (Array.isArray(item?.claimCycles) && item.claimCycles.some((cycle) => SEAL_CLAIM_CYCLES.has(cycle)))
      || item?.category?.includes("daily_claim")
      || item?.category?.includes("monthly_claim"),
  );
}

export function shouldSealByAihotDrop(item, aihotIndex) {
  if (!aihotIndex) return false;
  const providers = PERKS_AIHOT_PROVIDERS[item.id];
  if (!providers) return false;
  if (!providers.some((provider) => aihotIndex.dropped.has(provider))) return false;
  // 白名单豁免（站主 2026-11-16 拍板：AIHOT 出身卡下架即盖章），
  // 其余未声明领取周期的平台卡被守卫挡住。
  return AIHOT_DROP_SEAL_ALWAYS.has(item.id) || advertisesClaimCycles(item);
}

export const ALBUM_PAGE_SIZE = 18;

// 价值档位排序权重（站主 2026-11-12：卡册按档位色从琥珀排到灰，不管领取状态）。
export const TIER_RANK = { amber: 5, rose: 4, purple: 3, blue: 2, success: 1, neutral: 0 };

// AIHOT provider slug → 我们卡册的卡 id（反查表）：统计「今天还能领」时
// 判断快照 deal 是否已被我们领掉用。多卡映射同一 provider 时取首个。
export const AIHOT_PROVIDER_TO_CARD = (() => {
  const map = new Map();
  for (const [cardId, providers] of Object.entries(PERKS_AIHOT_PROVIDERS)) {
    for (const provider of providers) if (!map.has(provider)) map.set(provider, cardId);
  }
  return map;
})();

export function albumBrightnessTier(streak) {
  if (!Number.isFinite(streak) || streak <= 0) return 0;
  if (streak >= 30) return 4;
  if (streak >= 15) return 3;
  if (streak >= 7) return 2;
  return 1;
}

// The legacy ledger has one identifier per card. A retired card may list
// several historical offers, but one mark only proves one collection.
export function countCollectedRetiredCards(claims, backfill, nowMs = Date.now(), items = PERK_PROVIDERS) {
  const normalized = normalizePerkClaims({ schema: 3, providers: claims }, items);
  const collected = normalizePerkBackfill(backfill, items).cards;
  const ids = new Set();
  for (const item of items) {
    if (item.retired !== true && !perkDaysLeft(item.endsAt, nowMs)?.ended) continue;
    if (collected[item.id] || getPerkClaimCycles(item).some((cycle) => getPerkClaimStreak(item, normalized, cycle) > 0)) {
      ids.add(item.id);
    }
  }
  return ids.size;
}

export function readVitrineAchievement(owner) {
  const metricValue = countCollectedRetiredCards(readPerksClaims(owner), readPerkBackfill(owner));
  const observedTier = VITRINE_THRESHOLDS.filter((threshold) => metricValue >= threshold).length;
  const stored = getStoredVitrineTier(owner);
  const tier = Math.max(observedTier, stored);
  try {
    if (tier > stored) window.localStorage.setItem(vitrineTierKey(owner), String(tier));
  } catch {
    // Browser storage can be unavailable in private windows.
  }
  return {
    id: "vitrine_collector",
    tier,
    metric_value: metricValue,
    thresholds: VITRINE_THRESHOLDS,
    next_threshold: VITRINE_THRESHOLDS[tier] ?? null,
    achieved: {},
    meta: {},
  };
}

export function retiredActivityCount(item) {
  const count = Number(item?.retiredActivityCount);
  return Number.isFinite(count) && count > 0 ? Math.floor(count) : 1;
}

// 活动截止倒计时统一由 perks-time.mjs 解析：自然日按北京时间当日 23:59:59，
// 带时区的 ISO 用绝对时刻，无时区的 ISO 也按北京时间（不读浏览器时区）。
// 只给写明截止日的卡显示，没写的不编。

// 卡册稀有度（站主 2026-11-12 拍板五档）：蓝→铜→银→金→闪。
// 每天能领的累计 7/15/30/60/90 天；每月能领的 1/2/3/4/5 次；
// 只能领一次的看这一次价值 ¥1/10/20/50/100。基础卡背青色。
export function cardRarity(cycleCounts, dealYuan) {
  const RANKS = ["blue", "bronze", "silver", "gold", "holo"];
  let best = 0;
  const bump = (level) => { best = Math.max(best, level); };
  const step = (count, thresholds) => {
    let level = 0;
    for (const t of thresholds) if (count >= t) level += 1;
    bump(level);
  };
  for (const [cycle, count] of Object.entries(cycleCounts || {})) {
    if (!Number.isSafeInteger(count) || count <= 0) continue;
    if (cycle === "daily") step(count, [7, 15, 30, 60, 90]);
    else if (cycle === "monthly") step(count, [1, 2, 3, 4, 5]);
    else if (cycle === "once" && dealYuan != null && Number.isFinite(dealYuan)) {
      step(dealYuan, [1, 10, 20, 50, 100]);
    }
  }
  return best > 0 ? RANKS[best - 1] : null;
}