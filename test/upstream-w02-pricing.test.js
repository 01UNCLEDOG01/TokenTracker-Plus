"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");
const { transformSync } = require("esbuild");
const pricing = require("../src/lib/pricing");
const { lookupPricing } = require("../src/lib/pricing/matcher");
const curated = require("../src/lib/pricing/curated-overrides.json");

const close = (a, b, label = "") => assert.ok(Math.abs(a - b) < 1e-9, `${label}: ${a} != ${b}`);

// Official rates verified 2026-12-18:
// - OpenAI pricing + Dec 11, 2026 changelog (Healthcare configurations)
// - https://platform.minimax.io/docs/guides/pricing
const healthcare = {
  "gpt-6.1-terra-healthcare": { input: 1, output: 5, cache_read: 0.05, cache_write: 1.25 },
  "gpt-6-luna-healthcare": { input: 0.1, output: 0.5, cache_read: 0.01, cache_write: 0.125 },
};
const miniHighspeed = { input: 1.6, output: 6.2, cache_read: 0.1, cache_write: 1.6 };
const miniM4 = { input: 0.8, output: 3.1, cache_read: 0.05, cache_write: 0.8 };

const terraVariants = (m) => [
  m, m.replace("6.1", "6-1"), m.toUpperCase(), `openai/${m}`, `codex/${m}`, `aihub-s108/${m}`,
  `${m}-low`, `${m}-high`, `${m}-max`, `${m}-xhigh-fast`, `${m}-fast`,
  `openai/${m}-medium`, `${m}high`, `${m}xhigh-fast`,
];
const lunaVariants = (m) => [
  m, m.toUpperCase(), `openai/${m}`, `codex/${m}`, `aihub-s108/${m}`,
  `${m}-low`, `${m}-high`, `${m}-max`, `${m}-xhigh-fast`, `${m}-fast`, `${m}high`,
];
const healthcareVariants = (m) => (m.includes("terra") ? terraVariants(m) : lunaVariants(m));
const unknownHealthcare = [
  "gpt-6.1-terra-healthcare-pro", "gpt-6.1-terra-healthcare-preview", "gpt-6.1-terra-healthcare-latest",
  "gpt-6.1-terra-healthcare-2026-12-11", "gpt-6.1-terra-healthcare:free", "gpt-6-1-terra-healthcare-pro",
  "gpt-6-luna-healthcare-pro", "gpt-6-luna-healthcare-preview", "gpt-6-luna-healthcare-latest",
  "gpt-6-luna-healthcare:free", "openai/gpt-6-luna-healthcare-preview",
  "gpt-6-luna-healthcarefast", "gpt-6.1-terra-healthcarefast", "gpt-6-1-terra-healthcarefast",
  "gpt-6-luna-healthcare-minimal", "gpt-6-luna-healthcare-thinking",
  "gpt-6.1-terra-healthcare-minimal", "gpt-6-1-terra-healthcare-thinking",
];
const deliveryIds = [
  "gpt-6.1-terra-healthcare-batch", "batch/gpt-6.1-terra-healthcare",
  "gpt-6-luna-healthcare-flex", "batch/gpt-6-luna-healthcare",
  "flex/gpt-6-luna-healthcare",
];
const miniHighspeedIds = [
  "MiniMax-M4-Highspeed", "minimax-m4-highspeed", "MiniMax-M4-highspeed",
  "minimax/MiniMax-M4-Highspeed", "openrouter/minimax/minimax-m4-highspeed",
  "minimax-cn/MiniMax-M4-Highspeed",
];
const miniHighspeedZeroIds = [
  "minimax-m4-highspeed-free", "cline-free/MiniMax-M4-Highspeed",
  "cline-pass/MiniMax-M4-Highspeed", "batch/minimax-m4-highspeed",
  "flex/minimax-m4-highspeed", "minimax-m4-highspeed-flex",
  "minimax-m4-highspeed-preview",
];

const EDGE_FILES = fs.readdirSync(path.join(__dirname, "../dashboard/edge-patches"))
  .filter((name) => name.endsWith(".ts"))
  .filter((name) => fs.readFileSync(path.join(__dirname, "../dashboard/edge-patches", name), "utf8").includes("const MODEL_PRICING"))
  .sort();

function edgeLookup(slug) {
  const source = fs.readFileSync(path.join(__dirname, "../dashboard/edge-patches", `${slug}.ts`), "utf8");
  const match = source.match(/const MODEL_PRICING[\s\S]*?\nfunction getModelPricing\(model: string(?:, source = "")?\) \{[\s\S]*?\n\}/);
  assert.ok(match, `${slug}: pricing block missing`);
  const context = vm.createContext({});
  vm.runInContext(transformSync(match[0], { loader: "ts", format: "cjs" }).code, context);
  return context.getModelPricing;
}

function edgeModelPricing(slug) {
  const source = fs.readFileSync(path.join(__dirname, "../dashboard/edge-patches", `${slug}.ts`), "utf8");
  const match = source.match(/const MODEL_PRICING[\s\S]*?\nfunction getModelPricing\(model: string(?:, source = "")?\) \{[\s\S]*?\n\}/);
  assert.ok(match, `${slug}: pricing block missing`);
  const context = vm.createContext({});
  vm.runInContext(`${transformSync(match[0], { loader: "ts", format: "cjs" }).code}\nthis.__pricing = MODEL_PRICING;`, context);
  return context.__pricing;
}

test("W02: GPT-6.1 Terra / GPT-6 Luna Healthcare local rates, aliases and strict unpriced ids (TT #1273)", () => {
  pricing.resetPricingForTests();
  for (const [model, rates] of Object.entries(healthcare)) {
    for (const source of ["codex", "cursor", "claude", "antigravity", "zed", "zcode"]) {
      for (const name of healthcareVariants(model)) {
        const actual = pricing.getModelPricing(name, { source });
        for (const [key, value] of Object.entries(rates)) {
          assert.equal(actual[key], value, `${source}/${name}/${key}`);
        }
        assert.equal(actual.priority_multiplier, 2, `${source}/${name}/priority`);
        assert.equal(actual.ultrafast_multiplier, undefined, `${source}/${name}/ultrafast`);
        assert.equal(pricing.getModelPricingInfo(name, { source }).status, "priced", `${source}/${name}`);
      }
    }
  }
  for (const model of unknownHealthcare) {
    assert.equal(lookupPricing(model, { curated, litellm: null }).hit, false, model);
    assert.equal(pricing.getModelPricingInfo(model, { source: "codex" }).status, "unpriced", model);
  }
  for (const model of deliveryIds) {
    assert.equal(pricing.getModelPricing(model, { source: "codex" }).input, 0, model);
  }
  for (const prefix of ["cline-free/", "cline-pass/", "cline-free-", "cline-pass-"]) {
    for (const model of Object.keys(healthcare)) {
      for (const source of ["cline", "codex", "antigravity", "claude"]) {
        assert.equal(pricing.getModelPricing(prefix + model, { source }).input, 0, `${source} ${prefix}${model}`);
      }
    }
  }
  const state = pricing.__getStateForTests();
  const saved = state.litellmPerMillionMap;
  try {
    state.litellmPerMillionMap = {
      ...saved,
      "gpt-6-luna-healthcare": { input: 0.1, output: 0.5, cache_read: 0.01, cache_write: 0.125 },
      "openai/gpt-6-luna-healthcare": { input: 0.1, output: 0.5, cache_read: 0.01, cache_write: 0.125 },
    };
    state.negativeCache.clear();
    for (const name of ["gpt-6-luna-healthcare", "openai/gpt-6-luna-healthcare"]) {
      assert.equal(pricing.getModelPricing(name, { source: "codex" }).priority_multiplier, 2, name);
      assert.equal(pricing.getModelPricing(name, { source: "codex" }).cache_write, 0.125, name);
    }
  } finally {
    state.litellmPerMillionMap = saved;
    state.negativeCache.clear();
  }
  // Base models and older healthcare configs are unchanged.
  assert.equal(pricing.getModelPricing("gpt-6.1-terra").input, 1);
  assert.equal(pricing.getModelPricing("gpt-6-luna").input, 0.1);
  for (const model of ["gpt-6-astra-healthcare", "gpt-6.1-sol-healthcare"]) {
    assert.notEqual(lookupPricing(model, { curated, litellm: null }).source, "curated:healthcare", model);
  }
});

test("W02: Terra/Luna Healthcare billing units, >272K long-context subset and Fast multiplier (TT #1273)", () => {
  pricing.resetPricingForTests();
  const row = (model, extra) => ({
    source: "codex", model, input_tokens: 0, cached_input_tokens: 0,
    cache_creation_input_tokens: 0, output_tokens: 0, ...extra,
  });
  for (const [model, r] of Object.entries(healthcare)) {
    close(pricing.computeRowCost(row(model, { input_tokens: 1e6 })), r.input, `${model} input`);
    close(pricing.computeRowCost(row(model, { output_tokens: 1e6 })), r.output, `${model} output`);
    close(pricing.computeRowCost(row(model, { cached_input_tokens: 1e6 })), r.cache_read, `${model} cache_read`);
    close(pricing.computeRowCost(row(model, { cache_creation_input_tokens: 1e6 })), r.cache_write, `${model} cache_write`);
  }
  const long = (model) => pricing.computeRowCost(row(model, {
    input_tokens: 300000, long_context_input_tokens: 300000,
    output_tokens: 100000, long_context_output_tokens: 100000,
  }));
  close(long("gpt-6.1-terra-healthcare"), 0.3 * 2 + 0.1 * 7.5, "terra healthcare long");
  close(long("gpt-6.1-terra-healthcare"), long("gpt-6.1-terra"), "base terra long");
  for (const model of ["gpt-6-1-terra-healthcare", "openai/gpt-6.1-terra-healthcare-high", "gpt-6.1-terra-healthcarehigh"]) {
    close(long(model), 0.3 * 2 + 0.1 * 7.5, model);
  }
  for (const model of ["gpt-6-luna-healthcare", "openai/gpt-6-luna-healthcare", "gpt-6-luna-healthcare-high", "gpt-6-luna-healthcarehigh"]) {
    close(long(model), 0.3 * 0.2 + 0.1 * 0.75, model);
  }
  const fastLong = (model) => pricing.computeRowCost(row(model, {
    input_tokens: 300000, long_context_input_tokens: 300000,
    output_tokens: 100000, long_context_output_tokens: 100000,
    priority_input_tokens: 300000, priority_output_tokens: 100000,
    priority_long_context_input_tokens: 300000, priority_long_context_output_tokens: 100000,
  }));
  close(fastLong("gpt-6-1-terra-healthcare"), 2 * (0.3 * 2 + 0.1 * 7.5), "terra fast long");
  close(fastLong("gpt-6-luna-healthcare"), 2 * (0.3 * 0.2 + 0.1 * 0.75), "luna fast long");
  close(pricing.computeRowCost(row("gpt-6-luna-healthcare", {
    cached_input_tokens: 300000, long_context_cached_input_tokens: 300000,
    cache_creation_input_tokens: 300000, long_context_cache_creation_input_tokens: 300000,
  })), 0.3 * 0.02 + 0.3 * 0.25, "luna long cache columns");
  // Pre-existing base-model boundaries are unchanged: dashed terra and base
  // luna do not receive the long-context premium.
  close(long("gpt-6-1-terra"), 0.3 * 1 + 0.1 * 5, "dashed base terra");
  close(long("gpt-6-luna"), 0.3 * 0.1 + 0.1 * 0.5, "base luna");
});

test("W02: MiniMax-M4-Highspeed resolves to its own curated rates and stays strict (TT #1286)", () => {
  pricing.resetPricingForTests();
  for (const name of miniHighspeedIds) {
    const hit = lookupPricing(name, { curated, litellm: {} });
    assert.equal(hit.hit, true, name);
    for (const [key, value] of Object.entries(miniHighspeed)) assert.equal(hit.value[key], value, `${name}/${key}`);
    for (const [key, value] of Object.entries(miniHighspeed)) assert.equal(pricing.getModelPricing(name)[key], value, `${name}/${key}`);
  }
  for (const [key, value] of Object.entries(miniM4)) {
    assert.equal(pricing.getModelPricing("MiniMax-M4")[key], value, `MiniMax-M4/${key}`);
    assert.equal(pricing.getModelPricing("minimax-m4")[key], value, `minimax-m4/${key}`);
  }
  const idx = (m) => curated.fuzzy.findIndex((entry) => entry.match === m);
  assert.ok(idx("minimax-m4-highspeed") >= 0);
  assert.ok(idx("minimax-m4-highspeed") < idx("minimax-m4"));
  assert.equal(curated.fuzzy[idx("minimax-m4-highspeed")].ref, "MiniMax-M4-Highspeed");
  for (const key of Object.keys(miniHighspeed)) assert.equal(curated.exact["MiniMax-M4-Highspeed"][key], miniHighspeed[key]);
  for (const name of miniHighspeedZeroIds) {
    assert.equal(lookupPricing(name, { curated, litellm: {} }).hit, false, name);
    assert.equal(pricing.getModelPricing(name).input, 0, name);
  }
  // 1M new input + 1M cache hit + 1M output; cache creation at input rate.
  close(pricing.computeRowCost({
    source: "minimax-code", model: "MiniMax-M4-Highspeed",
    input_tokens: 1_000_000, cached_input_tokens: 1_000_000, output_tokens: 1_000_000,
  }), 7.9, "minimax mix");
  close(pricing.computeRowCost({
    source: "minimax-code", model: "minimax/MiniMax-M4-Highspeed",
    input_tokens: 1_000_000, cache_creation_input_tokens: 1_000_000, output_tokens: 0,
  }), 3.2, "minimax cache write");
});

test("W02: edge pricing blocks are byte-identical and price all new SKUs consistently", () => {
  const blocks = new Set();
  for (const file of EDGE_FILES) {
    const source = fs.readFileSync(path.join(__dirname, "../dashboard/edge-patches", file), "utf8");
    const match = source.match(/const MODEL_PRICING[\s\S]*?\nfunction getModelPricing\(model: string(?:, source = "")?\) \{[\s\S]*?\n\}/);
    assert.ok(match, `${file}: pricing block missing`);
    blocks.add(match[0]);
  }
  assert.equal(blocks.size, 1, "all edge pricing blocks must be identical");

  for (const file of EDGE_FILES) {
    const slug = file.replace(/\.ts$/, "");
    const get = edgeLookup(slug);
    const table = edgeModelPricing(slug);
    for (const [model, rates] of Object.entries(healthcare)) {
      assert.deepEqual(
        { input: table[model].input, output: table[model].output, cache_read: table[model].cache_read, cache_write: table[model].cache_write },
        rates,
        `${slug} table ${model}`,
      );
      for (const name of healthcareVariants(model)) {
        for (const [key, value] of Object.entries(rates)) {
          assert.equal(get(name, "codex")[key], value, `${slug} ${name}/${key}`);
        }
      }
    }
    for (const name of unknownHealthcare) assert.equal(get(name, "codex").input, 0, `${slug} ${name}`);
    for (const name of deliveryIds) assert.equal(get(name, "codex").input, 0, `${slug} ${name}`);
    for (const prefix of ["cline-free/", "cline-pass/", "cline-free-", "cline-pass-"]) {
      for (const model of Object.keys(healthcare)) {
        assert.equal(get(prefix + model, "codex").input, 0, `${slug} ${prefix}${model}`);
      }
    }
    assert.equal(get("gpt-6.1-terra", "codex").input, 1);
    assert.equal(get("gpt-6.1-terra-high", "codex").input, 1);
    assert.equal(get("gpt-6-luna", "codex").input, 0.1);

    for (const key of Object.keys(miniHighspeed)) assert.equal(table["MiniMax-M4-Highspeed"][key], miniHighspeed[key], `${slug} table MiniMax-M4-Highspeed/${key}`);
    for (const name of miniHighspeedIds) {
      for (const [key, value] of Object.entries(miniHighspeed)) {
        assert.equal(get(name, "codex")[key], value, `${slug} ${name}/${key}`);
      }
    }
    for (const name of miniHighspeedZeroIds) assert.equal(get(name, "codex").input, 0, `${slug} ${name}`);
    for (const key of Object.keys(miniM4)) {
      assert.equal(get("MiniMax-M4", "codex")[key], miniM4[key], `${slug} MiniMax-M4/${key}`);
    }
  }
});