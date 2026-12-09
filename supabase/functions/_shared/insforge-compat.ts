import { createClient as createSupabaseClient } from "npm:@supabase/supabase-js@2";

export function supabaseEnvGet(key: string): string | undefined {
  if (key === "INSFORGE_BASE_URL") {
    return Deno.env.get("SUPABASE_URL") ?? Deno.env.get("INSFORGE_BASE_URL");
  }
  if (key === "INSFORGE_SERVICE_ROLE_KEY") {
    return Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? Deno.env.get("INSFORGE_SERVICE_ROLE_KEY");
  }
  if (key === "INSFORGE_ANON_KEY") {
    return Deno.env.get("SUPABASE_ANON_KEY") ?? Deno.env.get("INSFORGE_ANON_KEY");
  }
  return Deno.env.get(key);
}

export interface CompatClientOptions {
  baseUrl?: string;
  edgeFunctionToken?: string;
  anonKey?: string;
  isServerMode?: boolean;
  headers?: Record<string, string>;
}

export function createClient(options: CompatClientOptions = {}) {
  const url = String(options.baseUrl || supabaseEnvGet("SUPABASE_URL") || "").replace(/\/$/, "");
  const serviceKey = String(options.edgeFunctionToken || "").trim();
  const anonKey = String(options.anonKey || supabaseEnvGet("SUPABASE_ANON_KEY") || "").trim();
  const effectiveKey = serviceKey || anonKey;

  const extraHeaders: Record<string, string> = { ...(options.headers || {}) };
  // PostgREST / Supabase secret keys require matching apikey header when acting as service_role.
  if (serviceKey) {
    extraHeaders.apikey = serviceKey;
  }

  const sb = createSupabaseClient(url, effectiveKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
    ...(Object.keys(extraHeaders).length > 0 ? { global: { headers: extraHeaders } } : {}),
  });

  return {
    database: sb,
    auth: sb.auth,
    __supabase: sb,
  };
}

function b64urlDecode(s: string): Uint8Array {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/");
  const pad = (4 - (b64.length % 4)) % 4;
  const raw = atob(b64 + "=".repeat(pad));
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

function extractBearerToken(input: string | Request | null | undefined): string | null {
  if (!input) return null;
  const raw = typeof input === "string"
    ? input
    : (input.headers?.get("Authorization") ?? "");
  const trimmed = raw.replace(/^Bearer\s+/i, "").trim();
  return trimmed.length > 0 ? trimmed : null;
}

const verifiedUserCache = new Map<string, { userId: string; expiresAtMs: number }>();

async function tokenCacheKey(token: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * Verifies user JWT across HS256, RS256, and modern Supabase ES256 signing keys.
 * Uses local symmetric/public key check only when explicitly injected; otherwise
 * delegates to Supabase Auth `getUser(token)` with short per-isolate caching.
 */
export async function verifySupabaseUserId(input: string | Request | null | undefined): Promise<string | null> {
  const token = extractBearerToken(input);
  if (!token) return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;

  let claims: Record<string, unknown>;
  try {
    claims = JSON.parse(new TextDecoder().decode(b64urlDecode(parts[1]))) as Record<string, unknown>;
  } catch {
    return null;
  }

  const nowSec = Date.now() / 1000;
  if (typeof claims.exp === "number" && claims.exp <= nowSec) return null;
  if (claims.role === "anon" || claims.role === "service_role") return null;

  const cacheKey = await tokenCacheKey(token);
  const cached = verifiedUserCache.get(cacheKey);
  if (cached && cached.expiresAtMs > Date.now()) {
    return cached.userId;
  }

  // Optional local key fast-path (when legacy HS256/RS256 secrets are explicitly set)
  try {
    const header = JSON.parse(new TextDecoder().decode(b64urlDecode(parts[0]))) as Record<string, unknown>;
    const data = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);
    const sig = b64urlDecode(parts[2]);
    let verifiedLocally = false;
    if (header.alg === "HS256") {
      const secret = Deno.env.get("JWT_SECRET");
      if (secret) {
        const key = await crypto.subtle.importKey(
          "raw",
          new TextEncoder().encode(secret),
          { name: "HMAC", hash: "SHA-256" },
          false,
          ["verify"],
        );
        verifiedLocally = await crypto.subtle.verify("HMAC", key, sig, data);
      }
    } else if (header.alg === "RS256") {
      const publicKeyPem = Deno.env.get("JWT_PUBLIC_KEY");
      if (publicKeyPem) {
        const der = Uint8Array.from(atob(publicKeyPem.replace(/-----[^-]+-----|\s/g, "")), (c) => c.charCodeAt(0));
        const key = await crypto.subtle.importKey(
          "spki",
          der,
          { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
          false,
          ["verify"],
        );
        verifiedLocally = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, sig, data);
      }
    }
    if (verifiedLocally) {
      const sub = typeof claims.sub === "string" && claims.sub ? claims.sub : (typeof claims.user_id === "string" ? claims.user_id : "");
      if (sub) {
        const expMs = typeof claims.exp === "number" ? Math.min(Date.now() + 60_000, claims.exp * 1000) : Date.now() + 60_000;
        if (verifiedUserCache.size > 512) verifiedUserCache.delete(verifiedUserCache.keys().next().value!);
        verifiedUserCache.set(cacheKey, { userId: sub, expiresAtMs: expMs });
        return sub;
      }
    }
  } catch {
    /* fall through to Auth API verification */
  }

  const supabaseUrl = supabaseEnvGet("INSFORGE_BASE_URL");
  const serviceRoleKey = supabaseEnvGet("INSFORGE_SERVICE_ROLE_KEY");
  if (!supabaseUrl || !serviceRoleKey) return null;

  try {
    const admin = createSupabaseClient(supabaseUrl.replace(/\/$/, ""), serviceRoleKey, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    });
    const { data, error } = await admin.auth.getUser(token);
    if (error || !data?.user?.id) return null;
    const expMs = typeof claims.exp === "number" ? Math.min(Date.now() + 60_000, claims.exp * 1000) : Date.now() + 60_000;
    if (verifiedUserCache.size > 512) verifiedUserCache.delete(verifiedUserCache.keys().next().value!);
    verifiedUserCache.set(cacheKey, { userId: data.user.id, expiresAtMs: expMs });
    return data.user.id;
  } catch {
    return null;
  }
}
