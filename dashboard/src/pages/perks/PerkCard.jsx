// 详情大卡（从 PerksPage.jsx 拆出，2026-11-14）：福利卡的完整渲染——徽标、
// 截止日、富文本描述、来源/反馈行、领取按钮与补记日期。
import React, { useEffect, useRef, useState } from "react";
import {
  Gift,
  ExternalLink,
  Copy,
  Check,
  Sparkles,
  Info,
  ArrowUpRight,
  Flag,
} from "lucide-react";
import { copy, getCopyLocale } from "../../lib/copy";
import { cn } from "../../lib/cn";
import { showToast } from "../../ui/components/Toast.jsx";
import { ProviderIcon, hasProviderIcon } from "../../ui/dashboard/components/ProviderIcon.jsx";
import { getPerkClaimCycles, getPerkClaimDate, perkOfferTarget } from "../../lib/perks-claims.mjs";
import { perkDaysLeft, buildPerksFeedbackUrl } from "./album-data.js";
import { getBadgeStyle } from "./tier-styles.js";

function fallbackCopy(text) {
  try {
    const el = document.createElement("textarea");
    el.value = text;
    el.setAttribute("readonly", "");
    el.style.position = "absolute";
    el.style.left = "-9999px";
    document.body.appendChild(el);
    el.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(el);
    return ok;
  } catch {
    return false;
  }
}

function ProviderLogo({ item }) {
  const hasIcon = item.provider ? hasProviderIcon(item.provider) : false;
  const initial = item.name.charAt(0).toUpperCase();

  return (
    <div className="relative flex h-11 w-11 shrink-0 items-center justify-center overflow-hidden rounded-xl border border-oai-gray-200/80 bg-white p-1 text-base font-semibold shadow-xs transition-transform group-hover:scale-105 dark:border-oai-gray-800 dark:bg-oai-gray-900/90 dark:text-oai-white">
      {hasIcon ? (
        <ProviderIcon provider={item.provider} size={28} className="object-contain" loading="lazy" />
      ) : (
        <span className="font-mono text-sm font-bold text-oai-gray-700 dark:text-oai-gray-300">
          {initial}
        </span>
      )}
    </div>
  );
}

// 站主 2026-11-12：福利重点自动加粗——可白嫖多少额度、可用多久、是否实名、
// 连接稳定性、速度快慢。金额/时长按模式抓，关键词按词表抓；`**…**` 手工
// 加粗照旧优先，自动包裹不叠加（先按手工粗体切段，纯文本段里再抓关键片段）。
const PERK_KEY_FACT_RE = new RegExp(
  [
    "[¥$]\\s?\\d[\\d,.]*", // ¥80.93 / $25
    "\\d[\\d,.]*\\s*(?:积分|credits?|tokens?|点)", // 300 积分
    "\\d+\\s*(?:天|个月|小时|年)", // 30 天 / 3 个月
    "(?:长期|永久|限时|限免|限量|先到先得|手慢无)",
    "(?:实名|免实名|无需实名)",
    "(?:稳定|不稳定|排队|速度|偏慢|较慢|很慢|恢复|失效|不可用|无流量)",
    "(?:白嫖|免费)",
  ].join("|"),
  "g",
);

const PERK_KEY_FACT_CAPTURE_RE = new RegExp(`(${PERK_KEY_FACT_RE.source})`, "g");
const RICH_TEXT_CACHE = new Map();
const MAX_RICH_TEXT_CACHE = 512;
const COLLAPSED_DESC_STYLE = {
  display: "-webkit-box",
  WebkitLineClamp: 3,
  WebkitBoxOrient: "vertical",
  overflow: "hidden",
};

/** 把纯文本段里的关键片段拆成 AST（复用正则并缓存，避免每次重渲染重新切分）。 */
function parseKeyFactTokens(seg) {
  const parts = seg.split(PERK_KEY_FACT_CAPTURE_RE);
  if (parts.length === 1) return [{ bold: false, text: seg }];
  const tokens = [];
  for (let j = 0; j < parts.length; j += 1) {
    const part = parts[j];
    if (!part) continue;
    tokens.push({ bold: j % 2 === 1, text: part });
  }
  return tokens;
}

function parseRichTextTokens(text) {
  const cached = RICH_TEXT_CACHE.get(text);
  if (cached) return cached;
  const result = [];
  const warnSegments = text.split(/(⚠️\s*第三方中转[^。]*。)/g);
  for (const seg of warnSegments) {
    if (!seg) continue;
    if (seg.startsWith("⚠️")) {
      result.push({ warn: true, text: seg });
      continue;
    }
    const boldSegments = seg.split(/(\B\*\*[^*]+\*\*|\*\*[^*]+\*\*)/g);
    for (const part of boldSegments) {
      if (!part) continue;
      if (part.startsWith("**") && part.endsWith("**") && part.length > 4) {
        result.push({ bold: true, text: part.slice(2, -2) });
      } else {
        result.push(...parseKeyFactTokens(part));
      }
    }
  }
  if (RICH_TEXT_CACHE.size >= MAX_RICH_TEXT_CACHE) RICH_TEXT_CACHE.clear();
  RICH_TEXT_CACHE.set(text, result);
  return result;
}

function renderRichText(text) {
  if (!text || typeof text !== "string") return text;
  const tokens = parseRichTextTokens(text);
  return tokens.map((token, i) => {
    if (token.warn) {
      return (
        <strong key={`warn-${i}`} className="font-semibold text-red-600 dark:text-red-400">
          {token.text}
        </strong>
      );
    }
    if (token.bold) {
      return (
        <strong key={i} className="font-semibold text-oai-black dark:text-white">
          {token.text}
        </strong>
      );
    }
    return token.text;
  });
}

/// 福利卡描述：收束到三行，只在文本真被截断时出「展开全文」按钮（站主 2026-11-21：
/// 旧版用 96 字符启发式，短描述也挂按钮、点开没变化，纯属画蛇添足）。
/// 判定=布局实测：clamp 生效时 scrollHeight 是整段高度、clientHeight 是可见高度，
/// 差值超过 1px 即有溢出；ResizeObserver 兜宽度变化重排。无布局引擎（jsdom 两值
/// 皆 0）时退回旧的长度启发式，测试两条路径都可覆盖。展开状态留在卡片实例上——
/// 切页/筛选项变化重排时按新实例重置，可接受。
///
/// 测量分两层收敛（性能，2026-12-01）：
///   ① 只量**快要出现在视口里**的卡片。一次进页面要挂 88 张卡，全量测量会把
///      「是否出展开按钮」算成 88 份首屏工作，而用户第一眼只看得到 4 张——量
///      屏外的没有任何收益。滚动到附近时 IntersectionObserver 再补测。
///   ② 同一帧内的测量合批：先一次性读完所有高度（中间不写 DOM，浏览器只排版
///      一次），再统一 setState 让 React 合并成一次渲染。读取由共享的单个
///      ResizeObserver / IntersectionObserver 触发，卡片再多也只多两个观察器。
const overflowJobs = new Map(); // 描述元素 → job，卡片卸载时移除
const overflowHosts = new Map(); // 卡片元素 → 描述元素（观察卡片，不观察它自己）
const overflowVisible = new WeakSet(); // 当前落在视口（含预取边距）内的描述元素
let overflowFrame = 0;
let overflowResizeObserver = null;
let overflowIntersectionObserver = null;

function flushOverflowMeasurements() {
  overflowFrame = 0;
  const jobs = [];
  for (const [element, job] of overflowJobs) {
    if (overflowVisible.has(element)) jobs.push(job);
  }
  // 先读后写：读取阶段不碰 DOM，整批共用一次布局。
  const measured = jobs.map((job) => job.read());
  jobs.forEach((job, index) => job.apply(measured[index]));
}

function scheduleOverflowMeasurements() {
  if (overflowFrame) return;
  overflowFrame = requestAnimationFrame(flushOverflowMeasurements);
}

function sharedOverflowResizeObserver() {
  if (typeof ResizeObserver === "undefined") return null;
  if (!overflowResizeObserver) {
    overflowResizeObserver = new ResizeObserver((entries) => {
      // 段落拿到布局盒 = 这张卡已经排过版（视口内、或 content-visibility 放行），
      // 直接当成可见补一次；宽度变化也走这里重算。
      for (const entry of entries) {
        if (entry.contentRect.height > 0) overflowVisible.add(entry.target);
      }
      scheduleOverflowMeasurements();
    });
  }
  return overflowResizeObserver;
}

// 观察的是**卡片**而不是描述段落：卡片带 content-visibility:auto，屏外的卡片连
// 段落盒子都不会生成，直接观察段落会永远等不到回调（死锁）。卡片的占位盒子一直
// 在，所以能正常进出视口；描述盒子一出现，ResizeObserver 会再补一次真测量。
// 预取边距：卡片滚到视口上下各 600px 时就提前算好，滚动时按钮已经在位。
function sharedOverflowIntersectionObserver() {
  if (typeof IntersectionObserver === "undefined") return null;
  if (!overflowIntersectionObserver) {
    overflowIntersectionObserver = new IntersectionObserver((entries) => {
      let becameVisible = false;
      for (const entry of entries) {
        const target = overflowHosts.get(entry.target);
        if (!target) continue;
        if (entry.isIntersecting) {
          overflowVisible.add(target);
          becameVisible = true;
        } else {
          overflowVisible.delete(target);
        }
      }
      if (becameVisible) scheduleOverflowMeasurements();
    }, { rootMargin: "600px 0px" });
  }
  return overflowIntersectionObserver;
}

export function PerkCardDescription({ text }) {
  const [expanded, setExpanded] = useState(false);
  const [hasOverflow, setHasOverflow] = useState(false);
  const textRef = useRef(null);

  useEffect(() => {
    if (expanded) return undefined; // 展开态 clamp 已摘，保留收起时的判定即可
    const element = textRef.current;
    if (!element) return undefined;
    const job = {
      read: () => {
        if (element.scrollHeight === 0 && element.clientHeight === 0) {
          // 无布局引擎（jsdom）：没有可测的几何，退回长度启发式。
          // 有布局引擎却拿不到几何 = 卡片内容被 content-visibility 跳过，等它
          // 滚进视口时 ResizeObserver 会再来一次，这里先不要凭空出按钮。
          if (document.documentElement.clientHeight > 0) return false;
          return typeof text === "string" && text.length > 96;
        }
        return element.scrollHeight > element.clientHeight + 1;
      },
      apply: (next) => setHasOverflow(next),
    };
    overflowJobs.set(element, job);
    // 没有 IntersectionObserver 的环境（旧运行时/测试）直接当可见，行为退回
    // 「注册即测」——判定口径不变，只是全量。
    const host = element.closest(".perk-card-cv") || element;
    const intersection = sharedOverflowIntersectionObserver();
    if (intersection) {
      overflowHosts.set(host, element);
      intersection.observe(host);
    } else {
      overflowVisible.add(element);
      scheduleOverflowMeasurements();
    }
    const resize = sharedOverflowResizeObserver();
    resize?.observe(element);
    return () => {
      overflowJobs.delete(element);
      overflowVisible.delete(element);
      if (overflowHosts.get(host) === element) overflowHosts.delete(host);
      intersection?.unobserve(host);
      resize?.unobserve(element);
    };
  }, [expanded, text]);

  return (
    <div className="mt-3">
      <p
        ref={textRef}
        className="text-xs leading-relaxed text-oai-gray-600 dark:text-oai-gray-300"
        style={!expanded ? COLLAPSED_DESC_STYLE : undefined}
      >
        {renderRichText(text)}
      </p>
      {hasOverflow ? (
        <button
          type="button"
          onClick={() => setExpanded((current) => !current)}
          className="mt-1 text-[11px] font-medium text-oai-brand-600 hover:underline dark:text-oai-brand-400"
          aria-expanded={expanded}
        >
          {expanded ? copy("perks.desc.collapse") : copy("perks.desc.expand")}
        </button>
      ) : null}
    </div>
  );
}

// 补记实际领取日（站主 2026-11-13）：漏标/晚标的月领与一次性卡，可把日期回改
// 到真实领取日（月领限本月内，不得晚于今天）。只修日期，不改领取次数与连击。
function ClaimDateAdjust({ date, today, monthScoped, onApply }) {
  const [editing, setEditing] = useState(false);
  const minDate = monthScoped ? `${today.slice(0, 7)}-01` : undefined;
  if (!editing) {
    return (
      <button
        type="button"
        onClick={() => setEditing(true)}
        className="mt-1 flex w-full items-center justify-center gap-1 text-[10px] text-oai-gray-400 underline-offset-2 hover:text-oai-gray-600 hover:underline dark:text-oai-gray-500 dark:hover:text-oai-gray-300"
      >
        {copy("perks.claim.adjust_date")}
      </button>
    );
  }
  return (
    <label className="mt-1 flex w-full items-center justify-center gap-1.5 text-[10px] text-oai-gray-500 dark:text-oai-gray-400">
      <span>{copy("perks.claim.adjust_date")}</span>
      <input
        type="date"
        value={date}
        min={minDate}
        max={today}
        onChange={(e) => {
          const nextDate = e.target.value;
          if (!nextDate) return;
          onApply(nextDate);
          setEditing(false);
        }}
        onBlur={() => setEditing(false)}
        className="rounded border border-oai-gray-300 bg-white px-1 py-0.5 text-[10px] text-oai-gray-700 dark:border-oai-gray-600 dark:bg-oai-gray-800 dark:text-oai-gray-200"
      />
    </label>
  );
}

const OFFER_STATUS_LABELS = {
  active: () => copy("perks.offer.status.active"),
  ended: () => copy("perks.offer.status.ended"),
  pending_verification: () => copy("perks.offer.status.pending"),
  paused: () => copy("perks.offer.status.paused"),
};
const OFFER_KIND_LABELS = {
  free: () => copy("perks.offer.kind.free"),
  new_user: () => copy("perks.offer.kind.new_user"),
  student: () => copy("perks.offer.kind.student"),
  trial: () => copy("perks.offer.kind.trial"),
  paid_promotion: () => copy("perks.offer.kind.paid"),
  invite: () => copy("perks.offer.kind.invite"),
  contest: () => copy("perks.offer.kind.contest"),
};
const OFFER_ELIGIBILITY_LABELS = {
  none: () => copy("perks.offer.eligibility.none"),
  new_user: () => copy("perks.offer.eligibility.new_user"),
  student: () => copy("perks.offer.eligibility.student"),
  paid_or_trial: () => copy("perks.offer.eligibility.paid_or_trial"),
  paid: () => copy("perks.offer.eligibility.paid"),
  real_name: () => copy("perks.offer.eligibility.real_name"),
  contest: () => copy("perks.offer.eligibility.contest"),
  invite: () => copy("perks.offer.eligibility.invite"),
};

export const PerkCard = React.memo(function PerkCard({ item, claims, claimDay, onToggleClaim, onToggleOffer, onAdjustClaimDate, aihot }) {
  const locale = getCopyLocale();
  // 活动截止倒计时：自家人工 endsAt 优先，AIHOT 映射 deal 的最早 ends_at 兜底
  // （AIHOT 列表红字「还剩 N 天」同源数据，2026-11-14 联动）。
  const deadline = perkDaysLeft(item.endsAt || aihot?.endsAt);
  const [copied, setCopied] = useState(false);

  const handleCopyCode = (e) => {
    e.stopPropagation();
    if (!item.inviteCode) return;
    const text = item.inviteCode;
    const onSuccess = () => {
      setCopied(true);
      showToast({
        title: copy("perks.copy.success", { name: item.name, code: text }),
      });
      setTimeout(() => setCopied(false), 2500);
    };
    const onFailure = () => {
      showToast({ title: copy("perks.copy.failed") });
    };

    if (navigator?.clipboard?.writeText) {
      navigator.clipboard.writeText(text).then(onSuccess).catch(() => {
        if (fallbackCopy(text)) onSuccess();
        else onFailure();
      });
    } else {
      if (fallbackCopy(text)) onSuccess();
      else onFailure();
    }
  };


  return (
    <div
      id={`perk-${item.id}`}
      className={cn(
        "perk-card-cv group relative flex flex-col justify-between overflow-hidden rounded-2xl border border-oai-gray-200/90 bg-white p-5 shadow-xs transition-all duration-200 hover:-translate-y-0.5 hover:border-oai-gray-300 hover:shadow-md dark:border-oai-gray-800/90 dark:bg-oai-gray-900/80 dark:hover:border-oai-gray-700 dark:hover:shadow-black/40",
        // 卡册点击跳转后的高亮闪烁（2026-11-11 站主要求点击联动）。
      )}
    >
      <div>
        {/* Card Header */}
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-3">
            <ProviderLogo item={item} />
            <div className="min-w-0">
              <h3 className="truncate font-semibold text-oai-black text-base dark:text-white">
                {item.name}
              </h3>
              <div className="mt-1 flex flex-wrap gap-1.5">
                {item.tags.map((tag) => (
                  <span
                    key={tag}
                    className="inline-flex items-center rounded-md bg-oai-gray-100 px-1.5 py-0.5 text-[11px] font-medium text-oai-gray-600 dark:bg-oai-gray-800 dark:text-oai-gray-300"
                  >
                    {tag}
                  </span>
                ))}
              </div>
            </div>
          </div>
        </div>

        {/* Feature Badge */}
        <div className="mt-3.5">
          <div
            className={cn(
              "inline-flex max-w-full items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs font-semibold leading-normal tracking-tight break-words",
              getBadgeStyle(item.badgeType)
            )}
          >
            <Sparkles className="h-3.5 w-3.5 shrink-0 opacity-80" aria-hidden />
            <span className="min-w-0 leading-tight">{item.badge}</span>
          </div>
          {deadline && (
            <span
              className={cn(
                "mt-2 inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[11px] font-medium",
                deadline.ended
                  ? "border-oai-gray-200 bg-oai-gray-100 text-oai-gray-500 dark:border-oai-gray-700 dark:bg-oai-gray-800 dark:text-oai-gray-400"
                  : deadline.days <= 3
                    ? "border-rose-500/30 bg-rose-500/10 text-rose-600 dark:border-rose-400/30 dark:bg-rose-500/15 dark:text-rose-300"
                    : "border-amber-500/30 bg-amber-500/10 text-amber-700 dark:border-amber-400/30 dark:bg-amber-400/10 dark:text-amber-300",
              )}
            >
              <Info className="h-3 w-3" aria-hidden />
              <span>
                {deadline.ended
                  ? copy("perks.deal.ended")
                  : copy("perks.deal.left_days", { days: deadline.days })}
              </span>
            </span>
          )}
        </div>

        {/* Description — 站主 2026-11-12：长描述默认收束到三行，点「展开」看全文；
            重点（金额/时长/实名/稳定/速度）已由 renderBoldText 自动加粗。 */}
        <PerkCardDescription text={item.description} />

        {/* Tips Box */}
        {item.tips && (
          <div className="mt-3 flex items-start gap-2 rounded-xl bg-oai-gray-50/80 p-2.5 text-[11px] leading-relaxed text-oai-gray-500 border border-oai-gray-200/50 dark:bg-oai-gray-950/60 dark:text-oai-gray-300 dark:border-oai-gray-800/60">
            <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-500 dark:text-amber-400" aria-hidden />
            <span className="flex-1">{renderRichText(item.tips)}</span>
          </div>
        )}

        {/* Provenance: which date this card was checked and against which page */}
        {item.checkedAt && item.sourceUrl && (
          <div className="mt-3 flex flex-wrap items-center gap-2 text-[11px] text-oai-gray-600 dark:text-oai-gray-300">
            <span>{copy("perks.card.checked", { date: item.checkedAt })}</span>
            {aihot?.date && (
              <span className="inline-flex items-center rounded-md bg-sky-500/10 px-1.5 py-0.5 font-medium text-sky-700 dark:bg-sky-500/15 dark:text-sky-300">
                {copy("perks.aihot.badge", { date: aihot.date })}
              </span>
            )}
            {aihot?.dropped && (
              <span className="inline-flex items-center rounded-md bg-amber-500/10 px-1.5 py-0.5 font-medium text-amber-700 dark:bg-amber-500/15 dark:text-amber-300">
                {copy("perks.aihot.dropped")}
              </span>
            )}
            {item.verification === "pending" ? (
              <span className="inline-flex items-center rounded-md bg-amber-500/10 px-1.5 py-0.5 font-medium text-amber-700 dark:bg-amber-500/15 dark:text-amber-300">
                {copy("perks.card.pending")}
              </span>
            ) : null}
            <a
              href={item.sourceUrl}
              target="_blank"
              rel="noreferrer noopener"
              className="inline-flex items-center gap-0.5 underline decoration-dotted underline-offset-2 transition hover:text-oai-gray-600 dark:hover:text-oai-gray-300"
            >
              <span>{copy("perks.card.source")}</span>
              <ArrowUpRight className="h-3 w-3" aria-hidden />
            </a>
            <a
              href={buildPerksFeedbackUrl(item)}
              target="_blank"
              rel="noreferrer noopener"
              className="inline-flex items-center gap-0.5 underline decoration-dotted underline-offset-2 transition hover:text-amber-600 dark:hover:text-amber-400"
            >
              <Flag className="h-3 w-3" aria-hidden />
              <span>{copy("perks.card.feedback")}</span>
            </a>
          </div>
        )}
      </div>

      {/* Card Actions */}
      <div className="mt-5 border-t border-oai-gray-100 pt-4 dark:border-oai-gray-800/80">
        {item.hasInvite ? (
          <div className="space-y-2">
            <div className="flex gap-2">
              <a
                href={item.inviteUrl}
                target="_blank"
                rel="noreferrer noopener"
                className="flex flex-1 items-center justify-center gap-1.5 rounded-xl bg-emerald-700 px-3.5 py-2 text-xs font-medium text-white shadow-xs transition hover:bg-emerald-800 active:scale-[0.98] dark:bg-emerald-700 dark:hover:bg-emerald-800"
              >
                <Gift className="h-3.5 w-3.5" aria-hidden />
                <span>{copy("perks.action.invite")}</span>
                <ArrowUpRight className="h-3 w-3 opacity-80" aria-hidden />
              </a>

              {item.inviteCode && (
                <button
                  type="button"
                  onClick={handleCopyCode}
                  title={copy("perks.action.copy_code")}
                  aria-label={copy("perks.action.copy_code")}
                  className="flex items-center justify-center rounded-xl border border-oai-gray-200 bg-white px-2.5 py-2 text-xs font-medium text-oai-gray-700 transition hover:bg-oai-gray-50 active:scale-[0.98] dark:border-oai-gray-700 dark:bg-oai-gray-800 dark:text-oai-gray-200 dark:hover:bg-oai-gray-700"
                >
                  {copied ? (
                    <Check className="h-3.5 w-3.5 text-emerald-500" aria-hidden />
                  ) : (
                    <Copy className="h-3.5 w-3.5" aria-hidden />
                  )}
                </button>
              )}
            </div>

            <a
              href={item.officialUrl}
              target="_blank"
              rel="noreferrer noopener"
              className="flex w-full items-center justify-center gap-1.5 rounded-xl border border-oai-gray-200/90 bg-oai-gray-50/50 py-1.5 text-[11px] font-medium text-oai-gray-600 transition hover:bg-oai-gray-100 hover:text-oai-gray-900 active:scale-[0.98] dark:border-oai-gray-800 dark:bg-oai-gray-950/40 dark:text-oai-gray-300 dark:hover:border-oai-gray-700 dark:hover:bg-oai-gray-800 dark:hover:text-white"
            >
              <span>{item.officialUrlLabel || copy("perks.action.official")}</span>
              <ExternalLink className="h-3 w-3 opacity-70" aria-hidden />
            </a>
          </div>
        ) : (
          <div>
            <a
              href={item.officialUrl}
              target="_blank"
              rel="noreferrer noopener"
              className="flex w-full items-center justify-center gap-1.5 rounded-xl border border-oai-gray-900/10 bg-oai-gray-900 px-3.5 py-2 text-xs font-semibold text-white shadow-xs transition hover:bg-oai-black active:scale-[0.98] dark:border-white/10 dark:bg-white dark:text-oai-black dark:hover:bg-oai-gray-100 dark:shadow-sm"
            >
              <span>{item.officialUrlLabel || copy("perks.action.official_direct")}</span>
              <ExternalLink className="h-3.5 w-3.5 opacity-80" aria-hidden />
            </a>
          </div>
        )}

        {item.officialUrlAlt ? (
          <a
            href={item.officialUrlAlt}
            target="_blank"
            rel="noreferrer noopener"
            className="mt-2 flex w-full items-center justify-center gap-1.5 rounded-xl border border-oai-gray-200/90 bg-oai-gray-50/50 py-1.5 text-[11px] font-medium text-oai-gray-600 transition hover:bg-oai-gray-100 hover:text-oai-gray-900 active:scale-[0.98] dark:border-oai-gray-800 dark:bg-oai-gray-950/40 dark:text-oai-gray-300 dark:hover:border-oai-gray-700 dark:hover:bg-oai-gray-800 dark:hover:text-white"
          >
            <span>{item.officialUrlAltLabel || copy("perks.action.official_direct")}</span>
            <ExternalLink className="h-3 w-3 opacity-70" aria-hidden />
          </a>
        ) : null}

        {Array.isArray(item.offers) && item.offers.length ? (
          <div className="mt-3 space-y-2">
            {item.offers.map((offer) => {
              const cycle = offer.claimCycle;
              const target = perkOfferTarget(offer);
              const status = offer.status || "active";
              const deadline = perkDaysLeft(offer.endsAt);
              const effectiveStatus = deadline?.ended && status === "active" ? "ended" : status;
              const claimable = cycle !== "none" && effectiveStatus === "active";
              const claimedAt = claimable ? getPerkClaimDate(target, claims, cycle, claimDay) : null;
              const title = locale === "en" && offer.titleEn ? offer.titleEn : offer.title;
              const labelKey = cycle === "daily"
                ? (claimedAt ? "perks.claim.daily_claimed" : "perks.claim.daily_mark")
                : cycle === "monthly"
                  ? (claimedAt ? "perks.claim.monthly_claimed" : "perks.claim.monthly_mark")
                  : (claimedAt ? "perks.claim.claimed" : "perks.claim.mark");
              return (
                <div
                  key={offer.offerId}
                  className="rounded-xl border border-oai-gray-200/80 bg-oai-gray-50/40 p-2.5 dark:border-oai-gray-800 dark:bg-oai-gray-950/40"
                >
                  <div className="flex items-start justify-between gap-2">
                    <p className="min-w-0 text-[11px] font-semibold leading-snug text-oai-gray-800 dark:text-oai-gray-100">
                      {title}
                    </p>
                    <span className={cn(
                      "shrink-0 rounded-md px-1.5 py-0.5 text-[10px] font-medium",
                      effectiveStatus === "active"
                        ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
                        : "bg-oai-gray-200/70 text-oai-gray-500 dark:bg-oai-gray-800 dark:text-oai-gray-400",
                    )}>
                      {(OFFER_STATUS_LABELS[effectiveStatus] || OFFER_STATUS_LABELS.active)()}
                    </span>
                  </div>
                  <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[10px] text-oai-gray-500 dark:text-oai-gray-400">
                    <span>{(OFFER_KIND_LABELS[offer.kind] || OFFER_KIND_LABELS.free)()}</span>
                    {offer.eligibility && offer.eligibility !== "none" ? (
                      <span>· {(OFFER_ELIGIBILITY_LABELS[offer.eligibility] || (() => offer.eligibility))()}</span>
                    ) : null}
                    {Number.isFinite(offer.amount) ? (
                      <span>· {offer.amount.toLocaleString()} {offer.unit || ""}</span>
                    ) : null}
                    {Number.isFinite(offer.estimateYuan) ? (
                      <span>· ≈¥{offer.estimateYuan}</span>
                    ) : null}
                    {deadline ? (
                      <span className={deadline.ended ? "text-rose-600 dark:text-rose-400" : ""}>
                        · {deadline.ended ? copy("perks.deal.ended") : copy("perks.deal.left_days", { days: deadline.days })}
                      </span>
                    ) : null}
                  </div>
                  {claimable ? (
                    <button
                      type="button"
                      onClick={() => { if (!claimedAt) onToggleOffer?.(offer, item); }}
                      disabled={Boolean(claimedAt)}
                      aria-disabled={Boolean(claimedAt)}
                      aria-pressed={Boolean(claimedAt)}
                      className={cn(
                        "mt-2 flex w-full items-center justify-center gap-1.5 rounded-lg border py-1 text-[10px] font-medium transition active:scale-[0.98]",
                        claimedAt
                          ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:border-emerald-500/30 dark:bg-emerald-500/15 dark:text-emerald-300"
                          : "border-oai-gray-200/90 bg-white text-oai-gray-500 hover:bg-oai-gray-50 hover:text-oai-gray-800 dark:border-oai-gray-500 dark:bg-oai-gray-800/60 dark:text-oai-gray-300",
                      )}
                    >
                      {claimedAt ? <Check className="h-3 w-3" aria-hidden /> : <Sparkles className="h-3 w-3" aria-hidden />}
                      <span>{copy(labelKey, { date: claimedAt })}</span>
                    </button>
                  ) : null}
                </div>
              );
            })}
          </div>
        ) : null}

        {!(Array.isArray(item.offers) && item.offers.length) ? getPerkClaimCycles(item).map((cycle) => {
          const claimedAt = getPerkClaimDate(item, claims, cycle, claimDay);
          const labelKey = cycle === "once" ? (claimedAt ? "perks.claim.claimed" : "perks.claim.mark")
            : cycle === "daily" ? (claimedAt ? "perks.claim.daily_claimed" : "perks.claim.daily_mark")
              : (claimedAt ? "perks.claim.monthly_claimed" : "perks.claim.monthly_mark");
          return (
            <React.Fragment key={cycle}>
              <button
                type="button"
                onClick={() => { if (!claimedAt) onToggleClaim(item, cycle); }}
                disabled={Boolean(claimedAt)}
                aria-disabled={Boolean(claimedAt)}
                aria-pressed={Boolean(claimedAt)}
                className={cn(
                  "mt-2 flex w-full items-center justify-center gap-1.5 rounded-xl border py-1.5 text-[11px] font-medium transition active:scale-[0.98]",
                  claimedAt
                    ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:border-emerald-500/30 dark:bg-emerald-500/15 dark:text-emerald-300"
                    : "border-oai-gray-200/90 bg-white text-oai-gray-500 hover:bg-oai-gray-50 hover:text-oai-gray-800 dark:border-oai-gray-500 dark:bg-oai-gray-800/60 dark:text-oai-gray-300 dark:hover:bg-oai-gray-800 dark:hover:text-oai-gray-200"
                )}
              >
                {claimedAt ? (
                  <Check className="h-3.5 w-3.5" aria-hidden />
                ) : (
                  <Sparkles className="h-3.5 w-3.5" aria-hidden />
                )}
                <span>{copy(labelKey, { date: claimedAt })}</span>
              </button>
              {claimedAt && cycle !== "daily" ? (
                <ClaimDateAdjust
                  date={claimedAt}
                  today={claimDay}
                  monthScoped={cycle === "monthly"}
                  onApply={(nextDate) => onAdjustClaimDate(item, cycle, nextDate)}
                />
              ) : null}
            </React.Fragment>
          );
        }) : null}
      </div>
    </div>
  );
});
