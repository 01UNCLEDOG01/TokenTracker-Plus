#!/usr/bin/env node
/**
 * scripts/validate-perks-data.cjs
 *
 * 福利指南数据门禁：`dashboard/src/data/perksData.js` 是给学员看的「白嫖清单」，
 * 一旦某行额度是编造的，用户会照着去注册、发现对不上——这比没有条目更糟。
 * 本门禁拦的是结构性的编造信号，不联网（离线可跑）：
 *
 *   1. 每行必须有 checkedAt（核对日期）+ sourceUrl（该轮核对依据的页面），缺一即红；
 *   2. id / officialUrl 主机不得重复（同一官网出现两次通常是复制或编造）；
 *   3. hasInvite 与 inviteUrl 必须一致；inviteCode 不得脱离 inviteUrl 存在；
 *      inviteUrl 与 officialUrl 必须同主域（防止把 A 站的邀请链挂到 B 站卡片上）；
 *   4. category 必须是 PERK_CATEGORIES 里的 id，badgeType 必须在允许集合内；
 *   5. 禁止「今晚 / 明天 / 昨天 / 本周 / 下周 / 本月」这类会自己过期的相对时间措辞；
 *   6. 中文日期（X月Y日）出现在截止/结束/活动语境时必须带年份，否则三个月后就失真；
 *   7. provider 解析不到品牌图标时只警告（卡片会退回首字母占位，不算红）。
 *
 * 过期提醒：checkedAt 距运行日超过 PERK_STALE_DAYS（默认 45）天只打 WARN，
 * 不让门禁随日历变红，但每次跑 validate:fast 都会把该重核的条目点名。
 */
const fs = require("fs");
const path = require("path");

const ROOT = path.resolve(__dirname, "..");
// 默认校验线上数据；传第一个参数可指向 fixture，供 test/perks-data.test.js 反证门禁真的会红。
const DATA_PATH = process.argv[2]
  ? path.resolve(ROOT, process.argv[2])
  : path.join(ROOT, "dashboard/src/data/perksData.js");
const DATA_REL = path.relative(ROOT, DATA_PATH).replace(/\\/g, "/");
const STALE_DAYS = Number(process.env.PERK_STALE_DAYS || 30);
const OFFER_KINDS = new Set(["free", "trial", "discount", "paid_promotion", "invite", "new_user", "student", "contest"]);
const OFFER_STATUSES = new Set(["active", "ended", "pending_verification", "paused"]);
const OFFER_CYCLES = new Set(["daily", "monthly", "once", "none"]);
const OFFER_ELIGIBILITY = new Set(["none", "new_user", "student", "paid_or_trial", "paid", "real_name", "contest", "invite"]);
const OFFER_NON_FREE_KINDS = new Set(["discount", "paid_promotion", "invite"]);
const ISO_OR_DATE_RE = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;

function beijingToday() {
  return new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

function addDays(day, days) {
  const d = new Date(Date.parse(day + "T00:00:00Z") + days * 86400000);
  return d.toISOString().slice(0, 10);
}

function staleDaysFor(row) {
  const offers = Array.isArray(row.offers) ? row.offers : [];
  const today = beijingToday();
  const soon = addDays(today, 7);
  const shortPromo = offers.some((offer) => {
    if (offer?.status !== "active") return false;
    const end = typeof offer.endsAt === "string" ? offer.endsAt.slice(0, 10) : "";
    return (end && end >= today && end <= soon) || offer.kind === "trial" || offer.kind === "contest";
  });
  if (shortPromo) return 7;
  if (row.category?.includes("daily_claim") || row.category?.includes("monthly_claim")
    || offers.some((offer) => offer?.claimCycle === "daily" || offer?.claimCycle === "monthly")) return 14;
  return STALE_DAYS;
}

const errors = [];
const warnings = [];
const fail = (msg) => errors.push(msg);
const warn = (msg) => warnings.push(msg);

const source = fs.readFileSync(DATA_PATH, "utf8");

function parseArray(literalName) {
  const start = source.indexOf(`export const ${literalName} = [`);
  if (start < 0) throw new Error(`${literalName} not found in ${DATA_REL}`);
  const body = source.slice(start + `export const ${literalName} = `.length);
  let depth = 0;
  let end = -1;
  for (let i = 0; i < body.length; i += 1) {
    if (body[i] === "[") depth += 1;
    else if (body[i] === "]") {
      depth -= 1;
      if (depth === 0) {
        end = i;
        break;
      }
    }
  }
  if (end < 0) throw new Error(`${literalName} is not balanced in ${DATA_REL}`);
  return JSON.parse(body.slice(0, end + 1));
}

const categories = parseArray("PERK_CATEGORIES");
const rows = parseArray("PERK_PROVIDERS");

const CATEGORY_IDS = new Set(categories.map((c) => c.id));
const BADGE_TYPES = new Set(["success", "amber", "purple", "blue", "rose", "neutral"]);
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const RELATIVE_TIME_RE = /今晚|今晨|明天|明日|昨天|昨日|本周|下周|本月|上个月/;
const DATE_WITHOUT_YEAR_RE = /(?<!\d{4}\s*年\s*)(?<!\d{4}-)\b\d{1,2}\s*月\s*\d{1,2}\s*日/;
const DEADLINE_CONTEXT_RE = /截止|结束|到期|最后|活动期|限免|有效/;

function registrable(host) {
  const parts = String(host).toLowerCase().split(".").filter(Boolean);
  return parts.slice(-2).join(".");
}

function hostOf(value) {
  try {
    return new URL(value).host.toLowerCase();
  } catch {
    return "";
  }
}

if (!rows.length) fail("PERK_PROVIDERS 为空");

const seenIds = new Map();
const seenOfferIds = new Map();
const seenHosts = new Map();
// 允许多张条目共用 officialUrl 主机的白名单（产品族/多周期权益拆独立卡时用，按站主规则）。
const SHARED_OFFICIAL_HOSTS = new Set([
  "ima.qq.com",
  "www.huaweicloud.com",
  "qwenwork.cn",
  "qoder.cn",
  "www.teleai.com.cn",
  "ecloud.10086.cn",
  "monkeycode-ai.com",
]);

for (const [index, row] of rows.entries()) {
  const id = row.id || `#${index}`;

  for (const key of ["id", "name", "provider", "badge", "description", "officialUrl", "checkedAt", "sourceUrl"]) {
    if (typeof row[key] !== "string" || !row[key].trim()) fail(`${id}: 缺少 ${key}`);
  }
  if (!Array.isArray(row.tags) || !row.tags.length) fail(`${id}: tags 必须是非空数组`);
  if (!Array.isArray(row.category) || !row.category.length) fail(`${id}: category 必须是非空数组`);
  else {
    for (const c of row.category) {
      if (!CATEGORY_IDS.has(c)) fail(`${id}: category "${c}" 不在 PERK_CATEGORIES 中`);
    }
  }
  if (!BADGE_TYPES.has(row.badgeType)) fail(`${id}: badgeType "${row.badgeType}" 不在允许集合`);

  if (seenIds.has(row.id)) fail(`${id}: id 与第 ${seenIds.get(row.id) + 1} 行重复`);
  seenIds.set(row.id, index);

  for (const key of ["officialUrl", "officialUrlAlt", "sourceUrl"]) {
    if (typeof row[key] !== "string" || !row[key]) continue;
    let url;
    try {
      url = new URL(row[key]);
    } catch {
      fail(`${id}: ${key} 不是合法绝对 URL：${row[key]}`);
      continue;
    }
    if (url.protocol !== "https:") fail(`${id}: ${key} 必须走 https`);
    if (key === "officialUrl") {
      const host = url.host.toLowerCase();
      // 同一产品的多周期条目共用一个官网主机（站主铁律 2026-11-14：一次性/每日/每月
      // 福利必须分别做卡，ima 因此拆「日」与「新人一次性」两条目）。登记进白名单的
      // 主机必须真是同一产品的官方站——这条规则本身是为了抓复制粘贴与编造。
      if (seenHosts.has(host) && !SHARED_OFFICIAL_HOSTS.has(host)) {
        fail(`${id}: officialUrl 主机 ${host} 与「${seenHosts.get(host)}」重复`);
      } else if (!seenHosts.has(host)) {
        seenHosts.set(host, row.name);
      }
    }
  }

  if (typeof row.checkedAt === "string" && row.checkedAt && !DATE_RE.test(row.checkedAt)) {
    fail(`${id}: checkedAt 必须是 YYYY-MM-DD（当前 ${row.checkedAt}）`);
  } else if (DATE_RE.test(row.checkedAt || "")) {
    const ageDays = (Date.now() - Date.parse(`${row.checkedAt}T00:00:00Z`)) / 86400000;
    const threshold = staleDaysFor(row);
    if (ageDays > threshold) warn(`${id}: checkedAt ${row.checkedAt} 已超过 ${threshold} 天，需重新核对`);
    if (ageDays < -1) fail(`${id}: checkedAt ${row.checkedAt} 在未来`);
  }

  if (row.hasInvite !== Boolean(row.inviteUrl)) {
    fail(`${id}: hasInvite=${row.hasInvite} 与 inviteUrl 是否存在不一致`);
  }
  if (row.inviteCode && !row.inviteUrl) fail(`${id}: 有 inviteCode 但没有 inviteUrl`);
  if (row.inviteUrl) {
    let inviteHost;
    try {
      inviteHost = new URL(row.inviteUrl).host;
    } catch {
      fail(`${id}: inviteUrl 不是合法 URL：${row.inviteUrl}`);
      inviteHost = null;
    }
    if (inviteHost) {
      if (registrable(inviteHost) !== registrable(hostOf(row.officialUrl))) {
        fail(`${id}: inviteUrl 主机 ${inviteHost} 与 officialUrl 不同主域（疑似串台）`);
      }
    }
  }

  for (const key of ["badge", "description", "tips"]) {
    const text = typeof row[key] === "string" ? row[key] : "";
    if (!text) continue;
    const rel = text.match(RELATIVE_TIME_RE);
    if (rel) fail(`${id}: ${key} 用了会自己过期的相对时间「${rel[0]}」，请写成绝对日期`);
    const dayMonth = text.match(DATE_WITHOUT_YEAR_RE);
    if (dayMonth && DEADLINE_CONTEXT_RE.test(text)) {
      fail(`${id}: ${key} 的「${dayMonth[0]}」带截止/活动语境却没写年份，改为 2026-10-30 这类绝对日期`);
    }
  }

  const offers = row.offers;
  if (offers !== undefined) {
    if (!Array.isArray(offers) || !offers.length) {
      fail(`${id}: offers 必须是非空数组（没有就删掉该字段）`);
    } else {
      for (const [offerIndex, offer] of offers.entries()) {
        const oid = offer?.offerId || `${id}#${offerIndex}`;
        if (!offer || typeof offer !== "object" || Array.isArray(offer)) {
          fail(`${id}: offers[${offerIndex}] 必须是对象`);
          continue;
        }
        for (const key of ["offerId", "providerId", "title", "titleEn", "kind", "claimCycle", "status", "sourceUrl", "verifiedAt"]) {
          if (typeof offer[key] !== "string" || !offer[key].trim()) fail(`${oid}: 缺少 ${key}`);
        }
        if (offer.providerId && offer.providerId !== row.id) {
          fail(`${oid}: providerId "${offer.providerId}" 与所属条目 "${row.id}" 不一致`);
        }
        if (offer.offerId) {
          if (seenOfferIds.has(offer.offerId)) {
            fail(`${oid}: offerId 与第 ${seenOfferIds.get(offer.offerId) + 1} 行重复`);
          }
          seenOfferIds.set(offer.offerId, index);
        }
        if (!OFFER_KINDS.has(offer.kind)) fail(`${oid}: kind "${offer.kind}" 不在允许集合`);
        if (!OFFER_STATUSES.has(offer.status)) fail(`${oid}: status "${offer.status}" 不在允许集合`);
        if (!OFFER_CYCLES.has(offer.claimCycle)) fail(`${oid}: claimCycle "${offer.claimCycle}" 不在允许集合`);
        if (!OFFER_ELIGIBILITY.has(offer.eligibility)) fail(`${oid}: eligibility "${offer.eligibility}" 不在允许集合`);

        for (const key of ["startsAt", "endsAt"]) {
          const value = offer[key];
          if (value == null) continue;
          if (typeof value !== "string" || !ISO_OR_DATE_RE.test(value)) {
            fail(`${oid}: ${key} 必须是 YYYY-MM-DD 或带时区的 ISO 8601（当前 ${value}）`);
            continue;
          }
          if (value.includes("T") && !/(?:Z|[+-]\d{2}:?\d{2})$/.test(value)) {
            warn(`${oid}: ${key} 没有时区，按北京时间解释；建议写全 +08:00`);
          }
        }
        if (typeof offer.verifiedAt === "string" && !DATE_RE.test(offer.verifiedAt)) {
          fail(`${oid}: verifiedAt 必须是 YYYY-MM-DD`);
        }
        let sourceUrl;
        try {
          sourceUrl = new URL(offer.sourceUrl);
        } catch {
          fail(`${oid}: sourceUrl 不是合法绝对 URL`);
        }
        if (sourceUrl && sourceUrl.protocol !== "https:") fail(`${oid}: sourceUrl 必须走 https`);

        const estimate = offer.estimateYuan;
        if (estimate !== null && estimate !== undefined) {
          if (!Number.isFinite(Number(estimate)) || Number(estimate) < 0) {
            fail(`${oid}: estimateYuan 必须是非负数字或 null`);
          } else if (OFFER_NON_FREE_KINDS.has(offer.kind) && Number(estimate) > 0) {
            fail(`${oid}: ${offer.kind} 不能计入免费估值（estimateYuan 应为 null）`);
          }
        }
        if (offer.claimCycle === "none" && Number(estimate) > 0) {
          fail(`${oid}: 非领取型权益不能有领取估值`);
        }
        if (offer.amount != null && Number.isFinite(Number(offer.amount)) && !offer.unit) {
          fail(`${oid}: 有 amount 就必须有 unit`);
        }
        if (offer.validForDays != null && (!Number.isInteger(offer.validForDays) || offer.validForDays <= 0)) {
          fail(`${oid}: validForDays 必须是正整数`);
        }

        const today = beijingToday();
        const endDay = typeof offer.endsAt === "string" ? offer.endsAt.slice(0, 10) : "";
        if (offer.status === "active" && endDay && endDay < today) {
          fail(`${oid}: 状态 active 但 endsAt ${offer.endsAt} 已过期`);
        }
        if (offer.startsAt && offer.endsAt && String(offer.startsAt) > String(offer.endsAt)) {
          fail(`${oid}: startsAt 晚于 endsAt`);
        }
      }
    }
  }
}

// ── 图标可解析性（软检查）───────────────────────────────────────────────
try {
  const iconSrc = fs.readFileSync(
    path.join(ROOT, "dashboard/src/ui/dashboard/components/ProviderIcon.jsx"),
    "utf8"
  );
  const mapKeys = new Set();
  for (const name of ["PROVIDER_LOGO_MAP", "PROVIDER_ICON_MAP"]) {
    const at = iconSrc.indexOf(`const ${name} = {`);
    if (at < 0) continue;
    const seg = iconSrc.slice(at, iconSrc.indexOf("\n};", at));
    for (const m of seg.matchAll(/^\s{2}([A-Za-z0-9_'"-]+)\s*:/gm)) {
      mapKeys.add(m[1].replace(/['"]/g, "").toUpperCase());
    }
  }
  if (mapKeys.size) {
    for (const row of rows) {
      if (!mapKeys.has(String(row.provider || "").toUpperCase())) {
        warn(`${row.id}: provider "${row.provider}" 无品牌图标，卡片退回首字母占位`);
      }
    }
  }
} catch {
  warn("ProviderIcon.jsx 读不到，跳过图标可解析性检查");
}

Promise.all([
  import("../dashboard/src/data/perks-sort.mjs"),
  import("../dashboard/src/data/perks-claim-yuan.js"),
  import("../dashboard/src/lib/perks-claims.mjs"),
]).then(([{ getPerkSortKey }, { PERKS_CLAIM_YUAN }, { getPerkClaimCycles }]) => {
  for (const row of rows) {
    try {
      getPerkSortKey(row);
    } catch (error) {
      fail(`${row.id}: ${error.message}`);
    }
    const allowed = new Set(getPerkClaimCycles(row));
    for (const cycle of Object.keys(PERKS_CLAIM_YUAN[row.id] || {})) {
      if (!allowed.has(cycle)) {
        fail(`${row.id}: 金额表存在不可领取的孤立周期 "${cycle}"（当前周期：${[...allowed].join(", ") || "无"}）`);
      }
    }
  }
  // Cross-table checks only make sense for the real data file; the fixture
  // tests intentionally contain one row while importing the real price table.
  if (!process.argv[2]) {
    for (const [id, prices] of Object.entries(PERKS_CLAIM_YUAN)) {
      if (!rows.some((row) => row.id === id)) {
        fail(`${id}: 金额表有条目，但 PERK_PROVIDERS 中没有该 id`);
      }
      for (const [cycle, value] of Object.entries(prices)) {
        if (value != null && (!Number.isFinite(value) || value < 0)) {
          fail(`${id}.${cycle}: 估值必须是非负数字`);
        }
      }
    }
  }
  if (warnings.length) {
    console.log(`validate-perks: ${warnings.length} 条提醒（不判红）`);
    for (const w of warnings) console.log(`  WARN ${w}`);
  }
  if (errors.length) {
    console.error(`validate-perks: ${errors.length} 项不通过`);
    for (const e of errors) console.error(`  FAIL ${e}`);
    process.exitCode = 1;
    return;
  }
  console.log(`validate-perks: ${rows.length} 行福利条目全部带核对时间与来源，结构与措辞合格；大写品牌排序键完整`);
}).catch((error) => {
  console.error(`validate-perks: 排序校验加载失败：${error.message}`);
  process.exitCode = 1;
});
