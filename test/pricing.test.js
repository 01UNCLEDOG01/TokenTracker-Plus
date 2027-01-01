// Pricing resolver — unit tests for the LiteLLM + curated-overrides hybrid.
//
// Network is mocked via a fetchImpl injection so these tests are deterministic
// and offline-safe.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const matcher = require("../src/lib/pricing/matcher");
const fetcher = require("../src/lib/pricing/litellm-fetcher");
const pricing = require("../src/lib/pricing");
const curatedPricing = require("../src/lib/pricing/curated-overrides.json");

test("Claude 5.5 SKUs use official rates and Claude thinking is already billed in output (#762)", () => {
  pricing.resetPricingForTests();
  for (const [model, expected] of [
    ["claude-opus-5-5", 29.2], ["claude-opus-5.5", 29.2],
    ["claude-sonnet-5", 14.7], ["claude-sonnet-5-5", 14.6],
  ]) {
    const row = { source: "claude", model, input_tokens: 1e6, output_tokens: 5e5,
      cached_input_tokens: 1e6, cache_creation_input_tokens: 1e6, reasoning_output_tokens: 5e5 };
    assert.ok(Math.abs(pricing.computeRowCost(row) - expected) < 1e-9, model);
    assert.equal(pricing.computeRowCost(row), pricing.computeRowCost({ ...row, output_tokens: 1e6, reasoning_output_tokens: 0 }));
  }
  const litellm = { "claude-opus-5-5": { input: 4, output: 20 } };
  const result = matcher.lookupPricing("claude-opus-5-5", { curated: { exact: { "claude-opus-5": { input: 5, output: 25 } } }, litellm });
  assert.equal(result.source, "litellm:exact");
  assert.equal(matcher.lookupPricing("anthropic/claude-opus-5-5", { curated: { exact: { "claude-opus-5": { input: 5, output: 25 } } }, litellm: {} }).hit, false);
  assert.deepEqual(pricing.getModelPricing("k3-256k"), pricing.getModelPricing("k3"));
});

// ─────────────────────────────────────────────────────────────────────────────
// Helpers

function tmpCachePath(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-pricing-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return path.join(dir, "pricing.json");
}

function makeFetchImpl(payload, { delayMs = 0, fail = false } = {}) {
  return async () => {
    if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
    if (fail) throw new Error("simulated network failure");
    return payload;
  };
}

// Sample LiteLLM-shape data covering the cases tests will assert on.
const FIXTURE_LITELLM = {
  "claude-sonnet-4-6": {
    input_cost_per_token: 3e-6,
    output_cost_per_token: 1.5e-5,
    cache_read_input_token_cost: 3e-7,
    cache_creation_input_token_cost: 3.75e-6,
  },
  "claude-opus-4-6": {
    input_cost_per_token: 5e-6,
    output_cost_per_token: 2.5e-5,
    cache_read_input_token_cost: 5e-7,
    cache_creation_input_token_cost: 6.25e-6,
  },
  "claude-haiku-4-5-20251001": {
    input_cost_per_token: 1e-6,
    output_cost_per_token: 5e-6,
    cache_read_input_token_cost: 1e-7,
    cache_creation_input_token_cost: 1.25e-6,
  },
  "gpt-5.4": {
    input_cost_per_token: 2.5e-6,
    output_cost_per_token: 1.5e-5,
    cache_read_input_token_cost: 2.5e-7,
  },
  "gpt-5-codex": {
    input_cost_per_token: 1.25e-6,
    output_cost_per_token: 1e-5,
    cache_read_input_token_cost: 1.25e-7,
  },
  "gpt-4o": {
    input_cost_per_token: 2.5e-6,
    output_cost_per_token: 1e-5,
  },
  "gemini-2.5-pro": {
    input_cost_per_token: 1.25e-6,
    output_cost_per_token: 1e-5,
    cache_read_input_token_cost: 1.25e-7,
  },
  // Make sure the seed includes an entry CURATED also defines, so we can
  // assert CURATED wins.
  "kiro-cli-agent": {
    input_cost_per_token: 999e-6,
    output_cost_per_token: 999e-6,
  },
};

// ─────────────────────────────────────────────────────────────────────────────
// matcher.js — pure logic, no I/O

test("matcher: lookupPricing returns CURATED.exact match before LiteLLM", () => {
  const curated = {
    exact: { foo: { input: 1, output: 2 } },
    alias: {},
    fuzzy: [],
  };
  const litellm = { foo: { input: 999, output: 999 } };
  const r = matcher.lookupPricing("foo", { curated, litellm });
  assert.equal(r.hit, true);
  assert.equal(r.source, "curated:exact");
  assert.equal(r.value.input, 1);
});

test("matcher: Healthcare ids do not inherit general GPT-6 curated or LiteLLM rates", () => {
  const litellm = {
    "gpt-6-astra": { input: 8, output: 40, cache_read: 0.4, cache_write: 12.5 },
    "gpt-6.1-sol": { input: 2, output: 10, cache_read: 0.1, cache_write: 2.5 },
  };
  for (const model of [
    "gpt-6-astra-healthcare",
    "gpt-6.1-sol-healthcare",
    "gpt-6-astra-healthcare-high",
  ]) {
    const got = matcher.lookupPricing(model, { curated: curatedPricing, litellm });
    assert.equal(got.hit, false, model);
    assert.notEqual(got.source, "litellm:fuzzy", model);
  }
  const priced = matcher.lookupPricing("gpt-6.2-astra-healthcare", { curated: curatedPricing, litellm });
  assert.equal(priced.hit, true);
  assert.equal(priced.source, "curated:exact");
  assert.equal(priced.value.cache_write, 10);
});

test("matcher: lookupPricing falls back to LiteLLM exact when CURATED has no entry", () => {
  const curated = { exact: {}, alias: {}, fuzzy: [] };
  const litellm = { "gpt-5.4": { input: 2.5, output: 15 } };
  const r = matcher.lookupPricing("gpt-5.4", { curated, litellm });
  assert.equal(r.hit, true);
  assert.equal(r.source, "litellm:exact");
});

test("matcher: lookupPricing handles CURATED alias (source-scoped auto and literal alias)", () => {
  const curated = {
    exact: { "composer-1": { input: 1.25, output: 10 }, "target-model": { input: 2, output: 8 } },
    alias: { "legacy-name": "target-model" },
    fuzzy: [],
  };
  const r = matcher.lookupPricing("legacy-name", { curated, litellm: {} });
  assert.equal(r.hit, true);
  assert.equal(r.source, "curated:alias");
  assert.equal(r.value.input, 2);
  // W04-A: `auto` -> `composer-1` is scoped strictly to `cursor`.
  const rCursor = matcher.lookupPricing("auto", { curated, litellm: {}, source: "cursor" });
  assert.equal(rCursor.hit, true);
  assert.equal(rCursor.source, "curated:source-alias");
  assert.equal(rCursor.value.input, 1.25);
  assert.equal(matcher.lookupPricing("auto", { curated, litellm: {} }).hit, false);
});

test("matcher: lookupPricing handles CURATED fuzzy substring (kiro-future-xyz → kiro-cli-agent)", () => {
  const curated = {
    exact: { "kiro-cli-agent": { input: 3, output: 15 } },
    alias: {},
    fuzzy: [{ match: "kiro", ref: "kiro-cli-agent" }],
  };
  const r = matcher.lookupPricing("kiro-future-xyz", { curated, litellm: {} });
  assert.equal(r.hit, true);
  assert.equal(r.source, "curated:fuzzy");
});

test("matcher: GPT-5.6 codex tiers resolve to their real curated rates (not the gpt-5 fallback)", () => {
  const curated = require("../src/lib/pricing/curated-overrides.json");
  // LiteLLM has no gpt-5.6 yet; simulate that so curated must win.
  const litellm = { "gpt-5": { input: 1.25, output: 10, cache_read: 0.125 } };
  const cases = [
    ["gpt-5.6-sol", 5, 30, "curated:exact"],
    ["gpt-5.6-terra", 2, 12, "curated:exact"],
    ["gpt-5.6-luna", 0.2, 1.2, "curated:exact"],
    // reasoning-effort variants codex appends must still land on the right tier
    ["gpt-5.6-sol-high", 5, 30, null],
    ["gpt-5.6-solhigh", 5, 30, "curated:fuzzy"],
    ["gpt-5.6-terrahigh", 2, 12, "curated:fuzzy"],
    // The public bare alias resolves to Sol, never the older gpt-5 entry.
    ["gpt-5.6", 5, 30, "curated:fuzzy"],
  ];
  for (const [model, input, output, source] of cases) {
    const r = matcher.lookupPricing(model, { curated, litellm, source: "codex" });
    assert.equal(r.hit, true, `${model} should resolve`);
    assert.equal(r.value.input, input, `${model} input`);
    assert.equal(r.value.output, output, `${model} output`);
    if (source) assert.equal(r.source, source, `${model} source`);
  }
});

test("matcher: Kimi K3 aliases resolve to curated k3 rates (not the kimi-k2.5 fallback)", () => {
  const curated = require("../src/lib/pricing/curated-overrides.json");
  // LiteLLM has no k3 yet; simulate that so curated must win.
  const litellm = {};
  const cases = [
    // Kimi Code records the bare alias "k3" (modelAlias "kimi-code/k3")
    ["k3", 3, 15, "curated:exact"],
    ["kimi-k3", 3, 15, "curated:exact"],
    // suffixed variants still land on k3, never the generic "kimi" → k2.5 fuzzy
    ["kimi-k3-thinking", 3, 15, "curated:fuzzy"],
  ];
  for (const [model, input, output, source] of cases) {
    const r = matcher.lookupPricing(model, { curated, litellm, source: "kimi" });
    assert.equal(r.hit, true, `${model} should resolve`);
    assert.equal(r.value.input, input, `${model} input`);
    assert.equal(r.value.output, output, `${model} output`);
    assert.equal(r.value.cache_read, 0.3, `${model} cache_read`);
    if (source) assert.equal(r.source, source, `${model} source`);
  }
});

test("matcher: lookupPricing fuzzy match restores `digit-digit` to `digit.digit` (droid GLM parity)", () => {
  // Droid dash-normalizes upstream `GLM-5.1` to `glm-5-1`, but curated keys
  // are dot-delimited. The matcher must retry a dot-restored variant of the
  // input so dash-form inputs still resolve to the dot-form curated entry.
  const curated = {
    exact: { "glm-5.1": { input: 1.4, output: 4.4, cache_read: 0.26 } },
    alias: {},
    fuzzy: [{ match: "glm-5.1", ref: "glm-5.1" }],
  };
  const r = matcher.lookupPricing("glm-5-1-0", { curated, litellm: {} });
  assert.equal(r.hit, true, "expected dot-form fuzzy fallback to hit");
  assert.equal(r.source, "curated:exact-dot");
  assert.equal(r.value.input, 1.4);
});

test("matcher: GLM-5.3 and GLM-5.3-Flash resolve to their own curated rates (not the glm-5 fallback)", () => {
  const curated = require("../src/lib/pricing/curated-overrides.json");
  // LiteLLM keys the GLM-5.3 family only under provider prefixes
  // (`zai/glm-5.3`, `zai/glm-5.3-flash`), so bare queue names must resolve
  // via curated. Before these exact entries existed both ids fell through to
  // the "glm-5" fuzzy needle, billing the flash SKU at $1.0/$3.2 per MTok —
  // 6.7x its real rate.
  const litellm = {};
  const cases = [
    // flagship 5.3 keeps the 5.2 list rate (LiteLLM `zai/glm-5.3`)
    ["glm-5.3", 1.4, 4.4, 0.26, "curated:exact"],
    // flash SKU mirrors LiteLLM `zai/glm-5.3-flash`
    ["glm-5.3-flash", 0.15, 0.5, 0.03, "curated:exact"],
    // cased variants land on the flash entry via the case-insensitive exact
    // pass (stronger than the fuzzy needle that used to catch them); suffixed
    // variants still resolve via fuzzy
    ["GLM-5.3-Flash", 0.15, 0.5, 0.03, "curated:exact-ci"],
    ["glm-5.3-flash-thinking", 0.15, 0.5, 0.03, "curated:fuzzy"],
    // droid dash-forms restore the dot and hit exact-dot
    ["glm-5-3-flash", 0.15, 0.5, 0.03, "curated:exact-dot"],
    ["glm-5-3", 1.4, 4.4, 0.26, "curated:exact-dot"],
  ];
  for (const [model, input, output, cache_read, source] of cases) {
    const r = matcher.lookupPricing(model, { curated, litellm });
    assert.equal(r.hit, true, `${model} should resolve`);
    assert.equal(r.value.input, input, `${model} input`);
    assert.equal(r.value.output, output, `${model} output`);
    assert.equal(r.value.cache_read, cache_read, `${model} cache_read`);
    if (source) assert.equal(r.source, source, `${model} source`);
  }
});

test("matcher: lookupPricing strips a LiteLLM provider prefix for bare queue models", () => {
  // Queue rows store bare model names; LiteLLM keys are provider-qualified.
  const curated = { exact: {}, alias: {}, fuzzy: [] };
  const litellm = { "openrouter/xiaomi/mimo-v2.5-pro": { input: 1, output: 3, cache_read: 0.2 } };
  const r = matcher.lookupPricing("mimo-v2.5-pro", { curated, litellm });
  assert.equal(r.hit, true);
  assert.equal(r.source, "litellm:prefix-strip");
  assert.equal(r.value.input, 1);
});

test("matcher: prefix-strip is deterministic across providers (smallest key wins, order-independent)", () => {
  const curated = { exact: {}, alias: {}, fuzzy: [] };
  // Two providers expose the same model at different cache rates. JSON
  // insertion order must NOT decide the winner — the lexicographically
  // smallest key ("novita/..." < "openrouter/...") always wins.
  const a = { input: 0.1, output: 0.3, cache_read: 0.01 };
  const b = { input: 0.1, output: 0.3, cache_read: 0.02 };
  const r1 = matcher.lookupPricing("mimo-v2-flash", {
    curated,
    litellm: { "openrouter/xiaomi/mimo-v2-flash": a, "novita/xiaomimimo/mimo-v2-flash": b },
  });
  const r2 = matcher.lookupPricing("mimo-v2-flash", {
    curated,
    litellm: { "novita/xiaomimimo/mimo-v2-flash": b, "openrouter/xiaomi/mimo-v2-flash": a },
  });
  assert.equal(r1.source, "litellm:prefix-strip");
  assert.equal(r1.value.cache_read, 0.02, "novita key (smallest) wins");
  assert.equal(r2.value.cache_read, 0.02, "winner independent of insertion order");
});

test("matcher: Cursor auto beats a LiteLLM provider-prefixed bare collision (auto → composer-1)", () => {
  // W04-A: Cursor's "auto" maps to composer-1 before LiteLLM prefix-strip;
  // non-Cursor/sourceless "auto" stays unpriced rather than hitting openrouter/auto ($0).
  const curated = {
    exact: { "composer-1": { input: 1.25, output: 10 } },
    alias: {},
    fuzzy: [],
  };
  const litellm = { "openrouter/openrouter/auto": { input: 0, output: 0 } };
  const r = matcher.lookupPricing("auto", { curated, litellm, source: "cursor" });
  assert.equal(r.source, "curated:source-alias");
  assert.equal(r.value.input, 1.25);
  const rNonCursor = matcher.lookupPricing("auto", { curated, litellm, source: "trae-cn" });
  assert.equal(rNonCursor.hit, false);
  assert.equal(rNonCursor.source, "miss");
});

test("matcher: LiteLLM exact beats prefix-strip when a canonical bare key exists", () => {
  const curated = { exact: {}, alias: {}, fuzzy: [] };
  const litellm = {
    "gpt-4": { input: 30, output: 60 },
    "azure/gpt-4": { input: 10, output: 30 },
  };
  const r = matcher.lookupPricing("gpt-4", { curated, litellm });
  assert.equal(r.source, "litellm:exact");
  assert.equal(r.value.input, 30, "canonical bare key wins over a provider-prefixed one");
});

test("matcher: lookupPricing dot-form fallback covers exact-only Droid model ids", () => {
  const curated = {
    exact: { "MiniMax-M2.1": { input: 0.5, output: 3, cache_read: 0.05 } },
    alias: {},
    fuzzy: [],
  };
  const r = matcher.lookupPricing("minimax-m2-1-0", { curated, litellm: {} });
  assert.equal(r.hit, true, "expected dot-form exact fallback to hit");
  assert.equal(r.source, "curated:exact-dot");
  assert.equal(r.value.output, 3);
});

test("matcher: lookupPricing dot-form fallback covers LiteLLM exact ids", () => {
  const r = matcher.lookupPricing("vendor-model-2-1", {
    curated: { exact: {}, alias: {}, fuzzy: [] },
    litellm: { "vendor-model-2.1": { input: 0.2, output: 0.8 } },
  });
  assert.equal(r.hit, true);
  assert.equal(r.source, "litellm:exact-dot");
  assert.equal(r.value.input, 0.2);
});

test("matcher: lookupPricing dot-form fallback does NOT corrupt models without digit-digit pairs", () => {
  // Regression: ensure `claude-3-7-sonnet` doesn't accidentally land on a
  // hypothetical `claude-3.7-sonnet` fuzzy entry if one ever exists. The
  // regex is digit-dash-digit only; the original lookup must run first.
  const curated = {
    exact: { "claude-3-7-sonnet": { input: 3, output: 15 } },
    alias: {},
    fuzzy: [],
  };
  const r = matcher.lookupPricing("claude-3-7-sonnet", {
    curated,
    litellm: {},
  });
  assert.equal(r.hit, true);
  assert.equal(r.source, "curated:exact");
});

test("matcher: lookupPricing strips reasoning effort suffix to find LiteLLM base model", () => {
  const litellm = { "gpt-5-codex": { input: 1.25, output: 10 } };
  const r = matcher.lookupPricing("gpt-5-codex-high-fast", {
    curated: { exact: {}, alias: {}, fuzzy: [] },
    litellm,
  });
  assert.equal(r.hit, true);
  assert.equal(r.source, "litellm:strip");
  assert.equal(r.value.input, 1.25);
});

test("matcher: lookupPricing reverse-substring picks longest matching key", () => {
  const litellm = {
    "gpt-5": { input: 1, output: 1 },
    "gpt-5-codex": { input: 2, output: 2 },
  };
  const r = matcher.lookupPricing("gpt-5-codex-experimental", {
    curated: { exact: {}, alias: {}, fuzzy: [] },
    litellm,
  });
  assert.equal(r.hit, true);
  // Longest match wins — gpt-5-codex over gpt-5.
  assert.equal(r.source, "litellm:fuzzy");
  assert.equal(r.value.input, 2);
});

test("matcher: lookupPricing returns miss for completely unknown model", () => {
  const r = matcher.lookupPricing("totally-unknown-xyz-2099", {
    curated: { exact: {}, alias: {}, fuzzy: [] },
    litellm: { "gpt-5": { input: 1 } },
  });
  assert.equal(r.hit, false);
});

test("matcher: Antigravity model aliases only apply to Antigravity source", () => {
  const litellm = { "gpt-4o": { input: 999, output: 999 } };
  const curated = {
    exact: { "antigravity-gpt-oss-120b": { input: 2.5, output: 10 } },
    alias: {},
    fuzzy: [],
  };
  const generic = matcher.lookupPricing("gpt-oss-120b", {
    curated,
    litellm,
    source: "openrouter",
  });
  assert.equal(generic.hit, false);

  const antigravity = matcher.lookupPricing("gpt-oss-120b", {
    curated,
    litellm,
    source: "antigravity",
  });
  assert.equal(antigravity.hit, true);
  assert.equal(antigravity.source, "curated:exact");
  assert.equal(antigravity.value.input, 2.5);
});

test("matcher: Antigravity model normalization keeps the generation-specific id", () => {
  // The fork used to remap every Gemini 3.x to its 2.5 sibling because LiteLLM
  // had no 3.x entry. Upstream now prices 3.5–3.8, so only the router tier
  // labels are stripped and the real SKU survives.
  assert.equal(matcher.normalizeAntigravityModel("Gemini 3.5 Pro"), "gemini-3.5-pro");
  assert.equal(matcher.normalizeAntigravityModel("Gemini 3.5 Flash"), "gemini-3.5-flash");
  assert.equal(matcher.normalizeAntigravityModel("Gemini 3.8 Flash (N)"), "gemini-3.8-flash");
  assert.equal(
    matcher.normalizeAntigravityModel("gemini-3.8-flash-tiered"),
    "gemini-3.8-flash",
  );
  assert.equal(
    matcher.normalizeAntigravityModel("gemini-3.8-flash-cyber"),
    "gemini-3.8-flash-cyber",
  );
  assert.equal(matcher.normalizeAntigravityModel("Claude Haiku 4.6"), "claude-haiku-4-6");
  assert.equal(
    matcher.normalizeAntigravityModel("gpt-oss-120b"),
    "antigravity-gpt-oss-120b",
  );
  assert.notEqual(matcher.normalizeAntigravityModel("gpt-oss-20b"), "gpt-4o");
  assert.equal(matcher.normalizeAntigravityModel("Orchestrator (Argon)"), "antigravity-orchestrator");
});

test("matcher: Antigravity prices 3.8 Flash at its own SKU, not the 2.5 shim", () => {
  const litellm = {
    "gemini-3.8-flash": { input: 0.75, output: 3.75, cache_read: 0.075 },
    "gemini-2.5-flash": { input: 0.3, output: 2.5, cache_read: 0.03 },
    "gemini-2.5-flash-lite": { input: 0.1, output: 0.4, cache_read: 0.01 },
  };
  const curated = { exact: {}, alias: {}, fuzzy: [] };

  const priced = matcher.lookupPricing("gemini-3.8-flash-n", {
    curated,
    litellm,
    source: "antigravity",
  });
  assert.equal(priced.source, "litellm:exact");
  assert.equal(priced.value.input, 0.75);
  assert.equal(priced.value.cache_read, 0.075);

  // A generation upstream has not priced yet still gets the 2.5 sibling
  // rather than falling to an unpriced zero.
  const legacy = matcher.lookupPricing("gemini-3.9-flash", {
    curated,
    litellm,
    source: "antigravity",
  });
  assert.equal(legacy.source, "litellm:antigravity-legacy-alias");
  assert.equal(legacy.value.input, 0.3);

  // …including lite, which must not inherit the full Flash price.
  const lite = matcher.lookupPricing("gemini-3.9-flash-lite", {
    curated,
    litellm,
    source: "antigravity",
  });
  assert.equal(lite.value.input, 0.1);

  // The shim is Antigravity-only.
  const other = matcher.lookupPricing("gemini-3.9-flash", {
    curated,
    litellm,
    source: "cursor",
  });
  assert.equal(other.hit, false);
});

test("matcher: Zed model normalization maps display names + ids to pricing keys", () => {
  // Display names with "(Preview)" / spaces.
  assert.equal(matcher.normalizeZedModel("Claude Sonnet 4"), "claude-sonnet-4");
  assert.equal(matcher.normalizeZedModel("GPT-5 (Preview)"), "gpt-5");
  assert.equal(matcher.normalizeZedModel("Gemini 3 Pro (Preview)"), "gemini-3-pro");
  // "fast" must NOT be stripped (it is part of grok-code-fast-1).
  assert.equal(matcher.normalizeZedModel("Grok Code Fast 1 (Preview)"), "grok-code-fast-1");
  // Claude minors hyphenate; GPT minors keep the dot.
  assert.equal(matcher.normalizeZedModel("Claude Opus 4.5"), "claude-opus-4-5");
  assert.equal(matcher.normalizeZedModel("claude-opus-4.8"), "claude-opus-4-8");
  assert.equal(matcher.normalizeZedModel("GPT-5.2"), "gpt-5.2");
  assert.equal(matcher.normalizeZedModel("gpt-5.5"), "gpt-5.5");
  // Slash-style ids pass through.
  assert.equal(matcher.normalizeZedModel("openai/gpt-oss-20b"), "openai/gpt-oss-20b");
});

test("matcher: Claude normalization maps dotted display names to curated keys", () => {
  assert.equal(matcher.normalizeClaudeModel("Claude Opus 4.8"), "claude-opus-4-8");
  assert.equal(matcher.normalizeClaudeModel("claude-opus-4.8"), "claude-opus-4-8");
  assert.equal(matcher.normalizeClaudeModel("claude-opus-4.8-20260601"), "claude-opus-4-8-20260601");
  assert.equal(matcher.normalizeClaudeModel("opus-4-6"), "claude-opus-4-6");
  assert.equal(matcher.normalizeClaudeModel("opus-4.6"), "claude-opus-4-6");
  assert.equal(matcher.normalizeClaudeModel("opus8[1m]"), "opus8-1m");
  assert.equal(matcher.normalizeClaudeModel("4.6"), "4.6");
});

test("matcher: Claude normalization handles relay/gateway ids (#212)", () => {
  // Provider path prefix is stripped; standard OpenRouter order is preserved.
  assert.equal(matcher.normalizeClaudeModel("anthropic/claude-opus-4.6"), "claude-opus-4-6");
  assert.equal(
    matcher.normalizeClaudeModel("openrouter/anthropic/claude-opus-4.6"),
    "claude-opus-4-6",
  );
  // Inverted tier/version order from relays (the #212 model name), with date.
  assert.equal(
    matcher.normalizeClaudeModel("anthropic/claude-4.6-opus-20260205"),
    "claude-opus-4-6-20260205",
  );
  assert.equal(matcher.normalizeClaudeModel("claude-4-6-opus"), "claude-opus-4-6");
  assert.equal(matcher.normalizeClaudeModel("anthropic/claude-4.6-sonnet"), "claude-sonnet-4-6");
  // Claude 3.x is genuinely version-first and must NOT be reordered.
  assert.equal(
    matcher.normalizeClaudeModel("claude-3-5-sonnet-20241022"),
    "claude-3-5-sonnet-20241022",
  );
  assert.equal(matcher.normalizeClaudeModel("claude-3-7-sonnet"), "claude-3-7-sonnet");
  assert.equal(matcher.normalizeClaudeModel("claude-3-opus-20240229"), "claude-3-opus-20240229");
  // Fable joins the hyphenation (upstream #1090) so claude-fable-5.2 reaches
  // the curated key. The -latest alias is left untouched: it is not pinned
  // to a version.
  assert.equal(matcher.normalizeClaudeModel("claude-fable-5.2"), "claude-fable-5-2");
  assert.equal(
    matcher.normalizeClaudeModel("openrouter/anthropic/claude-fable-5.2"),
    "claude-fable-5-2",
  );
  assert.equal(
    matcher.normalizeClaudeModel("anthropic/claude-fable-5.2-20261109"),
    "claude-fable-5-2-20261109",
  );
  assert.equal(matcher.normalizeClaudeModel("claude-fable-5.2-fast"), "claude-fable-5-2-fast");
  assert.equal(matcher.normalizeClaudeModel("vertex_ai/claude-fable-latest"), "claude-fable-latest");
});

test("matcher: Cursor normalization preserves Grok Fast and canonicalizes Claude aliases", () => {
  assert.equal(
    matcher.normalizeCursorModel("composer-2-fast"),
    "composer-2-fast",
  );
  assert.equal(
    matcher.normalizeCursorModel("claude-opus-5-fast"),
    "claude-opus-5-fast",
  );
  assert.equal(
    matcher.normalizeCursorModel("cursor-grok-4.5-high-fast"),
    "cursor-grok-4.5-fast",
  );
  assert.equal(
    matcher.normalizeCursorModel("cursor-grok-4.5-high"),
    "cursor-grok-4.5",
  );
  assert.equal(
    matcher.normalizeCursorModel("grok-4.7-high-fast"),
    "cursor-grok-4.7-fast",
  );
  assert.equal(
    matcher.normalizeCursorModel("grok-4.6-medium"),
    "cursor-grok-4.6",
  );
  assert.equal(
    matcher.normalizeCursorModel("gemini-4-argon-high"),
    "gemini-4-argon",
  );
  assert.equal(
    matcher.normalizeCursorModel("claude-4.6-opus-medium-thinking"),
    "claude-opus-4-6",
  );
  assert.equal(
    matcher.normalizeCursorModel("claude-4.5-haiku-thinking"),
    "claude-haiku-4-5",
  );
});

test("matcher: Zed normalization only applies to the zed source", () => {
  const litellm = { "claude-opus-4-8": { input: 5, output: 25 } };
  const curated = { exact: {}, alias: {}, fuzzy: [] };
  // Under source=zed the display/dotted name resolves via normalization.
  const zed = matcher.lookupPricing("Claude Opus 4.8 (Preview)", { curated, litellm, source: "zed" });
  assert.equal(zed.hit, true);
  assert.equal(zed.value.input, 5);
  // Other sources do not get the Zed normalization (dotted name won't match).
  const other = matcher.lookupPricing("Claude Opus 4.8 (Preview)", { curated, litellm, source: "openrouter" });
  assert.equal(other.hit, false);
});

test("index: Antigravity gemini-4-argon backend variants inherit the published Argon rate (#1075)", () => {
  // Re-read 2026-12-30: Google marks gemini-4-argon deprecated and routes it
  // to gemini-4-carbon, so the variants carry Carbon's Standard card.
  const expected = { input: 4, output: 20, cache_read: 0.2 };
  // Backend telemetry suffixes (-b, -trial) and the dotted spelling are the
  // same Gemini 4 Argon public list rate already curated on the base id —
  // the fuzzy rules must resolve them instead of leaving them unpriced.
  for (const model of ["gemini-4-argon-b", "gemini-4-argon-trial", "gemini-4.argon-b"]) {
    for (const source of [undefined, "antigravity", "cursor"]) {
      const info = pricing.getModelPricingInfo(model, source ? { source } : {});
      assert.equal(info.status, "priced", `${model} ${source || "no-source"}`);
      assert.equal(info.input, expected.input, `${model} input`);
      assert.equal(info.output, expected.output, `${model} output`);
      assert.equal(info.cache_read, expected.cache_read, `${model} cache_read`);
    }
  }
  const base = pricing.getModelPricingInfo("gemini-4-argon", { source: "antigravity" });
  assert.equal(base.status, "priced");
  assert.equal(base.input, expected.input);
});

test("index: Antigravity orchestrator (argon) resolves to gemini-4-argon rate", () => {
  const expected = { input: 4, output: 20, cache_read: 0.2 };
  for (const model of ["antigravity-orchestrator", "antigravity-orchestrator-argon", "Orchestrator (Argon)"]) {
    const info = pricing.getModelPricingInfo(model, { source: "antigravity" });
    assert.equal(info.status, "priced", `${model} should be priced`);
    assert.equal(info.input, expected.input, `${model} input`);
    assert.equal(info.output, expected.output, `${model} output`);
    assert.equal(info.cache_read, expected.cache_read, `${model} cache_read`);
  }
});

test("pricing: Gemini 4 Carbon/Hydrogen + Muse Wonder SKUs price with effort suffixes (upstream TT v1.5.22 c58cf51)", () => {
  // Effort-decorated ids (Cursor decoration suffixes for gemini-4-*; Muse's
  // own -extra-high/-max for muse-wonder) must ride the curated substring
  // rules instead of falling to the gemini-3 catch-all or staying unpriced.
  const cases = [
    ["gemini-4-carbon", 4, 20, 0.2],
    ["gemini-4-carbon-high", 4, 20, 0.2],
    ["gemini-4-hydrogen", 1.5, 7.5, 0.075],
    ["gemini-4-hydrogen-low", 1.5, 7.5, 0.075],
    ["muse-wonder-1.0", 4, 20, 0.2],
    ["muse-wonder-1.0-max", 4, 20, 0.2],
    ["muse-wonder-1.0-extra-high", 4, 20, 0.2],
  ];
  for (const [model, input, output, cacheRead] of cases) {
    // source=qoder is intentionally excluded: Qoder international rows are
    // credit-billed and price at the qwen3.8-flash reference rate by design
    // (see QODER_INTL_CREDIT_REFERENCE_MODEL), regardless of model id.
    for (const source of [undefined, "cursor", "antigravity"]) {
      const info = pricing.getModelPricingInfo(model, source ? { source } : {});
      assert.equal(info.status, "priced", `${model} ${source || "no-source"}`);
      assert.equal(info.input, input, `${model} input`);
      assert.equal(info.output, output, `${model} output`);
      assert.equal(info.cache_read, cacheRead, `${model} cache_read`);
    }
  }
});

test("matcher: convertLitellmEntry rounds away float drift (1e-7 * 1e6 must be 0.1)", () => {
  const out = matcher.convertLitellmEntry({
    input_cost_per_token: 1e-6,
    cache_read_input_token_cost: 1e-7,
  });
  assert.equal(out.input, 1);
  assert.equal(out.cache_read, 0.1, "0.09999... must round to 0.1");
});

test("matcher: buildLitellmPerMillionMap skips _meta and entries without cost fields", () => {
  const map = matcher.buildLitellmPerMillionMap({
    _meta: { source: "x", cached_at: "now" },
    "gpt-5": { input_cost_per_token: 1.25e-6, output_cost_per_token: 1e-5 },
    "info-only": { mode: "chat", max_tokens: 100 },
  });
  assert.deepEqual(Object.keys(map), ["gpt-5"]);
});

// ─────────────────────────────────────────────────────────────────────────────
// litellm-fetcher.js — disk cache + seed fallback

test("fetcher: fresh disk cache is loaded without invoking fetch", async (t) => {
  const cachePath = tmpCachePath(t);
  await fsp.writeFile(
    cachePath,
    JSON.stringify({
      _meta: { source: "test", cached_at: new Date().toISOString() },
      "fake-model": { input_cost_per_token: 1e-6 },
    }),
  );
  let fetchCalls = 0;
  const result = await fetcher.loadLitellmData({
    cachePath,
    fetchImpl: async () => {
      fetchCalls++;
      return {};
    },
  });
  assert.equal(result.source, "disk-cache");
  assert.equal(fetchCalls, 0);
  assert.ok(result.data["fake-model"], "data round-trips through cache");
});

test("fetcher: stale disk cache triggers fetch, writes new cache", async (t) => {
  const cachePath = tmpCachePath(t);
  // Write a "stale" file (mtime 25h ago).
  await fsp.writeFile(cachePath, JSON.stringify({ _meta: {}, "old-model": {} }));
  const stale = Date.now() - 25 * 60 * 60 * 1000;
  await fsp.utimes(cachePath, new Date(stale), new Date(stale));

  const result = await fetcher.loadLitellmData({
    cachePath,
    fetchImpl: makeFetchImpl({
      "fresh-model": { input_cost_per_token: 2e-6 },
    }),
  });
  assert.equal(result.source, "upstream");
  assert.ok(result.data["fresh-model"]);
  // Cache file rewritten:
  const onDisk = JSON.parse(await fsp.readFile(cachePath, "utf8"));
  assert.ok(onDisk["fresh-model"]);
  assert.ok(!onDisk["old-model"], "stale entry replaced");
});

test("fetcher: fetch failure with no cache falls back to seed snapshot", async (t) => {
  const cachePath = tmpCachePath(t);
  // Don't pre-populate; ensure ENOENT path.
  const result = await fetcher.loadLitellmData({
    cachePath,
    fetchImpl: makeFetchImpl(null, { fail: true }),
  });
  assert.equal(result.source, "seed-snapshot");
  // Seed bundles ~2k models; spot-check a known one.
  assert.ok(result.data["gpt-5"], "seed must contain gpt-5");
});

test("fetcher: fetch failure with stale cache prefers stale cache over seed", async (t) => {
  const cachePath = tmpCachePath(t);
  await fsp.writeFile(
    cachePath,
    JSON.stringify({ _meta: {}, "stale-but-real": { input_cost_per_token: 5e-6 } }),
  );
  const stale = Date.now() - 25 * 60 * 60 * 1000;
  await fsp.utimes(cachePath, new Date(stale), new Date(stale));

  const result = await fetcher.loadLitellmData({
    cachePath,
    fetchImpl: makeFetchImpl(null, { fail: true }),
  });
  assert.equal(result.source, "stale-cache");
  assert.ok(result.data["stale-but-real"]);
});

// ─────────────────────────────────────────────────────────────────────────────
// index.js — public API + negative cache + computeRowCost contract

test("index: ensurePricingLoaded + getModelPricing returns CURATED for kiro entries", async (t) => {
  pricing.resetPricingForTests();
  const cachePath = tmpCachePath(t);
  await pricing.ensurePricingLoaded({
    cachePath,
    fetchImpl: makeFetchImpl(FIXTURE_LITELLM),
  });
  const kiro = pricing.getModelPricing("kiro-cli-agent");
  // CURATED says 3 / 15; LiteLLM fixture intentionally has 999/999 to verify
  // CURATED wins the race.
  assert.equal(kiro.input, 3);
  assert.equal(kiro.output, 15);
  assert.equal(kiro.cache_read, 0.3);
  assert.equal(kiro.cache_write, 3.75);
});

test("index: getModelPricing resolves claude-fable-5 from CURATED (not yet in LiteLLM)", async (t) => {
  pricing.resetPricingForTests();
  const cachePath = tmpCachePath(t);
  await pricing.ensurePricingLoaded({
    cachePath,
    fetchImpl: makeFetchImpl(FIXTURE_LITELLM),
  });
  // Fable 5 is Anthropic's top tier ($10/$50) and absent from LiteLLM, so the
  // curated exact entry must win or the dashboard renders $0 cost.
  const fable = pricing.getModelPricing("claude-fable-5");
  assert.equal(fable.input, 10);
  assert.equal(fable.output, 50);
  assert.equal(fable.cache_read, 1);
  assert.equal(fable.cache_write, 12.5);
  // End-to-end: a row must produce non-zero cost.
  const cost = pricing.computeRowCost({
    source: "claude",
    model: "claude-fable-5",
    input_tokens: 1_000_000,
    output_tokens: 0,
    cached_input_tokens: 0,
    cache_creation_input_tokens: 0,
    reasoning_output_tokens: 0,
  });
  assert.equal(cost, 10);
});

test("index: Claude Fable 5.2 standard ids price at $8/$40 and never fall through to Fable 5", async (t) => {
  pricing.resetPricingForTests();
  const cachePath = tmpCachePath(t);
  await pricing.ensurePricingLoaded({
    cachePath,
    fetchImpl: makeFetchImpl(FIXTURE_LITELLM),
  });
  // Standard tier, verified 2026-11-10 upstream (#1090) against the Anthropic
  // pricing page: $8 input, $40 output, $0.20 cache hits, $10 5-minute writes.
  const standard = { input: 8, output: 40, cache_read: 0.2, cache_write: 10 };
  const ids = [
    "claude-fable-5-2",
    "claude-fable-5.2",
    "Claude Fable 5.2",
    "Fable 5.2",
    "anthropic/claude-fable-5.2",
    "anthropic/claude-fable-5.2-20261109",
    "anthropic/claude-fable-5-2",
    "anthropic.claude-fable-5-2",
    "global.anthropic.claude-fable-5-2",
    "us.anthropic.claude-fable-5-2",
    "eu.anthropic.claude-fable-5-2",
    "vertex_ai/claude-fable-5-2",
    "vertex_ai/claude-fable-5-2@default",
    "azure_ai/claude-fable-5-2",
    "github_copilot/claude-fable-5.2",
    "bedrock/claude_platform/claude-fable-5-2",
    "openrouter/anthropic/claude-fable-5.2",
  ];
  for (const id of ids) {
    const got = pricing.getModelPricing(id, { source: "claude" });
    for (const field of Object.keys(standard)) {
      assert.equal(got[field], standard[field], `${id}.${field}`);
    }
  }
  // Without the claude normalizer the provider prefix stays, so the exact keys
  // and the fable-5.2 fuzzy needle have to carry these on their own.
  for (const id of ["anthropic/claude-fable-5.2", "bedrock/us-gov-east-1/anthropic.claude-fable-5-2", "Fable 5.2", "Claude Fable 5.2"]) {
    const got = pricing.getModelPricing(id);
    assert.equal(got.input, 8, id);
    assert.equal(got.output, 40, id);
  }
  // Fable 5 stays on its own rate.
  assert.equal(pricing.getModelPricing("claude-fable-5").input, 10);
  // The 5.2 needle is version-bounded. A dated Fable 5 id dot-restores to
  // something containing "fable-5.2", and fable-5-20 contains "fable-5-2";
  // neither is 5.2. These ids stay unpriced.
  for (const id of ["claude-fable-5-20250901", "claude-fable-5-20261109", "fable-5-20", "claude-fable-5-20"]) {
    assert.equal(pricing.getModelPricingInfo(id).status, "unpriced", id);
  }
});

test("matcher: the fable-latest guard beats a broad fable fuzzy needle", () => {
  // Synthetic curated table with the broad `fable` needle the guard exists to
  // stop: without the guard these ids price at the Fable 5 rate (a floating
  // alias must stay unpriced until a release is pinned).
  const curated = {
    exact: {
      "claude-fable-5": { input: 10, output: 50, cache_read: 1, cache_write: 12.5 },
      "claude-fable-5-2": { input: 8, output: 40, cache_read: 0.2, cache_write: 10 },
    },
    fuzzy: [
      { match: "fable", ref: "claude-fable-5" },
      { match: "fable-5-2", ref: "claude-fable-5-2" },
    ],
  };
  for (const id of ["claude-fable-latest", "anthropic/claude-fable-latest", "vertex_ai/claude-fable-latest"]) {
    assert.equal(matcher.lookupPricing(id, { curated }).hit, false, id);
  }
  // The bounded 5.2 needle still resolves its own ids through the same table.
  const pinned = matcher.lookupPricing("claude-fable-5-2", { curated });
  assert.equal(pinned.hit, true);
  assert.equal(pinned.value.input, 8);
});

test("index: Claude Fable 5.2 fast is its own 2x SKU and -latest stays unpriced", async (t) => {
  pricing.resetPricingForTests();
  const cachePath = tmpCachePath(t);
  await pricing.ensurePricingLoaded({
    cachePath,
    fetchImpl: makeFetchImpl(FIXTURE_LITELLM),
  });
  // Fast input/output are published ($16/$80). Cache dollars are not: the
  // pricing page only says caching multipliers stack on fast pricing, so the
  // Fable 5.2 0.025x read and 1.25x 5-minute write are applied to the $16 input.
  const fast = { input: 16, output: 80, cache_read: 0.4, cache_write: 20 };
  for (const id of [
    "claude-fable-5-2-fast",
    "claude-fable-5.2-fast",
    "azure_ai/claude-fable-5-2-fast",
    "anthropic/claude-fable-5.2-fast",
  ]) {
    const got = pricing.getModelPricing(id, { source: "claude" });
    for (const field of Object.keys(fast)) {
      assert.equal(got[field], fast[field], `${id}.${field}`);
    }
  }
  // Upstream checked 2026-11-10: Anthropic does not document claude-fable-latest
  // as an alias of 5.2, and the alias retargets on each release, so it stays
  // unpriced until an explicit exact entry pins a release.
  for (const id of ["claude-fable-latest", "anthropic/claude-fable-latest", "vertex_ai/claude-fable-latest", "bedrock/claude-fable-latest"]) {
    const info = pricing.getModelPricingInfo(id, { source: "claude" });
    assert.equal(info.status, "unpriced", id);
  }
});

test("index: Claude Mythos 5.2 and Fast mode price at official rates and do not fall through to Mythos 5", async (t) => {
  pricing.resetPricingForTests();
  const cachePath = tmpCachePath(t);
  await pricing.ensurePricingLoaded({
    cachePath,
    fetchImpl: makeFetchImpl(FIXTURE_LITELLM),
  });
  const standard = { input: 8, output: 40, cache_read: 0.2, cache_write: 10 };
  const standardIds = [
    "claude-mythos-5-2",
    "claude-mythos-5.2",
    "Claude Mythos 5.2",
    "anthropic/claude-mythos-5.2",
    "anthropic/claude-mythos-5-2",
  ];
  for (const id of standardIds) {
    const got = pricing.getModelPricing(id, { source: "claude" });
    for (const field of Object.keys(standard)) {
      assert.equal(got[field], standard[field], `${id}.${field}`);
    }
  }

  const fast = { input: 16, output: 80, cache_read: 0.4, cache_write: 20 };
  const fastIds = [
    "claude-mythos-5-2-fast",
    "claude-mythos-5.2-fast",
    "Claude Mythos 5.2 Fast",
  ];
  for (const id of fastIds) {
    const got = pricing.getModelPricing(id, { source: "claude" });
    for (const field of Object.keys(fast)) {
      assert.equal(got[field], fast[field], `${id}.${field}`);
    }
  }

  // The alias retargets on release. Both Fable and Mythos must stop after the
  // exact lookups, including provider-prefixed forms and speed decorations.
  for (const id of [
    "claude-mythos-latest",
    "anthropic/claude-mythos-latest",
    "claude-mythos-latest-fast",
    "claude-fable-latest",
  ]) {
    assert.equal(pricing.getModelPricingInfo(id, { source: "claude" }).status, "unpriced", id);
  }
});

test("index: GPT-6.2 long-context tier, Astra Law, and dated Ultrafast promo", async (t) => {
  pricing.resetPricingForTests();
  const cachePath = tmpCachePath(t);
  await pricing.ensurePricingLoaded({
    cachePath,
    fetchImpl: makeFetchImpl(FIXTURE_LITELLM),
  });

  const short = {
    source: "codex", input_tokens: 400_000, output_tokens: 1_000,
    cached_input_tokens: 0, cache_creation_input_tokens: 0, reasoning_output_tokens: 0,
  };
  const long = {
    ...short, long_context_input_tokens: 400_000, long_context_output_tokens: 1_000,
  };
  const longDelta = (model) => pricing.computeRowCost({ ...long, model }) - pricing.computeRowCost({ ...short, model });
  // 400K input at 2x plus half of 1K output: 3.2 + 0.02.
  assert.ok(Math.abs(longDelta("gpt-6.2-astra") - 3.22) < 1e-9);
  assert.ok(Math.abs(longDelta("gpt-6.2-sol") - 0.805) < 1e-9);
  assert.ok(Math.abs(longDelta("gpt-6.2-astra-law") - 3.22) < 1e-9);

  // Astra Law publishes no Fast/Ultrafast tier: exact rates, no multipliers.
  const law = pricing.getModelPricing("gpt-6.2-astra-law", { source: "codex" });
  assert.equal(law.input, 8);
  assert.equal(law.output, 40);
  assert.equal(law.cache_read, 0.4);
  assert.equal(law.cache_write, 10);
  assert.equal(law.ultrafast_multiplier, undefined);
  assert.equal(law.priority_multiplier, undefined);

  for (const [id, input, output, cacheRead, cacheWrite, longInputCost] of [
    ["gpt-6.2-astra-healthcare", 8, 40, 0.4, 10, 4.8],
    ["gpt-6.2-sol-healthcare", 2, 10, 0.1, 2.5, 1.2],
  ]) {
    for (const name of [id, `openai/${id}`, id.replace("6.2", "6-2"), `${id}-high`]) {
      const healthcare = pricing.getModelPricing(name, { source: "codex" });
      assert.equal(healthcare.input, input, name);
      assert.equal(healthcare.output, output, name);
      assert.equal(healthcare.cache_read, cacheRead, name);
      assert.equal(healthcare.cache_write, cacheWrite, name);
      assert.equal(healthcare.ultrafast_multiplier, undefined, name);
      assert.equal(healthcare.priority_multiplier, 2, name);
      assert.equal(pricing.getModelPricingInfo(name, { source: "codex" }).status, "priced", name);
    }
    assert.ok(Math.abs(pricing.computeRowCost({
      source: "codex", model: id, input_tokens: 300_000, long_context_input_tokens: 300_000,
    }) - longInputCost) < 1e-9);
    const shortRow = {
      source: "codex", model: id, input_tokens: 100_000,
      cached_input_tokens: 50_000, output_tokens: 10_000,
    };
    const base = 0.1 * input + 0.05 * cacheRead + 0.01 * output;
    assert.ok(Math.abs(pricing.computeRowCost(shortRow) - base) < 1e-9);
    assert.ok(Math.abs(pricing.computeRowCost({
      ...shortRow,
      priority_input_tokens: 100_000,
      priority_cached_input_tokens: 50_000,
      priority_output_tokens: 10_000,
    }) - base * 2) < 1e-9);
    assert.ok(Math.abs(pricing.computeRowCost({
      ...shortRow,
      ultrafast_input_tokens: 100_000,
      ultrafast_cached_input_tokens: 50_000,
      ultrafast_output_tokens: 10_000,
    }) - base) < 1e-9, "Healthcare must not inherit Ultrafast promotions");
  }

  const ultrafast = {
    source: "codex", input_tokens: 1_000_000, output_tokens: 0,
    cached_input_tokens: 0, cache_creation_input_tokens: 0, reasoning_output_tokens: 0,
    ultrafast_input_tokens: 1_000_000,
  };
  const costAt = (model, stamp) => pricing.computeRowCost({ ...ultrafast, model, hour_start: stamp });
  // Promo through 2027-03-01T08:00:00Z is 3x; the regular 6x applies after.
  assert.equal(costAt("gpt-6.2-astra", "2026-11-19T00:00:00Z"), 24);
  assert.equal(costAt("gpt-6.2-astra", "2027-04-01T00:00:00Z"), 48);
  assert.equal(costAt("gpt-6.2-sol", "2026-11-19T00:00:00Z"), 6);
  assert.equal(costAt("gpt-6.2-sol", "2027-04-01T00:00:00Z"), 12);
  // Law has no speed tier at all.
  assert.equal(costAt("gpt-6.2-astra-law", "2026-11-19T00:00:00Z"), 8);

  const info = pricing.getModelPricingInfo("gpt-6.2-astra", { source: "codex" });
  assert.equal(info.ultrafast_multiplier, 3);
  assert.equal(info.ultrafast_regular_multiplier, 6);
  assert.equal(info.ultrafast_promotion_ends_at, "2027-03-01T08:00:00Z");

  // Unknown family suffixes must not inherit the Astra/Sol price (upstream #1139).
  for (const id of [
    "gpt-6.2-astra-20260101",
    "gpt-6.2-astra-law-fast",
    "gpt-6.2-astra-law-priority",
    "gpt-6.2-sol-preview",
    "gpt-6.2-terra",
    "gpt-6-2-astra-preview",
    "gpt-6-astra-healthcare",
    "gpt-6.1-sol-healthcare",
    "gpt-6-astra-healthcare-high",
    "gpt-6.2-astra-healthcare-ultrafast",
  ]) {
    assert.equal(pricing.getModelPricingInfo(id, { source: "codex" }).status, "unpriced", id);
  }
  for (const id of ["gpt-6.2-astra-fast", "openai/gpt-6.2-sol", "openai/gpt-6.2-astra-law", "gpt-6-2-astra"]) {
    assert.equal(pricing.getModelPricingInfo(id, { source: "codex" }).status, "priced", id);
  }
});

test("index: qwen4-max, Gemini 4 Neon, and Mythos 5/5.1 price at official rates (TT #1145/#1149/#1179)", async (t) => {
  pricing.resetPricingForTests();
  const cachePath = tmpCachePath(t);
  await pricing.ensurePricingLoaded({
    cachePath,
    fetchImpl: makeFetchImpl(FIXTURE_LITELLM),
  });

  const qwen = { input: 1.5, output: 4.5, cache_read: 0.075, cache_write: 1.875 };
  for (const [id, source] of [
    ["qwen4-max", "codex"],
    ["qwen4-max-2026-01-01", "codex"],
    ["openai/qwen4-max", "codex"],
    ["qwen4-max-preview", "codex"],
    ["dashscope/qwen4-max-preview", "codex"],
    ["openrouter/qwen/qwen4-max-preview", "codex"],
    ["qwen4-max-preview", "cursor"],
    ["dashscope/qwen4-max-preview", "cursor"],
    ["qwen4-max-preview", "antigravity"],
    ["dashscope/qwen4-max-preview", "antigravity"],
    ["qwen4-max-preview", "unsloth"],
  ]) {
    const got = pricing.getModelPricing(id, { source });
    for (const [k, v] of Object.entries(qwen)) assert.equal(got[k], v, `${source}/${id}.${k}`);
    assert.equal(pricing.getModelPricingInfo(id, { source }).status, "priced", `${source}/${id}`);
  }
  for (const [id, source] of [
    ["qwen4-max-lite", "codex"],
    ["qwen4-max-plus", "codex"],
    ["qwen4-max-flash", "codex"],
    ["qwen4-max-preview-2026-11-11", "codex"],
    ["dashscope/qwen4-max-preview-2026-11-11", "codex"],
    ["dashscope-qwen4-max-preview-2026-11-11", "cursor"],
    ["openrouter/qwen/qwen4-max-preview-2026-11-11", "cursor"],
    ["dashscope-qwen4-max-preview-2026-11-11", "antigravity"],
    ["local/qwen4-max-preview", "unsloth"],
    ["unpriced/custom/qwen4-max-preview", "unsloth"],
    ["cline-free/qwen4-max-preview", "cline"],
    ["cline-pass/qwen4-max-preview", "cline"],
    ["batch/qwen4-max-preview", "cursor"],
    ["flex/qwen4-max-preview", "codex"],
  ]) {
    const got = pricing.getModelPricing(id, { source });
    assert.equal(got.input, 0, `${source}/${id}.input`);
    assert.equal(got.output, 0, `${source}/${id}.output`);
    assert.equal(pricing.getModelPricingInfo(id, { source }).status, "unpriced", `${source}/${id}`);
    assert.equal(pricing.computeRowCost({
      source, model: id, input_tokens: 1_000_000, output_tokens: 1_000_000,
    }), 0, `${source}/${id}.cost`);
  }

  const grok = pricing.getModelPricing("grok-4.7-latest", { source: "grok" });
  assert.equal(grok.input, 2);
  assert.equal(grok.output, 6);
  assert.equal(grok.cache_read, 0.5);
  assert.equal(grok.cache_write, 0);

  const neon = { input: 3, output: 15, cache_read: 0.15, cache_write: 0 };
  for (const id of ["gemini-4-neon", "gemini-4.neon", "gemini-4-neon-high", "gemini-4-neon-xhigh", "google/gemini-4-neon"]) {
    const got = pricing.getModelPricing(id, { source: "codex" });
    for (const [k, v] of Object.entries(neon)) assert.equal(got[k], v, `${id}.${k}`);
  }
  for (const id of ["gemini-4-neon-lite", "gemini-4-neon-20260101"]) {
    assert.equal(pricing.getModelPricingInfo(id, { source: "codex" }).status, "unpriced", id);
  }

  const mythos5 = { input: 10, output: 50, cache_read: 1, cache_write: 12.5 };
  for (const [k, v] of Object.entries(mythos5)) {
    assert.equal(pricing.getModelPricing("claude-mythos-5", { source: "codex" })[k], v, `mythos5.${k}`);
  }
  const mythos51 = { input: 10, output: 50, cache_read: 0.25, cache_write: 12.5 };
  for (const id of ["claude-mythos-5-1", "claude-mythos-5.1", "anthropic/claude-mythos-5.1", "anthropic/claude-mythos-5-1"]) {
    const got = pricing.getModelPricing(id, { source: "codex" });
    for (const [k, v] of Object.entries(mythos51)) assert.equal(got[k], v, `${id}.${k}`);
  }

  // Version-continuation and speculative suffixes stay unpriced — the LiteLLM
  // reverse-substring pass (step 7) must not rescue them either.
  for (const id of [
    "claude-mythos-5.2.1", "claude-mythos-5-20", "claude-mythos-5-preview",
    "claude-mythos-5.1.1", "claude-mythos-5-2.1", "claude-mythos-latest-preview",
    "claude-fable-5.2.1", "claude-fable-5-20250901",
  ]) {
    assert.equal(pricing.getModelPricingInfo(id, { source: "codex" }).status, "unpriced", id);
  }
  // Known SKUs and the #1075 argon variant inheritance are untouched.
  for (const id of ["claude-mythos-5-2-fast", "claude-fable-5.2", "gemini-4-argon-b", "gemini-4-argon-trial", "gemini-4-carbon-high"]) {
    assert.equal(pricing.getModelPricingInfo(id, { source: "codex" }).status, "priced", id);
  }
});

test("index: hy4-flash ids bill at the Hy4.1 flash card — free ≠ 0 (站主裁定 2026-11-20)", async (t) => {
  pricing.resetPricingForTests();
  const cachePath = tmpCachePath(t);
  await pricing.ensurePricingLoaded({
    cachePath,
    fetchImpl: makeFetchImpl(FIXTURE_LITELLM),
  });
  // WorkBuddy-CN emits the -free suffixed id during the limited-free window.
  // The owner ruling: there is no free-at-zero — usage is recorded at the
  // model's actual value. Re-read 2026-12-30, TokenHub prices Hy4.1 flash
  // separately from Hy4 (0.5 / 2 / 0.02 RMB per MTok = 0.0694 / 0.2778 /
  // 0.0028 USD at the repo's 7.2 basis), so the flash ids carry that card and
  // must not inherit the Hy4 preview rate (~12x higher).
  const flashRates = { input: 0.0694, output: 0.2778, cache_read: 0.0028, cache_write: 0.0694 };
  for (const id of ["hy4-flash-free", "hy4-flash", "hy4.1-flash-free"]) {
    const got = pricing.getModelPricing(id, { source: "workbuddy-cn" });
    for (const [k, v] of Object.entries(flashRates)) assert.equal(got[k], v, `${id}.${k}`);
  }
  // The preview SKU and isolated hy4-agent stay on their own 6/18/0.3 RMB list card.
  const hy4PreviewRates = { input: 0.833, output: 2.5, cache_read: 0.042, cache_write: 0.833 };
  for (const id of ["hy4-preview-agent", "hy4-preview", "hy4-agent"]) {
    const got = pricing.getModelPricing(id, { source: "workbuddy-cn" });
    for (const [k, v] of Object.entries(hy4PreviewRates)) assert.equal(got[k], v, `${id}.${k}`);
  }
  // Official Hy4 (not preview) runs at 50% of list through 2027-03-31 Beijing:
  // 3/9/0.15 RMB -> 0.4167/1.25/0.0208 USD on the 7.2 basis. hy4-agent is
  // isolated pending official id/alias evidence.
  const hy4DiscountedRates = { input: 0.4167, output: 1.25, cache_read: 0.0208, cache_write: 0.4167 };
  for (const id of ["hy4", "hy4-free"]) {
    const got = pricing.getModelPricing(id, { source: "workbuddy-cn" });
    for (const [k, v] of Object.entries(hy4DiscountedRates)) assert.equal(got[k], v, `${id}.${k}`);
  }
});

test("index: GPT-6.2 Astra/Sol, GPT-6 Cyber, GPT-6.1 Terra price at official rates", async (t) => {
  pricing.resetPricingForTests();
  const cachePath = tmpCachePath(t);
  await pricing.ensurePricingLoaded({
    cachePath,
    fetchImpl: makeFetchImpl(FIXTURE_LITELLM),
  });
  const cases = [
    ["gpt-6.2-astra", 8, 40, 0.4, 10],
    ["gpt-6.2-sol", 2, 10, 0.1, 2.5],
    ["gpt-6-cyber", 20, 100, 2, 25],
    ["gpt-6.1-terra", 1, 5, 0.05, 1.25],
  ];
  for (const [model, input, output, cacheRead, cacheWrite] of cases) {
    const got = pricing.getModelPricing(model, { source: "codex" });
    assert.equal(got.input, input, `${model} input`);
    assert.equal(got.output, output, `${model} output`);
    assert.equal(got.cache_read, cacheRead, `${model} cache_read`);
    assert.equal(got.cache_write, cacheWrite, `${model} cache_write`);
  }
});

test("index: getModelPricing resolves GLM-5.2 from CURATED for ZCode rows", async (t) => {
  pricing.resetPricingForTests();
  const cachePath = tmpCachePath(t);
  await pricing.ensurePricingLoaded({
    cachePath,
    fetchImpl: makeFetchImpl(FIXTURE_LITELLM),
  });
  // ZCode (Z.ai) reports its own GLM usage as model "GLM-5.2" (uppercase,
  // dotted). It's absent from LiteLLM, so the curated exact key must win or the
  // dashboard renders $0 cost. Z.ai list rates: $1.4 / $4.4 / $0.26 per 1M.
  const glm = pricing.getModelPricing("GLM-5.2", { source: "zcode" });
  assert.equal(glm.input, 1.4);
  assert.equal(glm.output, 4.4);
  assert.equal(glm.cache_read, 0.26);
  // End-to-end: a ZCode row must produce non-zero cost.
  const cost = pricing.computeRowCost({
    source: "zcode",
    model: "GLM-5.2",
    input_tokens: 1_000_000,
    output_tokens: 0,
    cached_input_tokens: 0,
    cache_creation_input_tokens: 0,
    reasoning_output_tokens: 0,
  });
  assert.equal(cost, 1.4);
});

test("index: iFlytek MaaS 使用附件中的完整来源级价格表", () => {
  pricing.resetPricingForTests();
  const iFlytekMaasPricing = curatedPricing.source_exact.acode;
  assert.equal(Object.keys(iFlytekMaasPricing).length, 64);
  assert.equal(curatedPricing.source_alias?.acode, undefined);
  for (const [model, value] of Object.entries(iFlytekMaasPricing)) {
    for (const field of ["input", "output", "cache_read", "cache_write"]) {
      assert.ok(Number.isFinite(value[field]) && value[field] >= 0, `${model}.${field} 价格无效`);
      assert.equal(value[field], Math.round(value[field] * 100) / 100, `${model}.${field} 超过两位小数`);
    }
  }

  const cases = [
    ["xopglm53", { input: 1.11, output: 3.89, cache_read: 0.28, cache_write: 1.11 }],
    ["xopglm52", { input: 1.11, output: 3.89, cache_read: 0.28, cache_write: 1.11 }],
    ["xminimaxm25", { input: 0.29, output: 1.17, cache_read: 0.29, cache_write: 0.29 }],
    ["xopkimik26", { input: 0.9, output: 3.75, cache_read: 0.18, cache_write: 0.9 }],
    ["xopdeepseekv4pro", { input: 1.67, output: 3.33, cache_read: 0.14, cache_write: 1.67 }],
    ["xopdeepseekv4flash0731", { input: 0.14, output: 0.28, cache_read: 0.03, cache_write: 0.14 }],
    ["xopqwen36v35b", { input: 0.15, output: 0.9, cache_read: 0.15, cache_write: 0.15 }],
    ["Spark Mini", { input: 0.28, output: 1.11, cache_read: 0.28, cache_write: 0.28 }],
    ["spark-x2.5", { input: 0.13, output: 0.5, cache_read: 0.02, cache_write: 0.13 }],
    ["Spark-X2.5", { input: 0.13, output: 0.5, cache_read: 0.02, cache_write: 0.13 }],
    ["spark-x2.5-4b", { input: 0, output: 0, cache_read: 0, cache_write: 0 }],
  ];
  for (const [model, expected] of cases) {
    assert.deepEqual(pricing.getModelPricing(model, { source: "acode" }), expected);
  }

  assert.deepEqual(pricing.getModelPricing("xsparkx2agent", { source: "acode" }), iFlytekMaasPricing.xsparkx2);
  assert.ok(!curatedPricing.source_exclusive?.includes("acode"));
  assert.deepEqual(
    pricing.getModelPricing("gpt-5.4", { source: "acode" }),
    pricing.getModelPricing("gpt-5.4"),
  );
  assert.deepEqual(
    pricing.getModelPricing("user-custom-model-never-listed", { source: "acode" }),
    pricing.ZERO_PRICING,
  );

  // AStudio source-specific prices must not override public prices for same-named
  // models from other sources.
  assert.deepEqual(pricing.getModelPricing("GLM-5.2"), { input: 1.4, output: 4.4, cache_read: 0.26 });
});

test("index: unresolved AStudio routers stay unpriced without affecting other sources", () => {
  pricing.resetPricingForTests();
  for (const model of [
    "auto", "something-auto", "astronclaw-auto", "future-auto",
    "glm-5.3-auto", " AUTO ", " Something-AUTO ",
  ]) {
    const row = {
      source: "acode",
      model,
      input_tokens: 1_000_000,
      output_tokens: 1_000_000,
      cached_input_tokens: 1_000_000,
      cache_creation_input_tokens: 1_000_000,
      reasoning_output_tokens: 1_000_000,
    };
    const lookup = matcher.lookupPricing(model, {
      source: "ACODE",
      curated: curatedPricing,
      litellm: { [model.trim()]: { input: 99, output: 99 } },
    });
    assert.equal(lookup.hit, false, model);
    assert.deepEqual(pricing.getModelPricing(model, { source: "acode" }), pricing.ZERO_PRICING, model);
    assert.equal(pricing.computeRowCost(row), 0, model);
    assert.equal(row.model, model);
  }
  assert.equal(pricing.getModelPricing("auto", { source: "cursor" }).input, 1.25);
  assert.deepEqual(
    pricing.getModelPricing("auto", { source: "workbuddy" }),
    pricing.getModelPricing("hy3-preview-agent"),
  );
});

test("index: iFlytek MaaS reasoning 已计入输出且不继承 DeepSeek 分时折扣", () => {
  pricing.resetPricingForTests();
  const base = {
    source: "acode",
    model: "xopglm52",
    input_tokens: 0,
    cached_input_tokens: 0,
    cache_creation_input_tokens: 0,
    output_tokens: 1_000_000,
    reasoning_output_tokens: 1_000_000,
  };
  assert.equal(pricing.computeRowCost(base), 3.89);

  const offPeak = pricing.getRowPricing({
    source: "acode",
    model: "xopdeepseekv4pro",
    hour_start: "2026-08-31T04:00:00.000Z",
  });
  assert.equal(offPeak.input, 1.67);
  assert.equal(offPeak.output, 3.33);
});

test("index: getModelPricing resolves glm-5.3-flash at the LiteLLM flash rate, not glm-5", async (t) => {
  pricing.resetPricingForTests();
  const cachePath = tmpCachePath(t);
  await pricing.ensurePricingLoaded({
    cachePath,
    fetchImpl: makeFetchImpl(FIXTURE_LITELLM),
  });
  // GLM-5.3-Flash reported by Claude Code-compatible GLM endpoints reaches
  // the queue as a bare model name. It previously resolved through the
  // "glm-5" fuzzy fallback ($1.0/$3.2 per MTok — 6.7x the real flash rate)
  // because LiteLLM only keys it under the provider prefix `zai/glm-5.3-flash`.
  const flash = pricing.getModelPricing("glm-5.3-flash", { source: "claude" });
  assert.equal(flash.input, 0.15);
  assert.equal(flash.output, 0.5);
  assert.equal(flash.cache_read, 0.03);
  // End-to-end: 1M input + 1M output must cost $0.65, not the $4.20 the
  // glm-5 fallback charged.
  const cost = pricing.computeRowCost({
    source: "claude",
    model: "glm-5.3-flash",
    input_tokens: 1_000_000,
    output_tokens: 1_000_000,
    cached_input_tokens: 0,
    cache_creation_input_tokens: 0,
    reasoning_output_tokens: 0,
  });
  assert.equal(cost, 0.65);
});

test("index: getModelPricing resolves Sakana Fugu Ultra from CURATED (issue #214)", async (t) => {
  pricing.resetPricingForTests();
  const cachePath = tmpCachePath(t);
  await pricing.ensurePricingLoaded({
    cachePath,
    fetchImpl: makeFetchImpl(FIXTURE_LITELLM),
  });
  // Fugu is an OpenAI-compatible API used through Codex/Cursor/Cline/ZCode etc.;
  // its model id reaches the queue in several shapes. All must resolve to the
  // curated $5/$30 rate or the dashboard renders $0 cost (it's absent from
  // LiteLLM). OpenRouter list rates: $5 / $30 / $0.5 per 1M in/out/cache_read.
  const exact = pricing.getModelPricing("sakana/fugu-ultra");
  assert.equal(exact.input, 5);
  assert.equal(exact.output, 30);
  assert.equal(exact.cache_read, 0.5);
  // Bare name, official dated id, and provider-prefixed form all hit the "fugu"
  // curated fuzzy match.
  for (const id of ["fugu-ultra", "fugu-ultra-20260615", "openrouter/sakana/fugu-ultra"]) {
    const p = pricing.getModelPricing(id);
    assert.equal(p.input, 5, `${id} input`);
    assert.equal(p.output, 30, `${id} output`);
  }
  // End-to-end: a Fugu row carried by ZCode (issue #216) bills non-zero.
  const cost = pricing.computeRowCost({
    source: "zcode",
    model: "fugu-ultra",
    input_tokens: 1_000_000,
    output_tokens: 1_000_000,
    cached_input_tokens: 0,
    cache_creation_input_tokens: 0,
    reasoning_output_tokens: 0,
  });
  assert.equal(cost, 35); // 5 (input) + 30 (output)
});

test("index: getModelPricing resolves Claude Opus 4.8 aliases from CURATED", async (t) => {
  pricing.resetPricingForTests();
  const cachePath = tmpCachePath(t);
  await pricing.ensurePricingLoaded({
    cachePath,
    fetchImpl: makeFetchImpl(FIXTURE_LITELLM),
  });

  const dotted = pricing.getModelPricing("claude-opus-4.8", { source: "claude" });
  assert.equal(dotted.input, 5);
  assert.equal(dotted.output, 25);
  assert.equal(dotted.cache_read, 0.5);
  assert.equal(dotted.cache_write, 6.25);

  const typo = pricing.getModelPricing("opus8[1m]", { source: "claude" });
  assert.equal(typo.input, 0);
  assert.equal(typo.output, 0);

  const dated = pricing.getModelPricing("claude-opus-4.8-20260601", { source: "claude" });
  assert.equal(dated.input, 5);
  assert.equal(dated.output, 25);

  const familyOnlyDash = pricing.getModelPricing("opus-4-6", { source: "claude" });
  assert.equal(familyOnlyDash.input, 5);
  assert.equal(familyOnlyDash.output, 25);

  const familyOnlyDot = pricing.getModelPricing("opus-4.6", { source: "claude" });
  assert.equal(familyOnlyDot.input, 5);
  assert.equal(familyOnlyDot.output, 25);

  const bareVersion = pricing.getModelPricing("4.6", { source: "claude" });
  assert.equal(bareVersion.input, 0);
  assert.equal(bareVersion.output, 0);

  // Regression for GitHub #178: the reporter's latest-version row previously
  // rendered zero because the model id used a dotted minor (`4.8`).
  const issueRowCost = pricing.computeRowCost({
    source: "claude",
    model: "claude-opus-4.8",
    hour_start: "2026-06-12T00:30:00.000Z",
    input_tokens: 846_877,
    cached_input_tokens: 2_750_316,
    cache_creation_input_tokens: 568_789,
    output_tokens: 13_169,
    reasoning_output_tokens: 0,
    total_tokens: 4_179_151,
    billable_total_tokens: 4_179_151,
    conversation_count: 2,
  });
  assert.equal(issueRowCost, 9.49369925);
});

test("index: getModelPricing resolves Cursor Grok and version-first Claude aliases (#358)", () => {
  const rates = (model) => {
    const { input, output, cache_read, cache_write } = model;
    return { input, output, cache_read, cache_write };
  };
  assert.deepEqual(
    rates(pricing.getModelPricing("cursor-grok-4.5-high-fast", { source: "cursor" })),
    { input: 4, output: 18, cache_read: 1, cache_write: 0 },
  );
  assert.deepEqual(
    rates(pricing.getModelPricing("cursor-grok-4.5-high", { source: "cursor" })),
    { input: 2, output: 6, cache_read: 0.5, cache_write: 0 },
  );
  assert.deepEqual(
    rates(pricing.getModelPricing("claude-4.6-opus-medium-thinking", { source: "cursor" })),
    { input: 5, output: 25, cache_read: 0.5, cache_write: 6.25 },
  );
  assert.deepEqual(
    rates(pricing.getModelPricing("claude-4.5-haiku-thinking", { source: "cursor" })),
    { input: 1, output: 5, cache_read: 0.1, cache_write: 1.25 },
  );
});

test("index: DeepSeek V4 pricing follows official UTC peak and off-peak windows (#491)", () => {
  pricing.resetPricingForTests();
  const row = (model, hour_start) => ({
    source: "dsh",
    model,
    hour_start,
    input_tokens: 1_000_000,
    cached_input_tokens: 1_000_000,
    cache_creation_input_tokens: 1_000_000,
    output_tokens: 1_000_000,
    reasoning_output_tokens: 0,
  });

  assert.deepEqual(
    pricing.getModelPricing("deepseek-v4-flash"),
    {
      input: 0.3,
      output: 1.2,
      cache_read: 0.006,
      cache_write: 0.3,
      note: "Legacy id retired by DeepSeek; requests are served by DeepSeek-V4.1-Flash and billed at the Flash price (peak $0.30/$1.20/$0.006 per MTok, halved off-peak). https://api-docs.deepseek.com/quick_start/pricing/",
    },
  );
  assert.deepEqual(
    pricing.getModelPricing("deepseek-v4-pro"),
    { input: 1.32, output: 3.96, cache_read: 0.044, cache_write: 1.32 },
  );
  assert.deepEqual(
    pricing.getModelPricing("deepseek-v4-flash-vision-exp"),
    {
      input: 0.3,
      output: 1.2,
      cache_read: 0.006,
      cache_write: 0.3,
      note: "Legacy experimental id; same retirement rule as deepseek-v4-flash, billed at the Flash price. https://api-docs.deepseek.com/quick_start/pricing/",
    },
  );

  assert.equal(pricing.computeRowCost(row("deepseek-v4-flash", "2026-08-21T01:00:00Z")), 1.806);
  assert.equal(pricing.computeRowCost(row("deepseek-v4-flash", "2026-08-21T03:30:00Z")), 1.806);
  assert.equal(pricing.computeRowCost(row("deepseek-v4-flash", "2026-08-21T04:00:00Z")), 0.903);
  assert.equal(pricing.computeRowCost(row("deepseek-v4-pro", "2026-08-21T06:00:00Z")), 6.644);
  assert.equal(pricing.computeRowCost(row("deepseek-v4-pro", "2026-08-21T10:00:00Z")), 3.322);

  assert.equal(
    pricing.computeRowCost({ ...row("deepseek-v4-pro", null), pricing_tier: "off_peak" }),
    3.322,
  );
  assert.equal(
    pricing.computeRowCost({ ...row("deepseek-v4-pro", "2026-08-21T12:00:00Z"), pricing_tier: "peak" }),
    6.644,
  );
  assert.equal(
    pricing.computeRowCost(row("deepseek-v4-pro", "invalid")),
    6.644,
    "missing/invalid timestamps fail closed to peak pricing",
  );

  // From 00:00 Beijing time on 2026-08-23 — 2026-08-22T16:00Z — whole Beijing
  // weekends bill off-peak, peak hours included.
  assert.equal(
    pricing.computeRowCost(row("deepseek-v4-pro", "2026-08-22T06:00:00Z")),
    6.644,
    "Beijing Saturday before the rule takes effect is still peak",
  );
  assert.equal(
    pricing.computeRowCost(row("deepseek-v4-pro", "2026-08-23T01:00:00Z")),
    3.322,
    "Beijing Sunday 09:00 is the first peak window the weekend rule flips",
  );
  assert.equal(
    pricing.computeRowCost(row("deepseek-v4-flash", "2026-08-23T09:59:00Z")),
    0.903,
    "Beijing Sunday 17:59 is still inside the weekend",
  );
  assert.equal(
    pricing.computeRowCost(row("deepseek-v4-pro", "2026-08-24T01:00:00Z")),
    6.644,
    "Beijing Monday 09:00 is a weekday again",
  );
  assert.equal(
    pricing.computeRowCost(row("deepseek-v4-pro", "2026-08-28T06:00:00Z")),
    6.644,
    "Beijing Friday 14:00 is a weekday",
  );
  assert.equal(
    pricing.computeRowCost(row("deepseek-v4-pro", "2026-08-29T06:00:00Z")),
    3.322,
    "Beijing Saturday 14:00 is off-peak",
  );
  assert.equal(
    pricing.computeRowCost({
      ...row("deepseek-v4-pro", "2026-08-23T01:00:00Z"),
      pricing_tier: "peak",
    }),
    6.644,
    "an explicit stored tier still wins over the derived weekend rule",
  );

  assert.deepEqual(
    pricing.getModelPricing("deepseek-chat"),
    { input: 0.14, output: 0.28, cache_read: 0.0028, cache_write: 0.14 },
    "legacy model ids keep their historical static rate",
  );
});

test("index: 旧 Provider 的展示型 DeepSeek 名称不触发分时折扣", () => {
  pricing.resetPricingForTests();
  const basePricing = {
    input: 1.32,
    output: 3.96,
    cache_read: 0.044,
    cache_write: 1.32,
  };
  const cases = [
    ["antigravity", "DeepSeek V4 Pro (Thinking)"],
    ["cursor", "DeepSeek V4 Pro (Thinking)"],
    ["zed", "DeepSeek V4 Pro (Preview)"],
  ];

  for (const [source, model] of cases) {
    assert.deepEqual(pricing.getModelPricing(model, { source }), basePricing);
    assert.deepEqual(
      pricing.getRowPricing({ source, model, pricing_tier: "off_peak" }),
      basePricing,
      `${source} 的展示型模型名不应继承 DeepSeek 分时折扣`,
    );
  }

  assert.deepEqual(
    pricing.getRowPricing({
      source: "dsh",
      model: "deepseek-v4-pro",
      pricing_tier: "off_peak",
    }),
    { input: 0.66, output: 1.98, cache_read: 0.022, cache_write: 0.66 },
  );
});

test("matcher: 2026-10 unpriced sweep — preview aliases and China vendors resolve", () => {
  const curated = require("../src/lib/pricing/curated-overrides.json");
  const litellm = {};
  const cases = [
    // Z.ai confirmed (2026-08-26) that its anonymous preview aliases —
    // x-preview-f-free, Ox Alpha — are all GLM-5.3-Flash behind the mask.
    ["x-preview-f-free", 0.15, 0.5, 0.03, "curated:alias"],
    ["stealth/x-preview-f-free", 0.15, 0.5, 0.03, "curated:fuzzy"],
    // Trae CN dash-spells the Qwen3.7 ids the curated file keys without it.
    ["qwen-3.7-plus", 0.3333, 1.3333, 0.0667, "curated:alias"],
    ["qwen3.7-max-preview", 2.5, 7.5, 0.5, "curated:alias"],
    ["qwen3.7-flash", 0.0333, 0.1333, 0.0067, "curated:exact"],
    ["doubao-seed-2.1-turbo", 0.4167, 2.0833, 0.0833, "curated:exact"],
    ["seed-2.1-turbo", 0.4167, 2.0833, 0.0833, "curated:alias"],
  ];
  for (const [model, input, output, cache_read, source] of cases) {
    const r = matcher.lookupPricing(model, { curated, litellm });
    assert.equal(r.hit, true, `${model} should resolve`);
    assert.equal(r.value.input, input, `${model} input`);
    assert.equal(r.value.output, output, `${model} output`);
    assert.equal(r.value.cache_read, cache_read, `${model} cache_read`);
    assert.equal(r.source, source, `${model} source`);
  }

  // Known zeros: free-by-design routes must show as free, not unpriced.
  for (const model of ["sensenova-6.8-flash-lite", "openrouter/free", "north-mini-code-free"]) {
    const r = matcher.lookupPricing(model, { curated, litellm });
    assert.equal(r.hit, true, `${model} should resolve`);
    assert.deepEqual(
      { ...r.value, note: undefined },
      { input: 0, output: 0, cache_read: 0, cache_write: 0, note: undefined },
      `${model} is a known zero`,
    );
  }
});

test("matcher: trae-cn underscore ids normalize for lookup and DeepSeek weekend tiers", () => {
  pricing.resetPricingForTests();
  assert.deepEqual(
    pricing.getModelPricing("deepseek_v4_pro", { source: "trae-cn" }),
    { input: 1.32, output: 3.96, cache_read: 0.044, cache_write: 1.32 },
    "underscore spelling must reach the dash-keyed curated entry",
  );
  assert.deepEqual(
    pricing.getRowPricing({ source: "trae-cn", model: "deepseek_v4_pro", pricing_tier: "off_peak" }),
    { input: 0.66, output: 1.98, cache_read: 0.022, cache_write: 0.66 },
    "underscore spelling must reach the DeepSeek time-of-use discount",
  );
  assert.equal(
    matcher.normalizeTraeCnModel("search_agent_model"),
    "search-agent-model",
    "separator normalization is uniform, not deepseek-specific",
  );
});

test("index: Cursor Fast SKUs keep their distinct curated pricing (#446)", () => {
  const rates = (model) => {
    const { input, output, cache_read, cache_write } = model;
    return { input, output, cache_read, cache_write };
  };
  assert.deepEqual(
    rates(pricing.getModelPricing("composer-2-fast", { source: "cursor" })),
    { input: 1.5, output: 7.5, cache_read: 0.15, cache_write: undefined },
  );
  assert.deepEqual(
    rates(pricing.getModelPricing("claude-opus-5-fast", { source: "cursor" })),
    { input: 10, output: 50, cache_read: 1, cache_write: 12.5 },
  );

  assert.equal(pricing.computeRowCost({
    source: "cursor",
    model: "composer-2-fast",
    input_tokens: 1_000_000,
    output_tokens: 1_000_000,
  }), 9);
  assert.equal(pricing.computeRowCost({
    source: "cursor",
    model: "claude-opus-5-fast",
    input_tokens: 1_000_000,
    output_tokens: 1_000_000,
  }), 60);
});

test("index: getModelPricing finds LiteLLM mainstream models with correct unit conversion", async (t) => {
  pricing.resetPricingForTests();
  const cachePath = tmpCachePath(t);
  await pricing.ensurePricingLoaded({
    cachePath,
    fetchImpl: makeFetchImpl(FIXTURE_LITELLM),
  });
  const sonnet = pricing.getModelPricing("claude-sonnet-4-6");
  assert.equal(sonnet.input, 3);
  assert.equal(sonnet.output, 15);
  assert.equal(sonnet.cache_read, 0.3);
  assert.equal(sonnet.cache_write, 3.75);
});

test("index: computeRowCost scopes Antigravity-only model aliases by source", async (t) => {
  pricing.resetPricingForTests();
  const cachePath = tmpCachePath(t);
  await pricing.ensurePricingLoaded({
    cachePath,
    fetchImpl: makeFetchImpl(FIXTURE_LITELLM),
  });
  const row = {
    model: "gpt-oss-120b",
    input_tokens: 1_000,
    cached_input_tokens: 0,
    cache_creation_input_tokens: 0,
    output_tokens: 1_000,
    reasoning_output_tokens: 0,
  };
  assert.equal(pricing.computeRowCost({ ...row, source: "openrouter" }), 0);
  assert.equal(pricing.computeRowCost({ ...row, source: "antigravity" }), 0.0125);
  assert.equal(pricing.computeRowCost({ ...row, model: "gpt-oss-20b", source: "antigravity" }), 0);
});

test("index: negative cache is scoped by source for Antigravity aliases", async (t) => {
  pricing.resetPricingForTests();
  const cachePath = tmpCachePath(t);
  await pricing.ensurePricingLoaded({
    cachePath,
    fetchImpl: makeFetchImpl(FIXTURE_LITELLM),
  });
  assert.equal(pricing.getModelPricing("gpt-oss-120b", { source: "openrouter" }).input, 0);
  assert.equal(
    pricing.getModelPricing("gpt-oss-120b", { source: "antigravity" }).input,
    2.5,
  );
});

test("index: getModelPricing populates negativeCache and short-circuits second call", async (t) => {
  pricing.resetPricingForTests();
  const cachePath = tmpCachePath(t);
  await pricing.ensurePricingLoaded({
    cachePath,
    fetchImpl: makeFetchImpl(FIXTURE_LITELLM),
  });
  const state = pricing.__getStateForTests();
  pricing.getModelPricing("nonexistent-model-xyz");
  assert.ok(state.negativeCache.has("nonexistent-model-xyz"));
  // Mutate map to ensure the second call uses the negative cache, not the
  // map.
  state.litellmPerMillionMap["nonexistent-model-xyz"] = { input: 999 };
  const second = pricing.getModelPricing("nonexistent-model-xyz");
  assert.equal(second.input, 0, "negative cache must short-circuit");
});

test("index: computeRowCost on Codex row does NOT double-count reasoning", async (t) => {
  pricing.resetPricingForTests();
  const cachePath = tmpCachePath(t);
  await pricing.ensurePricingLoaded({
    cachePath,
    fetchImpl: makeFetchImpl(FIXTURE_LITELLM),
  });
  // Mirrors the contract assertion in test/model-breakdown.test.js:179.
  const row = {
    source: "codex",
    model: "gpt-5.4",
    input_tokens: 50_000,
    cached_input_tokens: 950_000,
    cache_creation_input_tokens: 0,
    output_tokens: 10_000,
    reasoning_output_tokens: 4_000,
  };
  const cost = pricing.computeRowCost(row);
  const expected = 0.125 + 0.2375 + 0.15;
  assert.ok(
    Math.abs(cost - expected) < 1e-9,
    `expected ${expected}, got ${cost}`,
  );
});

test("index: computeRowCost applies GPT-5.6 Sol long-context pricing to only the observed request subset", () => {
  const row = {
    source: "codex",
    model: "gpt-5.6-sol-high",
    input_tokens: 100_000,
    cached_input_tokens: 200_000,
    cache_creation_input_tokens: 10_000,
    output_tokens: 20_000,
    reasoning_output_tokens: 5_000,
    long_context_input_tokens: 100_000,
    long_context_cached_input_tokens: 200_000,
    long_context_cache_creation_input_tokens: 10_000,
    long_context_output_tokens: 20_000,
    long_context_reasoning_output_tokens: 5_000,
  };
  // gpt-5.6-sol card is now 5 / 30 / 0.5 / 6.25 (official list, 2026-12-30).
  // Standard: .5 + .1 + .0625 + .6 = 1.2625. Long-context premium:
  // .5 + .1 + .0625 + .3 = .9625. Reasoning is already inside Codex output.
  assert.ok(Math.abs(pricing.computeRowCost(row) - 2.225) < 1e-12);
  assert.ok(Math.abs(pricing.computeRowCost({
    ...row,
    long_context_input_tokens: 0,
    long_context_cached_input_tokens: 0,
    long_context_cache_creation_input_tokens: 0,
    long_context_output_tokens: 0,
    long_context_reasoning_output_tokens: 0,
  }) - 1.2625) < 1e-12);
});

test("index: computeRowCost on non-Codex source DOES bill reasoning tokens", async (t) => {
  pricing.resetPricingForTests();
  const cachePath = tmpCachePath(t);
  await pricing.ensurePricingLoaded({
    cachePath,
    fetchImpl: makeFetchImpl(FIXTURE_LITELLM),
  });
  const base = {
    source: "gemini",
    model: "gemini-2.5-pro",
    input_tokens: 1_000,
    cached_input_tokens: 0,
    cache_creation_input_tokens: 0,
    output_tokens: 1_000,
    reasoning_output_tokens: 0,
  };
  const w = pricing.computeRowCost({ ...base, reasoning_output_tokens: 5_000 });
  const wo = pricing.computeRowCost(base);
  assert.ok(w > wo, "reasoning must be billed for non-Codex sources");
});

test("index: computeRowCost prefers a provider-reported Grok cost", () => {
  const cost = pricing.computeRowCost({
    source: "grok",
    model: "grok-4.6",
    input_tokens: 8_586,
    cached_input_tokens: 192_896,
    cache_creation_input_tokens: 0,
    output_tokens: 1_391,
    reasoning_output_tokens: 1_420,
    total_cost_usd: 0.130486,
  });
  assert.equal(cost, 0.130486);
});

test("index: Cline reported cost is authoritative and reasoning is a subset", () => {
  const row = {
    source: "cline",
    model: "claude-sonnet-4-6",
    input_tokens: 8_000,
    cached_input_tokens: 2_000,
    cache_creation_input_tokens: 0,
    output_tokens: 1_000,
    reasoning_output_tokens: 400,
    total_cost_usd: 0.25,
  };
  assert.equal(pricing.computeRowCost(row), 0.25);
  const estimated = pricing.computeRowCost({ ...row, total_cost_usd: 0 });
  assert.equal(
    estimated,
    pricing.computeRowCost({ ...row, total_cost_usd: 0, reasoning_output_tokens: 0 }),
  );
});

test("index: Cline free-suffixed models remain zero-cost", () => {
  assert.equal(pricing.computeRowCost({
    source: "cline",
    model: "deepseek/deepseek-r1:free",
    input_tokens: 1_000_000,
    output_tokens: 1_000_000,
    cached_input_tokens: 0,
    cache_creation_input_tokens: 0,
    reasoning_output_tokens: 0,
  }), 0);
});


test("index: computeRowCost ignores reported costs from non-authoritative sources", () => {
  const row = {
    source: "claude",
    model: "claude-sonnet-4-6",
    input_tokens: 1_000_000,
    cached_input_tokens: 0,
    cache_creation_input_tokens: 0,
    output_tokens: 1_000_000,
    reasoning_output_tokens: 0,
  };
  const estimatedCost = pricing.computeRowCost(row);
  assert.ok(estimatedCost > 0);
  assert.equal(
    pricing.computeRowCost({ ...row, total_cost_usd: 999 }),
    estimatedCost,
  );
});

for (const [model, expected] of [
  ["claude-sonnet-4-6", 0.0009675],
  ["glm-4.7-flash", 0],
  ["zzzz-fixture-unknown-123xyz", 0],
]) {
  test(`index: Command Code uses model-table pricing for ${model}, not its display estimate`, () => {
    const row = {
      source: "command-code", model, input_tokens: 100, output_tokens: 20,
      cached_input_tokens: 600, cache_creation_input_tokens: 50, reasoning_output_tokens: 0,
    };
    for (const total_cost_usd of [999, 0, undefined]) {
      assert.equal(pricing.computeRowCost({ ...row, total_cost_usd }), expected);
    }
  });
}

test("index: Pi GitHub Copilot rows keep token usage but have zero estimated API cost", () => {
  pricing.resetPricingForTests();
  const row = {
    source: "pi-github-copilot",
    model: "claude-sonnet-4-6",
    input_tokens: 100_000,
    output_tokens: 20_000,
    cached_input_tokens: 10_000,
    cache_creation_input_tokens: 5_000,
    reasoning_output_tokens: 0,
  };
  assert.equal(pricing.computeRowCost(row), 0);
  assert.ok(pricing.computeRowCost({ ...row, source: "pi-anthropic" }) > 0);
  assert.ok(pricing.getModelPricing("Claude Opus 4.8", { source: "pi-anthropic" }).output > 0);
});

test("index: getModelPricing returns ZERO for empty/null model", () => {
  pricing.resetPricingForTests();
  assert.equal(pricing.getModelPricing("").input, 0);
  assert.equal(pricing.getModelPricing(null).input, 0);
  assert.equal(pricing.getModelPricing(undefined).input, 0);
});

test("index: ensurePricingLoaded is idempotent (concurrent callers share one fetch)", async (t) => {
  pricing.resetPricingForTests();
  const revisionBeforeLoad = pricing.getPricingRevision();
  const cachePath = tmpCachePath(t);
  let fetchCalls = 0;
  const fetchImpl = async () => {
    fetchCalls++;
    return FIXTURE_LITELLM;
  };
  const [a, b, c] = await Promise.all([
    pricing.ensurePricingLoaded({ cachePath, fetchImpl }),
    pricing.ensurePricingLoaded({ cachePath, fetchImpl }),
    pricing.ensurePricingLoaded({ cachePath, fetchImpl }),
  ]);
  assert.equal(fetchCalls, 1, "concurrent callers must share one fetch");
  assert.equal(a.loaded, true);
  assert.equal(b.loaded, true);
  assert.equal(c.loaded, true);
  assert.equal(pricing.getPricingRevision(), revisionBeforeLoad + 1);
  await pricing.ensurePricingLoaded({ cachePath, fetchImpl });
  assert.equal(pricing.getPricingRevision(), revisionBeforeLoad + 1);
});

test("WorkBuddy: hy3-preview-agent has real Hunyuan token pricing (not $0)", () => {
  pricing.resetPricingForTests();
  const hy3 = pricing.getModelPricing("hy3-preview-agent", { source: "workbuddy" });
  // Tencent TokenHub: 1.2 / 0.4 / 4.0 RMB per MTok in/read/out at ~7.2 RMB/USD.
  assert.equal(hy3.input, 0.167);
  assert.equal(hy3.cache_read, 0.056);
  assert.equal(hy3.output, 0.556);
  assert.equal(hy3.cache_write, 0.167, "DeepSeek-style cache: write billed at input rate");
});

test("WorkBuddy: 'auto' router prices as hy3, NOT Cursor's composer-1 (Plan A)", () => {
  pricing.resetPricingForTests();
  const wbAuto = pricing.getModelPricing("auto", { source: "workbuddy" });
  const hy3 = pricing.getModelPricing("hy3-preview-agent", { source: "workbuddy" });
  assert.deepEqual(
    { i: wbAuto.input, o: wbAuto.output, r: wbAuto.cache_read },
    { i: hy3.input, o: hy3.output, r: hy3.cache_read },
    "WorkBuddy auto must inherit hy3 pricing",
  );
  // Cursor's "auto" must remain composer-1 — the remap is source-scoped.
  const cursorAuto = pricing.getModelPricing("auto", { source: "cursor" });
  assert.equal(cursorAuto.input, 1.25, "Cursor auto still resolves to composer-1");
});

test("WorkBuddy: computeRowCost bills auto + hy3 rows at the hy3 rate", () => {
  pricing.resetPricingForTests();
  const row = (model) => ({
    source: "workbuddy",
    model,
    input_tokens: 1_000_000,
    cached_input_tokens: 0,
    cache_creation_input_tokens: 0,
    output_tokens: 0,
    reasoning_output_tokens: 0,
  });
  assert.equal(pricing.computeRowCost(row("auto")), 0.167);
  assert.equal(pricing.computeRowCost(row("hy3-preview-agent")), 0.167);
});

test("index: DeepSeek V4.1 Flash (deepseek-v4.1-flash / deepseek-flash) prices at the official rates with peak/off-peak tiers", () => {
  pricing.resetPricingForTests();
  const curated = require("../src/lib/pricing/curated-overrides.json");
  const litellm = {};
  // The official API id is deepseek-flash; OpenRouter, Command Code and
  // WorkBuddy report deepseek-v4.1-flash, usually with a provider prefix.
  // Before these entries existed every form fell through to zero: the
  // v4-flash fuzzy needle does not match the ".1" string, and LiteLLM only
  // keys the model under openrouter/ and together_ai/ prefixes.
  const cases = [
    ["deepseek-v4.1-flash", "curated:exact"],
    ["deepseek-flash", "curated:exact"],
    ["deepseek/deepseek-v4.1-flash", "curated:fuzzy"],
    ["deepseek/deepseek-flash", "curated:fuzzy"],
    ["deepseek-v4-1-flash", "curated:exact-dot"],
  ];
  for (const [model, source] of cases) {
    const r = matcher.lookupPricing(model, { curated, litellm });
    assert.equal(r.hit, true, `${model} should resolve`);
    assert.equal(r.source, source, `${model} source`);
    assert.deepEqual(
      { input: r.value.input, output: r.value.output, cache_read: r.value.cache_read, cache_write: r.value.cache_write },
      { input: 0.3, output: 1.2, cache_read: 0.006, cache_write: 0.3 },
      `${model} rates`,
    );
  }
  // V4 Flash must not be captured by the new needles (no substring relation).
  // It now shares the Flash rates with v4.1, so the retirement note — not the
  // price — proves it resolved to its own entry.
  assert.match(matcher.lookupPricing("deepseek-v4-flash", { curated, litellm }).value.note || "", /Legacy id retired/u);

  const row = (model, hour_start) => ({
    source: "command-code",
    model,
    hour_start,
    input_tokens: 1_000_000,
    cached_input_tokens: 1_000_000,
    cache_creation_input_tokens: 1_000_000,
    output_tokens: 1_000_000,
    reasoning_output_tokens: 0,
  });
  // 01:00Z is inside the 01-04 UTC peak window; 04:00Z is off-peak (half price).
  assert.equal(pricing.computeRowCost(row("deepseek/deepseek-v4.1-flash", "2026-08-21T01:00:00Z")), 1.806);
  assert.equal(pricing.computeRowCost(row("deepseek/deepseek-v4.1-flash", "2026-08-21T04:00:00Z")), 0.903);
  assert.equal(pricing.computeRowCost(row("deepseek-flash", "2026-08-21T04:00:00Z")), 0.903);
});

test("Qoder credits rows are priced at the rate their tokens were derived from", () => {
  // A credits-derived row's token counts are money divided by the reference
  // model's blended rate, so pricing it at any other model's rates makes the
  // card's parts stop adding up to the credits the plan charged. A label that
  // no price table knows (Qwen3.8-Flash（积分）) used to show no cost at all,
  // while its DeepSeek sibling priced only because it accidentally fuzzy-
  // matched a real model id.
  pricing.resetPricingForTests();
  const reference = pricing.getModelPricing(pricing.QODER_INTL_CREDIT_REFERENCE_MODEL);
  assert.equal(pricing.QODER_INTL_CREDIT_REFERENCE_MODEL, "qwen3.8-flash");
  for (const model of ["Qwen3.8-Flash（积分）", "DeepSeek-Flash（积分）", "GLM-5.3-Flash（积分）", "官方云端（积分）"]) {
    const priced = pricing.getRowPricing({ source: "qoder", model });
    assert.equal(priced.input, reference.input, `${model} input rate`);
    assert.equal(priced.output, reference.output, `${model} output rate`);
    assert.equal(priced.cache_read, reference.cache_read, `${model} cache read rate`);
  }
  // Another source keeps its own prices: the marker is qoder-intl specific.
  const cn = pricing.getRowPricing({ source: "qoder-cn", model: "DeepSeek-Flash（积分）" });
  assert.notEqual(cn.input, reference.input, "qoder-cn keeps its own model prices");
  // A row that carries its own reported cost is still priced by that cost.
  const row = { source: "qoder", model: "Qwen3.8-Flash（积分）", input_tokens: 1e6, output_tokens: 0, total_cost_usd: 0.25 };
  assert.equal(pricing.computeRowCost(row), 0.25, "the credits money still wins when the row carries it");
});
test("index: Antigravity -free variants keep the list-price card (fork rule)", async (t) => {
  pricing.resetPricingForTests();
  const cachePath = tmpCachePath(t);
  await pricing.ensurePricingLoaded({
    cachePath,
    fetchImpl: makeFetchImpl(FIXTURE_LITELLM),
  });
  const paid = pricing.getModelPricingInfo("gpt-oss-120b", { source: "antigravity" });
  const free = pricing.getModelPricingInfo("gpt-oss-120b-free", { source: "antigravity" });
  assert.equal(free.status, "priced", "a free route must not become unpriced ($0)");
  assert.equal(free.input, paid.input);
  assert.equal(free.output, paid.output);
  const row = {
    input_tokens: 1000,
    cached_input_tokens: 0,
    cache_creation_input_tokens: 0,
    output_tokens: 1000,
    reasoning_output_tokens: 0,
  };
  const cost = pricing.computeRowCost({ ...row, model: "gpt-oss-120b-free", source: "antigravity" });
  assert.equal(cost, pricing.computeRowCost({ ...row, model: "gpt-oss-120b", source: "antigravity" }));
  assert.ok(cost > 0);
});

test("GPT-6.3 rejected raw variants cannot be reopened by source-specific normalization", () => {
  const model = "gpt-6.3-astra";
  const sources = ["codex", "cursor", "antigravity"];
  const accepted = [
    model,
    `${model}-low`,
    `${model}-medium`,
    `${model}-high`,
    `${model}-xhigh`,
    `${model}-max`,
    `${model}-low-fast`,
    `${model}-high-fast`,
    `${model}-xhigh-fast`,
    `${model}-max-fast`,
    `${model}-fast`,
    `${model}-priority`,
    `${model}-priority-fast`,
    `openai/${model}`,
    `openai/${model}-high`,
    `openai/gpt-6-3-astra`,
    "gpt-6-3-astra",
  ];
  const rejected = [
    `${model}-minimal`,
    `${model}-thinking`,
    `${model}-fast-high`,
    `${model}-fast-low`,
    `${model}-fast-medium`,
    `${model}-fast-xhigh`,
    `${model}-fast-max`,
    `${model}-fast-priority`,
    `${model}-high-priority`,
    `${model}-priority-high`,
    `${model}-high-unknown`,
    `${model}-unknown-fast`,
    `${model}-law`,
    `${model}-healthcare`,
    `${model}-sol`,
    `${model}-ultrafast`,
    `${model}-batch`,
    `${model}-flex`,
    `${model}-20261212`,
  ];

  for (const source of sources) {
    for (const id of accepted) {
      const result = matcher.lookupPricing(id, { curated: curatedPricing, litellm: {}, source });
      assert.equal(result.hit, true, `${source}: ${id}`);
    }
    for (const id of rejected) {
      const result = matcher.lookupPricing(id, { curated: curatedPricing, litellm: {}, source });
      assert.equal(result.hit, false, `${source}: ${id}`);
      assert.equal(result.value, null, `${source}: ${id}`);
    }
  }
});

test("GPT-6.3 provider-prefixed raw variants cannot evade source-specific normalization", async (t) => {
  pricing.resetPricingForTests();
  await pricing.ensurePricingLoaded({
    cachePath: tmpCachePath(t),
    fetchImpl: makeFetchImpl(FIXTURE_LITELLM),
  });

  const sources = ["codex", "cursor", "antigravity"];
  const accepted = [
    "gpt-6.3-astra-high-fast",
    "gpt-6.3-astra-priority-fast",
    "openai/gpt-6.3-astra",
    "openai-gpt-6.3-astra",
    "openai/gpt-6.3-astra-high",
    "openai-gpt-6.3-astra-high",
    "openai/gpt-6.3-astra-high-fast",
    "openai-gpt-6.3-astra-high-fast",
    "openai/gpt-6.3-astra-priority-fast",
    "openai-gpt-6.3-astra-priority-fast",
    "openai/gpt-6-3-astra",
    "openai-gpt-6-3-astra",
    "openai/gpt-6.3-astra",
    "openai/gpt-6-3-astra-high",
    "openai-gpt-6.3-astra-priority-fast",
    "openai-gpt-6-3-astra-priority-fast",
  ];
  const rejected = [
    "openai-gpt-6.3-astra-minimal",
    "openai-gpt-6.3-astra-thinking",
    "openai-gpt-6.3-astra-fast-high",
    "openai-gpt-6.3-astra-high-priority",
    "openai-gpt-6.3-astra-fast-priority",
    "openai-gpt-6.3-astra-high-unknown",
    "openai-gpt-6.3-astra-unknown-fast",
    "openai-gpt-6.3-astra-fast-low",
    "openai-gpt-6.3-astra-fast-medium",
    "openai-gpt-6.3-astra-fast-xhigh",
    "openai-gpt-6.3-astra-fast-max",
    "openai-gpt-6.3-astra-law",
    "openai-gpt-6.3-astra-healthcare",
    "openai-gpt-6.3-astra-sol",
    "openai-gpt-6.3-astra-ultrafast",
    "openai-gpt-6.3-astra-batch",
    "openai-gpt-6.3-astra-flex",
    "openai-gpt-6.3-astra-20261212",
    "openai-gpt-6.3-astra-unknown",
    "openai/gpt-6.3-astra-minimal",
    "openai/gpt-6.3-astra-fast-high",
    "openai/gpt-6.3-astra-high-priority",
    "openai/gpt-6.3-astra-fast-priority",
    "openai/gpt-6.3-astra-law",
    "openai-gpt-6-3-astra-minimal",
    "openai-gpt-6-3-astra-fast-high",
    "openai-gpt-6-3-astra-high-priority",
    "openai-gpt-6-3-astra-fast-priority",
    "openai/gpt-6-3-astra-minimal",
    "openai-law",
    "openai-gpt-law",
    "openai-law-fast",
    "openai-gpt-law-fast",
    "openai-gpt-6.3-astra-law-fast",
    "openai/gpt-6.3-astra-law-fast",
  ];
  const million = 1_000_000;
  const base = {
    input_tokens: million,
    output_tokens: million,
    cached_input_tokens: million,
    cache_creation_input_tokens: million,
    reasoning_output_tokens: 0,
  };

  for (const source of sources) {
    for (const id of accepted) {
      const actual = pricing.computeRowCost({ ...base, source, model: id });
      assert.ok(Math.abs(actual - 58.4) < 1e-9, `${source}: ${id}: accepted got ${actual}`);
    }
    for (const id of rejected) {
      const actual = pricing.computeRowCost({ ...base, source, model: id });
      assert.equal(actual, 0, `${source}: ${id}: rejected got ${actual}`);
    }
  }
});

test("GPT-6.3 separator variants cannot evade rejected raw matching", async (t) => {
  pricing.resetPricingForTests();
  await pricing.ensurePricingLoaded({
    cachePath: tmpCachePath(t),
    fetchImpl: makeFetchImpl(FIXTURE_LITELLM),
  });

  const accepted = [
    "gpt-6.3 astra",
    "gpt-6.3 - astra",
    "gpt-6.3 astra high",
    "gpt-6.3 astra high fast",
    "gpt-6.3 astra high-fast",
    "gpt-6.3 astra high - fast",
    "gpt-6.3 astra priority fast",
    "gpt-6.3 astra priority-fast",
    "gpt-6.3 astra max fast",
    "gpt-6-3 astra",
    "gpt-6-3 astra high fast",
    "openai/gpt-6.3 astra",
    "openai/gpt-6.3 astra high fast",
    "openai-gpt-6.3 astra",
    "openai-gpt-6.3 astra high fast",
    "openai/gpt-6-3 astra",
    "openai-gpt-6-3 astra",
  ];
  const rejected = [
    "gpt-6.3 astra minimal",
    "gpt-6.3 astra thinking",
    "gpt-6.3 astra fast high",
    "gpt-6.3 astra fast-high",
    "gpt-6.3 astra high priority",
    "gpt-6.3 astra high-priority",
    "gpt-6.3 astra fast priority",
    "gpt-6.3 astra fast-priority",
    "gpt-6.3 astra high unknown",
    "gpt-6.3 astra high-unknown",
    "gpt-6.3 astra unknown fast",
    "gpt-6.3 astra unknown-fast",
    "gpt-6.3 astra law",
    "gpt-6.3 astra healthcare",
    "gpt-6.3 astra sol",
    "gpt-6.3 astra ultrafast",
    "gpt-6.3 astra batch",
    "gpt-6.3 astra flex",
    "gpt-6.3 astra mythos",
    "gpt-6.3 astra sonnet",
    "gpt-6.3 astra opus",
    "gpt-6.3 astra fable",
    "gpt-6.3 astra haiku",
    "openai-gpt-6.3 astra minimal",
    "openai/gpt-6.3 astra fast-high",
    "openai-gpt-6-3 astra high-priority",
  ];
  const million = 1_000_000;
  const base = {
    input_tokens: million,
    output_tokens: million,
    cached_input_tokens: million,
    cache_creation_input_tokens: million,
    reasoning_output_tokens: 0,
  };

  for (const source of ["cursor", "antigravity"]) {
    for (const id of accepted) {
      const actual = pricing.computeRowCost({ ...base, source, model: id });
      assert.ok(Math.abs(actual - 58.4) < 1e-9, `${source}: ${id}: accepted got ${actual}`);
    }
    for (const id of rejected) {
      const actual = pricing.computeRowCost({ ...base, source, model: id });
      assert.equal(actual, 0, `${source}: ${id}: rejected got ${actual}`);
    }
  }
});

test("GPT-6.3 Astra official Standard, cache, long-context, Fast, and strict matching", async (t) => {
  pricing.resetPricingForTests();
  const cachePath = tmpCachePath(t);
  await pricing.ensurePricingLoaded({
    cachePath,
    fetchImpl: makeFetchImpl(FIXTURE_LITELLM),
  });

  const closeTo = (actual, expected, message) => {
    assert.ok(Math.abs(actual - expected) < 1e-9, `${message}: got ${actual}, expected ${expected}`);
  };
  const model = "gpt-6.3-astra";
  const info = pricing.getModelPricingInfo(model, { source: "codex" });
  assert.equal(info.status, "priced");
  assert.equal(info.input, 8);
  assert.equal(info.output, 40);
  assert.equal(info.cache_read, 0.4);
  assert.equal(info.cache_write, 10);
  assert.equal(info.priority_multiplier, 2);
  assert.equal(info.ultrafast_multiplier, undefined);

  const million = 1_000_000;
  const short = {
    source: "codex",
    model,
    input_tokens: million,
    output_tokens: million,
    cached_input_tokens: million,
    cache_creation_input_tokens: million,
    reasoning_output_tokens: 0,
  };
  const shortCost = 8 + 40 + 0.4 + 10;
  closeTo(pricing.computeRowCost(short), shortCost, "official short-context input/output/cache rates");

  const fast = {
    ...short,
    priority_input_tokens: million,
    priority_cached_input_tokens: million,
    priority_cache_creation_input_tokens: million,
    priority_output_tokens: million,
  };
  closeTo(pricing.computeRowCost(fast), shortCost * 2, "Fast mode is 2x Standard short context");

  const ultrafast = {
    ...short,
    ultrafast_input_tokens: million,
    ultrafast_cached_input_tokens: million,
    ultrafast_cache_creation_input_tokens: million,
    ultrafast_output_tokens: million,
  };
  closeTo(pricing.computeRowCost(ultrafast), shortCost, "no Ultrafast multiplier is invented");

  const longShort = {
    source: "codex",
    model,
    input_tokens: 400_000,
    output_tokens: 1_000,
    cached_input_tokens: 0,
    cache_creation_input_tokens: 0,
    reasoning_output_tokens: 0,
  };
  const long = {
    ...longShort,
    long_context_input_tokens: 400_000,
    long_context_output_tokens: 1_000,
  };
  closeTo(
    pricing.computeRowCost(long) - pricing.computeRowCost(longShort),
    3.22,
    "requests above 272K input reprice whole request at long-context rates",
  );

  const empty = {
    source: "codex",
    model,
    input_tokens: 0,
    output_tokens: 0,
    cached_input_tokens: 0,
    cache_creation_input_tokens: 0,
    reasoning_output_tokens: 0,
  };
  const cacheReadShort = { ...empty, cached_input_tokens: million };
  const cacheReadLong = { ...cacheReadShort, long_context_cached_input_tokens: million };
  closeTo(pricing.computeRowCost(cacheReadLong) - pricing.computeRowCost(cacheReadShort), 0.4, "long cache read is 2x");

  const cacheWriteShort = { ...empty, cache_creation_input_tokens: million };
  const cacheWriteLong = { ...cacheWriteShort, long_context_cache_creation_input_tokens: million };
  closeTo(pricing.computeRowCost(cacheWriteLong) - pricing.computeRowCost(cacheWriteShort), 10, "30-minute long cache write is 2x");

  for (const id of [
    model,
    `${model}-high`,
    `${model}-xhigh`,
    `${model}-max`,
    `${model}-low-fast`,
    `${model}-high-fast`,
    `${model}-xhigh-fast`,
    `${model}-max-fast`,
    `${model}-fast`,
    `${model}-priority`,
    `${model}-priority-fast`,
    `openai/${model}`,
    `openai/${model}-high`,
    "gpt-6-3-astra",
    "GPT-6.3-Astra",
  ]) {
    assert.equal(pricing.getModelPricingInfo(id, { source: "codex" }).status, "priced", id);
  }

  for (const id of [
    `${model}-law`,
    `${model}-healthcare`,
    `${model}-sol`,
    `${model}-ultrafast`,
    `${model}-batch`,
    `${model}-flex`,
    `${model}-20261212`,
    `${model}-high-unknown`,
    `${model}-max-unknown`,
    `${model}-law-fast`,
    `${model}-healthcare-fast`,
    `${model}-fast-high`,
    `${model}-high-priority`,
    `${model}-minimal`,
    `${model}-thinking`,
    "gpt-6.3-astra-law",
    "gpt-6.3-sol",
    "gpt-6.4-astra",
  ]) {
    assert.equal(pricing.getModelPricingInfo(id, { source: "codex" }).status, "unpriced", id);
  }
});
