"use strict";

const assert = require("node:assert/strict");
const path = require("node:path");
const vm = require("node:vm");
const { createHmac, webcrypto } = require("node:crypto");
const { test } = require("node:test");
const { build } = require("esbuild");

const userId = "11111111-1111-4111-8111-111111111111";
const secret = "claims-merge-secret";

function chainFor(table, state) {
  const chain = {
    select() { return chain; },
    eq() { return chain; },
    is() { return chain; },
    async maybeSingle() {
      if (table === "tokentracker_user_settings") return { data: { perks_claims: state.current }, error: null };
      if (table === "tokentracker_public_views") return { data: null, error: null };
      if (table === "tokentracker_user_profiles") return { data: null, error: null };
      return { data: null, error: null };
    },
    async upsert(row) {
      state.writes.push({ table, row });
      return { error: null };
    },
  };
  return chain;
}

async function loadHandler(state) {
  const filename = path.resolve(__dirname, "../dashboard/edge-patches/tokentracker-public-visibility.ts");
  const out = await build({
    entryPoints: [filename], bundle: true, write: false, format: "cjs",
    platform: "node", target: "node20", logLevel: "silent",
    plugins: [{ name: "fixture-sdk", setup(builder) {
      builder.onResolve({ filter: /^npm:@insforge\/sdk/ }, () => ({ path: "sdk", namespace: "fixture" }));
      builder.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({
        contents: "export function createClient(){return globalThis.__fixtureClient}",
        loader: "js",
      }));
    } }],
  });
  const module = { exports: {} };
  const env = { JWT_SECRET: secret, INSFORGE_BASE_URL: "https://backend.test", INSFORGE_SERVICE_ROLE_KEY: "svc", INSFORGE_ANON_KEY: "anon" };
  const client = { database: { from: (table) => chainFor(table, state) } };
  vm.runInNewContext(out.outputFiles[0].text, {
    module, exports: module.exports, __fixtureClient: client,
    Deno: { env: { get: (name) => env[name] } },
    Request, Response, Headers, URL, TextEncoder, TextDecoder, crypto: webcrypto, atob,
    console: { log() {}, warn() {}, error() {} },
  });
  return module.exports.default;
}

function token() {
  const header = Buffer.from(JSON.stringify({ alg: "HS256" })).toString("base64url");
  const claims = Buffer.from(JSON.stringify({ sub: userId, role: "authenticated", exp: Date.now() / 1000 + 300 })).toString("base64url");
  const data = header + "." + claims;
  return data + "." + createHmac("sha256", secret).update(data).digest("base64url");
}

test("an older client's provider-only write cannot erase offer-keyed claims", async () => {
  const state = {
    current: {
      schema: 3,
      providers: {
        "mobileclaw-daily": { daily: { last: "2026-12-05", count: 5, monthKey: "2026-12", monthCount: 5 } },
        mobileclaw: { daily: { last: "2026-12-04", count: 1 } },
      },
      backfill: { schema: 1, cards: { devin: "2026-11-01" } },
    },
    writes: [],
  };
  const handler = await loadHandler(state);
  const response = await handler(new Request("https://backend.test/visibility", {
    method: "POST",
    headers: { Authorization: "Bearer " + token(), "Content-Type": "application/json" },
    body: JSON.stringify({
      perks_claims: {
        schema: 3,
        providers: { mobileclaw: { daily: { last: "2026-12-05", count: 2, monthKey: "2026-12", monthCount: 2 } } },
        backfill: { schema: 1, cards: { qwen_work: "2026-11-02" } },
      },
    }),
  }));
  assert.equal(response.status, 200);
  const settingsWrite = state.writes.find((write) => write.table === "tokentracker_user_settings");
  assert.ok(settingsWrite, "the settings row must be written");
  const blob = settingsWrite.row.perks_claims;
  assert.equal(blob.providers["mobileclaw-daily"].daily.count, 5, "new offer claim survives");
  assert.equal(blob.providers.mobileclaw.daily.count, 2, "old client's claim is merged, not dropped");
  assert.equal(blob.backfill.cards.devin, "2026-11-01");
  assert.equal(blob.backfill.cards.qwen_work, "2026-11-02");
});