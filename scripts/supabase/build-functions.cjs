#!/usr/bin/env node
"use strict";

/**
 * Generates ready-to-deploy Supabase Edge Functions under `supabase/functions/`
 * plus `supabase/config.toml` from `dashboard/edge-patches/*.ts`.
 *
 * Keeping a deterministic generator guarantees Supabase Edge Functions share
 * the exact reviewed business logic, pricing tables, and TRAE/Agent2API fold
 * rules from `dashboard/edge-patches/` without maintaining two hand-edited trees.
 */
const fs = require("node:fs");
const path = require("node:path");
const manifest = require("../self-host/manifest.cjs");

const ROOT = path.resolve(__dirname, "../..");
const PATCH_DIR = path.join(ROOT, "dashboard", "edge-patches");
const SUPABASE_DIR = path.join(ROOT, "supabase");
const FUNCTIONS_DIR = path.join(SUPABASE_DIR, "functions");
const SHARED_DIR = path.join(FUNCTIONS_DIR, "_shared");

const EXTRA_PUBLIC_OR_ACCOUNT_SLUGS = [
  "tokentracker-account-skills",
  "tokentracker-badge-svg",
  "tokentracker-device-usage-reset",
  "tokentracker-leaderboard-refresh",
];

function allSupabaseFunctionSlugs() {
  const seen = new Set(manifest.privateFunctions);
  for (const slug of EXTRA_PUBLIC_OR_ACCOUNT_SLUGS) seen.add(slug);
  return Array.from(seen);
}

function buildInsforgeCompatSource() {
  return `import { createClient as createSupabaseClient } from "npm:@supabase/supabase-js@2";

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
  const url = String(options.baseUrl || supabaseEnvGet("SUPABASE_URL") || "").replace(/\\/$/, "");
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
  const trimmed = raw.replace(/^Bearer\\s+/i, "").trim();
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
 * delegates to Supabase Auth \`getUser(token)\` with short per-isolate caching.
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
    const data = new TextEncoder().encode(\`\${parts[0]}.\${parts[1]}\`);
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
        const der = Uint8Array.from(atob(publicKeyPem.replace(/-----[^-]+-----|\\s/g, "")), (c) => c.charCodeAt(0));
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
    const admin = createSupabaseClient(supabaseUrl.replace(/\\/$/, ""), serviceRoleKey, {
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
`;
}

function replaceAsyncFunctionBody(source, fnSignatureRegex, newBody) {
  const match = fnSignatureRegex.exec(source);
  if (!match) return { source, replaced: false };
  const braceStart = source.indexOf("{", match.index + match[0].length - 1);
  if (braceStart < 0) return { source, replaced: false };
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;
  let escaped = false;
  let i = braceStart;
  for (; i < source.length; i += 1) {
    const ch = source[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\" && (inSingle || inDouble || inTemplate)) {
      escaped = true;
      continue;
    }
    if (!inDouble && !inTemplate && ch === "'") {
      inSingle = !inSingle;
      continue;
    }
    if (!inSingle && !inTemplate && ch === '"') {
      inDouble = !inDouble;
      continue;
    }
    if (!inSingle && !inDouble && ch === "`") {
      inTemplate = !inTemplate;
      continue;
    }
    if (inSingle || inDouble || inTemplate) continue;
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) break;
    }
  }
  if (depth !== 0) throw new Error("Unbalanced braces while rewriting Edge Function helper");
  const updated = `${source.slice(0, match.index)}${newBody}${source.slice(i + 1)}`;
  return { source: updated, replaced: true };
}

function adaptEdgeSource(slug, rawSource) {
  let code = rawSource
    .replace(
      /import\s*\{\s*createClient\s*\}\s*from\s*["']npm:@insforge\/sdk["'];?/,
      `import { createClient, verifySupabaseUserId, supabaseEnvGet } from "../_shared/insforge-compat.ts";`,
    )
    .replace(
      /import\s*type\s*\{\s*createClient\s*\}\s*from\s*["']npm:@insforge\/sdk["'];?/,
      `import type { createClient } from "../_shared/insforge-compat.ts";`,
    )
    .replaceAll(`"./cloud/`, `"../_shared/cloud/`)
    .replaceAll(`"./_shared/account-pricing-components.ts"`, `"../_shared/account-pricing-components.ts"`)
    .replaceAll(`Deno.env.get(`, `supabaseEnvGet(`);

  // Ensure CORS includes apikey header for Supabase browser calls.
  code = code.replace(
    /("Access-Control-Allow-Headers"\s*:\s*["'])([^"']+)(["'])/g,
    (full, prefix, headersValue, suffix) => {
      if (/\bapikey\b/i.test(headersValue)) return full;
      return `${prefix}${headersValue}, apikey${suffix}`;
    },
  );

  // Rewrite JWT user-id verifiers so ES256/RS256/HS256 Supabase tokens verify cleanly.
  const jwtVerifier = replaceAsyncFunctionBody(
    code,
    /async function verifiedUserIdFromJwt\s*\([^)]*\)\s*(?::\s*Promise<[^>]+>)?\s*\{/,
    `async function verifiedUserIdFromJwt(authOrToken: string | null): Promise<string | null> {\n  return verifySupabaseUserId(authOrToken);\n}`,
  );
  code = jwtVerifier.source;

  const callerVerifier = replaceAsyncFunctionBody(
    code,
    /async function verifyCallerUserId\s*\([^)]*\)\s*(?::\s*Promise<[^>]+>)?\s*\{/,
    `async function verifyCallerUserId(req: Request): Promise<string | null> {\n  return verifySupabaseUserId(req);\n}`,
  );
  code = callerVerifier.source;

  const claimsVerifier = replaceAsyncFunctionBody(
    code,
    /async function verifiedClaimsFromJwt\s*\([^)]*\)\s*(?::\s*Promise<[^>]+>)?\s*\{/,
    `async function verifiedClaimsFromJwt(authHeader: string | null): Promise<{ sub: string; role: string } | null> {\n  const sub = await verifySupabaseUserId(authHeader);\n  return sub ? { sub, role: "authenticated" } : null;\n}`,
  );
  code = claimsVerifier.source;

  if (slug === "tokentracker-device-flow-authorize") {
    const anchor = "  const client = createClient({";
    const uri = 'verification_uri: "https://www.example-dashboard.com/device",';
    const complete =
      'verification_uri_complete: `https://www.example-dashboard.com/device?user_code=${encodeURIComponent(user_code)}`,';
    if (!code.includes(anchor) || !code.includes(uri) || !code.includes(complete)) {
      throw new Error("tokentracker-device-flow-authorize source changed; cannot rewrite dashboard origin");
    }
    const dashboardResolver = `  let verificationUri: string;
  try {
    const rawOrigin = supabaseEnvGet("TOKENTRACKER_DASHBOARD_URL")
      || req.headers.get("origin")
      || req.headers.get("referer")
      || supabaseEnvGet("SUPABASE_URL")
      || "";
    const dashboard = new URL(rawOrigin);
    if (
      dashboard.username ||
      dashboard.password ||
      (dashboard.protocol !== "https:" &&
        !(dashboard.protocol === "http:" && ["localhost", "127.0.0.1"].includes(dashboard.hostname)))
    ) {
      return json({ error: "dashboard URL must use HTTPS" }, 500);
    }
    verificationUri = new URL("/device", dashboard.origin).toString();
  } catch {
    return json({ error: "TOKENTRACKER_DASHBOARD_URL secret or Origin header is required" }, 500);
  }\n`;
    code = code
      .replace(anchor, dashboardResolver + anchor)
      .replaceAll(uri, "verification_uri: verificationUri,")
      .replaceAll(complete, 'verification_uri_complete: `${verificationUri}?user_code=${encodeURIComponent(user_code)}`,');
  }

  // Normalize entrypoint to support both Deno.serve (Supabase runtime) and default import (tests).
  if (!/export default async function\s*\(req:\s*Request\)/.test(code)) {
    throw new Error(`Unexpected export default signature in ${slug}`);
  }
  code = code.replace(
    /export default async function\s*\(req:\s*Request\)(:\s*Promise<Response>)?\s*\{/,
    `async function __supabaseHandler(req: Request)$1 {`,
  );
  code += `\nexport default __supabaseHandler;\nif (typeof (globalThis as any).Deno?.serve === "function") {\n  (globalThis as any).Deno.serve(__supabaseHandler);\n}\n`;

  return code;
}

function buildSharedCloudDir() {
  const cloudSrc = path.join(PATCH_DIR, "cloud");
  const cloudDst = path.join(SHARED_DIR, "cloud");
  fs.mkdirSync(cloudDst, { recursive: true });
  for (const name of fs.readdirSync(cloudSrc)) {
    if (!name.endsWith(".ts")) continue;
    let content = fs.readFileSync(path.join(cloudSrc, name), "utf8");
    if (name === "access.ts") {
      content = content
        .replace(`import type { createClient } from "npm:@insforge/sdk";`, `import type { createClient } from "../insforge-compat.ts";\nimport { supabaseEnvGet } from "../insforge-compat.ts";`)
        .replaceAll(`Deno.env.get(`, `supabaseEnvGet(`);
    } else if (name === "auth.ts") {
      content = `import { CloudRequestError, object, uuid } from "./contracts.ts";
import { verifySupabaseUserId } from "../insforge-compat.ts";

export async function billingUserId(
  authorization: string | null,
  _secrets: { jwtSecret?: string; jwtPublicKey?: string } = {},
): Promise<string> {
  const userId = await verifySupabaseUserId(authorization);
  if (!userId) throw new CloudRequestError("sign_in_required", 401);
  return uuid(userId);
}
`;
    }
    fs.writeFileSync(path.join(cloudDst, name), content, "utf8");
  }
}

function buildSharedAccountPricing() {
  const source = fs.readFileSync(
    path.join(PATCH_DIR, "_shared", "account-pricing-components.ts"), "utf8");
  const adapted = source.replace(
    `import type { createClient } from "npm:@insforge/sdk";`,
    `import { createClient } from "./insforge-compat.ts";`,
  );
  fs.writeFileSync(path.join(SHARED_DIR, "account-pricing-components.ts"), adapted, "utf8");
}

function buildConfigToml(slugs) {
  const lines = [
    "# Auto-generated by scripts/supabase/build-functions.cjs",
    "# Disables gateway HS256-only verify_jwt so functions validate ES256 user JWTs",
    "# (via Auth getUser) and opaque SHA-256 device tokens inside each handler.",
    "",
  ];
  for (const slug of slugs) {
    lines.push(`[functions.${slug}]`);
    lines.push(`verify_jwt = false`);
    lines.push("");
  }
  return lines.join("\n");
}

function generateSupabaseFunctions() {
  const slugs = allSupabaseFunctionSlugs();
  fs.mkdirSync(SHARED_DIR, { recursive: true });
  fs.writeFileSync(path.join(SHARED_DIR, "insforge-compat.ts"), buildInsforgeCompatSource(), "utf8");
  buildSharedCloudDir();
  buildSharedAccountPricing();

  for (const slug of slugs) {
    const srcPath = path.join(PATCH_DIR, `${slug}.ts`);
    if (!fs.existsSync(srcPath)) {
      throw new Error(`Missing edge-patch source for ${slug}: ${srcPath}`);
    }
    const raw = fs.readFileSync(srcPath, "utf8");
    const adapted = adaptEdgeSource(slug, raw);
    const fnDir = path.join(FUNCTIONS_DIR, slug);
    fs.mkdirSync(fnDir, { recursive: true });
    fs.writeFileSync(path.join(fnDir, "index.ts"), adapted, "utf8");
  }

  fs.writeFileSync(path.join(SUPABASE_DIR, "config.toml"), buildConfigToml(slugs), "utf8");
  return slugs;
}

if (require.main === module) {
  const slugs = generateSupabaseFunctions();
  console.log(`Generated ${slugs.length} Supabase Edge Functions + config.toml under ${SUPABASE_DIR}`);
}

module.exports = { allSupabaseFunctionSlugs, adaptEdgeSource, generateSupabaseFunctions };
