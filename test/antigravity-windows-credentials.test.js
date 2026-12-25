"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  loadAntigravityCredentials,
  fetchAntigravityLimits,
  probeAntigravityPortResult,
  decodeAntigravityWindowsCredentialBlob,
} = require("../src/lib/usage-limits");

const payload = JSON.stringify({
  token: {
    access_token: "ya29.credential-manager",
    refresh_token: "1//credential-manager",
    expiry: "2099-01-01T00:00:00Z",
  },
});

const quotaBody = (remainingFraction = 0.25) => ({
  code: 0,
  userStatus: {
    cascadeModelConfigData: {
      clientModelConfigs: [{
        label: "Claude Sonnet",
        modelOrAlias: { model: "claude-sonnet-4" },
        quotaInfo: { remainingFraction, resetTime: "2099-01-02T00:00:00.000Z" },
      }],
    },
  },
});

function processRunner({ csrf = true } = {}) {
  return (command, args) => {
    if (command === "/bin/ps") {
      return {
        status: 0,
        stdout: `123 /Applications/Antigravity.app/Contents/MacOS/language_server_macos --app_data_dir antigravity${csrf ? " --csrf_token abc123" : ""}\n`,
      };
    }
    if (command === "where" && args?.[0] === "lsof") {
      return { status: 0, stdout: "/usr/bin/lsof\n" };
    }
    if (command === "/usr/bin/lsof" || String(command).endsWith("lsof")) {
      return { status: 0, stdout: "lang 123 me 22u IPv4 0x123 0t0 TCP 127.0.0.1:51234 (LISTEN)\n" };
    }
    return { status: 1, stdout: "" };
  };
}

describe("Windows Antigravity Credential Manager", () => {
  it("reads the gemini:antigravity generic credential via credentialRunner", async () => {
    const creds = await loadAntigravityCredentials({
      home: path.join(os.tmpdir(), "tokentracker-agy-no-home-win"),
      platform: "win32",
      credentialRunner(target) {
        assert.equal(target, "gemini:antigravity");
        return { status: 0, stdout: `${payload}\n` };
      },
    });
    assert.equal(creds.accessToken, "ya29.credential-manager");
    assert.equal(creds.source, "credential-manager");
    assert.equal(creds.path, null);
  });

  it("does not read Credential Manager on linux unless a runner is injected", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-agy-win-linux-"));
    try {
      const creds = await loadAntigravityCredentials({
        home: tmp,
        platform: "linux",
        secretToolRunner: () => ({ status: 1, stdout: "" }),
      });
      assert.equal(creds, null);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("prefers a fresh Credential Manager token over an expired file", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-agy-win-fresh-"));
    try {
      const credPath = path.join(tmp, ".gemini", "antigravity-cli", "antigravity-oauth-token");
      fs.mkdirSync(path.dirname(credPath), { recursive: true });
      fs.writeFileSync(credPath, JSON.stringify({
        token: { access_token: "ya29.file-stale", refresh_token: "1//file-stale", expiry: "2020-01-01T00:00:00Z" },
      }), "utf8");
      const creds = await loadAntigravityCredentials({
        home: tmp,
        platform: "win32",
        nowMs: Date.parse("2026-11-26T00:00:00.000Z"),
        credentialRunner() { return { status: 0, stdout: payload }; },
      });
      assert.equal(creds.source, "credential-manager");
      assert.equal(creds.accessToken, "ya29.credential-manager");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("Windows Credential Manager blob decoding", () => {
  const token = (pad) => JSON.stringify({
    token: {
      access_token: "ya29.blob",
      refresh_token: "1//blob",
      expiry: "2099-01-01T00:00:00Z",
      note: pad,
    },
  });

  it("decodes UTF-8 JSON of both odd and even byte lengths", () => {
    const odd = token("x");
    const even = token("xy");
    assert.equal(Buffer.byteLength(odd, "utf8") % 2, 1);
    assert.equal(Buffer.byteLength(even, "utf8") % 2, 0);
    assert.equal(JSON.parse(decodeAntigravityWindowsCredentialBlob(Buffer.from(odd, "utf8"))).token.access_token, "ya29.blob");
    assert.equal(JSON.parse(decodeAntigravityWindowsCredentialBlob(Buffer.from(even, "utf8"))).token.access_token, "ya29.blob");
  });

  it("decodes UTF-16LE JSON when UTF-8 is not a valid credential", () => {
    const json = token("utf16");
    const blob = Buffer.from(json, "utf16le");
    assert.equal(JSON.parse(decodeAntigravityWindowsCredentialBlob(blob)).token.access_token, "ya29.blob");
  });

  it("reads an even-length UTF-8 blob from the agy-cred-b64 runner form", async () => {
    const even = token("xy");
    assert.equal(Buffer.byteLength(even, "utf8") % 2, 0);
    const creds = await loadAntigravityCredentials({
      home: path.join(os.tmpdir(), "tokentracker-agy-b64-even"),
      platform: "win32",
      credentialRunner() {
        return { status: 0, stdout: `agy-cred-b64:${Buffer.from(even, "utf8").toString("base64")}` };
      },
    });
    assert.equal(creds.accessToken, "ya29.blob");
    assert.equal(creds.source, "credential-manager");
  });

  it("supports an async credentialRunner and skips discovery when already aborted", async () => {
    const creds = await loadAntigravityCredentials({
      home: path.join(os.tmpdir(), "tokentracker-agy-async"),
      platform: "win32",
      async credentialRunner(target) {
        assert.equal(target, "gemini:antigravity");
        await new Promise((resolve) => setTimeout(resolve, 10));
        return { status: 0, stdout: `${payload}\n` };
      },
    });
    assert.equal(creds.accessToken, "ya29.credential-manager");
    assert.equal(creds.source, "credential-manager");

    const controller = new AbortController();
    controller.abort();
    let invoked = false;
    const aborted = await loadAntigravityCredentials({
      home: path.join(os.tmpdir(), "tokentracker-agy-aborted"),
      platform: "win32",
      signal: controller.signal,
      credentialRunner() {
        invoked = true;
        return { status: 0, stdout: `${payload}\n` };
      },
    });
    assert.equal(aborted, null);
    assert.equal(invoked, false);
  });

  it("rejects an unreadable or malformed credential result", async () => {
    for (const result of [
      { status: 1, stdout: payload },
      { status: 0, stdout: "agy-cred-b64:bm90IGpzb24=" },
      { status: 0, stdout: "not-json" },
    ]) {
      const creds = await loadAntigravityCredentials({
        home: path.join(os.tmpdir(), "tokentracker-agy-b64-invalid"),
        platform: "win32",
        credentialRunner: () => result,
      });
      assert.equal(creds, null);
    }
  });
});

describe("Antigravity HTTPS probe fallback", () => {
  it("treats an HTTPS 401 as a TLS response", async () => {
    const result = await probeAntigravityPortResult(18765, null, {
      timeoutMs: 1000,
      requestFn: async () => {
        throw new Error("HTTP 401: {\"code\":\"unauthenticated\",\"message\":\"missing CSRF token\"}");
      },
    });
    assert.equal(result.ok, false);
    assert.equal(result.responded, true);
  });

  it("treats an HTTPS 200 with invalid JSON as a TLS response", async () => {
    const result = await probeAntigravityPortResult(18765, null, {
      timeoutMs: 1000,
      requestFn: async () => {
        throw new Error("Invalid JSON response: Unexpected end of JSON input");
      },
    });
    assert.equal(result.ok, false);
    assert.equal(result.responded, true);
  });

  it("allows HTTP fallback when HTTPS never answers", async () => {
    const requestFn = async ({ scheme }) => {
      if (scheme === "https") throw new Error("connect ECONNREFUSED 127.0.0.1:18765");
      throw new Error("HTTP 401: missing CSRF token");
    };
    const https = await probeAntigravityPortResult(18765, null, { requestFn, timeoutMs: 1000, scheme: "https" });
    assert.equal(https.ok, false);
    assert.equal(https.responded, false);
    const http = await probeAntigravityPortResult(18765, null, { requestFn, timeoutMs: 1000, scheme: "http" });
    assert.equal(http.ok, false);
    assert.equal(http.responded, true);
  });

  it("does not issue an HTTP probe after an HTTPS status response", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-agy-no-http-retry-"));
    try {
      const schemes = [];
      await fetchAntigravityLimits({
        home: tmp,
        platform: "linux",
        commandRunner: processRunner(),
        requestFn({ scheme }) {
          schemes.push(scheme);
          throw new Error(scheme === "https" ? "HTTP 401: missing CSRF token" : "HTTP fallback must not run");
        },
        fetchImpl: async () => ({ ok: false, status: 503, json: async () => ({}) }),
      });
      assert.deepEqual(schemes, ["https"]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("still uses an HTTP-only local server when HTTPS never connects", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-agy-http-only-"));
    try {
      const schemes = [];
      const result = await fetchAntigravityLimits({
        home: tmp,
        platform: "linux",
        commandRunner: processRunner({ csrf: false }),
        requestFn({ scheme, path: requestPath }) {
          schemes.push(scheme);
          if (scheme === "https") throw new Error("connect ECONNREFUSED 127.0.0.1:51234");
          if (requestPath.includes("RetrieveUserQuotaSummary")) throw new Error("HTTP 404: not found");
          return quotaBody();
        },
        fetchImpl: async () => ({ ok: false, status: 503, json: async () => ({}) }),
      });
      assert.equal(result.configured, true);
      assert.equal(result.error, null);
      assert.equal(result.primary_window.used_percent, 75);
      assert.ok(schemes.includes("https"));
      assert.ok(schemes.includes("http"));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("reuses the discovered CSRF token on the HTTP fallback probe", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-agy-http-csrf-"));
    try {
      const seen = [];
      const result = await fetchAntigravityLimits({
        home: tmp,
        platform: "linux",
        commandRunner: processRunner({ csrf: true }),
        requestFn({ scheme, csrfToken, path: requestPath }) {
          seen.push({ scheme, csrfToken: csrfToken || null });
          if (scheme === "https") throw new Error("connect ECONNREFUSED 127.0.0.1:51234");
          if (!csrfToken) throw new Error("HTTP 401: missing CSRF token");
          if (requestPath.includes("RetrieveUserQuotaSummary")) throw new Error("HTTP 404: not found");
          return quotaBody();
        },
        fetchImpl: async () => ({ ok: false, status: 503, json: async () => ({}) }),
      });
      assert.equal(result.configured, true);
      assert.equal(result.error, null);
      assert.ok(seen.some((entry) => entry.scheme === "http" && entry.csrfToken === "abc123"));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("classifies an HTTP 401 as authentication failure, not a missing port", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-agy-http-401-"));
    fs.mkdirSync(path.join(tmp, ".gemini", "antigravity"), { recursive: true });
    try {
      const result = await fetchAntigravityLimits({
        home: tmp,
        platform: "linux",
        commandRunner: processRunner({ csrf: true }),
        requestFn({ scheme }) {
          if (scheme === "https") throw new Error("connect ECONNREFUSED 127.0.0.1:51234");
          throw new Error("HTTP 401: missing CSRF token");
        },
        fetchImpl: async () => ({ ok: false, status: 503, json: async () => ({}) }),
      });
      assert.equal(result.configured, true);
      assert.match(String(result.error || ""), /authentication failed/);
      assert.doesNotMatch(String(result.error || ""), /no working API port found/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
