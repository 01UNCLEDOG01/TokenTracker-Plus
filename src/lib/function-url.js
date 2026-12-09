// Local-first fork: no instance receives privileged routing. Every configured
// cloud instance (self-hosted or otherwise) serves its functions through its
// own `/functions/` proxy route, and an unconfigured (local-only) runtime
// yields an empty URL that callers must gate on before fetching.
const { instanceFetch } = require("./instance-ca");

function decodeJwtPayload(token) {
  try {
    const parts = String(token || "").trim().split(".");
    if (parts.length !== 3) return null;
    return JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
  } catch {
    return null;
  }
}

function detectCloudProvider({ baseUrl, anonKey, cloudProvider } = {}) {
  const explicit = String(cloudProvider || "").trim().toLowerCase();
  if (explicit === "supabase" || explicit === "insforge") return explicit;
  const key = String(anonKey || "").trim();
  if (/^sb_publishable_[A-Za-z0-9._-]+$/i.test(key)) return "supabase";
  try {
    const host = new URL(String(baseUrl || "").trim()).hostname.toLowerCase();
    if (host.endsWith(".supabase.co") || host.endsWith(".supabase.in") || host.endsWith(".supabase.net")) {
      return "supabase";
    }
  } catch {
    /* ignore malformed url */
  }
  const claims = decodeJwtPayload(key);
  const iss = String(claims?.iss || "").toLowerCase();
  if (iss === "supabase" || iss.includes("/auth/v1") || String(claims?.ref || "").length > 0 && iss.includes("supabase")) {
    return "supabase";
  }
  return "insforge";
}

function functionUrlFor(baseUrl, slug, options = {}) {
  const root = String(baseUrl || "").trim().replace(/\/$/, "");
  if (!root) return "";
  const provider = detectCloudProvider({
    baseUrl: root,
    anonKey: options?.anonKey,
    cloudProvider: options?.cloudProvider ?? options?.provider,
  });
  return provider === "supabase"
    ? (slug ? `${root}/functions/v1/${slug}` : `${root}/functions/v1`)
    : `${root}/functions/${slug}`;
}

const defaultFetchImpl = (url, init) => instanceFetch(url, init);

async function fetchFunctionResponse(url, init = {}, fetchImpl = defaultFetchImpl) {
  // No legacy-host fallback: the upstream production functions host was
  // removed with the local-first flip, so a 404 is simply surfaced.
  // Private self-hosted instances use the same CA-aware direct transport as
  // account reads; otherwise script-launched uploads inherit a proxy and lose
  // the instance CA, leaving the queue stuck on a generic "fetch failed".
  return fetchImpl(url, init);
}

module.exports = { detectCloudProvider, functionUrlFor, fetchFunctionResponse };
