import { copy } from "../../../lib/copy";

/** Window + optional extra metadata for UsageLimitsPanel (no JSX — keeps hardcode scan clean). */

// Qoder reports an empty 0/0 bucket for a plan-less account or a missing
// add-on pack. The row carries no quota to read and would render as a full
// bar in remaining mode, so it is dropped like a missing window (the panel
// already shows its no-data state when every row drops out).
function dropEmptyQoderWindow(window) {
  if (!window) return null;
  return Number(window.limit_credits) === 0 ? null : window;
}

// upstream PR 976: the reward pool has no shared cycle — surface the earliest lapse
// ("by <day>, <credits> expire") in the pool's existing hover detail.
function workbuddyRewardNote(window) {
  const credits = Number(window?.expiring_credits);
  if (!Number.isFinite(credits) || credits <= 0 || typeof window.expiring_at !== "string") return null;
  const expires = Date.parse(window.expiring_at);
  if (!Number.isFinite(expires)) return null;
  return copy("limits.workbuddy.expiring_note", {
    credits: credits.toLocaleString("en-US", { maximumFractionDigits: 2 }),
    date: window.expiring_day || new Date(expires + 8 * 3600 * 1000).toISOString().slice(0, 10),
  });
}

// Qoder's three credit pools, named the way the official usage panel names them.
const QODER_POOL_LABEL_KEYS = {
  plan: "limits.label.qoder_pool_plan",
  resourcePackage: "limits.label.qoder_pool_resource",
  dedicated: "limits.label.qoder_pool_dedicated",
};

export const PROVIDER_LIMIT_SPECS = {
  claude: {
    windows(data) {
      // Model-scoped weekly windows (e.g. Fable) are dynamic: the label comes from
      // the API's `scope.model.display_name`, so `label` is set instead of `labelKey`.
      const scoped = Array.isArray(data.weekly_scoped)
        ? data.weekly_scoped.map((w) => ({
            key: `scoped-${w.label}`,
            label: w.label,
            window: w,
            pctField: "utilization",
            resetField: "resets_at",
            windowSeconds: 7 * 86400,
          }))
        : [];
      return [
        { key: "5h", labelKey: "limits.label.claude_5h", window: data.five_hour, pctField: "utilization", resetField: "resets_at", windowSeconds: 5 * 3600 },
        { key: "7d", labelKey: "limits.label.claude_7d", window: data.seven_day, pctField: "utilization", resetField: "resets_at", windowSeconds: 7 * 86400 },
        { key: "opus", labelKey: "limits.label.claude_opus", window: data.seven_day_opus, pctField: "utilization", resetField: "resets_at", windowSeconds: 7 * 86400 },
        ...scoped,
      ];
    },
  },
  codex: {
    extra: "codex_meta",
    windows(data) {
      return [
        { key: "5h", labelKey: "limits.label.codex_5h", window: data.primary_window, windowSecondsField: "limit_window_seconds" },
        { key: "7d", labelKey: "limits.label.codex_7d", window: data.secondary_window, windowSecondsField: "limit_window_seconds" },
        { key: "credits", labelKey: "limits.label.codex_credits", window: data.credit_window },
        { key: "spark-5h", labelKey: "limits.label.codex_spark_5h", window: data.spark_primary_window, windowSecondsField: "limit_window_seconds" },
        { key: "spark-7d", labelKey: "limits.label.codex_spark_7d", window: data.spark_secondary_window, windowSecondsField: "limit_window_seconds" },
      ];
    },
  },
  cursor: {
    windows(data) {
      return [
        {
          key: "plan",
          labelKey: "limits.label.cursor_plan",
          window: data.primary_window,
          windowSecondsField: "limit_window_seconds",
        },
        {
          key: "auto",
          labelKey: "limits.label.cursor_auto",
          window: data.secondary_window,
          windowSecondsField: "limit_window_seconds",
        },
        {
          key: "api",
          labelKey: "limits.label.cursor_api",
          window: data.tertiary_window,
          windowSecondsField: "limit_window_seconds",
        },
        {
          key: "grok-bot",
          labelKey: "limits.label.cursor_grok_bot",
          window: data.quaternary_window,
          windowSecondsField: "limit_window_seconds",
        },
      ];
    },
  },
  gemini: {
    windows(data) {
      if (/^gemini-(desktop|web)/.test(String(data.source || ""))) {
        return [
          { key: "pro", labelKey: "limits.label.gemini_5h", window: data.primary_window, windowSeconds: 5 * 3600 },
          { key: "flash", labelKey: "limits.label.gemini_7d", window: data.secondary_window, windowSeconds: 7 * 86400 },
        ];
      }
      return [
        { key: "pro", labelKey: "limits.label.gemini_pro", window: data.primary_window },
        { key: "flash", labelKey: "limits.label.gemini_flash", window: data.secondary_window },
        { key: "lite", labelKey: "limits.label.gemini_lite", window: data.tertiary_window },
      ];
    },
  },
  kimi: {
    extra: "kimi_parallel",
    windows(data) {
      return [
        { key: "weekly", labelKey: "limits.label.kimi_weekly", window: data.primary_window, windowSeconds: 7 * 86400 },
        { key: "5h", labelKey: "limits.label.kimi_5h", window: data.secondary_window, windowSeconds: 5 * 3600 },
        { key: "total", labelKey: "limits.label.kimi_total", window: data.tertiary_window },
      ];
    },
  },
  kiro: {
    extra: "kiro_credits",
    windows(data) {
      return [
        { key: "month", labelKey: "limits.label.kiro_month", window: data.primary_window },
        { key: "bonus", labelKey: "limits.label.kiro_bonus", window: data.secondary_window },
      ];
    },
  },
  grok: {
    // Grok unified billing is weekly for SuperGrok / free-tier accounts and
    // monthly for legacy credit counters. period_type comes from the billing
    // API (USAGE_PERIOD_TYPE_WEEKLY / MONTHLY) via grok-limits.js.
    // Products are shares of that same pool, not separate quotas, so they ride
    // on the pool row as `segments` (one stacked bar, like grok.com) instead
    // of rows of their own that read as independent 100% quotas.
    windows(data) {
      const period = typeof data.period_type === "string" ? data.period_type : null;
      const primaryLabelKey =
        period === "weekly"
          ? "limits.label.grok_week"
          : period === "daily"
            ? "limits.label.grok_day"
            : "limits.label.grok_month";
      const windowSeconds =
        period === "weekly" ? 7 * 86400 : period === "daily" ? 86400 : undefined;
      return [
        {
          key: period === "weekly" ? "week" : period === "daily" ? "day" : "month",
          labelKey: primaryLabelKey,
          window: data.primary_window,
          windowSeconds,
          productPool: true,
          segments: grokProductSegments(data),
        },
        { key: "ondemand", labelKey: "limits.label.grok_ondemand", window: data.secondary_window },
      ];
    },
  },
  antigravity: {
    windows(data) {
      // The owner watches the Gemini windows first, then the Claude channel,
      // and within each channel the shorter 5h window sits above the weekly
      // one because it drains sooner and needs watching (upstream TT #1162).
      // Order here drives the Limits page and the desktop surfaces, top to
      // bottom.
      return [
        { key: "gemini-5h", labelKey: "limits.label.antigravity_gemini_5h", window: data.quaternary_window },
        { key: "gemini-weekly", labelKey: "limits.label.antigravity_gemini_weekly", window: data.tertiary_window },
        { key: "claude-5h", labelKey: "limits.label.antigravity_claude_5h", window: data.secondary_window },
        { key: "claude-weekly", labelKey: "limits.label.antigravity_claude_weekly", window: data.primary_window },
      ];
    },
  },
  apigoto: {
    // APIGOTO (apigoto.com): one weekly TCredits window served by
    // /api/v1/user/user/subscription/policy-limit, plus the subscription's own
    // lifetime (RouterCode PLUS) as an expiry row paced by elapsed period.
    // Literal label — the panel brands it itself and no locale key exists.
    windows(data) {
      return [
        { key: "weekly", label: "APIGOTO weekly", window: data.primary_window },
        { key: "subscription", labelKey: "limits.label.apigoto_subscription", window: data.secondary_window, timeKind: "expiry" },
      ];
    },
  },
  sensenova: {
    // SenseNova (商汤日日新): two credit pools, each with a 5h window and a
    // 7-day window, served by /lite/console/v1/tokenplan/pool-usage. The owner
    // asked for all four rows plus the granted-credit balance on this page.
    extra: "sensenova_grant",
    windows(data) {
      return [
        { key: "general-5h", labelKey: "limits.label.sensenova_general_5h", window: data.primary_window, windowSeconds: 5 * 3600 },
        { key: "general-7d", labelKey: "limits.label.sensenova_general_weekly", window: data.secondary_window, windowSeconds: 7 * 86400 },
        { key: "flash-lite-5h", labelKey: "limits.label.sensenova_flash_lite_5h", window: data.tertiary_window, windowSeconds: 5 * 3600 },
        { key: "flash-lite-7d", labelKey: "limits.label.sensenova_flash_lite_weekly", window: data.quaternary_window, windowSeconds: 7 * 86400 },
      ];
    },
  },
  copilot: {
    extra: "copilot_otel",
    windows(data) {
      return [
        { key: "premium", labelKey: "limits.label.copilot_premium", window: data.primary_window },
        { key: "chat", labelKey: "limits.label.copilot_chat", window: data.secondary_window },
      ];
    },
  },
  zcode: {
    extra: "zcode_reset_bank",
    /** Limit rows for ZCode: fixed coding-plan windows, or one row per labelled start-plan bucket. */
    windows(data) {
      // Coding plans expose 5h / weekly / tools windows (ZCode 3.3.x).
      // Start plans list one row per balance bucket; the label comes from the API
      // (model name, plus the promotion name for one-time grants), so `label` is set.
      if (data.plan_kind === "coding-plan") {
        return [
          { key: "5h", labelKey: "limits.label.zcode_5h", window: data.primary_window },
          { key: "weekly", labelKey: "limits.label.zcode_weekly", window: data.secondary_window },
          { key: "tools", labelKey: "limits.label.zcode_tools", window: data.tertiary_window },
        ];
      }
      const labeled = Array.isArray(data.buckets) ? data.buckets.filter((b) => b?.label && b.window) : [];
      if (labeled.length) {
        return labeled.map((b, i) => ({
          key: `bucket-${b.entitlement_id || i}`,
          label: b.label,
          window: b.window,
          ...(b.period === "one_time" ? { timeKind: "expiry" } : {}),
        }));
      }
      // Payloads from older servers carry no bucket labels.
      return [
        { key: "glm52", labelKey: "limits.label.zcode_glm52", window: data.primary_window },
        { key: "glm5t", labelKey: "limits.label.zcode_glm5t", window: data.secondary_window },
      ];
    },
  },
  opencodeGo: {
    // OpenCode Go: $20/5h + $50/week + $100/month rolling windows (DeepSeek
    // V4.1 Flash row — official caps are per model, see opencode-go-limits.js).
    // Window
    // lengths are server-defined (no client-trusted window length to pace
    // against), so we leave `windowSeconds` unset — paceForSpec reads
    // `expectedPercent` and skips the projection copy.
    windows(data) {
      return [
        { key: "5h", labelKey: "limits.label.opencode_go_5h", window: data.primary_window },
        { key: "weekly", labelKey: "limits.label.opencode_go_weekly", window: data.secondary_window },
        { key: "monthly", labelKey: "limits.label.opencode_go_monthly", window: data.tertiary_window },
      ];
    },
  },
  qoder: {
    windows(data) {
      // The provider reports 套餐内 / 资源包 / SOTA 三池；`total_quota` is their
      // sum. Rendering the pools separately is what makes "资源包 already at
      // 100% while SOTA still holds 1,940" legible; the summed bar hides it.
      const pools = Array.isArray(data.pools) ? data.pools : [];
      const usable = pools.filter((pool) => Number(pool.limit) > 0);
      if (usable.length) {
        return usable.map((pool) => ({
          key: pool.key,
          labelKey: QODER_POOL_LABEL_KEYS[pool.key] || "limits.label.qoder_credits",
          window: {
            used_percent: pool.percent,
            used_credits: pool.used,
            limit_credits: pool.limit,
            remaining_credits: pool.remaining,
            unit: pool.unit,
            ...(pool.expires_at ? { expires_at: pool.expires_at } : {}),
          },
          resetField: pool.expires_at ? "expires_at" : undefined,
          timeKind: pool.expires_at ? "expiry" : undefined,
          showCreditDetail: true,
        }));
      }
      return [
        { key: "credits", labelKey: "limits.label.qoder_credits", window: dropEmptyQoderWindow(data.primary_window) },
        { key: "team", labelKey: "limits.label.qoder_team_credits", window: dropEmptyQoderWindow(data.quaternary_window) },
        { key: "addon", labelKey: "limits.label.qoder_addon_credits", window: dropEmptyQoderWindow(data.tertiary_window) },
        {
          key: "ultimate",
          labelKey: "limits.label.qoder_ultimate",
          window: data.secondary_window,
          timeKind: "expiry",
        },
      ];
    },
  },
  qoderCn: {
    windows(data) {
      const rows = [
        { key: "credits", labelKey: "limits.label.qoder_cn_credits", window: data.primary_window },
        { key: "team", labelKey: "limits.label.qoder_team_credits", window: data.quaternary_window },
        { key: "addon", labelKey: "limits.label.qoder_cn_addon_credits", window: data.tertiary_window },
        {
          key: "ultimate",
          labelKey: "limits.label.qoder_cn_ultimate",
          window: data.secondary_window,
          timeKind: "expiry",
        },
      ];
      // 0/0 的池（套餐内没配额度）画出来就是一条空条 + 0%，干脆不占行。
      return rows.filter((row) => Number(row.window?.limit_credits) > 0);
    },
  },
  codingPlan: {
    // Volcano Ark Coding Plan quota refreshes on three windows: a rolling
    // 5-hour (session), a weekly, and a monthly one. Percentages come straight
    // from arkcli's usage plan payload; no client-side pacing data.
    windows(data) {
      return [
        { key: "5h", labelKey: "limits.label.ark_coding_plan_5h", window: data.primary_window },
        { key: "weekly", labelKey: "limits.label.ark_coding_plan_weekly", window: data.secondary_window },
        { key: "monthly", labelKey: "limits.label.ark_coding_plan_monthly", window: data.tertiary_window },
      ];
    },
  },
  commandCode: {
    // CommandCode subscription: 5h + weekly rolling windows over included
    // monthly credits. Server-defined caps (client-trusted used% only), so no
    // windowSeconds-based pacing projection — mirrors opencodeGo.
    // The monthly row is derived client-side from the plan allowance + remaining
    // credits (the billing API has no monthly windowLimits); reset comes from
    // the subscription period end.
    windows(data) {
      return [
        { key: "5h", labelKey: "limits.label.command_code_5h", window: data.primary_window },
        { key: "weekly", labelKey: "limits.label.command_code_weekly", window: data.secondary_window },
        { key: "monthly", labelKey: "limits.label.command_code_monthly", window: data.tertiary_window, showCreditDetail: true, creditPrecision: 2 },
      ];
    },
  },
  agentPlan: {
    // Volcano Ark Agent Plan quota refreshes on three windows: a rolling
    // 5-hour (5h), a weekly, and a monthly one. Percentages come straight
    // from arkcli's usage plan payload; no client-side pacing data.
    windows(data) {
      return [
        { key: "5h", labelKey: "limits.label.ark_agent_plan_5h", window: data.primary_window },
        { key: "weekly", labelKey: "limits.label.ark_agent_plan_weekly", window: data.secondary_window },
        { key: "monthly", labelKey: "limits.label.ark_agent_plan_monthly", window: data.tertiary_window },
      ];
    },
  },
  devin: {
    // Devin subscription quota: fixed daily + weekly windows straight from the
    // official GetPlanStatus RPC. The server supplies each window's reset time
    // and length (86400/604800), so pacing uses `limit_window_seconds`.
    windows(data) {
      return [
        { key: "daily", labelKey: "limits.label.devin_daily", window: data.primary_window, windowSecondsField: "limit_window_seconds" },
        { key: "weekly", labelKey: "limits.label.devin_weekly", window: data.secondary_window, windowSecondsField: "limit_window_seconds" },
      ];
    },
  },
  workbuddy: {
    // Plan cycle + the daily/free grant pool (reward rows the desktop app
    // shows separately; absent pool simply renders no row).
    windows(data) {
      return [
        { key: "plan", labelKey: "limits.label.workbuddy_plan", window: data.primary_window, creditPrecision: 2, showCreditDetail: true },
        { key: "reward", labelKey: "limits.label.workbuddy_reward", window: data.reward_window, creditPrecision: 2, showCreditDetail: true, note: workbuddyRewardNote(data.reward_window) },
      ];
    },
  },
  workbuddyAi: {
    // International edition: its own plan + reward pool, separate card.
    windows(data) {
      return [
        { key: "plan", labelKey: "limits.label.workbuddy_plan", window: data.primary_window, creditPrecision: 2, showCreditDetail: true },
        { key: "reward", labelKey: "limits.label.workbuddy_reward", window: data.reward_window, creditPrecision: 2, showCreditDetail: true, note: workbuddyRewardNote(data.reward_window) },
      ];
    },
  },
  deepseek: {
    // DeepSeek open-platform balance: a currency amount, not a window —
    // renders as the deepseek_balance status line, no bars.
    extra: "deepseek_balance",
    windows() {
      return [];
    },
  },
  minimax: {
    // MiniMax Coding Plan: 5h + weekly remaining-percent windows. In API
    // billing mode the fetcher returns a balance instead, rendered by the
    // minimax_balance status line.
    extra: "minimax_balance",
    windows(data) {
      return [
        { key: "5h", labelKey: "limits.label.minimax_5h", window: data.primary_window, windowSecondsField: "limit_window_seconds" },
        { key: "weekly", labelKey: "limits.label.minimax_weekly", window: data.secondary_window, windowSecondsField: "limit_window_seconds" },
      ];
    },
  },
  trae: {
    // TRAE SOLO secondary account: rolling check-in grants with individual
    // expiries — balance line plus the soonest expiry, no bars.
    extra: "trae_wallets",
    windows() {
      return [];
    },
  },
  traeMain: {
    // Same shape: the main account is also a balance with rolling expiries.
    extra: "trae_wallets",
    windows() {
      return [];
    },
  },
  codearts: {
    // CodeArts Agent trial credits: one balance line with the reset date.
    extra: "codearts_wallets",
    windows() {
      return [];
    },
  },
  clinePass: {
    // Cline Pass micro-credits; the gateway account sits disabled so the
    // snapshot ages — the shared staleness flag says so.
    extra: "cline_wallets",
    windows() {
      return [];
    },
  },
  agentRouter: {
    // AgentRouter.org prepaid balance: a currency amount read from the New
    // API panel with the user\u0027s access token — status line, no bars.
    extra: "agentrouter_balance",
    windows() {
      return [];
    },
  },
  raccoon: {
    // 小浣熊 (Raccoon) credit wallets are pure balances with refill schedules
    // of their own (the daily wallet accumulates per check-in) — the balances
    // render as the raccoon_wallets status line below the header. The desktop
    // session's bills lane (raccoon_daily_usage_window) adds the one honest
    // percentage on this card: today's grant vs today's consumption, a real
    // window that flows through LimitBar and follows the display mode like
    // every other row.
    extra: "raccoon_wallets",
    windows(data) {
      return data.raccoon_daily_usage_window
        ? [
          {
            key: "daily",
            labelKey: "limits.label.raccoon_daily",
            window: data.raccoon_daily_usage_window,
            windowSecondsField: "limit_window_seconds",
          },
        ]
        : [];
    },
  },
  opendesign: {
    // OpenDesign subscription: 5-hour session + weekly allowance windows,
    // same primary/secondary shape MiniMax/Codex render. Credits are
    // allowance units, not money — plain percent bars, no currency line.
    windows(data) {
      return [
        { key: "5h", labelKey: "limits.label.opendesign_5h", window: data.primary_window, windowSecondsField: "limit_window_seconds" },
        { key: "weekly", labelKey: "limits.label.opendesign_weekly", window: data.secondary_window, windowSecondsField: "limit_window_seconds" },
      ];
    },
  },
  mistral: {
    // Mistral subscription: two monthly allowances read from the subscription
    // page's budget objects (Included API + Included Vibe Code), plus the
    // wallet balance. Reset dates come from Mistral — no fixed monthly
    // duration is assumed, so the windows carry no window seconds and pace
    // purely off their reset timestamps. The vibe fallback is percent-only.
    extra: "mistral_balance",
    windows(data) {
      return [
        { key: "api", labelKey: "limits.label.mistral_api", window: data.primary_window },
        { key: "vibe", labelKey: "limits.label.mistral_vibe", window: data.secondary_window },
      ];
    },
  },
  openaiCredits: {
    // OpenAI Platform API credits: a prepaid wallet balance with the earliest
    // active grant expiry. The meter bar only renders when the grant list
    // reconciled with total_available (the fetcher returns a null window
    // otherwise), so the status line alone never implies a fake limit.
    extra: "openai_credits_balance",
    windows(data) {
      return [
        { key: "credits", labelKey: "limits.label.openai_credits_meter", window: data.primary_window, timeKind: "expiry" },
      ];
    },
  },
  minimaxCode: {
    // MiniMax Code quota lane (OAuth session, zero-config): used-percent plan
    // windows plus a video generation count row and the points balance. The
    // plan can be unlimited (status 3) — the fetcher then returns no meter
    // values and only the points status line renders.
    extra: "minimax_code_points",
    windows(data) {
      return [
        { key: "5h", labelKey: "limits.label.minimax_code_5h", window: data.primary_window, windowSecondsField: "limit_window_seconds" },
        { key: "weekly", labelKey: "limits.label.minimax_code_weekly", window: data.secondary_window, windowSecondsField: "limit_window_seconds" },
        { key: "video", labelKey: "limits.label.minimax_code_video", window: data.minimax_code_video_window, windowSecondsField: "limit_window_seconds" },
      ];
    },
  },
  hark: {
    // Hark account quotas (hark.com billing summary): a daily token ceiling
    // plus the monthly pool, per-feature allowances when the plan publishes
    // them (labels come from the summary, like the Claude scoped windows),
    // and an unmetered top-up spend line. Daily rows pace off the fixed 24h
    // length; monthly rows ride their reset timestamp. An unlimited plan
    // renders no bars — just the plan label.
    extra: "hark_topup",
    windows(data) {
      const rows = [
        { key: "daily", labelKey: "limits.label.hark_daily", window: data.primary_window, windowSeconds: 86400 },
        { key: "monthly", labelKey: "limits.label.hark_monthly", window: data.secondary_window },
      ];
      const features = Array.isArray(data.feature_windows)
        ? data.feature_windows.map((w, i) => ({
          key: `feature-${i}`,
          label: typeof w.label === "string" && w.label ? w.label : `Feature ${i + 1}`,
          window: w,
          ...(w.limit_window_seconds === 86400 ? { windowSeconds: 86400 } : {}),
        }))
        : [];
      return [...rows, ...features].filter((row) => row.window);
    },
  },
  todayCn: {
    // Today (todayai.cn) plan/usage from /v1/pricing/status + /v1/pricing/resets:
    // the API publishes ONLY percent-of-allowance (no absolute token counts
    // anywhere), so every window carries a synthetic limit of 100 and
    // percent_only: true — bars are true percent meters, labels say so. The
    // unused quota-reset credits (invite rewards) render as an unmetered
    // extra line.
    extra: "today_resets",
    windows(data) {
      const rows = [
        { key: "monthly", labelKey: "limits.label.today_monthly", window: data.primary_window },
      ];
      const features = Array.isArray(data.feature_windows)
        ? data.feature_windows.map((w, i) => ({
          key: `feature-${i}`,
          label: typeof w.label === "string" && w.label ? w.label : `Feature ${i + 1}`,
          window: w,
        }))
        : [];
      return [...rows, ...features].filter((row) => row.window);
    },
  },
  teleagent: {
    // TeleAgent (中国电信桌面超级智能体) campaign point pools. Every pool publishes
    // an honest totalQuota/usedQuota/balance plus a validity end, so these are
    // real percent bars in "points" units — never a balance-only line. Pool names
    // come from the portal API, so they ride as `label` (the dynamic-name
    // exception) with a copy-key fallback when the API omits one.
    windows(data) {
      const pools = Array.isArray(data.teleagent_points_windows) ? data.teleagent_points_windows : [];
      return pools
        .filter((w) => w && Number(w.limit_credits) > 0)
        .map((w, i) => ({
          key: `pool-${i}`,
          ...(typeof w.label === "string" && w.label
            ? { label: w.label }
            : { labelKey: "limits.label.teleagent_points" }),
          window: w,
        }));
    },
  },
  astudio: {
    // AStudio (讯飞 astron-studio) points are a cumulative pool. When the
    // online balance read succeeds, totalAmount and totalBalance come from the
    // SAME endpoint, so granted-minus-balance is an honest used share and we
    // draw the bar. When that read fails there is no trusted denominator: show
    // the local consumed count as text instead of a fake 0% bar.
    windows(data) {
      const total = Number(data.astudio_points_total) || 0;
      const balance = Number(data.astudio_points_balance) || 0;
      const consumed = Number(data.astudio_consumed_points) || 0;
      const turns = Number(data.astudio_consumed_turns) || 0;
      const fmt = (n) => Number(n || 0).toLocaleString("en-US", { maximumFractionDigits: 0 });
      const hoverKeys = {
        balance: fmt(balance),
        consumed: fmt(consumed),
        turns,
        sources: (Array.isArray(data.astudio_points_breakdown) ? data.astudio_points_breakdown : [])
        .filter((e) => e && Number(e.balance) !== 0)
        .map((e) => `${e.type || "?"}: ${fmt(Number(e.balance))}`)
        .join(" · "),
      };
      if (total <= 0) {
        if (consumed <= 0 && turns <= 0) return [];
        return [{
          key: "balance",
          label: "AStudio",
          window: { used_percent: null, reset_at: null },
          statusText: copy("limits.label.astudio_hover_consumed", { points: fmt(consumed), turns }),
          hoverKeys,
        }];
      }
      const used = Math.max(0, total - balance);
      const pct = Math.min(100, Math.max(0, (used / total) * 100));
      return [{
        key: "balance",
        label: "AStudio",
        window: { used_percent: pct, reset_at: null },
        hoverKeys,
      }];
    },
  },
};

const GROK_PRODUCT_LABEL_KEYS = {
  GrokBuild: "limits.label.grok_build",
  GrokBot: "limits.label.grok_bot",
  GrokChat: "limits.label.grok_chat",
  GrokImagine: "limits.label.grok_imagine",
  GrokVoice: "limits.label.grok_voice",
  Cursor: "limits.label.grok_cursor",
};

/**
 * Per-product slices of the pool bar, in API order. Known ids use copy keys; a
 * future product uses the server label. Null when there is nothing to split,
 * so the pool falls back to a plain bar.
 */
function grokProductSegments(data) {
  if (!Array.isArray(data?.products)) return null;
  const segments = [];
  for (const entry of data.products) {
    const product = typeof entry?.product === "string" ? entry.product : "";
    const pct = Number(entry?.window?.used_percent);
    if (!product || !(pct > 0)) continue;
    const labelKey = GROK_PRODUCT_LABEL_KEYS[product];
    const label = typeof entry.label === "string" ? entry.label.trim() : "";
    if (!labelKey && !label) continue;
    segments.push({ key: product, ...(labelKey ? { labelKey } : { label }), pct });
  }
  return segments.length > 0 ? segments : null;
}

/** Static copy() anchors for validate:copy — labels resolve at runtime via spec.labelKey. */
export function usageLimitsLabelCopyAnchor() {
  return [
    copy("limits.label.claude_5h"),
    copy("limits.label.claude_7d"),
    copy("limits.label.claude_opus"),
    copy("limits.label.codex_5h"),
    copy("limits.label.codex_7d"),
    copy("limits.label.codex_credits"),
    copy("limits.label.codex_spark_5h"),
    copy("limits.label.codex_spark_7d"),
    copy("limits.codex_credits.detail"),
    copy("limits.codex_reset_bank.count_only"),
    copy("limits.label.cursor_plan"),
    copy("limits.label.cursor_auto"),
    copy("limits.label.cursor_api"),
    copy("limits.label.cursor_grok_bot"),
    copy("limits.label.gemini_5h"),
    copy("limits.label.gemini_7d"),
    copy("limits.label.gemini_pro"),
    copy("limits.label.gemini_flash"),
    copy("limits.label.gemini_lite"),
    copy("limits.label.kimi_weekly"),
    copy("limits.label.kimi_5h"),
    copy("limits.label.kimi_total"),
    copy("limits.label.kiro_month"),
    copy("limits.label.kiro_bonus"),
    copy("limits.label.grok_month"),
    copy("limits.label.grok_week"),
    copy("limits.label.grok_day"),
    copy("limits.label.grok_ondemand"),
    copy("limits.label.grok_build"),
    copy("limits.label.grok_bot"),
    copy("limits.label.grok_chat"),
    copy("limits.label.grok_imagine"),
    copy("limits.label.grok_voice"),
    copy("limits.label.grok_cursor"),
    copy("limits.label.antigravity_claude_weekly"),
    copy("limits.label.antigravity_claude_5h"),
    copy("limits.label.antigravity_gemini_weekly"),
    copy("limits.label.antigravity_gemini_5h"),
    copy("limits.label.sensenova_general_5h"),
    copy("limits.label.sensenova_general_weekly"),
    copy("limits.label.sensenova_flash_lite_5h"),
    copy("limits.label.sensenova_flash_lite_weekly"),
    copy("limits.label.sensenova_grant"),
    copy("limits.label.copilot_premium"),
    copy("limits.label.copilot_chat"),
    copy("limits.label.zcode_glm52"),
    copy("limits.label.zcode_glm5t"),
    copy("limits.label.zcode_5h"),
    copy("limits.label.zcode_weekly"),
    copy("limits.label.zcode_tools"),
    copy("limits.label.opencode_go_5h"),
    copy("limits.label.opencode_go_weekly"),
    copy("limits.label.opencode_go_monthly"),
    copy("limits.label.qoder_credits"),
    copy("limits.label.qoder_ultimate"),
    copy("limits.label.qoder_cn_credits"),
    copy("limits.label.qoder_cn_addon_credits"),
    copy("limits.label.qoder_cn_ultimate"),
    copy("limits.label.command_code_5h"),
    copy("limits.label.command_code_weekly"),
    copy("limits.label.ark_coding_plan_5h"),
    copy("limits.label.ark_coding_plan_weekly"),
    copy("limits.label.ark_coding_plan_monthly"),
    copy("limits.label.ark_agent_plan_5h"),
    copy("limits.label.ark_agent_plan_weekly"),
    copy("limits.label.ark_agent_plan_monthly"),
    copy("limits.label.devin_daily"),
    copy("limits.label.devin_weekly"),
    copy("limits.provider.raccoon"),
    copy("limits.label.raccoon_wallets"),
    copy("limits.label.apigoto_subscription"),
    copy("limits.provider.opendesign"),
    copy("limits.label.opendesign_5h"),
    copy("limits.label.opendesign_weekly"),
    copy("limits.provider.hark"),
    copy("limits.label.hark_daily"),
    copy("limits.label.hark_monthly"),
    copy("limits.label.hark_topup"),
    copy("limits.provider.teleagent"),
    copy("limits.label.teleagent_points"),
    copy("limits.provider.astudio"),
    copy("limits.label.astudio_balance"),
    copy("limits.label.astudio_balance_sources"),
    copy("limits.label.astudio_consumed"),
    copy("limits.label.astudio_session_expired"),
    copy("limits.label.astudio_member"),
    copy("limits.label.astudio_buy"),
    copy("limits.label.astudio_activity"),
    copy("limits.label.astudio_spark"),
  ];
}
