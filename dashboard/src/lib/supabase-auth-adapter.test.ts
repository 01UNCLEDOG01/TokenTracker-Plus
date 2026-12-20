import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { detectCloudProvider, isPublicAnonKey, validateInsforgeBuildEnv } from "./insforge-deployment-config.mjs";
import { functionUrlFor } from "./function-url";

const sbMock = vi.hoisted(() => {
  const auth = {
    onAuthStateChange: vi.fn((_cb?: (event: string, session: any) => void) => ({ data: { subscription: { unsubscribe: vi.fn() } } })),
    getSession: vi.fn(),
    refreshSession: vi.fn(),
    getUser: vi.fn(),
    signInWithPassword: vi.fn(),
    signUp: vi.fn(),
    signInWithOAuth: vi.fn(),
    resetPasswordForEmail: vi.fn(),
    verifyOtp: vi.fn(),
    updateUser: vi.fn(),
    signOut: vi.fn(),
    exchangeCodeForSession: vi.fn(),
    setSession: vi.fn(),
  };
  return {
    createClient: vi.fn(() => ({ auth })),
    auth,
  };
});

vi.mock("@supabase/supabase-js", () => ({ createClient: sbMock.createClient }));

describe("Supabase frontend adapter and provider detection", () => {
  beforeEach(() => {
    vi.resetModules();
    sbMock.createClient.mockClear();
    for (const fn of Object.values(sbMock.auth)) {
      if (typeof fn === "function" && "mockReset" in fn) fn.mockReset();
    }
    sbMock.auth.onAuthStateChange.mockImplementation(() => ({
      data: { subscription: { unsubscribe: vi.fn() } },
    }));
    sbMock.auth.getSession.mockResolvedValue({ data: { session: null }, error: null });
    localStorage.clear();
    sessionStorage.clear();
    delete (window as any).__TOKENTRACKER_RUNTIME_CONFIG__;
    for (const key of [
      "VITE_INSFORGE_BASE_URL",
      "VITE_INSFORGE_ANON_KEY",
      "VITE_TOKENTRACKER_BACKEND_BASE_URL",
      "VITE_TOKENTRACKER_BACKEND_ANON_KEY",
      "VITE_SUPABASE_URL",
      "VITE_SUPABASE_ANON_KEY",
      "VITE_CLOUD_PROVIDER",
    ]) {
      vi.stubEnv(key, "");
    }
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    delete (window as any).__TOKENTRACKER_RUNTIME_CONFIG__;
  });

  it("reflects the providers GoTrue actually enables instead of the build default", async () => {
    vi.stubEnv("VITE_SUPABASE_URL", "https://myproj.supabase.co");
    vi.stubEnv("VITE_SUPABASE_ANON_KEY", "sb_publishable_abc123_XYZ");
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({
        external: { github: true, google: false, email: true, phone: false, anonymous_users: false },
      }), { status: 200, headers: { "Content-Type": "application/json" } }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const cfg = await import("./insforge-config");
    const client: any = await cfg.ensureInsforgeClient();
    const { data } = await client.auth.getPublicAuthConfig();
    expect(data.oAuthProviders).toEqual(["github"]);
    // jsdom runs on localhost, so the adapter dials the loopback proxy.
    expect(String(fetchMock.mock.calls[0][0])).toBe(`${window.location.origin}/api/cloud/supabase/auth/v1/settings`);
  });

  it("recognizes Supabase publishable keys and .supabase.co URLs while rejecting sb_secret_", () => {
    expect(isPublicAnonKey("sb_publishable_abc123_XYZ")).toBe(true);
    expect(isPublicAnonKey("sb_secret_never_expose_in_frontend")).toBe(false);
    expect(detectCloudProvider({ baseUrl: "https://myproj.supabase.co" })).toBe("supabase");
    expect(detectCloudProvider({ baseUrl: "https://custom.example", anonKey: "sb_publishable_abc123" })).toBe("supabase");
    expect(detectCloudProvider({ baseUrl: "https://custom.example", anonKey: "anon_" + "a".repeat(40) })).toBe("insforge");

    const envCfg = validateInsforgeBuildEnv({
      VITE_SUPABASE_URL: "https://myproj.supabase.co/",
      VITE_SUPABASE_ANON_KEY: "sb_publishable_abc123_XYZ",
    });
    expect(envCfg).toEqual({
      baseUrl: "https://myproj.supabase.co",
      anonKey: "sb_publishable_abc123_XYZ",
      errorCode: null,
    });
  });

  it("routes remote Supabase edge functions to /functions/v1/<slug> while keeping localhost proxy intact", () => {
    expect(functionUrlFor("https://myproj.supabase.co", "tokentracker-account-summary")).toBe(
      "https://myproj.supabase.co/functions/v1/tokentracker-account-summary",
    );
    expect(functionUrlFor("https://myproj.example.test", "tokentracker-account-summary")).toBe(
      "https://myproj.example.test/functions/tokentracker-account-summary",
    );
  });

  it("hydrates Supabase client automatically via ensureInsforgeClient for VITE_SUPABASE_* config", async () => {
    vi.stubEnv("VITE_SUPABASE_URL", "https://myproj.supabase.co");
    vi.stubEnv("VITE_SUPABASE_ANON_KEY", "sb_publishable_abc123_XYZ");
    const futureExp = Math.floor(Date.now() / 1000) + 3600;
    const jwt = `eyJhbGciOiJFUzI1NiJ9.${btoa(JSON.stringify({ sub: "user-1", exp: futureExp }))}.sig`;
    sbMock.auth.signInWithPassword.mockResolvedValue({
      data: {
        user: { id: "user-1", email: "dev@example.com", user_metadata: { full_name: "Dev" } },
        session: { access_token: jwt, refresh_token: "rt-1", user: { id: "user-1" } },
      },
      error: null,
    });
    sbMock.auth.getSession.mockResolvedValue({
      data: { session: { access_token: jwt, refresh_token: "rt-1", user: { id: "user-1", email: "dev@example.com" } } },
      error: null,
    });
    sbMock.auth.signInWithOAuth.mockResolvedValue({
      data: { url: "https://myproj.supabase.co/auth/v1/authorize?provider=github" },
      error: null,
    });

    const cfg = await import("./insforge-config");
    expect(cfg.getCloudProvider()).toBe("supabase");
    const client: any = await cfg.ensureInsforgeClient();
    expect(client).toBeTruthy();
    expect(client.provider).toBe("supabase");
    // Regression: the Supabase-backed client carries a provider suffix in its
    // identity; isCurrentInsforgeClient must accept it or every sign-in is
    // rejected with "instance changed".
    expect(cfg.isCurrentInsforgeClient(client)).toBe(true);

    const loginRes = await client.auth.signInWithPassword({ email: "dev@example.com", password: "secret" });
    expect(loginRes.data.user.id).toBe("user-1");
    expect(client.tokenManager.getAccessToken()).toBe(jwt);

    const oauthRes = await client.auth.signInWithOAuth({
      provider: "github",
      redirectTo: "tokentracker://auth/callback",
      skipBrowserRedirect: true,
    });
    expect(oauthRes.data.url).toContain("provider=github");
    expect(sbMock.auth.signInWithOAuth).toHaveBeenCalledWith({
      provider: "github",
      options: { redirectTo: "tokentracker://auth/callback", skipBrowserRedirect: true },
    });

    // A runtime instance switch must also invalidate a Supabase-backed client.
    window.__TOKENTRACKER_RUNTIME_CONFIG__ = {
      baseUrl: "https://other.supabase.co",
      anonKey: "sb_publishable_other",
    } as any;
    const replacement: any = await cfg.ensureInsforgeClient();
    expect(replacement).not.toBe(client);
    expect(cfg.isCurrentInsforgeClient(client)).toBe(false);
    expect(cfg.isCurrentInsforgeClient(replacement)).toBe(true);
  });

  it("recovers lost/stale local session via loopback relay proxy and notifies auth subscribers", async () => {
    window.__TOKENTRACKER_RUNTIME_CONFIG__ = {
      baseUrl: "https://myproj.supabase.co",
      anonKey: "sb_publishable_abc123_XYZ",
      cloudProvider: "supabase",
    } as any;
    const futureExp = Math.floor(Date.now() / 1000) + 3600;
    const recoveredJwt = `eyJhbGciOiJFUzI1NiJ9.${btoa(JSON.stringify({ sub: "user-1", exp: futureExp }))}.sig`;
    let authCallback: ((event: string, session: any) => void) | null = null;
    sbMock.auth.onAuthStateChange.mockImplementation((cb: any) => {
      authCallback = cb;
      return { data: { subscription: { unsubscribe: vi.fn() } } };
    });
    sbMock.auth.getSession.mockResolvedValue({ data: { session: null }, error: null });
    sbMock.auth.refreshSession.mockResolvedValue({ data: { session: null }, error: new Error("AuthSessionMissingError") });
    sbMock.auth.setSession.mockResolvedValue({
      data: {
        session: {
          access_token: recoveredJwt,
          refresh_token: "rt_recovered",
          user: { id: "user-1", email: "dev@example.com" },
        },
      },
      error: null,
    });
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({
        access_token: recoveredJwt,
        refresh_token: "rt_recovered",
        user: { id: "user-1", email: "dev@example.com" },
      }), { status: 200, headers: { "Content-Type": "application/json" } }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const cfg = await import("./insforge-config");
    const client: any = await cfg.ensureInsforgeClient();
    const events: string[] = [];
    const unsub = client.subscribeAuthChange((event: string) => events.push(event));

    const refreshed = await client.auth.refreshSession();
    expect(refreshed.error).toBeNull();
    expect(refreshed.data.accessToken).toBe(recoveredJwt);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0][0])).toBe(`${window.location.origin}/api/cloud/supabase/auth/v1/token?grant_type=refresh_token`);
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toEqual({ use_relay: true });
    expect(sbMock.auth.setSession).toHaveBeenCalledWith({
      access_token: recoveredJwt,
      refresh_token: "rt_recovered",
    });

    (authCallback as ((event: string, session: any) => void) | null)?.("SIGNED_OUT", null);
    expect(events).toContain("SIGNED_OUT");
    unsub();
  });

  it("logs out only this device instead of revoking every device's session", async () => {
    window.__TOKENTRACKER_RUNTIME_CONFIG__ = {
      baseUrl: "https://myproj.supabase.co",
      anonKey: "sb_publishable_abc123_XYZ",
      cloudProvider: "supabase",
    } as any;
    let resolveSignOut: (value: any) => void = () => {};
    sbMock.auth.signOut.mockImplementation(
      () => new Promise((resolve) => { resolveSignOut = resolve; }),
    );
    sbMock.auth.getSession.mockResolvedValue({ data: { session: null }, error: null });

    const cfg = await import("./insforge-config");
    const client: any = await cfg.ensureInsforgeClient();
    const pending = client.auth.signOut();

    // 2026-12-20 incident: the UI froze for about a minute because signOut
    // waited on GoTrue's global revoke, and that revoke then knocked the other
    // machine offline. The session must be gone locally before the network
    // call settles, and the call must ask for scope "local".
    expect(client.tokenManager.getAccessToken()).toBeNull();
    expect(sbMock.auth.signOut).toHaveBeenCalledWith({ scope: "local" });

    resolveSignOut({ error: null });
    await expect(pending).resolves.toEqual({ error: null });
  });
});
