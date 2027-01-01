/**
 * InsForge Edge: account-wide usage summary (cross-device, aggregated by user_id).
 * Mirrors local-api.js `tokentracker-usage-summary` response schema.
 *
 * Auth: HS256 JWT_SECRET signature verification (same template as
 * tokentracker-device-token-issue). InsForge does NOT validate JWTs at the
 * gateway, so edge functions that expose per-user data MUST verify the
 * signature themselves — otherwise any caller can forge {"sub":"<victim>"}
 * and read another user's full token history.
 *
 * Cross-device aggregation lives server-side in the account_usage_grouped RPC
 * (this function just buckets/sums what the RPC returns). The RPC splits by
 * source class — see its header + test/account-source-parity.test.js:
 *   * MACHINE-LEVEL sources (claude/codex/gemini/...): real independent
 *     per-machine work → SUM across the user's ACTIVE devices (revoked_at IS
 *     NULL). The active-device filter + machine-stable device_name (the
 *     dashboard derives it from /functions/tokentracker-machine-id, see
 *     cloud-sync.ts resolveDeviceNameSuffix) drop historic device_id churn so
 *     SUM doesn't double-count one machine opened in multiple browsers.
 *   * ACCOUNT-LEVEL sources (cursor): data comes from a per-ACCOUNT cloud API,
 *     NOT machine logs, so every device that synced it stores an IDENTICAL
 *     copy. These are DEDUPED across ALL devices (one canonical whole row per
 *     hour/source/model), NOT summed. Summing multiplied a user's Cursor total
 *     by their device count — the v0.42–0.43 double-count bug (a 2-machine
 *     user's Cursor was ~2x; ~5% of their grand total).
 *
 *   Cross-device = additive (GitHub Discussion #101) still holds for the
 *   machine-level sources that motivated it. The dashboard total and the
 *   leaderboard rank now use the SAME two-class semantic
 *   (leaderboard-refresh.ts / leaderboard-profile.ts), so they agree.
 */
import { createClient } from "npm:@insforge/sdk";
import { cloudReadAccess, cloudFailure, cloudHistoryFailure } from "./cloud/access.ts";
import { fetchAccountPricingComponents, componentsByDim, componentsInRange, componentCostForRow, readTraeEvidenceRows, AUTHORITATIVE_COST_SOURCES, fetchAccountReportedCosts, reportedCostsByKey, reportedOrEstimated, reportedCostOrZero, componentKey, assertComponentsCovered, assertReportedComponentsCovered, runConsistentAccountRead } from "./_shared/account-pricing-components.ts";

// TT-OAI-V5: OpenAI official-supplement rows are priced from the money the
// client estimated (a reported component read through reportedCostOrZero), never
// from this rate-table fold, so `openai` stays out of this set. Only the OpenAI
// routing changed; every authoritative-reported coverage gate keeps its original
// membership.
const SOURCES_WITH_AUTHORITATIVE_COST = new Set(["grok", "cline", "qoder"]);

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, apikey",
};

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

/**
 * Convert UTC timestamp to local YYYY-MM-DD (see local-api.js#getZonedParts).
 * Positive offsetMinutes = east of UTC.
 */
function zonedDayKey(hourStart: string, tz: string | null, offsetMinutes: number | null): string {
  if (tz) {
    try {
      const parts = new Intl.DateTimeFormat("en-CA", {
        timeZone: tz,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      }).formatToParts(new Date(hourStart));
      const y = parts.find((p) => p.type === "year")?.value;
      const m = parts.find((p) => p.type === "month")?.value;
      const d = parts.find((p) => p.type === "day")?.value;
      if (y && m && d) return `${y}-${m}-${d}`;
    } catch { /* fall through */ }
  }
  if (offsetMinutes != null && Number.isFinite(offsetMinutes)) {
    const shifted = new Date(new Date(hourStart).getTime() + offsetMinutes * 60000);
    return shifted.toISOString().slice(0, 10);
  }
  return hourStart.slice(0, 10);
}

function b64urlToBytes(s: string): Uint8Array<ArrayBuffer> {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/");
  const pad = (4 - (b64.length % 4)) % 4;
  const raw = atob(b64 + "=".repeat(pad));
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

/**
 * Verify HS256 JWT against JWT_SECRET and return its sub. Mirrors the helper
 * in tokentracker-device-token-issue.ts. Returns null on any failure (bad
 * shape, bad signature, expired) — caller surfaces that as 401.
 */
async function verifiedUserIdFromJwt(authHeader: string | null): Promise<string | null> {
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
    const sub = payload.sub;
    if (typeof sub === "string" && sub.length > 0) return sub;
    const uid = payload.user_id;
    if (typeof uid === "string" && uid.length > 0) return uid;
  } catch { /* ignore */ }
  return null;
}

/** Per-model pricing (USD per million tokens). Synced from src/lib/local-api.js. */

// NOTE: MODEL_PRICING + getModelPricing synced from tokentracker-leaderboard-refresh.ts
// to fix dashboard cost under-reporting (e.g. mimo-v2.5-pro → $0, gpt-5.5 → fallback gpt-5).
// TODO: extract to a shared edge-pricing module; tracked in feedback_model_pricing_sync.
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


interface HourlyRow {
  hour_start: string;
  source: string;
  model: string;
  total_tokens: number | null;
  input_tokens: number | null;
  output_tokens: number | null;
  cached_input_tokens: number | null;
  cache_creation_input_tokens: number | null;
  reasoning_output_tokens: number | null;
  conversations: number | null;
}

interface GroupedRow {
  bucket: string;
  source: string;
  model: string;
  total_tokens: number | null;
  input_tokens: number | null;
  output_tokens: number | null;
  cached_input_tokens: number | null;
  cache_creation_input_tokens: number | null;
  reasoning_output_tokens: number | null;
  total_cost_usd?: number | null;
  priority_input_tokens?: number | null;
  priority_cached_input_tokens?: number | null;
  priority_cache_creation_input_tokens?: number | null;
  priority_output_tokens?: number | null;
  priority_reasoning_output_tokens?: number | null;
  conversations: number | null;
  pricing_tier?: string;
  pricing_day?: string;
}

/**
 * What account_summary_compact() returns. Everything this endpoint actually
 * emits, and nothing more:
 *
 *  - cost_dims:    [source, model, pricing_tier, input, output, cache_read,
 *                  cache_write, reasoning] summed over the requested [from, to]
 *                  with the day dimension dropped. Pricing depends only on
 *                  (source, model, pricing_tier) and computeRowCost is linear in
 *                  every token column, so folding the days away before pricing is
 *                  exact. Checked against the per-day path on 12 real heavy
 *                  accounts: worst relative difference 8.5e-16 (double epsilon),
 *                  zero differences at the emitted toFixed(6).
 *  - day_rollup:   [local day, total_tokens, conversations] over the whole
 *                  rolling window, which is all last_7d / last_30d need.
 *  - range_totals: token columns + conversation_count + active_days over
 *                  [from, to].
 */
interface CompactSummary {
  cost_dims: [string | null, string | null, string | null, number | string, number | string, number | string, number | string, number | string, ...(number | string)[]][];
  day_rollup: [string, number | string, number | string][];
  range_totals: Record<string, number | string>;
  // A day-folded wire loses the day dimension before the edge sees it, so a
  // requested range that straddles a dated-price boundary is fetched once per
  // price step and every part carries the day its rows are priced under
  // (datedPriceDay reads it). Windows inside one step keep the single-request
  // shape: one part whose pricing_day is the range start.
  pricing_parts?: { pricing_day: string; cost_dims: CompactSummary["cost_dims"] }[];
}

interface SummaryWire {
  source_names: (string | null)[];
  model_names: (string | null)[];
  pricing_tiers: (string | null)[];
  cost_dims: [number, number, number, ...(number | string)[]][];
  day_start: string | null;
  day_rollup: [number, number | string, number | string][];
  range_totals: (number | string)[];
}

const SUMMARY_TOTAL_KEYS = [
  "total_tokens", "input_tokens", "output_tokens", "cached_input_tokens",
  "cache_creation_input_tokens", "reasoning_output_tokens", "conversation_count", "active_days",
];

function decodeSummaryWire(data: unknown): CompactSummary {
  const payload = (data ?? {}) as Partial<CompactSummary> | SummaryWire;
  // The SQL wrapper returns the legacy object when dictionary metadata would
  // increase transfer size. Positional totals distinguish the smaller format.
  if (!Array.isArray(payload.range_totals)) {
    const compact = payload as Partial<CompactSummary>;
    return {
      cost_dims: Array.isArray(compact.cost_dims) ? compact.cost_dims : [],
      day_rollup: Array.isArray(compact.day_rollup) ? compact.day_rollup : [],
      range_totals: compact.range_totals ?? {},
    };
  }
  const wire = payload as SummaryWire;
  // Missing trailing slots mean numeric zero. Keep explicit values, including
  // numeric strings, unchanged before the existing price calculation.
  const token = (row: SummaryWire["cost_dims"][number], index: number): number | string =>
    index < row.length ? row[index] : 0;
  const startMs = Date.parse(`${wire.day_start}T00:00:00Z`);
  return {
    cost_dims: wire.cost_dims.map((row): CompactSummary["cost_dims"][number] => [
      wire.source_names[row[0]], wire.model_names[row[1]], wire.pricing_tiers[row[2]],
      token(row, 3), token(row, 4), token(row, 5), token(row, 6), token(row, 7), token(row, 8),
      // Priority slots (2026-12-28) extend ONLY when the wire carries them, so
      // a legacy 9-slot dim keeps its legacy shape byte for byte; the cost loop
      // reads them length-conditionally and a missing slot prices as Standard.
      ...(row.length > 9 ? [token(row, 9)] : []),
      ...(row.length > 10 ? [token(row, 10)] : []),
      ...(row.length > 11 ? [token(row, 11)] : []),
      ...(row.length > 12 ? [token(row, 12)] : []),
      ...(row.length > 13 ? [token(row, 13)] : []),
    ]),
    day_rollup: wire.day_rollup.map((row) => [
      new Date(startMs + row[0] * 86_400_000).toISOString().slice(0, 10), row[1], row[2],
    ]),
    range_totals: Object.fromEntries(SUMMARY_TOTAL_KEYS.map((key, index) => [key, wire.range_totals[index]])),
  };
}

// The edge cache shields the database from old-client polling storms, so it
// stays SHORT on purpose: an upload that lands in another runtime cannot
// invalidate this cache, and the account view must show a fresh aggregate
// right after an upload. The five-minute freshness contract therefore lives
// in the shared database cache (self-host step 31-account-cache-ttl), which
// IS invalidated on write. On the self-host backend the ingest handler
// additionally bumps the in-process data version below, so this cache is
// dropped the moment usage lands.
const COMPACT_TTL_MS = 30_000;
const COMPACT_STALE_IF_ERROR_MS = 5 * 60_000;
const compactCache = new Map<string, { fetchedAt: number; value: CompactSummary }>();
const qualityCache = new Map<string, { fetchedAt: number; value: { dated: QualityDatedRow[]; undated: QualityUndatedRow[] } }>();
const compactInFlight = new Map<string, Promise<CompactSummary>>();

/**
 * Server-side aggregation, folded down to what this endpoint emits.
 *
 * account_summary_compact() runs the very same account_usage_grouped_cached()
 * scan underneath — same 30s shared Postgres cache, same cross-device dedup —
 * but does the day/model rollup in Postgres instead of shipping every
 * (bucket, source, model, pricing_tier) row to the edge to be summed and then
 * dropped. This endpoint never emitted per-day rows at all: it emits totals, a
 * day count and two rolling windows. A 30-day window for a heavy account goes
 * from ~99 KB to ~4.8 KB, and the common `from=today&to=today` poll to ~1.6 KB
 * (~98% less). Measured p90 also drops from ~7.3s to ~1.1s, because the tail was
 * large-payload transfer jitter rather than query time.
 */
type QualityDatedRow = {
  source: string;
  model: string;
  conversations: number;
  conversation_count_unknown: boolean;
  cost_is_partial: boolean;
};
type QualityUndatedRow = {
  model: string;
  date_quality: string;
  token_split_unknown: boolean;
  input_tokens: number;
  cached_input_tokens: number;
  cache_creation_input_tokens: number;
  output_tokens: number;
  reasoning_output_tokens: number;
  total_tokens: number;
  conversation_count_unknown: boolean;
  cost_is_partial: boolean;
};

async function fetchAccountQuality(
  client: ReturnType<typeof createClient>,
  userId: string,
  requestedDeviceId: string | null,
  fromIso: string,
  toIso: string,
  rangeFrom: string,
  rangeTo: string,
  tz: string | null,
  tzOffsetMinutes: number | null,
  allTime: boolean,
  epoch = "",
  needed = true,
): Promise<{ dated: QualityDatedRow[]; undated: QualityUndatedRow[] }> {
  if (!needed) return { dated: [], undated: [] };
  const cacheKey = JSON.stringify([Number((globalThis as any)?.__ttAccountDataVersion || 0), epoch, userId, requestedDeviceId, fromIso, toIso, rangeFrom, rangeTo, tz, tzOffsetMinutes, allTime]);
  const cached = qualityCache.get(cacheKey);
  if (cached && Date.now() - cached.fetchedAt < COMPACT_TTL_MS) return cached.value;
  const { data, error } = await client.database.rpc("account_quality_payload", {
    p_user_id: userId,
    p_device_id: requestedDeviceId,
    p_from: fromIso,
    p_to: toIso,
    p_tz: tz,
    p_offset_min: tzOffsetMinutes,
    p_range_from: rangeFrom,
    p_range_to: rangeTo,
    p_all_time: allTime,
  });
  if (error) throw new Error(error.message);
  const payload = (data || {}) as { dated?: unknown; undated?: unknown };
  const value = {
    dated: Array.isArray(payload.dated) ? (payload.dated as QualityDatedRow[]) : [],
    undated: Array.isArray(payload.undated) ? (payload.undated as QualityUndatedRow[]) : [],
  };
  qualityCache.set(cacheKey, { fetchedAt: Date.now(), value });
  if (qualityCache.size > 64) {
    const oldest = qualityCache.keys().next().value;
    if (oldest) qualityCache.delete(oldest);
  }
  return value;
}

// Day-granular split of an inclusive [rangeFrom, rangeTo] day range at every
// dated-price boundary in the shared schedule, so each part lies inside one
// price step. The anchor is the part's first day, which datedPriceDay maps to
// the step in force for that whole part.
function datedBoundaryDays(): string[] {
  const days = new Set<string>();
  for (const steps of Object.values(DATED_PRICING)) {
    for (const step of steps) if (/^\d{4}-\d{2}-\d{2}$/.test(step.effective_from)) days.add(step.effective_from);
  }
  return [...days].sort();
}

function splitPricingRangeDays(rangeFrom: string, rangeTo: string): { from: string; to: string; pricingDay: string }[] {
  const parts: { from: string; to: string; pricingDay: string }[] = [];
  let cursor = rangeFrom;
  for (const boundary of datedBoundaryDays()) {
    if (boundary <= cursor || boundary > rangeTo) continue;
    const lastDayBefore = new Date(Date.parse(`${boundary}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
    if (lastDayBefore < cursor) continue;
    parts.push({ from: cursor, to: lastDayBefore, pricingDay: cursor });
    cursor = boundary;
  }
  parts.push({ from: cursor, to: rangeTo, pricingDay: cursor });
  return parts;
}

async function fetchCompactSummary(
  client: ReturnType<typeof createClient>,
  userId: string,
  requestedDeviceId: string | null,
  fromIso: string,
  toIso: string,
  rangeFrom: string,
  rangeTo: string,
  tz: string | null,
  tzOffsetMinutes: number | null,
  epoch = "",
): Promise<CompactSummary> {
  const parts = splitPricingRangeDays(rangeFrom, rangeTo);
  if (parts.length === 1) {
    const compact = await fetchCompactSummaryPart(client, userId, requestedDeviceId, fromIso, toIso, rangeFrom, rangeTo, tz, tzOffsetMinutes, epoch);
    return { ...compact, pricing_parts: [{ pricing_day: parts[0].pricingDay, cost_dims: compact.cost_dims }] };
  }
  const fetched = await Promise.all(parts.map((part) =>
    fetchCompactSummaryPart(client, userId, requestedDeviceId, fromIso, toIso, part.from, part.to, tz, tzOffsetMinutes, epoch)));
  const range_totals: Record<string, number | string> = { ...fetched[0].range_totals };
  for (const extra of fetched.slice(1)) {
    for (const [key, value] of Object.entries(extra.range_totals)) {
      const left = Number(range_totals[key]);
      const right = Number(value);
      if (Number.isFinite(left) || Number.isFinite(right)) {
        range_totals[key] = (Number.isFinite(left) ? left : 0) + (Number.isFinite(right) ? right : 0);
      }
    }
  }
  return {
    cost_dims: fetched.flatMap((compact) => compact.cost_dims),
    // day_rollup is the unfiltered day list of the window (the SQL days CTE
    // ignores the range filter), so every part returns the same list.
    day_rollup: fetched[0].day_rollup,
    range_totals,
    pricing_parts: parts.map((part, index) => ({ pricing_day: part.pricingDay, cost_dims: fetched[index].cost_dims })),
  };
}

async function fetchCompactSummaryPart(
  client: ReturnType<typeof createClient>,
  userId: string,
  requestedDeviceId: string | null,
  fromIso: string,
  toIso: string,
  rangeFrom: string,
  rangeTo: string,
  tz: string | null,
  tzOffsetMinutes: number | null,
  epoch = "",
): Promise<CompactSummary> {
  const cacheKey = JSON.stringify([Number((globalThis as any)?.__ttAccountDataVersion || 0), epoch, userId, requestedDeviceId, fromIso, toIso, rangeFrom, rangeTo, tz, tzOffsetMinutes]);
  const cached = compactCache.get(cacheKey);
  if (cached && Date.now() - cached.fetchedAt < COMPACT_TTL_MS) return cached.value;
  const existing = compactInFlight.get(cacheKey);
  if (existing) return existing;

  const pending = (async () => {
    try {
      const { data, error } = await client.database.rpc("account_summary_wire", {
        p_user_id: userId,
        p_device_id: requestedDeviceId,
        p_from: fromIso,
        p_to: toIso,
        p_tz: tz,
        p_offset_min: tzOffsetMinutes,
        p_range_from: rangeFrom,
        p_range_to: rangeTo,
      });
      if (error) throw new Error(error.message);
      const value = decodeSummaryWire(data);
      compactCache.set(cacheKey, { fetchedAt: Date.now(), value });
      if (compactCache.size > 64) {
        const oldest = compactCache.keys().next().value;
        if (oldest) compactCache.delete(oldest);
      }
      return value;
    } catch (error) {
      const stale = compactCache.get(cacheKey);
      if (stale && Date.now() - stale.fetchedAt < COMPACT_STALE_IF_ERROR_MS) return stale.value;
      throw error;
    }
  })().finally(() => compactInFlight.delete(cacheKey));
  compactInFlight.set(cacheKey, pending);
  return pending;
}

function computeRowCost(row: GroupedRow): number {
  // LM Studio developer-server and LM Link traffic is local inference. Its
  // logs do not represent Bionic Secure Cloud billing.
  if (row.source === "lmstudio") return 0;
  // Pi's GitHub Copilot provider is subscription-backed. Keep its token
  // counts, but do not reprice the recorded Claude model as Anthropic API use.
  if (row.source === "pi-github-copilot" || row.source === "pi-copilot" || row.source === "prime-agent-github-copilot" || row.source === "prime-agent-copilot") return 0;
  const reportedCost = Number(row.total_cost_usd);
  if (
    (SOURCES_WITH_AUTHORITATIVE_COST.has(row.source) || (row.source === "cursor" && /^grok-bot-/i.test(String(row.model || "")))) &&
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
  // Codex / every-code fold reasoning into output_tokens (OpenAI convention),
  // so charging reasoning_output_tokens again at the output rate double-counts.
  // Must stay in lockstep with src/lib/pricing/index.js:computeRowCost and
  // tokentracker-leaderboard-refresh.ts (both guard on source).
  const reasoningCost =
    row.source === "codex" || row.source === "trae-cn" || row.source === "autoclaw" || row.source === "cola" || row.source === "acode" || row.source === "astudio" || row.source === "every-code" ||
      row.source === "cline" || row.source === "omo" || row.source === "muse"
      ? 0
      : (Number(row.reasoning_output_tokens) || 0) * (p.output || 0);
  const standardCost = (
    ((Number(row.input_tokens) || 0) * (p.input || 0) +
      (Number(row.output_tokens) || 0) * (p.output || 0) +
      (Number(row.cached_input_tokens) || 0) * (p.cache_read || 0) +
      (Number(row.cache_creation_input_tokens) || 0) * ((p.cache_write ?? 0)) +
      reasoningCost) /
    1_000_000
  );
  // Codex reports reasoning-effort and Fast decorations on the model id
  // ("gpt-6.3-astra-high", "astra-priority-fast", "openai/gpt-6-sol"), and the
  // local pricer strips them before matching. Mirror that here: a decorated id
  // would otherwise miss this table and silently bill at Standard.
  const codexPriorityKey = (() => {
    let key = String(row.model || "").trim().toLowerCase();
    key = key.slice(key.lastIndexOf("/") + 1);
    for (let i = 0; i < 2; i++) {
      key = key.replace(/-(?:fast|priority|thinking|xhigh|high|medium|low|minimal|max)$/, "");
    }
    return key;
  })();
  const priorityMultiplier = row.source === "codex" ? ({
    "gpt-6-astra": 2, "gpt-6.1-sol": 2, "gpt-6-sol": 2, "gpt-6.3-astra": 2,
    "gpt-6.2-astra": 2, "gpt-6.2-astra-healthcare": 2,
    "gpt-6.2-sol-healthcare": 2, "gpt-6.2-sol": 2,
    "gpt-6.1-terra": 2, "gpt-6-luna": 2,
    // GPT-5.x Fast (formerly Priority) tiers, official Fast table read
    // 2026-12-30: 5.6 sol/terra/luna 2x, 5.5 2.5x (non-linear), 5.4 2x.
    "gpt-5.6-sol": 2, "gpt-5.6-terra": 2, "gpt-5.6-luna": 2,
    "gpt-5.5": 2.5, "gpt-5.4": 2,
  } as Record<string, number>)[codexPriorityKey] || 1 : 1;
  const priorityPremium = priorityMultiplier > 1 ? (priorityMultiplier - 1) * (
    (Number(row.priority_input_tokens) || 0) * (p.input || 0) +
    (Number(row.priority_cached_input_tokens) || 0) * (p.cache_read || 0) +
    (Number(row.priority_cache_creation_input_tokens) || 0) * (p.cache_write ?? 0) +
    (Number(row.priority_output_tokens) || 0) * (p.output || 0)
  ) / 1_000_000 : 0;
  return standardCost + priorityPremium;
}

interface DayRoll {
  billable_total_tokens: number;
  conversation_count: number;
}

// Prices one already-day-folded cost_dims tuple. computeRowCost only reads
// source / model / pricing_tier and the five priced token columns, so the
// remaining GroupedRow fields are filled with the neutral values the per-day
// rows would have contributed.
function dimToRow(dim: CompactSummary["cost_dims"][number], pricingDay = ""): GroupedRow & { cache_observed_input_tokens: number | null } {
  return {
    bucket: "",
    ...(pricingDay ? { pricing_day: pricingDay } : {}),
    source: dim[0] ?? "",
    model: dim[1] ?? "unknown",
    pricing_tier: dim[2] ?? undefined,
    input_tokens: Number(dim[3]) || 0,
    output_tokens: Number(dim[4]) || 0,
    cached_input_tokens: Number(dim[5]) || 0,
    cache_creation_input_tokens: Number(dim[6]) || 0,
    reasoning_output_tokens: Number(dim[7]) || 0,
    // Trailing slot (2026-11-15): the measured-cache coverage signal. A
    // missing slot degrades to 0 = unmeasured (the wire packer trims trailing
    // zeros, so a real observed=0 dim arrives slotless); the fold's actual
    // gate is the evidence pool — without uploaded pools every row stays at
    // the ceiling.
    cache_observed_input_tokens: dim.length > 8 ? Math.max(0, Number(dim[8]) || 0) : 0,
    priority_input_tokens: dim.length > 9 ? Number(dim[9]) || 0 : 0,
    priority_cached_input_tokens: dim.length > 10 ? Number(dim[10]) || 0 : 0,
    priority_cache_creation_input_tokens: dim.length > 11 ? Number(dim[11]) || 0 : 0,
    priority_output_tokens: dim.length > 12 ? Number(dim[12]) || 0 : 0,
    priority_reasoning_output_tokens: dim.length > 13 ? Number(dim[13]) || 0 : 0,
    total_tokens: 0,
    conversations: 0,
  };
}

function costOfDim(dim: CompactSummary["cost_dims"][number]): number {
  return computeRowCost(dimToRow(dim));
}

// ── TRAE cache-fold evidence ─────────────────────────────────────────────────
// The uploaded per-edition, per-model pools (tokentracker_account_trae_evidence,
// fed by src/lib/trae-fold-evidence.js through the ingest). Without them the
// account view priced TRAE's unreported cache at the list-price ceiling —
// trae-cn $6,003 of the owner's $10,292 account total while 本机数据 (which
// folds with the same evidence) showed a quarter of that. Semantics must stay
// in lockstep with foldTraeRowCost in src/lib/local-api.js.
interface TraeEvidencePool { hits: number; volume: number; }
interface TraeEditionEvidence { byModel: Record<string, TraeEvidencePool>; recognizedRate: number; }
type TraeEvidenceState = Record<string, TraeEditionEvidence>;

const EVIDENCE_TTL_MS = 5 * 60_000; // matches TRAE_FOLD_REFRESH_MS locally
const evidenceCache = new Map<string, { fetchedAt: number; value: TraeEvidenceState }>();
const evidenceInFlight = new Map<string, Promise<TraeEvidenceState>>();

async function fetchTraeEvidence(
  client: ReturnType<typeof createClient>,
  userId: string,
  epoch = "",
): Promise<TraeEvidenceState> {
  // The fold evidence is cached per account, so the key must carry the data
  // version as well: an upload that carries new evidence must be visible on
  // the very next read instead of waiting out the evidence TTL.
  const evidenceKey = `${Number((globalThis as any)?.__ttAccountDataVersion || 0)}\0${epoch}\0${userId}`;
  const cached = evidenceCache.get(evidenceKey);
  if (cached && Date.now() - cached.fetchedAt < EVIDENCE_TTL_MS) return cached.value;
  const existing = evidenceInFlight.get(evidenceKey);
  if (existing) return existing;
  const pending = (async () => {
    try {
      const data = await readTraeEvidenceRows(client, userId);
      const state: TraeEvidenceState = {};
      for (const row of (data ?? []) as Array<{ edition: string; model: string; hits: number | string; volume: number | string }>) {
        const edition = String(row.edition || "");
        if (edition !== "trae-cn" && edition !== "trae") continue;
        const volume = Number(row.volume) || 0;
        if (!(volume > 0)) continue;
        const model = String(row.model || "");
        const slot = state[edition] || (state[edition] = { byModel: {}, recognizedRate: 0 });
        const acc = slot.byModel[model] || { hits: 0, volume: 0 };
        acc.hits += Number(row.hits) || 0;
        acc.volume += volume;
        slot.byModel[model] = acc;
      }
      // Recognized hit rate (owner ruling 2026-11-07): the median across the
      // edition's own fielded models — applied to models with no fielded
      // history. Never borrowed across editions, never fabricated.
      for (const edition of Object.keys(state)) {
        const rates = Object.values(state[edition].byModel)
          .filter((acc) => acc.volume > 0)
          .map((acc) => Math.min(Math.max(acc.hits / acc.volume, 0), 1))
          .sort((a, b) => a - b);
        if (rates.length) {
          const mid = Math.floor(rates.length / 2);
          state[edition].recognizedRate = rates.length % 2
            ? rates[mid]
            : (rates[mid - 1] + rates[mid]) / 2;
        }
      }
      evidenceCache.set(evidenceKey, { fetchedAt: Date.now(), value: state });
      if (evidenceCache.size > 64) {
        const oldest = evidenceCache.keys().next().value;
        if (oldest) evidenceCache.delete(oldest);
      }
      return state;
    } catch (error) {
      // W5-R2: a partial/empty evidence pool must never be published as a
      // complete accurate amount. Fail closed instead of dropping to ceiling.
      throw new Error(`TRAE evidence read failed: ${(error as Error).message}`);
    }
  })().finally(() => evidenceInFlight.delete(evidenceKey));
  evidenceInFlight.set(evidenceKey, pending);
  return pending;
}

// Port of foldTraeRowCost (src/lib/local-api.js), at dim granularity: the dims
// aggregate the same (source, model, pricing_tier) rows the local fold walks,
// and computeRowCost is linear in the token columns, so the fold is exact up
// to one deviation — coverage is the dim's summed ratio instead of per-row.
// TRAE-family dims mix reported and unreported rows only in the deepseek
// family, whose rates are small; the deviation is documented in the batch
// ledger rather than approximated away.
function foldTraeRowCost(
  row: GroupedRow & { cache_observed_input_tokens: number | null },
  cost: number,
  evidence: TraeEvidenceState,
): number {
  const source = String(row?.source || "").toLowerCase();
  if (source !== "trae" && source !== "trae-cn") return cost;
  // Chains that do not carry the coverage signal (the leaderboard rollup
  // family) must keep the ceiling: folding without coverage would
  // double-discount exactly the best-reported rows.
  if (row?.cache_observed_input_tokens == null) return cost;
  const model = String(row?.model || "");
  // Row-level measured-coverage gate (owner review 2026-11-07): computeRowCost
  // already bills the row's MEASURED cache at the cache rate, so a row whose
  // cache read was reported must never be folded again — the old whole-row
  // factor double-discounted exactly the best-covered months and folded
  // output/reasoning, which are not cacheable.
  const inputSide = (Number(row?.input_tokens) || 0) +
    (Number(row?.cached_input_tokens) || 0) +
    (Number(row?.cache_creation_input_tokens) || 0);
  if (!(inputSide > 0)) return cost;
  const observed = Math.max(0, Number(row.cache_observed_input_tokens) || 0);
  const coverage = Math.min(observed / inputSide, 1);
  if (coverage >= 0.5) return cost; // measured truth — priced by computeRowCost already
  // Clamp to the fresh input column: cache-creation volume is part of the
  // input side but not of the fresh column, and an unclamped unmeasured could
  // exceed it — the proportional fold would then over-draw the input leg and
  // go negative. Under-folding by the creation share is the conservative side.
  const unmeasured = Math.min(inputSide - observed, Number(row?.input_tokens) || 0);
  if (!(unmeasured > 0)) return cost;
  // Evidence priority, scoped to the row's OWN edition: the model's own
  // fielded history; without it, the edition's recognized rate (median across
  // that edition's fielded models). Never the other edition's pool.
  const editionState = evidence?.[source];
  const modelKey = model.toLowerCase().replace(/_/g, "-");
  const acc = editionState?.byModel?.[model]
    || editionState?.byModel?.[modelKey]
    || Object.entries(editionState?.byModel || {}).find(([k]) => k.toLowerCase().replace(/_/g, "-") === modelKey)?.[1];
  // 无证据兜底（站主裁定 2026-12-22，替换「无证据=顶格牌价」）：TRAE 是积分制
  // 来源，绝大多数行不上报缓存，按 0 缓存顶格计价会把包月额度算成天价账单。
  // 优先级（站主裁定 2026-12-22，两级）：本用户本模型实测 → 无证据用社区常态中位数 90%
  // （coding agent trace 加权 prefix 命中 95.7%，68 组 agent×model 中 61 组 ≥90%；
  // Copilot 生产 trace 90%）。官方 cache_read/input 只是价格比，不当命中率用。
  // 常量写在函数体内：本文件、其他副本与 parity 测试抽出的函数体逻辑必须逐字一致。
  const COMMUNITY_CACHE_HIT_RATE_FALLBACK = 0.9;
  const measuredRate = acc && acc.volume > 0
    ? Math.min(Math.max(acc.hits / acc.volume, 0), 1)
    : 0;
  const h = measuredRate > 0 ? measuredRate : COMMUNITY_CACHE_HIT_RATE_FALLBACK;
  if (!(h > 0)) return cost;
  const pricing = getRowPricing({ model, source: row.source, pricing_tier: row.pricing_tier });
  const inputRate = Number(pricing?.input);
  const cacheRate = Number(pricing?.cache_read);
  if (!(inputRate > 0) || !Number.isFinite(cacheRate) || cacheRate < 0) return cost;
  const discount = Math.min(cacheRate / inputRate, 1);
  // Fold ONLY the unmeasured input-side volume, at the row's OWN effective
  // input price: derive it from the row (cost minus the cost of everything
  // but input) so time-of-use and other row-level rate adjustments are
  // inherited — repricing at the naive list rate produced negative folds on
  // off-peak DeepSeek rows (owner-reported 2026-11-07).
  const fresh = Number(row?.input_tokens) || 0;
  if (!(fresh > 0)) return cost;
  const costWithoutInput = computeRowCost({ ...row, input_tokens: 0 });
  const inputLegCost = cost - costWithoutInput;
  if (!(inputLegCost > 0)) return cost;
  const unmeasuredCost = inputLegCost * (unmeasured / fresh);
  const foldFactor = (1 - h) + h * discount;
  return cost - unmeasuredCost + unmeasuredCost * foldFactor;
}

export default async function (req: Request): Promise<Response> {
  if (req.method === "OPTIONS")
    return new Response(null, { status: 204, headers: corsHeaders });
  if (req.method !== "GET") return json({ error: "Method not allowed" }, 405);

  const url = new URL(req.url);
  let from = url.searchParams.get("from") || "";
  const to = url.searchParams.get("to") || "";
  if (!from || !to) return json({ error: "Missing from/to" }, 400);
  // Bound the span: every distinct range is a cold fill for the shared PG
  // cache and a full-history scan, so arbitrary from/to must not be accepted
  // verbatim. 3 years covers every real "total" view for years to come.
  const MAX_RANGE_DAYS = 1095;
  const fromMs = Date.parse(`${from}T00:00:00Z`);
  const toMs = Date.parse(`${to}T00:00:00Z`);
  if (Number.isFinite(fromMs) && Number.isFinite(toMs) && toMs > fromMs) {
    const maxFromMs = toMs - MAX_RANGE_DAYS * 86_400_000;
    if (fromMs < maxFromMs) from = new Date(maxFromMs).toISOString().slice(0, 10);
  }
  const tz = url.searchParams.get("tz") || null;
  const tzOffsetRaw = url.searchParams.get("tz_offset_minutes");
  const tzOffsetMinutes = tzOffsetRaw != null && tzOffsetRaw !== "" ? Number(tzOffsetRaw) : null;
  const allTime = url.searchParams.get("all_time") === "1" || url.searchParams.get("all_time") === "true";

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
    ...(anonKey ? { headers: { apikey: anonKey } } : {}),
  });

  const userId = await verifiedUserIdFromJwt(req.headers.get("Authorization"));
  if (!userId) return json({ error: "Unauthorized" }, 401);

  let cloudAccess;
  try { cloudAccess = await cloudReadAccess(client, userId, "daily"); }
  catch { return json({ error: "Cloud access unavailable", code: "cloud_access_unavailable" }, 503); }
  if (!cloudAccess.ok) return cloudFailure(cloudAccess, corsHeaders);
  const historyFailure = cloudHistoryFailure(cloudAccess, to);
  if (historyFailure) return cloudFailure(historyFailure, corsHeaders);
  if (cloudAccess.available_from && from < cloudAccess.available_from) from = cloudAccess.available_from;

  // The v2 RPC resolves and validates device ownership in the same database
  // statement as aggregation, avoiding a second PostgREST connection.
  const rawDeviceId = url.searchParams.get("device_id");
  const requestedDeviceId = rawDeviceId && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(rawDeviceId)
    ? rawDeviceId
    : null;
  const clusterId = (url.searchParams.get("cluster_id") || "").trim() || null;
  const scopeParam = (url.searchParams.get("scope") || "").trim().toLowerCase() || null;

  // Range for requested [from, to]; widen ±1 day to capture TZ-shifted
  // edge hours for non-UTC callers.
  const startDate = new Date(`${from}T00:00:00Z`);
  startDate.setUTCDate(startDate.getUTCDate() - 1);
  const nextDay = new Date(`${to}T00:00:00Z`);
  nextDay.setUTCDate(nextDay.getUTCDate() + 2);
  const rangeStart = startDate.toISOString();
  const rangeEnd = nextDay.toISOString();

  const priceScopedPayload = async (
    rpcName: string,
    rpcArgs: Record<string, unknown>,
  ) => {
    const { value: scopedResult } = await runConsistentAccountRead(client, async (epoch) => {
      const { data: payload, error: rpcErr } = await client.database.rpc(rpcName, rpcArgs);
      if (rpcErr) throw new Error(rpcErr.message);
      const evidence = await fetchTraeEvidence(client, userId, epoch);
      return { payload: (payload || {}) as { dims?: any[]; components?: any[]; reported?: any[] }, evidence };
    });
    const rawDims = Array.isArray(scopedResult.payload.dims) ? scopedResult.payload.dims : [];
    const dimsInRange = rawDims.filter((r) => String(r.bucket || "") >= from && String(r.bucket || "") <= to);
    const foldedDims = new Map<string, any>();
    for (const r of dimsInRange) {
      // Dated-price models are folded per price step: the scoped wire keeps the
      // day in `bucket`, so keep it as the row's pricing anchor instead of
      // merging every day into one row priced at the base rate.
      const datedDay = datedPricingKey(String(r.model || "")) ? datedPriceDay({ bucket: r.bucket }) : "";
      const k = componentKey("", r.source, r.model, r.pricing_tier) + (datedDay ? `|${datedDay}` : "");
      const ex = foldedDims.get(k);
      if (!ex) {
        foldedDims.set(k, { ...r, bucket: "", ...(datedDay ? { pricing_day: datedDay } : {}) });
      } else {
        for (const col of ["total_tokens", "input_tokens", "output_tokens", "cached_input_tokens", "cache_creation_input_tokens", "reasoning_output_tokens", "cache_observed_input_tokens", "conversations"]) {
          ex[col] = (Number(ex[col]) || 0) + (Number(r[col]) || 0);
        }
        ex.total_cost_usd = (Number(ex.total_cost_usd) || 0) + (Number(r.total_cost_usd) || 0);
      }
    }
    const components = componentsByDim(componentsInRange(
      Array.isArray(scopedResult.payload.components) ? scopedResult.payload.components : [], from, to));
    const reported = reportedCostsByKey(componentsInRange(
      Array.isArray(scopedResult.payload.reported) ? scopedResult.payload.reported : [], from, to), false);
    const deps = { computeRowCost, getRowPricing };
    const mainKeys = new Set([...foldedDims.values()].map((row) => componentKey("", row.source, row.model, row.pricing_tier)));
    assertComponentsCovered(mainKeys, components, false);
    assertReportedComponentsCovered(mainKeys, reported, false);
    let scopedCost = 0;
    let scopedTokens = 0;
    for (const row of foldedDims.values()) {
      scopedTokens += Number(row.total_tokens) || 0;
      const source = String(row.source || "").toLowerCase();
      const dimKey = componentKey("", row.source, row.model, row.pricing_tier);
      scopedCost += source === "trae" || source === "trae-cn"
        ? componentCostForRow({ bucket: "", ...row }, scopedResult.evidence, components, deps, { useBucket: false, checkTotalTokens: false })
        : AUTHORITATIVE_COST_SOURCES.has(source)
          ? reportedOrEstimated(row, dimKey, reported, deps, { checkTotalTokens: false })
          : String(source || "").toLowerCase() === "openai" ? reportedCostOrZero(row, dimKey, reported, deps, { checkTotalTokens: false }) : computeRowCost(row);
    }
    return { total_tokens: scopedTokens, total_cost_usd: scopedCost.toFixed(6) };
  };

  if (clusterId) {
    try {
      const totals = await priceScopedPayload("account_cluster_pricing_payload", {
        p_user_id: userId,
        p_cluster_id: clusterId,
        p_from: rangeStart,
        p_to: rangeEnd,
        p_tz: tz,
        p_offset_min: tzOffsetMinutes,
      });
      return json({ from, to, cluster_id: clusterId, totals });
    } catch (e) {
      return json({ error: (e as Error).message }, 500);
    }
  }

  if (scopeParam === "unowned") {
    try {
      const totals = await priceScopedPayload("account_unowned_pricing_payload", {
        p_user_id: userId,
        p_from: rangeStart,
        p_to: rangeEnd,
        p_tz: tz,
        p_offset_min: tzOffsetMinutes,
      });
      return json({ from, to, scope: "unowned", totals });
    } catch (e) {
      return json({ error: (e as Error).message }, 500);
    }
  }

  // Anchor rolling windows to the caller's local "today" (matches daily
  // buckets which are keyed by local day via zonedDayKey).
  const todayStr = zonedDayKey(new Date().toISOString(), tz, tzOffsetMinutes);
  const todayUtcMidnight = new Date(`${todayStr}T00:00:00Z`);
  const thirtyAgo = new Date(todayUtcMidnight);
  thirtyAgo.setUTCDate(thirtyAgo.getUTCDate() - 29);
  const thirtyAgoStr = thirtyAgo.toISOString().slice(0, 10);
  // Widen ±1 UTC day around the local-day boundary for query safety.
  const rollingStartDate = new Date(`${(thirtyAgoStr < from ? thirtyAgoStr : from)}T00:00:00Z`);
  rollingStartDate.setUTCDate(rollingStartDate.getUTCDate() - 1);
  const rollingEndAnchor = to > todayStr ? new Date(`${to}T00:00:00Z`) : todayUtcMidnight;
  const rollingEndDate = new Date(rollingEndAnchor);
  rollingEndDate.setUTCDate(rollingEndDate.getUTCDate() + 2);
  const rollingStart = rollingStartDate.toISOString();
  const rollingEndNext = rollingEndDate;

  const reportedParams = {
    userId, deviceId: requestedDeviceId, fromIso: rollingStart,
    toIso: rollingEndNext.toISOString(), trunc: "day" as const, tz, offsetMinutes: tzOffsetMinutes,
  };
  let readBundle: {
    compact: CompactSummary;
    evidence: TraeEvidenceState;
    components: ReturnType<typeof componentsByDim>;
    reported: ReturnType<typeof reportedCostsByKey>;
    quality: { dated: QualityDatedRow[]; undated: QualityUndatedRow[] };
  };
  try {
    ({ value: readBundle } = await runConsistentAccountRead(client, async (epoch) => {
      const compact = await fetchCompactSummary(client, userId, requestedDeviceId, rollingStart, rollingEndNext.toISOString(), from, to, tz, tzOffsetMinutes, epoch);
      const evidence = await fetchTraeEvidence(client, userId, epoch);
      const components = componentsByDim(componentsInRange(await fetchAccountPricingComponents(client, {
        userId,
        deviceId: requestedDeviceId,
        fromIso: rollingStart,
        toIso: rollingEndNext.toISOString(),
        trunc: "day",
        tz,
        offsetMinutes: tzOffsetMinutes,
      }), from, to));
      const reported = reportedCostsByKey(
        componentsInRange(await fetchAccountReportedCosts(client, reportedParams), from, to), false);
      const hasAstudio = compact.cost_dims.some((d) => String(d[0] || "").toLowerCase() === "astudio");
      const quality = await fetchAccountQuality(
        client, userId, requestedDeviceId, rollingStart, rollingEndNext.toISOString(),
        from, to, tz, tzOffsetMinutes, allTime, epoch, allTime || hasAstudio,
      );
      return { compact, evidence, components, reported, quality };
    }));
  } catch (e) {
    return json({ error: (e as Error).message }, 500);
  }
  const { compact, evidence, components, reported, quality } = readBundle;
  const rt = compact.range_totals;
  const num = (key: string) => Number(rt[key]) || 0;
  const deps = { computeRowCost, getRowPricing };
  const summaryParts = compact.pricing_parts && compact.pricing_parts.length
    ? compact.pricing_parts
    : [{ pricing_day: "", cost_dims: compact.cost_dims }];
  const mainKeys = new Set(compact.cost_dims.map((dim) => componentKey("", dim[0], dim[1], dim[2])));
  assertComponentsCovered(mainKeys, components, false);
  assertReportedComponentsCovered(mainKeys, reported, false);
  let totalCost = 0;
  for (const part of summaryParts) for (const dim of part.cost_dims) {
    const row = dimToRow(dim, part.pricing_day);
    const source = String(row.source || "").toLowerCase();
    const dimKey = componentKey("", row.source, row.model, row.pricing_tier);
    totalCost += source === "trae" || source === "trae-cn"
      ? componentCostForRow({ bucket: "", ...row }, evidence, components, deps, { useBucket: false, checkTotalTokens: false })
      : AUTHORITATIVE_COST_SOURCES.has(source)
        ? reportedOrEstimated(row, dimKey, reported, deps, { checkTotalTokens: false })
        : String(source || "").toLowerCase() === "openai" ? reportedCostOrZero(row, dimKey, reported, deps, { checkTotalTokens: false }) : computeRowCost(row);
  }

  const datedUnknown = quality.dated.some((r) => r.conversation_count_unknown === true);
  const datedPartial = quality.dated.some((r) => r.cost_is_partial === true);
  const undatedRows = allTime ? quality.undated.filter((r) => Number(r.total_tokens) > 0) : [];
  const undatedTotals = {
    input_tokens: 0,
    cached_input_tokens: 0,
    cache_creation_input_tokens: 0,
    output_tokens: 0,
    reasoning_output_tokens: 0,
    total_tokens: 0,
  };
  for (const row of undatedRows) {
    undatedTotals.input_tokens += Number(row.input_tokens) || 0;
    undatedTotals.cached_input_tokens += Number(row.cached_input_tokens) || 0;
    undatedTotals.cache_creation_input_tokens += Number(row.cache_creation_input_tokens) || 0;
    undatedTotals.output_tokens += Number(row.output_tokens) || 0;
    undatedTotals.reasoning_output_tokens += Number(row.reasoning_output_tokens) || 0;
    undatedTotals.total_tokens += Number(row.total_tokens) || 0;
  }
  const totals: Record<string, any> = {
    total_tokens: num("total_tokens") + undatedTotals.total_tokens,
    billable_total_tokens: num("total_tokens") + undatedTotals.total_tokens,
    total_cost_usd: totalCost,
    input_tokens: num("input_tokens") + undatedTotals.input_tokens,
    output_tokens: num("output_tokens") + undatedTotals.output_tokens,
    cached_input_tokens: num("cached_input_tokens") + undatedTotals.cached_input_tokens,
    cache_creation_input_tokens: num("cache_creation_input_tokens") + undatedTotals.cache_creation_input_tokens,
    reasoning_output_tokens: num("reasoning_output_tokens") + undatedTotals.reasoning_output_tokens,
    conversation_count: num("conversation_count"),
    ...(datedUnknown || undatedRows.length > 0 ? { conversation_count_unknown: true } : {}),
    ...(datedPartial || undatedRows.length > 0 ? { cost_is_partial: true } : {}),
    ...(undatedRows.length > 0 ? { date_unknown_tokens: undatedTotals.total_tokens } : {}),
  };
  const undated = undatedRows.length > 0
    ? {
        ...undatedTotals,
        date_quality: undatedRows.every((r) => r.date_quality === undatedRows[0].date_quality)
          ? undatedRows[0].date_quality
          : "unknown",
        token_split_unknown: undatedRows.some((r) => r.token_split_unknown === true),
        conversation_count_unknown: true,
        cost_is_partial: true,
        total_cost_usd: "0.000000",
      }
    : null;

  const byDay = new Map<string, DayRoll>();
  for (const [day, tokens, conversations] of compact.day_rollup) {
    byDay.set(day, {
      billable_total_tokens: Number(tokens) || 0,
      conversation_count: Number(conversations) || 0,
    });
  }

  const collectDays = (n: number) => {
    const out: DayRoll[] = [];
    for (let i = n - 1; i >= 0; i--) {
      const d = new Date(todayUtcMidnight);
      d.setUTCDate(d.getUTCDate() - i);
      const dd = byDay.get(d.toISOString().slice(0, 10));
      if (dd) out.push(dd);
    }
    return out;
  };
  const sumDays = (days: DayRoll[]) =>
    days.reduce(
      (a, r) => {
        a.billable_total_tokens += r.billable_total_tokens;
        a.conversation_count += r.conversation_count;
        return a;
      },
      { billable_total_tokens: 0, conversation_count: 0 },
    );

  const l7 = collectDays(7);
  const l30 = collectDays(30);
  const l7t = sumDays(l7);
  const l30t = sumDays(l30);
  const l7from = new Date(todayUtcMidnight);
  l7from.setUTCDate(l7from.getUTCDate() - 6);
  const l30from = new Date(todayUtcMidnight);
  l30from.setUTCDate(l30from.getUTCDate() - 29);

  return json({
    from,
    to,
    days: num("active_days"),
    totals: { ...totals, total_cost_usd: totalCost.toFixed(6) },
    ...(undated ? { undated } : {}),
    rolling: {
      last_7d: {
        from: l7from.toISOString().slice(0, 10),
        to: todayStr,
        active_days: l7.length,
        totals: l7t,
      },
      last_30d: {
        from: l30from.toISOString().slice(0, 10),
        to: todayStr,
        active_days: l30.length,
        totals: l30t,
        avg_per_active_day:
          l30.length > 0 ? Math.round(l30t.billable_total_tokens / l30.length) : 0,
      },
    },
  });
}
