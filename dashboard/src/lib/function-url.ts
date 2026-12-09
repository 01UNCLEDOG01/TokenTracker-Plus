// Local-first fork: no instance receives privileged routing. Every configured
// cloud instance serves its functions through its own `/functions/` (InsForge)
// or `/functions/v1/` (Supabase) proxy route; an unconfigured (local-only)
// runtime yields an empty URL that callers must gate on before fetching.

function isSupabaseProvider(
  baseUrl: string,
  options: { anonKey?: string; cloudProvider?: string; provider?: string } = {},
  runtime?: { anonKey?: string; cloudProvider?: string },
): boolean {
  const explicit = String(options.cloudProvider ?? options.provider ?? runtime?.cloudProvider ?? "").trim().toLowerCase();
  if (explicit === "supabase") return true;
  if (explicit === "insforge") return false;
  const key = String(options.anonKey ?? runtime?.anonKey ?? "").trim();
  if (/^sb_publishable_[A-Za-z0-9._-]+$/i.test(key)) return true;
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    if (host.endsWith(".supabase.co") || host.endsWith(".supabase.in") || host.endsWith(".supabase.net")) return true;
  } catch { /* ignore invalid URL */ }
  try {
    const parts = key.split(".");
    if (parts.length === 3) {
      const payload = JSON.parse(atob(parts[1].replace(/-/g, "+").replace(/_/g, "/")));
      const iss = String(payload?.iss || "").toLowerCase();
      if (iss === "supabase" || iss.includes("/auth/v1") || (String(payload?.ref || "").length > 0 && iss.includes("supabase"))) {
        return true;
      }
    }
  } catch { /* ignore non-JWT keys */ }
  return false;
}

function runtimeDescriptor(): { baseUrl?: string; anonKey?: string; cloudProvider?: string; localOnly?: boolean } | undefined {
  if (typeof window === "undefined") return undefined;
  return (window as { __TOKENTRACKER_RUNTIME_CONFIG__?: { baseUrl?: string; anonKey?: string; cloudProvider?: string; localOnly?: boolean } })
    .__TOKENTRACKER_RUNTIME_CONFIG__;
}

function isLocalHostPage() {
  return typeof window !== "undefined" &&
    (window.location.hostname === "localhost" || window.location.hostname === "127.0.0.1");
}

export function functionUrlFor(
  baseUrl: string,
  slug: string,
  options: { anonKey?: string; cloudProvider?: string; provider?: string } = {},
) {
  const root = String(baseUrl || "").trim().replace(/\/$/, "");
  if (!root) return "";
  // Desktop app on localhost: the WebView's TLS store does not trust a
  // self-hosted instance's private CA, so browser→instance calls fail with
  // "Load failed" (leaderboard, avatar, account views). Route cloud
  // functions through the local server, which holds the CA trust, instead.
  const runtime = runtimeDescriptor();
  // The SDK's functions client joins this base with `/${slug}` itself, so an
  // empty slug must not leave a trailing slash (that yields a doubled
  // separator and an empty first path segment).
  if (isLocalHostPage() && runtime && runtime.localOnly !== true) {
    return slug ? `${window.location.origin}/api/cloud/functions/${slug}` : `${window.location.origin}/api/cloud/functions`;
  }
  return isSupabaseProvider(root, options, runtime)
    ? (slug ? `${root}/functions/v1/${slug}` : `${root}/functions/v1`)
    : `${root}/functions/${slug}`;
}

export async function fetchFunctionResponse(url: string, init: RequestInit = {}, fetchImpl = fetch) {
  // No legacy-host fallback: the upstream production functions host was
  // removed with the local-first flip, so a 404 is simply surfaced.
  return fetchImpl(url, init);
}
