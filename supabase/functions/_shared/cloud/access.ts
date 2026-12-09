import type { createClient } from "../insforge-compat.ts";
import { supabaseEnvGet } from "../insforge-compat.ts";

type Client = ReturnType<typeof createClient>;
export type CloudAccess = Record<string, unknown> & {
  ok: boolean; code?: string; status?: number; available_from?: string | null;
};

export function cloudEnvironment(): "live" | "sandbox" {
  // New name for the live/sandbox selector; the old BILLING_ name is still
  // accepted so self-host deployments configured before the 1.13.2 rename keep
  // working.
  const value = supabaseEnvGet("TOKENTRACKER_CLOUD_ENVIRONMENT")
    || supabaseEnvGet("TOKENTRACKER_BILLING_ENVIRONMENT") || "live";
  if (value !== "live" && value !== "sandbox") throw new Error("Invalid Cloud environment");
  return value;
}

export async function cloudRpc(client: Client, name: string, args: Record<string, unknown>): Promise<CloudAccess> {
  const { data, error } = await client.database.rpc(name, { ...args, p_environment: cloudEnvironment() });
  if (error) throw new Error(error.message || "Cloud access unavailable");
  if (!data || typeof data !== "object" || typeof (data as CloudAccess).ok !== "boolean") {
    throw new Error("Invalid Cloud access response");
  }
  return data as CloudAccess;
}

export function cloudFailure(result: CloudAccess, cors: Record<string, string>): Response {
  const retryAfter = Number(result.retry_after_seconds);
  return Response.json({ ...result, error: result.code || "cloud_access_denied" }, {
    status: result.status || 403,
    headers: { ...cors, "Cache-Control": "no-store",
      ...(Number.isFinite(retryAfter) && retryAfter > 0 ? { "Retry-After": String(Math.ceil(retryAfter)) } : {}) },
  });
}

// Called after JWT verification, before the endpoint's caches or usage RPCs.
export async function cloudReadAccess(client: Client, userId: string, kind: string): Promise<CloudAccess> {
  return await cloudRpc(client, "cloud_account_access", { p_user_id: userId, p_kind: kind });
}

export function cloudHistoryFailure(access: CloudAccess, to: string): CloudAccess | null {
  // No recovery_url: this fork has no upgrade page to send the user to.
  return access.available_from && to < access.available_from
    ? { ...access, ok: false, code: "cloud_history_window_exceeded", status: 400 } : null;
}
