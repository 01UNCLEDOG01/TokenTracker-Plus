"use strict";

/**
 * P0 2027-01-02 — OpenAI official-supplement account view must not fabricate
 * an input-only token split nor double the carried estimate.
 *
 * The official ledger (account/usage/read) returns one daily token total with
 * no input/cache/output/reasoning split. The upload row carries only total
 * tokens; the account model-breakdown edge must therefore:
 *   - report unknown_tokens = total - known split, token_split_unknown = true;
 *   - price the carried estimate ONCE per (source, model, tier), not once per
 *     pricing-day segment (the reported-cost map merges days by dimKey);
 *   - label the row as an estimate with cache_status unknown, never as
 *     unpriced list-price input or measured-zero cache/output.
 */
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { createHmac, webcrypto } = require("node:crypto");
const { test } = require("node:test");
const { build } = require("esbuild");

const filename = path.resolve(__dirname, "../dashboard/edge-patches/tokentracker-account-model-breakdown.ts");
const secret = "isolated-p0-openai-secret";
const userId = "11111111-1111-4111-8111-111111111111";

function authorization() {
  const head = Buffer.from(JSON.stringify({ alg: "HS256" })).toString("base64url");
  const body = Buffer.from(JSON.stringify({ sub: userId, role: "authenticated", exp: Date.now() / 1000 + 300 })).toString("base64url");
  return "Bearer " + head + "." + body + "." + createHmac("sha256", secret).update(head + "." + body).digest("base64url");
}

async function loadEdge() {
  const source = fs.readFileSync(filename, "utf8");
  const output = await build({
    stdin: { contents: source, resolveDir: path.dirname(filename), loader: "ts" },
    bundle: true, write: false, platform: "node", format: "cjs", target: "node20", logLevel: "silent",
    plugins: [{ name: "p0-sdk", setup(builder) {
      builder.onResolve({ filter: /^npm:@insforge\/sdk/ }, () => ({ path: "sdk", namespace: "p0" }));
      builder.onLoad({ filter: /.*/, namespace: "p0" }, () => ({ contents: "export function createClient(){return __fixtureClient}", loader: "js" }));
    } }],
  });
  const calls = { wire: 0, reported: 0 };
  const fixture = {
    database: {
      from: () => {
        const q = { select: () => q, eq: () => q, in: () => q, order: () => q, range: async () => ({ data: [], error: null }) };
        return q;
      },
      rpc: async (name, args) => {
        if (name === "cloud_account_access") return { data: { ok: true, available_from: null }, error: null };
        if (name === "leaderboard_read_version_token") return { data: { epoch: "p0-epoch", read_seq: 1 }, error: null };
        if (name === "account_trae_pricing_components" || name === "account_quality_payload") return { data: { dated: [], undated: [] }, error: null };
        if (name === "account_reported_cost_components") {
          calls.reported += 1;
          return { data: [
            { bucket: "2026-12-30", source: "openai", model: "OpenAI", pricing_tier: "peak", total_cost_usd: "3.500000" },
            { bucket: "2027-01-02", source: "openai", model: "OpenAI", pricing_tier: "peak", total_cost_usd: "4.250000" },
          ], error: null };
        }
        assert.equal(name, "account_model_breakdown_wire");
        calls.wire += 1;
        return {
          data: {
            source_names: ["openai"],
            model_names: ["OpenAI"],
            pricing_tiers: ["peak"],
            // One total-only openai row per pricing-day part: input/cache/output
            // are 0 because the official ledger reports no type split.
            dims: [[0, 0, 0, 1000000, 0, 0, 0, 0, 0]],
          },
          error: null,
        };
      },
    },
  };
  const module = { exports: {} };
  const context = vm.createContext({
    module, exports: module.exports, Request, Response, Headers, URL,
    TextEncoder, TextDecoder, Uint8Array, CompressionStream, crypto: webcrypto, atob,
    Deno: { env: { get: (name) => ({ JWT_SECRET: secret, INSFORGE_BASE_URL: "https://fixture.invalid", INSFORGE_SERVICE_ROLE_KEY: "fixture-admin" })[name] } },
    __fixtureClient: fixture,
  });
  vm.runInContext(output.outputFiles[0].text, context);
  return { handle: module.exports.default, calls };
}

test("account model breakdown keeps the official supplement split unknown and prices it once", async () => {
  const { handle, calls } = await loadEdge();
  const url = "https://fixture.invalid/?from=2026-12-30&to=2027-01-02";
  const res = await handle(new Request(url, { headers: { Authorization: authorization() } }));
  assert.equal(res.status, 200);
  assert.ok(calls.wire >= 2, "the range crosses a dated-price boundary and fetches per pricing step");
  const body = await res.json();
  const source = body.sources.find((s) => s.source === "openai");
  assert.ok(source, "openai source is present");
  const model = source.models.find((m) => m.model === "OpenAI");
  assert.ok(model, "OpenAI model row is present");
  assert.equal(source.totals.total_tokens, calls.wire * 1000000);
  assert.equal(source.totals.input_tokens, 0, "the total is NOT asserted as ordinary input");
  assert.equal(source.totals.cached_input_tokens, 0);
  assert.equal(source.totals.output_tokens, 0);
  assert.equal(source.totals.unknown_tokens, source.totals.total_tokens, "all tokens have an unknown split");
  assert.equal(model.totals.token_split_unknown, true);
  assert.equal(model.totals.unknown_tokens, model.totals.total_tokens);
  // The reported-cost map merges both days into one $7.75 entry; it must be
  // credited ONCE even though two pricing-day rows were fetched.
  assert.equal(Number(source.totals.total_cost_usd), 7.75, "carried estimate is not multiplied by the number of segments");
  assert.equal(Number(model.totals.total_cost_usd), 7.75);
  assert.equal(model.cost_basis, "estimated_supplement");
  assert.equal(model.cost_source, "estimated");
  assert.equal(model.cache_status, "unknown");
  assert.equal(model.pricing.status, "estimated");
});
