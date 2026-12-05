/**
 * InsForge Edge：公开资料开关。
 * Deno 内优先用 fetch 调 /api/auth/sessions/current 解析 user id（与浏览器 curl 一致）；
 * SDK 的 getCurrentUser() 在部分 Edge 运行时上对出站请求处理不稳定。
 */
import { createClient } from "npm:@insforge/sdk";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, apikey",
};

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...cors, "Content-Type": "application/json" },
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === "object" && !Array.isArray(value);
}

const CLAIM_CYCLES = ["daily", "monthly", "once"] as const;

type ClaimEntry = { last?: string; count?: number; cleared?: string; monthKey?: string; monthCount?: number };

/**
 * Merge one claim entry. Higher lifetime count wins; ties go to the later
 * date. This is the server-side safety net for older clients that only know
 * the provider-level shape: their write can add/refresh a claim but cannot
 * delete a newer offer-keyed claim it does not understand.
 */
function mergeClaimEntry(current: unknown, incoming: unknown): ClaimEntry | null {
  if (!isRecord(current)) return isRecord(incoming) ? (incoming as ClaimEntry) : null;
  if (!isRecord(incoming)) return current as ClaimEntry;
  const a = current as ClaimEntry;
  const b = incoming as ClaimEntry;
  const ac = Number.isSafeInteger(a.count) && Number(a.count) > 0 ? Number(a.count) : (a.last ? 1 : 0);
  const bc = Number.isSafeInteger(b.count) && Number(b.count) > 0 ? Number(b.count) : (b.last ? 1 : 0);
  const winner = ac > bc ? a : bc > ac ? b : ((b.last || "") > (a.last || "") ? b : a);
  const entry: ClaimEntry = { ...winner, count: Math.max(ac, bc) };
  const monthKey = [a.monthKey, b.monthKey].filter((key): key is string => typeof key === "string").sort().pop();
  if (monthKey) {
    entry.monthKey = monthKey;
    entry.monthCount = Math.max(
      a.monthKey === monthKey ? (a.monthCount || 1) : 0,
      b.monthKey === monthKey ? (b.monthCount || 1) : 0,
      1,
    );
  } else {
    delete entry.monthKey;
    delete entry.monthCount;
  }
  if (!(a.cleared && b.cleared && a.cleared === b.cleared)) delete entry.cleared;
  if (!entry.last && !entry.count) return null;
  return entry;
}

function mergeClaimsBlob(current: unknown, incoming: unknown): Record<string, unknown> {
  if (!isRecord(current) || current.schema !== 3 || !isRecord(current.providers)) return incoming as Record<string, unknown>;
  if (!isRecord(incoming) || incoming.schema !== 3 || !isRecord(incoming.providers)) return incoming as Record<string, unknown>;
  const providers: Record<string, unknown> = {};
  const ids = new Set([...Object.keys(current.providers), ...Object.keys(incoming.providers)]);
  for (const id of ids) {
    const a = isRecord(current.providers[id]) ? current.providers[id] as Record<string, unknown> : null;
    const b = isRecord(incoming.providers[id]) ? incoming.providers[id] as Record<string, unknown> : null;
    if (!a && !b) continue;
    const row: Record<string, unknown> = {};
    const cycles = new Set([...Object.keys(a || {}), ...Object.keys(b || {})]);
    for (const cycle of cycles) {
      if (!CLAIM_CYCLES.includes(cycle as (typeof CLAIM_CYCLES)[number])) continue;
      const entry = mergeClaimEntry(a?.[cycle], b?.[cycle]);
      if (entry) row[cycle] = entry;
    }
    if (Object.keys(row).length) providers[id] = row;
  }
  const cards: Record<string, string> = {};
  const aCards = isRecord(current.backfill) && isRecord(current.backfill.cards) ? current.backfill.cards : {};
  const bCards = isRecord(incoming.backfill) && isRecord(incoming.backfill.cards) ? incoming.backfill.cards : {};
  for (const [id, date] of Object.entries({ ...bCards, ...aCards })) {
    if (typeof date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(date)) cards[id] = date;
  }
  const result: Record<string, unknown> = { schema: 3, providers };
  if (Object.keys(cards).length) result.backfill = { schema: 1, cards };
  return result;
}

function b64urlToBytes(s: string): Uint8Array {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/");
  const pad = (4 - (b64.length % 4)) % 4;
  const raw = atob(b64 + "=".repeat(pad));
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

/**
 * Verify a HS256 JWT signature locally with JWT_SECRET and return its `sub`.
 *
 * Previously this endpoint trusted an unverified JWT payload, which let any
 * caller forge `{"sub":"<victim>"}` and POST to mutate that victim's public
 * profile (leaderboard_public, display_name, github_url, etc.). InsForge
 * does NOT validate JWTs at the gateway (see tokentracker-leaderboard-
 * profile.ts for the matching pattern), so this edge function must do it.
 *
 * Returns null on any failure (bad shape, bad signature, expired); the
 * caller surfaces that as 401.
 */
async function verifiedUserIdFromJwt(token: string): Promise<string | null> {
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
    if (typeof sub === "string" && sub.length > 0) return sub;
    const uid = payload.user_id;
    if (typeof uid === "string" && uid.length > 0) return uid;
  } catch {
    /* ignore */
  }
  return null;
}

export default async function (req: Request): Promise<Response> {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  const baseUrl = Deno.env.get("INSFORGE_BASE_URL")!;
  /** 与浏览器请求一致：优先环境变量，否则沿用调用方传入的 apikey（Edge 运行时未必注入 INSFORGE_ANON_KEY） */
  const incomingApiKey =
    req.headers.get("apikey") ?? req.headers.get("Apikey") ?? req.headers.get("x-api-key") ?? undefined;
  const anonKey =
    Deno.env.get("INSFORGE_ANON_KEY") ?? Deno.env.get("ANON_KEY") ?? incomingApiKey ?? undefined;
  const authH = req.headers.get("Authorization");
  const token = authH?.startsWith("Bearer ") ? authH.slice(7) : undefined;
  if (!token) return json({ error: "Unauthorized" }, 401);

  const userId = await verifiedUserIdFromJwt(token);
  if (!userId) return json({ error: "Unauthorized" }, 401);

  const serviceRoleKey = Deno.env.get("INSFORGE_SERVICE_ROLE_KEY");
  if (!serviceRoleKey) return json({ error: "server misconfigured" }, 500);
  const client = createClient({
    baseUrl,
    edgeFunctionToken: serviceRoleKey,
    anonKey,
    ...(anonKey ? { headers: { apikey: anonKey } } : {}),
  });

  if (req.method === "GET") {
    const { data } = await client.database
      .from("tokentracker_user_settings")
      .select("leaderboard_public, leaderboard_anonymous, github_url, show_github_url, perks_claims, updated_at")
      .eq("user_id", userId)
      .maybeSingle();
    const { data: pv } = await client.database
      .from("tokentracker_public_views")
      .select("token_hash, updated_at")
      .eq("user_id", userId)
      .is("revoked_at", null)
      .maybeSingle();
    const { data: profile } = await client.database
      .from("tokentracker_user_profiles")
      .select("display_name, avatar_url")
      .eq("user_id", userId)
      .maybeSingle();
    return json({
      enabled: data?.leaderboard_public || false,
      anonymous: data?.leaderboard_anonymous || false,
      share_token: pv?.token_hash || null,
      updated_at: data?.updated_at || null,
      display_name: profile?.display_name || null,
      avatar_url: profile?.avatar_url || null,
      github_url: data?.github_url || null,
      show_github_url: data?.show_github_url || false,
      // 领取记录绑定账号（站主 2026-11-12）：跨设备/换浏览器保持，运维端可直接改写次数。
      perks_claims: data?.perks_claims || null,
    });
  }
  if (req.method === "POST") {
    const body = await req.json().catch(() => ({})) as {
      enabled?: boolean;
      anonymous?: boolean;
      display_name?: string;
      github_url?: string | null;
      show_github_url?: boolean;
      perks_claims?: Record<string, unknown> | null;
    };
    const now = new Date().toISOString();

    // Validate github_url (optional). Accept public GitHub profile URLs only —
    // any host/path shape that isn't a bare user/org page is rejected so we
    // don't render arbitrary external links next to names on the leaderboard.
    // `null` / empty string explicitly clears the value.
    let normalizedGithubUrl: string | null | undefined = undefined;
    if (body.github_url !== undefined) {
      if (body.github_url === null || (typeof body.github_url === "string" && body.github_url.trim() === "")) {
        normalizedGithubUrl = null;
      } else if (typeof body.github_url === "string") {
        const raw = body.github_url.trim();
        // Allow bare handle, "@handle", or full URL. Normalize to canonical URL.
        const handleMatch = raw.match(/^@?([A-Za-z0-9][A-Za-z0-9-]{0,38})$/);
        const urlMatch = raw.match(/^https:\/\/github\.com\/([A-Za-z0-9][A-Za-z0-9-]{0,38})\/?$/i);
        if (handleMatch) {
          normalizedGithubUrl = `https://github.com/${handleMatch[1]}`;
        } else if (urlMatch) {
          normalizedGithubUrl = `https://github.com/${urlMatch[1]}`;
        } else {
          return json({ error: "Invalid GitHub URL. Use https://github.com/<username> or a bare username." }, 400);
        }
      }
    }

    // 领取记录（schema 3）整包校验：必须是对象、序列化后小于 200KB，
    // 其余形状一律归一为 null（清空）。
    let normalizedPerksClaims: Record<string, unknown> | null | undefined = undefined;
    if (body.perks_claims !== undefined) {
      if (body.perks_claims === null) {
        normalizedPerksClaims = null;
      } else if (typeof body.perks_claims === "object" && !Array.isArray(body.perks_claims)) {
        const serialized = JSON.stringify(body.perks_claims);
        normalizedPerksClaims = serialized.length < 200_000 ? body.perks_claims : null;
      } else {
        normalizedPerksClaims = null;
      }
    }

    // Server-side merge (2026-12-05): an older client only knows the
    // provider-level claim shape and would otherwise overwrite offer-keyed
    // claims it cannot see. Merge by key and lifetime count before the upsert;
    // an explicit null still clears (the user asked to wipe the ledger).
    if (normalizedPerksClaims && typeof normalizedPerksClaims === "object") {
      const { data: current } = await client.database
        .from("tokentracker_user_settings")
        .select("perks_claims")
        .eq("user_id", userId)
        .maybeSingle();
      normalizedPerksClaims = mergeClaimsBlob(current?.perks_claims, normalizedPerksClaims);
      if (JSON.stringify(normalizedPerksClaims).length >= 200_000) {
        return json({ error: "Claim ledger is too large" }, 413);
      }
    }

    // Trim + cap the display name once so the saved value and the returned
    // value can't drift.
    let normalizedDisplayName: string | null | undefined = undefined;
    if (typeof body.display_name === "string") {
      normalizedDisplayName = body.display_name.trim().slice(0, 50) || null;
    }

    // Normalize the avatar URL BEFORE the upsert block below — the profile
    // upsert reads it, and a `let` used before its declaration is a TDZ error
    // (observed when saving github_url: "Cannot access 'normalizedAvatarUrl'
    // before initialization").
    //
    // data URLs are accepted alongside https: the settings page can upload an
    // image directly (owner request 2026-11-12) — the client canvas-scales it
    // to ≤256px JPEG and caps it at ~64KB, so the text column stays small.
    // Anything else (http:, svg data URLs, oversized blobs) still normalizes
    // to null rather than rendering arbitrary markup next to leaderboard rows.
    let normalizedAvatarUrl: string | null | undefined = undefined;
    if (body.avatar_url !== undefined) {
      const raw = typeof body.avatar_url === "string" ? body.avatar_url.trim() : "";
      const isHttps = /^https:\/\/\S{4,400}$/i.test(raw);
      const isImageDataUrl = /^data:image\/(png|jpeg);base64,[A-Za-z0-9+/=]{100,120000}$/.test(raw);
      normalizedAvatarUrl = isHttps || isImageDataUrl ? raw : null;
    }

    // Persist everything to tokentracker_user_settings — the writable base table.
    //
    // display_name MUST be written here, NOT to tokentracker_user_profiles:
    // the latter is a VIEW (SELECT over auth.users LEFT JOIN
    // tokentracker_user_settings), so upserting it fails with "cannot insert
    // into view". The view exposes
    //   display_name = COALESCE(s.display_name, users.profile->>'name', email-local-part)
    // so writing tokentracker_user_settings.display_name is exactly what makes
    // the subsequent GET (which reads the view) reflect the saved name.
    if (
      body.enabled !== undefined ||
      body.anonymous !== undefined ||
      normalizedGithubUrl !== undefined ||
      body.show_github_url !== undefined ||
      normalizedDisplayName !== undefined ||
      normalizedAvatarUrl !== undefined ||
      normalizedPerksClaims !== undefined
    ) {
      const upsertRow: Record<string, unknown> = {
        user_id: userId,
        updated_at: now,
      };
      if (body.enabled !== undefined) upsertRow.leaderboard_public = Boolean(body.enabled);
      if (body.anonymous !== undefined) upsertRow.leaderboard_anonymous = Boolean(body.anonymous);
      if (normalizedGithubUrl !== undefined) upsertRow.github_url = normalizedGithubUrl;
      if (body.show_github_url !== undefined) upsertRow.show_github_url = Boolean(body.show_github_url);
      if (normalizedDisplayName !== undefined) upsertRow.display_name = normalizedDisplayName;
      if (normalizedPerksClaims !== undefined) upsertRow.perks_claims = normalizedPerksClaims;
      const { error: settingsErr } = await client.database.from("tokentracker_user_settings").upsert(
        upsertRow,
        { onConflict: "user_id" },
      );
      if (settingsErr) {
        return json({ error: settingsErr.message || "Failed to save settings" }, 500);
      }
      // Mirror the profile identity into user_profiles so the profile page
      // and the snapshot writer see the same name/avatar the settings UI set.
      const profileUpsert: Record<string, unknown> = { user_id: userId, updated_at: now };
      if (normalizedDisplayName !== undefined) profileUpsert.display_name = normalizedDisplayName;
      if (normalizedAvatarUrl !== undefined) profileUpsert.avatar_url = normalizedAvatarUrl;
      const { error: profileErr } = await client.database.from("tokentracker_user_profiles").upsert(
        profileUpsert,
        { onConflict: "user_id" },
      );
      if (profileErr) {
        return json({ error: profileErr.message || "Failed to save profile" }, 500);
      }
    }

    // Self-host avatars are plain URLs the user pastes into settings (there
    // is no OAuth provider here to source one from). Written to
    // tokentracker_user_profiles — the profile function and the snapshot
    // writer read it from there.
    const result: Record<string, unknown> = { updated_at: now };
    if (body.enabled !== undefined) result.enabled = Boolean(body.enabled);
    if (body.anonymous !== undefined) result.anonymous = Boolean(body.anonymous);
    if (normalizedDisplayName !== undefined) result.display_name = normalizedDisplayName;
    if (normalizedAvatarUrl !== undefined) result.avatar_url = normalizedAvatarUrl;
    if (normalizedGithubUrl !== undefined) result.github_url = normalizedGithubUrl;
    if (body.show_github_url !== undefined) result.show_github_url = Boolean(body.show_github_url);
    if (normalizedPerksClaims !== undefined) result.perks_claims = normalizedPerksClaims;
    return json(result);
  }
  return json({ error: "Method not allowed" }, 405);
}