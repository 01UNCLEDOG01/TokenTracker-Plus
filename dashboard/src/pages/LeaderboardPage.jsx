import React, { lazy, Suspense, useCallback, useEffect, useMemo, useState } from "react";
import { useLocation, useNavigate, Link } from "react-router-dom";
import { Select } from "../ui/components";
import { motion } from "motion/react";
import {
  DndContext,
  KeyboardSensor,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import { restrictToHorizontalAxis } from "@dnd-kit/modifiers";
import {
  SortableContext,
  horizontalListSortingStrategy,
  sortableKeyboardCoordinates,
} from "@dnd-kit/sortable";
import { useInsforgeAuth } from "../contexts/InsforgeAuthContext.jsx";
import { useLoginModal } from "../contexts/LoginModalContext.jsx";
import { ProviderIcon } from "../ui/dashboard/components/ProviderIcon.jsx";
import { isAccessTokenReady, resolveAuthAccessTokenWithRetry } from "../lib/auth-token";
import { copy, getCopyLocale } from "../lib/copy";
import { formatCompactNumber } from "../lib/format";
import { cn } from "../lib/cn";
import { useCurrency } from "../hooks/useCurrency.js";
import { useTokenFormat } from "../hooks/useTokenFormat.js";
import { CURRENCY_USD, getCurrencySymbol } from "../lib/currency";
import {
  buildPageItems,
  clampInt,
  getPaginationFlags,
  pageContainingRank,
  prependMeRowToPage,
} from "../lib/leaderboard-ui";
import { getLeaderboardBaseUrl } from "../lib/config";
import { getDashboardEntryPath } from "../lib/host-mode";
import { isMockEnabled } from "../lib/mock-data";
import {
  getLeaderboard,
  isLocalLeaderboardHost,
} from "../lib/api";
import {
  getLeaderboardPreloadContextKey,
  publishLeaderboardPreloadState,
  readLeaderboardPreloadState,
} from "../lib/dashboard-preload.js";
import {
  CLOUD_LEADERBOARD_REFRESHED_EVENT,
  getCloudSyncEnabled,
  setCloudSyncEnabled,
} from "../lib/cloud-sync-prefs";
import { runCloudUsageSyncNow } from "../lib/cloud-sync";
import { LeaderboardAvatar } from "../components/LeaderboardAvatar.jsx";
import { LeaderboardProviderColumnHeader } from "../components/LeaderboardProviderColumnHeader.jsx";
import { BadgeMini } from "../ui/achievements/BadgeMini.jsx";
import { useEquippedTitle } from "../ui/achievements/title-registry.js";
import { EquippedTitleBadge } from "../ui/achievements/EquippedTitleBadge.jsx";

const LeaderboardProfileModal = lazy(() =>
  import("../components/leaderboard/LeaderboardProfileModal.jsx").then((m) => ({
    default: m.LeaderboardProfileModal,
  })),
);
const CommunityStatsModal = lazy(() =>
  import("../components/leaderboard/CommunityStatsModal.jsx").then((m) => ({
    default: m.CommunityStatsModal,
  })),
);
import { LeaderboardSkeleton } from "../components/LeaderboardSkeleton.jsx";
import { LeaderboardTableScroll } from "../components/LeaderboardTableScroll.jsx";
import { SortableColumnHeader } from "../components/SortableColumnHeader.jsx";
import { useColumnOrder } from "../hooks/use-column-order.js";
import { useLocalProfile } from "../lib/local-profile.js";
import { LeaderboardMeChip } from "../components/LeaderboardSummaryCard.jsx";
import { useCommunityStats } from "../hooks/use-community-stats.js";
import {
  LB_STICKY_TH_RANK,
  LB_STICKY_TH_USER,
  LEADERBOARD_TOKEN_COLUMNS,
  lbStickyTdRank,
  lbStickyTdUser,
} from "../lib/leaderboard-columns.js";

const PAGE_SIZE_OPTIONS = [10, 20, 50, 100];
const DEFAULT_PAGE_SIZE = 20;
const PAGE_SIZE_STORAGE_KEY = "tokentracker:leaderboard:pageSize";

function readStoredPageSize() {
  if (typeof window === "undefined") return DEFAULT_PAGE_SIZE;
  try {
    const raw = window.localStorage.getItem(PAGE_SIZE_STORAGE_KEY);
    const n = Number(raw);
    if (PAGE_SIZE_OPTIONS.includes(n)) return n;
  } catch {
    // ignore storage errors (private mode, disabled, etc.)
  }
  return DEFAULT_PAGE_SIZE;
}

function formatCost(value, currency, rate) {
  // null/undefined = unavailable; 0 = a real zero, not missing data.
  if (value == null || value === "") return "—";
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return "—";
  const symbol = getCurrencySymbol(currency);
  const converted = currency === CURRENCY_USD ? n : n * rate;
  if (converted === 0) return `${symbol}0.00`;
  if (converted >= 1000) return `${symbol}${Math.round(converted).toLocaleString()}`;
  if (converted >= 10) return `${symbol}${Math.round(converted)}`;
  return `${symbol}${converted.toFixed(2)}`;
}

function pickAvatarUrl(user) {
  if (!user || typeof user !== "object") return null;
  const meta = user.user_metadata && typeof user.user_metadata === "object" ? user.user_metadata : {};
  const prof = user.profile && typeof user.profile === "object" ? user.profile : {};
  const u = meta.avatar_url || meta.picture || prof.avatar_url || user.avatar_url;
  return typeof u === "string" && u.trim() ? u.trim() : null;
}

function pickAvatarName(user) {
  if (!user || typeof user !== "object") return null;
  const meta = user.user_metadata && typeof user.user_metadata === "object" ? user.user_metadata : {};
  const prof = user.profile && typeof user.profile === "object" ? user.profile : {};
  const n = meta.display_name || meta.full_name || meta.name || prof.display_name || prof.full_name || user.display_name;
  return typeof n === "string" && n.trim() ? n.trim() : null;
}

function formatLeaderboardUpdatedAt(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return null;

  const locale = getCopyLocale();
  return {
    dateTime: date.toISOString(),
    display: new Intl.DateTimeFormat(locale, {
      dateStyle: "medium",
      timeStyle: "short",
    }).format(date),
    exact: new Intl.DateTimeFormat(locale, {
      dateStyle: "full",
      timeStyle: "long",
    }).format(date),
  };
}

function TotalTokens({ value }) {
  const { formatTokens, formatTokensTooltip } = useTokenFormat();
  return <span title={formatTokensTooltip(value)}>{formatTokens(value)}</span>;
}

function CommunityStatsChip({ communityStats, onClick }) {
  const { formatTokens, formatTokensTooltip } = useTokenFormat();
  if (communityStats.status !== "ready") return null;

  return (
    <button 
      type="button"
      onClick={onClick}
      className="inline-flex min-w-0 max-w-full flex-1 items-center gap-1.5 whitespace-nowrap rounded-xl border border-oai-gray-200 bg-oai-gray-50/50 px-2.5 py-2 text-xs text-oai-gray-500 backdrop-blur-md transition-all duration-300 hover:border-oai-gray-400 hover:bg-oai-gray-100/40 active:scale-[0.97] dark:border-oai-gray-800 dark:bg-white/[0.02] dark:text-oai-gray-400 dark:hover:border-oai-gray-500/80 dark:hover:bg-oai-gray-900/20 sm:h-9 sm:flex-none sm:gap-2.5 sm:rounded-full sm:px-3.5 sm:py-0"
      title={copy("leaderboard.community.view_stats")}
    >
      <span className="relative flex h-1.5 w-1.5 shrink-0" aria-hidden="true">
        <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-oai-gray-400/80 opacity-75 duration-1000" />
        <span className="relative inline-flex h-1.5 w-1.5 rounded-full bg-oai-gray-400 dark:bg-oai-gray-500" />
      </span>
      
      <span className="flex items-center gap-1">
        <span className="font-semibold text-oai-black dark:text-white tabular-nums">
          <span title={formatTokensTooltip(communityStats.tokenFloor)}>
            {communityStats.tokenIsLowerBound ? "≥ " : ""}
            {formatTokens(communityStats.tokenFloor)}
          </span>
        </span>
        <span className="text-[10px] text-oai-gray-400 dark:text-oai-gray-500">
          {copy("leaderboard.community.tokens_chip")}
        </span>
      </span>

      <span className="text-oai-gray-200 dark:text-oai-gray-800 select-none">·</span>

      <span className="flex items-center gap-1">
        <span className="font-semibold text-oai-black dark:text-white tabular-nums">
          <span className="sm:hidden">{formatCompactNumber(communityStats.totalEntries)}</span>
          <span className="hidden sm:inline">{(Number(communityStats.totalEntries) || 0).toLocaleString("en-US")}</span>
        </span>
        <span className="text-[10px] text-oai-gray-400 dark:text-oai-gray-500">
          {copy("leaderboard.community.devs_chip")}
        </span>
      </span>
    </button>
  );
}

function LeaderboardTokenCells({ entry, isMe, orderedColumns }) {
  const { formatTokens, formatTokensTooltip } = useTokenFormat();
  const numCls = isMe
    ? "text-oai-gray-700 dark:text-oai-gray-300"
    : "text-oai-gray-500 dark:text-oai-gray-400";
  const cellBg = isMe
    ? "bg-oai-gray-50 dark:bg-oai-gray-900"
    : "bg-white dark:bg-oai-gray-950 group-hover:bg-oai-gray-50 dark:group-hover:bg-oai-gray-900";
  return orderedColumns.map((col) => {
    // A snapshot stores a real 0 for providers a row never used; rendering
    // that as "0" turned the wide table into a wall of zeroes. Absent and zero
    // both read as "-", like every other empty cell.
    const tokens = Number(entry?.[col.key]) || 0;
    return (
      <td
        key={col.key}
        data-column-key={col.key}
        title={tokens > 0 ? formatTokensTooltip(tokens) : undefined}
        className={cn("hidden sm:table-cell px-3 sm:px-4 py-4 whitespace-nowrap text-right tabular-nums", numCls, cellBg)}
      >
        {tokens > 0 ? formatTokens(tokens) : "-"}
      </td>
    );
  });
}

function providerNameFromColumn(column) {
  if (column?.key === "gpt_tokens") return "CODEX";
  if (column?.key === "claude_tokens") return "CLAUDE";
  const fileName = column?.icon?.split("/").pop() || "";
  return fileName.replace(/\.svg$/i, "").toUpperCase() || "OTHER";
}

const RANK_MEDAL_GLOW = {
  1: "ring-2 ring-amber-400 dark:ring-amber-500/80 shadow-[0_0_8px_rgba(245,158,11,0.25)]",
  2: "ring-2 ring-slate-350 dark:ring-slate-450 shadow-[0_0_8px_rgba(148,163,184,0.2)]",
  3: "ring-2 ring-orange-400 dark:ring-orange-500/70 shadow-[0_0_8px_rgba(249,115,22,0.25)]",
};

function MobileRankCell({ rank, placeholder }) {
  if (rank === 1) {
    return (
      <span className="text-base font-extrabold italic text-amber-500 dark:text-amber-400 tracking-tighter">
        1
      </span>
    );
  }
  if (rank === 2) {
    return (
      <span className="text-base font-extrabold italic text-slate-400 dark:text-slate-350 tracking-tighter">
        2
      </span>
    );
  }
  if (rank === 3) {
    return (
      <span className="text-base font-extrabold italic text-orange-500 dark:text-orange-400 tracking-tighter">
        3
      </span>
    );
  }
  return (
    <span className="text-[13px] font-bold tabular-nums text-oai-gray-400 dark:text-oai-gray-500">
      {rank == null ? placeholder : `#${rank}`}
    </span>
  );
}

function MobileGithubBadge({ githubUrl }) {
  return (
    <a
      href={githubUrl}
      target="_blank"
      rel="noopener noreferrer"
      onClick={(e) => e.stopPropagation()}
      aria-label="GitHub profile"
      className="absolute bottom-0 right-0 translate-x-1 translate-y-1 flex h-4.5 w-4.5 items-center justify-center rounded-full bg-white dark:bg-oai-gray-950 text-oai-black dark:text-oai-gray-100 shadow border border-oai-gray-100 dark:border-oai-gray-800 transition-transform active:scale-110"
    >
      <ProviderIcon provider="GITHUB" size={11} />
    </a>
  );
}

function MobileProviderStats({ entry, orderedColumns }) {
  const { formatTokens, formatTokensTooltip } = useTokenFormat();
  const activeColumns = orderedColumns.filter((column) => {
    const value = Number(entry?.[column.key]);
    return Number.isFinite(value) && value > 0;
  });

  if (activeColumns.length === 0) return null;

  return (
    <div className="mt-3 flex flex-wrap items-center gap-x-1.5 gap-y-2 border-t border-oai-gray-100/70 pt-3 dark:border-oai-gray-800/60">
      {activeColumns.map((column) => {
        const label = copy(column.copyKey);
        return (
          <span
            key={column.key}
            title={label}
            aria-label={`${label}: ${formatTokensTooltip(entry?.[column.key])}`}
            className="inline-flex shrink-0 items-center gap-1 rounded-full bg-oai-gray-50/80 dark:bg-oai-gray-900/60 px-2 py-0.5 border border-oai-gray-100/80 dark:border-oai-gray-800/40 text-[10px] font-medium text-oai-gray-600 dark:text-oai-gray-300 transition-colors"
          >
            <ProviderIcon
              provider={providerNameFromColumn(column)}
              size={12}
              className="shrink-0 opacity-90"
            />
            <span className="tabular-nums">{formatTokens(entry?.[column.key])}</span>
          </span>
        );
      })}
    </div>
  );
}

function MobileLeaderboardRow({
  entry,
  entryIdx,
  name,
  avatarUrl,
  badgeLabel,
  meLabel,
  currency,
  rate,
  orderedColumns,
  placeholder,
  onOpenProfile,
  equippedTitle,
  showBadges = true,
  devicesExpanded = false,
  onToggleDevices,
}) {
  if (entry?.is_ellipsis) {
    return (
      <div
        key={`mobile-ellipsis-${entryIdx}`}
        aria-hidden="true"
        className="px-4 py-2 text-center text-xs tracking-[0.4em] text-oai-gray-400 dark:text-oai-gray-600"
      >
        ···
      </div>
    );
  }

  const isMe = Boolean(entry?.is_me);
  const isAnon = !isMe && isAnonymousName(entry?.display_name);
  const deviceRows = Array.isArray(entry?.devices) ? entry.devices : [];
  const hasDeviceRows = deviceRows.length !== 0;
  const profileUserId = typeof entry?.user_id === "string" ? entry.user_id : null;
  const rowClickable = Boolean(profileUserId);
  const rowName = name;
  const handleRowKey = (event) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      onOpenProfile(profileUserId);
    }
  };

  return (
    <div
      key={`mobile-row-${entry?.rank}-${rowName}`}
      role={rowClickable ? "button" : undefined}
      tabIndex={rowClickable ? 0 : undefined}
      onClick={rowClickable ? () => onOpenProfile(profileUserId) : undefined}
      onKeyDown={rowClickable ? handleRowKey : undefined}
      aria-label={rowClickable ? copy("leaderboard.profile_modal.row_aria", { name: rowName }) : undefined}
      className={cn(
        "relative mx-0 my-1 rounded-xl px-3.5 py-3 transition-all duration-200 border shadow-sm select-none",
        isMe
          ? "bg-oai-gray-50 dark:bg-oai-gray-900 border-oai-gray-300/60 dark:border-oai-gray-500/25"
          : isAnon
            ? "bg-white/90 dark:bg-oai-gray-950/90 border-oai-gray-100/70 dark:border-oai-gray-800/40"
            : "bg-white dark:bg-oai-gray-950 border-oai-gray-100 dark:border-oai-gray-800/60",
        rowClickable && "cursor-pointer hover:border-oai-gray-200 dark:hover:border-oai-gray-700/80 active:scale-[0.985] active:bg-oai-gray-50/60 dark:active:bg-oai-gray-900/40 focus:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-oai-gray-500/60",
      )}
    >
      <div className="flex min-w-0 items-center gap-3">
        <span className="flex w-5 shrink-0 items-center justify-center">
          <MobileRankCell rank={entry?.rank} placeholder={placeholder} />
        </span>
        <span className="relative inline-flex shrink-0">
          <span
            className={cn(
              "inline-flex rounded-full p-0.5 transition-all duration-300",
              (RANK_MEDAL_GLOW[entry?.rank] || "ring-1 ring-oai-gray-200 dark:ring-oai-gray-800/80"),
              isAnon && "opacity-60 grayscale-[15%]"
            )}
          >
            <LeaderboardAvatar
              size="md"
              avatarUrl={avatarUrl || entry?.avatar_url}
              displayName={rowName}
              seed={leaderboardAvatarSeed(entry, rowName)}
            />
          </span>
          {entry?.github_url && <MobileGithubBadge githubUrl={entry.github_url} />}
        </span>
        <div className="min-w-0 flex-1 pl-1">
          <div className="flex min-w-0 items-center gap-1.5">
            <span className={cn(
              "min-w-0 truncate text-sm tracking-tight",
              isMe ? "font-semibold text-oai-black dark:text-oai-white" : isAnon ? "font-normal text-oai-gray-400 dark:text-oai-gray-500" : "font-medium text-oai-gray-800 dark:text-oai-gray-200",
            )}>
              {rowName}
            </span>
            {isMe && equippedTitle && (
              <EquippedTitleBadge title={equippedTitle} size="xs" className="shrink-0" />
            )}
            {badgeLabel && (
              <span className="shrink-0 rounded bg-oai-brand-500/10 px-1.5 py-0.5 text-[10px] font-medium text-oai-brand-600 dark:text-oai-brand-400">
                {badgeLabel}
              </span>
            )}
            {showBadges && <BadgeMini badges={entry?.badges} className="shrink-0 scale-95" />}
            {hasDeviceRows && (
              <button
                type="button"
                aria-expanded={devicesExpanded}
                aria-label={copy(devicesExpanded ? "leaderboard.devices_collapse_aria" : "leaderboard.devices_expand_aria", { name })}
                onClick={(event) => {
                  event.stopPropagation();
                  if (typeof onToggleDevices === "function") onToggleDevices();
                }}
                className="inline-flex shrink-0 items-center gap-1 rounded px-1 py-0.5 text-[10px] font-medium text-oai-gray-400 transition-colors hover:bg-oai-gray-100 hover:text-oai-gray-600 dark:text-oai-gray-500 dark:hover:bg-oai-gray-800/70 dark:hover:text-oai-gray-300 focus:outline-none focus-visible:ring-2 focus-visible:ring-oai-gray-500/60"
              >
                <span className="tabular-nums">
                  {typeof entry?.device_count === "number" ? entry.device_count : deviceRows.length}
                </span>
                <svg viewBox="0 0 12 12" aria-hidden="true" className={cn("h-3 w-3 transition-transform duration-200", devicesExpanded && "rotate-180")} fill="none">
                  <path d="M2.5 4.5L6 8l3.5-3.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              </button>
            )}
          </div>
          <div className="mt-1 text-[11px] text-oai-gray-400 dark:text-oai-gray-500">
            <span>{copy("leaderboard.column.est_cost")}</span>
            <span className={cn("ml-1 tabular-nums font-medium", isAnon ? "text-oai-gray-400/80 dark:text-oai-gray-500/80" : "text-oai-gray-600 dark:text-oai-gray-300")}>
              {formatCost(entry?.estimated_cost_usd, currency, rate)}
            </span>
          </div>
        </div>
        <div className="shrink-0 text-right">
          <div className="text-[9px] font-semibold uppercase tracking-[0.08em] text-oai-gray-400 dark:text-oai-gray-500">
            {copy("leaderboard.column.total")}
          </div>
          <div className={cn(
            "mt-0.5 text-sm font-semibold tabular-nums tracking-tight",
            isMe ? "text-oai-black dark:text-oai-white" : isAnon ? "text-oai-gray-400 dark:text-oai-gray-500" : "text-oai-gray-800 dark:text-oai-gray-200",
          )}>
            <TotalTokens value={entry?.total_tokens} />
          </div>
        </div>
      </div>
      <MobileProviderStats entry={entry} orderedColumns={orderedColumns} />
      {devicesExpanded && hasDeviceRows && (
        <div className="mt-2 space-y-1">
          {deviceRows.map((device, deviceIdx) => {
            const deviceLabel = device?.device_label || device?.display_name || "";
            const deviceId = typeof device?.device_id === "string" && device.device_id.trim() ? device.device_id : null;
            const deviceClickable = Boolean(deviceId) && Boolean(profileUserId);
            return (
              <div
                key={`mobile-device-${entry?.rank}-${device?.device_id ?? deviceIdx}`}
                role={deviceClickable ? "button" : undefined}
                tabIndex={deviceClickable ? 0 : undefined}
                onClick={deviceClickable ? () => onOpenProfile(profileUserId, deviceId) : undefined}
                onKeyDown={deviceClickable ? (event) => {
                  if (event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    onOpenProfile(profileUserId, deviceId);
                  }
                } : undefined}
                aria-label={deviceClickable ? copy("leaderboard.profile_modal.row_aria", { name: deviceLabel }) : undefined}
                className={cn(
                  "flex items-center justify-between gap-2 rounded-lg bg-oai-gray-50 px-3 py-2 dark:bg-oai-gray-900/60",
                  deviceClickable && "cursor-pointer hover:bg-oai-gray-100 dark:hover:bg-oai-gray-900 focus:outline-none focus-visible:ring-2 focus-visible:ring-oai-gray-500/50",
                )}
              >
                <span className="min-w-0 truncate text-[11px] text-oai-gray-500 dark:text-oai-gray-400">
                  <span className="mr-1 text-oai-gray-400 dark:text-oai-gray-500" aria-hidden="true">↳</span>
                  {deviceLabel}
                </span>
                <span className="flex shrink-0 items-center gap-3 text-[11px] tabular-nums text-oai-gray-500 dark:text-oai-gray-400">
                  <TotalTokens value={device?.total_tokens} />
                  <span>{formatCost(device?.estimated_cost_usd, currency, rate)}</span>
                </span>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

// 展开式设备子行（站主 2026-12-13）：榜单按账号排名，设备行不再占名次，
// 而是挂在账号行的 devices 子数组里，点击账号行的 chevron 展开。点击子行
// 打开该设备的个人资料弹窗（device_id 是真实设备 UUID，profile 端已支持）。
function LeaderboardDeviceSubRow({ accountEntry, device, currency, rate, orderedColumns, onOpenProfile }) {
  const deviceId = typeof device?.device_id === "string" && device.device_id.trim() ? device.device_id : null;
  const label = device?.device_label || device?.display_name || "";
  const clickable = Boolean(deviceId) && Boolean(accountEntry?.user_id) && typeof onOpenProfile === "function";
  const rowProps = clickable
    ? {
        role: "button",
        tabIndex: 0,
        onClick: () => onOpenProfile(accountEntry.user_id, deviceId),
        onKeyDown: (event) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            onOpenProfile(accountEntry.user_id, deviceId);
          }
        },
        "aria-label": copy("leaderboard.profile_modal.row_aria", { name: label }),
      }
    : {};
  return (
    <tr
      className={cn(
        "bg-oai-gray-50/60 dark:bg-oai-gray-900/40 text-xs transition-colors",
        clickable && "cursor-pointer hover:bg-oai-gray-100/70 dark:hover:bg-oai-gray-900/70 focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-oai-gray-500/50",
      )}
      {...rowProps}
    >
      <td className={cn(lbStickyTdRank(false), "text-oai-gray-400 dark:text-oai-gray-500")} aria-hidden="true">
        ↳
      </td>
      <td className={lbStickyTdUser(false)}>
        <div className="flex min-w-0 items-center pl-7">
          <span className="min-w-0 truncate text-xs text-oai-gray-600 dark:text-oai-gray-300">{label}</span>
        </div>
      </td>
      <td className="px-3 sm:px-4 py-2.5 text-oai-gray-600 dark:text-oai-gray-300 whitespace-nowrap text-right tabular-nums">
        <TotalTokens value={device?.total_tokens} />
      </td>
      <td className="hidden sm:table-cell px-3 sm:px-4 py-2.5 text-oai-gray-500 dark:text-oai-gray-400 whitespace-nowrap text-right tabular-nums" title={copy("leaderboard.column.est_cost_tooltip")}>
        {formatCost(device?.estimated_cost_usd, currency, rate)}
      </td>
      <LeaderboardTokenCells entry={device} orderedColumns={orderedColumns} />
    </tr>
  );
}

const RANK_MEDAL = {
  1: { text: "text-amber-600 dark:text-amber-400", badge: "bg-amber-50 dark:bg-amber-900/20" },
  2: { text: "text-gray-500 dark:text-gray-300", badge: "bg-gray-50 dark:bg-gray-800/40" },
  3: { text: "text-orange-700 dark:text-orange-400", badge: "bg-orange-50 dark:bg-orange-900/20" },
};

function RankCell({ rank, placeholder }) {
  const medal = RANK_MEDAL[rank];
  if (medal) {
    return (
      <span className={cn("inline-flex items-center justify-center h-7 w-7 rounded-full text-xs font-bold", medal.text, medal.badge)}>
        {rank}
      </span>
    );
  }
  return <span className="inline-flex items-center justify-center h-7 w-7 text-sm">{rank ?? placeholder}</span>;
}

function normalizePeriod(value) {
  if (typeof value !== "string") return null;
  const v = value.trim().toLowerCase();
  if (v === "week") return v;
  if (v === "month") return v;
  if (v === "total") return v;
  return null;
}

function normalizeLeaderboardError(err) {
  if (!err) return copy("shared.error.prefix", { error: copy("leaderboard.error.unknown") });
  const msg = err?.message || String(err);
  const safe = String(msg || "").trim() || copy("leaderboard.error.unknown");
  return copy("shared.error.prefix", { error: safe });
}

/**
 * A private instance gates the leaderboard behind the account and answers
 * anonymous reads with 401/403. That is a signed-out state, not a failure:
 * the page shows the sign-in prompt instead of "HTTP 401" to the user.
 */
export function isLeaderboardAuthError(err) {
  const status = Number(err?.status ?? err?.statusCode);
  if (status === 401 || status === 403) return true;
  return /HTTP (?:401|403)\b/.test(String(err?.message || err || ""));
}

function normalizeName(value) {
  if (typeof value !== "string") return "";
  return value.trim();
}

function isAnonymousName(value) {
  const normalized = normalizeName(value);
  if (!normalized) return true;
  return normalized.toLowerCase() === "anonymous";
}

function leaderboardAvatarSeed(entry, displayName) {
  const id = typeof entry?.user_id === "string" ? entry.user_id.trim() : "";
  if (id) return id;
  return `${entry?.rank ?? ""}:${displayName}`;
}

function GithubLinkWithTooltip({ githubUrl }) {
  return (
    <span className="absolute left-1/2 top-full -translate-x-1/2 -translate-y-1/2 inline-flex group/gh">
      <a
        href={githubUrl}
        target="_blank"
        rel="noopener noreferrer"
        onClick={(e) => e.stopPropagation()}
        aria-label={copy("leaderboard.github.aria")}
        className="flex h-4 w-4 items-center justify-center rounded-full bg-white dark:bg-oai-gray-950 text-oai-black dark:text-oai-gray-100 transition-transform hover:scale-110"
      >
        <ProviderIcon provider="GITHUB" size={14} />
      </a>
      <span
        role="tooltip"
        className="invisible opacity-0 group-hover/gh:visible group-hover/gh:opacity-100 absolute left-0 bottom-full mb-2 whitespace-nowrap rounded-md bg-oai-black dark:bg-oai-gray-700 px-2.5 py-1.5 text-[11px] leading-relaxed text-white shadow-lg transition-opacity duration-150 z-50 before:content-[''] before:absolute before:inset-x-0 before:top-full before:h-2.5"
      >
        <span className="block">{copy("leaderboard.github.tooltipAction")}</span>
        <span className="block text-oai-gray-300 dark:text-oai-gray-400">
          {copy("leaderboard.github.tooltipPrefix")}{" "}
          <Link
            to="/settings"
            onClick={(e) => e.stopPropagation()}
            className="text-white underline underline-offset-2 decoration-oai-gray-400 hover:text-oai-brand-300 hover:decoration-oai-brand-300"
          >
            {copy("leaderboard.github.tooltipSettingsLink")}
          </Link>{" "}
          {copy("leaderboard.github.tooltipSuffix")}
        </span>
      </span>
    </span>
  );
}

/**
 * Cloud login is a prompt for remote/account-backed leaderboards only. A
 * local-history wall is self-sufficient and must not open a login dialog.
 */
export function shouldPromptLeaderboardLogin({
  localHistory,
  authLoading,
  mockEnabled,
  cloudSignedIn,
}) {
  return !localHistory && !authLoading && !mockEnabled && !cloudSignedIn;
}

export function LeaderboardPage({
  auth,
  signedIn,
  sessionSoftExpired,
}) {
  const location = useLocation();
  // Inside the Nectarlet frame the footer speaks for 拾蜜, not the old brand.
  const nectarletFooter = (location.pathname || "").startsWith("/nectarlet");
  const navigate = useNavigate();
  const { openLoginModal } = useLoginModal();
  const { signedIn: cloudSignedIn, loading: authLoading, user: cloudUser, displayName: cloudDisplayName, getAccessToken } = useInsforgeAuth();
  const localProfile = useLocalProfile();
  const equippedTitle = useEquippedTitle();
  const { currency, rate } = useCurrency();
  const leaderboardBaseUrl = useMemo(() => getLeaderboardBaseUrl(), []);
  const localHistory = isLocalLeaderboardHost();
  const mockEnabled = isMockEnabled();
  const authTokenAllowed = signedIn && !sessionSoftExpired;
  const authAccessToken = useMemo(() => {
    if (!authTokenAllowed) return null;
    if (typeof auth === "function") return auth;
    if (typeof auth === "string") return auth;
    if (auth && typeof auth === "object") return auth;
    return null;
  }, [auth, authTokenAllowed]);
  const effectiveAuthToken = authTokenAllowed ? authAccessToken : null;
  const authTokenReady = authTokenAllowed && isAccessTokenReady(effectiveAuthToken);

  const placeholder = copy("shared.placeholder.short");

  const defaultColumnKeys = useMemo(
    () => LEADERBOARD_TOKEN_COLUMNS.map((c) => c.key),
    [],
  );
  const { order: columnOrder, reorder: reorderColumns } = useColumnOrder(defaultColumnKeys);
  const columnsByKey = useMemo(() => {
    const map = new Map();
    for (const c of LEADERBOARD_TOKEN_COLUMNS) map.set(c.key, c);
    return map;
  }, []);
  const orderedColumns = useMemo(
    () => columnOrder.map((k) => columnsByKey.get(k)).filter(Boolean),
    [columnOrder, columnsByKey],
  );

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  const handleDragEnd = useCallback(
    (event) => {
      const { active, over } = event;
      if (!over || active.id === over.id) return;
      reorderColumns(String(active.id), String(over.id));
    },
    [reorderColumns],
  );

  const [listPage, setListPage] = useState(1);
  const [pageSize, setPageSizeState] = useState(readStoredPageSize);
  const [modalUserId, setModalUserId] = useState(null);
  // Which device row was opened. A per-device row must describe that machine,
  // not repeat the account aggregate.
  const [modalDeviceId, setModalDeviceId] = useState(null);
  const [isStatsModalOpen, setIsStatsModalOpen] = useState(false);
  const openProfileModal = useCallback((userId, deviceId = null) => {
    if (typeof userId === "string" && userId.trim()) {
      setModalUserId(userId.trim());
      setModalDeviceId(typeof deviceId === "string" && deviceId.trim() ? deviceId.trim() : null);
    }
  }, []);
  const closeProfileModal = useCallback(() => {
    setModalUserId(null);
    setModalDeviceId(null);
  }, []);

  const setPageSize = useCallback((next) => {
    const normalized = PAGE_SIZE_OPTIONS.includes(next) ? next : DEFAULT_PAGE_SIZE;
    setPageSizeState(normalized);
    setListPage(1);
    try {
      window.localStorage.setItem(PAGE_SIZE_STORAGE_KEY, String(normalized));
    } catch {
      // ignore
    }
  }, []);
  const [listReloadToken, setListReloadToken] = useState(0);
  // After a few seconds a pending list stops being "loading" and becomes a
  // question the page can answer: no sync yet, offline, or a slow request.
  const [slowList, setSlowList] = useState(false);

  const [cloudSyncOn, setCloudSyncOn] = useState(() => getCloudSyncEnabled());
  const [syncing, setSyncing] = useState(false);

  useEffect(() => {
    if (typeof window === "undefined") return undefined;
    const handleLeaderboardRefresh = () => {
      setListReloadToken((value) => value + 1);
    };
    window.addEventListener(CLOUD_LEADERBOARD_REFRESHED_EVENT, handleLeaderboardRefresh);
    return () => {
      window.removeEventListener(CLOUD_LEADERBOARD_REFRESHED_EVENT, handleLeaderboardRefresh);
    };
  }, []);

  const period = useMemo(() => {
    const params = new URLSearchParams(location?.search || "");
    return normalizePeriod(params.get("period")) || "total";
  }, [location?.search]);

  const handlePeriodChange = (nextPeriod) => {
    const normalized = normalizePeriod(nextPeriod);
    if (!normalized) return;
    if (normalized === period) return;
    const params = new URLSearchParams(location?.search || "");
    params.set("period", normalized);
    setListPage(1);
    navigate(`${location?.pathname || "/leaderboard"}?${params.toString()}`, { replace: true });
  };

  useEffect(() => {
    if (shouldPromptLeaderboardLogin({ localHistory, authLoading, mockEnabled, cloudSignedIn })) {
      openLoginModal();
    }
  }, [cloudSignedIn, authLoading, localHistory, mockEnabled, openLoginModal]);

  useEffect(() => {
    setListPage(1);
  }, [period]);

  const listOffset = useMemo(() => {
    const safePage = clampInt(listPage, { min: 1, max: 1_000_000, fallback: 1 });
    return (safePage - 1) * pageSize;
  }, [listPage, pageSize]);
  const leaderboardAccessMode = useMemo(() => {
    if (mockEnabled) return "mock";
    if (authLoading) return "unavailable";
    if (cloudSignedIn) return "cloud";
    if (signedIn) return "local";
    if (leaderboardBaseUrl) return "public";
    return "unavailable";
  }, [authLoading, cloudSignedIn, leaderboardBaseUrl, mockEnabled, signedIn]);

  const leaderboardPreloadContextKey = useMemo(
    () =>
      getLeaderboardPreloadContextKey({
        accessMode: leaderboardAccessMode,
        baseUrl: leaderboardBaseUrl,
        mockEnabled,
        userId: cloudUser?.id || null,
        period,
        pageSize,
        offset: listOffset,
      }),
    [cloudUser?.id, leaderboardAccessMode, leaderboardBaseUrl, listOffset, mockEnabled, pageSize, period],
  );

  const [listState, setListState] = useState(() => {
    const preloadedState = readLeaderboardPreloadState(leaderboardPreloadContextKey);
    if (preloadedState) {
      return {
        loading: false,
        error: null,
        data: preloadedState.data,
        contextKey: leaderboardPreloadContextKey,
      };
    }
    return {
      loading: false,
      error: null,
      data: null,
      contextKey: null,
    };
  });

  useEffect(() => {
    if (
      (!leaderboardBaseUrl && !mockEnabled && !localHistory) ||
      (!mockEnabled && leaderboardAccessMode === "unavailable" && !localHistory)
    ) {
      setListState({ loading: false, error: null, data: null, contextKey: null });
      return;
    }
    const cachedState = readLeaderboardPreloadState(leaderboardPreloadContextKey);
    let active = true;
    if (cachedState) {
      setListState({
        loading: false,
        error: null,
        data: cachedState.data,
        contextKey: leaderboardPreloadContextKey,
      });
    } else {
      setListState({
        loading: true,
        error: null,
        data: null,
        contextKey: null,
      });
    }
    (async () => {
      // The private instance gates leaderboard reads behind the account, so
      // resolve the token first (retrying through a refresh when needed);
      // anonymous-eligible callers simply proceed without one.
      const accessToken = !localHistory && cloudSignedIn
        ? await resolveAuthAccessTokenWithRetry({ getAccessToken }).catch(() => "")
        : "";
      const data = await getLeaderboard({
        accessToken,
        baseUrl: leaderboardBaseUrl,
        userId: localHistory ? null : cloudUser?.id || null,
        period,
        limit: pageSize,
        offset: listOffset,
      });
      if (!active) return;
      publishLeaderboardPreloadState(data, {
        activeContextKey: leaderboardPreloadContextKey,
        contextKey: leaderboardPreloadContextKey,
        source: listReloadToken > 0 ? "manual-refresh" : "page-load",
      });
      setListState({
        loading: false,
        error: null,
        data,
        contextKey: leaderboardPreloadContextKey,
      });
    })().catch((err) => {
      if (!active) return;
      // Signed-out on a private instance: 401/403 means "log in to see the
      // board", so hand the page a prompt state instead of an error string.
      const signedOut = !cloudSignedIn && isLeaderboardAuthError(err);
      // While the session is still restoring, a 401 is not yet a verdict: the
      // board flashes "登录后即可上榜" right after launch (the first fetch races
      // the token refresh) and then flips to the real list once it lands. Keep
      // the skeleton instead; this effect re-runs when auth settles.
      if (signedOut && authLoading) return;
      const error = signedOut ? null : normalizeLeaderboardError(err);
      setListState((prev) => {
        if (prev.contextKey === leaderboardPreloadContextKey) {
          return { ...prev, loading: false, error, authRequired: signedOut };
        }
        return { loading: false, error, authRequired: signedOut, data: null, contextKey: leaderboardPreloadContextKey };
      });
    });
    return () => {
      active = false;
    };
  }, [
    leaderboardBaseUrl,
    leaderboardAccessMode,
    cloudUser?.id,
    leaderboardPreloadContextKey,
    listOffset,
    listReloadToken,
    localHistory,
    mockEnabled,
    period,
    pageSize,
  ]);

  const renderCachedState = useMemo(() => {
    if (listState.contextKey === leaderboardPreloadContextKey) return null;
    return readLeaderboardPreloadState(leaderboardPreloadContextKey);
  }, [leaderboardPreloadContextKey, listState.contextKey]);
  const currentListState = useMemo(() => {
    if (listState.contextKey === leaderboardPreloadContextKey) return listState;
    if (renderCachedState) {
      return {
        loading: false,
        error: null,
        data: renderCachedState.data,
        contextKey: leaderboardPreloadContextKey,
      };
    }
    return {
      loading: Boolean(leaderboardBaseUrl || mockEnabled || localHistory)
        && (localHistory || leaderboardAccessMode !== "unavailable"),
      error: null,
      data: null,
      contextKey: leaderboardPreloadContextKey,
    };
  }, [
    leaderboardAccessMode,
    leaderboardBaseUrl,
    leaderboardPreloadContextKey,
    listState,
    localHistory,
    mockEnabled,
    renderCachedState,
  ]);
  const listData = currentListState.data;

  const totalPages = listData?.total_pages ?? null;
  const totalEntries = listData?.total_entries ?? 0;
  const uniqueUserCount = listData?.unique_user_count ?? totalEntries;
  const activeDeviceCount = listData?.active_device_count ?? null;
  const currentPage = listData?.page ?? listPage;
  const pageItems = useMemo(() => {
    return buildPageItems(currentPage, totalPages);
  }, [currentPage, totalPages]);

  const from = listData?.from || null;
  const to = listData?.to || null;
  const generatedAt = listData?.generated_at || null;
  const generatedAtTime = formatLeaderboardUpdatedAt(generatedAt);
  const generatedStale = listData?.generated_at_is_stale === true
    || (generatedAt ? Date.now() - Date.parse(generatedAt) > 24 * 60 * 60 * 1000 : false);

  const communityStats = useCommunityStats({ enabled: !localHistory });
  const me = listData?.me || null;
  const meLabel = copy("leaderboard.me_label");
  const anonLabel = copy("leaderboard.anon_label");
  const getEntryIdentity = useCallback((entry) => {
    const isMe = Boolean(entry?.is_me);
    const rawName = normalizeName(entry?.display_name);
    const entryName = isAnonymousName(rawName) ? anonLabel : rawName;
    // Per-device rows arrive as "Account · Device". The account-level name
    // below is right for the single account row, but applying it here made
    // every device row of one account read identically.
    // Prefer the structured device id: relying on the " · " separator made a
    // device row silently turn into an account row whenever the name was
    // normalized/anonymous. Empty device_id (anonymous rows) stays account-level.
    const hasDeviceId = typeof entry?.device_id === "string" && entry.device_id.trim().length > 0;
    const isDeviceRow = entry?.is_device === true || (hasDeviceId && rawName.includes(" · "));
    if (!isMe) {
      return { name: entryName, avatarUrl: entry?.avatar_url, isMe: false, badgeLabel: null };
    }
    if (isDeviceRow) {
      const deviceAvatar = (localProfile?.avatarDataUrl && localProfile.avatarDataUrl.trim())
        || pickAvatarUrl(cloudUser)
        || entry?.avatar_url;
      return { name: entryName, avatarUrl: deviceAvatar, isMe: true, badgeLabel: null };
    }
    const customName = (localProfile?.displayName && localProfile.displayName.trim())
      || cloudDisplayName
      || pickAvatarName(cloudUser)
      || null;
    const name = customName || entryName || meLabel;
    const avatarUrl = (localProfile?.avatarDataUrl && localProfile.avatarDataUrl.trim())
      || pickAvatarUrl(cloudUser)
      || entry?.avatar_url;
    const badgeLabel = customName ? meLabel : null;
    return { name, avatarUrl, isMe: true, badgeLabel };
  }, [localProfile, cloudDisplayName, cloudUser, meLabel, anonLabel]);
  const weekLabel = copy("leaderboard.period.week");
  const monthLabel = copy("leaderboard.period.month");
  const totalLabel = copy("leaderboard.period.total");
  const periodLabel = period === "month" ? monthLabel : period === "total" ? totalLabel : weekLabel;

  const displayEntries = useMemo(() => {
    const rows = Array.isArray(listData?.entries) ? listData.entries : [];
    return prependMeRowToPage({ entries: rows, me, meLabel });
  }, [listData?.entries, me, meLabel]);

  // Badges are earned by the ACCOUNT, so an account split into several device
  // rows would otherwise repeat the identical badge strip on every one of
  // them. Show each account's badges once, on its highest-ranked row.
  const badgeOwnerIndex = useMemo(() => {
    const firstIndex = new Map();
    displayEntries.forEach(function (item, index) {
      const id = typeof item?.user_id === "string" ? item.user_id : null;
      if (id && !firstIndex.has(id)) firstIndex.set(id, index);
    });
    return firstIndex;
  }, [displayEntries]);

  // 展开状态按 user_id 记（一个账号一行，设备挂在它下面）；换周期/翻页保留，
  // 用户自己收起。
  const [expandedAccounts, setExpandedAccounts] = useState(() => new Set());
  const toggleAccountDevices = useCallback((userId) => {
    if (!userId) return;
    setExpandedAccounts((prev) => {
      const next = new Set(prev);
      if (next.has(userId)) next.delete(userId);
      else next.add(userId);
      return next;
    });
  }, []);

  const myPage = useMemo(
    () => pageContainingRank(me?.rank, pageSize),
    [me?.rank, pageSize],
  );
  const onMyPage = myPage != null && myPage === currentPage;
  const handleJumpToMe = useCallback(() => {
    if (myPage != null) setListPage(myPage);
  }, [myPage]);

  const handleEnableSync = async () => {
    setSyncing(true);
    try {
      setCloudSyncEnabled(true);
      setCloudSyncOn(true);
      await runCloudUsageSyncNow(() => resolveAuthAccessTokenWithRetry(effectiveAuthToken));
    } catch (e) {
      console.warn("[tokentracker] sync:", e);
    } finally {
      setSyncing(false);
    }
  };

  const { canPrev, canNext } = getPaginationFlags({ page: currentPage, totalPages });

  useEffect(() => {
    if (!currentListState.loading || (Array.isArray(displayEntries) && displayEntries.length !== 0)) {
      setSlowList(false);
      return undefined;
    }
    const timer = setTimeout(() => setSlowList(true), 6000);
    return () => clearTimeout(timer);
  }, [currentListState.loading, displayEntries, listReloadToken, period, currentPage]);

  const hasEntries = Array.isArray(displayEntries) && displayEntries.length !== 0;
  let listBody = null;
  if (currentListState.loading && !hasEntries && slowList) {
    // A pending request must explain itself instead of shimmering forever.
    listBody = (
      <div className="px-6 py-12 text-center" data-testid="leaderboard-stalled">
        <p className="text-sm font-medium text-oai-gray-700 dark:text-oai-gray-200">
          {copy("leaderboard.stalled.title")}
        </p>
        <p className="mx-auto mt-2 max-w-md text-sm text-oai-gray-500 dark:text-oai-gray-400">
          {copy("leaderboard.stalled.body")}
        </p>
        <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
          <button
            onClick={() => setListReloadToken((value) => value + 1)}
            disabled={syncing}
            className="px-3 py-1.5 text-sm font-medium text-oai-gray-600 dark:text-oai-gray-300 border border-oai-gray-300 dark:border-oai-gray-700 rounded-md hover:text-oai-black dark:hover:text-white hover:border-oai-gray-400 dark:hover:border-oai-gray-600 transition-colors disabled:opacity-50"
          >
            {copy("leaderboard.stalled.retry")}
          </button>
          {!cloudSyncOn && (
            <button
              onClick={handleEnableSync}
              disabled={syncing}
              className="px-3 py-1.5 text-sm font-medium text-oai-gray-600 dark:text-oai-gray-300 border border-oai-gray-300 dark:border-oai-gray-700 rounded-md hover:text-oai-black dark:hover:text-white hover:border-oai-gray-400 dark:hover:border-oai-gray-600 transition-colors disabled:opacity-50"
            >
              {syncing ? copy("leaderboard.sync_button.busy") : copy("leaderboard.sync_button.idle")}
            </button>
          )}
        </div>
      </div>
    );
  } else if (currentListState.loading && !hasEntries) {
    listBody = <LeaderboardSkeleton rows={pageSize} />;
  } else if (currentListState.authRequired && !hasEntries) {
    listBody = (
      <div className="px-6 py-12 text-center">
        <p className="text-sm text-oai-gray-500 dark:text-oai-gray-400">{copy("leaderboard.signin_prompt")}</p>
        <button
          onClick={openLoginModal}
          className="mt-3 px-3 py-1.5 text-sm font-medium text-oai-gray-600 dark:text-oai-gray-300 border border-oai-gray-300 dark:border-oai-gray-700 rounded-md hover:text-oai-black dark:hover:text-white hover:border-oai-gray-400 dark:hover:border-oai-gray-600 transition-colors"
        >
          {copy("leaderboard.signin_button")}
        </button>
      </div>
    );
  } else if (currentListState.error && !hasEntries) {
    listBody = (
      <div className="px-6 py-12 text-center">
        <p className="text-sm text-red-500 dark:text-red-400">{currentListState.error}</p>
      </div>
    );
  } else if (hasEntries) {
    listBody = (
      <DndContext
        sensors={sensors}
        collisionDetection={closestCenter}
        modifiers={[restrictToHorizontalAxis]}
        onDragEnd={handleDragEnd}
      >
      <LeaderboardTableScroll>
        <table className="min-w-full w-full text-left text-sm sm:min-w-max">
          <thead className="border-b border-oai-gray-200 dark:border-oai-gray-800">
            <tr>
              <th className={cn(LB_STICKY_TH_RANK, "text-[11px] font-semibold uppercase tracking-wider text-oai-gray-400 dark:text-oai-gray-500")}>
                {copy("leaderboard.column.rank")}
              </th>
              <th className={cn(LB_STICKY_TH_USER, "text-[11px] font-semibold uppercase tracking-wider text-oai-gray-400 dark:text-oai-gray-500")}>
                {copy("leaderboard.column.user")}
              </th>
              <th className="px-3 sm:px-4 py-4 text-[11px] font-semibold uppercase tracking-wider text-oai-gray-400 dark:text-oai-gray-500 whitespace-nowrap text-right align-middle">
                {copy("leaderboard.column.total")}
              </th>
              <th className="hidden sm:table-cell px-3 sm:px-4 py-4 text-[11px] font-semibold uppercase tracking-wider text-oai-gray-400 dark:text-oai-gray-500 whitespace-nowrap text-right align-middle" title={copy("leaderboard.column.est_cost_tooltip")}>
                {copy("leaderboard.column.est_cost")}
              </th>
              <SortableContext items={columnOrder} strategy={horizontalListSortingStrategy}>
                {orderedColumns.map((col) => (
                  <SortableColumnHeader
                    key={col.key}
                    id={col.key}
                    thClassName="hidden sm:table-cell px-3 sm:px-4 py-4 text-[11px] font-semibold uppercase tracking-wider text-oai-gray-400 dark:text-oai-gray-500 whitespace-nowrap align-middle"
                  >
                    <LeaderboardProviderColumnHeader iconSrc={col.icon} label={copy(col.copyKey)} />
                  </SortableColumnHeader>
                ))}
              </SortableContext>
            </tr>
          </thead>
          <tbody className="divide-y divide-oai-gray-100 dark:divide-oai-gray-800/50">
            {displayEntries.map((entry, entryIdx) => {
              if (entry?.is_ellipsis) {
                const colSpan = 4 + orderedColumns.length;
                return (
                  <tr key={`ellipsis-${entryIdx}`} aria-hidden="true">
                    <td
                      colSpan={colSpan}
                      className="px-4 py-2 text-center text-oai-gray-400 dark:text-oai-gray-600 bg-white dark:bg-oai-gray-950 select-none tracking-[0.4em] text-xs"
                    >
                      ···
                    </td>
                  </tr>
                );
              }
              const isMe = Boolean(entry?.is_me);
              const profileUserId = typeof entry?.user_id === "string" ? entry.user_id : null;
              const identity = getEntryIdentity(entry);
              const name = identity.name;
              const avatarUrl = identity.avatarUrl;
              const badgeLabel = identity.badgeLabel;
              const rowClickable = Boolean(profileUserId);
              const showRowBadges = !entry?.user_id || badgeOwnerIndex.get(entry.user_id) === entryIdx;
              const entryDeviceId = typeof entry?.device_id === "string" ? entry.device_id : null;
              const handleRowOpen = rowClickable
                ? () => openProfileModal(profileUserId, entryDeviceId)
                : undefined;
              const handleRowKey = rowClickable
                ? (e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      openProfileModal(profileUserId, entryDeviceId);
                    }
                  }
                : undefined;
              const rowInteractiveProps = rowClickable
                ? {
                    role: "button",
                    tabIndex: 0,
                    onClick: handleRowOpen,
                    onKeyDown: handleRowKey,
                    "aria-label": copy("leaderboard.profile_modal.row_aria", { name }),
                  }
                : {};
              const deviceRows = Array.isArray(entry?.devices) ? entry.devices : [];
              const hasDeviceRows = deviceRows.length !== 0;
              const devicesExpanded = Boolean(entry?.user_id) && expandedAccounts.has(entry.user_id);
              const deviceCount = typeof entry?.device_count === "number" ? entry.device_count : deviceRows.length;
              const devicesChevron = hasDeviceRows ? (
                <button
                  type="button"
                  aria-expanded={devicesExpanded}
                  aria-label={copy(devicesExpanded ? "leaderboard.devices_collapse_aria" : "leaderboard.devices_expand_aria", { name })}
                  title={copy("leaderboard.devices_count", { count: deviceCount })}
                  onClick={(event) => {
                    event.stopPropagation();
                    toggleAccountDevices(entry.user_id);
                  }}
                  className="inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium text-oai-gray-400 transition-colors hover:bg-oai-gray-100 hover:text-oai-gray-600 dark:text-oai-gray-500 dark:hover:bg-oai-gray-800/70 dark:hover:text-oai-gray-300 focus:outline-none focus-visible:ring-2 focus-visible:ring-oai-gray-500/60"
                >
                  <span className="tabular-nums">{deviceCount}</span>
                  <svg viewBox="0 0 12 12" aria-hidden="true" className={cn("h-3 w-3 transition-transform duration-200", devicesExpanded && "rotate-180")} fill="none">
                    <path d="M2.5 4.5L6 8l3.5-3.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                </button>
              ) : null;
              const deviceSubRows = devicesExpanded
                ? deviceRows.map((device, deviceIdx) => (
                    <LeaderboardDeviceSubRow
                      key={`device-${entry?.user_id}-${device?.device_id ?? deviceIdx}`}
                      accountEntry={entry}
                      device={device}
                      currency={currency}
                      rate={rate}
                      orderedColumns={orderedColumns}
                      onOpenProfile={openProfileModal}
                    />
                  ))
                : null;

              if (isMe) {
                const isPinned = Boolean(entry?.is_pinned);
                return (
                  <React.Fragment key={`row-${entry?.rank}-${name}${isPinned ? "-pin" : ""}`}>
                  <tr
                    key={`row-${entry?.rank}-${name}${isPinned ? "-pin" : ""}`}
                    {...rowInteractiveProps}
                    className={cn(
                      "bg-oai-gray-50 dark:bg-oai-gray-900 transition-colors",
                      isPinned
                        ? "border-t border-b border-oai-gray-300/40 dark:border-oai-gray-500/20"
                        : "border-y border-oai-gray-300/40 dark:border-oai-gray-500/30",
                      rowClickable && "cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-oai-gray-500/60",
                    )}
                  >
                    <td
                      className={cn(
                        lbStickyTdRank(true),
                        "font-semibold text-oai-gray-700 dark:text-oai-gray-300",
                        isPinned && "before:absolute before:left-0 before:top-[15%] before:h-[70%] before:w-[3px] before:rounded-r before:bg-oai-gray-500 dark:before:bg-oai-gray-400"
                      )}
                    >
                      <RankCell rank={entry?.rank} placeholder={placeholder} />
                    </td>
                    <td className={lbStickyTdUser(true)}>
                      <div className="flex min-w-0 items-center gap-2">
                        <span
                          className={cn(
                            "relative inline-flex shrink-0 rounded-full p-[2px]",
                            entry?.github_url && "gh-avatar-frame",
                          )}
                        >
                          <span
                            className={cn(
                              "inline-flex rounded-full p-px",
                              entry?.github_url && "bg-white dark:bg-oai-gray-950",
                            )}
                          >
                            <LeaderboardAvatar
                              avatarUrl={avatarUrl}
                              displayName={name}
                              seed={leaderboardAvatarSeed(entry, name)}
                            />
                          </span>
                          {entry?.github_url && <GithubLinkWithTooltip githubUrl={entry.github_url} />}
                        </span>
                        <span className="min-w-[4.5rem] truncate font-semibold text-oai-black dark:text-oai-white">{name}</span>
                        {isMe && equippedTitle && (
                          <EquippedTitleBadge title={equippedTitle} size="xs" className="shrink-0" />
                        )}
                        {badgeLabel && (
                          <span className="shrink-0 rounded bg-oai-brand-500/10 px-1.5 py-0.5 text-[10px] font-medium text-oai-brand-600 dark:text-oai-brand-400">
                            {badgeLabel}
                          </span>
                        )}
                        {showRowBadges && (
                          <BadgeMini badges={entry?.badges} className="hidden xl:inline-flex shrink-0" />
                        )}
                        {devicesChevron}
                      </div>
                    </td>
                    <td className="px-3 sm:px-4 py-4 font-medium text-oai-black dark:text-oai-white whitespace-nowrap text-right tabular-nums bg-oai-gray-50 dark:bg-oai-gray-900">
                      <TotalTokens value={entry?.total_tokens} />
                    </td>
                    <td className="hidden sm:table-cell px-3 sm:px-4 py-4 font-medium text-oai-gray-700 dark:text-oai-gray-300 whitespace-nowrap text-right tabular-nums bg-oai-gray-50 dark:bg-oai-gray-900" title={copy("leaderboard.column.est_cost_tooltip")}>
                      {formatCost(entry?.estimated_cost_usd, currency, rate)}
                    </td>
                    <LeaderboardTokenCells entry={entry} isMe orderedColumns={orderedColumns} />
                  </tr>
                  {deviceSubRows}
                  </React.Fragment>
                );
              }

              return (
                <React.Fragment key={`row-${entry?.rank}-${name}`}>
                <tr
                  {...rowInteractiveProps}
                  className={cn(
                    "group transition-colors",
                    rowClickable && "cursor-pointer hover:bg-oai-gray-50 dark:hover:bg-oai-gray-900/60 focus:outline-none focus-visible:ring-2 focus-visible:ring-oai-gray-500/60",
                  )}
                >
                  <td className={cn(lbStickyTdRank(false), "font-medium text-oai-gray-500 dark:text-oai-gray-400")}>
                    <RankCell rank={entry?.rank} placeholder={placeholder} />
                  </td>
                  <td className={lbStickyTdUser(false)}>
                    <div className="flex min-w-0 items-center gap-2">
                      <span
                        className={cn(
                          "relative inline-flex shrink-0 rounded-full p-[2px]",
                          entry?.github_url && "gh-avatar-frame",
                        )}
                      >
                        <span
                          className={cn(
                            "inline-flex rounded-full p-px",
                            entry?.github_url && "bg-white dark:bg-oai-gray-950",
                          )}
                        >
                          <LeaderboardAvatar
                            avatarUrl={entry?.avatar_url}
                            displayName={name}
                            seed={leaderboardAvatarSeed(entry, name)}
                          />
                        </span>
                        {entry?.github_url && <GithubLinkWithTooltip githubUrl={entry.github_url} />}
                      </span>
                      <span className="min-w-[4.5rem] truncate font-medium text-oai-gray-800 dark:text-oai-gray-200">{name}</span>
                      {showRowBadges && (
                        <BadgeMini badges={entry?.badges} className="hidden xl:inline-flex shrink-0" />
                      )}
                      {devicesChevron}
                    </div>
                  </td>
                  <td className="px-3 sm:px-4 py-4 font-semibold text-oai-gray-800 dark:text-oai-gray-200 whitespace-nowrap text-right tabular-nums bg-white dark:bg-oai-gray-950 group-hover:bg-oai-gray-50 dark:group-hover:bg-oai-gray-900/60">
                    <TotalTokens value={entry?.total_tokens} />
                  </td>
                  <td className="hidden sm:table-cell px-3 sm:px-4 py-4 text-oai-gray-500 dark:text-oai-gray-400 whitespace-nowrap text-right tabular-nums bg-white dark:bg-oai-gray-950 group-hover:bg-oai-gray-50 dark:group-hover:bg-oai-gray-900/60" title={copy("leaderboard.column.est_cost_tooltip")}>
                    {formatCost(entry?.estimated_cost_usd, currency, rate)}
                  </td>
                  <LeaderboardTokenCells entry={entry} isMe={false} orderedColumns={orderedColumns} />
                </tr>
                {deviceSubRows}
                </React.Fragment>
              );
            })}
          </tbody>
        </table>
      </LeaderboardTableScroll>
      <div className="flex flex-col py-1.5 sm:hidden">
        {displayEntries.map((entry, entryIdx) => {
          const rawName = normalizeName(entry?.display_name);
          const entryName = isAnonymousName(rawName) ? anonLabel : rawName;
          const identity = getEntryIdentity(entry);
          return (
            <MobileLeaderboardRow
              key={`mobile-${entry?.rank ?? "ellipsis"}-${entryIdx}`}
              entry={entry}
              entryIdx={entryIdx}
              name={identity.name}
              avatarUrl={identity.avatarUrl}
              badgeLabel={identity.badgeLabel}
              meLabel={meLabel}
              currency={currency}
              rate={rate}
              orderedColumns={orderedColumns}
              placeholder={placeholder}
              onOpenProfile={openProfileModal}
              equippedTitle={equippedTitle}
              showBadges={!entry?.user_id || badgeOwnerIndex.get(entry.user_id) === entryIdx}
              devicesExpanded={Boolean(entry?.user_id) && expandedAccounts.has(entry.user_id)}
              onToggleDevices={() => toggleAccountDevices(entry.user_id)}
            />
          );
        })}
      </div>
      </DndContext>
    );
  } else {
    listBody = (
      <div className="px-6 py-12 text-center">
        <p className="text-sm text-oai-gray-500 dark:text-oai-gray-400">{copy("leaderboard.empty")}</p>
      </div>
    );
  }

  let pageButtons = null;
  if (typeof totalPages === "number") {
    pageButtons = pageItems.map((p, idx) => {
      if (p == null) {
        return (
          <span
            key={`ellipsis-${idx}`}
            className="px-2 text-oai-gray-400 dark:text-oai-gray-500"
          >
            {copy("leaderboard.pagination.ellipsis")}
          </span>
        );
      }
      return (
        <button
          key={`page-${p}`}
          className={cn(
            "flex h-8 w-8 items-center justify-center rounded-md text-sm font-medium transition-colors",
            p === currentPage
              ? "bg-oai-gray-200 dark:bg-oai-gray-800 text-oai-black dark:text-white"
              : "text-oai-gray-500 dark:text-oai-gray-400 hover:bg-oai-gray-100 dark:hover:bg-oai-gray-800 hover:text-oai-black dark:hover:text-white"
          )}
          onClick={() => setListPage(p)}
          disabled={currentListState.loading}
        >
          {String(p)}
        </button>
      );
    });
  } else {
    pageButtons = (
      <span className="text-sm text-oai-gray-500 dark:text-oai-gray-400">
        {copy("leaderboard.pagination.page_unknown", { page: String(currentPage) })}
      </span>
    );
  }

  return (
    <div className="flex flex-col flex-1 text-oai-black dark:text-oai-white font-oai antialiased">
      <main className="flex-1 pt-8 sm:pt-10 pb-12 sm:pb-16">
        <div className="mx-auto max-w-6xl px-4 sm:px-6">
          <div className="mb-4 grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-3.5 sm:mb-8 sm:grid-cols-[minmax(0,1fr)_auto] sm:gap-4">
            <h1 className="col-start-1 row-start-1 min-w-0 whitespace-nowrap text-3xl font-semibold tracking-tight text-oai-black dark:text-white sm:col-span-2 sm:row-start-1 sm:text-4xl">
              {copy(localHistory ? "leaderboard.title.local" : "leaderboard.title")}
            </h1>
            <p className="col-span-2 row-start-2 block text-sm text-oai-gray-500 dark:text-oai-gray-400 sm:row-start-2 sm:text-base">
              {period === "total"
                ? copy("leaderboard.range.total")
                : from && to
                  ? copy("leaderboard.range", { period: periodLabel, from, to })
                  : copy("leaderboard.range_loading", { period: periodLabel })}
              {generatedAtTime && (
                <time
                  dateTime={generatedAtTime.dateTime}
                  title={copy("leaderboard.generated_at", { ts: generatedAtTime.exact })}
                  className="ml-2 inline-block border-l border-oai-gray-200 pl-2 text-xs text-oai-gray-500 dark:border-oai-gray-800 dark:text-oai-gray-400"
                >
                  {copy("leaderboard.generated_at", { ts: generatedAtTime.display })}
                </time>
              )}
              {generatedStale ? (
                <span className="ml-2 inline-flex items-center rounded-md bg-amber-500/10 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300">
                  {copy("leaderboard.generated_stale")}
                </span>
              ) : null}
              <span className="mt-1 block text-xs text-oai-gray-400 dark:text-oai-gray-500">
                {copy("leaderboard.counts", {
                  users: String(uniqueUserCount),
                  entries: String(totalEntries),
                  devices: String(activeDeviceCount ?? uniqueUserCount),
                })}
              </span>
              <span className="mt-0.5 block text-[11px] leading-snug text-oai-gray-400 dark:text-oai-gray-500">
                {copy("leaderboard.scope_note")}
              </span>
            </p>
            <div className="col-start-2 row-start-1 inline-flex h-9 shrink-0 items-center rounded-full border border-oai-gray-200 p-1 dark:border-oai-gray-800 sm:col-start-1 sm:row-start-3 sm:justify-self-start">
              {["week", "month", "total"].map((p) => {
                const isActive = period === p;
                return (
                  <button
                    key={p}
                    onClick={() => handlePeriodChange(p)}
                    disabled={currentListState.loading}
                    className={cn(
                      "px-3 sm:px-4 h-7 text-sm font-medium rounded-full flex items-center justify-center transition-colors relative",
                      isActive
                        ? "text-oai-black dark:text-white"
                        : "text-oai-gray-500 dark:text-oai-gray-400 hover:text-oai-gray-800 dark:hover:text-oai-gray-200"
                    )}
                  >
                    <span className="relative z-10">
                      {p === "week" ? weekLabel : p === "month" ? monthLabel : totalLabel}
                    </span>
                    {isActive && (
                      <motion.div
                        layoutId="leaderboard-period-active-bg"
                        className="absolute inset-0 bg-oai-gray-200 dark:bg-oai-gray-800 rounded-full z-0"
                        transition={{ type: "spring", stiffness: 380, damping: 30 }}
                      />
                    )}
                  </button>
                );
              })}
            </div>

            <div className="col-span-2 row-start-2 mb-0 flex w-full min-w-0 items-center justify-between sm:justify-end gap-2.5 sm:col-span-1 sm:col-start-2 sm:row-start-3 sm:mb-0 sm:w-auto sm:shrink-0">
            {!localHistory && (
              <CommunityStatsChip
                communityStats={communityStats}
                onClick={() => setIsStatsModalOpen(true)}
              />
            )}
            <LeaderboardMeChip
              me={me ? { ...me, display_name: getEntryIdentity(me).name, avatar_url: getEntryIdentity(me).avatarUrl } : null}
              totalUsers={uniqueUserCount}
              meLabel={meLabel}
              onOpenProfile={me?.user_id ? () => openProfileModal(me.user_id) : undefined}
              onJumpToMe={handleJumpToMe}
              canJump={myPage != null && !onMyPage && !currentListState.loading}
              className="shrink-0"
            />
            </div>
          </div>

          {!signedIn && !localHistory && (
            <div className="mb-6 flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between text-sm">
              <p className="text-oai-gray-500 dark:text-oai-gray-400">{copy("leaderboard.signin_prompt")}</p>
              <button
                onClick={openLoginModal}
                className="shrink-0 whitespace-nowrap self-start sm:self-auto px-3 py-1.5 text-sm font-medium text-oai-gray-600 dark:text-oai-gray-300 border border-oai-gray-300 dark:border-oai-gray-700 rounded-md hover:text-oai-black dark:hover:text-white hover:border-oai-gray-400 dark:hover:border-oai-gray-600 transition-colors"
              >
                {copy("leaderboard.signin_button")}
              </button>
            </div>
          )}

          {authTokenAllowed && authTokenReady && !cloudSyncOn && !localHistory && (
            <div className="mb-6 flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between text-sm">
              <p className="text-oai-gray-500 dark:text-oai-gray-400">{copy("leaderboard.sync_prompt")}</p>
              <button
                onClick={handleEnableSync}
                disabled={syncing}
                className="shrink-0 whitespace-nowrap self-start sm:self-auto px-3 py-1.5 text-sm font-medium text-oai-gray-600 dark:text-oai-gray-300 border border-oai-gray-300 dark:border-oai-gray-700 rounded-md hover:text-oai-black dark:hover:text-white hover:border-oai-gray-400 dark:hover:border-oai-gray-600 disabled:opacity-50 transition-colors"
              >
                {syncing ? copy("leaderboard.sync_button.busy") : copy("leaderboard.sync_button.idle")}
              </button>
            </div>
          )}

          <div className="sm:rounded-xl sm:border sm:border-oai-gray-200 sm:dark:border-oai-gray-800 sm:overflow-hidden border-none bg-transparent">
            {currentListState.error && hasEntries ? (
              <div className="border-b border-oai-gray-200 dark:border-oai-gray-800 px-6 py-3">
                <p className="text-sm text-red-500 dark:text-red-400">{currentListState.error}</p>
              </div>
            ) : null}
            {listBody}

            <div className="flex flex-col gap-3 sm:border-t border-oai-gray-200 px-4 py-3 sm:flex-row sm:items-center sm:justify-end sm:gap-x-4 sm:px-6 dark:border-oai-gray-800 border-none mt-2.5 sm:mt-0">
              <div className="flex items-center justify-between gap-2 text-sm text-oai-gray-500 dark:text-oai-gray-400 sm:justify-start">
                <label htmlFor="leaderboard-page-size" className="whitespace-nowrap">
                  {copy("leaderboard.pagination.page_size_label")}
                </label>
                <Select
                  id="leaderboard-page-size"
                  value={pageSize}
                  onValueChange={(value) => setPageSize(Number(value))}
                  disabled={currentListState.loading}
                  ariaLabel={copy("leaderboard.pagination.page_size_label")}
                  options={PAGE_SIZE_OPTIONS.map((n) => ({ value: n, label: String(n) }))}
                  align="end"
                  className="px-3 py-1 text-oai-gray-700 dark:text-oai-gray-300"
                />
              </div>
              <div className="hidden h-5 w-px bg-oai-gray-200 dark:bg-oai-gray-800 sm:block" aria-hidden="true" />
              <div className="flex w-full items-center justify-between sm:w-auto sm:justify-end gap-1.5">
                <button
                  className={cn(
                    "whitespace-nowrap rounded-xl border border-oai-gray-100 bg-oai-gray-50/50 px-3.5 py-2 text-xs font-medium text-oai-gray-500 dark:border-oai-gray-800/80 dark:bg-white/[0.01] dark:text-oai-gray-400 transition-all duration-200 active:scale-[0.97] sm:rounded-md sm:border-0 sm:bg-transparent sm:px-3 sm:py-1.5 sm:text-sm sm:font-medium sm:active:scale-100",
                    canPrev && !currentListState.loading
                      ? "hover:bg-oai-gray-100 dark:hover:bg-oai-gray-800 hover:text-oai-black dark:hover:text-white"
                      : "opacity-50 cursor-not-allowed"
                  )}
                  onClick={() => setListPage((p) => Math.max(1, p - 1))}
                  disabled={!canPrev || currentListState.loading}
                >
                  {copy("leaderboard.pagination.prev")}
                </button>
                
                <span className="text-xs font-semibold tabular-nums text-oai-gray-500 dark:text-oai-gray-455 px-2 sm:hidden">
                  {currentPage} / {totalPages || "?"}
                </span>

                <div className="hidden sm:flex items-center gap-1">{pageButtons}</div>
                
                <button
                  className={cn(
                    "whitespace-nowrap rounded-xl border border-oai-gray-100 bg-oai-gray-50/50 px-3.5 py-2 text-xs font-medium text-oai-gray-500 dark:border-oai-gray-800/80 dark:bg-white/[0.01] dark:text-oai-gray-400 transition-all duration-200 active:scale-[0.97] sm:rounded-md sm:border-0 sm:bg-transparent sm:px-3 sm:py-1.5 sm:text-sm sm:font-medium sm:active:scale-100",
                    canNext && !currentListState.loading
                      ? "hover:bg-oai-gray-100 dark:hover:bg-oai-gray-800 hover:text-oai-black dark:hover:text-white"
                      : "opacity-50 cursor-not-allowed"
                  )}
                  onClick={() => setListPage((p) => p + 1)}
                  disabled={!canNext || currentListState.loading}
                >
                  {copy("leaderboard.pagination.next")}
                </button>
              </div>
            </div>
          </div>
        </div>
      </main>

      <footer className="border-t border-oai-gray-200 dark:border-oai-gray-900 py-8 transition-colors duration-200">
        <div className="mx-auto flex max-w-6xl items-center justify-between px-4 sm:px-6 text-sm text-oai-gray-400 dark:text-oai-gray-500">
          <p>{copy(nectarletFooter ? "nectarlet.footer.line" : "landing.v2.footer.line")}</p>
          <a
            href="https://github.com/01UNCLEDOG01/TokenTracker-plus"
            className="text-oai-gray-400 dark:text-oai-gray-500 hover:text-oai-black dark:hover:text-white transition-colors"
            target="_blank"
            rel="noopener noreferrer"
          >
            {copy("landing.v2.nav.github")}
          </a>
        </div>
      </footer>

      <Suspense fallback={null}>
        <LeaderboardProfileModal
          isOpen={Boolean(modalUserId)}
          userId={modalUserId}
          deviceId={modalDeviceId}
          period={period}
          accessToken={effectiveAuthToken}
          onClose={closeProfileModal}
        />
        <CommunityStatsModal
          isOpen={isStatsModalOpen}
          onClose={() => setIsStatsModalOpen(false)}
          communityStats={communityStats}
        />
      </Suspense>
    </div>
  );
}
