"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { transformSync } = require("esbuild");
const pricing = require("../src/lib/pricing");

const ROOT = path.join(__dirname, "..");
const EDGE_FILES = [
  "tokentracker-leaderboard-refresh.ts",
  "tokentracker-account-daily.ts",
  "tokentracker-account-summary.ts",
  "tokentracker-account-model-breakdown.ts",
  "tokentracker-account-heatmap.ts",
  "tokentracker-leaderboard-profile.ts",
  "tokentracker-account-monthly.ts",
  "tokentracker-account-hourly.ts",
];
const BLOCK_RE =
  /const MODEL_PRICING[\s\S]*?\nfunction getModelPricing\(model: string(?:, source = "")?\) \{[\s\S]*?\n\}/;

function loadEdgePricing(name) {
  const src = fs.readFileSync(path.join(ROOT, "dashboard/edge-patches", name), "utf8");
  const match = src.match(BLOCK_RE);
  assert.ok(match, `${name}: pricing block missing`);
  const { code } = transformSync(match[0], { loader: "ts", target: "es2020" });
  return vm.runInNewContext(`${code}\ngetModelPricing;`);
}

const EXPECTED = [
  ["gemini-4-helium", { input: 1.5, output: 7.5, cache_read: 0.075, cache_write: 0 }],
  ["gemini-helium", { input: 1.5, output: 7.5, cache_read: 0.075, cache_write: 0 }],
  ["Gemini4Helium", { input: 1.5, output: 7.5, cache_read: 0.075, cache_write: 0 }],
  ["gemini-4-helium-control", { input: 1.5, output: 7.5, cache_read: 0.075, cache_write: 0 }],
  ["gemini-4-helium-tiered", { input: 1.5, output: 7.5, cache_read: 0.075, cache_write: 0 }],
  ["gemini-4-helium-high", { input: 1.5, output: 7.5, cache_read: 0.075, cache_write: 0 }],
  ["glm-5.4", { input: 1.4, output: 4.4, cache_read: 0.26, cache_write: 0 }],
  ["GLM-5.4", { input: 1.4, output: 4.4, cache_read: 0.26, cache_write: 0 }],
  ["glm-5.3-flashx", { input: 0.37, output: 1.25, cache_read: 0.075, cache_write: 0 }],
  ["glm-5.3-flashx-legal", { input: 0.37, output: 1.25, cache_read: 0.075, cache_write: 0 }],
  ["step-5", { input: 1, output: 2.7, cache_read: 0.1, cache_write: 1 }],
  ["step-5-preview", { input: 1, output: 2.7, cache_read: 0.1, cache_write: 1 }],
  ["mimo-v2.6-pro", { input: 0.435, output: 0.87, cache_read: 0.0036, cache_write: 0 }],
  ["mimo-v2.6-flash", { input: 0.14, output: 0.28, cache_read: 0.0028, cache_write: 0 }],
  ["mimo-v2.6-flash-free", { input: 0.14, output: 0.28, cache_read: 0.0028, cache_write: 0 }],
  ["mimo-v2.6-pro-ultraspeed", { input: 4.35, output: 8.7, cache_read: 0.036, cache_write: 0 }],
  ["claude-opus-5-5-fast", { input: 8, output: 40, cache_read: 0.4, cache_write: 10 }],
  ["claude-opus-5.5-fast", { input: 8, output: 40, cache_read: 0.4, cache_write: 10 }],
  ["claude-fable-5-1", { input: 10, output: 50, cache_read: 0.25, cache_write: 12.5 }],
  ["claude-fable-5.1", { input: 10, output: 50, cache_read: 0.25, cache_write: 12.5 }],
  ["claude-opus-5-6", { input: 4, output: 20, cache_read: 0.2, cache_write: 5 }],
  ["claude-opus-5.6", { input: 4, output: 20, cache_read: 0.2, cache_write: 5 }],
  ["claude-opus-5-6-fast", { input: 8, output: 40, cache_read: 0.4, cache_write: 10 }],
  ["claude-opus-5.6-fast", { input: 8, output: 40, cache_read: 0.4, cache_write: 10 }],
  ["claude-sonnet-5-6", { input: 2, output: 10, cache_read: 0.1, cache_write: 2.5 }],
  ["claude-sonnet-5.6", { input: 2, output: 10, cache_read: 0.1, cache_write: 2.5 }],
];

test("all 13 Tier-1 verified SKUs resolve identically locally and across all 8 Edge copies", () => {
  const edgeFns = EDGE_FILES.map((name) => [name, loadEdgePricing(name)]);
  for (const [model, rates] of EXPECTED) {
    const local = pricing.getModelPricingInfo(model, { source: undefined });
    for (const [k, v] of Object.entries(rates)) {
      assert.equal(local[k], v, `local ${model}.${k}`);
    }
    for (const [name, fn] of edgeFns) {
      const edge = fn(model, "");
      for (const [k, v] of Object.entries(rates)) {
        assert.equal(edge[k], v, `${name} ${model}.${k}`);
      }
    }
  }
});

test("negative guards, isolation, disjoint Antigravity reasoning, and Tier-2 holds", () => {
  const edgeFns = EDGE_FILES.map((name) => [name, loadEdgePricing(name)]);

  // Strict unpriced variants (including bare `fable-5.1.1`)
  for (const blocked of ["gemini-4-helium-lite", "claude-fable-5.1.1", "fable-5.1.1"]) {
    const local = pricing.getModelPricingInfo(blocked, { source: undefined });
    assert.equal(local.input, 0, `local ${blocked} must stay unpriced`);
    assert.equal(local.output, 0, `local ${blocked} must stay unpriced`);
    for (const [name, fn] of edgeFns) {
      const edge = fn(blocked, "");
      assert.equal(edge.input || 0, 0, `${name} ${blocked} must stay unpriced`);
    }
  }

  // Standard glm-5.3-flash must remain untouched by glm-5.3-flashx
  const flashLocal = pricing.getModelPricingInfo("glm-5.3-flash", { source: undefined });
  assert.equal(flashLocal.input, 0.15);
  assert.equal(flashLocal.output, 0.5);
  assert.equal(flashLocal.cache_read, 0.03);

  // Antigravity stores output_tokens and reasoning_output_tokens disjointly; both bill once.
  const cost = pricing.computeRowCost({
    source: "antigravity",
    model: "gemini-4-helium",
    input_tokens: 1_000_000,
    output_tokens: 1_000_000,
    reasoning_output_tokens: 1_000_000,
    cached_input_tokens: 1_000_000,
    cache_creation_input_tokens: 0,
  });
  assert.ok(Math.abs(cost - (1.5 + 7.5 + 7.5 + 0.075)) < 1e-9, `unexpected cost: ${cost}`);

  // Cline free gateway rules remain $0 locally AND on all 8 Edge copies (`:free`, `cline-free/`, `cline-pass/`),
  // including for newly added MiMo V2.6 and Claude SKUs; bare `-free` remains list-priced.
  for (const clineZero of [
    "mimo-v2.6-flash:free",
    "cline-pass/glm-5.4",
    "cline-pass/mimo-v2.6-pro",
    "cline-free/mimo-v2.6-flash",
    "cline-pass/mimo-v2.6-pro-ultraspeed",
    "cline-pass/claude-opus-5-6",
    "cline-pass/claude-opus-5-6-fast",
    "cline-pass/claude-sonnet-5-6",
    "cline-pass/claude-fable-5-1",
  ]) {
    const local = pricing.getModelPricingInfo(clineZero, { source: "cline" });
    assert.equal(local.input || 0, 0, `local cline ${clineZero} must be $0`);
    for (const [name, fn] of edgeFns) {
      assert.equal(fn(clineZero, "cline").input || 0, 0, `${name}: cline ${clineZero} must be $0`);
    }
  }
  for (const [name, fn] of edgeFns) {
    assert.equal(fn("mimo-v2.6-flash-free", "cline").input, 0.14, `${name}: -free zeroing remains rejected`);
  }

  // Tier-2 UNKNOWN / held models remain untouched
  for (const held of ["gpt-6.3-astra-law", "gpt-6.2-cyber"]) {
    const local = pricing.getModelPricingInfo(held, { source: undefined });
    assert.equal(local.input, 0, `${held} must remain unpriced while Tier-2 HOLD`);
  }
  const gpt6Cyber = pricing.getModelPricingInfo("gpt-6-cyber", { source: undefined });
  assert.equal(gpt6Cyber.input, 20);
  assert.equal(gpt6Cyber.output, 100);
  assert.equal(gpt6Cyber.cache_read, 2);
  assert.equal(gpt6Cyber.cache_write, 25);
});
