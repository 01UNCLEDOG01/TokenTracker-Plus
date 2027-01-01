/**
 * Tokentracker leaderboard profile (DETAIL).
 *
 * Aggregates a single user's hourly rows into a rich profile payload used by
 * the in-page profile modal: hero totals, streak, best day, model favorites,
 * per-provider breakdown, 365-day activity heatmap and a period-scoped daily
 * trend.
 *
 * Previous implementation returned the existing snapshot row. The modal
 * needs time-series data the snapshot table doesn't carry, so the usage rows
 * come from the shared `account_usage_grouped(_cached)` RPC: Postgres does the
 * two-class cross-device aggregation at DAY grain (the modal only aggregates
 * by day), and repeat modal opens hit the shared 30s cache instead of
 * re-walking up to 60 pages of raw hourly rows per view.
 *
 * Pricing tables are inline-mirrored from `tokentracker-leaderboard-refresh.ts`
 * to keep `getModelPricing` / `computeRowCost` byte-for-byte aligned across
 * cloud aggregators. Memory: feedback_model_pricing_sync — every edit here
 * MUST be mirrored to refresh.ts and src/lib/local-api.js.
 */
import { createClient } from "npm:@insforge/sdk";
import { fetchAccountPricingComponents, componentsByKey, componentCostForRow, readTraeEvidenceRows, AUTHORITATIVE_COST_SOURCES, fetchAccountReportedCosts, reportedCostsByKey, reportedOrEstimated, reportedCostOrZero, componentKey, assertComponentsCovered, assertReportedComponentsCovered, runConsistentAccountRead } from "./_shared/account-pricing-components.ts";

const SOURCES_WITH_AUTHORITATIVE_COST = new Set(["grok", "cline", "qoder"]);

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
  "Access-Control-Allow-Headers":
    "Content-Type, Authorization, apikey, x-tokentracker-device-token-hash",
};
const PRIVACY_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BLOCKED_LEADERBOARD_USER_IDS = new Set(
  (Deno.env.get("LEADERBOARD_BLOCKED_USER_IDS") ?? "")
    .split(",")
    .map((id) => id.trim())
    // The list is passed to a uuid[] RPC parameter; a stray non-UUID must not
    // turn the whole privacy read into a 500.
    .filter((id) => PRIVACY_UUID_RE.test(id)),
);

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

function b64urlToBytes(s: string): Uint8Array<ArrayBuffer> {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/");
  const pad = (4 - (b64.length % 4)) % 4;
  const raw = atob(b64 + "=".repeat(pad));
  const out = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

async function verifyCallerUserId(req: Request): Promise<string | null> {
  const auth = req.headers.get("Authorization") ?? "";
  const token = auth.replace(/^Bearer\s+/i, "").trim();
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
    const payloadStr = new TextDecoder().decode(b64urlToBytes(parts[1]));
    const payload = JSON.parse(payloadStr) as Record<string, unknown>;
    if (typeof payload.exp === "number" && Date.now() / 1000 > payload.exp) return null;
    const sub = payload.sub;
    return typeof sub === "string" && sub.length > 0 ? sub : null;
  } catch {
    return null;
  }
}

function getClient() {
  const serviceRoleKey = Deno.env.get("INSFORGE_SERVICE_ROLE_KEY");
  const anonKey = Deno.env.get("INSFORGE_ANON_KEY") ?? Deno.env.get("ANON_KEY");
  return createClient({
    baseUrl: Deno.env.get("INSFORGE_BASE_URL")!,
    edgeFunctionToken: serviceRoleKey,
    anonKey: anonKey ?? undefined,
    isServerMode: true,
  });
}

// ─────────────────────────── Pricing (mirror from refresh.ts) ──────────────────────────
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

interface UsageRow {
  source: string;
  model: string;
  total_tokens: number | null;
  input_tokens: number | null;
  output_tokens: number | null;
  cached_input_tokens: number | null;
  cache_creation_input_tokens: number | null;
  reasoning_output_tokens: number | null;
  total_cost_usd?: number | null;
  pricing_tier?: string;
  // Measured-cache coverage (2026-11-15): account_usage_grouped carries it for
  // the TRAE cache fold. This file reads grouped rows as objects (not the
  // packed wire), so the field is present whenever the deployed SQL has the
  // column; absent (pre-deploy SQL) → the fold skips, the safe side.
  cache_observed_input_tokens?: number | null;
}

// One row per (UTC day, source, model) as returned by account_usage_grouped
// with p_trunc="day" and no tz override.
interface GroupedRow extends UsageRow {
  bucket: string;
}

// ── TRAE cache-fold evidence ─────────────────────────────────────────────────
// Byte-for-byte aligned with tokentracker-account-summary.ts (the pricing
// copies are deliberately per-file; test/edge-pricing-parity.test.js pins the
// shared parts). Semantics must stay in lockstep with foldTraeRowCost in
// src/lib/local-api.js — owner report 2026-11-15: without the uploaded pools
// the account surfaces priced TRAE's unreported cache at the list-price
// ceiling. The profile reads account_usage_grouped directly, so its rows carry
// the coverage signal once the SQL is deployed.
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
      throw new Error(`TRAE evidence read failed: ${(error as Error).message}`);
    }
  })().finally(() => evidenceInFlight.delete(evidenceKey));
  evidenceInFlight.set(evidenceKey, pending);
  return pending;
}

// Port of foldTraeRowCost (src/lib/local-api.js), at day-dim granularity. See
// the summary copy for the deviation note (dim coverage vs per-row).
function foldTraeRowCost(
  row: UsageRow,
  cost: number,
  evidence: TraeEvidenceState,
): number {
  const source = String(row?.source || "").toLowerCase();
  if (source !== "trae" && source !== "trae-cn") return cost;
  if (row?.cache_observed_input_tokens == null) return cost;
  const model = String(row?.model || "");
  const inputSide = (Number(row?.input_tokens) || 0) +
    (Number(row?.cached_input_tokens) || 0) +
    (Number(row?.cache_creation_input_tokens) || 0);
  if (!(inputSide > 0)) return cost;
  const observed = Math.max(0, Number(row.cache_observed_input_tokens) || 0);
  const coverage = Math.min(observed / inputSide, 1);
  if (coverage >= 0.5) return cost;
  const unmeasured = Math.min(inputSide - observed, Number(row?.input_tokens) || 0);
  if (!(unmeasured > 0)) return cost;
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
  const fresh = Number(row?.input_tokens) || 0;
  if (!(fresh > 0)) return cost;
  const costWithoutInput = computeRowCost({ ...row, input_tokens: 0 });
  const inputLegCost = cost - costWithoutInput;
  if (!(inputLegCost > 0)) return cost;
  const unmeasuredCost = inputLegCost * (unmeasured / fresh);
  const foldFactor = (1 - h) + h * discount;
  return cost - unmeasuredCost + unmeasuredCost * foldFactor;
}

function computeRowCost(row: UsageRow): number {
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

/** Map raw `source` to the canonical bucket used by the modal's by_provider list. */
const KNOWN_SOURCES = new Set([
  "acode", "codex", "claude", "gemini", "cursor", "opencode", "openclaw",
  "hermes", "kiro", "copilot", "pi-anthropic", "pi-github-copilot",
  "pi-copilot", "kimi", "droid", "dumate",
  "zcode", "dsh", "trae-cn", "workbuddy", "workbuddy-ai",
  "antigravity", "qoder", "qoder-cn", "codearts", "agent2api", "openai",
]);
function canonicalSource(s: string) {
  const norm = String(s || "").trim().toLowerCase();
  if (norm === "trae_cn") return "trae-cn";
  if (norm === "qoder_cn") return "qoder-cn";
  if (norm === "workbuddy_ai") return "workbuddy-ai";
  if (norm === "openai") return "codex";
  return KNOWN_SOURCES.has(norm) ? norm : "other";
}

// Account-level sources (data from a per-ACCOUNT cloud API, e.g. Cursor's usage
// CSV — NOT machine-local logs) are stored IDENTICALLY on every device that
// synced them, so they must be DEDUPED across devices, not summed. Machine-level
// sources are real independent per-machine work and SUM across active devices.
// The dedup itself now runs inside the account_usage_grouped RPC; this constant
// remains as the parity anchor checked against src/lib/source-metadata.js, the
// RPC, and tokentracker-leaderboard-refresh.ts
// (parity: test/account-source-parity.test.js).
// deno-lint-ignore no-unused-vars
const ACCOUNT_LEVEL_SOURCES = new Set<string>(["cursor", "trae-cn"]);

// A leaderboard row can name the device it represents (`?device_id=…`); the
// value reaches a uuid parameter, so reject anything that is not one instead
// of letting the RPC throw.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ─────────────────────────── Window bounds ──────────────────────────
function normalizeTimeZone(value: string | null): string | null {
  const timeZone = value?.trim();
  if (!timeZone) return null;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone }).format(new Date(0));
    return timeZone;
  } catch {
    return null;
  }
}

function normalizeTimeZoneOffset(value: string | null): number | null {
  if (value == null || value === "") return null;
  const offset = Number(value);
  if (!Number.isFinite(offset) || Math.abs(offset) > 14 * 60) return null;
  return Math.trunc(offset);
}

function zonedDayKey(date: Date, timeZone: string | null, offsetMinutes: number | null): string {
  if (timeZone) {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(date);
    const year = parts.find((part) => part.type === "year")?.value;
    const month = parts.find((part) => part.type === "month")?.value;
    const day = parts.find((part) => part.type === "day")?.value;
    if (year && month && day) return `${year}-${month}-${day}`;
  }
  const shifted = offsetMinutes == null
    ? date
    : new Date(date.getTime() + offsetMinutes * 60_000);
  return shifted.toISOString().slice(0, 10);
}

function addCalendarDays(day: string, amount: number): string {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + amount);
  return date.toISOString().slice(0, 10);
}

function windowBoundsForPeriod(period: string, todayDay: string): { from_day: string; to_day: string } {
  const now = new Date(`${todayDay}T00:00:00Z`);
  if (period === "week") {
    const d = new Date(now);
    d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7)) /* ISO Mon-start, matches leaderboard-refresh+dashboard */;
    const from = d.toISOString().slice(0, 10);
    d.setUTCDate(d.getUTCDate() + 6);
    return { from_day: from, to_day: d.toISOString().slice(0, 10) };
  }
  if (period === "month") {
    const from = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}-01`;
    const to = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0))
      .toISOString()
      .slice(0, 10);
    return { from_day: from, to_day: to };
  }
  // total: use heatmap range (365 days) — caller uses this same bound for trend
  const heatmapStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  heatmapStart.setUTCDate(heatmapStart.getUTCDate() - 364);
  return {
    from_day: heatmapStart.toISOString().slice(0, 10),
    to_day: todayDay,
  };
}

/** Compute current & longest consecutive-day streaks within a date set. */
function computeStreak(daysWithActivity: Set<string>, todayDay: string): { current_days: number; longest_days: number } {
  const todayUTC = new Date(`${todayDay}T00:00:00Z`);
  // Current: start from today; if today has nothing, allow yesterday as starting point.
  let cursor = new Date(todayUTC);
  let current = 0;
  if (!daysWithActivity.has(cursor.toISOString().slice(0, 10))) {
    cursor.setUTCDate(cursor.getUTCDate() - 1);
  }
  while (daysWithActivity.has(cursor.toISOString().slice(0, 10))) {
    current += 1;
    cursor.setUTCDate(cursor.getUTCDate() - 1);
  }
  // Longest: walk all days chronologically.
  const sorted = Array.from(daysWithActivity).sort();
  let longest = 0;
  let run = 0;
  let prev: Date | null = null;
  for (const d of sorted) {
    const dt = new Date(d + "T00:00:00Z");
    if (prev && dt.getTime() - prev.getTime() === 86_400_000) {
      run += 1;
    } else {
      run = 1;
    }
    if (run > longest) longest = run;
    prev = dt;
  }
  return { current_days: current, longest_days: longest };
}

// ─────────────────────────── Main handler ──────────────────────────
// deno-lint-ignore no-explicit-any
async function fetchDailyGroupedRows(
  client: any,
  userId: string,
  rangeStartIso: string,
  rangeEndIso: string,
  timeZone: string | null,
  timeZoneOffsetMinutes: number | null,
  deviceId: string | null = null,
): Promise<GroupedRow[]> {
  // The two-class cross-device aggregation runs in Postgres
  // (account_usage_grouped), matching tokentracker-leaderboard-refresh.ts:
  //   * ACCOUNT-LEVEL sources (cursor, trae-cn): ONE canonical whole row
  //     per (bucket, source, model), across ALL devices (device-independent).
  //   * MACHINE-LEVEL sources: summed across the user's ACTIVE devices
  //     (revoked_at IS NULL), dropping historic device churn.
  // Day grain is enough — the modal only aggregates by day. The cached
  // variant serves repeat modal opens from the shared 30s Postgres cache
  // instead of re-walking raw hourly pages on every view.
  //
  // `deviceId` pins the machine-level arm to one device, so a leaderboard row
  // that represents a single machine (per-device rows, 2026-11-12) opens a
  // modal describing THAT machine instead of repeating the account aggregate.
  let hasActiveDevice = false;
  {
    const { data: devs, error: dErr } = await client.database
      .from("tokentracker_devices")
      .select("id")
      .eq("user_id", userId)
      .is("revoked_at", null)
      .limit(1);
    if (dErr) throw new Error(dErr.message);
    hasActiveDevice = Array.isArray(devs) && devs.length > 0;
  }

  // account_usage_grouped_v2 (backing the cached variant) short-circuits to
  // [] for users with no active devices — but account-level history (cursor)
  // is device-independent and must still show on their profile. The uncached
  // array variant with an empty id list returns exactly that account branch.
  const common = {
    p_user_id: userId,
    p_from: rangeStartIso,
    p_to: rangeEndIso,
    p_trunc: "day",
    p_tz: timeZone,
    p_offset_min: timeZoneOffsetMinutes,
  };
  const { data, error } = hasActiveDevice
    ? await client.database.rpc("account_usage_grouped_cached", {
      ...common,
      p_device_id: deviceId && UUID_RE.test(deviceId) ? deviceId : null,
    })
    : await client.database.rpc("account_usage_grouped", { ...common, p_device_ids: [] });
  if (error) throw new Error(error.message);
  return (Array.isArray(data) ? data : []) as GroupedRow[];
}

export default async function (req: Request): Promise<Response> {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders });
  if (req.method !== "GET") return json({ error: "Method not allowed" }, 405);

  const url = new URL(req.url);
  const userId = url.searchParams.get("user_id");
  const periodInput = url.searchParams.get("period") || "week";
  const period = ["week", "month", "total"].includes(periodInput) ? periodInput : "week";
  const timeZone = normalizeTimeZone(url.searchParams.get("tz"));
  const timeZoneOffsetMinutes = normalizeTimeZoneOffset(url.searchParams.get("tz_offset_minutes"));
  // Optional device scope: a per-device leaderboard row opens THIS machine's
  // numbers instead of repeating the account aggregate.
  const requestedDeviceId = url.searchParams.get("device_id");
  const deviceId = requestedDeviceId && UUID_RE.test(requestedDeviceId) ? requestedDeviceId : null;
  const now = new Date();
  const todayDay = zonedDayKey(now, timeZone, timeZoneOffsetMinutes);
  if (!userId) return json({ error: "user_id is required" }, 400);
  if (BLOCKED_LEADERBOARD_USER_IDS.has(userId)) return json({ error: "Not found" }, 404);

  const callerUserId = await verifyCallerUserId(req);
  const isSelf = Boolean(callerUserId && callerUserId === userId);
  const client = getClient();

  // Achievements only need the precomputed badge rows. Keep this authenticated
  // owner-only fast path before every profile/snapshot/hourly query below: the
  // full response scans up to 365 days of raw hourly rows and can take seconds
  // for a heavy user, while user_badges_full is a small indexed lookup.
  if (url.searchParams.get("view") === "badges") {
    if (!isSelf) return json({ error: "Forbidden" }, 403);
    const { data, error } = await client.database.rpc("user_badges_full", {
      p_user_id: userId,
      p_include_unearned: true,
    });
    if (error) return json({ error: "Failed to fetch badges" }, 500);
    return json({
      badges: Array.isArray(data) ? data : [],
      badges_include_unearned: true,
    });
  }

  // The privacy gate lives after the live settings read below. Eligibility is
  // NOT "has a snapshot row": snapshots outlive an opt-out by one refresh
  // cycle, and presence in a materialised ranking is not consent.

  // Hero/identity row: pull display_name + avatar from profile, and
  // anonymous/github flags + url from settings. Badges ride along in the same
  // round-trip: unearned (tier-0 progress) rows are included ONLY for the
  // verified owner. Fail-soft — a badges hiccup must not 500 the profile.
  const [settingsRes, profileRes, badgesRes] = await Promise.all([
    client.database
      .from("tokentracker_user_settings")
      .select("leaderboard_public, leaderboard_anonymous, github_url, show_github_url")
      .eq("user_id", userId)
      .maybeSingle(),
    client.database
      .from("tokentracker_user_profiles")
      .select("display_name, avatar_url")
      .eq("user_id", userId)
      .maybeSingle(),
    client.database
      .rpc("user_badges_full", { p_user_id: userId, p_include_unearned: isSelf })
      .then(
        (res: { data?: unknown; error?: unknown }) => res,
        () => ({ data: null, error: true }),
      ),
  ]);
  const badges = Array.isArray((badgesRes as { data?: unknown }).data)
    ? ((badgesRes as { data?: unknown }).data as Array<Record<string, unknown>>)
    : [];
  const settings = (settingsRes.data || {}) as {
    leaderboard_public?: boolean;
    leaderboard_anonymous?: boolean;
    github_url?: string | null;
    show_github_url?: boolean;
  };
  const profile = (profileRes.data || {}) as {
    display_name?: string | null;
    avatar_url?: string | null;
  };

  // Live privacy gate (2026-12-05). A private user's detail is 404 to everyone
  // but themselves; "Not found" avoids confirming that the account exists.
  // The snapshot row is explicitly NOT evidence of consent.
  if (!isSelf && settings.leaderboard_public !== true) {
    return json({ error: "Not found" }, 404);
  }
  // Anonymous mode hides identity for other viewers, and narrows the payload
  // to aggregate statistics: no device scope, no per-day heatmap/trend and no
  // badges (all three narrow a pseudonymous rank to a person).
  const anonymousViewer = Boolean(settings.leaderboard_anonymous) && !isSelf;
  const effectiveDeviceId = anonymousViewer ? null : deviceId;

  // Rank: read from the period snapshot (the refresh job already computes it).
  // The query is pinned to the CURRENT (from_day, to_day) window — taking the
  // latest generated_at row for the period regardless of window returned the
  // PREVIOUS week/month's rank next to freshly-computed current-window totals
  // right after a window rollover ("Rank #3, 0 tokens").
  const periodBounds = windowBoundsForPeriod(period, todayDay);
  const snapshotBounds = windowBoundsForPeriod(period, now.toISOString().slice(0, 10));
  let snapFromDay = snapshotBounds.from_day;
  let snapToDay = snapshotBounds.to_day;
  if (period === "total") {
    // Prefer the publish watermark so `total` always resolves to one canonical
    // window; fall back with a deterministic tie-breaker.
    const { data: wm } = await client.database
      .from("tokentracker_leaderboard_publish_watermarks")
      .select("from_day, to_day")
      .eq("period", "total")
      .order("published_at", { ascending: false })
      .order("to_day", { ascending: false })
      .order("from_day", { ascending: true })
      .limit(1)
      .maybeSingle();
    if (wm && (wm as { from_day?: string; to_day?: string }).from_day && (wm as { from_day?: string; to_day?: string }).to_day) {
      const wmRow = wm as { from_day: string; to_day: string };
      snapFromDay = wmRow.from_day.slice(0, 10);
      snapToDay = wmRow.to_day.slice(0, 10);
    } else {
      const { data: latestTotal } = await client.database
        .from("tokentracker_leaderboard_snapshots")
        .select("from_day, to_day")
        .eq("period", "total")
        .order("to_day", { ascending: false })
        .order("generated_at", { ascending: false })
        .order("device_id", { ascending: true })
        .order("from_day", { ascending: true })
        .limit(1)
        .maybeSingle();
      const lt = latestTotal as { from_day?: string; to_day?: string } | null;
      snapFromDay = (lt?.from_day ?? "1970-01-01").slice(0, 10);
      snapToDay = (lt?.to_day ?? new Date().toISOString()).slice(0, 10);
    }
  }
  // Snapshot row for rank/name. A device-scoped open pins the row to that
  // device; an account-scoped open prefers the account-level row (device_id
  // '') when the account still has one, and falls back to any row so
  // per-device-only accounts still resolve a rank.
  const snapQuery = client.database
    .from("tokentracker_leaderboard_snapshots")
    .select("rank, display_name, avatar_url, generated_at, device_id")
    .eq("user_id", userId)
    .eq("period", period)
    .eq("from_day", snapFromDay)
    .eq("to_day", snapToDay);
  let snapRow: Record<string, unknown> | null = null;
  if (effectiveDeviceId) {
    const { data: deviceSnap } = await snapQuery
      .eq("device_id", effectiveDeviceId)
      .order("generated_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    snapRow = (deviceSnap || null) as Record<string, unknown> | null;
  } else {
    const { data: snapRows } = await snapQuery
      .order("generated_at", { ascending: false })
      .limit(8);
    const rows = Array.isArray(snapRows) ? (snapRows as Array<Record<string, unknown>>) : [];
    snapRow = rows.find((row) => !row.device_id) || rows[0] || null;
  }
  const snap = (snapRow || null) as { rank?: number | null; display_name?: string | null; avatar_url?: string | null; generated_at?: string | null } | null;

  // Public rank: the stored rank is global (it counts private users, which is
  // correct for the owner's own "true" position). Everyone else must see the
  // same contiguous coordinate as the public list, so ask the privacy RPC.
  // Self + private has no public coordinate and keeps the stored rank.
  let publicRank: number | null = null;
  try {
    const { data: rankData } = await client.database.rpc("leaderboard_public_page", {
      p_period: period,
      p_from_day: snapFromDay,
      p_to_day: snapToDay,
      p_limit: 1,
      p_offset: 0,
      p_blocked_user_ids: Array.from(BLOCKED_LEADERBOARD_USER_IDS),
      p_focus_user_id: userId,
    });
    const rankPage = (Array.isArray(rankData) ? rankData[0] : rankData) as
      | { focus_rank?: number | null }
      | null;
    const focusRank = Number(rankPage?.focus_rank);
    if (Number.isFinite(focusRank) && focusRank > 0) publicRank = focusRank;
  } catch {
    /* keep the stored rank; the gate above already authorised this read */
  }

  // Heatmap window: trailing 365 days (always).
  const heatmapEndDay = addCalendarDays(todayDay, 1);
  const heatmapStartDay = addCalendarDays(heatmapEndDay, -365);
  // Period range may be wider than 365d ("total" maps to 365d here); we scan
  // the heatmap window and slice the period window from the same map.
  const periodEndDay = addCalendarDays(periodBounds.to_day, 1);
  const scanStartDay = heatmapStartDay < periodBounds.from_day ? heatmapStartDay : periodBounds.from_day;
  const scanEndDay = heatmapEndDay > periodEndDay ? heatmapEndDay : periodEndDay;
  // Widen one UTC day on both sides so every IANA/offset-shifted local bucket
  // is present before the day-key filters below trim the response.
  const scanStartIso = `${addCalendarDays(scanStartDay, -1)}T00:00:00Z`;
  const scanEndIso = `${addCalendarDays(scanEndDay, 1)}T00:00:00Z`;

  let profileBundle: {
    groupedRows: GroupedRow[];
    components: ReturnType<typeof componentsByKey>;
    reported: ReturnType<typeof reportedCostsByKey>;
    evidence: TraeEvidenceState;
  };
  try {
    ({ value: profileBundle } = await runConsistentAccountRead(client, async (epoch) => {
      const groupedRows = await fetchDailyGroupedRows(
        client,
        userId,
        scanStartIso,
        scanEndIso,
        timeZone,
        timeZoneOffsetMinutes,
        effectiveDeviceId,
      );
      const components = componentsByKey(await fetchAccountPricingComponents(client, {
        userId,
        deviceId: effectiveDeviceId,
        fromIso: scanStartIso,
        toIso: scanEndIso,
        trunc: "day",
        tz: timeZone,
        offsetMinutes: timeZoneOffsetMinutes,
      }));
      const reported = reportedCostsByKey(await fetchAccountReportedCosts(client, {
        userId, deviceId: effectiveDeviceId,
        fromIso: scanStartIso, toIso: scanEndIso,
        trunc: "day", tz: timeZone, offsetMinutes: timeZoneOffsetMinutes,
      }), true);
      const evidence = await fetchTraeEvidence(client, userId, epoch);
      return { groupedRows, components, reported, evidence };
    }));
  } catch (_e) {
    return json({ error: "Failed to fetch profile" }, 500);
  }
  const { groupedRows, components, reported, evidence } = profileBundle;
  const deps = { computeRowCost, getRowPricing };
  const mainKeys = new Set(groupedRows.map((row) =>
    componentKey(row.bucket, row.source, row.model, row.pricing_tier)));
  assertComponentsCovered(mainKeys, components, true);
  assertReportedComponentsCovered(mainKeys, reported, true);

  // ── Aggregate into the modal's shape. Two parallel passes:
  //   - period-scoped: totals/by_provider/best_day/favorite_model/active_days/streak/daily_trend
  //   - 365d heatmap: per-day token totals
  const heatmapByDay = new Map<string, number>();
  // Per-day model breakdown for the hover tooltip. Same shape the dashboard
  // ActivityHeatmap consumes (cell.models = { [model_name]: tokens }).
  const heatmapModelsByDay = new Map<string, Map<string, number>>();
  const periodByDay = new Map<string, number>();
  const periodByDayCost = new Map<string, number>();
  const periodByProvider = new Map<string, { tokens: number; cost: number }>();
  const periodByModel = new Map<string, number>();
  const modelBreakdown = new Map<string, Record<string, number | string>>();
  let periodTotalTokens = 0;
  let periodTotalCost = 0;

  for (const row of groupedRows) {
    const day = String(row.bucket || "");
    if (!day) continue;
    const tokens = Number(row.total_tokens) || 0;
    const sourceLower = String(row.source || "").toLowerCase();
    const reportedKey = componentKey(row.bucket, row.source, row.model, row.pricing_tier);
    const cost = sourceLower === "trae" || sourceLower === "trae-cn"
      ? componentCostForRow(row, evidence, components, deps, { checkTotalTokens: false })
      : AUTHORITATIVE_COST_SOURCES.has(sourceLower)
        ? reportedOrEstimated(row, reportedKey, reported, deps, { checkTotalTokens: false })
        : String(sourceLower || "").toLowerCase() === "openai" ? reportedCostOrZero(row, reportedKey, reported, deps, { checkTotalTokens: false }) : computeRowCost(row);
    if (day >= heatmapStartDay && day < heatmapEndDay) {
      heatmapByDay.set(day, (heatmapByDay.get(day) || 0) + tokens);
      if (row.model && tokens > 0) {
        let dayModels = heatmapModelsByDay.get(day);
        if (!dayModels) {
          dayModels = new Map();
          heatmapModelsByDay.set(day, dayModels);
        }
        dayModels.set(row.model, (dayModels.get(row.model) || 0) + tokens);
      }
    }
    if (day >= periodBounds.from_day && day < periodEndDay) {
      periodByDay.set(day, (periodByDay.get(day) || 0) + tokens);
      periodByDayCost.set(day, (periodByDayCost.get(day) || 0) + cost);
      const src = canonicalSource(row.source);
      const provider = periodByProvider.get(src) || { tokens: 0, cost: 0 };
      provider.tokens += tokens;
      provider.cost += cost;
      periodByProvider.set(src, provider);
      if (row.model) periodByModel.set(row.model, (periodByModel.get(row.model) || 0) + tokens);
      if (row.model) {
        const detail = modelBreakdown.get(row.model) || { model_name: row.model,
          total_tokens: 0, estimated_cost_usd: 0, input_tokens: 0, output_tokens: 0,
          cached_input_tokens: 0, cache_creation_input_tokens: 0, reasoning_output_tokens: 0 };
        detail.total_tokens = Number(detail.total_tokens) + tokens;
        detail.estimated_cost_usd = Number(detail.estimated_cost_usd) + cost;
        for (const key of ["input_tokens", "output_tokens", "cached_input_tokens", "cache_creation_input_tokens", "reasoning_output_tokens"] as const) {
          detail[key] = Number(detail[key]) + (Number(row[key]) || 0);
        }
        modelBreakdown.set(row.model, detail);
      }
      periodTotalTokens += tokens;
      periodTotalCost += cost;
    }
  }

  // best_day in period. A grouped zero row is not activity and must not turn
  // an otherwise empty profile into a synthetic "best" day.
  let bestDay: { date: string; total_tokens: number; estimated_cost_usd: number } | null = null;
  for (const [day, tokens] of periodByDay.entries()) {
    if (tokens <= 0) continue;
    if (!bestDay || tokens > bestDay.total_tokens) {
      bestDay = { date: day, total_tokens: tokens, estimated_cost_usd: periodByDayCost.get(day) || 0 };
    }
  }

  // favorite_model
  let favoriteModel: { model_name: string; total_tokens: number } | null = null;
  for (const [model, tokens] of periodByModel.entries()) {
    if (!favoriteModel || tokens > favoriteModel.total_tokens) {
      favoriteModel = { model_name: model, total_tokens: tokens };
    }
  }

  // streak (over period — set of active day strings)
  const activeDaySet = new Set(
    Array.from(periodByDay.entries())
      .filter(([, tokens]) => tokens > 0)
      .map(([day]) => day),
  );
  const streak = computeStreak(activeDaySet, todayDay);

  // daily_trend (period, dense — include 0 days so frontend can chart cleanly)
  const dailyTrend: Array<{ date: string; total_tokens: number }> = [];
  for (let cur = new Date(`${periodBounds.from_day}T00:00:00Z`); cur < new Date(`${periodEndDay}T00:00:00Z`); cur.setUTCDate(cur.getUTCDate() + 1)) {
    const day = cur.toISOString().slice(0, 10);
    dailyTrend.push({ date: day, total_tokens: periodByDay.get(day) || 0 });
  }
  // heatmap (365d dense). `models` powers the dashboard ActivityHeatmap's
  // per-cell model breakdown tooltip. Days with no activity get no models
  // key (the heatmap component already handles that gracefully).
  const heatmap: Array<{ date: string; total_tokens: number; models?: Record<string, number> }> = [];
  for (let cur = new Date(`${heatmapStartDay}T00:00:00Z`); cur < new Date(`${heatmapEndDay}T00:00:00Z`); cur.setUTCDate(cur.getUTCDate() + 1)) {
    const day = cur.toISOString().slice(0, 10);
    const cell: { date: string; total_tokens: number; models?: Record<string, number> } = {
      date: day,
      total_tokens: heatmapByDay.get(day) || 0,
    };
    const dayModels = heatmapModelsByDay.get(day);
    if (dayModels && dayModels.size > 0) {
      cell.models = Object.fromEntries(dayModels);
    }
    heatmap.push(cell);
  }

  // by_provider sorted desc with percent
  const byProvider = Array.from(periodByProvider.entries())
    .map(([source, v]) => ({
      source,
      total_tokens: v.tokens,
      estimated_cost_usd: v.cost,
      percent: periodTotalTokens > 0 ? v.tokens / periodTotalTokens : 0,
    }))
    .sort((a, b) => b.total_tokens - a.total_tokens);

  const activeDays = activeDaySet.size;
  const periodDayCount = dailyTrend.length || 1;
  const avgPerDayUsd = periodTotalCost / periodDayCount;

  const isAnonymous = Boolean(settings.leaderboard_anonymous);
  // A device-scoped open titles itself with the snapshot name ("Name · Device")
  // — the bare profile name would make two device rows look identical.
  const displayName = isAnonymous
    ? "Anonymous"
    : (effectiveDeviceId
      ? (snap?.display_name || profile.display_name || "")
      : (profile.display_name || snap?.display_name || ""));
  const avatarUrl = isAnonymous ? null : (profile.avatar_url || snap?.avatar_url || null);
  const githubUrl = !isAnonymous && settings.show_github_url ? (settings.github_url || null) : null;

  return json({
    user: {
      // Anonymous viewers get no stable identifier back: the URL already names
      // the row, but the API must not become an identity lookup service.
      user_id: anonymousViewer ? null : userId,
      device_id: effectiveDeviceId,
      display_name: displayName,
      avatar_url: avatarUrl,
      github_url: githubUrl,
      is_anonymous: isAnonymous,
      rank: publicRank ?? snap?.rank ?? null,
      rank_scope: publicRank ? "public" : "global",
    },
    period: {
      kind: period,
      from: periodBounds.from_day,
      to: periodBounds.to_day,
      time_zone: timeZone,
      time_zone_offset_minutes: timeZoneOffsetMinutes,
      // null means "no snapshot yet"; never substitute the request time, which
      // made a stale read look freshly generated.
      generated_at: snap?.generated_at ?? null,
    },
    totals: {
      total_tokens: periodTotalTokens,
      estimated_cost_usd: periodTotalCost,
      active_days: activeDays,
      avg_per_day_usd: avgPerDayUsd,
    },
    streak,
    best_day: bestDay,
    models: {
      count: periodByModel.size,
      favorite: favoriteModel,
      breakdown: [...modelBreakdown.values()].sort((a, b) => Number(b.total_tokens) - Number(a.total_tokens)),
    },
    by_provider: byProvider,
    // Anonymous non-owners get aggregate totals only. Per-day patterns and
    // achievement badges narrow a pseudonymous rank to one person.
    heatmap: anonymousViewer ? [] : heatmap,
    daily_trend: anonymousViewer ? [] : dailyTrend,
    badges: anonymousViewer ? [] : badges,
    badges_include_unearned: isSelf,
  });
}
