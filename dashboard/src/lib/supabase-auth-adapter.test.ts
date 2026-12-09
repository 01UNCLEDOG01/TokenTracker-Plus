import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { detectCloudProvider, isPublicAnonKey, validateInsforgeBuildEnv } from "./insforge-deployment-config.mjs";
import { functionUrlFor } from "./function-url";

const sbMock = vi.hoisted(() => {
  const auth = {
    onAuthStateChange: vi.fn(() => ({ data: { subscription: { unsubscribe: vi.fn() } } })),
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
    delete (window as any).__TOKENTRACKER_RUNTIME_CONFIG__;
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
  });
});
