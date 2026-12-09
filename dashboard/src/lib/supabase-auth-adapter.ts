import type { Session, User } from "@supabase/supabase-js";
import { isLikelyExpiredAccessToken } from "./auth-token";

type SupabaseModule = typeof import("@supabase/supabase-js");

let supabaseModPromise: Promise<SupabaseModule> | null = null;
async function ensureSupabaseModule(): Promise<SupabaseModule> {
  if (!supabaseModPromise) {
    supabaseModPromise = import("@supabase/supabase-js");
  }
  return supabaseModPromise;
}

function readOAuthProviders(): string[] {
  const env = typeof import.meta !== "undefined" ? (import.meta as any).env : undefined;
  const raw = String(env?.VITE_SUPABASE_OAUTH_PROVIDERS || "github,google").trim();
  if (!raw || raw.toLowerCase() === "none") return [];
  return raw
    .split(",")
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
}

function normalizeUser(user: User | null | undefined) {
  if (!user) return null;
  const meta = user.user_metadata && typeof user.user_metadata === "object" ? user.user_metadata : {};
  return {
    ...user,
    profile: {
      name: meta.full_name || meta.name || meta.user_name || meta.preferred_username || null,
      avatar_url: meta.avatar_url || null,
    },
  };
}

function extractCallbackParams(): { code: string | null; hasRecoveryHash: boolean } {
  if (typeof window === "undefined") return { code: null, hasRecoveryHash: false };
  try {
    const search = new URLSearchParams(window.location.search);
    const code = search.get("insforge_code") || search.get("code") || null;
    const hash = String(window.location.hash || "");
    const hasRecoveryHash = hash.includes("access_token=") || hash.includes("type=recovery");
    return { code, hasRecoveryHash };
  } catch {
    return { code: null, hasRecoveryHash: false };
  }
}

export interface SupabaseCompatConfig {
  baseUrl: string;
  anonKey: string;
  auth?: { detectOAuthCallback?: boolean };
  fetch?: typeof fetch;
}

export async function createSupabaseCompatClient(config: SupabaseCompatConfig) {
  const { createClient } = await ensureSupabaseModule();
  const root = String(config.baseUrl || "").replace(/\/$/, "");
  const sb = createClient(root, config.anonKey, {
    auth: {
      autoRefreshToken: true,
      persistSession: true,
      detectSessionInUrl: false,
      flowType: "pkce",
    },
    ...(config.fetch ? { global: { fetch: config.fetch } } : {}),
  });

  let cachedSession: Session | null = null;
  let pendingCodeExchange: Promise<void> | null = null;
  let consumedCode: string | null = null;

  sb.auth.onAuthStateChange((_event, session) => {
    cachedSession = session ?? null;
  });

  async function ensureSessionHydrated(): Promise<Session | null> {
    if (pendingCodeExchange) {
      await pendingCodeExchange;
    }
    const { data } = await sb.auth.getSession();
    cachedSession = data?.session ?? null;
    if (cachedSession?.access_token && isLikelyExpiredAccessToken(cachedSession.access_token, 30_000)) {
      const refreshed = await sb.auth.refreshSession();
      if (!refreshed.error && refreshed.data?.session) {
        cachedSession = refreshed.data.session;
      }
    }
    return cachedSession;
  }

  if (config.auth?.detectOAuthCallback !== false && typeof window !== "undefined") {
    const { code, hasRecoveryHash } = extractCallbackParams();
    if (code && code !== consumedCode) {
      consumedCode = code;
      pendingCodeExchange = sb.auth
        .exchangeCodeForSession(code)
        .then(({ data }) => {
          if (data?.session) cachedSession = data.session;
        })
        .catch(() => {})
        .finally(() => {
          pendingCodeExchange = null;
        });
    } else if (hasRecoveryHash) {
      const hashParams = new URLSearchParams(window.location.hash.replace(/^#/, ""));
      const accessToken = hashParams.get("access_token");
      const refreshToken = hashParams.get("refresh_token");
      if (accessToken && refreshToken) {
        pendingCodeExchange = sb.auth
          .setSession({ access_token: accessToken, refresh_token: refreshToken })
          .then(({ data }) => {
            if (data?.session) cachedSession = data.session;
          })
          .catch(() => {})
          .finally(() => {
            pendingCodeExchange = null;
          });
      }
    }
  }

  return {
    provider: "supabase" as const,
    __supabase: sb,
    tokenManager: {
      getSession() {
        if (!cachedSession?.access_token) return null;
        return {
          accessToken: cachedSession.access_token,
          refreshToken: cachedSession.refresh_token,
          user: normalizeUser(cachedSession.user),
        };
      },
      getAccessToken() {
        return cachedSession?.access_token ?? null;
      },
      clearSession() {
        cachedSession = null;
      },
    },
    auth: {
      async getCurrentUser() {
        const session = await ensureSessionHydrated();
        if (!session?.access_token) {
          return { data: { user: null }, error: null };
        }
        if (session.user) {
          return { data: { user: normalizeUser(session.user) }, error: null };
        }
        const { data, error } = await sb.auth.getUser(session.access_token);
        if (error) return { data: { user: null }, error };
        return { data: { user: normalizeUser(data.user) }, error: null };
      },
      async refreshSession() {
        if (pendingCodeExchange) await pendingCodeExchange;
        const { data, error } = await sb.auth.refreshSession();
        if (data?.session) cachedSession = data.session;
        return {
          data: {
            accessToken: data?.session?.access_token ?? null,
            access_token: data?.session?.access_token ?? null,
            refreshToken: data?.session?.refresh_token ?? null,
            session: data?.session ?? null,
            user: normalizeUser(data?.user ?? data?.session?.user),
          },
          error,
        };
      },
      async signInWithPassword(credentials: { email: string; password: string }) {
        const { data, error } = await sb.auth.signInWithPassword({
          email: credentials.email,
          password: credentials.password,
        });
        if (data?.session) cachedSession = data.session;
        return {
          data: {
            user: normalizeUser(data?.user),
            accessToken: data?.session?.access_token ?? null,
            session: data?.session ?? null,
          },
          error,
        };
      },
      async signUp(credentials: { email: string; password: string }) {
        const emailRedirectTo = typeof window !== "undefined" ? `${window.location.origin}/auth/callback` : undefined;
        const { data, error } = await sb.auth.signUp({
          email: credentials.email,
          password: credentials.password,
          ...(emailRedirectTo ? { options: { emailRedirectTo } } : {}),
        });
        if (data?.session) cachedSession = data.session;
        return {
          data: {
            user: normalizeUser(data?.user),
            accessToken: data?.session?.access_token ?? null,
            requireEmailVerification: Boolean(data?.user && !data?.session),
          },
          error,
        };
      },
      async signInWithOAuth(options: { provider: string; redirectTo?: string; skipBrowserRedirect?: boolean }) {
        const { data, error } = await sb.auth.signInWithOAuth({
          provider: options.provider as any,
          options: {
            redirectTo: options.redirectTo,
            skipBrowserRedirect: options.skipBrowserRedirect,
          },
        });
        if (!error && data?.url && !options.skipBrowserRedirect && typeof window !== "undefined") {
          window.location.assign(data.url);
        }
        return { data, error };
      },
      async sendResetPasswordEmail(request: { email: string }) {
        const redirectTo = typeof window !== "undefined" ? `${window.location.origin}/reset-password` : undefined;
        const { data, error } = await sb.auth.resetPasswordForEmail(
          request.email,
          redirectTo ? { redirectTo } : undefined,
        );
        return { data, error };
      },
      async exchangeResetPasswordToken(request: { email?: string; code?: string }) {
        const session = await ensureSessionHydrated();
        if (session?.access_token) {
          return { data: { token: session.access_token }, error: null };
        }
        if (request.email && request.code) {
          const { data, error } = await sb.auth.verifyOtp({
            email: request.email,
            token: request.code,
            type: "recovery",
          });
          if (data?.session) cachedSession = data.session;
          return { data: { token: data?.session?.access_token ?? null }, error };
        }
        return { data: null, error: new Error("Missing recovery token or OTP code") };
      },
      async resetPassword(request: { newPassword: string; otp?: string }) {
        const { data, error } = await sb.auth.updateUser({ password: request.newPassword });
        return { data, error };
      },
      async getPublicAuthConfig() {
        // Ask GoTrue which providers are actually enabled instead of trusting a
        // build-time default: the login card must not offer a provider the
        // project has disabled (e.g. Google while only GitHub is configured).
        try {
          const res = await fetch(`${root}/auth/v1/settings`, {
            headers: { apikey: config.anonKey, Accept: "application/json" },
            cache: "no-store",
          });
          if (res.ok) {
            const settings = await res.json();
            const external = settings && typeof settings.external === "object" ? settings.external : {};
            const providers = Object.keys(external).filter(
              (name) => external[name] === true && !["email", "phone", "anonymous_users"].includes(name),
            );
            return { data: { oAuthProviders: providers }, error: null };
          }
        } catch {
          /* fall back to the build-time provider list below */
        }
        return {
          data: {
            oAuthProviders: readOAuthProviders(),
          },
          error: null,
        };
      },
      async signOut() {
        cachedSession = null;
        return sb.auth.signOut();
      },
    },
  };
}
