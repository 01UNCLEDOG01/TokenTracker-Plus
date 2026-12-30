"use strict";

// The cloud edge functions each embed a hand-maintained copy of the model
// pricing table (MODEL_PRICING + getModelPricing fuzzy chain). These copies
// MUST be byte-identical across all five files — drift silently prices the
// same row differently per endpoint (real incident: leaderboard-profile
// missed kimi-k2.6 + the mimo-v2.5 family until 2026-06, so the profile
// modal showed $0 / -60% cost for those models while the leaderboard list
// priced them correctly). This test fails loudly on any divergence.
//
// To change pricing: edit tokentracker-leaderboard-refresh.ts (canonical),
// then copy the identical block into the other five files.

const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { transformSync } = require("esbuild");
const { test } = require("node:test");
const assert = require("node:assert");
const curatedPricing = require("../src/lib/pricing/curated-overrides.json");

const ROOT = path.join(__dirname, "..");
const EDGE_DIR = "dashboard/edge-patches";

const CANONICAL = "tokentracker-leaderboard-refresh.ts";
const MIRRORS = [
  "tokentracker-account-daily.ts",
  "tokentracker-account-summary.ts",
  "tokentracker-account-model-breakdown.ts",
  "tokentracker-account-heatmap.ts",
  "tokentracker-leaderboard-profile.ts",
  "tokentracker-account-monthly.ts",
  "tokentracker-account-hourly.ts",
];

const MODEL_API_CALL_SITES = [
  // account-daily folds per-model totals in Postgres (account_daily_compact),
  // same as account-heatmap below: the call site to pin is the one copying
  // Postgres' model keys through untouched.
  [
    "tokentracker-account-daily.ts",
    /for \(const name of Object\.keys\(models\)\) mdl\[name\] = Number\(models\[name\]\) \|\| 0;/,
  ],
  ["tokentracker-account-model-breakdown.ts", /model: mdl, model_id: mdl/],
  ["tokentracker-leaderboard-profile.ts", /favoriteModel = \{ model_name: model, total_tokens: tokens \};/],
  ["tokentracker-account-hourly.ts", /const mdl = String\(row\.model \|\| "unknown"\);/],
  ["tokentracker-account-monthly.ts", /const mdl = String\(row\.model \|\| "unknown"\);/],
  // account-heatmap folds per-model totals in Postgres (account_heatmap_compact),
  // so there is no per-row String(row.model) here any more. The call site to pin
  // is the one that copies Postgres' model keys through untouched — that is what
  // would break if someone reintroduced display-name mapping on the edge.
  [
    "tokentracker-account-heatmap.ts",
    /for \(const name of Object\.keys\(models\)\) mdl\[name\] = Number\(models\[name\]\) \|\| 0;/,
  ],
];

const BLOCK_RE =
  /const MODEL_PRICING[\s\S]*?\nfunction getModelPricing\(model: string(?:, source = "")?\) \{[\s\S]*?\n\}/;

function readEdge(name) {
  return fs.readFileSync(path.join(ROOT, EDGE_DIR, name), "utf8");
}

function extractBlock(name) {
  const m = readEdge(name).match(BLOCK_RE);
  assert.ok(m, `${name}: MODEL_PRICING/getModelPricing block not found`);
  return m[0];
}

const ROW_PRICING_RE = /\nfunction getRowPricing\([\s\S]*?\n\}/;

function extractRowPricing(name) {
  const m = readEdge(name).match(ROW_PRICING_RE);
  assert.ok(m, `${name}: getRowPricing not found`);
  return m[0];
}

test("account model breakdown marks server-folded TRAE costs so the hero does not discount twice", () => {
  const source = fs.readFileSync(
    path.join(ROOT, "dashboard/edge-patches/tokentracker-account-model-breakdown.ts"),
    "utf8",
  );
  assert.match(source, /trae_estimate_applied:\s*true/);
});

test("MODEL_PRICING + getModelPricing are byte-identical across all 5 edge files", () => {
  const canonical = extractBlock(CANONICAL);
  for (const name of MIRRORS) {
    assert.strictEqual(
      extractBlock(name),
      canonical,
      `${name} pricing block drifted from ${CANONICAL} — copy the canonical block over verbatim`,
    );
  }
});

test("TT #1179 model aliases and Healthcare boundaries match on every edge path", () => {
  const cases = [
    ["gpt-6.3-astra", { input: 8, output: 40, cache_read: 0.4, cache_write: 10 }],
    ["gpt-6.3-astra-high", { input: 8, output: 40, cache_read: 0.4, cache_write: 10 }],
    ["gpt-6.3-astra-max-fast", { input: 8, output: 40, cache_read: 0.4, cache_write: 10 }],
    ["gpt-6.3-astra-high-fast", { input: 8, output: 40, cache_read: 0.4, cache_write: 10 }],
    ["gpt-6.3-astra-priority-fast", { input: 8, output: 40, cache_read: 0.4, cache_write: 10 }],
    ["openai/gpt-6.3-astra", { input: 8, output: 40, cache_read: 0.4, cache_write: 10 }],
    ["openai-gpt-6.3-astra", { input: 8, output: 40, cache_read: 0.4, cache_write: 10 }],
    ["openai/gpt-6-3-astra", { input: 8, output: 40, cache_read: 0.4, cache_write: 10 }],
    ["gpt-6.2-astra-healthcare", { input: 8, output: 40, cache_read: 0.4, cache_write: 10 }],
    ["gpt-6.2-astra-healthcare-high", { input: 8, output: 40, cache_read: 0.4, cache_write: 10 }],
    ["openai/gpt-6-2-astra-healthcare", { input: 8, output: 40, cache_read: 0.4, cache_write: 10 }],
    ["gpt-6.2-sol-healthcare", { input: 2, output: 10, cache_read: 0.1, cache_write: 2.5 }],
    ["grok-4.7-latest", { input: 2, output: 6, cache_read: 0.5, cache_write: 0 }],
    ["qwen4-max-preview", { input: 1.5, output: 4.5, cache_read: 0.075, cache_write: 1.875 }],
    ["dashscope/qwen4-max-preview", { input: 1.5, output: 4.5, cache_read: 0.075, cache_write: 1.875 }],
  ];
  const unpriced = [
    "gpt-6.3-astra-law",
    "gpt-6.3-astra-healthcare",
    "gpt-6.3-astra-sol",
    "gpt-6.3-astra-sonnet",
    "gpt-6.3-astra-opus",
    "gpt-6.3-astra-fable",
    "gpt-6.3-astra-haiku",
    "gpt-6.3-astra-space-bunny",
    "gpt-6.3-astra-mythos-5",
    "gpt-6.3-astra-opus-5",
    "gpt-6.3-astra-high-sonnet",
    "openai-gpt-6.3-astra-sonnet",
    "openai/gpt-6.3-astra-opus",
    "gpt-6.3-sol",
    "gpt-6.3-astra-ultrafast",
    "gpt-6.3-astra-batch",
    "gpt-6.3-astra-flex",
    "gpt-6.3-astra-minimal",
    "gpt-6.3-astra-thinking",
    "gpt-6.3-astra-fast-high",
    "gpt-6.3-astra-high-priority",
    "gpt-6.3-astra-fast-low",
    "gpt-6.3-astra-fast-medium",
    "gpt-6.3-astra-fast-xhigh",
    "gpt-6.3-astra-fast-max",
    "gpt-6.3-astra-fast-priority",
    "gpt-6.3-astra-20261212",
    "gpt-6.3-astra-high-unknown",
    "gpt-6-astra-healthcare",
    "gpt-6.1-sol-healthcare",
    "gpt-6.2-astra-healthcare-ultrafast",
    "qwen4-max-preview-2026-11-11",
  ];
  for (const name of [CANONICAL, ...MIRRORS]) {
    const { code } = transformSync(extractBlock(name), { loader: "ts", target: "es2020" });
    const edgePricing = vm.runInNewContext(`${code}\ngetModelPricing;`);
    for (const [model, expected] of cases) {
      const got = JSON.parse(JSON.stringify(edgePricing(model)));
      for (const [key, value] of Object.entries(expected)) assert.equal(got[key], value, `${name}: ${model}.${key}`);
    }
    for (const model of unpriced) {
      const got = JSON.parse(JSON.stringify(edgePricing(model)));
      assert.ok(Object.values(got).every((value) => !value), `${name}: ${model} must stay unpriced`);
    }
  }
});

test("Qwen3.8 Flash local and all cloud paths share full cache pricing (#715)", () => {
  const { getModelPricing: localPricing, computeRowCost } = require("../src/lib/pricing");
  const expected = { input: 0.15, output: 0.47, cache_read: 0.016, cache_write: 0.2 };
  const variants = ["qwen3.8-flash", "QWEN3.8-FLASH", "qwen3-8-flash", "dashscope/qwen3.8-flash",
    "qwen_ai_platform/qwen3.8-flash", "openrouter/qwen/qwen3.8-flash", "qwen3.8-flash-2026-09-01"];
  for (const name of [CANONICAL, ...MIRRORS]) {
    const { code } = transformSync(extractBlock(name), { loader: "ts", target: "es2020" });
    const edgePricing = vm.runInNewContext(`${code}\ngetModelPricing;`);
    for (const model of variants) {
      const local = localPricing(model);
      assert.deepEqual(Object.fromEntries(Object.keys(expected).map(key => [key, local[key]])), expected, model);
      assert.deepEqual(JSON.parse(JSON.stringify(edgePricing(model))), expected, `${name}: ${model}`);
      const cost = computeRowCost({ model, input_tokens: 1e6, output_tokens: 1e6,
        cached_input_tokens: 1e6, cache_creation_input_tokens: 1e6 });
      assert.ok(Math.abs(cost - 0.836) < 1e-12, `${model}: cache cost must not be omitted`);
    }
    for (const model of ["qwen3.8-flash-next", "qwen3.8-max", "qwen3.7-flash"]) {
      assert.notDeepEqual(JSON.parse(JSON.stringify(edgePricing(model))), expected, `${name}: distinct SKU ${model}`);
    }
  }
});

test("SenseNova gateway ids (sn-*) strip the namespace and price the upstream SKU", () => {
  const { getModelPricing: localPricing } = require("../src/lib/pricing");
  const expected = { input: 0.3, output: 1.2, cache_read: 0.006, cache_write: 0.3 };
  // agent2api and zcode report SenseNova Token Plan models with this prefix;
  // without the strip the cloud prices the row $0 and the account view runs
  // cheaper than the local one (real incident, 2026-10-15).
  const variants = ["sn-deepseek-v4-1-flash", "SN-DeepSeek-V4-1-Flash", "sn-deepseek-flash"];
  for (const name of [CANONICAL, ...MIRRORS]) {
    const { code } = transformSync(extractBlock(name), { loader: "ts", target: "es2020" });
    const edgePricing = vm.runInNewContext(`${code}\ngetModelPricing;`);
    for (const model of variants) {
      const local = localPricing(model);
      assert.deepEqual(Object.fromEntries(Object.keys(expected).map(key => [key, local[key]])), expected, model);
      assert.deepEqual(JSON.parse(JSON.stringify(edgePricing(model))), expected, `${name}: ${model}`);
    }
    // A bare unknown sn- id must not inherit a public rate — same boundary the
    // local matcher draws (sn-foo stays unpriced).
    for (const model of ["sn-foo", "sn-unknown-model"]) {
      const edge = JSON.parse(JSON.stringify(edgePricing(model)));
      assert.ok(Object.values(edge).every(v => !v), `${name}: ${model} must stay unpriced`);
    }
  }
});

test("Kimi desktop runtime ids price at the official Kimi rates", () => {
  const { getModelPricing: localPricing } = require("../src/lib/pricing");
  // k3-agent = Kimi K3 agent mode: official kimi-k3 API rates. k2d8-preview =
  // Kimi K2.8 Preview has no published API price; approximated with the K2
  // coding tier kimi-k2.7-code (curated-overrides.json, read 2026-10-16).
  const cases = [
    ["k3-agent", { input: 3, output: 15, cache_read: 0.3, cache_write: 3 }],
    ["k2d6-agent", { input: 0.95, output: 4, cache_read: 0.16 }],
    ["k2d8-preview", { input: 0.95, output: 4, cache_read: 0.19 }],
  ];
  for (const name of [CANONICAL, ...MIRRORS]) {
    const { code } = transformSync(extractBlock(name), { loader: "ts", target: "es2020" });
    const edgePricing = vm.runInNewContext(`${code}
getModelPricing;`);
    for (const [model, expected] of cases) {
      const local = localPricing(model);
      assert.deepEqual(Object.fromEntries(Object.keys(expected).map(key => [key, local[key]])), expected, model);
      assert.deepEqual(JSON.parse(JSON.stringify(edgePricing(model))), expected, `${name}: ${model}`);
    }
  }
});

test("Qoder CN estimate model ids strip the （估算） suffix and price the SKU", () => {
  const { getModelPricing: localPricing } = require("../src/lib/pricing");
  // qoder-cn-estimate.js derives per-day rows whose model ids carry the fixed
  // "（估算）" suffix; the local matcher prices them via contained matching,
  // so the cloud must re-resolve the stripped id to the same card.
  const cases = [
    ["Qwen3.8-Flash（估算）", { input: 0.15, output: 0.47 }],
    ["Auto（估算）", { input: 0.15, output: 0.47 }],
    ["DeepSeek-Flash（估算）", { input: 0.3, output: 1.2 }],
    ["Qwen3.8-Max（估算）", { input: 1.65, output: 4.951 }],
  ];
  for (const name of [CANONICAL, ...MIRRORS]) {
    const { code } = transformSync(extractBlock(name), { loader: "ts", target: "es2020" });
    const edgePricing = vm.runInNewContext(`${code}
getModelPricing;`);
    for (const [model, expected] of cases) {
      const local = localPricing(model, { source: "qoder-cn" });
      assert.deepEqual(Object.fromEntries(Object.keys(expected).map(key => [key, local[key]])), expected, model);
      const edge = JSON.parse(JSON.stringify(edgePricing(model, "qoder-cn")));
      for (const [key, value] of Object.entries(expected)) {
        assert.equal(edge[key], value, `${name}: ${model} ${key}`);
      }
    }
  }
});

test("source_exact cards mirror into every edge file and price before public rates", () => {
  const { getModelPricing: localPricing } = require("../src/lib/pricing");
  const cases = [
    // [source, model, expected subset]
    ["autoclaw", "zai_auto", { input: 1.4, output: 4.4, cache_read: 0.26 }],
    ["tuanjie-cowork", "codely-core", { input: 1.4, output: 4.4, cache_read: 0.26 }],
    ["tuanjie-cowork", "codely-air", { input: 0.3, output: 1.2, cache_read: 0.006 }],
    ["cola", "luna-02", { input: 0.2, output: 1.2, cache_read: 0.02 }],
    // Qoder CN's 2026-10-20 server-side GLM group spells the flash SKU
    // dash-less ("GLM5.3-Flash"); the estimate suffix must ride the source
    // normalizer into the source-scoped glm-5.3-flash card on both sides.
    ["qoder-cn", "GLM5.3-Flash（估算）", { input: 0.15, output: 0.5, cache_read: 0.03 }],
    // The dash-less spelling must NOT inherit the GLM card from other sources.
    [null, "GLM5.3-Flash（估算）", null],
    // Qoder intl's credit-wire pseudo-model prices at the Qwen3.8-Flash card
    // the owner confirmed as its only underlying model (2026-10-20).
    ["qoder", "官方云端（积分）", { input: 0.15, output: 0.47, cache_read: 0.016 }],
    // The Trae CN internal alias routes through the space-bunny card, whose
    // codename rates were superseded by MiniMax M3.1 Flash launch pricing.
    ["trae-cn", "space-bunny-free", { input: 0.3, output: 1.2, cache_read: 0.03 }],
    // The bare ids must NOT inherit a public rate when the source differs.
    [null, "zai_auto", null],
    [null, "codely-core", null],
    ["agent2api", "deepseek-v4-1-flash", { input: 0.3, output: 1.2 }],
    ["trae-cn", "qwen3.7-plus", { input: 0.3333, output: 1.3333 }],
    // Trae CN's real rows spell the plus id mixed-case; the local matcher's
    // case-insensitive exact pass must meet the edge's toLowerCase fallback.
    ["trae-cn", "Qwen3.7-Plus", { input: 0.3333, output: 1.3333 }],
    // The undated max spelling is the same 05-20 snapshot SKU on both sides.
    ["trae-cn", "qwen3.7-max", { input: 2.5, output: 7.5 }],
    ["opencode", "mimo-v2.6-flash-free", { input: 0.14, output: 0.28 }],
  ];
  for (const name of [CANONICAL, ...MIRRORS]) {
    const { code } = transformSync(extractBlock(name), { loader: "ts", target: "es2020" });
    const edgePricing = vm.runInNewContext(`${code}
getModelPricing;`);
    for (const [source, model, expected] of cases) {
      const local = localPricing(model, source ? { source } : undefined);
      const edge = JSON.parse(JSON.stringify(edgePricing(model, source || "")));
      if (!expected) {
        const allZero = Object.entries(edge).every(([, v]) => !v);
        assert.ok(allZero, `${name}: ${model} must stay unpriced without its source`);
        continue;
      }
      assert.deepEqual(Object.fromEntries(Object.keys(expected).map(key => [key, local[key]])), expected, `${source}/${model} local`);
      for (const [key, value] of Object.entries(expected)) {
        assert.equal(edge[key], value, `${name}: ${source}/${model} ${key}`);
      }
    }
  }
});

test("canonical pricing block retains regression-prone entries and matcher order", () => {
  const block = extractBlock(CANONICAL);

  // Entries whose absence has already shipped real mispricing.
  for (const key of [
    '"kimi-k2.6"',
    '"mimo-v2.5-pro"',
    '"mimo-v2.5"',
    '"mimo-v2-flash"',
    '"cursor-grok-4.5"',
    '"cursor-grok-4.5-fast"',
    '"cursor-grok-4.6"',
    '"cursor-grok-4.6-fast"',
    '"cursor-grok-4.7"',
    '"cursor-grok-4.7-fast"',
    '"grok-4.7"',
    '"grok-4.7-latest"',
    '"qwen4-max-preview"',
    '"gpt-6.2-astra-healthcare"',
    '"gpt-6.2-sol-healthcare"',
    '"composer-2.5"',
    '"composer-2.5-fast"',
    '"gemini-4-argon"',
    '"glm-5.3"',
    '"glm-5.3-flash"',
    // spark-x2.6's loomy-scoped card shipped 2026-10-27; zcode rows kept
    // pricing at zero until the global exact promotion on 2026-11-13.
    '"spark-x2.6"',
    '"deepseek-v4.1-flash"',
    '"deepseek-flash"',
    '"claude-haiku-5-5"',
  ]) {
    assert.ok(block.includes(`${key}:`), `canonical table lost ${key}`);
  }

  // gpt-5.4-medium is NOT a SKU (reasoning-effort suffix); a stale exact
  // entry used to bill it at 60% of the real gpt-5.4 rate.
  assert.ok(
    !block.includes('"gpt-5.4-medium":'),
    "gpt-5.4-medium exact entry reintroduced — it must fall through to gpt-5.4",
  );

  // Specific matchers must precede their broader substring matchers.
  const order = (a, b) => {
    const ia = block.indexOf(a);
    const ib = block.indexOf(b);
    assert.ok(ia !== -1, `matcher missing: ${a}`);
    assert.ok(ib !== -1, `matcher missing: ${b}`);
    assert.ok(ia < ib, `matcher "${a}" must precede "${b}"`);
  };
  order('lower.includes("gpt-5.4-pro")', 'lower.includes("gpt-5.4")');
  order('lower.includes("gpt-5.1-codex-mini")', 'lower.includes("gpt-5.1")');
  order(
    'lower.includes("gemini-3") && lower.includes("pro")',
    'lower.includes("gemini-3"))',
  );
  order('lower.includes("kimi-k2.6")', 'lower.includes("kimi")');
  order('lower.includes("mimo-v2.5-pro")', 'lower.includes("mimo-v2.5")');
  order(
    'lower.includes("grok-4.7") && lower.includes("fast")',
    'lower.includes("grok-4.7"))',
  );
  order('lower.includes("grok-4.7"))', 'lower.includes("grok-4.6"))');
  order(
    'lower.includes("grok-4.6") && lower.includes("fast")',
    'lower.includes("grok-4.6"))',
  );
  order('lower.includes("grok-4.6"))', 'lower.includes("grok-4.5"))');
  order(
    'lower.includes("grok-4.5") && lower.includes("fast")',
    'lower.includes("grok-4.5"))',
  );
  order('lower.includes("grok-4.5"))', 'lower.includes("grok-4"))');
  order('lower.includes("gemini-4-argon")', 'lower.includes("gemini-3"))');
  order('lower.includes("composer-2.5") && lower.includes("fast")', 'lower.includes("composer"))');
  order('/haiku-5[.-]5(?:$|[^0-9.])/', 'lower.includes("haiku"))');
  // GLM-5.3 Flash is a distinct cheap SKU ($0.15/$0.50 vs the flagship's
  // $1.4/$4.4); its matcher must precede the base glm-5.3 matcher (substring)
  // and glm-5.3 must precede glm-5, or flash rows bill at 6.7x.
  order('lower.includes("glm-5.3-flash")', 'lower.includes("glm-5.3")');
  order('lower.includes("glm-5.3")', 'lower.includes("glm-5")');
});

test("canonical pricing block retains the complete iFlytek MaaS source table", () => {
  const block = extractBlock(CANONICAL);
  const pricingMatch = block.match(
    /const IFLYTEK_MAAS_MODEL_PRICING:[^=]+ = (\{[\s\S]*?\n\});/,
  );
  assert.ok(pricingMatch, "iFlytek MaaS 定价必须使用 Record<string, Pricing> 对象");
  const edgePricing = vm.runInNewContext(`(${pricingMatch[1]})`);
  assert.deepEqual(
    JSON.parse(JSON.stringify(edgePricing)),
    curatedPricing.source_exact.acode,
    "Edge iFlytek MaaS 定价必须与 source_exact.acode 完全一致",
  );
  assert.equal(curatedPricing.source_alias?.acode, undefined, "定价配置不得维护 iFlytek MaaS displayName 映射");
  assert.ok(!block.includes("Array<readonly [string, string, number"), "iFlytek MaaS 定价不得使用位置型 tuple");
  assert.ok(!block.includes("MODEL_ALIASES"), "定价区块不得维护 displayName 到 service ID 的映射");
  assert.ok(!block.includes("IFLYTEK_MAAS_MODEL_NAMES"), "定价区块不得维护 displayName");
  assert.ok(!block.includes("getModelDisplayName"), "定价区块不得包含展示逻辑");
  assert.ok(block.includes('if (lower === "xsparkx2agent") return "xsparkx2";'));
  assert.ok(block.includes("return lower;"));
  assert.ok(block.includes('source.toLowerCase() === "acode"'));
  assert.ok(
    block.includes("if (iFlytekMaasPricing) return iFlytekMaasPricing;"),
    "iFlytek MaaS source misses must continue through public pricing",
  );
  assert.ok(
    !block.includes("return iFlytekMaasPricing || ZERO_PRICING;"),
    "iFlytek MaaS source misses must not return zero before public pricing",
  );
});

test("all edge pricing implementations leave unresolved AStudio routers unpriced", () => {
  for (const name of [CANONICAL, ...MIRRORS]) {
    const { code } = transformSync(extractBlock(name), { loader: "ts", target: "es2020" });
    const getModelPricing = vm.runInNewContext(`${code}\ngetModelPricing;`);
    for (const model of [
      "auto", "something-auto", "astronclaw-auto", "future-auto",
      "glm-5.3-auto", " AUTO ", " Something-AUTO ",
    ]) {
      assert.deepEqual(
        JSON.parse(JSON.stringify(getModelPricing(model, "ACODE"))),
        { input: 0, output: 0, cache_read: 0, cache_write: 0 },
        `${name}: ${model}`,
      );
    }
    for (const [model, expected] of [
      ["xsparkx2agent", curatedPricing.source_exact.acode.xsparkx2],
      ["xopglm53", curatedPricing.source_exact.acode.xopglm53],
    ]) {
      assert.deepEqual(
        JSON.parse(JSON.stringify(getModelPricing(model, "acode"))),
        expected,
        `${name}: ${model}`,
      );
    }
    assert.deepEqual(getModelPricing("gpt-5.4", "acode"), getModelPricing("gpt-5.4"), name);
    assert.ok(getModelPricing("gpt-5.4", "acode").input > 0, name);
    assert.equal(getModelPricing("auto", "cursor").input, 1.25, name);
  }
});

test("edge APIs preserve raw model IDs without display-name conversion", () => {
  for (const name of fs.readdirSync(path.join(ROOT, EDGE_DIR)).filter((file) => file.endsWith(".ts"))) {
    const source = readEdge(name);
    assert.ok(!source.includes("IFLYTEK_MAAS_MODEL_NAMES"), `${name}: Edge 不得维护 displayName`);
    assert.ok(!source.includes("getModelDisplayName"), `${name}: Edge 不得转换 model ID`);
  }

  for (const [name, pattern] of MODEL_API_CALL_SITES) {
    assert.match(readEdge(name), pattern, `${name}: raw model ID call site missing`);
  }
});

test("all cloud cost paths avoid double-billing Acode reasoning tokens", () => {
  for (const name of [CANONICAL, ...MIRRORS]) {
    const source = readEdge(name);
    assert.match(
      source,
      /(?:row\.source|src) === "codex"(?: \|\| (?:row\.source|src) === "(?:trae-cn|autoclaw|cola)")* \|\| (?:row\.source|src) === "acode" \|\| (?:row\.source|src) === "astudio" \|\| (?:row\.source|src) === "every-code"/,
      `${name}: Acode reasoning tokens must already be included in output`,
    );
    assert.ok(
      source.includes('["acode", "astudio"].includes((row.source || "").toLowerCase())'),
      `${name}: AStudio source prices must bypass generic DeepSeek time pricing`,
    );
  }
});

test("all cloud cost paths keep Pi Copilot subscription rows at zero cost", () => {
  for (const name of [CANONICAL, ...MIRRORS]) {
    const source = readEdge(name);
    assert.ok(source.includes('"pi-github-copilot"'), `${name}: Pi Copilot source missing`);
    assert.ok(source.includes('"pi-copilot"'), `${name}: Pi Copilot alias missing`);
    if (name === "tokentracker-account-model-breakdown.ts") {
      // 2026-11-15: the per-row pricing moved into this file's own
      // computeRowCost so the TRAE fold can derive the input leg. The
      // subscription bypass lives inside it now.
      assert.match(
        source,
        /if \(src === "pi-github-copilot" \|\| src === "pi-copilot"(?: \|\| src === "prime-agent-github-copilot" \|\| src === "prime-agent-copilot")? \|\| src === "lmstudio"\) return 0;/,
        `${name}: subscription rows must bypass model pricing`,
      );
      assert.match(
        source,
        /componentCostForRow\(\{ bucket: "", \.\.\.row \}/,
        `${name}: per-row cost must go through the TRAE fold`,
      );
    } else {
      assert.match(
        source,
        /if \(row\.source === "pi-github-copilot" \|\| row\.source === "pi-copilot"(?: \|\| row\.source === "prime-agent-github-copilot" \|\| row\.source === "prime-agent-copilot")?\) return 0;/,
        `${name}: subscription rows must bypass model pricing`,
      );
    }
  }
});

test("all cloud cost paths distinguish local usage from metered Unsloth providers", () => {
  for (const name of [CANONICAL, ...MIRRORS]) {
    const source = readEdge(name);
    assert.ok(source.includes('"lmstudio"'), `${name}: LM Studio zero-cost guard missing`);
    assert.ok(
      source.includes('__tokentracker_unpriced_unsloth_model__'),
      `${name}: Unsloth local/unpriced model guard missing`,
    );
    assert.match(
      source,
      /\^\(local\|unpriced\)\\\//,
      `${name}: Unsloth guard must cover local and ambiguous provider routes`,
    );
    assert.match(
      source,
      /String\(row\.model \|\| (?:""|"unknown")\)\.trim\(\)/,
      `${name}: model must be trimmed before the Unsloth pricing guard`,
    );
  }
});

test("all cloud cost paths only prefer provider-reported costs for authoritative sources", () => {
  for (const name of [CANONICAL, ...MIRRORS]) {
    const source = readEdge(name);
    assert.ok(source.includes("total_cost_usd"), `${name}: reported cost field missing`);
    assert.ok(source.includes("reportedCost"), `${name}: reported cost branch missing`);
    assert.match(
      source,
      /const SOURCES_WITH_AUTHORITATIVE_COST = new Set\(\["grok", "cline", "qoder"\]\);/,
      `${name}: authoritative cost sources must be explicitly allowlisted`,
    );
    assert.match(
      source,
      /SOURCES_WITH_AUTHORITATIVE_COST\.has\((?:row\.source|src)\)[\s\S]*?Number\.isFinite\(reportedCost\)[\s\S]*?reportedCost > 0/,
      `${name}: positive reported cost must be gated by source`,
    );
  }
});

for (const name of [CANONICAL, ...MIRRORS]) {
  test(`Command Code model-table estimates agree locally and in ${name}`, () => {
    const source = readEdge(name);
    const allowlist = source.match(/const SOURCES_WITH_AUTHORITATIVE_COST = new Set\([^;]+\);/);
    assert.ok(allowlist, `${name}: cost source allowlist exists`);
    let costFunction = source.match(/\nfunction computeRowCost\([\s\S]*?\n\}/)?.[0];
    if (!costFunction) {
      assert.equal(name, "tokentracker-account-model-breakdown.ts");
      const costBlock = source.match(/    const unslothUnpriced = src === "unsloth"[\s\S]*?1_000_000;/);
      assert.ok(costBlock, "model breakdown per-row cost block exists");
      costFunction = `function computeRowCost(row) {
        const src = row.source || "unknown";
        const mdl = String(row.model || "unknown").trim() || "unknown";
        const ma = { totalCostUsd: 0 };
        ${costBlock[0]}
        return ma.totalCostUsd;
      }`;
    }
    const { code } = transformSync([
      allowlist[0], extractBlock(name), extractRowPricing(name), costFunction,
    ].join("\n"), { loader: "ts", target: "es2020" });
    const edgeCost = vm.runInNewContext(`${code}\ncomputeRowCost;`);
    const { computeRowCost: localCost } = require("../src/lib/pricing");
    for (const [model, expected] of [
      ["claude-sonnet-4-6", 0.0009675],
      ["claude-opus-5-5", 0.00117],
      ["claude-opus-5.5", 0.00117],
      ["claude-sonnet-5", 0.000645],
      ["claude-sonnet-5-5", 0.000585],
      ["k3-256k", 0.00078],
      ["glm-4.7-flash", 0],
      ["zzzz-fixture-unknown-123xyz", 0],
    ]) {
      for (const total_cost_usd of [999, 0, undefined]) {
        const row = {
          source: "command-code", model, input_tokens: 100, output_tokens: 20,
          cached_input_tokens: 600, cache_creation_input_tokens: 50, reasoning_output_tokens: 0,
          total_cost_usd,
        };
        assert.equal(edgeCost(row), expected, `${name}: ${model} ignores CLI display estimates`);
        assert.equal(localCost(row), expected, `local: ${model} matches edge pricing`);
        const omo = { ...row, source: "omo", reasoning_output_tokens: 10 };
        assert.equal(edgeCost(omo), localCost(omo), `${name}: OmO reasoning remains a subset`);
        const claude = { ...row, source: "claude", output_tokens: 10, reasoning_output_tokens: 10 };
        assert.equal(edgeCost(claude), localCost(claude), `${name}: Claude reasoning remains disjoint`);
      }
    }
  });
}

for (const name of MIRRORS.filter((file) => file.startsWith("tokentracker-account-"))) {
  test(`Codex Priority subsets agree with local pricing in ${name}`, () => {
    const source = readEdge(name);
    const allowlist = source.match(/const SOURCES_WITH_AUTHORITATIVE_COST = new Set\([^;]+\);/);
    const costFunction = source.match(/\nfunction computeRowCost\([\s\S]*?\n\}/)?.[0];
    assert.ok(allowlist && costFunction, `${name}: self-contained cost function exists`);
    const { code } = transformSync([
      allowlist[0], extractBlock(name), extractRowPricing(name), costFunction,
    ].join("\n"), { loader: "ts", target: "es2020" });
    const edgeCost = vm.runInNewContext(`${code}\ncomputeRowCost;`);
    const { computeRowCost: localCost } = require("../src/lib/pricing");
    // Every Codex model with a published Fast tier must price the observed
    // Priority subset at 2x, not just the astra/sol entries. gpt-6.1-terra and
    // gpt-6-luna shipped without any multiplier, so 26 and 29 real Priority
    // rows fell back to Standard on both sides until 2026-12-30.
    for (const model of ["gpt-6.3-astra", "gpt-6.1-terra", "gpt-6-luna", "gpt-6.2-sol"]) {
      const standard = {
        source: "codex", model,
        input_tokens: 1000, cached_input_tokens: 2000, cache_creation_input_tokens: 300,
        output_tokens: 400, reasoning_output_tokens: 100, total_tokens: 3700,
      };
      const mixed = {
        ...standard,
        priority_input_tokens: 600, priority_cached_input_tokens: 1000,
        priority_cache_creation_input_tokens: 100, priority_output_tokens: 200,
        priority_reasoning_output_tokens: 50,
      };
      const full = {
        ...standard,
        priority_input_tokens: standard.input_tokens,
        priority_cached_input_tokens: standard.cached_input_tokens,
        priority_cache_creation_input_tokens: standard.cache_creation_input_tokens,
        priority_output_tokens: standard.output_tokens,
        priority_reasoning_output_tokens: standard.reasoning_output_tokens,
      };
      for (const row of [standard, mixed, full]) {
        assert.ok(Math.abs(edgeCost(row) - localCost(row)) < 1e-12, `${name}/${model}: local ${localCost(row)} != edge ${edgeCost(row)}`);
      }
      assert.equal(edgeCost(standard), localCost(standard), `${model}: ordinary rows never receive a blanket multiplier`);
      assert.ok(Math.abs(edgeCost(full) - 2 * edgeCost(standard)) < 1e-12, `${model}: only a fully Priority row doubles`);
      assert.ok(edgeCost(mixed) > edgeCost(standard) && edgeCost(mixed) < edgeCost(full), `${model}: mixed rows price only their recorded subset`);
      // Codex decorates the model id with reasoning effort and Fast fragments. The
      // local pricer strips them; the cloud must too, or those rows fall back to
      // Standard and the account view drifts low again.
      for (const decorated of [`${model}-high`, `${model}-priority`, `openai/${model}`, `${model}-fast`]) {
        const row = { ...full, model: decorated };
        assert.ok(
          Math.abs(edgeCost(row) - 2 * edgeCost({ ...standard, model: decorated })) < 1e-12,
          `${name}: ${decorated} keeps the Priority premium`,
        );
        assert.ok(Math.abs(edgeCost(row) - localCost(row)) < 1e-12, `${name}: ${decorated} matches local pricing`);
      }
    }
    // "astra" alone is a real Codex alias for gpt-6.3-astra, and its Fast
    // fragment rides on the alias.
    const astraStandard = {
      source: "codex", model: "gpt-6.3-astra",
      input_tokens: 1000, cached_input_tokens: 2000, cache_creation_input_tokens: 300,
      output_tokens: 400, reasoning_output_tokens: 100, total_tokens: 3700,
    };
    const astraFull = {
      ...astraStandard,
      priority_input_tokens: astraStandard.input_tokens,
      priority_cached_input_tokens: astraStandard.cached_input_tokens,
      priority_cache_creation_input_tokens: astraStandard.cache_creation_input_tokens,
      priority_output_tokens: astraStandard.output_tokens,
      priority_reasoning_output_tokens: astraStandard.reasoning_output_tokens,
    };
    for (const decorated of ["astra-priority-fast", "gpt-6-astra-xhigh"]) {
      const row = { ...astraFull, model: decorated };
      assert.ok(
        Math.abs(edgeCost(row) - 2 * edgeCost({ ...astraStandard, model: decorated })) < 1e-12,
        `${name}: ${decorated} keeps the Priority premium`,
      );
      assert.ok(Math.abs(edgeCost(row) - localCost(row)) < 1e-12, `${name}: ${decorated} matches local pricing`);
    }
  });
}

test("all cloud cost paths keep Cline :free models at zero", () => {
  for (const name of [CANONICAL, ...MIRRORS]) {
    const { code } = transformSync(extractBlock(name), { loader: "ts", target: "es2020" });
    const getModelPricing = vm.runInNewContext(`${code}\ngetModelPricing;`);
    for (const model of ["deepseek/deepseek-r1:free", "cline-free/deepseek-v4.1-flash", "cline-pass/glm-5.3"]) {
      assert.deepEqual(
        JSON.parse(JSON.stringify(getModelPricing(model, "cline"))),
        { input: 0, output: 0, cache_read: 0, cache_write: 0 },
        `${name}: ${model}`,
      );
    }
  }
});


test("WorkBuddy AI auto routing stays unpriced across local and cloud paths", () => {
  const { getModelPricing: localPricing } = require("../src/lib/pricing");
  for (const name of [CANONICAL, ...MIRRORS]) {
    const { code } = transformSync(extractBlock(name), { loader: "ts", target: "es2020" });
    const edgePricing = vm.runInNewContext(`${code}\ngetModelPricing;`);
    for (const model of ["auto", " AUTO "]) {
      assert.equal(localPricing(model, { source: "workbuddy-ai" }).input, 0);
      assert.equal(edgePricing(model, "workbuddy-ai").input, 0, name);
    }
    assert.equal(edgePricing("gpt-6-astra", "workbuddy-ai").input, 10, name);
  }
});

test("all cloud cost paths retain DeepSeek V4 peak/off-peak pricing tiers", () => {
  for (const name of [CANONICAL, ...MIRRORS]) {
    const source = readEdge(name);
    assert.ok(source.includes('function getRowPricing('), `${name}: row pricing helper missing`);
    assert.ok(source.includes('pricing_tier === "off_peak"'), `${name}: off-peak tier missing`);
    assert.ok(source.includes('hour >= 1 && hour < 4'), `${name}: first peak window missing`);
    assert.ok(source.includes('hour >= 6 && hour < 10'), `${name}: second peak window missing`);
    assert.ok(
      source.includes("Date.UTC(2026, 7, 22, 16, 0, 0)"),
      `${name}: Beijing weekend off-peak rule missing`,
    );
    assert.ok(
      source.includes("timestamp + 8 * 60 * 60 * 1000).getUTCDay()"),
      `${name}: weekend must be read in Beijing time, not on the raw UTC instant`,
    );
  }
  // getRowPricing carries the tier logic and is copied by hand like the pricing
  // block above, so hold it to the same byte-identical rule. Substring checks
  // alone let one file's window drift while every assertion still passes.
  const canonicalRow = extractRowPricing(CANONICAL);
  for (const name of MIRRORS) {
    assert.strictEqual(
      extractRowPricing(name),
      canonicalRow,
      `${name} getRowPricing drifted from ${CANONICAL} — copy the canonical function over verbatim`,
    );
  }
  const breakdown = readEdge("tokentracker-account-model-breakdown.ts");
  assert.match(
    breakdown,
    /componentCostForRow\(\{ bucket: "", \.\.\.row \}/,
    "model breakdown must price each pricing-tier row before collapsing models",
  );
});

// Qoder international bills credits and its ingest wire carries no money, so a
// cloud qoder row is only ever tokens x price. Those tokens are themselves
// money / the reference model's blended rate, so the reference rate is the one
// price that reproduces what Qoder charged. Two live rows are pinned below at
// the figures this machine bills; the DeepSeek one carries an off-peak
// hour_start on purpose, because that label used to fall into the DeepSeek
// time-of-use branch and bill the same credits $0.348 instead of $0.485.
for (const name of [CANONICAL, ...MIRRORS]) {
  test(`Qoder credits rows price at the reference rate in ${name}`, () => {
    const source = readEdge(name);
    const allowlist = source.match(/const SOURCES_WITH_AUTHORITATIVE_COST = new Set\([^;]+\);/);
    assert.ok(allowlist, `${name}: cost source allowlist exists`);
    let costFunction = source.match(/\nfunction computeRowCost\([\s\S]*?\n\}/)?.[0];
    if (!costFunction) {
      assert.equal(name, "tokentracker-account-model-breakdown.ts");
      const costBlock = source.match(/    const unslothUnpriced = src === "unsloth"[\s\S]*?1_000_000;/);
      assert.ok(costBlock, "model breakdown per-row cost block exists");
      costFunction = `function computeRowCost(row) {
        const src = row.source || "unknown";
        const mdl = String(row.model || "unknown").trim() || "unknown";
        const ma = { totalCostUsd: 0 };
        ${costBlock[0]}
        return ma.totalCostUsd;
      }`;
    }
    const { code } = transformSync([
      allowlist[0], extractBlock(name), extractRowPricing(name), costFunction,
    ].join("\n"), { loader: "ts", target: "es2020" });
    const edgeCost = vm.runInNewContext(`${code}\ncomputeRowCost;`);
    const { computeRowCost: localCost } = require("../src/lib/pricing");
    const cases = [
      ["Qwen3.8-Flash（积分）", { input_tokens: 385253, output_tokens: 16384, cached_input_tokens: 2425150 }, 0.104291],
      ["DeepSeek-Flash（积分）", { input_tokens: 1791224, output_tokens: 76180, cached_input_tokens: 11275689 }, 0.484899],
      ["官方云端（积分）", { input_tokens: 1581305, output_tokens: 67251, cached_input_tokens: 9957467 }, 0.428123],
    ];
    for (const [model, split, expected] of cases) {
      // A Beijing Saturday 03:00 = UTC Friday 19:00: off-peak for DeepSeek.
      const row = { source: "qoder", model, hour_start: "2026-10-17T19:00:00.000Z",
        reasoning_output_tokens: 0, cache_creation_input_tokens: 0, total_cost_usd: 0, ...split };
      row.total_tokens = split.input_tokens + split.output_tokens + split.cached_input_tokens;
      row.billable_total_tokens = row.total_tokens;
      assert.ok(Math.abs(edgeCost(row) - expected) < 1e-6,
        `${name}: ${model} must bill ${expected}, got ${edgeCost(row)}`);
      assert.ok(Math.abs(localCost(row) - expected) < 1e-6,
        `local: ${model} must bill ${expected}, got ${localCost(row)}`);
      assert.equal(edgeCost(row), localCost(row), `${name}: ${model} drifts from local`);
    }
    // The router ids are the same money under a name no table knows.
    for (const model of ["mmodel", "gfmodel", "qfmodel", "dfmodel"]) {
      const row = { source: "qoder", model, hour_start: "2026-10-17T19:00:00.000Z",
        input_tokens: 1e6, output_tokens: 1e6, cached_input_tokens: 0,
        cache_creation_input_tokens: 0, reasoning_output_tokens: 0, total_cost_usd: 0 };
      assert.ok(Math.abs(edgeCost(row) - 0.62) < 1e-9, `${name}: ${model} at the reference rate`);
      assert.equal(edgeCost(row), localCost(row), `${name}: ${model} drifts from local`);
    }
  });
}

// The card's price badge comes from getUsageModelPricing, which reads
// getModelPricing directly and so never sees getRowPricing's reference-rate
// rule. Without the same rule there the row bills money while still being
// labelled unpriced - the exact mismatch the local side closed in
// getModelPricingInfo (src/lib/pricing/index.js, 2026-10-22).
test("the cloud badge calls a Qoder credits row priced, as the local badge does", () => {
  const name = "tokentracker-account-model-breakdown.ts";
  const badge = readEdge(name).match(/\nfunction getUsageModelPricing\([\s\S]*?\n\}/)?.[0];
  assert.ok(badge, `${name}: getUsageModelPricing not found`);
  const { code } = transformSync([extractBlock(name), badge].join("\n"), { loader: "ts", target: "es2020" });
  const edgeBadge = vm.runInNewContext(`${code}\ngetUsageModelPricing;`);
  const { getModelPricingInfo: localInfo } = require("../src/lib/pricing");
  for (const model of ["Qwen3.8-Flash（积分）", "DeepSeek-Flash（积分）", "mmodel", "官方云端（积分）"]) {
    const edge = edgeBadge(model, "qoder");
    const local = localInfo(model, { source: "qoder" });
    assert.equal(edge.status, "priced", `${name}: ${model} badge`);
    assert.equal(edge.input, 0.15, `${name}: ${model} badge input is the reference rate`);
    assert.equal(edge.output, 0.47, `${name}: ${model} badge output is the reference rate`);
    assert.deepEqual(
      [edge.status, edge.input, edge.output, edge.cache_read],
      [local.status, local.input, local.output, local.cache_read],
      `${name}: ${model} badge drifts from the local one`,
    );
  }
});
