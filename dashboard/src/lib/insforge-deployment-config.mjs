// Local-first fork: no official/bundled cloud instance. The default is
// "no cloud" — an empty defaultBaseUrl makes an unconfigured deployment
// resolve to invalid_backend_url (cloud UI hidden) instead of silently
// dialing the upstream project's InsForge backend.
export const OFFICIAL_INSFORGE_URL = "";

function decodeJwtPayload(token) {
  try {
    const parts = String(token || "").trim().split(".");
    if (parts.length !== 3 || parts.some((part) => !/^[A-Za-z0-9_-]+$/.test(part))) return null;
    return JSON.parse(atob(parts[1].replace(/-/g, "+").replace(/_/g, "/")));
  } catch {
    return null;
  }
}

export function detectCloudProvider({ baseUrl, anonKey, cloudProvider } = {}) {
  const explicit = String(cloudProvider || "").trim().toLowerCase();
  if (explicit === "supabase" || explicit === "insforge") return explicit;
  const key = String(anonKey || "").trim();
  if (/^sb_publishable_[A-Za-z0-9._-]+$/i.test(key)) return "supabase";
  try {
    const host = new URL(String(baseUrl || "").trim()).hostname.toLowerCase();
    if (host.endsWith(".supabase.co") || host.endsWith(".supabase.in") || host.endsWith(".supabase.net")) {
      return "supabase";
    }
  } catch { /* ignore invalid URL */ }
  const payload = decodeJwtPayload(key);
  const iss = String(payload?.iss || "").toLowerCase();
  if (iss === "supabase" || iss.includes("/auth/v1") || (String(payload?.ref || "").length > 0 && iss.includes("supabase"))) {
    return "supabase";
  }
  return "insforge";
}

export function isPublicAnonKey(value) {
  if (typeof value !== "string" || !value.trim()) return false;
  const key = value.trim();
  if (key.startsWith("ik_") || key.startsWith("sb_secret_")) return false;
  if (/^sb_publishable_[A-Za-z0-9._-]+$/i.test(key)) return true;
  if (/^anon_(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(key)) return true;
  const payload = decodeJwtPayload(key);
  return Boolean(payload && payload.role === "anon");
}

export function validateInsforgeDeployment({ baseUrl, anonKey, strictPair = false,
  defaultBaseUrl = OFFICIAL_INSFORGE_URL, defaultAnonKey = "" } = {}) {
  const configuredUrl = typeof baseUrl === "string" ? baseUrl.trim() : "";
  const configuredKey = typeof anonKey === "string" ? anonKey.trim() : "";
  let normalized;
  try {
    const parsed = new URL(configuredUrl || defaultBaseUrl);
    if (parsed.username || parsed.password || parsed.search || parsed.hash ||
      (parsed.protocol !== "https:" && !(parsed.protocol === "http:" &&
        ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname)))) throw new Error();
    normalized = parsed.toString().replace(/\/+$/, "");
  } catch {
    return { baseUrl: "", anonKey: "", errorCode: "invalid_backend_url" };
  }
  const custom = normalized !== defaultBaseUrl.replace(/\/+$/, "");
  if ((custom || strictPair) && !configuredKey)
    return { baseUrl: "", anonKey: "", errorCode: "missing_backend_anon_key" };
  if (custom && defaultAnonKey && configuredKey === defaultAnonKey)
    return { baseUrl: "", anonKey: "", errorCode: "missing_backend_anon_key" };
  const selectedKey = configuredKey || defaultAnonKey;
  if (selectedKey && !isPublicAnonKey(selectedKey))
    return { baseUrl: "", anonKey: "", errorCode: "invalid_backend_anon_key" };
  return { baseUrl: normalized, anonKey: selectedKey, errorCode: null };
}

export function validateInsforgeBuildEnv(env) {
  return validateInsforgeDeployment({
    baseUrl: env?.VITE_INSFORGE_BASE_URL || env?.VITE_TOKENTRACKER_BACKEND_BASE_URL || env?.VITE_SUPABASE_URL,
    anonKey: env?.VITE_INSFORGE_ANON_KEY || env?.VITE_TOKENTRACKER_BACKEND_ANON_KEY || env?.VITE_SUPABASE_ANON_KEY,
  });
}
