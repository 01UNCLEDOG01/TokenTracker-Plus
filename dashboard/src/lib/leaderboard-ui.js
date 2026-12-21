export function clampInt(value, { min, max, fallback }) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  const i = Math.floor(n);
  if (i < min) return min;
  if (i > max) return max;
  return i;
}

export function buildPageItems(page, totalPages) {
  const safeTotal = clampInt(totalPages, { min: 0, max: 1_000_000, fallback: 0 });
  const safePage = clampInt(page, { min: 1, max: Math.max(1, safeTotal || 1), fallback: 1 });
  if (safeTotal <= 1) return [1];

  const candidates = new Set([
    1,
    safeTotal,
    safePage - 2,
    safePage - 1,
    safePage,
    safePage + 1,
    safePage + 2,
  ]);

  const sorted = Array.from(candidates)
    .filter((p) => Number.isInteger(p) && p >= 1 && p <= safeTotal)
    .sort((a, b) => a - b);

  const items = [];
  let prev = null;
  for (const p of sorted) {
    if (prev != null && p - prev > 1) items.push(null);
    items.push(p);
    prev = p;
  }
  return items;
}

export function getPaginationFlags({ page, totalPages }) {
  const totalKnown =
    typeof totalPages === "number" && Number.isFinite(totalPages) && totalPages >= 0;
  const safeTotal = totalKnown
    ? clampInt(totalPages, { min: 0, max: 1_000_000, fallback: 0 })
    : null;
  const safePage = clampInt(page, {
    min: 1,
    max: totalKnown ? Math.max(1, safeTotal || 1) : 1_000_000,
    fallback: 1,
  });

  const canPrev = safePage > 1;
  const canNext = totalKnown ? safePage < safeTotal : true;

  return { canPrev, canNext, safePage, safeTotal };
}

// Kept dependency-free so Node ESM unit tests can import leaderboard-ui.js directly
// without resolving extensionless browser helpers (e.g. ./cn). Parity with
// leaderboard-columns.js is asserted by test/w04b-leaderboard-snapshot-consistency.test.js.
export const LEADERBOARD_TOKEN_COLUMN_KEYS = [
  "gpt_tokens",
  "claude_tokens",
  "gemini_tokens",
  "cursor_tokens",
  "kiro_tokens",
  "copilot_tokens",
  "kimi_tokens",
  "opencode_tokens",
  "openclaw_tokens",
  "hermes_tokens",
  "zcode_tokens",
  "dsh_tokens",
  "trae_cn_tokens",
  "workbuddy_tokens",
  "workbuddy_ai_tokens",
  "antigravity_tokens",
  "qoder_tokens",
  "qoder_cn_tokens",
  "codearts_tokens",
  "agent2api_tokens",
  "other_tokens",
];

export function prependMeRowToPage({ entries, me, meLabel }) {
  const rows = Array.isArray(entries) ? entries : [];
  const meRank = me && typeof me.rank === "number" ? me.rank : null;
  if (!meRank) return rows;
  if (rows.some((e) => Boolean(e?.is_me))) return rows;

  const tokenCols = {};
  for (const key of LEADERBOARD_TOKEN_COLUMN_KEYS) {
    tokenCols[key] = me?.[key] ?? "0";
  }

  const pinnedRow = {
    rank: meRank,
    is_me: true,
    is_pinned: true,
    user_id: me?.user_id ?? null,
    display_name: meLabel,
    avatar_url: me?.avatar_url ?? null,
    github_url: null,
    is_public: false,
    ...tokenCols,
    total_tokens: me?.total_tokens ?? "0",
    estimated_cost_usd: me?.estimated_cost_usd ?? null,
    badges: Array.isArray(me?.badges) ? me.badges : [],
  };

  return [pinnedRow, ...rows];
}

export function pageContainingRank(rank, pageSize) {
  const r = Number(rank);
  const s = Number(pageSize);
  if (!Number.isFinite(r) || r < 1) return null;
  if (!Number.isFinite(s) || s < 1) return null;
  return Math.ceil(r / s);
}
