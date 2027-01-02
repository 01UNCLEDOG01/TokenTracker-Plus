"use strict";

// Every Codex model that can emit Priority (Fast) usage must carry the
// published Fast rate in the local curated table AND in all six cloud account
// endpoints. On 2026-12-30 gpt-6.1-terra and gpt-6-luna had no
// priority_multiplier anywhere, so 26 terra and 29 luna Priority rows were
// billed at Standard on the Mac and in the cloud, and the private-account
// settlement path (which defaults to 2x) disagreed with the main pricer.
//
// OpenAI's pricing page is the authority here. Re-read 2026-12-30 at
// https://developers.openai.com/api/docs/pricing.md?latest-pricing=fast:
//   gpt-6.3-astra 16/80 (2x), gpt-6.2-sol 4/20 (2x), gpt-6.2-astra 16/80 (2x)
//   gpt-6.1-terra 2/10 (2x), gpt-6-luna 0.20/1.00 (2x), gpt-6.1-sol 4/20 (2x)
//   gpt-6-sol 4/20 (2x), gpt-6-astra 20/100 (2x)
//   gpt-5.6-sol 10/60, gpt-5.6-terra 4/24, gpt-5.6-luna 0.40/2.40 (all 2x)
//   gpt-5.5 12.50/75 (2.5x — NOT linear 2x)
//   gpt-5.4 5/30 (2x)
// The Fast table lists no Pro SKU, so gpt-5.5-pro / gpt-5.4-pro keep no
// multiplier: inventing one is worse than reporting Standard.

const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const assert = require("node:assert");

const ROOT = path.join(__dirname, "..");
const curated = require("../src/lib/pricing/curated-overrides.json");
const { computeRowCost, getModelPricing } = require("../src/lib/pricing");

// Regex-escape a literal for use inside a new RegExp source string. Escaping
// only "." left backslashes (and the rest of the metacharacters) live; the
// CodeQL report on this file was about that gap, so escape the full set.
function reEscape(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}


const EDGE_FILES = [
  ...fs.readdirSync(path.join(ROOT, "dashboard/edge-patches"))
    .filter((name) => name.startsWith("tokentracker-account-") && name.endsWith(".ts"))
    .map((name) => path.join("dashboard/edge-patches", name)),
  ...fs.readdirSync(path.join(ROOT, "supabase/functions"))
    .filter((name) => name.startsWith("tokentracker-account-"))
    .map((name) => path.join("supabase/functions", name, "index.ts")),
];

// model -> published Fast multiplier.
const FAST = {
  "gpt-6.3-astra": 2,
  "gpt-6.2-sol": 2,
  "gpt-6.2-astra": 2,
  "gpt-6.1-terra": 2,
  "gpt-6-luna": 2,
  "gpt-6.1-sol": 2,
  "gpt-6-sol": 2,
  "gpt-6-astra": 2,
  "gpt-5.6-sol": 2,
  "gpt-5.6-terra": 2,
  "gpt-5.6-luna": 2,
  "gpt-5.5": 2.5,
  "gpt-5.4": 2,
};
const COVERED = Object.keys(FAST);
const NO_FAST_TIER = ["gpt-6.2-astra-law", "gpt-6-cyber", "gpt-5.5-pro", "gpt-5.4-pro"];

function rowFor(model, overrides) {
  return {
    source: "codex",
    model,
    input_tokens: 1_000_000,
    cached_input_tokens: 0,
    cache_creation_input_tokens: 0,
    output_tokens: 0,
    reasoning_output_tokens: 0,
    total_tokens: 1_000_000,
    ...overrides,
  };
}

test("every Fast-capable Codex model carries its published local multiplier", () => {
  for (const [model, multiplier] of Object.entries(FAST)) {
    const entry = curated.exact[model];
    assert.ok(entry, `${model}: curated entry exists`);
    assert.equal(entry.priority_multiplier, multiplier, `${model}: curated priority_multiplier is ${multiplier}`);
  }
  for (const model of NO_FAST_TIER) {
    const entry = curated.exact[model];
    if (!entry) continue;
    assert.ok(!(Number(entry.priority_multiplier) > 1), `${model}: stays without a Fast multiplier`);
  }
});

test("Standard, pure Priority and mixed tiers price terra and luna at 2x", () => {
  // gpt-6.1-terra: $1 input / $5 output per MTok.
  const terraStandard = computeRowCost(rowFor("gpt-6.1-terra", { output_tokens: 1_000_000, total_tokens: 2_000_000 }));
  assert.ok(Math.abs(terraStandard - 6) < 1e-12, `terra standard ${terraStandard}`);
  const terraFull = computeRowCost(rowFor("gpt-6.1-terra", {
    output_tokens: 1_000_000,
    total_tokens: 2_000_000,
    priority_input_tokens: 1_000_000,
    priority_output_tokens: 1_000_000,
  }));
  assert.ok(Math.abs(terraFull - 12) < 1e-12, `terra full priority ${terraFull}`);
  const terraMixed = computeRowCost(rowFor("gpt-6.1-terra", {
    output_tokens: 1_000_000,
    total_tokens: 2_000_000,
    priority_input_tokens: 500_000,
    priority_output_tokens: 500_000,
  }));
  assert.ok(Math.abs(terraMixed - 9) < 1e-12, `terra half priority ${terraMixed}`);

  // gpt-6-luna: $0.10 input / $0.50 output per MTok.
  const lunaStandard = computeRowCost(rowFor("gpt-6-luna", { output_tokens: 1_000_000, total_tokens: 2_000_000 }));
  assert.ok(Math.abs(lunaStandard - 0.6) < 1e-12, `luna standard ${lunaStandard}`);
  const lunaFull = computeRowCost(rowFor("gpt-6-luna", {
    output_tokens: 1_000_000,
    total_tokens: 2_000_000,
    priority_input_tokens: 1_000_000,
    priority_output_tokens: 1_000_000,
  }));
  assert.ok(Math.abs(lunaFull - 1.2) < 1e-12, `luna full priority ${lunaFull}`);
  const lunaMixed = computeRowCost(rowFor("gpt-6-luna", {
    output_tokens: 1_000_000,
    total_tokens: 2_000_000,
    priority_input_tokens: 500_000,
    priority_output_tokens: 500_000,
  }));
  assert.ok(Math.abs(lunaMixed - 0.9) < 1e-12, `luna half priority ${lunaMixed}`);
});

test("GPT-5.x Fast tiers price at the published multiple, including 5.5's 2.5x", () => {
  // Standard cards (per MTok): sol 5/30, terra 2/12, luna 0.2/1.2, 5.5 5/30, 5.4 2.5/15.
  const expected = {
    "gpt-5.6-sol": { standard: 35, fast: 70 },
    "gpt-5.6-terra": { standard: 14, fast: 28 },
    "gpt-5.6-luna": { standard: 1.4, fast: 2.8 },
    // 5.5 Fast is 12.50 + 75.00 = 87.50, not 2 * 35.
    "gpt-5.5": { standard: 35, fast: 87.5 },
    "gpt-5.4": { standard: 17.5, fast: 35 },
  };
  for (const [model, want] of Object.entries(expected)) {
    const standard = computeRowCost(rowFor(model, { output_tokens: 1_000_000, total_tokens: 2_000_000 }));
    assert.ok(Math.abs(standard - want.standard) < 1e-9, `${model}: standard ${standard} != ${want.standard}`);
    const full = computeRowCost(rowFor(model, {
      output_tokens: 1_000_000,
      total_tokens: 2_000_000,
      priority_input_tokens: 1_000_000,
      priority_output_tokens: 1_000_000,
    }));
    assert.ok(Math.abs(full - want.fast) < 1e-9, `${model}: Fast ${full} != ${want.fast}`);
    // A half-Priority row lands halfway between the two tiers.
    const half = computeRowCost(rowFor(model, {
      output_tokens: 1_000_000,
      total_tokens: 2_000_000,
      priority_input_tokens: 500_000,
      priority_output_tokens: 500_000,
    }));
    const midpoint = (want.standard + want.fast) / 2;
    assert.ok(Math.abs(half - midpoint) < 1e-9, `${model}: half-Priority ${half} != ${midpoint}`);
  }
});

test("gpt-5.6-sol carries the current official Standard card, not the 2026-10 one", () => {
  const entry = curated.exact["gpt-5.6-sol"];
  assert.equal(entry.input, 5);
  assert.equal(entry.output, 30);
  assert.equal(entry.cache_read, 0.5);
  assert.equal(entry.cache_write, 6.25);
  // 1M cache write, 1M cached read, 1M output.
  const cost = computeRowCost(rowFor("gpt-5.6-sol", {
    input_tokens: 0,
    cache_creation_input_tokens: 1_000_000,
    cached_input_tokens: 1_000_000,
    output_tokens: 1_000_000,
    total_tokens: 2_000_000,
  }));
  assert.ok(Math.abs(cost - (6.25 + 0.5 + 30)) < 1e-9, `sol component cost ${cost}`);
});

test("Priority subsets never exceed the base columns they annotate", () => {
  for (const model of COVERED) {
    const row = rowFor(model, {
      input_tokens: 1000,
      cached_input_tokens: 2000,
      output_tokens: 400,
      total_tokens: 3400,
      // Deliberately over-reported: the pricer must clamp, not trust.
      priority_input_tokens: 5000,
      priority_cached_input_tokens: 9000,
      priority_output_tokens: 4000,
    });
    const standard = computeRowCost(rowFor(model, {
      input_tokens: 1000, cached_input_tokens: 2000, output_tokens: 400, total_tokens: 3400,
    }));
    const priced = computeRowCost(row);
    const ceiling = FAST[model] * standard + 1e-12;
    assert.ok(priced <= ceiling, `${model}: clamp keeps the premium at or below ${FAST[model]}x`);
    assert.ok(priced > standard, `${model}: a recorded subset still adds its premium`);
  }
});

test("all six cloud account endpoints list the same Fast-capable set", () => {
  // devices and skills report membership/inventory, not money, so they carry
  // no cost function and no multiplier table.
  const priced = EDGE_FILES.filter((file) =>
    fs.readFileSync(path.join(ROOT, file), "utf8").includes("const priorityMultiplier"));
  assert.equal(priced.length, 12, `expected 6 patches + 6 generated mirrors, found ${priced.length}`);
  const tableRe = /\{\s*\n\s*"gpt-6-astra": 2[\s\S]*?\}\s*as Record<string, number>/;
  for (const file of priced) {
    const source = fs.readFileSync(path.join(ROOT, file), "utf8");
    const table = source.match(tableRe)?.[0];
    assert.ok(table, `${file}: priority multiplier table found`);
    for (const [model, multiplier] of Object.entries(FAST)) {
      const needle = new RegExp(`"${reEscape(model)}": ${reEscape(multiplier)}(?![\\d.])`);
      assert.ok(needle.test(table), `${file}: table carries ${model}: ${multiplier}`);
    }
    for (const model of NO_FAST_TIER) {
      assert.ok(!table.includes(`"${model}":`), `${file}: table leaves ${model} alone`);
    }
  }
});

test("decorated Codex ids keep the terra/luna Fast premium", () => {
  for (const [model, decorated] of [
    ["gpt-6.1-terra", "gpt-6.1-terra-high"],
    ["gpt-6.1-terra", "gpt-6.1-terra-priority"],
    ["gpt-6.1-terra", "openai/gpt-6.1-terra"],
    ["gpt-6-luna", "gpt-6-luna-high"],
    ["gpt-6-luna", "gpt-6-luna-fast"],
    ["gpt-6-luna", "openai/gpt-6-luna"],
    ["gpt-5.5", "gpt-5.5-high"],
    ["gpt-5.4", "gpt-5.4-priority"],
  ]) {
    // A decorated id must resolve to the same card as the bare one. gpt-6-luna
    // had no substring rule, so every decorated form resolved to $0.
    const bare = getModelPricing(model);
    const resolved = getModelPricing(decorated);
    assert.ok(bare && Number(bare.input) > 0, `${model}: bare id is priced`);
    assert.ok(resolved && Number(resolved.input) > 0, `${decorated}: resolves to a real card`);
    assert.equal(resolved.input, bare.input, `${decorated}: keeps the ${model} input rate`);
    assert.equal(resolved.output, bare.output, `${decorated}: keeps the ${model} output rate`);
    assert.equal(resolved.priority_multiplier, FAST[model], `${decorated}: keeps the Fast multiplier`);

    const base = rowFor(decorated, { output_tokens: 1_000_000, total_tokens: 2_000_000 });
    const full = { ...base, priority_input_tokens: 1_000_000, priority_output_tokens: 1_000_000 };
    const standard = computeRowCost(base);
    const pricedCost = computeRowCost(full);
    assert.ok(standard > 0, `${decorated}: standard cost is non-zero`);
    assert.ok(
      Math.abs(pricedCost - FAST[model] * standard) < 1e-9,
      `${model}: ${decorated} keeps ${FAST[model]}x`,
    );
  }
});

test("gpt-5.5 / gpt-5.4 never enter the long-context tier (Fast table prints no long rate)", () => {
  // OpenAI's Fast table leaves every long column "-" for these two SKUs, and the
  // cloud account endpoints have no long tier at all. If they were added to the
  // local long-tier list, a Fast request above 272K input would be charged the
  // long premium AND the Fast multiplier, i.e. more than the account total.
  for (const model of ["gpt-5.5", "gpt-5.5-high", "gpt-5.4", "gpt-5.4-priority"]) {
    const mult = getModelPricing(model).priority_multiplier;
    assert.ok(Number(mult) > 1, `${model}: carries its published Fast multiplier`);
    const row = rowFor(model, {
      input_tokens: 1_000_000,
      output_tokens: 1_000_000,
      long_context_input_tokens: 1_000_000,
      long_context_output_tokens: 1_000_000,
    });
    const standard = computeRowCost(row);
    assert.ok(
      Math.abs(standard - getModelPricing(model).input - 1e6 * 0 - getModelPricing(model).output) < 1e-9,
      `${model}: long subset does not change the standard cost`,
    );
    const priority = { ...row, priority_input_tokens: 1_000_000, priority_output_tokens: 1_000_000 };
    const priced = computeRowCost(priority);
    assert.ok(
      Math.abs(priced - mult * standard) < 1e-9,
      `${model}: a long Fast request still bills at the flat ${mult}x`,
    );
  }
});
