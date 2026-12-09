/**
 * InsForge Edge: OAuth-style device flow — grant step.
 *
 * Called from the dashboard /device page after the user (already
 * authenticated in their browser) types in the 8-char user_code shown by
 * their CLI. We:
 *   1. Verify the caller's JWT (must be signed with our project secret)
 *   2. Look up the user_code → device_code row
 *   3. Mark it approved with the caller's user_id
 *
 * The CLI's next poll then returns { status: "approved", user_id }.
 *
 * Auth: requires a valid Bearer JWT (the browser session). Anonymous
 * callers are rejected. We verify locally — never via the InsForge
 * gateway — for the same JWSError-cascade reasons that the leaderboard
 * profile endpoint documents.
 */
import { createClient, verifySupabaseUserId, supabaseEnvGet } from "../_shared/insforge-compat.ts";
import { cloudRpc, cloudFailure } from "../_shared/cloud/access.ts";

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

function b64urlToBytes(s: string): Uint8Array<ArrayBuffer> {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/");
  const pad = (4 - (b64.length % 4)) % 4;
  const raw = atob(b64 + "=".repeat(pad));
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

async function verifyCallerUserId(req: Request): Promise<string | null> {
  return verifySupabaseUserId(req);
}

function isValidUserCode(c: string): boolean {
  // XXXX-XXXX from the alphabet "ABCDEFGHJKMNPQRSTUVWXYZ23456789"
  return /^[A-HJKMNP-Z2-9]{4}-[A-HJKMNP-Z2-9]{4}$/.test(c);
}

async function __supabaseHandler(req: Request): Promise<Response> {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  const callerUserId = await verifyCallerUserId(req);
  if (!callerUserId) return json({ error: "unauthorized" }, 401);

  let body: { user_code?: string } = {};
  try { body = await req.json(); } catch (_e) { /* */ }
  const userCode = typeof body.user_code === "string" ? body.user_code.toUpperCase().trim() : "";
  if (!isValidUserCode(userCode)) return json({ error: "invalid user_code format" }, 400);

  const baseUrl = supabaseEnvGet("INSFORGE_BASE_URL");
  const serviceRoleKey = supabaseEnvGet("INSFORGE_SERVICE_ROLE_KEY");
  const anonKey = supabaseEnvGet("INSFORGE_ANON_KEY") ?? supabaseEnvGet("ANON_KEY");
  if (!baseUrl) return json({ error: "misconfigured" }, 500);
  if (!serviceRoleKey) return json({ error: "misconfigured" }, 500);

  const client = createClient({
    baseUrl,
    edgeFunctionToken: serviceRoleKey,
    anonKey,
    ...(anonKey ? { headers: { apikey: anonKey } } : {}),
  });

  try {
    const result = await cloudRpc(client, "cloud_grant_device_code", {
      p_user_id: callerUserId, p_user_code: userCode,
    });
    if (!result.ok) return cloudFailure(result, corsHeaders);
    return json(result);
  } catch {
    return json({ error: "Cloud access unavailable", code: "cloud_access_unavailable" }, 503);
  }
}

export default __supabaseHandler;
if (typeof (globalThis as any).Deno?.serve === "function") {
  (globalThis as any).Deno.serve(__supabaseHandler);
}
