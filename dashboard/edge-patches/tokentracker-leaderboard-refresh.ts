/**
 * InsForge Edge：排行榜快照刷新。
 * 从 tokentracker_hourly 聚合数据，按 period 写入 tokentracker_leaderboard_snapshots。
 * 接受 POST，可选 body: { period: "week"|"month"|"total" }，不传则刷新全部三个。
 */
import { createClient } from "npm:@insforge/sdk";
import { readTraeEvidenceRowsForUsers, reportedCostForRow, type ReportedCostRow } from "./_shared/account-pricing-components.ts";

const SOURCES_WITH_AUTHORITATIVE_COST = new Set(["grok", "cline", "qoder"]);
// TT-OAI-V5 R3 W01-B (P0): OpenAI official-supplement rows carry their settled
// USD under tokentracker_hourly.total_cost_usd. The device path
// (leaderboard_usage_compact_by_device) hands that money to computeRowCost, but
// the account rollup RPCs (leaderboard_usage_grouped /
// leaderboard_usage_grouped_total_shard) never project the column, so the
// compact wire's money slot is null for account rows and the sentinel model
// "OpenAI" (no rate-table entry) billed at $0 — the account row fell
// $16,052.09 short of its own device rows on 2026-12-21. The account path
// therefore reads the same money from leaderboard_reported_cost_components
// (which folds `openai` beside the authoritative sources). Deliberately NOT
// part of SOURCES_WITH_AUTHORITATIVE_COST: the fail-closed coverage gates stay
// on grok/cline/qoder, so a supplement day without price evidence cannot block
// a whole refresh.
const SUPPLEMENT_COST_SOURCES = new Set(["openai"]);

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, apikey",
};

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

function logRefreshEvent(event: Record<string, unknown>) {
  console.log(JSON.stringify({ scope: "leaderboard-refresh", ...event }));
}

const MAX_CONSISTENCY_ATTEMPTS = 3;

type LeaderboardVersionToken = {
  epoch: string;
  read_seq: number;
};

async function readLeaderboardVersionToken(
  client: any,
  includeSeq = false,
): Promise<LeaderboardVersionToken> {
  const { data, error } = await client.database.rpc(
    "leaderboard_read_version_token",
    { p_include_seq: includeSeq },
  );
  if (error) throw new Error(error.message);
  const raw = Array.isArray(data) ? data[0] : data;
  const epoch = raw && typeof raw === "object" ? String((raw as Record<string, unknown>).epoch ?? "") : "";
  const readSeq = raw && typeof raw === "object" ? Number((raw as Record<string, unknown>).read_seq ?? 0) : 0;
  if (!epoch) throw new Error("leaderboard_read_version_token returned empty epoch");
  return {
    epoch,
    read_seq: Number.isFinite(readSeq) ? readSeq : 0,
  };
}

async function discardStagedGeneration(client: any, generationId: string): Promise<void> {
  try {
    await client.database.rpc("leaderboard_discard_staged_generation", {
      p_generation_id: generationId,
    });
  } catch {
    // Best-effort cleanup; aged staging rows are also swept on subsequent publishes.
  }
}

function b64urlToBytes(s: string): Uint8Array<ArrayBuffer> {
  const pad = s.length % 4 === 0 ? "" : "=".repeat(4 - (s.length % 4));
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + pad);
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

// Constant-time compare so a secret/key check can't be probed byte-by-byte via timing.
function timingSafeEqualStr(a: string, b: string): boolean {
  const ea = new TextEncoder().encode(a);
  const eb = new TextEncoder().encode(b);
  if (ea.length !== eb.length) return false;
  let diff = 0;
  for (let i = 0; i < ea.length; i++) diff |= ea[i] ^ eb[i];
  return diff === 0;
}

// Verify legacy HS256 and current RS256 InsForge JWTs; return claims or null.
// NOTE: the PUBLIC anon key is itself a validly-signed JWT (role="anon"), so
// callers must reject role==="anon" to require a real user.
async function verifiedClaimsFromJwt(
  authHeader: string | null,
): Promise<{ sub: string; role: string } | null> {
  if (!authHeader) return null;
  const token = authHeader.replace(/^Bearer\s+/i, "").trim();
  if (!token) return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  try {
    const header = JSON.parse(new TextDecoder().decode(b64urlToBytes(parts[0]))) as Record<string, unknown>;
    const data = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);
    const sig = b64urlToBytes(parts[2]);
    let ok = false;
    if (header.alg === "HS256") {
      const secret = Deno.env.get("JWT_SECRET");
      if (!secret) return null;
      const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
      ok = await crypto.subtle.verify("HMAC", key, sig, data);
    } else if (header.alg === "RS256") {
      const publicKeyPem = Deno.env.get("JWT_PUBLIC_KEY");
      if (!publicKeyPem) return null;
      const publicKeyDer = Uint8Array.from(atob(publicKeyPem.replace(/-----[^-]+-----|\s/g, "")), (char) => char.charCodeAt(0));
      const key = await crypto.subtle.importKey("spki", publicKeyDer, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
      ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, sig, data);
    } else return null;
    if (!ok) return null;
    const payload = JSON.parse(new TextDecoder().decode(b64urlToBytes(parts[1]))) as Record<string, unknown>;
    if (typeof payload.exp === "number" && Date.now() / 1000 > payload.exp) return null;
    const sub = typeof payload.sub === "string" && payload.sub
      ? payload.sub
      : (typeof payload.user_id === "string" ? payload.user_id : "");
    const role = typeof payload.role === "string" ? payload.role : "";
    if (!sub) return null;
    return { sub, role };
  } catch {
    return null;
  }
}

// Refresh is a heavy write path. Until 2026-07-04 it was unauthenticated —
// anyone could POST and trigger a full snapshot rebuild, the lever behind the
// 2026-06-21 meltdown. Accept only: the cron/ops shared secret
// (LEADERBOARD_REFRESH_SECRET, sent by the pg_cron schedule), the service-role
// key (manual ops), or a SIGNED-IN user (the dashboard's per-sync week refresh).
// The public anon key is a validly-signed JWT with role="anon" and must NOT pass.
// "public" covers only the read-only anomaly-queue summary, which exposes
// counts and no identities; it must never reach a code path that writes.
type RefreshAuthorization = "privileged" | "signed-in" | "public";

async function authorizeRefresh(req: Request): Promise<RefreshAuthorization | null> {
  const secret = Deno.env.get("LEADERBOARD_REFRESH_SECRET");
  const provided = req.headers.get("x-refresh-secret");
  if (secret && provided && timingSafeEqualStr(provided, secret)) return "privileged";

  const auth = req.headers.get("Authorization");
  const bearer = auth ? auth.replace(/^Bearer\s+/i, "").trim() : "";
  const serviceKey = Deno.env.get("INSFORGE_SERVICE_ROLE_KEY");
  if (bearer && serviceKey && timingSafeEqualStr(bearer, serviceKey)) return "privileged";

  const claims = await verifiedClaimsFromJwt(auth);
  if (claims && claims.role !== "anon" && claims.sub) return "signed-in";

  return null;
}

type Period = "week" | "month" | "total";
const ALL_PERIODS: Period[] = ["week", "month", "total"];
const TOTAL_USER_SHARDS = [
  { from: "00000000-0000-0000-0000-000000000000", to: "20000000-0000-0000-0000-000000000000" },
  { from: "20000000-0000-0000-0000-000000000000", to: "40000000-0000-0000-0000-000000000000" },
  { from: "40000000-0000-0000-0000-000000000000", to: "60000000-0000-0000-0000-000000000000" },
  { from: "60000000-0000-0000-0000-000000000000", to: "80000000-0000-0000-0000-000000000000" },
  { from: "80000000-0000-0000-0000-000000000000", to: "a0000000-0000-0000-0000-000000000000" },
  { from: "a0000000-0000-0000-0000-000000000000", to: "c0000000-0000-0000-0000-000000000000" },
  { from: "c0000000-0000-0000-0000-000000000000", to: "e0000000-0000-0000-0000-000000000000" },
  { from: "e0000000-0000-0000-0000-000000000000", to: null },
] as const;
const RAW_BLOCKED_LEADERBOARD_USER_IDS = Deno.env.get("LEADERBOARD_BLOCKED_USER_IDS");
/**
 * Whether the block list was configured at all. An unset secret and a
 * deliberately emptied one are the same empty Set here, but they mean opposite
 * things to the quarantine audit: with no list, every quarantined account looks
 * like an orphan and the audit would open a public issue claiming a mass
 * false-ban. Keep the distinction so that failure reports as degraded instead.
 */
const BLOCKLIST_CONFIGURED = typeof RAW_BLOCKED_LEADERBOARD_USER_IDS === "string";
const BLOCKED_LEADERBOARD_USER_IDS = new Set(
  (RAW_BLOCKED_LEADERBOARD_USER_IDS ?? "")
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean),
);

/** Per-model pricing (USD per million tokens), synced from local-api.js */
const MODEL_PRICING: Record<string, { input: number; output: number; cache_read: number; cache_write?: number }> = {
  // ── Anthropic Claude ──
  "claude-fable-5": { input: 10, output: 50, cache_read: 1, cache_write: 12.5 },
  "claude-fable-5-1": { input: 10, output: 50, cache_read: 0.25, cache_write: 12.5 },
  "claude-fable-5.1": { input: 10, output: 50, cache_read: 0.25, cache_write: 12.5 },
  "claude-fable-5-2": { input: 8, output: 40, cache_read: 0.2, cache_write: 10 },
  "claude-fable-5.2": { input: 8, output: 40, cache_read: 0.2, cache_write: 10 },
  "claude-fable-5-2-fast": { input: 16, output: 80, cache_read: 0.4, cache_write: 20 },
  "claude-fable-5.2-fast": { input: 16, output: 80, cache_read: 0.4, cache_write: 20 },
  "claude-mythos-5-2": { input: 8, output: 40, cache_read: 0.2, cache_write: 10 },
  "claude-mythos-5.2": { input: 8, output: 40, cache_read: 0.2, cache_write: 10 },
  "claude-mythos-5-2-fast": { input: 16, output: 80, cache_read: 0.4, cache_write: 20 },
  "claude-mythos-5.2-fast": { input: 16, output: 80, cache_read: 0.4, cache_write: 20 },
  "claude-mythos-5-1": { input: 10, output: 50, cache_read: 0.25, cache_write: 12.5 },
  "claude-mythos-5": { input: 10, output: 50, cache_read: 1, cache_write: 12.5 },
  "claude-opus-5": { input: 5, output: 25, cache_read: 0.5, cache_write: 6.25 },
  "claude-opus-5-fast": { input: 10, output: 50, cache_read: 1, cache_write: 12.5 },
  "claude-opus-4-6": { input: 5, output: 25, cache_read: 0.5, cache_write: 6.25 },
  "claude-opus-4-5-20250414": { input: 5, output: 25, cache_read: 0.5, cache_write: 6.25 },
  "claude-sonnet-5": { input: 2, output: 10, cache_read: 0.2, cache_write: 2.5 },
  "claude-opus-5-5": { input: 4, output: 20, cache_read: 0.2, cache_write: 5 },
  "claude-opus-5-5-fast": { input: 8, output: 40, cache_read: 0.4, cache_write: 10 },
  "claude-opus-5.5-fast": { input: 8, output: 40, cache_read: 0.4, cache_write: 10 },
  "claude-opus-5-6": { input: 4, output: 20, cache_read: 0.2, cache_write: 5 },
  "claude-opus-5.6": { input: 4, output: 20, cache_read: 0.2, cache_write: 5 },
  "claude-opus-5-6-fast": { input: 8, output: 40, cache_read: 0.4, cache_write: 10 },
  "claude-opus-5.6-fast": { input: 8, output: 40, cache_read: 0.4, cache_write: 10 },
  "claude-sonnet-5-5": { input: 2, output: 10, cache_read: 0.1, cache_write: 2.5 },
  "claude-sonnet-5-6": { input: 2, output: 10, cache_read: 0.1, cache_write: 2.5 },
  "claude-sonnet-5.6": { input: 2, output: 10, cache_read: 0.1, cache_write: 2.5 },
  "k3-256k": { input: 3, output: 15, cache_read: 0.3 },
  "claude-sonnet-4-6": { input: 3, output: 15, cache_read: 0.3, cache_write: 3.75 },
  "claude-sonnet-4-5-20250514": { input: 3, output: 15, cache_read: 0.3, cache_write: 3.75 },
  "claude-sonnet-4-20250514": { input: 3, output: 15, cache_read: 0.3, cache_write: 3.75 },
  "claude-haiku-5-5": { input: 0.1, output: 0.5, cache_read: 0.01, cache_write: 0.125 },
  "claude-haiku-5.5": { input: 0.1, output: 0.5, cache_read: 0.01, cache_write: 0.125 },
  "claude-haiku-4-5-20251001": { input: 1, output: 5, cache_read: 0.1, cache_write: 1.25 },
  "claude-3-5-sonnet-20241022": { input: 3, output: 15, cache_read: 0.3, cache_write: 3.75 },
  "claude-3-5-haiku-20241022": { input: 1, output: 5, cache_read: 0.1, cache_write: 1.25 },
  // ── OpenAI GPT / Codex ──
  "gpt-5": { input: 1.25, output: 10, cache_read: 0.125 },
  // GPT-4.1 official 2 / 8 / 0.50; without a card the row priced to $0 here
  // while the Mac billed it, so the two totals disagreed.
  "gpt-4.1": { input: 2, output: 8, cache_read: 0.5, cache_write: 2.5 },
  "gpt-4.1-mini": { input: 0.4, output: 1.6, cache_read: 0.1, cache_write: 0.5 },
  "gpt-4.1-nano": { input: 0.1, output: 0.4, cache_read: 0.025, cache_write: 0.125 },
  "gpt-5-fast": { input: 1.25, output: 10, cache_read: 0.125 },
  "gpt-5-high": { input: 1.25, output: 10, cache_read: 0.125 },
  "gpt-5-high-fast": { input: 1.25, output: 10, cache_read: 0.125 },
  "gpt-5-codex": { input: 1.25, output: 10, cache_read: 0.125 },
  "gpt-5-codex-high-fast": { input: 1.25, output: 10, cache_read: 0.125 },
  "gpt-5.1-codex": { input: 1.25, output: 10, cache_read: 0.125 },
  "gpt-5.1-codex-mini": { input: 0.25, output: 2, cache_read: 0.025 },
  "gpt-5.1-codex-max": { input: 1.25, output: 10, cache_read: 0.125 },
  "gpt-5.1-codex-max-high-fast": { input: 1.25, output: 10, cache_read: 0.125 },
  "gpt-5.1-codex-max-xhigh-fast": { input: 1.25, output: 10, cache_read: 0.125 },
  "gpt-5.1-codex-high": { input: 1.25, output: 10, cache_read: 0.125 },
  "gpt-5.1-codex-max-high": { input: 1.25, output: 10, cache_read: 0.125 },
  "gpt-5.2": { input: 1.75, output: 14, cache_read: 0.175 },
  "gpt-5.2-high": { input: 1.75, output: 14, cache_read: 0.175 },
  "gpt-5.2-high-fast": { input: 1.75, output: 14, cache_read: 0.175 },
  "gpt-5.2-codex": { input: 1.75, output: 14, cache_read: 0.175 },
  "gpt-5.2-codex-high": { input: 1.75, output: 14, cache_read: 0.175 },
  "gpt-5.3-codex": { input: 1.75, output: 14, cache_read: 0.175 },
  "gpt-5.3-codex-high": { input: 1.75, output: 14, cache_read: 0.175 },
  "gpt-5.4": { input: 2.5, output: 15, cache_read: 0.25 },
  "gpt-5.4-mini": { input: 0.75, output: 4.5, cache_read: 0.075 },
  // gpt-5.4-pro per developers.openai.com/api/docs/pricing; cache_read 3
  // mirrors the local LiteLLM entry. There is NO "-medium" SKU —
  // medium/high/xhigh are reasoning-effort levels billed at the base rate;
  // a stale "gpt-5.4-medium" 1.5/10 entry here undercut the local engine
  // (suffix-strip → gpt-5.4 at 2.5/15) by 40% until 2026-06.
  "gpt-5.4-pro": { input: 30, output: 180, cache_read: 3 },
  "gpt-5.5": { input: 5, output: 30, cache_read: 0.5 },
  // Pro and nano SKUs need their own cards: the plain 5.5 / 5.4 substring
  // rules below would otherwise price them 6x low and 12x high respectively.
  "gpt-5.5-pro": { input: 30, output: 180, cache_read: 3 },
  "gpt-5.4-nano": { input: 0.2, output: 1.25, cache_read: 0.02 },
  // GPT-5.6 family (public 2026-07-09), developers.openai.com/api/docs/pricing.
  // Three durable capability tiers: sol (flagship and public alias) / terra (balanced) /
  // luna (lightweight). Codex reports the tier in the model id (gpt-5.6-sol,
  // + reasoning-effort variants like gpt-5.6-solhigh). Not yet in LiteLLM.
  "gpt-5.6-sol": { input: 5, output: 30, cache_read: 0.5, cache_write: 6.25 },
  "gpt-5.6-terra": { input: 2, output: 12, cache_read: 0.2, cache_write: 2.5 },
  "gpt-5.6-luna": { input: 0.2, output: 1.2, cache_read: 0.02, cache_write: 0.25 },
  // GPT-6.3 Astra Standard USD/MTok, verified 2026-12-12:
  // https://developers.openai.com/api/docs/models/gpt-6.3-astra
  // Cloud buckets do not retain per-request context/service tier. Use the
  // standard short-context estimate; never infer long context from totals.
  "gpt-6.3-astra": { input: 8, output: 40, cache_read: 0.4, cache_write: 10 },
  "gpt-6.2-astra": { input: 8, output: 40, cache_read: 0.4, cache_write: 10 },
  "gpt-6.2-astra-law": { input: 8, output: 40, cache_read: 0.4, cache_write: 10 },
  "gpt-6.2-astra-healthcare": { input: 8, output: 40, cache_read: 0.4, cache_write: 10 },
  "gpt-6.2-sol-healthcare": { input: 2, output: 10, cache_read: 0.1, cache_write: 2.5 },
  "gpt-6-astra": { input: 10, output: 50, cache_read: 1, cache_write: 12.5 },
  "gpt-6.2-sol": { input: 2, output: 10, cache_read: 0.1, cache_write: 2.5 },
  // GPT-6 Sol Standard USD/MTok, verified 2026-09-24:
  // https://developers.openai.com/api/docs/models/gpt-6-sol
  "gpt-6-sol": { input: 2, output: 10, cache_read: 0.2, cache_write: 2.5 },
  // GPT-6.1 Sol Standard pricing (issue #737), verified 2026-10-02.
  // https://developers.openai.com/api/docs/models/gpt-6.1-sol
  "gpt-6.1-sol": { input: 2, output: 10, cache_read: 0.1, cache_write: 2.5 },
  // GPT-6.1 Terra (litellm:exact, synced 2026-11-16) — before this entry the
  // account view billed the owner's 192M terra rows at $0.
  "gpt-6.1-terra": { input: 1, output: 5, cache_read: 0.05, cache_write: 1.25 },
  "gpt-6-cyber": { input: 20, output: 100, cache_read: 2, cache_write: 25 },
  "gpt-5-mini": { input: 0.25, output: 2, cache_read: 0.025 },
  "o3": { input: 2, output: 8, cache_read: 0.5 },
  // ── Google Gemini ──
  "gemini-2.5-pro": { input: 1.25, output: 10, cache_read: 0.125 },
  "gemini-2.5-pro-preview-06-05": { input: 1.25, output: 10, cache_read: 0.125 },
  "gemini-2.5-pro-preview-05-06": { input: 1.25, output: 10, cache_read: 0.125 },
  "gemini-2.5-flash": { input: 0.3, output: 2.5, cache_read: 0.03 },
  "gemini-3-flash-preview": { input: 0.5, output: 3, cache_read: 0.05 },
  // Antigravity reports Gemini 3.8 Flash as the bare id and as -n / -tiered.
  // LiteLLM repriced the whole family onto the 3.8-flash card ($0.75 / $3.75 /
  // $0.075 cache-read, cache writes free — litellm:exact, re-synced 2026-11-16;
  // the 2026-10-13 snapshot still carried the 2.5-flash card at 0.3/2.5, which
  // under-priced the owner's 4.4B-token antigravity history by $174 in the
  // account view). Pre-batch the bare id fell through the includes chain to
  // the gemini-3-flash-preview card, and the -n/-tiered ids hit the stale
  // 0.3/2.5 card via exact lookup.
  "gemini-3.8-flash": { input: 0.75, output: 3.75, cache_read: 0.075, cache_write: 0 },
  "gemini-3.8-flash-n": { input: 0.75, output: 3.75, cache_read: 0.075, cache_write: 0 },
  "gemini-3.8-flash-tiered": { input: 0.75, output: 3.75, cache_read: 0.075, cache_write: 0 },
  // Gemini 3.6/3.7 Flash: same official paid-tier schedule as 3.8 (verified 2027-01-01);
  // 3.7 is deprecated and routes to 3.8. From 2027-01-01 via DATED_PRICING: 1.5/7.5/0.15.
  "gemini-3.6-flash": { input: 0.75, output: 3.75, cache_read: 0.075, cache_write: 0 },
  "gemini-3.7-flash": { input: 0.75, output: 3.75, cache_read: 0.075, cache_write: 0 },
  "gemini-3-pro-preview": { input: 2, output: 12, cache_read: 0.2 },
  "gemini-3.1-pro-preview": { input: 2, output: 12, cache_read: 0.2 },
  // Codex reports the OpenRouter :free id; the local matcher routes it to the
  // google/gemma-4-26b-a4b-it card (curated-overrides.json: OpenRouter input
  // 0.09 with DeepInfra output 0.34, cache read at the 0.1x convention). Pinned
  // directly so the cloud prices the same (2026-11-16).
  "google/gemma-4-26b-a4b-it:free": { input: 0.09, output: 0.34, cache_read: 0.009, cache_write: 0.09 },
  // ── Cursor Composer ──
  "composer-1": { input: 1.25, output: 10, cache_read: 0.125 },
  "composer-1.5": { input: 3.5, output: 17.5, cache_read: 0.35 },
  "composer-2": { input: 0.5, output: 2.5, cache_read: 0.2 },
  "composer-2-fast": { input: 1.5, output: 7.5, cache_read: 0.15 },
  "composer-2.5": { input: 0.5, output: 2.5, cache_read: 0.2 },
  "composer-2.5-fast": { input: 3, output: 15, cache_read: 0.5 },
  // Google Gemini 4 Argon (Cursor Other Models / Google introductory list rate)
  "gemini-4-argon": { input: 4, output: 20, cache_read: 0.2, cache_write: 0 },
  "antigravity-orchestrator": { input: 4, output: 20, cache_read: 0.2, cache_write: 0 },
  "antigravity-orchestrator-argon": { input: 4, output: 20, cache_read: 0.2, cache_write: 0 },
  "gemini-4-carbon": { input: 4, output: 20, cache_read: 0.2, cache_write: 0 },
  "gemini-4-hydrogen": { input: 1.5, output: 7.5, cache_read: 0.075, cache_write: 0 },
  "gemini-4-neon": { input: 3, output: 15, cache_read: 0.15, cache_write: 0 },
  "gemini-4-helium": { input: 1.5, output: 7.5, cache_read: 0.075, cache_write: 0 },
  "gemini-helium": { input: 1.5, output: 7.5, cache_read: 0.075, cache_write: 0 },
  "gemini4helium": { input: 1.5, output: 7.5, cache_read: 0.075, cache_write: 0 },
  "muse-wonder-1.0": { input: 4, output: 20, cache_read: 0.2, cache_write: 0 },
  // ── Moonshot Kimi ──
  "kimi-for-coding": { input: 0.6, output: 2, cache_read: 0.15 },
  "kimi-k2.5": { input: 0.6, output: 2, cache_read: 0.15 },
  "kimi-k2.5-free": { input: 0, output: 0, cache_read: 0 },
  "kimi-k2.6": { input: 0.95, output: 4, cache_read: 0.16 },
  "kimi-k2.7-code": { input: 0.95, output: 4, cache_read: 0.19 },
  // Faster K2.7 serving tier is exactly 2x the base card (Moonshot list,
  // read 2026-12-30). Must precede the kimi-k2.7-code substring rule.
  "kimi-k2.7-code-highspeed": { input: 1.9, output: 8, cache_read: 0.38 },
  // Kimi K3 (released 2026-07-16; reported rates $3/M in, $15/M out, $0.30/M
  // cached). Kimi Code records the alias as bare "k3" (kimi-code/k3), hence
  // the separate "k3" exact key below. Not yet in LiteLLM.
  "kimi-k3": { input: 3, output: 15, cache_read: 0.3 },
  // K3.2 Flash is a tenth of the K3 card (Moonshot list, 2026-12-30).
  "kimi-k3.2-flash": { input: 0.3, output: 1.2, cache_read: 0.006 },
  "kimi-k3.1-pro": { input: 2, output: 10, cache_read: 0.2, cache_write: 2 },
  "kimi-k3.1-pro-highspeed": { input: 4, output: 20, cache_read: 0.2, cache_write: 4 },
  "k3.1-pro": { input: 2, output: 10, cache_read: 0.2, cache_write: 2 },
  "k3.1pro": { input: 2, output: 10, cache_read: 0.2, cache_write: 2 },
  "k3.1-pro-highspeed": { input: 4, output: 20, cache_read: 0.2, cache_write: 4 },
  "k3.1pro-highspeed": { input: 4, output: 20, cache_read: 0.2, cache_write: 4 },
  "k3": { input: 3, output: 15, cache_read: 0.3 },
  // Kimi desktop (Electron) reports internal runtime ids, not official API ids
  // (mirrored from src/lib/pricing/curated-overrides.json, 2026-10-16):
  // k3-agent = Kimi K3 in agent mode at the official kimi-k3 rates;
  // k2d8-preview = Kimi K2.8 Preview, which has no published API price and is
  // approximated with the official K2 coding tier kimi-k2.7-code.
  "k3-agent": { input: 3, output: 15, cache_read: 0.3, cache_write: 3 },
  "k2d6-agent": { input: 0.95, output: 4, cache_read: 0.16 },
  "k2d8-preview": { input: 0.95, output: 4, cache_read: 0.19 },
  // ── Z.ai GLM (mirrored from src/lib/pricing/curated-overrides.json).
  //    LiteLLM only keys these under provider prefixes like `zai/glm-5`,
  //    `openrouter/z-ai/glm-4.6`, etc. The reverse-substring fallback in the
  //    matcher requires the user-supplied model name to CONTAIN the LiteLLM
  //    key, so the bare `glm-5.1` / `glm-4.6` strings reported by Claude
  //    Code-compatible GLM endpoints never match. Curate them here. ──
  // GLM-5.3: flagship keeps the 5.2 list rate; Flash is a distinct cheap SKU
  // (LiteLLM `zai/glm-5.3-flash`: $0.15/$0.50/$0.03 per MTok in/out/cache-read).
  "glm-5.4": { input: 1.4, output: 4.4, cache_read: 0.26, cache_write: 0 },
  "glm-5.3": { input: 1.4, output: 4.4, cache_read: 0.26 },
  "glm-5.3-flashx": { input: 0.37, output: 1.25, cache_read: 0.075, cache_write: 0 },
  "glm-5.3-flash": { input: 0.15, output: 0.5, cache_read: 0.03 },
  "glm-5.2": { input: 1.4, output: 4.4, cache_read: 0.26 },
  "glm-5.1": { input: 1.4, output: 4.4, cache_read: 0.26 },
  "glm-5": { input: 1.0, output: 3.2, cache_read: 0.2 },
  "glm-5-turbo": { input: 1.2, output: 4.0, cache_read: 0.24 },
  "glm-4.7": { input: 0.6, output: 2.2, cache_read: 0.11 },
  "glm-4.7-flashx": { input: 0.07, output: 0.4, cache_read: 0.01 },
  "glm-4.7-flash": { input: 0, output: 0, cache_read: 0 },
  "glm-4.6": { input: 0.6, output: 2.2, cache_read: 0.11 },
  "glm-4.5": { input: 0.6, output: 2.2, cache_read: 0.11 },
  "glm-4.5-x": { input: 2.2, output: 8.9, cache_read: 0.45 },
  "glm-4.5-air": { input: 0.2, output: 1.1, cache_read: 0.03 },
  "glm-4.5-airx": { input: 1.1, output: 4.5, cache_read: 0.22 },
  "glm-4.5-flash": { input: 0, output: 0, cache_read: 0 },
  // ── MiniMax / DeepSeek ──
  "MiniMax-M2.7": { input: 0.3, output: 1.2, cache_read: 0.06, cache_write: 0.375 },
  "MiniMax-M2.7-highspeed": { input: 0.6, output: 2.4, cache_read: 0.06, cache_write: 0.375 },
  "minimax-m3": { input: 0.3, output: 1.2, cache_read: 0.06, cache_write: 0 },
  // The M3.1 SKU must not be captured by the generic minimax-m3 entry above:
  // its cache read is 0.03, not 0.06 (curated-overrides.json, official launch
  // pricing). Without this key the fuzzy chain matched minimax-m3 and
  // over-priced the owner's cache-heavy M3.1 rows by $24 (2026-11-16).
  "minimax-m3.1-flash": { input: 0.15, output: 0.6, cache_read: 0.015, cache_write: 0.15 },
  // Same card for the -preview SKU (curated exact key): without it the fuzzy
  // chain captures minimax-m3 and doubles the cache-read rate (2026-11-16).
  "minimax-m3.1-flash-preview": { input: 0.15, output: 0.6, cache_read: 0.015, cache_write: 0.15 },
  "minimax-m4": { input: 0.8, output: 3.1, cache_read: 0.05, cache_write: 0.8 },
  // M4 Highspeed is exactly 2x M4 (platform.minimax.io, 2026-12-30).
  "minimax-m4-highspeed": { input: 1.6, output: 6.2, cache_read: 0.1, cache_write: 1.6 },
  // MiniMax Code's agent model (litellm:prefix-strip, 2026-11-16).
  "agnes-2.5-flash": { input: 0.03, output: 0.15, cache_read: 0, cache_write: 0 },
  "agnes-3.0-flash": { input: 0.05, output: 0.15, cache_read: 0.005, cache_write: 0 },
  "agnes-3-flash": { input: 0.05, output: 0.15, cache_read: 0.005, cache_write: 0 },
  "deepseek-v4-flash": { input: 0.3, output: 1.2, cache_read: 0.006, cache_write: 0.3 },
  "deepseek-v4-pro": { input: 1.32, output: 3.96, cache_read: 0.044, cache_write: 1.32 },
  "deepseek-v4-flash-vision-exp": { input: 0.3, output: 1.2, cache_read: 0.006, cache_write: 0.3 },
  // DeepSeek V4.1 Flash (official id deepseek-flash, released 2026-09-10):
  // $0.30 / $1.20 / $0.006 cache read per MTok peak; getRowPricing halves it
  // off-peak. deepseek-v4.1-flash is the OpenRouter / Command Code / WorkBuddy id.
  "deepseek-v4.1-flash": { input: 0.3, output: 1.2, cache_read: 0.006, cache_write: 0.3 },
  // Dot-form id the Agent2API/Claude sources report for DeepSeek V4.1 Flash —
  // same card as deepseek-v4.1-flash (2026-10-16).
  "deepseek-v4-1-flash": { input: 0.3, output: 1.2, cache_read: 0.006, cache_write: 0.3 },
  "deepseek-flash": { input: 0.3, output: 1.2, cache_read: 0.006, cache_write: 0.3 },
  "deepseek-chat": { input: 0.14, output: 0.28, cache_read: 0.0028, cache_write: 0.14 },
  "deepseek-reasoner": { input: 0.14, output: 0.28, cache_read: 0.0028, cache_write: 0.14 },
  // ── 2026-10 unpriced sweep (mirrored from src/lib/pricing/curated-overrides.json;
  //    rates and sources are documented there). China vendors convert at ~7.2 CNY/USD. ──
  "qwen3.7-plus": { input: 0.3333, output: 1.3333, cache_read: 0.0667, cache_write: 0.4167 },
  "qwen3.7-max-2026-05-20": { input: 2.5, output: 7.5, cache_read: 0.5, cache_write: 3.13 },
  "qwen3.7-flash": { input: 0.0333, output: 0.1333, cache_read: 0.0067, cache_write: 0.0417 },
  "doubao-seed-2.1-turbo": { input: 0.4167, output: 2.0833, cache_read: 0.0833, cache_write: 0.4167 },
  // Known zeros, not unknowns: free-by-design routes (SenseNova Token Plan public
  // beta quota-based; OpenRouter's own free route; Cohere North Mini Code :free).
  "sensenova-6.8-flash-lite": { input: 0, output: 0, cache_read: 0, cache_write: 0 },
  "openrouter/free": { input: 0, output: 0, cache_read: 0, cache_write: 0 },
  "north-mini-code-free": { input: 0, output: 0, cache_read: 0, cache_write: 0 },
  // ── xAI Grok (mirrored from src/lib/pricing/curated-overrides.json;
  //    Grok parser emits cache_creation_input_tokens = 0, so cache_write is
  //    omitted — same as the canonical table). ──
  "grok-build": { input: 1.25, output: 2.50, cache_read: 0.20 },
  "cursor-grok-4.5": { input: 2, output: 6, cache_read: 0.5, cache_write: 0 },
  "cursor-grok-4.5-fast": { input: 4, output: 18, cache_read: 1, cache_write: 0 },
  "cursor-grok-4.6": { input: 2, output: 6, cache_read: 0.5, cache_write: 0 },
  "cursor-grok-4.6-fast": { input: 4, output: 12, cache_read: 1, cache_write: 0 },
  "cursor-grok-4.7": { input: 2, output: 6, cache_read: 0.5, cache_write: 0 },
  "cursor-grok-4.7-fast": { input: 4, output: 12, cache_read: 1, cache_write: 0 },
  "grok-4.7": { input: 2, output: 6, cache_read: 0.5, cache_write: 0 },
  "grok-4.7-latest": { input: 2, output: 6, cache_read: 0.5, cache_write: 0 },
  // xAI/SpaceXSI Grok 5 Beta official 2027-01-01: beta 50% off list.
  "grok-5-beta": { input: 1, output: 3, cache_read: 0.1, cache_write: 0 },
  "grok-5-beta-576k": { input: 2, output: 6, cache_read: 0.2, cache_write: 0 },
  "grok-4-0709": { input: 3.00, output: 15.00, cache_read: 0.75 },
  "grok-4": { input: 3.00, output: 15.00, cache_read: 0.75 },
  "grok-4-latest": { input: 3.00, output: 15.00, cache_read: 0.75 },
  "grok-4-fast": { input: 0.20, output: 0.50, cache_read: 0.05 },
  "grok-4-fast-reasoning": { input: 0.20, output: 0.50, cache_read: 0.05 },
  "grok-4-fast-non-reasoning": { input: 0.20, output: 0.50, cache_read: 0.05 },
  "grok-4-1-fast-non-reasoning": { input: 0.20, output: 0.50, cache_read: 0.05 },
  // ── AWS Kiro (mirrored byte-for-byte from src/lib/local-api.js to
  //    prevent cloud/local cost drift — Kiro routes through Bedrock,
  //    most commonly claude-sonnet-4). ──
  "kiro-agent": { input: 3, output: 15, cache_read: 0.3, cache_write: 3.75 },
  "kiro-cli-agent": { input: 3, output: 15, cache_read: 0.3, cache_write: 3.75 },
  // ── Tencent CodeBuddy / WorkBuddy (hy3-preview family). Tencent TokenHub
  //    official rate: 1.2 / 0.4 (cache hit) / 4.0 RMB per MTok in/read/out,
  //    converted at ~7.2 RMB/USD. DeepSeek-style cache: cache_write = input. ──
  "hy3-preview-agent": { input: 0.167, output: 0.556, cache_read: 0.056, cache_write: 0.167 },
  "hy3-preview": { input: 0.167, output: 0.556, cache_read: 0.056, cache_write: 0.167 },
  // Hy4 preview: 6 / 0.3 (cache hit) / 18 RMB per MTok at ~7.2 RMB/USD (#633).
  // Alibaba Model Studio Singapore reference rates; see curated-overrides.json (#715).
  "qwen3.8-flash": { input: 0.15, output: 0.47, cache_read: 0.016, cache_write: 0.2 },
  "qwen3.8-max": { input: 1.65, output: 4.951, cache_read: 0.206, cache_write: 2.063 },
  "qwen4-max": { input: 1.5, output: 4.5, cache_read: 0.075, cache_write: 1.875 },
  "qwen4-max-preview": { input: 1.5, output: 4.5, cache_read: 0.075, cache_write: 1.875 },
  "qwen3.7-plus": { input: 0.3333, output: 1.3333, cache_read: 0.0667, cache_write: 0.4167 },
  "hy4-preview": { input: 0.833, output: 2.5, cache_read: 0.042, cache_write: 0.833 },
  "xing4.1-preview": { input: 0.2083, output: 0.8333, cache_read: 0, cache_write: 0.2083 },
  "hy4-preview-agent": { input: 0.833, output: 2.5, cache_read: 0.042, cache_write: 0.833 },
  // Tencent Hy4 official list 6/18/0.3 RMB, 50% off through 2027-03-31 Beijing (2027-01-01 read);
  // 7.2 RMB/USD basis; restores to list on 2027-04-01 local day through DATED_PRICING.
  "hy4": { input: 0.4167, output: 1.25, cache_read: 0.0208, cache_write: 0.4167 },
  "hy4-agent": { input: 0.4167, output: 1.25, cache_read: 0.0208, cache_write: 0.4167 },
  "hy4-free": { input: 0.4167, output: 1.25, cache_read: 0.0208, cache_write: 0.4167 },
  // Hy4.1 flash is a separate, much cheaper SKU than Hy4 (TokenHub CNY
  // 0.5/2/0.02 per MTok at the repo's 7.2 basis, 2026-12-30).
  "hy4-flash": { input: 0.0694, output: 0.2778, cache_read: 0.0028, cache_write: 0.0694 },
  "hy4-flash-free": { input: 0.0694, output: 0.2778, cache_read: 0.0028, cache_write: 0.0694 },
  // ── Misc / Free ──
  "glm-4.7-free": { input: 0, output: 0, cache_read: 0 },
  "nemotron-3-super-free": { input: 0, output: 0, cache_read: 0 },
  "mimo-v2-pro-free": { input: 0, output: 0, cache_read: 0 },
  "minimax-m2.1-free": { input: 0, output: 0, cache_read: 0 },
  "MiniMax-M2.1": { input: 0.5, output: 3, cache_read: 0.05 },
  // ── Xiaomi MiMo (mirrored from src/lib/pricing/seed-snapshot.json LiteLLM
  //    entries openrouter/xiaomi/mimo-*; queue rows report the bare names.
  //    Kept in lockstep with the matcher's litellm:prefix-strip resolution —
  //    cache_read for mimo-v2-flash uses novita's 0.02 (the lexicographically
  //    smallest provider key the matcher deterministically picks). ──
  "mimo-v2.5-pro": { input: 1, output: 3, cache_read: 0.2 },
  "mimo-v2.5": { input: 0.4, output: 2, cache_read: 0.08 },
  // MiMo V2.5 Flash official $0.14 / $0.28 / $0.0028: the plain v2.5 card is
  // 3x that, so the flash and -free ids need their own entry before it.
  "mimo-v2.5-flash": { input: 0.14, output: 0.28, cache_read: 0.0028, cache_write: 0.14 },
  "mimo-v2-flash": { input: 0.1, output: 0.3, cache_read: 0.02 },
  // Official Xiaomi MiMo V2.6 overseas USD rates re-verified 2026-12-26
  // (cache write is limited-time free; replaces stale 0.8x Pro drift).
  "mimo-v2.6-pro-ultraspeed": { input: 4.35, output: 8.7, cache_read: 0.036, cache_write: 0 },
  "mimo-v2.6-pro": { input: 0.435, output: 0.87, cache_read: 0.0036, cache_write: 0 },
  "mimo-v2.6-flash": { input: 0.14, output: 0.28, cache_read: 0.0028, cache_write: 0 },
  // OpenRouter free route: kept at list rate (upstream -free zeroing rejected).
  "mimo-v2.6-flash-free": { input: 0.14, output: 0.28, cache_read: 0.0028, cache_write: 0 },
  // ── Sakana Fugu (OpenAI-compatible API via sakana.ai PAYG / OpenRouter,
  //    used through Codex/Cursor/Cline/ZCode etc.; mirrored from
  //    src/lib/pricing/curated-overrides.json). OpenRouter rate: $5/$30 per
  //    MTok in/out, cache_read $0.5/M; no cache-write surcharge so
  //    cache_write = input. ──
  "sakana/fugu-ultra": { input: 5, output: 30, cache_read: 0.5, cache_write: 5 },
  // ── Meituan LongCat-2.0, seen via ZCode custom-provider routing (#276;
  //    mirrored from src/lib/pricing/curated-overrides.json). Official
  //    longcat.chat launch-promo rate: RMB 2/0.04(cache hit)/8 per MTok
  //    in/read/out, converted at ~7.2 RMB/USD; standard list price is
  //    RMB 5/0.10/20 once the promo ends — re-verify before changing. No
  //    cache-write surcharge published, so cache_write = input. ──
  "longcat-2.0": { input: 0.278, output: 1.111, cache_read: 0.00556, cache_write: 0.278 },
  // LongCat-2.5 official PAYG limited-time USD rate (2027-01-01), no cache-write surcharge.
  "longcat-2.5": { input: 0.3, output: 1.2, cache_read: 0.006, cache_write: 0.3 },
  // BuildItOmi Arka 1.3 Max / 1.2 Max / short id arka: $0.10 in / $0.40 out, no separate cache price.
  "arka-1.3-max": { input: 0.1, output: 0.4, cache_read: 0.1, cache_write: 0.1 },
  "arka-1.2-max": { input: 0.1, output: 0.4, cache_read: 0.1, cache_write: 0.1 },
  "arka": { input: 0.1, output: 0.4, cache_read: 0.1, cache_write: 0.1 },
  // ── StepFun Step 3.5/3.7 Flash (#283; mirrored from
  //    src/lib/pricing/curated-overrides.json). Official platform.stepfun.ai
  //    rates: 3.7-flash $0.20/$0.04(cache hit)/$1.15 per MTok in/read/out,
  //    3.5-flash $0.10/$0.02/$0.30. No cache-write surcharge published, so
  //    cache_write = input. ──
  "step-3.7-flash": { input: 0.2, output: 1.15, cache_read: 0.04, cache_write: 0.2 },
  "step-3.5-flash": { input: 0.1, output: 0.3, cache_read: 0.02, cache_write: 0.1 },
  // ── 2026-10 curated additions (mirrored from
  //    src/lib/pricing/curated-overrides.json): gpt-6-luna (OpenAI official
  //    short-context rates, cache_write = 1.25x input), space-bunny (models.dev
  //    opencode-go card; cache writes free; the matcher below covers the alias
  //    ids space-bunny-free and stealth/space-bunny-alpha), step-5-preview
  //    (platform.stepfun.com USD list, issue #283 family). ──
  "gpt-6-luna": { input: 0.1, output: 0.5, cache_read: 0.01, cache_write: 0.125 },
  "space-bunny": { input: 0.3, output: 1.2, cache_read: 0.03, cache_write: 0.3 },
  "step-5": { input: 1, output: 2.7, cache_read: 0.1, cache_write: 1 },
  "step-5-preview": { input: 1, output: 2.7, cache_read: 0.1, cache_write: 1 },
  // ── iFlytek Spark-X2.6 (mirrored from src/lib/pricing/curated-overrides.json
  //    exact). Official 星火 launch rate read 2026-10-27, re-checked still
  //    current 2026-11-13: limited-time 60% of RMB 0.9 / 3.6 / 0.08(cache hit)
  //    per MTok in/out/read, converted at ~7.2 RMB/USD; cache_write = input.
  //    First recorded source-scoped to loomy, promoted to this global card
  //    2026-11-13 once ZCode began emitting the id too (~99.4M tokens had
  //    priced at zero) — reprice when the launch promotion ends. ──
  "spark-x2.6": { input: 0.13, output: 0.5, cache_read: 0.01, cache_write: 0.13 },
};
const ZERO_PRICING = { input: 0, output: 0, cache_read: 0, cache_write: 0 };
// iFlytek MaaS prices used by the AStudio source: RMB per million tokens,
// converted at 7.2 RMB/USD and rounded to two decimal places. Models without a cache-hit
// price use the regular input price; cache writes use the regular input price as well.
// AStudio homepage: https://agent.xfyun.cn/
// Official pricing source: https://maas.xfyun.cn/modelSquare
const IFLYTEK_MAAS_MODEL_PRICING: Record<string, { input: number; output: number; cache_read: number; cache_write?: number }> = {
  "spark-x2.5": { input: 0.13, output: 0.50, cache_read: 0.02, cache_write: 0.13 },
  "spark-x2.5-4b": { input: 0.00, output: 0.00, cache_read: 0.00, cache_write: 0.00 },
  "spark-x2.5-1.7b": { input: 0.00, output: 0.00, cache_read: 0.00, cache_write: 0.00 },
  "xopglm53": { input: 1.11, output: 3.89, cache_read: 0.28, cache_write: 1.11 },
  "xopdeepseekv4pro0813": { input: 1.25, output: 3.75, cache_read: 0.04, cache_write: 1.25 },
  "xopdeepseekv4flash0731": { input: 0.14, output: 0.28, cache_read: 0.03, cache_write: 0.14 },
  "xopkimik27code": { input: 0.90, output: 3.75, cache_read: 0.90, cache_write: 0.90 },
  "xopglm52": { input: 1.11, output: 3.89, cache_read: 0.28, cache_write: 1.11 },
  "xopdeepseekv4flash": { input: 0.14, output: 0.28, cache_read: 0.03, cache_write: 0.14 },
  "xopkimik26": { input: 0.90, output: 3.75, cache_read: 0.18, cache_write: 0.90 },
  "xopdeepseekv4pro": { input: 1.67, output: 3.33, cache_read: 0.14, cache_write: 1.67 },
  "xopqwen36v35b": { input: 0.15, output: 0.90, cache_read: 0.15, cache_write: 0.15 },
  "xophunyuan7bmt": { input: 0.07, output: 0.28, cache_read: 0.07, cache_write: 0.07 },
  "xoppaddleocrv16": { input: 0.00, output: 0.00, cache_read: 0.00, cache_write: 0.00 },
  "xsparkx2flash": { input: 0.14, output: 0.28, cache_read: 0.14, cache_write: 0.14 },
  "xopglm51": { input: 1.11, output: 3.89, cache_read: 0.22, cache_write: 1.11 },
  "xsparkx2": { input: 0.42, output: 0.42, cache_read: 0.42, cache_write: 0.42 },
  "xop35qwen2b": { input: 0.03, output: 0.06, cache_read: 0.03, cache_write: 0.03 },
  "xopqwen35397b": { input: 0.17, output: 1.00, cache_read: 0.17, cache_write: 0.17 },
  "xminimaxm25": { input: 0.29, output: 1.17, cache_read: 0.29, cache_write: 0.29 },
  "xopglm5": { input: 0.83, output: 3.06, cache_read: 0.17, cache_write: 0.83 },
  "xopkimik25": { input: 0.56, output: 2.92, cache_read: 0.56, cache_write: 0.56 },
  "xopdeepseekv32": { input: 0.14, output: 0.21, cache_read: 0.14, cache_write: 0.14 },
  "xop3qwencodernext": { input: 0.35, output: 1.39, cache_read: 0.35, cache_write: 0.35 },
  "xopglmv47flash": { input: 0.14, output: 0.21, cache_read: 0.14, cache_write: 0.14 },
  "xopglm47blth2": { input: 0.56, output: 2.22, cache_read: 0.56, cache_write: 0.56 },
  "xop3qwen32bvl": { input: 0.28, output: 1.11, cache_read: 0.28, cache_write: 0.28 },
  "xopdeepseekocr": { input: 0.00, output: 0.00, cache_read: 0.00, cache_write: 0.00 },
  "xophunyuanocr": { input: 0.00, output: 0.00, cache_read: 0.00, cache_write: 0.00 },
  "xop3qwen80bnext": { input: 0.08, output: 0.33, cache_read: 0.08, cache_write: 0.08 },
  "xop3qwen235b2507": { input: 0.17, output: 1.67, cache_read: 0.17, cache_write: 0.17 },
  "xop3qwen30b2507": { input: 0.06, output: 0.63, cache_read: 0.06, cache_write: 0.06 },
  "xop3qwen235b": { input: 0.17, output: 1.67, cache_read: 0.17, cache_write: 0.17 },
  "xop3qwen30b": { input: 0.06, output: 0.63, cache_read: 0.06, cache_write: 0.06 },
  "xop3qwen32b": { input: 0.17, output: 1.67, cache_read: 0.17, cache_write: 0.17 },
  "xdeepseekv3": { input: 0.22, output: 0.89, cache_read: 0.22, cache_write: 0.22 },
  "xdeepseekr1": { input: 0.44, output: 1.78, cache_read: 0.44, cache_write: 0.44 },
  "xdeepseekr1qwen32b": { input: 0.22, output: 0.67, cache_read: 0.22, cache_write: 0.22 },
  "xopkimik2blth": { input: 0.56, output: 2.22, cache_read: 0.56, cache_write: 0.56 },
  "xopkimik2blins": { input: 0.56, output: 2.22, cache_read: 0.56, cache_write: 0.56 },
  "xop3qwen8breranker": { input: 0.00, output: 0.00, cache_read: 0.00, cache_write: 0.00 },
  "xop3qwen8bembedding": { input: 0.00, output: 0.00, cache_read: 0.00, cache_write: 0.00 },
  "xop3qwen0b6": { input: 0.04, output: 0.42, cache_read: 0.04, cache_write: 0.04 },
  "xop3qwen4b": { input: 0.04, output: 0.42, cache_read: 0.04, cache_write: 0.04 },
  "xqwen257bchat": { input: 0.07, output: 0.14, cache_read: 0.07, cache_write: 0.07 },
  "xop3qwen14b": { input: 0.14, output: 1.39, cache_read: 0.14, cache_write: 0.14 },
  "xop3qwen8b": { input: 0.07, output: 0.69, cache_read: 0.07, cache_write: 0.07 },
  "xsparkprox": { input: 1.11, output: 5.56, cache_read: 1.11, cache_write: 1.11 },
  "xspark13b6k": { input: 0.28, output: 0.83, cache_read: 0.28, cache_write: 0.28 },
  "spark mini": { input: 0.28, output: 1.11, cache_read: 0.28, cache_write: 0.28 },
  "spark mini instruct": { input: 0.28, output: 1.11, cache_read: 0.28, cache_write: 0.28 },
  "spark tiny": { input: 0.28, output: 1.11, cache_read: 0.28, cache_write: 0.28 },
  "internlm2.5_7b_chat": { input: 0.28, output: 1.11, cache_read: 0.28, cache_write: 0.28 },
  "internlm2.5_1.8b_chat": { input: 0.28, output: 1.11, cache_read: 0.28, cache_write: 0.28 },
  "qwen_v2.5_7b_base": { input: 0.28, output: 1.11, cache_read: 0.28, cache_write: 0.28 },
  "xsqwen2d53b": { input: 0.28, output: 1.11, cache_read: 0.28, cache_write: 0.28 },
  "qwen_v2.5_3b_base": { input: 0.28, output: 1.11, cache_read: 0.28, cache_write: 0.28 },
  "qwen_v2.5_1.5b_instruct": { input: 0.28, output: 1.11, cache_read: 0.28, cache_write: 0.28 },
  "qwen_v2.5_1.5b_base": { input: 0.28, output: 1.11, cache_read: 0.28, cache_write: 0.28 },
  "qwen_v2.5_0.5b_instruct": { input: 0.28, output: 1.11, cache_read: 0.28, cache_write: 0.28 },
  "qwen_v2.5_0.5b_base": { input: 0.28, output: 1.11, cache_read: 0.28, cache_write: 0.28 },
  "xsqwenv2s1b5c": { input: 0.14, output: 0.28, cache_read: 0.14, cache_write: 0.14 },
  "xsqwenv2s0b5c": { input: 0.28, output: 0.56, cache_read: 0.28, cache_write: 0.28 },
  "xqwen14bchat": { input: 0.28, output: 0.83, cache_read: 0.28, cache_write: 0.28 },
};
function normalizeIFlytekMaasModel(model: string) {
  const lower = model.trim().toLowerCase();
  if (lower === "xsparkx2agent") return "xsparkx2";
  return lower;
}

// Source-scoped exact pricing, mirrored from curated-overrides.json's
// source_exact (2026-10-16). These are self-defined alias names LiteLLM will
// never carry, and a bare-model lookup must not leak a public rate onto them
// (autoclaw's zai_auto is a router name, codely-* are Tuanjie's own ids,
// luna-02 is Cola's id for GPT 6 Luna). loomy's spark-x keeps its dedicated
// branch inside getModelPricing; acode has the full iFlytek MaaS table.
const SOURCE_EXACT_PRICING = {
  "autoclaw": {
    "zai_auto": { input: 1.4, output: 4.4, cache_read: 0.26, cache_write: 1.4 },
  },
  "tuanjie-cowork": {
    "codely-core": { input: 1.4, output: 4.4, cache_read: 0.26, cache_write: 1.4 },
    "codely-air": { input: 0.3, output: 1.2, cache_read: 0.006, cache_write: 0.3 },
    "codely-basic": { input: 0.3, output: 1.2, cache_read: 0.006, cache_write: 0.3 },
    "codely-flash": { input: 0.3, output: 1.2, cache_read: 0.006, cache_write: 0.3 },
  },
  "cola": {
    "luna-02": { input: 0.2, output: 1.2, cache_read: 0.02, cache_write: 0.25 },
  },
  // Qoder CN's server-side GLM group spells the flash SKU dash-less
  // ("GLM5.3-Flash", group added 2026-10-20), which misses both the
  // glm-5.3-flash MODEL_PRICING key and its includes() branch. Mirror of
  // curated-overrides.json source_exact.qoder-cn (2026-10-20).
  "qoder-cn": {
    "glm5.3-flash": { input: 0.15, output: 0.5, cache_read: 0.03 },
  },
  // Qoder international's credit wire exposes no per-model split, so its
  // estimate rows all carry the pseudo-model 官方云端（积分）; the ingest wire
  // also carries no cost dimension, so without a card they price at $0 here
  // while the local view bills the authoritative stored spend. The owner
  // confirmed the underlying model is Qwen3.8-Flash, whose card reproduces
  // the stored spend to four decimals. Mirror of curated-overrides.json
  // source_exact.qoder (2026-10-20).
  "qoder": {
    "官方云端（积分）": { input: 0.15, output: 0.47, cache_read: 0.016, cache_write: 0.2 },
  },
};

// ── Date-effective list prices ───────────────────────────────────────────────
// Mirrors `dated_pricing` on the curated entry in
// src/lib/pricing/curated-overrides.json (the single source for the values;
// test/pricing-dated-effective.test.js pins the two together). A record is
// priced with the step in force on its own calendar day — the row's
// `pricing_day` (stamped by the era split on day-folded wires) or the day part
// of its local `bucket` — never the render date, so re-pricing an old row
// after the boundary keeps the old rate. Google publishes only the date
// ("starting January 1, 2027"), so the boundary is the first local calendar
// day of that date in the timezone the row was bucketed in. A row with no
// usable day keeps the base (pre-change) rate: a historical record is never
// doubled on a guess.
const DATED_PRICING: Record<string, { effective_from: string; input: number; output: number; cache_read: number; cache_write?: number }[]> = {
  "gemini-3.8-flash": [
    { effective_from: "2027-01-01", input: 1.5, output: 7.5, cache_read: 0.15, cache_write: 0 },
  ],
  "gemini-3.6-flash": [
    { effective_from: "2027-01-01", input: 1.5, output: 7.5, cache_read: 0.15, cache_write: 0 },
  ],
  "gemini-3.7-flash": [
    { effective_from: "2027-01-01", input: 1.5, output: 7.5, cache_read: 0.15, cache_write: 0 },
  ],
  // Tencent Hy4 discount ends 2027-03-31 23:59:59 Beijing; list rate from 2027-04-01 local day.
  "hy4": [
    { effective_from: "2027-04-01", input: 0.833, output: 2.5, cache_read: 0.042, cache_write: 0.833 },
  ],
  "hy4-agent": [
    { effective_from: "2027-04-01", input: 0.833, output: 2.5, cache_read: 0.042, cache_write: 0.833 },
  ],
  "hy4-free": [
    { effective_from: "2027-04-01", input: 0.833, output: 2.5, cache_read: 0.042, cache_write: 0.833 },
  ],
};

function datedPricingKey(model: string): string {
  let key = String(model || "").trim().toLowerCase();
  key = key.slice(key.lastIndexOf("/") + 1);
  key = key.replace(/^gemini-(\d+)-(\d+)/, "gemini-$1.$2");
  for (let i = 0; i < 3; i++) {
    const stripped = key.replace(/-(?:n|tiered)$/, "").replace(/-(?:minimal|low|medium|high|xhigh|thinking|fast)$/, "");
    if (stripped === key) break;
    key = stripped;
  }
  return DATED_PRICING[key] ? key : "";
}

function datedPriceDay(row: any): string {
  for (const field of [row?.pricing_day, row?.bucket]) {
    const match = typeof field === "string" ? field.trim().match(/^(\d{4}-\d{2})(?:-(\d{2}))?/) : null;
    if (match) return `${match[1]}-${match[2] || "01"}`;
  }
  return "";
}

function applyDatedPricing(pricing: any, model: string, row: any): any {
  const key = datedPricingKey(model);
  if (!key) return pricing;
  const day = datedPriceDay(row);
  if (!day) return pricing;
  let step: { effective_from: string; input: number; output: number; cache_read: number; cache_write?: number } | null = null;
  for (const candidate of DATED_PRICING[key]) {
    if (day >= candidate.effective_from && (!step || candidate.effective_from >= step.effective_from)) step = candidate;
  }
  if (!step) return pricing;
  return { ...pricing, input: step.input, output: step.output, cache_read: step.cache_read, cache_write: step.cache_write ?? 0 };
}

function getModelPricing(model: string, source = "") {
  const sourceKey = typeof source === "string" ? source.trim().toLowerCase() : "";
  if (!model) return ZERO_PRICING;

  // GPT-6.3 Astra accepts reasoning/Fast decorations; unknown variants stay unpriced.
  // This check runs before every other matcher so a `gpt-6.3-*` id containing
  // another model family's keyword cannot inherit that family's rate.
  const GPT63_SUFFIX_RE = /^astra(?:-(?:xhigh|high|medium|low|max|priority))?(?:-fast)?$/;
  const gpt63 = model.trim().toLowerCase().replace(/(\d+)-(\d+)/g, "$1.$2").replace(/^openai[\/-]/, "");
  const gpt63Match = gpt63.match(/(?:^|\/)gpt-6\.3-(.+)$/);
  if (gpt63Match) {
    if (GPT63_SUFFIX_RE.test(gpt63Match[1])) return MODEL_PRICING["gpt-6.3-astra"];
    return ZERO_PRICING;
  }

  if (source.toLowerCase() === "workbuddy-ai" && model.trim().toLowerCase() === "auto") return ZERO_PRICING;
  if (source.toLowerCase() === "acode" || source.toLowerCase() === "astudio") {
    const normalized = normalizeIFlytekMaasModel(model);
    // Undisclosed routing must not inherit generic aliases or fuzzy prices.
    if (normalized === "auto" || normalized.endsWith("-auto")) return ZERO_PRICING;
    const iFlytekMaasPricing = IFLYTEK_MAAS_MODEL_PRICING[normalized];
    if (iFlytekMaasPricing) return iFlytekMaasPricing;
  }
  // loomy reports iFlytek Spark-X2.5 under the short id `spark-x`; the owner
  // chose the official list price rather than AStudio's 30%-off rate, so this
  // entry is source-scoped to `loomy` and must not touch the acode numbers
  // (curated source_exact, 2026-10-13).
  if (source.toLowerCase() === "loomy" && model.trim().toLowerCase() === "spark-x")
    return { input: 0.22, output: 0.83, cache_read: 0.03, cache_write: 0.22 };
  const sourceExact = SOURCE_EXACT_PRICING[source.toLowerCase()];
  if (sourceExact) {
    const sourceCard = sourceExact[model] || sourceExact[model.toLowerCase()];
    if (sourceCard) return sourceCard;
  }
  if (source.toLowerCase() === "trae-cn") {
    // Trae CN underscore-spells some ids (deepseek_v4_pro) while every pricing
    // key in the family is dash-spelled. Lookup-only, mirroring
    // normalizeTraeCnModel in src/lib/pricing/matcher.js — the raw name is
    // still what gets stored/displayed.
    model = model.replace(/_/g, "-");
  }
  // Cline zero-billing guards run BEFORE the exact table: the local matcher
  // applies them at step 0, so a Cline row reporting an id that also exists in
  // MODEL_PRICING (e.g. a :free-suffixed OpenRouter id pinned below) must bill
  // $0 on the edge too — ordering gap exposed by the 2026-11-16 gemma pin.
  const lower = model.toLowerCase();
  if (source === "cline" && lower.endsWith(":free")) return ZERO_PRICING;
  // Cline's own gateway namespaces (`cline-free/*` free tier, `cline-pass/*`
  // flat-rate Cline Pass) bill nothing per token, and the model id after the
  // slash must not inherit a public rate — cline-pass/glm-5.3 is not GLM-5.3
  // list price. Matched before every model-name matcher, mirroring the
  // curated-overrides.json `cline-gateway-models` fuzzy entries; a turn that
  // reports its own positive cost still wins earlier via
  // SOURCES_WITH_AUTHORITATIVE_COST.
  if (lower.includes("cline-free/") || lower.includes("cline-pass/")) return ZERO_PRICING;
  const exact = MODEL_PRICING[model] || MODEL_PRICING[model.toLowerCase()];
  if (exact) return exact;
  // SenseNova-hosted models report with an `sn-` namespace prefix through the
  // agent2api gateway and zcode (sn-deepseek-v4-1-flash = DeepSeek V4.1 Flash
  // served from SenseNova's Token Plan). The upstream SKU sits after the
  // prefix; strip it and re-resolve so the cloud prices what the local table
  // prices (mirrors src/lib/pricing/matcher.js dot-form contained matching,
  // 2026-10-15). An sn- id with no known SKU falls through to the unpriced
  // tail like any other unknown id.
  if (lower.startsWith("sn-")) {
    // SenseNova gateway namespace: agent2api and zcode report SenseNova-hosted
    // SKUs with this prefix (sn-deepseek-v4-1-flash = DeepSeek V4.1 Flash from
    // SenseNova's Token Plan), and the cloud table had no entry for the prefixed
    // id, so the account view priced those rows $0 while the local view billed
    // them (2026-10-15). Mirror the local matcher: strip the prefix, restore
    // version dots, then price by the longest known SKU contained in the id —
    // the same generation guard rules out a shorter key bleeding into a newer
    // version. Unknown sn- ids fall through unpriced.
    const stripped = lower.slice(3);
    const dotRestored = stripped.replace(/(\d+)-(\d+)/g, "$1.$2");
    for (const candidate of [dotRestored, stripped]) {
      const exact = MODEL_PRICING[candidate];
      if (exact) return exact;
    }
    let contained = null;
    for (const key of Object.keys(MODEL_PRICING).sort((a, b) => b.length - a.length)) {
      const start = dotRestored.indexOf(key);
      if (start < 0) continue;
      if (/^[.\d]/.test(dotRestored.slice(start + key.length))) continue;
      contained = key;
      break;
    }
    if (contained) return MODEL_PRICING[contained];
    return getModelPricing(stripped, source);
  }
  // Qoder CN: mirror the src/lib/pricing matcher's source normalizer
  // (normalizeQoderCnModel). Estimate rows decorate the id with a "（估算）"
  // suffix, Qoder's auto-router is the literal "Auto" (which must map onto
  // Qoder's representative Qwen3.8-Flash, NOT the Cursor "auto" alias), and
  // the API reports mixed-case ids over lowercase curated keys (2026-10-16).
  if (source.toLowerCase() === "qoder-cn") {
    const bare = model.endsWith("（估算）")
      ? model.slice(0, model.length - "（估算）".length)
      : model;
    const normalized = bare.trim().toLowerCase() === "auto" ? "qwen3.8-flash" : bare.trim().toLowerCase();
    if (normalized !== model) {
      const normalizedExact = MODEL_PRICING[normalized];
      if (normalizedExact) return normalizedExact;
      return getModelPricing(normalized, source);
    }
  }
  // space-bunny family: the curated card is keyed `space-bunny`; the alias
  // entries (space-bunny-free, stealth/space-bunny-alpha) resolve to it
  // (curated alias, 2026-10-13).
  if (lower.includes("space-bunny")) return MODEL_PRICING["space-bunny"];
  if (lower.includes("fable-5-2-fast") || lower.includes("fable-5.2-fast")) return MODEL_PRICING["claude-fable-5-2-fast"];
  if (lower.includes("fable-5-2") || lower.includes("fable-5.2")) return MODEL_PRICING["claude-fable-5-2"];
  if (/fable-5[.-]1(?:$|[^0-9.])/.test(lower)) return MODEL_PRICING["claude-fable-5-1"];
  if (/fable-5[.-]1/.test(lower)) return ZERO_PRICING;
  if (lower.includes("fable")) return MODEL_PRICING["claude-fable-5"];
  // Mythos needles are version-bounded (upstream #1145): a trailing `.` is a
  // version continuation (5.2.1), not a decoration — it must not inherit 5.2;
  // Mythos 5 also rejects `-` so 5-1/5.2/5-20 never inherit its rate.
  if (/mythos-5[.-]2-fast(?:$|[^0-9.])/.test(lower)) return MODEL_PRICING["claude-mythos-5-2-fast"];
  if (/mythos-5[.-]2(?:$|[^0-9.])/.test(lower)) return MODEL_PRICING["claude-mythos-5-2"];
  if (/mythos-5[.-]1(?:$|[^0-9.])/.test(lower)) return MODEL_PRICING["claude-mythos-5-1"];
  if (/mythos-5(?:$|[^0-9.-])/.test(lower)) return MODEL_PRICING["claude-mythos-5"];
  // Opus fast mode bills at 2x the standard tier, so -fast matchers must
  // precede their standard version and generic fallbacks.
  if (/opus-5[.-]6-fast(?:$|[^0-9.])/.test(lower)) return MODEL_PRICING["claude-opus-5-6-fast"];
  if (/opus-5[.-]6(?:$|[^0-9.])/.test(lower)) return MODEL_PRICING["claude-opus-5-6"];
  if (/opus-5[.-]5-fast(?:$|[^0-9.])/.test(lower)) return MODEL_PRICING["claude-opus-5-5-fast"];
  if (/opus-5[.-]5(?:$|[^0-9.])/.test(lower)) return MODEL_PRICING["claude-opus-5-5"];
  if (/sonnet-5[.-]6(?:$|[^0-9.])/.test(lower)) return MODEL_PRICING["claude-sonnet-5-6"];
  if (/sonnet-5[.-]5(?:$|[^0-9.])/.test(lower)) return MODEL_PRICING["claude-sonnet-5-5"];
  if (/sonnet-5(?:$|[^0-9.-])/.test(lower)) return MODEL_PRICING["claude-sonnet-5"];
  if (lower.includes("opus-5-fast")) return MODEL_PRICING["claude-opus-5-fast"];
  if (lower.includes("opus-5")) return MODEL_PRICING["claude-opus-5"];
  if (lower.includes("opus")) return MODEL_PRICING["claude-opus-4-6"];
  if (/haiku-5[.-]5(?:$|[^0-9.])/.test(lower)) return MODEL_PRICING["claude-haiku-5-5"];
  if (lower.includes("haiku")) return MODEL_PRICING["claude-haiku-4-5-20251001"];
  if (lower.includes("sonnet")) return MODEL_PRICING["claude-sonnet-4-6"];
  // GPT-6.2 variants are exact-family only: Astra, Sol, Astra Law and the
  // documented Healthcare configurations. Unknown suffixes stay unpriced.
  const gpt62 = lower.trim().replace(/(\d+)-(\d+)/g, "$1.$2");
  if (/(?:^|\/)gpt-6\.2-/.test(gpt62)) {
    if (/(?:^|\/)gpt-6\.2-astra-law$/.test(gpt62)) return MODEL_PRICING["gpt-6.2-astra-law"];
    if (/(?:^|\/)gpt-6\.2-(?:astra|sol)-healthcare(?:-(?:xhigh|high|medium|low|minimal|priority))?(?:-fast)?$/.test(gpt62)) {
      return MODEL_PRICING[gpt62.includes("gpt-6.2-sol") ? "gpt-6.2-sol-healthcare" : "gpt-6.2-astra-healthcare"];
    }
    if (/(?:^|\/)gpt-6\.2-(?:astra|sol)(?:-(?:xhigh|high|medium|low|minimal|priority|ultrafast))?(?:-fast)?$/.test(gpt62)) {
      return MODEL_PRICING[gpt62.includes("gpt-6.2-sol") ? "gpt-6.2-sol" : "gpt-6.2-astra"];
    }
    return ZERO_PRICING;
  }
  if (lower.includes("gpt-6-astra") && !lower.includes("healthcare")) return MODEL_PRICING["gpt-6-astra"];
  if (lower.includes("gpt-6.1-sol") && !lower.includes("healthcare")) return MODEL_PRICING["gpt-6.1-sol"];
  if (lower.includes("gpt-6-sol") && !lower.includes("healthcare")) return MODEL_PRICING["gpt-6-sol"];
  if (lower.includes("gpt-6-cyber")) return MODEL_PRICING["gpt-6-cyber"];
  // The terra family carries reasoning-effort suffixes like sol/luna do; the
  // bare key alone would bill gpt-6.1-terra-high at $0 (2026-11-16).
  if (lower.includes("gpt-6.1-terra")) return MODEL_PRICING["gpt-6.1-terra"];
  // gpt-6-luna takes the same reasoning-effort and Fast suffixes; without
  // this line the decorated id resolves to no card and bills at $0 (2026-12-30).
  if (lower.includes("gpt-6-luna")) return MODEL_PRICING["gpt-6-luna"];
  // Prefixed/free-suffixed gemma spellings route to the same card the local
  // curated fuzzy entry uses (2026-11-16).
  if (lower.includes("gemma-4-26b-a4b-it")) return MODEL_PRICING["google/gemma-4-26b-a4b-it:free"];
  // gpt-5.6 tiers: sol/terra/luna carry reasoning-effort suffixes (solhigh,
  // etc.), so match by substring. Specific tiers precede the generic gpt-5.6
  // fallback (the public gpt-5.6 alias points to the flagship sol tier).
  if (lower.includes("gpt-5.6-sol")) return MODEL_PRICING["gpt-5.6-sol"];
  if (lower.includes("gpt-5.6-terra")) return MODEL_PRICING["gpt-5.6-terra"];
  if (lower.includes("gpt-5.6-luna")) return MODEL_PRICING["gpt-5.6-luna"];
  if (lower.includes("gpt-5.6")) return MODEL_PRICING["gpt-5.6-sol"];
  if (lower.includes("gpt-5.5-pro")) return MODEL_PRICING["gpt-5.5-pro"];
  if (lower.includes("gpt-5.4-nano")) return MODEL_PRICING["gpt-5.4-nano"];
  if (lower.includes("gpt-5.4-mini")) return MODEL_PRICING["gpt-5.4-mini"];
  if (lower.includes("gpt-5.4-pro")) return MODEL_PRICING["gpt-5.4-pro"];
  if (lower.includes("gpt-5.4")) return MODEL_PRICING["gpt-5.4"];
  if (lower.includes("gpt-5.5")) return MODEL_PRICING["gpt-5.5"];
  if (lower.includes("gpt-5-mini")) return MODEL_PRICING["gpt-5-mini"];
  if (lower.includes("gpt-5.3")) return MODEL_PRICING["gpt-5.3-codex"];
  if (lower.includes("gpt-5.2")) return MODEL_PRICING["gpt-5.2"];
  // -codex-mini variants (e.g. gpt-5.1-codex-mini-high) must resolve before
  // the broader gpt-5.1 matcher — the base codex rate is 5x the mini rate.
  if (lower.includes("gpt-5.1-codex-mini")) return MODEL_PRICING["gpt-5.1-codex-mini"];
  if (lower.includes("gpt-5.1")) return MODEL_PRICING["gpt-5.1-codex"];
  // Only the plain gpt-4.1 and its effort suffixes: 4.1-mini / 4.1-nano are
  // cheaper SKUs and must not inherit the flagship card.
  if (/(?:^|\/)gpt-4\.1-mini(?:-(?:high|low|medium|minimal))?$/.test(lower.trim())) return MODEL_PRICING["gpt-4.1-mini"];
  if (/(?:^|\/)gpt-4\.1-nano(?:-(?:high|low|medium|minimal))?$/.test(lower.trim())) return MODEL_PRICING["gpt-4.1-nano"];
  if (/(?:^|\/)gpt-4\.1(?:-(?:high|low|medium|minimal))?$/.test(lower.trim())) return MODEL_PRICING["gpt-4.1"];
  if (lower.includes("gpt-5")) return MODEL_PRICING["gpt-5"];
  // Standard Gemini 4 SKUs and their effort levels; other variants have
  // independent prices, including Carbon Cyber Permissive.
  if (lower.includes("gemini-4-argon") || lower.includes("gemini-4.argon") || lower.includes("orchestrator")) return MODEL_PRICING["gemini-4-argon"];
  const gemini4 = lower.trim().match(/(?:^|\/)gemini-4[.-](carbon|hydrogen|neon)(?:-(?:control|tiered))?(?:-(?:minimal|low|medium|high|xhigh))?$/);
  if (gemini4) return MODEL_PRICING[`gemini-4-${gemini4[1]}`];
  if (/(?:^|\/)(?:gemini-4[.-]helium|gemini-helium|gemini4helium)(?:-(?:control|tiered)(?:-(?:minimal|low|medium|high|xhigh))?|-(?:minimal|low|medium|high|xhigh)(?:-(?:control|tiered))?)?$/.test(lower.trim())) {
    return MODEL_PRICING["gemini-4-helium"];
  }
  if (/(?:^|\/)muse-wonder-1[.-]0(?:-(?:minimal|low|medium|high|xhigh|extra-high|max))?$/.test(lower)) return MODEL_PRICING["muse-wonder-1.0"];
  // gemini-3 pro tiers (gemini-3-pro, gemini-3.1-pro, -high, -customtools…)
  // must not fall through to the flash rate (4x undercount).
  if (lower.includes("gemini-3.6-flash")) return MODEL_PRICING["gemini-3.6-flash"];
  if (lower.includes("gemini-3.7-flash")) return MODEL_PRICING["gemini-3.7-flash"];
  if (lower.includes("gemini-3") && lower.includes("pro")) return MODEL_PRICING["gemini-3-pro-preview"];
  if (lower.includes("gemini-3")) return MODEL_PRICING["gemini-3-flash-preview"];
  if (lower.includes("gemini-2.5")) return MODEL_PRICING["gemini-2.5-pro"];
  if (lower.includes("minimax-m4-highspeed")) return MODEL_PRICING["minimax-m4-highspeed"];
  if (lower.includes("minimax-m4")) return MODEL_PRICING["minimax-m4"];
  if (lower.includes("minimax-m3")) return MODEL_PRICING["minimax-m3"];
  if (lower.includes("minimax-m2.7-highspeed")) return MODEL_PRICING["MiniMax-M2.7-highspeed"];
  if (lower.includes("minimax-m2.7")) return MODEL_PRICING["MiniMax-M2.7"];
  if (lower.includes("deepseek-v4.1-flash")) return MODEL_PRICING["deepseek-v4.1-flash"];
  if (lower.includes("deepseek-flash")) return MODEL_PRICING["deepseek-flash"];
  if (lower.includes("deepseek-v4-flash")) return MODEL_PRICING["deepseek-v4-flash"];
  if (lower.includes("deepseek-v4-pro")) return MODEL_PRICING["deepseek-v4-pro"];
  if (lower.includes("deepseek-reasoner")) return MODEL_PRICING["deepseek-reasoner"];
  if (lower.includes("deepseek-chat")) return MODEL_PRICING["deepseek-chat"];
  if (lower.includes("grok-5-beta-576k")) return MODEL_PRICING["grok-5-beta-576k"];
  if (/(?:^|\/)grok-5-beta(?:$|[-_.])/.test(lower.trim())) return MODEL_PRICING["grok-5-beta"];
  // Cursor Grok 4.7/4.6/4.5 Fast SKUs must precede the generic grok-4 matcher
  // (substring "grok-4" would otherwise bill Cursor Fast rows at xAI grok-4 rates).
  if (lower.includes("grok-4.7") && lower.includes("fast")) return MODEL_PRICING["cursor-grok-4.7-fast"];
  if (lower.includes("grok-4.7")) return MODEL_PRICING["cursor-grok-4.7"];
  if (lower.includes("grok-4.6") && lower.includes("fast")) return MODEL_PRICING["cursor-grok-4.6-fast"];
  if (lower.includes("grok-4.6")) return MODEL_PRICING["cursor-grok-4.6"];
  // 2026-10 unpriced sweep: China vendors and known-zero free routes
  // (curated-overrides.json documents rates and sources).
  if (lower.includes("sensenova-6.8-flash-lite")) return MODEL_PRICING["sensenova-6.8-flash-lite"];
  if (lower.includes("doubao-seed-2.1-turbo")) return MODEL_PRICING["doubao-seed-2.1-turbo"];
  if (lower.includes("seed-2.1-turbo")) return MODEL_PRICING["doubao-seed-2.1-turbo"];
  if (lower.includes("north-mini-code")) return MODEL_PRICING["north-mini-code-free"];
  if (lower === "openrouter/free") return MODEL_PRICING["openrouter/free"];
  if (lower.includes("grok-4.5") && lower.includes("fast")) return MODEL_PRICING["cursor-grok-4.5-fast"];
  if (lower.includes("grok-4.5")) return MODEL_PRICING["cursor-grok-4.5"];
  if (lower.includes("grok-build")) return MODEL_PRICING["grok-build"];
  if (lower.includes("grok-4-fast")) return MODEL_PRICING["grok-4-fast"];
  // grok-4-1-fast-* must precede the generic grok-4 matcher. Cloud rows may
  // carry a provider prefix or `-latest` suffix (e.g. xai/grok-4-1-fast-
  // non-reasoning-latest), and the substring "grok-4-fast" does NOT match
  // "grok-4-1-fast" (the "-1-" separates them). Without this specific match
  // these rows fall through to grok-4 and get billed at $3/$15 MTok instead
  // of the $0.20/$0.50 MTok fast-tier rate (15x / 30x overestimate).
  if (lower.includes("grok-4-1-fast")) return MODEL_PRICING["grok-4-1-fast-non-reasoning"];
  if (lower.includes("grok-4")) return MODEL_PRICING["grok-4"];
  if (lower.includes("kimi-k3.1-pro-highspeed") || lower.includes("k3.1-pro-highspeed") || lower.includes("k3.1pro-highspeed")) return MODEL_PRICING["kimi-k3.1-pro-highspeed"];
  if (lower.includes("kimi-k3.1-pro") || lower.includes("k3.1-pro") || lower.includes("k3.1pro")) return MODEL_PRICING["kimi-k3.1-pro"];
  if (lower.includes("kimi-k3.2-flash") || lower.includes("kimi-k3-2-flash")) return MODEL_PRICING["kimi-k3.2-flash"];
  if (lower.includes("kimi-k3")) return MODEL_PRICING["kimi-k3"];
  // Bare "k3" alias from Kimi Code (or provider-prefixed "*/k3"); the exact
  // key above only catches the unprefixed form.
  if (lower === "k3" || lower.endsWith("/k3")) return MODEL_PRICING["kimi-k3"];
  if (lower.includes("kimi-k2.7-code-highspeed")) return MODEL_PRICING["kimi-k2.7-code-highspeed"];
  if (lower.includes("kimi-k2.7-code")) return MODEL_PRICING["kimi-k2.7-code"];
  if (lower.includes("kimi-k2.6")) return MODEL_PRICING["kimi-k2.6"];
  if (lower.includes("kimi")) return MODEL_PRICING["kimi-k2.5"];
  // MiMo ordering: more specific suffixes first (mimo-v2.5-pro before
  // mimo-v2.5 which is a substring; the free tier is a distinct name).
  if (lower.includes("mimo-v2.6-pro-ultraspeed")) return MODEL_PRICING["mimo-v2.6-pro-ultraspeed"];
  if (lower.includes("mimo-v2.6-pro")) return MODEL_PRICING["mimo-v2.6-pro"];
  if (lower.includes("mimo-v2.6-flash-free")) return MODEL_PRICING["mimo-v2.6-flash-free"];
  if (lower.includes("mimo-v2.6-flash")) return MODEL_PRICING["mimo-v2.6-flash"];
  if (lower.includes("mimo-v2-pro-free")) return MODEL_PRICING["mimo-v2-pro-free"];
  if (lower.includes("mimo-v2.5-pro")) return MODEL_PRICING["mimo-v2.5-pro"];
  if (lower.includes("mimo-v2.5-free")) return MODEL_PRICING["mimo-v2.5-flash"];
  if (lower.includes("mimo-v2.5-flash")) return MODEL_PRICING["mimo-v2.5-flash"];
  if (lower.includes("mimo-v2.5")) return MODEL_PRICING["mimo-v2.5"];
  if (lower.includes("mimo-v2-flash")) return MODEL_PRICING["mimo-v2-flash"];
  // GLM ordering: more specific suffixes (-airx/-air/-x/-flash/-flashx/-turbo)
  // must precede the base matchers. glm-5.1 must precede glm-5 (substring).
  if (lower.includes("glm-4.5-airx")) return MODEL_PRICING["glm-4.5-airx"];
  if (lower.includes("glm-4.5-air")) return MODEL_PRICING["glm-4.5-air"];
  if (lower.includes("glm-4.5-x")) return MODEL_PRICING["glm-4.5-x"];
  if (lower.includes("glm-4.5-flash")) return MODEL_PRICING["glm-4.5-flash"];
  if (lower.includes("glm-4.5")) return MODEL_PRICING["glm-4.5"];
  if (lower.includes("glm-4.7-flashx")) return MODEL_PRICING["glm-4.7-flashx"];
  if (lower.includes("glm-4.7-flash")) return MODEL_PRICING["glm-4.7-flash"];
  if (lower.includes("glm-4.7")) return MODEL_PRICING["glm-4.7"];
  if (lower.includes("glm-4.6")) return MODEL_PRICING["glm-4.6"];
  // Z.ai's anonymous preview aliases (x-preview-f-free, Ox Alpha) are all
  // GLM-5.3-Flash behind the mask — Z.ai confirmed this on 2026-08-26. They
  // must precede the glm-5.3 matchers so the flash rate (not the flagship's)
  // applies.
  if (lower.includes("x-preview-f-free")) return MODEL_PRICING["glm-5.3-flash"];
  if (lower.includes("ox-alpha")) return MODEL_PRICING["glm-5.3-flash"];
  if (lower.includes("glm-5.4")) return MODEL_PRICING["glm-5.4"];
  if (lower.includes("glm-5.3-flashx")) return MODEL_PRICING["glm-5.3-flashx"];
  if (lower.includes("glm-5.3-flash")) return MODEL_PRICING["glm-5.3-flash"];
  if (lower.includes("glm-5.3")) return MODEL_PRICING["glm-5.3"];
  if (lower.includes("glm-5-turbo")) return MODEL_PRICING["glm-5-turbo"];
  if (lower.includes("glm-5.2")) return MODEL_PRICING["glm-5.2"];
  if (lower.includes("glm-5.1")) return MODEL_PRICING["glm-5.1"];
  if (lower.includes("glm-5")) return MODEL_PRICING["glm-5"];
  if (lower.includes("step-5-preview")) return MODEL_PRICING["step-5-preview"];
  if (lower.includes("step-5")) return MODEL_PRICING["step-5"];
  if (lower.includes("kiro")) return MODEL_PRICING["kiro-cli-agent"];
  if (lower.includes("hy3")) return MODEL_PRICING["hy3-preview-agent"];
  // qwen4-max is exact-SKU only: the bare id, dated snapshots, and retired
  // -preview alias share the standard card; other suffixes stay $0.
  if (/(?:^|\/)qwen4-max-preview$/.test(lower.trim())) return MODEL_PRICING["qwen4-max-preview"];
  if (/(?:^|\/)qwen4-max(?:-\d{4}-\d{2}-\d{2})?$/.test(lower.trim())) return MODEL_PRICING["qwen4-max"];
  if (/(?:^|\/)qwen4-max/.test(lower)) return ZERO_PRICING;
  if (/(?:^|\/)qwen3[.-]8-flash(?:-\d{4}-\d{2}-\d{2})?$/.test(lower.trim())) return MODEL_PRICING["qwen3.8-flash"];
  // Qwen3.7 family: Trae CN dash-spells the plus id (qwen-3.7-plus) and tags
  // the max snapshot as a preview; the flash SKU is its own rate (must not
  // inherit qwen3.8-flash — pinned as a distinct SKU by edge-pricing-parity).
  // The undated max spelling (2026-08-17 rows) is the same 05-20 snapshot SKU.
  if (lower.includes("qwen3.7-max")) return MODEL_PRICING["qwen3.7-max-2026-05-20"];
  if (lower.includes("qwen-3.7-plus") || lower.includes("qwen3.7-plus")) return MODEL_PRICING["qwen3.7-plus"];
  if (lower.includes("qwen3.7-flash")) return MODEL_PRICING["qwen3.7-flash"];
  if (lower.includes("xing4")) return MODEL_PRICING["xing4.1-preview"];
  if (lower.includes("hy4-flash") || lower.includes("hy4.1-flash")) return MODEL_PRICING["hy4-flash"];
  if (/(?:^|\/)hy4(?:-free|-agent)?$/.test(lower.trim())) {
    const hy4Key = lower.trim().endsWith("-agent") ? "hy4-agent" : lower.trim().endsWith("-free") ? "hy4-free" : "hy4";
    return MODEL_PRICING[hy4Key];
  }
  if (lower.includes("hy4-preview")) return MODEL_PRICING["hy4-preview"];
  if (lower.includes("hy4")) return MODEL_PRICING["hy4"];
  if (lower.includes("composer-2.5") && lower.includes("fast")) return MODEL_PRICING["composer-2.5-fast"];
  if (lower.includes("composer-2.5")) return MODEL_PRICING["composer-2.5"];
  if (lower.includes("composer-2-fast")) return MODEL_PRICING["composer-2-fast"];
  if (lower.includes("composer-2")) return MODEL_PRICING["composer-2"];
  if (lower.includes("composer-1.5")) return MODEL_PRICING["composer-1.5"];
  if (lower.includes("composer")) return MODEL_PRICING["composer-1"];
  if (lower.includes("fugu")) return MODEL_PRICING["sakana/fugu-ultra"];
  if (lower.includes("longcat-2.5")) return MODEL_PRICING["longcat-2.5"];
  if (lower.includes("longcat")) return MODEL_PRICING["longcat-2.0"];
  // StepFun ordering: dated snapshots (step-3.5-flash-2603) hit the specific
  // matchers; bare "stepfun" (e.g. openrouter stepfun/…) falls back to 3.7.
  if (lower.includes("step-3.7-flash")) return MODEL_PRICING["step-3.7-flash"];
  if (lower.includes("step-3.5-flash")) return MODEL_PRICING["step-3.5-flash"];
  if (lower.includes("stepfun")) return MODEL_PRICING["step-3.7-flash"];
  if (lower.includes("arka-1.3-max") || /(?:^|\/)arka$/.test(lower.trim())) return MODEL_PRICING["arka-1.3-max"];
  if (lower.includes("arka-1.2-max") || /(?:^|\/)arka-1[.-]2$/.test(lower.trim())) return MODEL_PRICING["arka-1.2-max"];
  if (lower === "auto") return sourceKey === "cursor" ? MODEL_PRICING["composer-1"] : ZERO_PRICING;
  return ZERO_PRICING;
}

function getRowPricing(row: { model?: string; source?: string; hour_start?: string; pricing_tier?: string; bucket?: string; pricing_day?: string }) {
  const pricing = applyDatedPricing(getModelPricing(row.model || "", row.source), row.model || "", row);
  // Every Qoder international row is credits-derived: the edition records no
  // token counts, so the figures on its rows are money divided by the reference
  // model's blended rate. Price them at that rate whatever router name the row
  // carries, or a label no price table knows shows no cost. Mirrors
  // getRowPricing in src/lib/pricing/index.js, and must precede the DeepSeek
  // time-of-use branch below — a "DeepSeek-Flash（积分）" label is not a DeepSeek
  // API row, so halving it at off-peak bills the same credits differently per
  // hour (the account view ran $0.348 where this machine bills $0.485).
  if ((row.source || "").toLowerCase() === "qoder") {
    const reference = getModelPricing("qwen3.8-flash");
    if (reference && (reference.input || reference.output)) return reference;
  }
  if (["acode", "astudio"].includes((row.source || "").toLowerCase())) return pricing;
  // Trae CN underscore-spells the deepseek ids (deepseek_v4_pro); fold the
  // separator before the family check so those rows reach the time-of-use
  // discount, mirroring isDeepSeekTimePricedModel in src/lib/pricing/index.js.
  const lower = String(row.model || "").toLowerCase().replace(/_/g, "-");
  if (
    !lower.includes("deepseek-v4-flash") &&
    !lower.includes("deepseek-v4.1-flash") &&
    !lower.includes("deepseek-flash") &&
    !lower.includes("deepseek-v4-pro")
  ) return pricing;
  let offPeak = row.pricing_tier === "off_peak";
  if (!row.pricing_tier && row.hour_start) {
    const timestamp = Date.parse(row.hour_start);
    if (Number.isFinite(timestamp)) {
      const hour = new Date(timestamp).getUTCHours();
      offPeak = !((hour >= 1 && hour < 4) || (hour >= 6 && hour < 10));
      // From 00:00 Beijing time on 2026-08-23 (2026-08-22T16:00Z) DeepSeek bills
      // whole Beijing weekends off-peak, peak hours included. That weekend runs
      // 16:00Z Friday to 16:00Z Sunday, so the +08:00 shift before getUTCDay()
      // is what puts both edges in the right place; reading the weekday off the
      // raw instant marks a different 48 hours. China has had no daylight saving
      // since 1991. https://api-docs.deepseek.com/quick_start/pricing/
      if (timestamp >= Date.UTC(2026, 7, 22, 16, 0, 0)) {
        const beijingDay = new Date(timestamp + 8 * 60 * 60 * 1000).getUTCDay();
        if (beijingDay === 0 || beijingDay === 6) offPeak = true;
      }
    }
  }
  if (!offPeak) return pricing;
  return { input: pricing.input * 0.5, output: pricing.output * 0.5, cache_read: pricing.cache_read * 0.5, cache_write: (pricing.cache_write || 0) * 0.5 };
}

function computeRowCost(row: HourlyRow): number {
  // LM Studio developer-server and LM Link traffic is local inference. Its
  // logs do not represent Bionic Secure Cloud billing.
  if (row.source === "lmstudio") return 0;
  // Pi's GitHub Copilot provider is subscription-backed. Keep its token
  // counts, but do not reprice the recorded Claude model as Anthropic API use.
  if (row.source === "pi-github-copilot" || row.source === "pi-copilot" || row.source === "prime-agent-github-copilot" || row.source === "prime-agent-copilot") return 0;
  const reportedCost = Number(row.total_cost_usd);
  // TT-OAI-V5: OpenAI official-supplement rows already carry this machine's
  // estimated model value; the official ledger reports only a daily token
  // total, so there is no local rate to recompute from. Folded here only: the
  // authoritative-reported coverage gates keep their original membership, so a
  // component-less supplement row never trips them.
  if (
    (SOURCES_WITH_AUTHORITATIVE_COST.has(row.source) || row.source === "openai" || (row.source === "cursor" && /^grok-bot-/i.test(String(row.model || "")))) &&
    Number.isFinite(reportedCost) &&
    reportedCost > 0
  ) return reportedCost;
  // WorkBuddy's auto-router logs model="auto"; price it as its default Hunyuan
  // model (hy3-preview-agent) so it isn't billed as Cursor's composer-1. Mirrors
  // normalizeWorkbuddyModel in src/lib/pricing/matcher.js.
  const rawModel = String(row.model || "").trim();
  const unslothUnpriced =
    row.source === "unsloth" && /^(local|unpriced)\//i.test(rawModel);
  const modelForPricing = unslothUnpriced
    ? "__tokentracker_unpriced_unsloth_model__"
    : row.source === "workbuddy" && rawModel.toLowerCase() === "auto"
      ? "hy3-preview-agent"
      : rawModel;
  const p = getRowPricing({ ...row, model: modelForPricing });
  // For Codex-family rollouts, `output_tokens` already includes any reasoning
  // tokens (OpenAI API convention), so `reasoning_output_tokens * output_rate`
  // would double-charge the reasoning slice. Kept explicit for other sources
  // where reasoning is NOT guaranteed to be folded into output_tokens.
  // Must stay in lockstep with src/lib/pricing/index.js:computeRowCost.
  const reasoningIncludedInOutput =
    row.source === "codex" || row.source === "trae-cn" || row.source === "autoclaw" || row.source === "cola" || row.source === "acode" || row.source === "astudio" || row.source === "every-code" ||
    row.source === "cline" || row.source === "omo" || row.source === "muse";
  const reasoningCost = reasoningIncludedInOutput
    ? 0
    : (row.reasoning_output_tokens || 0) * (p.output || 0);
  return (
    ((row.input_tokens || 0) * (p.input || 0) +
      (row.output_tokens || 0) * (p.output || 0) +
      (row.cached_input_tokens || 0) * (p.cache_read || 0) +
      (row.cache_creation_input_tokens || 0) * (p.cache_write || 0) +
      reasoningCost) /
    1_000_000
  );
}


/** source -> snapshot column name */
function normalizeLeaderboardSource(raw: unknown): string {
  const s = String(raw || "").trim().toLowerCase();
  if (s === "trae_cn") return "trae-cn";
  if (s === "qoder_cn") return "qoder-cn";
  if (s === "workbuddy_ai") return "workbuddy-ai";
  return s;
}

const SOURCE_COLUMN_MAP: Record<string, string> = {
  codex: "gpt_tokens",
  openai: "gpt_tokens",
  claude: "claude_tokens",
  gemini: "gemini_tokens",
  cursor: "cursor_tokens",
  opencode: "opencode_tokens",
  openclaw: "openclaw_tokens",
  hermes: "hermes_tokens",
  kiro: "kiro_tokens",
  copilot: "copilot_tokens",
  "pi-github-copilot": "copilot_tokens",
  "pi-copilot": "copilot_tokens",
  "pi-anthropic": "claude_tokens",
  kimi: "kimi_tokens",
  // This fork's own tool set (same mapping as the self-host writer in
  // scripts/self-host/local-backend.cjs — keep the two in sync).
  zcode: "zcode_tokens",
  dsh: "dsh_tokens",
  "trae-cn": "trae_cn_tokens",
  workbuddy: "workbuddy_tokens",
  "workbuddy-ai": "workbuddy_ai_tokens",
  antigravity: "antigravity_tokens",
  qoder: "qoder_tokens",
  "qoder-cn": "qoder_cn_tokens",
  codearts: "codearts_tokens",
  agent2api: "agent2api_tokens",
};

// ── W5: TRAE cache-evidence fold at canonical pricing components ─────
// Mirrors src/lib/local-api.js:foldTraeRowCost and the account Edge copies.
// Keep the 50% measured-coverage gate: folding an already-measured row
// double-discounts the best-reported data.
interface TraeEditionEvidence {
  byModel: Record<string, { hits: number; volume: number }>;
  recognizedRate: number;
}
type TraeEvidenceState = Record<string, TraeEditionEvidence>;

function foldTraeRowCost(row: HourlyRow, cost: number, evidence: TraeEvidenceState | undefined): number {
  const source = String(row?.source || "").toLowerCase();
  if (source !== "trae" && source !== "trae-cn") return cost;
  // 合同 §3：NULL 视为「未测量」，不是「已测满」。旧写法在此提前返回，
  // 使未上报缓存的 TRAE 行一次都没折价（2026-12-22 生产事故口径）。
  const model = String(row?.model || "");
  const inputSide = (Number(row?.input_tokens) || 0)
    + (Number(row?.cached_input_tokens) || 0)
    + (Number(row?.cache_creation_input_tokens) || 0);
  if (!(inputSide > 0)) return cost;
  const observed = row?.cache_observed_input_tokens == null
    ? 0
    : Math.max(0, Number(row.cache_observed_input_tokens) || 0);
  const coverage = Math.min(observed / inputSide, 1);
  if (coverage >= 0.5) return cost;
  const unmeasured = Math.min(inputSide - observed, Number(row?.input_tokens) || 0);
  if (!(unmeasured > 0)) return cost;
  const h = resolveTraeHitRate(row, evidence);
  if (!(h > 0)) return cost;
  const pricing = getRowPricing({ model, source: row.source, pricing_tier: row.pricing_tier });
  const inputRate = Number(pricing?.input);
  const cacheRate = Number(pricing?.cache_read);
  if (!(inputRate > 0) || !Number.isFinite(cacheRate) || cacheRate < 0) return cost;
  const discount = Math.min(cacheRate / inputRate, 1);
  const fresh = Number(row?.input_tokens) || 0;
  if (!(fresh > 0)) return cost;
  const costWithoutInput = computeRowCost({ ...row, input_tokens: 0 });
  const inputLegCost = cost - costWithoutInput;
  if (!(inputLegCost > 0)) return cost;
  const unmeasuredCost = inputLegCost * (unmeasured / fresh);
  const foldFactor = (1 - h) + h * discount;
  return cost - unmeasuredCost + unmeasuredCost * foldFactor;
}


function foldTraeComponentCost(
  row: HourlyRow,
  cost: number,
  evidence: TraeEvidenceState | undefined,
  eligibleFoldInputTokens: number,
): number {
  const source = String(row?.source || "").toLowerCase();
  if (source !== "trae" && source !== "trae-cn") return cost;
  const eligible = Math.max(0, Number(eligibleFoldInputTokens) || 0);
  if (!(eligible > 0)) return cost;
  const model = String(row?.model || "");
  const h = resolveTraeHitRate(row, evidence);
  if (!(h > 0)) return cost;
  const pricing = getRowPricing({ model, source: row.source, pricing_tier: row.pricing_tier });
  const inputRate = Number(pricing?.input);
  const cacheRate = Number(pricing?.cache_read);
  if (!(inputRate > 0) || !Number.isFinite(cacheRate) || cacheRate < 0) return cost;
  const discount = Math.min(cacheRate / inputRate, 1);
  const fresh = Number(row?.input_tokens) || 0;
  if (!(fresh > 0)) return cost;
  const costWithoutInput = computeRowCost({ ...row, input_tokens: 0 });
  const inputLegCost = cost - costWithoutInput;
  if (!(inputLegCost > 0)) return cost;
  const unmeasuredCost = inputLegCost * Math.min(eligible / fresh, 1);
  const foldFactor = (1 - h) + h * discount;
  return cost - unmeasuredCost + unmeasuredCost * foldFactor;
}

interface ComponentCoverage {
  cost: number;
  total_tokens: number;
  input_tokens: number;
  output_tokens: number;
  cached_input_tokens: number;
  cache_creation_input_tokens: number;
  reasoning_output_tokens: number;
}

function emptyCoverage(): ComponentCoverage {
  return {
    cost: 0, total_tokens: 0, input_tokens: 0, output_tokens: 0,
    cached_input_tokens: 0, cache_creation_input_tokens: 0, reasoning_output_tokens: 0,
  };
}

function addCoverage(target: ComponentCoverage, row: Record<string, any>, cost: number) {
  target.cost += cost;
  for (const key of ["total_tokens", "input_tokens", "output_tokens", "cached_input_tokens", "cache_creation_input_tokens", "reasoning_output_tokens"] as const) {
    target[key] += Number(row[key]) || 0;
  }
}

function coverageMatches(row: HourlyRow, coverage: ComponentCoverage): boolean {
  for (const key of ["total_tokens", "input_tokens", "output_tokens", "cached_input_tokens", "cache_creation_input_tokens", "reasoning_output_tokens"] as const) {
    if ((Number((row as any)[key]) || 0) !== Number(coverage[key] || 0)) return false;
  }
  return true;
}

function rowHasPositiveTokens(row: HourlyRow): boolean {
  for (const key of ["total_tokens", "input_tokens", "output_tokens", "cached_input_tokens", "cache_creation_input_tokens", "reasoning_output_tokens"] as const) {
    if ((Number((row as any)[key]) || 0) > 0) return true;
  }
  return false;
}

function reportedCoverageMatches(row: HourlyRow, entry: ReportedCostRow): boolean {
  if ((Number(entry.reported_cost_usd) || 0) < 0) return false;
  for (const key of ["total_tokens", "input_tokens", "output_tokens", "cached_input_tokens", "cache_creation_input_tokens", "reasoning_output_tokens"] as const) {
    const rep = Number((entry as any)[`reported_${key}`]) || 0;
    const unrep = Number((entry as any)[`unreported_${key}`]) || 0;
    if (rep < 0 || unrep < 0) return false;
    if (rep + unrep !== (Number((row as any)[key]) || 0)) return false;
  }
  return true;
}

function buildEvidenceState(rows: Array<{ user_id: string; edition: string; model: string; hits: number; volume: number }>): Map<string, TraeEvidenceState> {
  const byUser = new Map<string, TraeEvidenceState>();
  for (const row of rows) {
    let state = byUser.get(row.user_id);
    if (!state) {
      state = { trae: { byModel: {}, recognizedRate: 0 }, "trae-cn": { byModel: {}, recognizedRate: 0 } };
      byUser.set(row.user_id, state);
    }
    if (row.edition !== "trae" && row.edition !== "trae-cn") continue;
    state[row.edition].byModel[row.model] = { hits: Number(row.hits) || 0, volume: Number(row.volume) || 0 };
  }
  for (const state of byUser.values()) {
    for (const edition of ["trae", "trae-cn"] as const) {
      const rates = Object.values(state[edition].byModel)
        .filter((x) => x.volume > 0)
        .map((x) => Math.min(Math.max(x.hits / x.volume, 0), 1))
        .sort((a, b) => a - b);
      if (rates.length) {
        const mid = Math.floor(rates.length / 2);
        state[edition].recognizedRate = rates.length % 2
          ? rates[mid]
          : (rates[mid - 1] + rates[mid]) / 2;
      }
    }
  }
  return byUser;
}

// ── W5 缓存命中率兜底链（站主裁定 2026-12-22） ───────────────────────
// TRAE 是积分制来源，绝大多数行不上报缓存：cache_observed_input_tokens 全 NULL。
// 若按 0 缓存顶格牌价计价，会把「包月积分额度」算成天价账单（生产事故 ¥1,242）。
// 兜底口径（从好到差，取第一个可用）：
//   1) 本用户本模型的实测命中率（加速度器上报的真实 hits/volume）
//   2) 本用户本版型的中位命中率（按模型逐个取率后取中位数，至少 50%）
//   3) coding agent 社区常态中位数 90%（TraceLab trace 加权 prefix 命中 95.7%；
//      68 组 agent×model 中 61 组 ≥90%；Copilot 生产 trace 90%）
// 注意：官方牌价里的 cache_read/input 只是价格比（kimi-k3.1-pro = 0.1），
// 只能用来折算缓存那部分的价格，不能当命中率（否则只降 9%，站主已否决）。
const COMMUNITY_CACHE_HIT_RATE_FALLBACK = 0.9;

function resolveTraeHitRate(row: HourlyRow, evidence: TraeEvidenceState | undefined): number {
  const source = String(row?.source || "").toLowerCase();
  if (source !== "trae" && source !== "trae-cn") return 0;
  const editionState = evidence?.[source];
  const model = String(row?.model || "");
  const modelKey = model.toLowerCase().replace(/_/g, "-");
  const acc = editionState?.byModel?.[model]
    || editionState?.byModel?.[modelKey]
    || Object.entries(editionState?.byModel || {}).find(([k]) => k.toLowerCase().replace(/_/g, "-") === modelKey)?.[1];
  // 1) 本用户本模型实测（真实证据）
  if (acc && acc.volume > 0) {
    const measured = Math.min(Math.max(acc.hits / acc.volume, 0), 1);
    if (measured > 0) return measured;
  }
  // 2) 无本模型证据 → 社区常态中位数（两级口径，站主裁定 2026-12-22）
  return COMMUNITY_CACHE_HIT_RATE_FALLBACK;
}

async function fetchReportedCosts(
  client: any,
  period: string,
  rangeStart: string,
  rangeEnd: string,
): Promise<ReportedCostRow[]> {
  const rows: ReportedCostRow[] = [];
  if (period === "total") {
    for (let shardIndex = 0; shardIndex < TOTAL_USER_SHARDS.length; shardIndex += 2) {
      const batch = await Promise.all(
        TOTAL_USER_SHARDS.slice(shardIndex, shardIndex + 2).map(({ from, to }) =>
          client.database.rpc("leaderboard_reported_cost_components", {
            p_from: rangeStart, p_to: rangeEnd, p_user_from: from, p_user_to: to,
          })),
      );
      const failed = batch.find((x: any) => x.error);
      if (failed?.error) throw new Error(failed.error.message);
      for (const result of batch) if (Array.isArray(result.data)) rows.push(...result.data);
    }
  } else {
    const result = await client.database.rpc("leaderboard_reported_cost_components", {
      p_from: rangeStart, p_to: rangeEnd,
    });
    if (result.error) throw new Error(result.error.message);
    if (Array.isArray(result.data)) rows.push(...result.data);
  }
  return rows;
}

async function fetchTraeEvidence(
  client: { database: { from: (table: string) => any } },
  userIds: string[],
): Promise<Map<string, TraeEvidenceState>> {
  const rows = await readTraeEvidenceRowsForUsers(client as any, userIds);
  return buildEvidenceState(rows);
}

function pricingComponentKeys(row: { user_id: string; source: string; model: string; pricing_tier?: string | null }, deviceId?: string) {
  const tier = row.pricing_tier ?? "";
  return {
    account: `${row.user_id}|${row.source}|${row.model}|${tier}`,
    device: deviceId ? `${row.user_id}|${deviceId}|${row.source}|${row.model}|${tier}` : null,
  };
}

function buildReportedCostMaps(rows: ReportedCostRow[]) {
  const account = new Map<string, ReportedCostRow>();
  const device = new Map<string, ReportedCostRow>();
  const sumColumns = [
    "reported_total_tokens", "reported_input_tokens", "reported_output_tokens",
    "reported_cached_input_tokens", "reported_cache_creation_input_tokens",
    "reported_reasoning_output_tokens",
    "unreported_total_tokens", "unreported_input_tokens", "unreported_output_tokens",
    "unreported_cached_input_tokens", "unreported_cache_creation_input_tokens",
    "unreported_reasoning_output_tokens",
  ] as const;
  for (const row of rows as any[]) {
    const keys = pricingComponentKeys(row, row.device_id || undefined);
    const existing = account.get(keys.account);
    if (!existing) account.set(keys.account, { ...row });
    else {
      existing.reported_cost_usd = Number(existing.reported_cost_usd || 0) + Number(row.reported_cost_usd || 0);
      for (const column of sumColumns) {
        (existing as any)[column] = Number(existing[column] || 0) + Number(row[column] || 0);
      }
    }
    if (keys.device) {
      const deviceExisting = device.get(keys.device);
      if (!deviceExisting) device.set(keys.device, { ...row });
      else {
        deviceExisting.reported_cost_usd = Number(deviceExisting.reported_cost_usd || 0) + Number(row.reported_cost_usd || 0);
        for (const column of sumColumns) {
          (deviceExisting as any)[column] = Number(deviceExisting[column] || 0) + Number(row[column] || 0);
        }
      }
    }
  }
  return { account, device };
}

function buildComponentCostMaps(
  components: Array<Record<string, any>>,
  evidenceByUser: Map<string, TraeEvidenceState>,
) {
  const account = new Map<string, ComponentCoverage>();
  const device = new Map<string, ComponentCoverage>();
  for (const c of components) {
    const evidence = evidenceByUser.get(String(c.user_id));
    const cost = foldTraeComponentCost(
      c as HourlyRow,
      computeRowCost(c as HourlyRow),
      evidence,
      Number(c.eligible_fold_input_tokens) || 0,
    );
    const keys = pricingComponentKeys(c as any, c.device_id || undefined);
    let a = account.get(keys.account);
    if (!a) { a = emptyCoverage(); account.set(keys.account, a); }
    addCoverage(a, c, cost);
    if (keys.device) {
      let d = device.get(keys.device);
      if (!d) { d = emptyCoverage(); device.set(keys.device, d); }
      addCoverage(d, c, cost);
    }
  }
  return { account, device };
}

interface DateRange {
  from_day: string;
  to_day: string;
}

// The leaderboard wires fold every day away before the edge sees a row, so a
// snapshot window is priced at the dated-price step in force for its first day
// only when the whole window sits inside one step. A window that straddles a
// boundary keeps the base (pre-change) price rather than repricing days that
// were already billed — total is therefore anchored only once it no longer
// overlaps the boundary window (still the base rate for pre-boundary days).
function leaderboardPricingDay(fromDay: string, toDay: string): string {
  for (const steps of Object.values(DATED_PRICING)) {
    for (const step of steps) {
      if (step.effective_from > fromDay && step.effective_from <= toDay) return "";
    }
  }
  return fromDay;
}

// Boundaries that fall inside a window (fromDay, toDay]. A window that crosses
// one is priced at its base rate as a whole by leaderboardPricingDay, so the
// usage on/after each boundary is fetched separately (dated-priced models
// only) and its price step delta is added on top of the base estimate.
function datedWindowBoundaries(fromDay: string, toDay: string): string[] {
  const days = new Set<string>();
  for (const steps of Object.values(DATED_PRICING)) {
    for (const step of steps) {
      if (step.effective_from > fromDay && step.effective_from <= toDay) days.add(step.effective_from);
    }
  }
  return [...days].sort();
}

// Model-name substrings the database prefilter matches (it re-filters nothing:
// the edge re-checks each returned row with datedPricingKey).
function datedModelPatterns(): string[] {
  const patterns = new Set<string>();
  for (const key of Object.keys(DATED_PRICING)) {
    patterns.add(key);
    // datedPricingKey() folds digit-dash names (gemini-3-8-flash) onto the
    // dotted key, so the SQL substring prefilter must accept that spelling too.
    const dashed = key.replace(/(\d+)\.(\d+)/g, "$1-$2");
    if (dashed !== key) patterns.add(dashed);
  }
  return [...patterns];
}

// TRAE and authoritative-supplement rows are priced from their pricing
// components, not from list prices on tokens; the dated step delta only
// applies to the estimate-priced rows the edge computes itself.
function rowUsesDatedEstimate(row: { source?: string; model?: string }): boolean {
  const src = normalizeLeaderboardSource(row.source || "");
  if (src === "trae" || src === "trae-cn") return false;
  if (SOURCES_WITH_AUTHORITATIVE_COST.has(src)) return false;
  if (SUPPLEMENT_COST_SOURCES.has(src)) return false;
  return datedPricingKey(row.model || "") !== "";
}

function datedStepDelta(row: HourlyRow, day: string, previousDay: string): number {
  return computeRowCost({ ...row, pricing_day: day }) - computeRowCost({ ...row, pricing_day: previousDay });
}

async function fetchDatedUsageSince(
  client: any,
  sinceStart: string,
  rangeEnd: string,
  patterns: string[],
): Promise<HourlyRow[]> {
  if (!patterns.length) return [];
  const result = await client.database.rpc("leaderboard_usage_compact_dated_since", {
    p_from: sinceStart, p_to: rangeEnd, p_model_patterns: patterns,
  });
  if (result.error) throw new Error(result.error.message);
  return decodeCompactLeaderboardUsage(result.data as CompactLeaderboardUsage);
}

async function fetchDatedDeviceUsageSince(
  client: any,
  period: string,
  sinceStart: string,
  rangeEnd: string,
  patterns: string[],
): Promise<DeviceUsageRow[]> {
  if (!patterns.length) return [];
  const rows: DeviceUsageRow[] = [];
  if (period === "total") {
    for (let shardIndex = 0; shardIndex < TOTAL_USER_SHARDS.length; shardIndex += 2) {
      const batch = await Promise.all(
        TOTAL_USER_SHARDS.slice(shardIndex, shardIndex + 2).map(({ from, to }) =>
          client.database.rpc("leaderboard_usage_compact_by_device_dated_since", {
            p_from: sinceStart, p_to: rangeEnd, p_model_patterns: patterns,
            p_user_from: from, p_user_to: to,
          }),
        ),
      );
      const failed = batch.find((x) => x.error);
      if (failed?.error) throw new Error(failed.error.message);
      for (const result of batch) {
        rows.push(...decodeCompactLeaderboardUsageByDevice(result.data as DeviceCompactUsage));
      }
    }
    return rows;
  }
  const result = await client.database.rpc("leaderboard_usage_compact_by_device_dated_since", {
    p_from: sinceStart, p_to: rangeEnd, p_model_patterns: patterns,
  });
  if (result.error) throw new Error(result.error.message);
  rows.push(...decodeCompactLeaderboardUsageByDevice(result.data as DeviceCompactUsage));
  return rows;
}

interface DatedSurcharge {
  account: Map<string, number>;
  device: Map<string, number>;
}

// Sums the dated price-step delta for every model token that falls on/after a
// boundary inside the window. Rows are fetched once per boundary (from the
// boundary to the window end); each boundary applies price(day) -
// price(previous step) to that slice, so tokens after several steps
// telescope to price(latest) - base. Returns empty maps (no RPC) when the
// window does not cross a boundary.
async function fetchDatedSurcharges(
  client: any,
  period: string,
  fromDay: string,
  rangeEnd: string,
  boundaries: string[],
): Promise<DatedSurcharge> {
  const account = new Map<string, number>();
  const device = new Map<string, number>();
  const patterns = datedModelPatterns();
  if (!boundaries.length || !patterns.length) return { account, device };
  let previousDay = fromDay;
  for (const boundary of boundaries) {
    const sinceStart = `${boundary}T00:00:00Z`;
    const rows = await fetchDatedUsageSince(client, sinceStart, rangeEnd, patterns);
    for (const row of rows) {
      if (!rowUsesDatedEstimate(row)) continue;
      const delta = datedStepDelta(row, boundary, previousDay);
      if (!Number.isFinite(delta) || delta === 0) continue;
      account.set(row.user_id, (account.get(row.user_id) || 0) + delta);
    }
    const deviceRows = await fetchDatedDeviceUsageSince(client, period, sinceStart, rangeEnd, patterns);
    for (const row of deviceRows) {
      if (!rowUsesDatedEstimate(row)) continue;
      const delta = datedStepDelta(row, boundary, previousDay);
      if (!Number.isFinite(delta) || delta === 0) continue;
      const key = `${row.user_id}|${row.device_id}`;
      device.set(key, (device.get(key) || 0) + delta);
    }
    previousDay = boundary;
  }
  return { account, device };
}

function computeDateRange(period: Period): DateRange {
  const now = new Date();
  if (period === "week") {
    // ISO 8601 Monday-start week (matches dashboard/src/lib/date-range.ts:67
    // `period === "week"` branch, so cloud leaderboard rank and the
    // dashboard's own "Week" tab cover the same 7 days. Previously this used
    // Sunday-start which made leaderboard's week off-by-one vs the dashboard
    // and confused users comparing the two numbers.
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    const offset = (d.getUTCDay() + 6) % 7; // days since Monday (Mon=0..Sun=6)
    d.setUTCDate(d.getUTCDate() - offset); // Monday
    const from_day = d.toISOString().slice(0, 10);
    d.setUTCDate(d.getUTCDate() + 6); // Sunday
    const to_day = d.toISOString().slice(0, 10);
    return { from_day, to_day };
  }
  if (period === "month") {
    const from_day = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}-01`;
    const to_day = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0))
      .toISOString()
      .slice(0, 10);
    return { from_day, to_day };
  }
  // total — full lifetime. `from_day` is a static epoch sentinel so snapshot
  // rows always have identical (period, from_day, to_day) and upsert cleanly.
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  return { from_day: "1970-01-01", to_day: end.toISOString().slice(0, 10) };
}

interface HourlyRow {
  user_id: string;
  source: string;
  model: string;
  hour_start?: string;
  total_tokens: number;
  input_tokens: number;
  output_tokens: number;
  cached_input_tokens: number;
  cache_creation_input_tokens: number;
  reasoning_output_tokens: number;
  total_cost_usd?: number | null;
  pricing_tier?: string;
  // Window-level anchor for dated prices (see leaderboardPricingDay).
  pricing_day?: string;
}

interface CompactLeaderboardUsage {
  format: string;
  user_ids: string[];
  sources: string[];
  model_names: string[];
  pricing_tiers: (string | null)[];
  rows: [number, number, number, number, number, number, number, number, number, number, number | null][];
}

// The database keeps every original token column and pricing dimension. Expand
// the internal wire format before the existing aggregation and pricing loop.
function decodeCompactLeaderboardUsage(payload: CompactLeaderboardUsage): HourlyRow[] {
  if (payload?.format !== "leaderboard-usage-v1"
    || !Array.isArray(payload.user_ids) || !Array.isArray(payload.sources)
    || !Array.isArray(payload.model_names) || !Array.isArray(payload.pricing_tiers)
    || !Array.isArray(payload.rows)) {
    throw new Error("Invalid compact leaderboard payload");
  }
  const dimensions = [payload.user_ids, payload.sources, payload.model_names, payload.pricing_tiers];
  return payload.rows.map((row) => {
    if (!Array.isArray(row) || row.length !== 11
      || [row[0], row[1], row[2], row[3]].some((index, dim) => !Number.isInteger(index)
        || index < 0 || index >= dimensions[dim].length)) {
      throw new Error("Invalid compact leaderboard row");
    }
    const pricingTier = payload.pricing_tiers[row[3]];
    return {
      user_id: payload.user_ids[row[0]],
      source: payload.sources[row[1]],
      model: payload.model_names[row[2]],
      total_tokens: row[4],
      input_tokens: row[5],
      output_tokens: row[6],
      cached_input_tokens: row[7],
      cache_creation_input_tokens: row[8],
      reasoning_output_tokens: row[9],
      ...(pricingTier != null ? { pricing_tier: pricingTier } : {}),
      ...(row[10] != null ? { total_cost_usd: row[10] } : {}),
    };
  });
}

interface UserAgg {
  gpt_tokens: number;
  claude_tokens: number;
  gemini_tokens: number;
  cursor_tokens: number;
  opencode_tokens: number;
  openclaw_tokens: number;
  hermes_tokens: number;
  kiro_tokens: number;
  copilot_tokens: number;
  kimi_tokens: number;
  zcode_tokens: number;
  dsh_tokens: number;
  trae_cn_tokens: number;
  workbuddy_tokens: number;
  workbuddy_ai_tokens: number;
  antigravity_tokens: number;
  qoder_tokens: number;
  qoder_cn_tokens: number;
  codearts_tokens: number;
  agent2api_tokens: number;
  other_tokens: number;
  total_tokens: number;
  estimated_cost_usd: number;
}

function newUserAgg(): UserAgg {
  return {
    gpt_tokens: 0,
    claude_tokens: 0,
    gemini_tokens: 0,
    cursor_tokens: 0,
    opencode_tokens: 0,
    openclaw_tokens: 0,
    hermes_tokens: 0,
    kiro_tokens: 0,
    copilot_tokens: 0,
    kimi_tokens: 0,
    zcode_tokens: 0,
    dsh_tokens: 0,
    trae_cn_tokens: 0,
    workbuddy_tokens: 0,
    workbuddy_ai_tokens: 0,
    antigravity_tokens: 0,
    qoder_tokens: 0,
    qoder_cn_tokens: 0,
    codearts_tokens: 0,
    agent2api_tokens: 0,
    other_tokens: 0,
    total_tokens: 0,
    estimated_cost_usd: 0,
  };
}

// Device expansion wire (2026-12-13): same compression idea as the account
// pack, but each row carries a device pair (device_id, device_name) so the
// refresh can price per-device rows through the same computeRowCost path as
// account rows. Row layout: [u, d, n, s, m, t, tt, in, out, cr, cw, ro, cost].
interface DeviceCompactUsage {
  format: string;
  user_ids: string[];
  device_ids: string[];
  device_names: string[];
  sources: string[];
  model_names: string[];
  pricing_tiers: (string | null)[];
  rows: number[][];
}

interface DeviceUsageRow extends HourlyRow {
  device_id: string;
  device_name: string;
}

function decodeCompactLeaderboardUsageByDevice(payload: DeviceCompactUsage): DeviceUsageRow[] {
  if (payload?.format !== "leaderboard-usage-device-v1"
    || !Array.isArray(payload.user_ids) || !Array.isArray(payload.device_ids)
    || !Array.isArray(payload.device_names) || !Array.isArray(payload.sources)
    || !Array.isArray(payload.model_names) || !Array.isArray(payload.pricing_tiers)
    || !Array.isArray(payload.rows)) {
    throw new Error("Invalid compact device leaderboard payload");
  }
  const dimensions = [
    payload.user_ids, payload.device_ids, payload.device_names,
    payload.sources, payload.model_names, payload.pricing_tiers,
  ];
  return payload.rows.map((row) => {
    if (!Array.isArray(row) || row.length !== 13
      || [row[0], row[1], row[2], row[3], row[4], row[5]].some((index, dim) => !Number.isInteger(index)
        || index < 0 || index >= dimensions[dim].length)) {
      throw new Error("Invalid compact device leaderboard row");
    }
    const pricingTier = payload.pricing_tiers[row[5]];
    return {
      user_id: payload.user_ids[row[0]],
      device_id: payload.device_ids[row[1]],
      device_name: payload.device_names[row[2]],
      source: payload.sources[row[3]],
      model: payload.model_names[row[4]],
      total_tokens: row[6],
      input_tokens: row[7],
      output_tokens: row[8],
      cached_input_tokens: row[9],
      cache_creation_input_tokens: row[10],
      reasoning_output_tokens: row[11],
      ...(pricingTier != null ? { pricing_tier: pricingTier } : {}),
      ...(row[12] != null ? { total_cost_usd: row[12] } : {}),
    };
  });
}

/**
 * GET ?anomalies=1 — counts-only anti-cheat queue health and independent
 * read-back for the GitHub Actions scanner.
 *
 * Returns COUNTS ONLY, never user_ids. Naming a flagged account in a public CI
 * log before human review would accuse users the detector may yet clear. The
 * operator pulls identities from the private flags table directly.
 */
async function anomalyQueueSummaryData(
  client: ReturnType<typeof createClient>,
): Promise<{
  ok: true;
  auto_excluded: number;
  review: number;
  max_peak_tokens: number;
  latest_detected_at: string | null;
  last_scan_completed_at: string | null;
  last_queue_changed_at: string | null;
  last_response_completed_at: string | null;
}> {
  const { data, error } = await client.database
    .from("tokentracker_leaderboard_anomaly_flags")
    .select("status,peak_tokens,detected_at")
    .in("status", ["auto_excluded", "review"]);
  if (error) throw new Error(error.message);
  const rows = (Array.isArray(data) ? data : []) as Array<{
    status: string;
    peak_tokens: number;
    detected_at: string;
  }>;
  const { data: runStateData, error: runStateError } = await client.database
    .from("tokentracker_anticheat_run_state")
    .select("last_completed_at,last_queue_changed_at,last_response_completed_at")
    .eq("id", true)
    .limit(1);
  if (runStateError) throw new Error(runStateError.message);
  const runState = Array.isArray(runStateData) && runStateData.length > 0
    ? runStateData[0] as Record<string, unknown>
    : {};
  const pick = (s: string) => rows.filter((r) => r.status === s);
  return {
    ok: true,
    auto_excluded: pick("auto_excluded").length,
    review: pick("review").length,
    max_peak_tokens: rows.reduce(
      (m, r) => Math.max(m, Number(r.peak_tokens) || 0),
      0,
    ),
    latest_detected_at:
      rows.map((r) => r.detected_at).sort().at(-1) ?? null,
    last_scan_completed_at:
      typeof runState.last_completed_at === "string"
        ? runState.last_completed_at
        : null,
    last_queue_changed_at:
      typeof runState.last_queue_changed_at === "string"
        ? runState.last_queue_changed_at
        : null,
    last_response_completed_at:
      typeof runState.last_response_completed_at === "string"
        ? runState.last_response_completed_at
        : null,
  };
}

async function anomalyQueueSummary(
  client: ReturnType<typeof createClient>,
): Promise<Response> {
  try {
    return json(await anomalyQueueSummaryData(client));
  } catch {
    return json({ error: "Failed to fetch anomaly queue summary" }, 500);
  }
}

/**
 * GET ?quarantine_audit=1 — counts-only moderation self-audit.
 *
 * Answers the question the anomaly detector never asks: "does the data we
 * withheld still match the accounts we actually banned?" On 2026-07-21 a batch
 * quarantine moved rows for 40 users while only 8 reached the block list; the
 * other 32 had 51.1B tokens withheld for five weeks and it surfaced only when
 * one of them opened issue #534. A ban is a decision someone made on purpose,
 * but data quarantined for an account nobody banned is a plain contradiction,
 * so it can be detected without any judgement call.
 *
 * Returns COUNTS ONLY, never user_ids — same reason as the anomaly summary:
 * the caller is a public CI log.
 */
async function quarantineAuditData(
  client: ReturnType<typeof createClient>,
): Promise<{
  ok: true;
  blocklist_configured: boolean;
  orphan_users: number;
  orphan_rows: number;
  orphan_tokens: number;
  oldest_orphan_quarantined_at: string | null;
  blocked_total: number;
  blocked_without_flags: number;
}> {
  // Without a block list every quarantined account is trivially an "orphan".
  // Report the degraded state rather than a fabricated mass-false-ban.
  if (!BLOCKLIST_CONFIGURED) {
    return {
      ok: true,
      blocklist_configured: false,
      orphan_users: 0,
      orphan_rows: 0,
      orphan_tokens: 0,
      oldest_orphan_quarantined_at: null,
      blocked_total: 0,
      blocked_without_flags: 0,
    };
  }
  const { data, error } = await client.database.rpc(
    "leaderboard_quarantine_audit",
    { p_blocked: [...BLOCKED_LEADERBOARD_USER_IDS] },
  );
  if (error) throw new Error(error.message);
  const row = (Array.isArray(data) && data.length > 0
    ? data[0]
    : {}) as Record<string, unknown>;
  const num = (value: unknown) => {
    const n = Number(value);
    return Number.isFinite(n) ? n : 0;
  };
  return {
    ok: true,
    blocklist_configured: true,
    orphan_users: num(row.orphan_users),
    orphan_rows: num(row.orphan_rows),
    orphan_tokens: num(row.orphan_tokens),
    oldest_orphan_quarantined_at:
      typeof row.oldest_orphan_quarantined_at === "string"
        ? row.oldest_orphan_quarantined_at
        : null,
    blocked_total: num(row.blocked_total),
    blocked_without_flags: num(row.blocked_without_flags),
  };
}

async function quarantineAudit(
  client: ReturnType<typeof createClient>,
): Promise<Response> {
  try {
    return json(await quarantineAuditData(client));
  } catch {
    return json({ error: "Failed to fetch quarantine audit" }, 500);
  }
}

export default async function (req: Request): Promise<Response> {
  if (req.method === "OPTIONS")
    return new Response(null, { status: 204, headers: corsHeaders });

  const requestParams = new URL(req.url).searchParams;
  const wantsAnomalySummary =
    req.method === "GET" && requestParams.get("anomalies") === "1";
  const wantsQuarantineAudit =
    req.method === "GET" && requestParams.get("quarantine_audit") === "1";
  const wantsPublicRead = wantsAnomalySummary || wantsQuarantineAudit;
  if (req.method !== "POST" && !wantsPublicRead)
    return json({ error: "Method not allowed" }, 405);

  // The read-only summaries are unauthenticated (they expose no identities);
  // everything else still requires the refresh secret / service role / sign-in.
  const authorization = wantsPublicRead ? "public" : await authorizeRefresh(req);
  if (!authorization) return json({ error: "unauthorized" }, 401);
  const requestStartedAt = Date.now();

  const baseUrl = Deno.env.get("INSFORGE_BASE_URL")!;
  const incomingApiKey =
    req.headers.get("apikey") ?? req.headers.get("Apikey") ?? req.headers.get("x-api-key") ?? undefined;
  const anonKey =
    Deno.env.get("INSFORGE_ANON_KEY") ?? Deno.env.get("ANON_KEY") ?? incomingApiKey ?? undefined;
  const serviceRoleKey = Deno.env.get("INSFORGE_SERVICE_ROLE_KEY");
  if (!serviceRoleKey) return json({ error: "server misconfigured" }, 500);

  const client = createClient({
    baseUrl,
    edgeFunctionToken: serviceRoleKey,
    anonKey,
    // The protected anomaly RPC performs a bounded multi-day aggregate and
    // can legitimately cross the SDK's older 10s default under load. Keep the
    // timeout below the edge runtime budget while leaving enough headroom for
    // the scan to complete instead of reporting a false automation failure.
    timeout: 25_000,
    ...(anonKey ? { headers: { apikey: anonKey } } : {}),
  });

  if (authorization === "public") {
    return wantsQuarantineAudit
      ? await quarantineAudit(client)
      : await anomalyQueueSummary(client);
  }

  // Parse requested periods
  const body = await req.json().catch(() => ({})) as Record<string, unknown>;
  if (Object.hasOwn(body, "anti_cheat_reconcile_at")) {
    if (authorization !== "privileged")
      return json({ error: "privileged anti-cheat operation required" }, 403);
    const queueChangedAt = body.anti_cheat_reconcile_at;
    if (
      typeof queueChangedAt !== "string" ||
      !queueChangedAt ||
      !Number.isFinite(Date.parse(queueChangedAt))
    ) {
      return json({ error: "invalid anti-cheat queue timestamp" }, 400);
    }
    const { data, error } = await client.database.rpc(
      "reconcile_anticheat_snapshot_exclusions",
      { p_queue_changed_at: queueChangedAt },
    );
    if (error) return json({ error: error.message }, 500);
    const row = Array.isArray(data) && data.length > 0
      ? data[0] as Record<string, unknown>
      : {};
    if (row.applied !== true) {
      return json({ error: "anti-cheat queue changed during snapshot reconciliation" }, 409);
    }
    return json({
      ok: true,
      reconciled_snapshot_rows: Number(row.deleted_rows) || 0,
      last_response_completed_at:
        typeof row.response_completed_at === "string"
          ? row.response_completed_at
          : queueChangedAt,
    });
  }
  const scanAnomalies = body.scan_anomalies === true;
  const forceRefresh = body.force_refresh === true;
  if ((scanAnomalies || forceRefresh) && authorization !== "privileged")
    return json({ error: "privileged anti-cheat operation required" }, 403);
  if (authorization === "signed-in" && body.period !== "week")
    return json({ error: "signed-in users may only refresh week" }, 403);

  let anomalyScan: {
    inserted_excluded: number;
    inserted_review: number;
    breaker_tripped: boolean;
    queue: Awaited<ReturnType<typeof anomalyQueueSummaryData>>;
  } | null = null;
  if (scanAnomalies) {
    const { data: scanData, error: scanError } = await client.database.rpc(
      "detect_leaderboard_anomalies",
    );
    if (scanError) {
      logRefreshEvent({ event: "anomaly_scan_failed", error: scanError.message });
      return json({ error: scanError.message }, 500);
    }
    const scanRow = Array.isArray(scanData) && scanData.length > 0
      ? scanData[0] as Record<string, unknown>
      : {};
    try {
      anomalyScan = {
        inserted_excluded: Number(scanRow.inserted_excluded) || 0,
        inserted_review: Number(scanRow.inserted_review) || 0,
        breaker_tripped: scanRow.breaker_tripped === true,
        queue: await anomalyQueueSummaryData(client),
      };
    } catch {
      return json({ error: "Failed to summarize anomaly scan" }, 500);
    }
    logRefreshEvent({ event: "anomaly_scan_completed", ...anomalyScan });
  }
  const requestSource =
    typeof body.source === "string" && body.source.trim().length > 0
      ? body.source.trim().slice(0, 80)
      : "unknown";
  let periods: Period[];
  if (body.period && ALL_PERIODS.includes(body.period as Period)) {
    periods = [body.period as Period];
  } else {
    periods = [...ALL_PERIODS];
  }

  const results: Record<string, { upserted: number; skipped?: boolean }> = {};
  const requestId = crypto.randomUUID();

  for (const period of periods) {
    const periodStartedAt = Date.now();
    const { from_day, to_day } = computeDateRange(period);

    // --- Fail-closed throttle + concurrency guard ---
    // Atomic claim on last_attempt_at, which advances on EVERY attempt (success
    // OR failure). The old throttle read snapshots.generated_at, which only
    // advances on success — so once the RPC started timing out it opened
    // permanently and every cron tick re-ran the full refresh concurrently
    // (the 2026-06-21 meltdown). The single-statement claim also serializes
    // concurrent callers (only one wins each 30s window). Fail-OPEN only on a
    // claim-infra error, never on a throttle hit — a lock fault must not be
    // able to freeze refreshes (safe now that the RPC is fast, issue #263).
    try {
      const { data: claimed, error: claimErr } = await client.database.rpc(
        "leaderboard_refresh_try_claim",
        { p_period: period, p_min_interval_s: forceRefresh ? 0 : 30 },
      );
      if (!claimErr && claimed !== true) {
        results[period] = { upserted: 0, skipped: true };
        logRefreshEvent({
          event: "period_skipped",
          request_id: requestId,
          source: requestSource,
          period,
          from_day,
          to_day,
          upserted: 0,
          skipped: true,
          reason: "throttled",
          duration_ms: Date.now() - periodStartedAt,
        });
        continue;
      }
    } catch (_e) {
      // fail-open: proceed with refresh rather than block on a lock fault
    }

    // --- Aggregate via server-side RPC ---
    // leaderboard_usage_grouped does the two-class cross-device aggregation in
    // Postgres — account-level sources (cursor) deduped to ONE canonical whole
    // row per (user, source, model, hour) across all devices; machine-level
    // sources SUMmed across each user's ACTIVE devices — returning one
    // pre-aggregated {user_id, source, model, ...tokens} object per group.
    // Moving the multi-million-row hourly scan out of the edge fixes the
    // total-period failure (the in-edge scan 500'd at ~5s on the schedule and
    // 504'd at the 30s gateway once history grew). Mirrors how the account-*
    // functions delegate to account_usage_grouped.
    const rangeStart = `${from_day}T00:00:00Z`;
    const nextDay = new Date(to_day + "T00:00:00Z");
    nextDay.setUTCDate(nextDay.getUTCDate() + 1);
    const rangeEnd = nextDay.toISOString();
    const pricingDay = leaderboardPricingDay(from_day, to_day);

    // Keep the cluster-aware historical rollup on a closed-day watermark.
    // This is cheap in scheduled total refreshes (normally zero or one day)
    // and avoids depending on the legacy postgres-owned nightly function,
    // whose cross-device semantics predate machine clusters (issue #412).
    if (period === "total") {
      const { error: advanceErr } = await client.database.rpc(
        "leaderboard_rollup_daily_advance_v2",
      );
      if (advanceErr) {
        logRefreshEvent({
          event: "period_error",
          request_id: requestId,
          source: requestSource,
          period,
          from_day,
          to_day,
          stage: "rollup_advance",
          error: advanceErr.message,
          duration_ms: Date.now() - periodStartedAt,
        });
        return json({ error: advanceErr.message }, 500);
      }
    }

    let periodPublished = false;
    for (let attempt = 1; attempt <= MAX_CONSISTENCY_ATTEMPTS; attempt++) {
      const generationId = crypto.randomUUID();
      const attemptStartedAt = Math.max(periodStartedAt, Date.now());

      // W6-R: keep historical daily pricing components synced with closed days
      // and automatically repair invalidated/revised closed days within a bounded
      // 7-day budget before combined pricing components are read.
      const { error: pricingAdvanceErr } = await client.database.rpc(
        "leaderboard_pricing_daily_advance_v1",
        { p_from: rangeStart, p_to: rangeEnd, p_max_days: 7 },
      );
      if (pricingAdvanceErr) {
        logRefreshEvent({
          event: "period_error",
          request_id: requestId,
          source: requestSource,
          period,
          from_day,
          to_day,
          attempt,
          stage: "pricing_history_advance",
          error: pricingAdvanceErr.message,
          duration_ms: Date.now() - periodStartedAt,
        });
        return json({ error: pricingAdvanceErr.message, stage: "pricing_history_advance" }, 500);
      }

      let epochStart: LeaderboardVersionToken;
      try {
        epochStart = await readLeaderboardVersionToken(client, true);
      } catch (tokenErr) {
        const msg = tokenErr instanceof Error ? tokenErr.message : String(tokenErr);
        logRefreshEvent({
          event: "period_error",
          request_id: requestId,
          source: requestSource,
          period,
          from_day,
          to_day,
          attempt,
          stage: "read_version_token",
          error: msg,
          duration_ms: Date.now() - periodStartedAt,
        });
        return json({ error: msg, stage: "read_version_token" }, 500);
      }

      const __t0 = Date.now();
    let groupedData: unknown;
    let rpcErr: { message: string } | null = null;
    if (period === "total") {
      // A single all-time RPC response eventually exceeded the database
      // client's fixed 10s transport budget even after the historical scan was
      // replaced by a compact rollup. Eight disjoint UUID ranges keep every
      // response bounded while retaining model/pricing-tier rows for the one
      // canonical TypeScript pricing implementation below.
      const totalRows: HourlyRow[] = [];
      for (let shardIndex = 0; shardIndex < TOTAL_USER_SHARDS.length; shardIndex += 2) {
        const shardBatch = await Promise.all(
          TOTAL_USER_SHARDS.slice(shardIndex, shardIndex + 2).map(({ from, to }) =>
            client.database.rpc(
              "leaderboard_usage_compact_total_shard",
              { p_to: rangeEnd, p_user_from: from, p_user_to: to },
            )
          ),
        );
        const failedShard = shardBatch.find((result) => result.error);
        if (failedShard?.error) {
          rpcErr = failedShard.error;
          break;
        }
        for (const result of shardBatch) {
          totalRows.push(...decodeCompactLeaderboardUsage(result.data as CompactLeaderboardUsage));
        }
      }
      groupedData = rpcErr ? null : totalRows;
    } else {
      const result = await client.database.rpc(
        "leaderboard_usage_compact",
        { p_from: rangeStart, p_to: rangeEnd },
      );
      rpcErr = result.error;
      groupedData = rpcErr ? null : decodeCompactLeaderboardUsage(result.data as CompactLeaderboardUsage);
    }
    const __tAfterRpc = Date.now();
    if (rpcErr) {
      logRefreshEvent({
        event: "period_error",
        request_id: requestId,
        source: requestSource,
        period,
        from_day,
        to_day,
        stage: "rpc_aggregate",
        error: rpcErr.message,
        duration_ms: Date.now() - periodStartedAt,
      });
      return json({ error: rpcErr.message, stage: "rpc_aggregate" }, 500);
    }
    const grouped = (Array.isArray(groupedData) ? groupedData : []) as HourlyRow[];
    if (pricingDay) for (const row of grouped) row.pricing_day = pricingDay;
    const scannedRows = grouped.length; // pre-aggregated groups (not raw rows)
    const pageCount = 1; // single RPC round-trip

    // W5: one bulk evidence read + one pricing-component RPC per period.
    // Components split measured/unmeasured canonical rows before aggregation,
    // so the per-row 50% fold gate is preserved. A components failure fails
    // the refresh instead of writing a silently wrong amount; an evidence
    // failure degrades to the conservative (no-fold) estimate and is logged.
    let evidenceByUser = new Map<string, TraeEvidenceState>();
    let componentCosts = { account: new Map<string, ComponentCoverage>(), device: new Map<string, ComponentCoverage>() };
    let reportedCosts = { account: new Map<string, ReportedCostRow>(), device: new Map<string, ReportedCostRow>() };
    let traeEvidenceError: string | null = null;
    let traeMissingComponents = 0;
    let reportedMissingComponents = 0;
    try {
      const components: Array<Record<string, any>> = [];
      if (period === "total") {
        // R03: same UUID shards as the account pass; components must not scan
        // all users in every shard.
        for (let shardIndex = 0; shardIndex < TOTAL_USER_SHARDS.length; shardIndex += 2) {
          const shardBatch = await Promise.all(
            TOTAL_USER_SHARDS.slice(shardIndex, shardIndex + 2).map(({ from, to }) =>
              client.database.rpc("leaderboard_trae_pricing_components", {
                p_from: rangeStart, p_to: rangeEnd, p_user_from: from, p_user_to: to,
              })
            ),
          );
          const failed = shardBatch.find((x) => x.error);
          if (failed?.error) throw new Error(failed.error.message);
          for (const result of shardBatch) {
            if (Array.isArray(result.data)) components.push(...result.data);
          }
        }
      } else {
        const componentResult = await client.database.rpc(
          "leaderboard_trae_pricing_components",
          { p_from: rangeStart, p_to: rangeEnd },
        );
        if (componentResult.error) throw new Error(componentResult.error.message);
        if (Array.isArray(componentResult.data)) components.push(...componentResult.data);
      }
      if (components.length > 0) {
        try {
          evidenceByUser = await fetchTraeEvidence(client, grouped.map((row) => row.user_id));
        } catch (evidenceErr) {
          traeEvidenceError = (evidenceErr as Error).message;
          logRefreshEvent({
            event: "trae_evidence_failed",
            request_id: requestId,
            period,
            error: traeEvidenceError,
          });
          return json({ error: "TRAE evidence read failed", stage: "trae_evidence" }, 500);
        }
        componentCosts = buildComponentCostMaps(components, evidenceByUser);
      }
    } catch (componentErr) {
      logRefreshEvent({
        event: "period_error",
        request_id: requestId,
        source: requestSource,
        period,
        stage: "trae_pricing_components",
        error: (componentErr as Error).message,
        duration_ms: Date.now() - periodStartedAt,
      });
      return json({ error: (componentErr as Error).message, stage: "trae_pricing_components" }, 500);
    }

    try {
      reportedCosts = buildReportedCostMaps(
        await fetchReportedCosts(client, period, rangeStart, rangeEnd));
    } catch (reportedErr) {
      logRefreshEvent({
        event: "period_error",
        request_id: requestId,
        source: requestSource,
        period,
        stage: "leaderboard_reported_cost_components",
        error: (reportedErr as Error).message,
        duration_ms: Date.now() - periodStartedAt,
      });
      return json({ error: (reportedErr as Error).message, stage: "leaderboard_reported_cost_components" }, 500);
    }

    // Dated list prices: a window that crosses a price boundary keeps the base
    // rate on every row, so the post-boundary slice of dated-priced models is
    // fetched on its own and its step delta is added below. Windows that do not
    // cross a boundary issue no extra RPC.
    let datedSurcharge: DatedSurcharge = { account: new Map(), device: new Map() };
    try {
      datedSurcharge = await fetchDatedSurcharges(
        client, period, from_day, rangeEnd, datedWindowBoundaries(from_day, to_day));
    } catch (datedErr) {
      logRefreshEvent({
        event: "period_error",
        request_id: requestId,
        source: requestSource,
        period,
        stage: "leaderboard_dated_pricing_usage",
        error: (datedErr as Error).message,
        duration_ms: Date.now() - periodStartedAt,
      });
      return json({ error: (datedErr as Error).message, stage: "leaderboard_dated_pricing_usage" }, 500);
    }

    const aggMap = new Map<string, UserAgg>();
    const seenAccountComponents = new Set<string>();
    const seenAccountReported = new Set<string>();
    for (const row of grouped) {
      let agg = aggMap.get(row.user_id);
      if (!agg) {
        agg = newUserAgg();
        aggMap.set(row.user_id, agg);
      }
      const tokens = Number(row.total_tokens) || 0;
      const sourceLower = normalizeLeaderboardSource(row.source);
      const col = SOURCE_COLUMN_MAP[sourceLower] ?? "other_tokens";
      (agg as unknown as Record<string, number>)[col] += tokens;
      agg.total_tokens += tokens;
      // W5: TRAE-family rows use the per-component folded cost. A missing
      // component (e.g. a historical rollup row with no hourly source) falls
      // back to the conservative base estimate and is counted in the log.
      const isTrae = sourceLower === "trae" || sourceLower === "trae-cn";
      const componentKey = pricingComponentKeys(row).account;
      if (isTrae) seenAccountComponents.add(componentKey);
      const component = componentCosts.account.get(componentKey);
      if (isTrae && (!component || !coverageMatches(row, component))) {
        traeMissingComponents += 1;
      }
      const reportedEntry = reportedCosts.account.get(componentKey);
      const authoritative = SOURCES_WITH_AUTHORITATIVE_COST.has(sourceLower);
      // W01-B: the OpenAI supplement is priced from the reported component's
      // money (the account rollup dropped the row's carried total_cost_usd).
      // Never fail-closed: a supplement day without a component prices to 0.
      const supplement = SUPPLEMENT_COST_SOURCES.has(sourceLower);
      if (authoritative) {
        seenAccountReported.add(componentKey);
        if ((rowHasPositiveTokens(row) && (!reportedEntry || !reportedCoverageMatches(row, reportedEntry)))
            || (reportedEntry && !reportedCoverageMatches(row, reportedEntry))) {
          reportedMissingComponents += 1;
        }
      }
      agg.estimated_cost_usd += isTrae && component && coverageMatches(row, component)
        ? component.cost
        : (authoritative || supplement) && reportedEntry
          ? reportedCostForRow(row, reportedEntry, { computeRowCost, getRowPricing })
          : computeRowCost(row);
    }
    for (const blockedUserId of BLOCKED_LEADERBOARD_USER_IDS) {
      aggMap.delete(blockedUserId);
    }
    for (const [userId, surcharge] of datedSurcharge.account) {
      const agg = aggMap.get(userId);
      if (agg && Number.isFinite(surcharge)) agg.estimated_cost_usd += surcharge;
    }

    for (const [key, component] of componentCosts.account) {
      if (Number(component.total_tokens) > 0 && !seenAccountComponents.has(key)) {
        traeMissingComponents += 1;
      }
    }
    if (traeMissingComponents > 0) {
      let epochMid: LeaderboardVersionToken | null = null;
      try {
        epochMid = await readLeaderboardVersionToken(client, false);
      } catch {
        epochMid = null;
      }
      if (epochMid && epochMid.epoch !== epochStart.epoch) {
        logRefreshEvent({
          event: "period_version_conflict",
          request_id: requestId,
          source: requestSource,
          period,
          attempt,
          stage: "trae_pricing_components_coverage",
          expected_epoch: epochStart.epoch,
          current_epoch: epochMid.epoch,
        });
        if (attempt < MAX_CONSISTENCY_ATTEMPTS) continue;
        return json({
          error: "Consistent accounting snapshot unavailable after retries",
          stage: "read_version_consistency",
        }, 409);
      }
      logRefreshEvent({
        event: "period_error",
        request_id: requestId,
        source: requestSource,
        period,
        stage: "trae_pricing_components_coverage",
        missing_components: traeMissingComponents,
        duration_ms: Date.now() - periodStartedAt,
      });
      return json({
        error: "TRAE pricing components do not cover the account aggregate",
        stage: "trae_pricing_components_coverage",
        missing: traeMissingComponents,
      }, 500);
    }

    for (const [key, entry] of reportedCosts.account) {
      // W01-B: the OpenAI supplement is priced per matching grouped row and is
      // never a fail-closed gate; an unmatched supplement component must not
      // block the whole account aggregate.
      if (SUPPLEMENT_COST_SOURCES.has(String(entry.source || "").toLowerCase())) continue;
      const positive = Number(entry.reported_cost_usd || 0) > 0
        || Number(entry.reported_total_tokens || 0) > 0
        || Number(entry.unreported_total_tokens || 0) > 0;
      if (positive && !seenAccountReported.has(key)) {
        reportedMissingComponents += 1;
      }
    }
    if (reportedMissingComponents > 0) {
      let epochMid: LeaderboardVersionToken | null = null;
      try {
        epochMid = await readLeaderboardVersionToken(client, false);
      } catch {
        epochMid = null;
      }
      if (epochMid && epochMid.epoch !== epochStart.epoch) {
        logRefreshEvent({
          event: "period_version_conflict",
          request_id: requestId,
          source: requestSource,
          period,
          attempt,
          stage: "reported_cost_components_coverage",
          expected_epoch: epochStart.epoch,
          current_epoch: epochMid.epoch,
        });
        if (attempt < MAX_CONSISTENCY_ATTEMPTS) continue;
        return json({
          error: "Consistent accounting snapshot unavailable after retries",
          stage: "read_version_consistency",
        }, 409);
      }
      logRefreshEvent({
        event: "period_error",
        request_id: requestId,
        source: requestSource,
        period,
        stage: "reported_cost_components_coverage",
        missing_components: reportedMissingComponents,
        duration_ms: Date.now() - periodStartedAt,
      });
      return json({
        error: "Reported cost components do not cover the account aggregate",
        stage: "reported_cost_components_coverage",
        missing: reportedMissingComponents,
      }, 500);
    }

    // Soft exclusion from the automated anti-cheat detector
    // (scripts/ops/leaderboard-anomaly-detection.sql, hourly pg_cron). Distinct
    // from the blocklist secret above: those are human-confirmed permanent bans,
    // these are machine-flagged and reversible -- clearing the flag row puts the
    // user back on the leaderboard at the next refresh, and their own dashboard
    // never stops showing their data either way.
    //
    // Fail-OPEN on purpose. A leaderboard that briefly includes an unconfirmed
    // cheat is a smaller failure than one that silently drops real users because
    // a query errored, so a read failure logs and proceeds rather than throwing.
    //
    // Flags are per (user, day) but exclusion is whole-user across every period:
    // one fabricated day makes the user's total untrustworthy, and the detector's
    // lookback window keeps flags recent, so the queue stays short enough that
    // "excluded until a human looks" is not a long sentence.
    try {
      const { data: flagData, error: flagErr } = await client.database
        .from("tokentracker_leaderboard_anomaly_flags")
        .select("user_id")
        .eq("status", "auto_excluded");
      if (flagErr) {
        logRefreshEvent({
          event: "anomaly_flags_read_failed",
          period,
          error: flagErr.message,
        });
      } else {
        const flagged = new Set(
          (Array.isArray(flagData) ? flagData : []).map(
            (r: { user_id: string }) => r.user_id,
          ),
        );
        let removed = 0;
        for (const userId of flagged) {
          if (aggMap.delete(userId)) removed++;
        }
        if (removed > 0) {
          logRefreshEvent({
            event: "anomaly_auto_excluded",
            period,
            excluded_users: removed,
            flagged_total: flagged.size,
          });
        }
      }
    } catch (err) {
      logRefreshEvent({
        event: "anomaly_flags_read_failed",
        period,
        error: err instanceof Error ? err.message : String(err),
      });
    }

    if (aggMap.size === 0) {
      let epochEnd: LeaderboardVersionToken;
      try {
        epochEnd = await readLeaderboardVersionToken(client, false);
      } catch (tokenErr) {
        return json({
          error: tokenErr instanceof Error ? tokenErr.message : String(tokenErr),
          stage: "read_version_token",
        }, 500);
      }
      if (epochEnd.epoch !== epochStart.epoch) {
        logRefreshEvent({
          event: "period_version_conflict",
          request_id: requestId,
          source: requestSource,
          period,
          attempt,
          stage: "pre_publish_empty",
          expected_epoch: epochStart.epoch,
          current_epoch: epochEnd.epoch,
        });
        if (attempt < MAX_CONSISTENCY_ATTEMPTS) continue;
        return json({
          error: "Consistent accounting snapshot unavailable after retries",
          stage: "read_version_consistency",
        }, 409);
      }
      // Atomic window clear via publish RPC (preserves version & watermark guarantees).
      const emptyGeneratedAt = new Date(attemptStartedAt).toISOString();
      const { data: publishData, error: deleteErr } = await client.database.rpc(
        "leaderboard_publish_snapshot_generation",
        {
          p_generation_id: generationId,
          p_period: period,
          p_from_day: from_day,
          p_to_day: to_day,
          p_generated_at: emptyGeneratedAt,
          p_expected_account_count: 0,
          p_expected_device_count: 0,
          p_expected_epoch: epochStart.epoch,
          p_read_seq: epochStart.read_seq,
          p_blocked_user_ids: Array.from(BLOCKED_LEADERBOARD_USER_IDS),
        },
      );
      if (deleteErr) {
        logRefreshEvent({
          event: "period_error",
          request_id: requestId,
          source: requestSource,
          period,
          from_day,
          to_day,
          attempt,
          stage: "delete_empty_snapshot",
          error: deleteErr.message,
          duration_ms: Date.now() - periodStartedAt,
        });
        return json({ error: deleteErr.message }, 500);
      }
      const pub = (Array.isArray(publishData) ? publishData[0] : publishData) as Record<string, unknown> | null;
      if (pub?.published !== true) {
        const reason = String(pub?.reason ?? "rejected");
        logRefreshEvent({
          event: "period_version_conflict",
          request_id: requestId,
          source: requestSource,
          period,
          attempt,
          stage: "publish_empty_snapshot",
          reason,
        });
        if (reason === "version_mismatch" && attempt < MAX_CONSISTENCY_ATTEMPTS) continue;
        return json({
          error: reason === "stale_generation"
            ? "Snapshot generation superseded by a newer publish"
            : "Consistent accounting snapshot unavailable",
          stage: "publish_snapshot_generation",
          reason,
        }, 409);
      }
      results[period] = { upserted: 0 };
      logRefreshEvent({
        event: "period_completed",
        request_id: requestId,
        source: requestSource,
        period,
        from_day,
        to_day,
        scanned_rows: scannedRows,
        pages_fetched: pageCount,
        deduped_buckets: grouped.length,
        aggregated_users: 0,
        upserted: 0,
        skipped: false,
        duration_ms: Date.now() - periodStartedAt,
      });
      periodPublished = true;
      break;
    }

    // Fetch settings, profile and snapshot fallback in one database call.
    // This replaces three waves of concurrent 25-user HTTP batches that could
    // occupy nearly every PostgREST connection during a total refresh.
    const userIds = Array.from(aggMap.keys());
    type UserMetadataRow = {
      user_id: string;
      leaderboard_public: boolean;
      leaderboard_anonymous: boolean;
      github_url: string | null;
      show_github_url: boolean;
      display_name: string | null;
      avatar_url: string | null;
    };
    const { data: metadataRows, error: metadataError } = await client.database.rpc("leaderboard_user_metadata",
      { p_user_ids: userIds },
    );
    if (metadataError) {
      logRefreshEvent({
        event: "user_metadata_fetch_error",
        period,
        error: metadataError.message,
      });
      return json({ error: "Failed to fetch leaderboard user metadata" }, 500);
    }
    const metadataMap = new Map<string, UserMetadataRow>();
    for (const metadata of (Array.isArray(metadataRows) ? metadataRows : []) as UserMetadataRow[]) {
      metadataMap.set(metadata.user_id, metadata);
    }

    const __tAfterFetch = Date.now();

    // C01: device coverage is validated BEFORE any snapshot upsert/delete.
    // A device TRAE row without a complete component (or an extra positive
    // component with no device row) aborts the period and preserves the old
    // snapshot instead of publishing a list-price fallback.
    let prefetchedDeviceRows: DeviceUsageRow[] | null = null;
    {
      const gateRows: DeviceUsageRow[] = [];
      if (period === "total") {
        for (let shardIndex = 0; shardIndex < TOTAL_USER_SHARDS.length; shardIndex += 2) {
          const shardBatch = await Promise.all(
            TOTAL_USER_SHARDS.slice(shardIndex, shardIndex + 2).map(({ from, to }) =>
              client.database.rpc("leaderboard_usage_compact_by_device", {
                p_from: rangeStart, p_to: rangeEnd, p_user_from: from, p_user_to: to,
              })
            ),
          );
          const failed = shardBatch.find((x) => x.error);
          if (failed?.error) return json({ error: failed.error.message, stage: "device_coverage" }, 500);
          for (const result of shardBatch) {
            gateRows.push(...decodeCompactLeaderboardUsageByDevice(result.data as DeviceCompactUsage));
          }
        }
      } else {
        const result = await client.database.rpc("leaderboard_usage_compact_by_device", {
          p_from: rangeStart, p_to: rangeEnd,
        });
        if (result.error) return json({ error: result.error.message, stage: "device_coverage" }, 500);
        gateRows.push(...decodeCompactLeaderboardUsageByDevice(result.data as DeviceCompactUsage));
      }
      const seenDeviceKeys = new Set<string>();
      const seenDeviceReported = new Set<string>();
      let deviceCoverageFailure = 0;
      let deviceReportedFailure = 0;
      for (const row of gateRows) {
        const srcLower = String(row.source || "").toLowerCase();
        if (srcLower === "trae" || srcLower === "trae-cn") {
          const key = pricingComponentKeys(row, row.device_id).device;
          const component = key ? componentCosts.device.get(key) : undefined;
          if (key) seenDeviceKeys.add(key);
          if (!key || !component || !coverageMatches(row, component)) deviceCoverageFailure += 1;
        } else if (SOURCES_WITH_AUTHORITATIVE_COST.has(srcLower)) {
          const key = pricingComponentKeys(row, row.device_id).device;
          const rep = key ? reportedCosts.device.get(key) : undefined;
          if (key) seenDeviceReported.add(key);
          if (!key || (rowHasPositiveTokens(row) && (!rep || !reportedCoverageMatches(row, rep)))
              || (rep && !reportedCoverageMatches(row, rep))) {
            deviceReportedFailure += 1;
          }
        }
      }
      for (const [key, component] of componentCosts.device) {
        if (Number(component.total_tokens) > 0 && !seenDeviceKeys.has(key)) deviceCoverageFailure += 1;
      }
      for (const [key, entry] of reportedCosts.device) {
        // W01-B: the OpenAI supplement never enters the fail-closed device gate
        // (the device path already prices it from its carried hourly money).
        if (SUPPLEMENT_COST_SOURCES.has(String(entry.source || "").toLowerCase())) continue;
        const positive = Number(entry.reported_cost_usd || 0) > 0
          || Number(entry.reported_total_tokens || 0) > 0
          || Number(entry.unreported_total_tokens || 0) > 0;
        if (positive && !seenDeviceReported.has(key)) deviceReportedFailure += 1;
      }
      if (deviceCoverageFailure > 0) {
        let epochMid: LeaderboardVersionToken | null = null;
        try {
          epochMid = await readLeaderboardVersionToken(client, false);
        } catch {
          epochMid = null;
        }
        if (epochMid && epochMid.epoch !== epochStart.epoch) {
          logRefreshEvent({
            event: "period_version_conflict",
            request_id: requestId,
            source: requestSource,
            period,
            attempt,
            stage: "trae_device_components_coverage",
            expected_epoch: epochStart.epoch,
            current_epoch: epochMid.epoch,
          });
          if (attempt < MAX_CONSISTENCY_ATTEMPTS) continue;
          return json({
            error: "Consistent accounting snapshot unavailable after retries",
            stage: "read_version_consistency",
          }, 409);
        }
        logRefreshEvent({
          event: "period_error",
          request_id: requestId,
          source: requestSource,
          period,
          stage: "trae_device_components_coverage",
          missing: deviceCoverageFailure,
          duration_ms: Date.now() - periodStartedAt,
        });
        return json({
          error: "TRAE pricing components do not cover device aggregates",
          stage: "trae_device_components_coverage",
          missing: deviceCoverageFailure,
        }, 500);
      }
      if (deviceReportedFailure > 0) {
        let epochMid: LeaderboardVersionToken | null = null;
        try {
          epochMid = await readLeaderboardVersionToken(client, false);
        } catch {
          epochMid = null;
        }
        if (epochMid && epochMid.epoch !== epochStart.epoch) {
          logRefreshEvent({
            event: "period_version_conflict",
            request_id: requestId,
            source: requestSource,
            period,
            attempt,
            stage: "reported_device_components_coverage",
            expected_epoch: epochStart.epoch,
            current_epoch: epochMid.epoch,
          });
          if (attempt < MAX_CONSISTENCY_ATTEMPTS) continue;
          return json({
            error: "Consistent accounting snapshot unavailable after retries",
            stage: "read_version_consistency",
          }, 409);
        }
        logRefreshEvent({
          event: "period_error",
          request_id: requestId,
          source: requestSource,
          period,
          stage: "reported_device_components_coverage",
          missing: deviceReportedFailure,
          duration_ms: Date.now() - periodStartedAt,
        });
        return json({
          error: "Reported cost components do not cover device aggregates",
          stage: "reported_device_components_coverage",
          missing: deviceReportedFailure,
        }, 500);
      }
      prefetchedDeviceRows = gateRows;
    }

    // W7-A: confirm accounting epoch remained unchanged across all read RPCs
    // before staging rows. A mid-read revision retries cleanly up to the limit.
    let epochEnd: LeaderboardVersionToken;
    try {
      epochEnd = await readLeaderboardVersionToken(client, false);
    } catch (tokenErr) {
      return json({
        error: tokenErr instanceof Error ? tokenErr.message : String(tokenErr),
        stage: "read_version_token",
      }, 500);
    }
    if (epochEnd.epoch !== epochStart.epoch) {
      logRefreshEvent({
        event: "period_version_conflict",
        request_id: requestId,
        source: requestSource,
        period,
        attempt,
        stage: "pre_stage",
        expected_epoch: epochStart.epoch,
        current_epoch: epochEnd.epoch,
      });
      if (attempt < MAX_CONSISTENCY_ATTEMPTS) continue;
      return json({
        error: "Consistent accounting snapshot unavailable after retries",
        stage: "read_version_consistency",
      }, 409);
    }

    // --- Rank users by total_tokens DESC ---
    const sorted = Array.from(aggMap.entries()).sort((a, b) => b[1].total_tokens - a[1].total_tokens);

    // Bind the snapshot generation to its read sequence & epoch so a delayed
    // writer or a torn generation cannot overwrite live snapshots.
    const generatedAt = new Date(attemptStartedAt).toISOString();
    const upsertRows = sorted.map(([userId, agg], idx) => {
      const metadata = metadataMap.get(userId);
      const isPublic = metadata?.leaderboard_public ?? false;
      const isAnonymous = metadata?.leaderboard_anonymous ?? false;
      const displayName = isAnonymous ? "Anonymous" : (metadata?.display_name ?? "Anonymous");
      const avatarUrl = isAnonymous ? null : (metadata?.avatar_url ?? null);
      // Only surface github_url on the public snapshot when the user opted in
      // AND isn't in anonymous mode — anonymous takes precedence over any
      // identifying link.
      const githubUrl = !isAnonymous && metadata?.show_github_url && metadata?.github_url
        ? metadata.github_url
        : null;

      return {
        generation_id: generationId,
        is_device_row: false,
        user_id: userId,
        period,
        from_day,
        to_day,
        rank: idx + 1,
        gpt_tokens: agg.gpt_tokens,
        claude_tokens: agg.claude_tokens,
        gemini_tokens: agg.gemini_tokens,
        cursor_tokens: agg.cursor_tokens,
        opencode_tokens: agg.opencode_tokens,
        openclaw_tokens: agg.openclaw_tokens,
        hermes_tokens: agg.hermes_tokens,
        kiro_tokens: agg.kiro_tokens,
        copilot_tokens: agg.copilot_tokens,
        kimi_tokens: agg.kimi_tokens,
        zcode_tokens: agg.zcode_tokens,
        dsh_tokens: agg.dsh_tokens,
        trae_cn_tokens: agg.trae_cn_tokens,
        workbuddy_tokens: agg.workbuddy_tokens,
        workbuddy_ai_tokens: agg.workbuddy_ai_tokens,
        antigravity_tokens: agg.antigravity_tokens,
        qoder_tokens: agg.qoder_tokens,
        qoder_cn_tokens: agg.qoder_cn_tokens,
        codearts_tokens: agg.codearts_tokens,
        agent2api_tokens: agg.agent2api_tokens,
        other_tokens: agg.other_tokens,
        // The unique key gained device_id when per-device rows landed; this
        // collection holds account-level rows.
        device_id: "",
        device_label: "",
        total_tokens: agg.total_tokens,
        estimated_cost_usd: Math.round(agg.estimated_cost_usd * 100) / 100,
        display_name: displayName,
        avatar_url: avatarUrl,
        github_url: githubUrl,
        is_public: isPublic,
        generated_at: generatedAt,
      };
    });

    // Build and verify device sub-rows BEFORE writing any staged rows so an
    // incomplete generation fails closed before touching staging or snapshots.
    const deviceStartedAt = Date.now();
    let deviceRowsRaw: DeviceUsageRow[] = [];
    let deviceUpsertRows: Array<Record<string, unknown>> = [];
    try {
      deviceRowsRaw = prefetchedDeviceRows ?? [];
      if (!prefetchedDeviceRows && period === "total") {
        for (let shardIndex = 0; shardIndex < TOTAL_USER_SHARDS.length; shardIndex += 2) {
          const shardBatch = await Promise.all(
            TOTAL_USER_SHARDS.slice(shardIndex, shardIndex + 2).map(({ from, to }) =>
              client.database.rpc(
                "leaderboard_usage_compact_by_device",
                { p_from: rangeStart, p_to: rangeEnd, p_user_from: from, p_user_to: to },
              ),
            ),
          );
          const failedShard = shardBatch.find((result) => result.error);
          if (failedShard?.error) throw new Error(failedShard.error.message);
          for (const result of shardBatch) {
            deviceRowsRaw.push(...decodeCompactLeaderboardUsageByDevice(result.data as DeviceCompactUsage));
          }
        }
      } else if (!prefetchedDeviceRows) {
        const result = await client.database.rpc(
          "leaderboard_usage_compact_by_device",
          { p_from: rangeStart, p_to: rangeEnd },
        );
        if (result.error) throw new Error(result.error.message);
        deviceRowsRaw.push(...decodeCompactLeaderboardUsageByDevice(result.data as DeviceCompactUsage));
      }

      if (pricingDay) for (const row of deviceRowsRaw) row.pricing_day = pricingDay;
      const accountRowByUser = new Map(upsertRows.map((row) => [row.user_id, row]));
      const deviceAggMap = new Map<string, {
        userId: string;
        deviceId: string;
        deviceName: string;
        agg: UserAgg;
      }>();
      for (const row of deviceRowsRaw) {
        // Only users already on the board this generation, and never anonymous
        // accounts: a device name is a stable machine identifier ranked right
        // under a pseudonym, which effectively de-anonymizes it.
        const accountRow = accountRowByUser.get(row.user_id);
        if (!accountRow || metadataMap.get(row.user_id)?.leaderboard_anonymous) continue;
        const key = `${row.user_id}|${row.device_id}`;
        let entry = deviceAggMap.get(key);
        if (!entry) {
          entry = { userId: row.user_id, deviceId: row.device_id, deviceName: row.device_name, agg: newUserAgg() };
          deviceAggMap.set(key, entry);
        }
        if (row.device_name > entry.deviceName) entry.deviceName = row.device_name;
        const tokens = Number(row.total_tokens) || 0;
        const sourceLower = normalizeLeaderboardSource(row.source);
        const col = SOURCE_COLUMN_MAP[sourceLower] ?? "other_tokens";
        (entry.agg as unknown as Record<string, number>)[col] += tokens;
        entry.agg.total_tokens += tokens;
        const isTrae = sourceLower === "trae" || sourceLower === "trae-cn";
        const componentKey = pricingComponentKeys(row, row.device_id).device;
        const component = componentKey ? componentCosts.device.get(componentKey) : undefined;
        if (isTrae && (!component || !coverageMatches(row, component))) {
          traeMissingComponents += 1;
        }
        const reportedEntry = componentKey ? reportedCosts.device.get(componentKey) : undefined;
        const authoritative = SOURCES_WITH_AUTHORITATIVE_COST.has(sourceLower);
        const supplement = SUPPLEMENT_COST_SOURCES.has(sourceLower);
        entry.agg.estimated_cost_usd += isTrae && component && coverageMatches(row, component)
          ? component.cost
          : (authoritative || supplement) && reportedEntry
            ? reportedCostForRow(row, reportedEntry, { computeRowCost, getRowPricing })
            : computeRowCost(row);
      }
      for (const [key, surcharge] of datedSurcharge.device) {
        const entry = deviceAggMap.get(key);
        if (entry && Number.isFinite(surcharge)) entry.agg.estimated_cost_usd += surcharge;
      }

      deviceUpsertRows = Array.from(deviceAggMap.values()).map((entry) => {
        const accountRow = accountRowByUser.get(entry.userId)!;
        const agg = entry.agg;
        return {
          generation_id: generationId,
          is_device_row: true,
          user_id: entry.userId,
          period,
          from_day,
          to_day,
          rank: accountRow.rank,
          gpt_tokens: agg.gpt_tokens,
          claude_tokens: agg.claude_tokens,
          gemini_tokens: agg.gemini_tokens,
          cursor_tokens: agg.cursor_tokens,
          opencode_tokens: agg.opencode_tokens,
          openclaw_tokens: agg.openclaw_tokens,
          hermes_tokens: agg.hermes_tokens,
          kiro_tokens: agg.kiro_tokens,
          copilot_tokens: agg.copilot_tokens,
          kimi_tokens: agg.kimi_tokens,
          zcode_tokens: agg.zcode_tokens,
          dsh_tokens: agg.dsh_tokens,
          trae_cn_tokens: agg.trae_cn_tokens,
          workbuddy_tokens: agg.workbuddy_tokens,
          workbuddy_ai_tokens: agg.workbuddy_ai_tokens,
          antigravity_tokens: agg.antigravity_tokens,
          qoder_tokens: agg.qoder_tokens,
          qoder_cn_tokens: agg.qoder_cn_tokens,
          codearts_tokens: agg.codearts_tokens,
          agent2api_tokens: agg.agent2api_tokens,
          other_tokens: agg.other_tokens,
          device_id: entry.deviceId,
          device_label: entry.deviceName,
          total_tokens: agg.total_tokens,
          estimated_cost_usd: Math.round(agg.estimated_cost_usd * 100) / 100,
          display_name: `${accountRow.display_name} · ${entry.deviceName}`,
          avatar_url: null,
          github_url: null,
          is_public: accountRow.is_public,
          generated_at: generatedAt,
        };
      });
    } catch (deviceErr) {
      const msg = deviceErr instanceof Error ? deviceErr.message : String(deviceErr);
      logRefreshEvent({
        event: "device_rows_failed",
        request_id: requestId,
        period,
        from_day,
        to_day,
        attempt,
        error: msg,
        duration_ms: Date.now() - deviceStartedAt,
      });
      return json({ error: msg, stage: "device_rows_build" }, 500);
    }

    // Stage account + device rows into private staging in batches of 200.
    for (let i = 0; i < upsertRows.length; i += 200) {
      const batch = upsertRows.slice(i, i + 200);
      const { error: upsertErr } = await client.database
        .from("tokentracker_leaderboard_snapshot_staging")
        .upsert(batch, { onConflict: "generation_id,user_id,device_id" });

      if (upsertErr) {
        await discardStagedGeneration(client, generationId);
        logRefreshEvent({
          event: "period_error",
          request_id: requestId,
          source: requestSource,
          period,
          from_day,
          to_day,
          attempt,
          stage: "stage_account_snapshot",
          error: upsertErr.message,
          scanned_rows: scannedRows,
          pages_fetched: pageCount,
          deduped_buckets: grouped.length,
          aggregated_users: aggMap.size,
          duration_ms: Date.now() - periodStartedAt,
        });
        return json({ error: upsertErr.message, stage: "stage_account_snapshot" }, 500);
      }
    }

    for (let i = 0; i < deviceUpsertRows.length; i += 200) {
      const batch = deviceUpsertRows.slice(i, i + 200);
      const { error: deviceUpsertErr } = await client.database
        .from("tokentracker_leaderboard_snapshot_staging")
        .upsert(batch, { onConflict: "generation_id,user_id,device_id" });

      if (deviceUpsertErr) {
        await discardStagedGeneration(client, generationId);
        logRefreshEvent({
          event: "device_rows_failed",
          request_id: requestId,
          period,
          from_day,
          to_day,
          attempt,
          stage: "stage_device_snapshot",
          error: deviceUpsertErr.message,
          duration_ms: Date.now() - deviceStartedAt,
        });
        return json({ error: deviceUpsertErr.message, stage: "stage_device_snapshot" }, 500);
      }
    }

    logRefreshEvent({
      event: "device_rows_completed",
      request_id: requestId,
      period,
      from_day,
      to_day,
      device_rows: deviceUpsertRows.length,
      device_scan_groups: deviceRowsRaw.length,
      duration_ms: Date.now() - deviceStartedAt,
    });

    // Atomically swap account + device snapshots inside a single database
    // transaction after re-verifying read_seq, watermark, and epoch.
    const { data: publishData, error: publishErr } = await client.database.rpc(
      "leaderboard_publish_snapshot_generation",
      {
        p_generation_id: generationId,
        p_period: period,
        p_from_day: from_day,
        p_to_day: to_day,
        p_generated_at: generatedAt,
        p_expected_account_count: upsertRows.length,
        p_expected_device_count: deviceUpsertRows.length,
        p_expected_epoch: epochStart.epoch,
        p_read_seq: epochStart.read_seq,
        p_blocked_user_ids: Array.from(BLOCKED_LEADERBOARD_USER_IDS),
      },
    );
    if (publishErr) {
      await discardStagedGeneration(client, generationId);
      logRefreshEvent({
        event: "period_error",
        request_id: requestId,
        source: requestSource,
        period,
        from_day,
        to_day,
        attempt,
        stage: "publish_snapshot_generation",
        error: publishErr.message,
        scanned_rows: scannedRows,
        pages_fetched: pageCount,
        deduped_buckets: grouped.length,
        aggregated_users: aggMap.size,
        duration_ms: Date.now() - periodStartedAt,
      });
      return json({ error: publishErr.message, stage: "publish_snapshot_generation" }, 500);
    }

    const publishResult = (Array.isArray(publishData) ? publishData[0] : publishData) as Record<string, unknown> | null;
    if (publishResult?.published !== true) {
      const reason = String(publishResult?.reason ?? "rejected");
      logRefreshEvent({
        event: "period_version_conflict",
        request_id: requestId,
        source: requestSource,
        period,
        attempt,
        stage: "publish_snapshot_generation",
        reason,
      });
      if (reason === "version_mismatch" && attempt < MAX_CONSISTENCY_ATTEMPTS) continue;
      return json({
        error: reason === "stale_generation"
          ? "Snapshot generation superseded by a newer publish"
          : "Consistent accounting snapshot unavailable",
        stage: "publish_snapshot_generation",
        reason,
      }, 409);
    }

    results[period] = { upserted: upsertRows.length };
    logRefreshEvent({
      event: "period_completed",
      request_id: requestId,
      source: requestSource,
      period,
      from_day,
      to_day,
      scanned_rows: scannedRows,
      pages_fetched: pageCount,
      deduped_buckets: grouped.length,
      aggregated_users: aggMap.size,
      upserted: upsertRows.length,
      device_upserted: deviceUpsertRows.length,
      skipped: false,
      rpc_ms: __tAfterRpc - __t0,
      fetch_ms: __tAfterFetch - __tAfterRpc,
      duration_ms: Date.now() - periodStartedAt,
    });
    periodPublished = true;
    break;
    }

    if (!periodPublished) {
      return json({
        error: "Consistent accounting snapshot unavailable after retries",
        stage: "read_version_consistency",
      }, 409);
    }
  }

  logRefreshEvent({
    event: "request_completed",
    request_id: requestId,
    source: requestSource,
    requested_periods: periods,
    duration_ms: Date.now() - requestStartedAt,
    results,
  });
  return json({ ok: true, results, ...(anomalyScan ? { scan: anomalyScan } : {}) });
}
