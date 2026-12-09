import type { createClient as CreateClient } from "@insforge/sdk";
import { functionUrlFor } from "./function-url";
import { detectCloudProvider, validateInsforgeDeployment } from "./insforge-deployment-config.mjs";
import { createSupabaseCompatClient } from "./supabase-auth-adapter";

/**
 * Local-first fork: no bundled cloud fallback. Cloud features require an
 * explicitly configured InsForge instance injected at runtime (the local
 * server sets `window.__TOKENTRACKER_RUNTIME_CONFIG__`) or `VITE_INSFORGE_*`
 * build-time variables for a self-hosted deployment. With neither present,
 * `getInsforgeRemoteUrl` returns "" and all cloud UI is hidden.
 *
 * The historical production fallback pointed at the upstream project's
 * InsForge instance and was removed with the local-first flip.
 */
const PROD_INSFORGE_BASE_URL = "";
const PROD_INSFORGE_ANON_KEY = "";

export const INSFORGE_INSTANCE_CHANGED_EVENT = "tt.insforgeInstanceChanged";
const INSTANCE_STORAGE_KEY = "tt.insforge.instance";
type RuntimeConfiguration = {
  baseUrl?: string; anonKey?: string; cloudProvider?: string; dashboardUrl?: string; configurationError?: string;
  localHistory?: boolean; localOnly?: boolean;
};
declare global {
  interface Window { __TOKENTRACKER_RUNTIME_CONFIG__?: RuntimeConfiguration; }
}

function localHost() {
  return typeof window !== "undefined" && ["localhost", "127.0.0.1"].includes(window.location.hostname);
}
export function getInsforgeConfiguration() {
  const runtime = typeof window === "undefined" ? undefined : window.__TOKENTRACKER_RUNTIME_CONFIG__;
  if (runtime !== undefined) {
    // The CLI injects `localOnly: true` with an empty baseUrl for its normal
    // single-machine / offline run. That descriptor is a VALID "no cloud"
    // state, not a misconfiguration: the operator never provided a backend, so
    // there is nothing to validate and nothing to warn about. Only an explicit
    // `configurationError` (malformed self-hosted config) or a descriptor that
    // claims a usable deployment without a baseUrl is an error worth surfacing.
    if (runtime?.localOnly === true && !runtime.configurationError && !runtime.baseUrl) {
      return { baseUrl: "", anonKey: "", errorCode: null, source: "runtime" as const };
    }
    if (!runtime || runtime.configurationError || !runtime.baseUrl) {
      return { baseUrl: "", anonKey: "", errorCode: "runtime_configuration_error", source: "runtime" as const };
    }
    return { ...validateInsforgeDeployment({ baseUrl: runtime.baseUrl, anonKey: runtime.anonKey,
      strictPair: true, defaultBaseUrl: PROD_INSFORGE_BASE_URL, defaultAnonKey: PROD_INSFORGE_ANON_KEY }), cloudProvider: runtime.cloudProvider, source: "runtime" as const };
  }
  const env = typeof import.meta !== "undefined" ? (import.meta.env as unknown as Record<string, string | undefined> | undefined) : undefined;
  return { ...validateInsforgeDeployment({
    baseUrl: env?.VITE_INSFORGE_BASE_URL || env?.VITE_TOKENTRACKER_BACKEND_BASE_URL || env?.VITE_SUPABASE_URL,
    anonKey: env?.VITE_INSFORGE_ANON_KEY || env?.VITE_TOKENTRACKER_BACKEND_ANON_KEY || env?.VITE_SUPABASE_ANON_KEY,
    defaultBaseUrl: PROD_INSFORGE_BASE_URL, defaultAnonKey: PROD_INSFORGE_ANON_KEY,
  }), cloudProvider: env?.VITE_CLOUD_PROVIDER, source: "build" as const };
}
export function getInsforgeConfigurationError(): string | null {
  return getInsforgeConfiguration().errorCode;
}
/**
 * Single-machine build: the CLI's runtime descriptor marks itself local-only.
 * Cloud navigation, account chrome, and cloud settings are hidden; a local
 * profile provides the visible identity instead.
 */
export function isLocalOnlyDeployment(): boolean {
  if (typeof window === "undefined") return false;
  return window.__TOKENTRACKER_RUNTIME_CONFIG__?.localOnly === true;
}

export function getInsforgeRemoteUrl(): string { return getInsforgeConfiguration().baseUrl; }
export function getInsforgeAnonKey(): string { return getInsforgeConfiguration().anonKey; }
export function getCloudProvider(): "insforge" | "supabase" {
  const config = getInsforgeConfiguration() as { baseUrl?: string; anonKey?: string; cloudProvider?: string };
  return detectCloudProvider({ baseUrl: config.baseUrl, anonKey: config.anonKey, cloudProvider: config.cloudProvider });
}
/**
 * A cloud backend exists only when the resolved base URL is non-empty. An empty
 * base URL is the local-only/offline state: `errorCode` is null there by
 * design, so `!errorCode` alone must never be read as "cloud configured".
 */
function hasInsforgeCloudBackend(config: { baseUrl?: string; errorCode?: string | null }): boolean {
  return !config.errorCode && Boolean(config.baseUrl);
}
export function isCloudInsforgeConfigured(): boolean { return hasInsforgeCloudBackend(getInsforgeConfiguration()); }
export function getInsforgeInstanceFingerprint(): string {
  return getInsforgeConfiguration().baseUrl;
}
export function isOfficialInsforgeInstance(): boolean {
  // Local-first: an unconfigured (or local-only) deployment must not masquerade
  // as the official instance — which no longer exists and resolves to "" — and
  // activate official-only behaviors. An empty base URL is "no cloud", never
  // "the official instance".
  const config = getInsforgeConfiguration();
  return hasInsforgeCloudBackend(config) && config.baseUrl === PROD_INSFORGE_BASE_URL;
}
export function getInsforgeConnectionHost(): string | null {
  const config = getInsforgeConfiguration();
  if (!hasInsforgeCloudBackend(config) || config.baseUrl === PROD_INSFORGE_BASE_URL) return null;
  return new URL(config.baseUrl).host;
}

type InsforgeClient = ReturnType<typeof CreateClient>;

// SDK 按需加载（2026-11-13 性能批）：@insforge/sdk 326KB 不进首屏关键路径，
// 首次需要客户端时动态 import；类型用 type-only 导入（构建期擦除）。
let sdkCreateClient: typeof CreateClient | null = null;
async function ensureSdkCreateClient(): Promise<typeof CreateClient> {
  if (!sdkCreateClient) {
    const mod = await import("@insforge/sdk");
    sdkCreateClient = mod.createClient;
  }
  return sdkCreateClient;
}

let insforgeClientSingleton: InsforgeClient | null = null;
let clientIdentity = "";
let restoreBlocked = false;

// The SDK's current session is in memory; PKCE and legacy auth keys belong
// to its own namespace. Provider preferences and local usage are untouched.
function clearSdkBrowserStorage() {
  if (typeof window === "undefined") return;
  for (const name of ["localStorage", "sessionStorage"] as const) {
    try {
      const storage = window[name];
      const keys = Array.from({ length: storage.length }, (_, index) => storage.key(index));
      for (const key of keys) {
        if (key && (/^insforge(?:[_:.-]|$)/i.test(key) || /^sb-[a-z0-9-]+-auth-token/i.test(key) || key === "tt.cloud.return")) storage.removeItem(key);
      }
    } catch { /* A disabled store cannot retain SDK PKCE for this session. */ }
  }
}
export function resetInsforgeClientForInstanceChange() {
  (insforgeClientSingleton as any)?.tokenManager?.clearSession?.();
  insforgeClientSingleton = null;
  clientIdentity = "";
  restoreBlocked = true;
  clearSdkBrowserStorage();
  // Don't fire INSFORGE_INSTANCE_CHANGED_EVENT — the dashboard handles
  // instance changes silently by re-fetching runtime config.
}
export function shouldRestoreInsforgeSession(): boolean { return !restoreBlocked; }
export function allowInsforgeSessionRestore(): void { restoreBlocked = false; }
export function isCurrentInsforgeClient(client: unknown): boolean {
  const config = getInsforgeConfiguration();
  if (!hasInsforgeCloudBackend(config) || client !== insforgeClientSingleton) return false;
  // The Supabase adapter is stored with a provider suffix so the identity also
  // changes when both providers share a base URL/key pair. This check must use
  // the same form, otherwise every Supabase client is judged stale and auth
  // calls surface "instance changed".
  const provider = detectCloudProvider({
    baseUrl: config.baseUrl,
    anonKey: config.anonKey,
    cloudProvider: (config as { cloudProvider?: string }).cloudProvider,
  });
  const expectedIdentity = provider === "supabase"
    ? `${config.baseUrl}\0${config.anonKey}\0supabase`
    : `${config.baseUrl}\0${config.anonKey}`;
  return clientIdentity === expectedIdentity;
}

export function getOrCreateInsforgeClient(): InsforgeClient | null {
  // 同步兼容入口：SDK 尚未加载时返回 null（调用方应改用 ensureInsforgeClient）。
  if (!sdkCreateClient) return insforgeClientSingleton;
  return buildInsforgeClient(sdkCreateClient);
}

/** 确保 SDK 已加载并返回（或创建）客户端；首屏后异步调用。 */
export async function ensureInsforgeClient(): Promise<InsforgeClient | null> {
  const config = getInsforgeConfiguration() as {
    baseUrl: string; anonKey: string; cloudProvider?: string; errorCode?: string | null; source: "runtime" | "build";
  };
  if (!hasInsforgeCloudBackend(config)) {
    if (insforgeClientSingleton) resetInsforgeClientForInstanceChange();
    return null;
  }
  const provider = detectCloudProvider({
    baseUrl: config.baseUrl,
    anonKey: config.anonKey,
    cloudProvider: config.cloudProvider,
  });
  if (provider === "supabase") {
    const identity = `${config.baseUrl}\0${config.anonKey}\0supabase`;
    if (insforgeClientSingleton && clientIdentity === identity) return insforgeClientSingleton;
    const { changed } = prepareClientSwitch(config.baseUrl, identity);
    const expectedBase = config.baseUrl;
    const markLocalProxy = config.source === "runtime" && localHost();
    insforgeClientSingleton = (await createSupabaseCompatClient({
      baseUrl: localHost() ? `${window.location.origin}/api/cloud/supabase` : config.baseUrl,
      anonKey: config.anonKey,
      auth: { detectOAuthCallback: !changed },
      ...(markLocalProxy ? { fetch: (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url, window.location.origin);
        if (url.origin !== window.location.origin) return fetch(input, init);
        const headers = new Headers(init?.headers || (input instanceof Request ? input.headers : undefined));
        headers.set("x-tokentracker-instance", expectedBase);
        return fetch(input, { ...init, headers });
      } } : {}),
    })) as unknown as InsforgeClient;
    clientIdentity = identity;
    return insforgeClientSingleton;
  }
  const create = await ensureSdkCreateClient();
  return buildInsforgeClient(create);
}

function prepareClientSwitch(baseUrl: string, identity: string) {
  let previousBase = "";
  try { previousBase = localStorage.getItem(INSTANCE_STORAGE_KEY) || ""; } catch { /* No persisted instance. */ }
  const changed = Boolean((clientIdentity && clientIdentity !== identity) ||
    (previousBase && previousBase !== baseUrl));
  if (changed) resetInsforgeClientForInstanceChange();
  try { localStorage.setItem(INSTANCE_STORAGE_KEY, baseUrl); } catch { /* Restoration stays conservative. */ }
  return { changed };
}

function buildInsforgeClient(createClient: typeof CreateClient): InsforgeClient | null {
  const config = getInsforgeConfiguration();
  if (!hasInsforgeCloudBackend(config)) {
    if (insforgeClientSingleton) resetInsforgeClientForInstanceChange();
    return null;
  }
  const identity = `${config.baseUrl}\0${config.anonKey}`;
  if (insforgeClientSingleton && clientIdentity === identity) return insforgeClientSingleton;
  const { changed } = prepareClientSwitch(config.baseUrl, identity);
  const expectedBase = config.baseUrl;
  const markLocalProxy = config.source === "runtime" && localHost();
  insforgeClientSingleton = createClient({
    baseUrl: localHost() ? window.location.origin : config.baseUrl,
    functionsUrl: functionUrlFor(config.baseUrl, "").replace(/\/$/, ""),
    anonKey: config.anonKey,
    auth: { detectOAuthCallback: !changed },
    ...(markLocalProxy ? { fetch: (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url, window.location.origin);
      if (url.origin !== window.location.origin) return fetch(input, init);
      const headers = new Headers(init?.headers || (input instanceof Request ? input.headers : undefined));
      headers.set("x-tokentracker-instance", expectedBase);
      return fetch(input, { ...init, headers });
    } } : {}),
  });
  clientIdentity = identity;
  return insforgeClientSingleton;
}
