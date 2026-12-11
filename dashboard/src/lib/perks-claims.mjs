export const PERKS_CLAIMS_KEY = "tokentracker.perks.claims.v3";

export function perkClaimsStorageKey(owner = null) {
  const scope = owner ? "user:" + encodeURIComponent(String(owner)) : "anonymous";
  return PERKS_CLAIMS_KEY + ":" + scope;
}

export const VITRINE_THRESHOLDS = [1, 3, 6, 9];

export function vitrineTierKey(owner) {
  return perkClaimsStorageKey(owner) + ":vitrine-tier";
}

export function getStoredVitrineTier(owner) {
  try {
    const tier = Number(window.localStorage.getItem(vitrineTierKey(owner)));
    return Number.isInteger(tier) && tier >= 0 && tier <= VITRINE_THRESHOLDS.length ? tier : 0;
  } catch {
    return 0;
  }
}

export const PERKS_LEGACY_CLAIMS_KEY = "tokentracker.perks.claims.v2";
export const PERKS_V1_CLAIMS_KEY = "tokentracker.perks.claims.v1";
const DAY_MS = 86_400_000;
const BEIJING_OFFSET_MS = 8 * 3_600_000;

// Schema 3 (owner call 2026-11-11, 学 AIHOT 卡册「越领越亮」): each cycle
// stores { last?, count } — last drives the claimed/not-claimed UI exactly
// like v2 did, count is the LIFETIME claim total that never decreases
// (unclaiming today keeps the streak history; re-claiming tomorrow counts
// again). Migration: v2 {cycle: "date"} → {last: "date", count: 1} — we only
// know it was claimed once; v1 {id: "date"} → every applicable cycle.

export function getPerkClaimDay(nowMs = Date.now()) {
  return new Date(nowMs + BEIJING_OFFSET_MS).toISOString().slice(0, 10);
}

export function nextPerkClaimDayDelay(nowMs = Date.now()) {
  const tomorrow = Date.parse(`${getPerkClaimDay(nowMs)}T00:00:00+08:00`) + DAY_MS;
  return Math.max(1_000, tomorrow - nowMs);
}

const CLAIM_CYCLES = new Set(["daily", "monthly", "once"]);

const CYCLE_ORDER = ["daily", "monthly", "once"];

export function getPerkClaimCycles(item) {
  // 显式 claimCycles（2026-11-14 ima：同一产品既有「每日登录 50 算力」又有
  // 「新人 500 算力」两种周期）优先于 category 推导——一张条目按 provider×cycle
  // 展开成多张周期卡，与 workbuddy 日/月两卡同一模型，且不用为同官网开第二张条目
  // （officialUrl 主机全局唯一的门禁不为此放宽）。
  const cycles = new Set();
  if (Array.isArray(item?.claimCycles)) {
    for (const cycle of item.claimCycles) if (CLAIM_CYCLES.has(cycle)) cycles.add(cycle);
  }
  if (item?.category?.includes("daily_claim")) cycles.add("daily");
  if (item?.category?.includes("monthly_claim")) cycles.add("monthly");
  if (Array.isArray(item?.offers)) {
    for (const offer of item.offers) {
      if (offer && CLAIM_CYCLES.has(offer.claimCycle)) cycles.add(offer.claimCycle);
    }
  }
  if (!cycles.size) return ["once"];
  return CYCLE_ORDER.filter((cycle) => cycles.has(cycle));
}

/** A single offer behaves like a tiny claim card: id = offerId, one cycle. */
export function perkOfferTarget(offer) {
  return {
    id: offer.offerId,
    claimCycles: [offer.claimCycle],
    category: [],
    offers: [],
  };
}

export function getClaimableOffers(item) {
  if (!Array.isArray(item?.offers)) return [];
  return item.offers.filter((offer) => offer
    && typeof offer.offerId === "string"
    && CLAIM_CYCLES.has(offer.claimCycle)
    && (offer.status == null || offer.status === "active"));
}

function validDate(value) {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)
    && new Date(Date.parse(`${value}T00:00:00Z`)).toISOString().slice(0, 10) === value;
}

function isRecord(value) {
  return value != null && typeof value === "object" && !Array.isArray(value);
}

function normalizeCycleEntry(value) {
  // v3 {last?, count, cleared?, monthKey?, monthCount?}; a bare string is a
  // kept-over v2 date. cleared = 当天取消的标记（站主 2026-11-12：领取→取消→
  // 领取不得反复刷 count——当天取消后重新领取只恢复标记，count 不再 +1）。
  // monthKey/monthCount（站主 2026-11-21）= 该周期「本月」真实领取次数，驱动
  // 福利指南「本月已领到」（旧版只数月领卡、日签永远不动）。与 count 同口径：
  // 只增不减；月份切换后由下一次领取重置。本函数必须原样保留这两个字段，
  // 否则服务端 blob 采纳一回写就会把月度计数蒸发（GET 采纳走 normalize）。
  if (typeof value === "string") return validDate(value) ? { last: value, count: 1 } : null;
  if (!isRecord(value)) return null;
  const last = validDate(value.last) ? value.last : undefined;
  const count = Number.isSafeInteger(value.count) && value.count > 0 ? value.count : (last ? 1 : 0);
  const cleared = validDate(value.cleared) ? value.cleared : undefined;
  const monthKey = typeof value.monthKey === "string" && /^\d{4}-\d{2}$/.test(value.monthKey)
    ? value.monthKey
    : undefined;
  const monthCount = monthKey && Number.isSafeInteger(value.monthCount) && value.monthCount > 0
    ? value.monthCount
    : (monthKey ? 1 : undefined);
  const updatedAt = typeof value.updatedAt === "string" && Number.isFinite(Date.parse(value.updatedAt))
    ? value.updatedAt
    : undefined;
  if (!last && count === 0) return null;
  const entry = last ? { last, count, cleared } : { count, cleared };
  if (updatedAt) entry.updatedAt = updatedAt;
  if (monthKey) {
    entry.monthKey = monthKey;
    entry.monthCount = monthCount;
  }
  return entry;
}

function normalizeStoredRow(stored) {
  if (!isRecord(stored)) return null;
  const entries = [];
  // Keep every valid stored cycle, even when it is no longer advertised on
  // the card. Changing a card's claim cycle (ZCode once -> daily, CodeArts
  // monthly removed) must not silently erase historical claim counts; the UI
  // only renders current cycles, while the ledger and stats can still read
  // the old record.
  for (const cycle of CLAIM_CYCLES) {
    const entry = normalizeCycleEntry(stored[cycle]);
    if (entry) entries.push([cycle, entry]);
  }
  return entries.length ? Object.fromEntries(entries) : null;
}

/**
 * Fold a pre-offer provider row into an explicit offer row.
 *
 * The explicit offer state is authoritative by default (it is the target the
 * current client writes). The legacy row only contributes history: the higher
 * lifetime count and month counters. A legacy row wins the operation state only
 * when it carries a strictly newer updatedAt than the offer, so an old cached
 * "claimed" row cannot erase a newer cancel/re-claim on the offer.
 */
function mergeLegacyEntry(offer, legacy) {
  if (!offer) return { ...legacy };
  if (!legacy) return { ...offer };
  let newest = offer;
  if (legacy.updatedAt && (!offer.updatedAt || Date.parse(legacy.updatedAt) > Date.parse(offer.updatedAt))) {
    newest = legacy;
  } else if (!offer.updatedAt && !legacy.updatedAt && legacy.last && (!offer.last || legacy.last > offer.last)) {
    newest = legacy;
  }
  const last = [offer.last, legacy.last].filter(Boolean).sort().pop();
  const entry = { ...newest, count: Math.max(offer.count || 0, legacy.count || 0) };
  if (last) entry.last = last;
  const monthKey = [offer.monthKey, legacy.monthKey].filter(Boolean).sort().pop();
  if (monthKey) {
    entry.monthKey = monthKey;
    entry.monthCount = Math.max(
      offer.monthKey === monthKey ? (offer.monthCount || 1) : 0,
      legacy.monthKey === monthKey ? (legacy.monthCount || 1) : 0,
      1,
    );
  } else {
    delete entry.monthKey;
    delete entry.monthCount;
  }
  // Offer state is explicit; do not inherit a legacy cleared marker just
  // because the two rows happen to share a date. Only the row that won the
  // operation timestamp may carry it.
  if (newest.cleared && (!last || newest.cleared >= last)) entry.cleared = newest.cleared;
  else delete entry.cleared;
  if (newest.updatedAt) entry.updatedAt = newest.updatedAt;
  return entry;
}

// 2026-12-09 站主拍板：撤回 2026-12-05 的卡内 offers 叠层、改回独立卡 + 周期按钮，
// 并将 v1.50.0~v1.51.1 期间落盘的 offerId 领取记录无损折回对应卡片与周期。
export const OFFER_CARD_ALIASES = {
  "codearts-daily": { cardId: "huawei_codearts", cycle: "daily" },
  "codearts-new-user": { cardId: "huawei_codearts_new", cycle: "once" },
  "codearts-student": { cardId: "huawei_codearts_student", cycle: "once" },
  "mobileclaw-daily": { cardId: "mobileclaw", cycle: "daily" },
  "mobileclaw-monthly": { cardId: "mobileclaw", cycle: "monthly" },
  "mobileclaw-new-user": { cardId: "mobileclaw_once", cycle: "once" },
  "monkeycode-daily": { cardId: "monkeycode", cycle: "daily" },
  "monkeycode-new-user": { cardId: "monkeycode_once", cycle: "once" },
  "qoder-cn-daily-credits": { cardId: "qoder_cn", cycle: "daily" },
  "qoder-cn-new-gift": { cardId: "qoder_cn_gift", cycle: "once" },
  "qoder-intl-daily-credits": { cardId: "qoder", cycle: "daily" },
  "qwenwork-daily": { cardId: "qwen_work", cycle: "daily" },
  "qwenwork-new-user": { cardId: "qwen_work_once", cycle: "once" },
  "teleagent-daily": { cardId: "teleagent", cycle: "daily" },
  "teleagent-monthly": { cardId: "teleagent", cycle: "monthly" },
  "teleagent-first-login": { cardId: "teleagent_once", cycle: "once" },
};

const CARD_TO_OFFER_ALIASES = Object.entries(OFFER_CARD_ALIASES).reduce((acc, [offerId, target]) => {
  if (!acc[target.cardId]) acc[target.cardId] = [];
  acc[target.cardId].push({ offerId, cycle: target.cycle });
  return acc;
}, {});

/**
 * An offer is its own claim target when offers are explicitly configured on `item`.
 * When `item` uses independent cards (no offers array), fold both legacy
 * `providerClaims[item.id]` and any migrated `offerId` aliases back onto `item.id`
 * so zero historical claims are ever lost across versions or cloud sync.
 */
export function normalizeItemClaims(providerClaims, item) {
  if (!isRecord(providerClaims) || !item) return [];
  const offers = Array.isArray(item.offers)
    ? item.offers.filter((offer) => offer && typeof offer.offerId === "string")
    : [];
  const legacy = normalizeStoredRow(providerClaims[item.id]);
  if (!offers.length) {
    const combined = legacy ? { ...legacy } : {};
    for (const { offerId, cycle } of CARD_TO_OFFER_ALIASES[item.id] || []) {
      const offerRow = normalizeStoredRow(providerClaims[offerId]);
      const entry = offerRow?.[cycle];
      if (!entry) continue;
      combined[cycle] = mergeLegacyEntry(entry, combined[cycle]);
    }
    return Object.keys(combined).length ? [[item.id, combined]] : [];
  }
  const rows = new Map();
  for (const offer of offers) {
    const row = normalizeStoredRow(providerClaims[offer.offerId]);
    if (row) rows.set(offer.offerId, row);
  }
  const leftovers = {};
  for (const [cycle, entry] of Object.entries(legacy || {})) {
    const target = offers.find((offer) => offer.claimCycle === cycle && offer.status !== "ended" && offer.status !== "paused")
      || offers.find((offer) => offer.claimCycle === cycle);
    if (!target) {
      leftovers[cycle] = entry;
      continue;
    }
    const row = rows.get(target.offerId) || {};
    row[cycle] = mergeLegacyEntry(row[cycle], entry);
    rows.set(target.offerId, row);
  }
  if (Object.keys(leftovers).length) rows.set(item.id, leftovers);
  return Array.from(rows.entries());
}

export function normalizePerkClaims(value, providers) {
  if (!isRecord(value) || value.schema !== 3 || !isRecord(value.providers)) return {};
  const rows = [];
  for (const item of providers) {
    rows.push(...normalizeItemClaims(value.providers, item));
  }
  return Object.fromEntries(rows);
}

// v2 {cycle: "date"} → {last: "date", count: 1}; v1 {id: "date"} → every
// applicable cycle {last, count: 1}. The v2 storage key stays reserved so the
// old record remains recoverable (same contract as the v1→v2 migration).
export function migrateLegacyPerkClaims(value, providers) {
  if (!isRecord(value)) return {};
  const v1 = !value.schema;
  const providersRecord = !v1 && isRecord(value.providers) ? value.providers : value;
  const rows = [];
  for (const item of providers) {
    const stored = providersRecord[item.id];
    const hasAlias = !Array.isArray(item.offers) || !item.offers.length
      ? (CARD_TO_OFFER_ALIASES[item.id] || []).some(({ offerId }) => isRecord(providersRecord[offerId]))
      : false;
    if (!isRecord(stored) && !hasAlias) {
      if (!(v1 && validDate(stored))) continue;
      const offers = Array.isArray(item.offers) ? item.offers : [];
      const entries = getPerkClaimCycles(item).map((cycle) => {
        const target = offers.find((offer) => offer.claimCycle === cycle);
        return [target?.offerId || item.id, { [cycle]: { last: stored, count: 1 } }];
      });
      // Multiple cycles may map to the same target when a card has several
      // offers of one cycle; merge them into one row.
      const row = {};
      for (const [id, value] of entries) row[id] = { ...(row[id] || {}), ...value };
      rows.push(...Object.entries(row));
      continue;
    }
    rows.push(...normalizeItemClaims(providersRecord, item));
  }
  return Object.fromEntries(rows);
}

export function getPerkClaimDate(item, claims, cycle, day) {
  if (!getPerkClaimCycles(item).includes(cycle)) return null;
  const entry = claims?.[item.id]?.[cycle];
  // 当天取消过：显示为未领取（daily/once 按当天；monthly 取消清除整月标记）。
  const cleared = entry?.cleared;
  if (cleared === day) return null;
  if (cycle === "monthly" && cleared && cleared.slice(0, 7) === day.slice(0, 7)) return null;
  const date = entry?.last;
  if (!validDate(date) || date > day) return null;
  if (cycle === "daily" && date !== day) return null;
  if (cycle === "monthly" && date.slice(0, 7) !== day.slice(0, 7)) return null;
  return date;
}

// Lifetime claim total for the album's brightness tiers (AIHOT-style
// 越领越亮). Zero when never claimed; unclaiming does not reduce it.
export function getPerkClaimStreak(item, claims, cycle) {
  if (!getPerkClaimCycles(item).includes(cycle)) return 0;
  if (Array.isArray(item.offers) && item.offers.length) {
    return item.offers
      .filter((offer) => offer?.claimCycle === cycle)
      .reduce((sum, offer) => {
        const count = claims?.[offer.offerId]?.[cycle]?.count;
        return sum + (Number.isSafeInteger(count) && count > 0 ? count : 0);
      }, 0);
  }
  const count = claims?.[item.id]?.[cycle]?.count;
  return Number.isSafeInteger(count) && count > 0 ? count : 0;
}

/**
 * Aggregate state for one cycle of a card. Offer cards store each benefit
 * under its own offerId, so reading claims[item.id] would always look unclaimed
 * and break the album flip/filter/streak.
 */
export function getPerkCycleClaimState(item, claims, cycle, day) {
  const offers = Array.isArray(item?.offers)
    ? item.offers.filter((offer) => offer?.claimCycle === cycle)
    : [];
  if (offers.length) {
    let count = 0;
    let date = null;
    let claimed = false;
    for (const offer of offers) {
      const entry = claims?.[offer.offerId]?.[cycle];
      const n = Number.isSafeInteger(entry?.count) && entry.count > 0 ? entry.count : 0;
      count += n;
      const claimedAt = getPerkClaimDate(perkOfferTarget(offer), claims, cycle, day);
      if (claimedAt) {
        claimed = true;
        if (!date || claimedAt > date) date = claimedAt;
      }
    }
    return { claimed, count, date };
  }
  const entry = claims?.[item.id]?.[cycle];
  const date = getPerkClaimDate(item, claims, cycle, day);
  return {
    claimed: Boolean(date),
    count: Number.isSafeInteger(entry?.count) && entry.count > 0 ? entry.count : 0,
    date,
  };
}

export function isPerkClaimed(item, claims, day, category = "all") {
  if (Array.isArray(item.offers) && item.offers.length) {
    const offers = getClaimableOffers(item).filter((offer) => (
      category === "daily_claim" ? offer.claimCycle === "daily"
        : category === "monthly_claim" ? offer.claimCycle === "monthly"
          : true
    ));
    if (!offers.length) return false;
    // Card-level "claimed" keeps the original all-cycles semantics: every
    // active benefit of the selected cycle must be marked. The album minis use
    // getPerkCycleClaimState(), which can show a partial cycle accurately.
    return offers.every((offer) => Boolean(
      getPerkClaimDate(perkOfferTarget(offer), claims, offer.claimCycle, day),
    ));
  }
  const cycles = category === "daily_claim" ? ["daily"]
    : category === "monthly_claim" ? ["monthly"] : getPerkClaimCycles(item);
  return cycles.every((cycle) => Boolean(getPerkClaimDate(item, claims, cycle, day)));
}

export function togglePerkClaim(claims, item, cycle, day) {
  if (!getPerkClaimCycles(item).includes(cycle) || !validDate(day)) throw new TypeError("Invalid perk claim cycle/date");
  const next = { ...claims };
  const row = { ...claims[item.id] };
  const entry = normalizeCycleEntry(row[cycle]) || { count: 0 };
  if (getPerkClaimDate(item, claims, cycle, day)) {
    // Unclaim: 标记 cleared（last 与 lifetime count 都保留——亮度不回退），
    // 同一天内重新领取只摘标记、count 不再 +1（AIHOT 口径：一天一次，
    // 领取→取消→领取不得刷 ×N，站主 2026-11-12）。月度计数同理不减：
    // 「本月已领到」与累计口径一致，取消不回退金额。
    row[cycle] = { ...entry, cleared: day, updatedAt: new Date().toISOString() };
  } else if (entry.cleared === day) {
    // Same-day re-claim after an unclaim: restore the mark, keep count AND the
    // original claim date — 站主 2026-11-13：月领卡补记过的真实领取日不能被
    // 再标记日覆盖（取消→再标记只恢复标记，日期回到原来的那天）。月度计数
    // 不变（这次领取当初已经计过）。
    row[cycle] = { ...entry, last: entry.last || day, updatedAt: new Date().toISOString() };
    delete row[cycle].cleared;
  } else {
    // (Re-)claim on a fresh day: a new last plus one more lifetime count, and
    // one more claim in THIS month (monthKey switches → counter resets).
    const monthKey = day.slice(0, 7);
    const monthCount = entry.monthKey === monthKey ? (entry.monthCount || 0) + 1 : 1;
    row[cycle] = { last: day, count: (entry.count || 0) + 1, monthKey, monthCount, updatedAt: new Date().toISOString() };
  }
  if (Object.keys(row).length) next[item.id] = row;
  else delete next[item.id];
  return next;
}

// 补记实际领取日（站主 2026-11-13）：只改已领取记录的日期，计数不变。
// 约束：不得晚于今天；月领周期只允许改到本月内的日期（月粒度判定不变）。
// 不满足约束或没有已领取记录时原样返回（调用方按引用比较即可跳过写入）。
export function setPerkClaimDate(claims, item, cycle, date, today) {
  if (!getPerkClaimCycles(item).includes(cycle) || !validDate(date) || !validDate(today)) {
    throw new TypeError("Invalid perk claim cycle/date");
  }
  if (date > today) return claims;
  if (cycle === "monthly" && date.slice(0, 7) !== today.slice(0, 7)) return claims;
  const entry = normalizeCycleEntry(claims?.[item.id]?.[cycle]);
  if (!entry?.last) return claims;
  if (entry.last === date) return claims;
  const nextEntry = { ...entry, last: date, updatedAt: new Date().toISOString() };
  delete nextEntry.cleared;
  const row = { ...claims[item.id], [cycle]: nextEntry };
  return { ...claims, [item.id]: row };
}

// ── 装机前补录（站主 2026-11-21）────────────────────────────────────────────
// 福利在装 TT-plus 之前就领过的卡（下线前漏标的绝版卡是典型场景）：单独记一张
// 「补录」桶，只解决玻璃柜的收集状态——不进 streak/稀有度/本月/今天还能领，
// 也不进累计 ¥（金额账本以 TT-plus 实测领取为准）。刻意不挂进 normalizePerkClaims
// 的 providers 形状（那里会丢弃未知字段），独立 key 存取；服务端同步时作为
// perks_claims blob 的顶层兄弟键搭车（tokentracker-public-visibility 整包存储，
// 旧客户端读 blob 时会忽略该键，安全）。
export const PERKS_BACKFILL_KEY = "tokentracker.perks.backfill.v1";

export function normalizePerkBackfill(value, providers) {
  const empty = { schema: 2, cards: {}, removed: {}, revisions: {} };
  if (!isRecord(value)) return empty;
  const schema = value.schema === 2 ? 2 : value.schema === 1 ? 1 : null;
  if (!schema || !isRecord(value.cards)) return empty;
  const ids = new Set(providers.map((item) => item.id));
  const today = getPerkClaimDay();
  const cards = {};
  const removed = {};
  const revisions = {};
  for (const [id, date] of Object.entries(value.cards)) {
    if (!ids.has(id) || !validDate(date) || date > today) continue;
    cards[id] = date;
    if (schema === 2 && typeof value.revisions?.[id] === "string" && Number.isFinite(Date.parse(value.revisions[id]))) {
      revisions[id] = value.revisions[id];
    }
  }
  if (schema === 2 && isRecord(value.removed)) {
    for (const [id, at] of Object.entries(value.removed)) {
      if (!ids.has(id) || typeof at !== "string" || !Number.isFinite(Date.parse(at))) continue;
      // Compare the deletion against the card's last REVISION, not the
      // backfilled claim date: a re-add can reuse an old claim date but still
      // be the newest operation.
      const cardRevision = revisions[id]
        ? Date.parse(revisions[id])
        : (cards[id] ? Date.parse(cards[id] + "T00:00:00Z") : 0);
      if (cards[id] && Date.parse(at) <= cardRevision) continue;
      delete cards[id];
      removed[id] = at;
      revisions[id] = [revisions[id], at].filter(Boolean).sort().pop();
    }
  }
  return { schema: 2, cards, removed, revisions };
}

// 标记/撤销同一入口：已有补录则摘除（撤销），否则盖上当天日期。
// 撤销不只是删除 key，而是写 tombstone（removed + revisions），这样别的设备
// /旧缓存里的补录不会在下次合并时把它复活。
export function togglePerkBackfill(backfill, itemId, day, nowIso = new Date().toISOString()) {
  if (!validDate(day)) throw new TypeError("Invalid perk backfill date");
  if (typeof itemId !== "string" || !itemId) throw new TypeError("Invalid perk backfill id");
  const current = isRecord(backfill) ? backfill : {};
  const cards = { ...(isRecord(current.cards) ? current.cards : {}) };
  const removed = { ...(isRecord(current.removed) ? current.removed : {}) };
  const revisions = { ...(isRecord(current.revisions) ? current.revisions : {}) };
  if (cards[itemId]) {
    delete cards[itemId];
    removed[itemId] = nowIso;
  } else {
    cards[itemId] = day;
    delete removed[itemId];
  }
  revisions[itemId] = nowIso;
  return { schema: 2, cards, removed, revisions };
}

export function getPerkBackfillDate(backfill, itemId) {
  if (!isRecord(backfill)) return null;
  if (isRecord(backfill.cards) && typeof backfill.cards[itemId] === "string") return backfill.cards[itemId];
  // Legacy callers may still hold the v1 map.
  return typeof backfill[itemId] === "string" ? backfill[itemId] : null;
}