"use strict";

// Every Codex model that can emit Priority (Fast) usage must carry the
// published 2x rate in the local curated table AND in all six cloud account
// endpoints. On 2026-12-30 gpt-6.1-terra and gpt-6-luna had no
// priority_multiplier anywhere, so 26 terra and 29 luna Priority rows were
// billed at Standard on the Mac and in the cloud, and the private-account
// settlement path (which defaults to 2x) disagreed with the main pricer.
//
// OpenAI's model pages are the authority here:
//   gpt-6.1-terra: "Fast mode prices are 2x Standard"
//   gpt-6-luna:    "Fast mode is priced at 2x the applicable rates"
// Models whose page publishes no Fast tier (gpt-5.6-*, gpt-6-cyber) and the
// Law variant (documented as having no Fast/Ultrafast price) must stay absent
// so nobody invents a multiplier for them.

const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const assert = require("node:assert");

const ROOT = path.join(__dirname, "..");
const curated = require("../src/lib/pricing/curated-overrides.json");
const { computeRowCost, getModelPricing } = require("../src/lib/pricing");

const EDGE_FILES = [
  ...fs.readdirSync(path.join(ROOT, "dashboard/edge-patches"))
    .filter((name) => name.startsWith("tokentracker-account-") && name.endsWith(".ts"))
    .map((name) => path.join("dashboard/edge-patches", name)),
  ...fs.readdirSync(path.join(ROOT, "supabase/functions"))
    .filter((name) => name.startsWith("tokentracker-account-"))
    .map((name) => path.join("supabase/functions", name, "index.ts")),
];

const COVERED = ["gpt-6.1-terra", "gpt-6-luna", "gpt-6.3-astra", "gpt-6.2-sol"];
const NO_FAST_TIER = ["gpt-6.2-astra-law", "gpt-5.6-terra", "gpt-5.6-sol", "gpt-5.6-luna", "gpt-6-cyber"];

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

test("every Fast-capable Codex model carries the 2x local multiplier", () => {
  for (const model of COVERED) {
    const entry = curated.exact[model];
    assert.ok(entry, `${model}: curated entry exists`);
    assert.equal(entry.priority_multiplier, 2, `${model}: curated priority_multiplier is 2`);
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
    assert.ok(priced <= 2 * standard + 1e-12, `${model}: clamp keeps the premium at or below 2x`);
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
    for (const model of COVERED) {
      assert.ok(table.includes(`"${model}": 2`), `${file}: table carries ${model}`);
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
  ]) {
    // A decorated id must resolve to the same card as the bare one. gpt-6-luna
    // had no substring rule, so every decorated form resolved to $0.
    const bare = getModelPricing(model);
    const resolved = getModelPricing(decorated);
    assert.ok(bare && Number(bare.input) > 0, `${model}: bare id is priced`);
    assert.ok(resolved && Number(resolved.input) > 0, `${decorated}: resolves to a real card`);
    assert.equal(resolved.input, bare.input, `${decorated}: keeps the ${model} input rate`);
    assert.equal(resolved.output, bare.output, `${decorated}: keeps the ${model} output rate`);
    assert.equal(resolved.priority_multiplier, 2, `${decorated}: keeps the Fast multiplier`);

    const base = rowFor(decorated, { output_tokens: 1_000_000, total_tokens: 2_000_000 });
    const full = { ...base, priority_input_tokens: 1_000_000, priority_output_tokens: 1_000_000 };
    const standard = computeRowCost(base);
    const priced = computeRowCost(full);
    assert.ok(standard > 0, `${decorated}: standard cost is non-zero`);
    assert.ok(Math.abs(priced - 2 * standard) < 1e-12, `${model}: ${decorated} keeps 2x`);
  }
});
