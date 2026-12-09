import { createClient, verifySupabaseUserId, supabaseEnvGet } from "../_shared/insforge-compat.ts";
import { billingUserId } from "../_shared/cloud/auth.ts";
import { cloudEnvironment } from "../_shared/cloud/access.ts";
import { CloudRequestError, object, uuid } from "../_shared/cloud/contracts.ts";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, apikey",
  "Cache-Control": "no-store",
};

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: cors });
}

function identifier(value: unknown): string {
  try { return uuid(value).toLowerCase(); }
  catch { throw new CloudRequestError("cloud_usage_reset_invalid_request", 400); }
}

async function __supabaseHandler(req: Request): Promise<Response> {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  if (req.method !== "POST") return json({ ok: false, code: "method_not_allowed", status: 405 }, 405);
  try {
    const raw = await req.text();
    if (new TextEncoder().encode(raw).byteLength > 4096) {
      return json({ ok: false, code: "cloud_usage_reset_invalid_request", status: 413 }, 413);
    }
    let body: Record<string, unknown>;
    try { body = object(JSON.parse(raw)); }
    catch { throw new CloudRequestError("cloud_usage_reset_invalid_request", 400); }
    const operationId = identifier(body.operation_id);
    const environment = cloudEnvironment();
    let name: string;
    let deviceId: string | undefined;
    let args: Record<string, unknown>;
    if (body.action === "reset") {
      const userId = await billingUserId(req.headers.get("Authorization"), {
        jwtSecret: supabaseEnvGet("JWT_SECRET"), jwtPublicKey: supabaseEnvGet("JWT_PUBLIC_KEY"),
      });
      name = "cloud_reset_device_usage";
      deviceId = identifier(body.device_id);
      args = { p_user_id: userId, p_device_id: deviceId, p_operation_id: operationId };
    } else if (body.action === "refresh") {
      const header = req.headers.get("Authorization");
      const token = header?.startsWith("Bearer ") ? header.slice(7).trim() : "";
      if (!token || token.length > 2048 || token.includes(".")) {
        throw new CloudRequestError("cloud_device_token_rejected", 401);
      }
      const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
      const hash = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
      name = "cloud_refresh_device_usage";
      args = { p_token_hash: hash, p_operation_id: operationId };
    } else {
      throw new CloudRequestError("cloud_usage_reset_invalid_request", 400);
    }
    const baseUrl = supabaseEnvGet("INSFORGE_BASE_URL");
    const serviceRoleKey = supabaseEnvGet("INSFORGE_SERVICE_ROLE_KEY");
    if (!baseUrl || !serviceRoleKey) throw new Error("Cloud reset configuration unavailable");
    const client = createClient({ baseUrl, edgeFunctionToken: serviceRoleKey,
      anonKey: supabaseEnvGet("INSFORGE_ANON_KEY") ?? supabaseEnvGet("ANON_KEY"), isServerMode: true });
    const { data, error } = await client.database.rpc(name, { ...args, p_environment: environment });
    if (error || !data || typeof data !== "object" || typeof data.ok !== "boolean") {
      throw new Error("Cloud reset RPC unavailable");
    }
    if (!data.ok) {
      const status = Number.isInteger(data.status) && data.status >= 400 && data.status < 600 ? data.status : 503;
      return json(data, status);
    }
    if (data.operation_id !== operationId || !["reset", "complete"].includes(data.status)
      || !Number.isSafeInteger(data.removed_rows) || data.removed_rows < 0
      || body.action === "refresh" && data.status !== "complete"
      || deviceId && data.device_id !== deviceId) {
      throw new Error("Invalid Cloud reset response");
    }
    try { uuid(data.device_id); uuid(data.machine_id); }
    catch { throw new Error("Invalid Cloud reset response"); }
    return json(data);
  } catch (error) {
    const code = error instanceof CloudRequestError ? error.code : "cloud_usage_reset_unavailable";
    const status = error instanceof CloudRequestError ? error.status : 503;
    return json({ ok: false, code, status }, status);
  }
}

export default __supabaseHandler;
if (typeof (globalThis as any).Deno?.serve === "function") {
  (globalThis as any).Deno.serve(__supabaseHandler);
}
