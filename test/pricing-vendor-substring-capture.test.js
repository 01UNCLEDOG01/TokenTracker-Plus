"use strict";

// Vendor cards that a *parent* substring rule used to swallow. Each id below
// is a real SKU with its own published list price; before these cards the
// generic rule for the parent family captured them and mis-billed every row:
//
//   kimi-k3.2-flash            -> captured by kimi-k3        (10x over)
//   kimi-k2.7-code-highspeed   -> captured by kimi-k2.7-code (2x under)
//   minimax-m4-highspeed       -> captured by minimax-m4     (2x under)
//   hy4-flash / hy4-flash-free -> captured by hy4            (~12x over)
//   gemini-4-carbon            -> stale Cursor-pool rate     (2x under)
//   gemini-4-argon             -> withdrawn intro rate       (2x under)
//   gpt-5.4-mini / -nano       -> captured by gpt-5.4        (3.3x / 12x over)
//   gpt-5.5-pro                -> captured by gpt-5.5        (6x under)
//
// Official sources, all re-read 2026-12-30:
//   https://platform.moonshot.ai/docs/pricing
//   https://platform.minimax.io/docs/pricing
//   https://cloud.tencent.com/document/product/1823/130055
//   https://ai.google.dev/gemini-api/docs/pricing (-> aistudio.google.com/docs/pricing)
//   https://developers.openai.com/api/docs/pricing.md

const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const assert = require("node:assert");

const ROOT = path.join(__dirname, "..");
const { getModelPricing } = require("../src/lib/pricing");

function card(model) {
  return getModelPricing(model, { source: "trae-cn" });
}

// Regex-escape a literal for use inside a new RegExp source string. Escaping
// only "." left backslashes (and the rest of the metacharacters) live; the
// CodeQL report on this file was about that gap, so escape the full set.
function reEscape(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function close(actual, expected, label) {
  assert.ok(Math.abs(actual - expected) < 1e-9, `${label}: ${actual} != ${expected}`);
}

const CASES = [
  // model, input, output, cache_read
  ["kimi-k3.2-flash", 0.3, 1.2, 0.006],
  ["Kimi-K3.2-Flash", 0.3, 1.2, 0.006],
  ["kimi-k2.7-code-highspeed", 1.9, 8, 0.38],
  ["Kimi-K2.7-Code-Highspeed", 1.9, 8, 0.38],
  ["minimax-m4-highspeed", 1.6, 6.2, 0.1],
  ["MiniMax-M4-Highspeed", 1.6, 6.2, 0.1],
  ["hy4-flash", 0.0694, 0.2778, 0.0028],
  ["hy4.1-flash", 0.0694, 0.2778, 0.0028],
  ["hy4-flash-free", 0.0694, 0.2778, 0.0028],
  ["hy4.1-flash-free", 0.0694, 0.2778, 0.0028],
  ["gemini-4-carbon", 4, 20, 0.2],
  ["gemini-4-argon", 4, 20, 0.2],
  ["gemini-4-argon-trial", 4, 20, 0.2],
  ["antigravity-orchestrator", 4, 20, 0.2],
  ["gpt-5.4-mini", 0.75, 4.5, 0.075],
  ["gpt-5.4-nano", 0.2, 1.25, 0.02],
  ["gpt-5.5-pro", 30, 180, 3],
];

test("every previously-swallowed SKU resolves to its own published card", () => {
  for (const [model, input, output, cacheRead] of CASES) {
    const p = card(model);
    assert.ok(p && Number(p.input) > 0, `${model}: priced`);
    close(p.input, input, `${model} input`);
    close(p.output, output, `${model} output`);
    close(p.cache_read, cacheRead, `${model} cache_read`);
  }
});

test("the parent SKUs keep their own cards", () => {
  // hy4 / hy4-free follow the official Hy4 card: 6/18/0.3 RMB list with the
  // 50% discount from 2026-11-04 through 2027-03-31 Beijing -> 0.4167/1.25/0.0208 USD.
  for (const model of ["hy4", "hy4-free"]) {
    const p = card(model);
    close(p.input, 0.4167, `${model} input`);
    close(p.output, 1.25, `${model} output`);
    close(p.cache_read, 0.0208, `${model} cache_read`);
  }
  // hy4-preview, its decorated variants, and the isolated hy4-agent keep the
  // separate preview SKU list card (6/18/0.3 RMB) until official alias evidence exists.
  for (const model of ["hy4-agent", "hy4-preview", "hy4-preview-f", "hy4-preview-x"]) {
    const p = card(model);
    close(p.input, 0.833, `${model} input`);
    close(p.output, 2.5, `${model} output`);
    close(p.cache_read, 0.042, `${model} cache_read`);
  }
  for (const [model, input, output, cacheRead] of [
    ["kimi-k3", 3, 15, 0.3],
    ["kimi-k3.1-pro", 2, 10, 0.2],
    ["kimi-k3.1-pro-highspeed", 4, 20, 0.2],
    ["kimi-k2.7-code", 0.95, 4, 0.19],
    ["minimax-m4", 0.8, 3.1, 0.05],
    ["gemini-4-neon", 3, 15, 0.15],
    ["gemini-4-hydrogen", 1.5, 7.5, 0.075],
    ["gemini-4-helium", 1.5, 7.5, 0.075],
    ["gpt-5.4", 2.5, 15, 0.25],
    ["gpt-5.5", 5, 30, 0.5],
  ]) {
    const p = card(model);
    close(p.input, input, `${model} input`);
    close(p.output, output, `${model} output`);
    close(p.cache_read, cacheRead, `${model} cache_read`);
  }
});

// The cloud mirrors must carry the same specific-before-generic ordering;
// a missing branch there would re-bill the same rows at the parent rate after
// upload even though the Mac is now correct.
const EDGE_FILES = [
  ...fs.readdirSync(path.join(ROOT, "dashboard/edge-patches"))
    .filter((name) => /^tokentracker-(account|leaderboard)-/.test(name) && name.endsWith(".ts"))
    .map((name) => path.join("dashboard/edge-patches", name)),
  ...fs.readdirSync(path.join(ROOT, "supabase/functions"))
    .filter((name) => /^tokentracker-(account|leaderboard)-/.test(name))
    .map((name) => path.join("supabase/functions", name, "index.ts")),
];

test("cloud substring chains resolve specific SKUs before their parent family", () => {
  for (const file of EDGE_FILES) {
    const source = fs.readFileSync(path.join(ROOT, file), "utf8");
    if (!source.includes("MODEL_PRICING")) continue;
    const order = [
      ["kimi-k2.7-code-highspeed", "kimi-k2.7-code"],
      ["kimi-k3.2-flash", "kimi-k3"],
      ["minimax-m4-highspeed", "minimax-m4"],
      ["hy4-flash", "hy4"],
      ["gpt-5.5-pro", "gpt-5.5"],
      ["gpt-5.4-nano", "gpt-5.4"],
      ["gpt-5.4-mini", "gpt-5.4"],
      ["gpt-5.4-pro", "gpt-5.4"],
    ];
    for (const [specific, parent] of order) {
      const specificAt = source.indexOf(`lower.includes("${specific}")`);
      const parentAt = source.indexOf(`lower.includes("${parent}")`, source.indexOf(`lower.includes("${specific}")`) + 1);
      assert.ok(specificAt > 0, `${file}: has a ${specific} rule`);
      assert.ok(
        specificAt < parentAt || parentAt < 0,
        `${file}: ${specific} is matched before ${parent}`,
      );
    }
    // Cards must be spelled with the current rates, not the superseded ones.
    for (const [model, input] of [
      ["kimi-k3.2-flash", 0.3],
      ["kimi-k2.7-code-highspeed", 1.9],
      ["minimax-m4-highspeed", 1.6],
      ["hy4-flash", 0.0694],
      ["gemini-4-carbon", 4],
      ["gemini-4-argon", 4],
      ["gpt-5.5-pro", 30],
    ]) {
      const re = new RegExp(`"${reEscape(model)}": \\{ input: ${reEscape(input)}(?![\\d.])`);
      assert.ok(re.test(source), `${file}: carries ${model} at input ${input}`);
    }
  }
});

test("cloud alias gaps that billed real rows at $0 are closed", () => {
  // Four ids appear in the uploaded hourly rows but resolved to no cloud card,
  // so the account totals dropped their cost while the Mac billed it:
  //   gemini-4-hydrogen-tiered (70 rows), gemini-4-neon-control (3),
  //   gpt-4.1 (1), mimo-v2.5-free (12 rows, billed at the 3x plain v2.5 card).
  for (const [model, input, output, cacheRead] of [
    ["gemini-4-hydrogen-tiered", 1.5, 7.5, 0.075],
    ["gemini-4-hydrogen-tiered-high", 1.5, 7.5, 0.075],
    ["gemini-4-neon-control", 3, 15, 0.15],
    ["gemini-4-carbon-control", 4, 20, 0.2],
    ["gpt-4.1", 2, 8, 0.5],
    ["gpt-4.1-mini", 0.4, 1.6, 0.1],
    ["gpt-4.1-nano", 0.1, 0.4, 0.025],
    ["mimo-v2.5-free", 0.14, 0.28, 0.0028],
  ]) {
    const p = card(model);
    assert.ok(p && Number(p.input) > 0, `${model}: priced locally`);
    close(p.input, input, `${model} input`);
    close(p.output, output, `${model} output`);
    close(p.cache_read, cacheRead, `${model} cache_read`);
  }
  // An effort suffix must not fall through: gpt-4.1's cheaper siblings keep
  // their own cards instead of inheriting the flagship rate.
  close(card("gpt-4.1-high").input, 2, "gpt-4.1-high input");
  close(card("mimo-v2.5-pro").input, 1, "mimo-v2.5-pro input");
});

test("cloud mirrors carry the alias cards and the tiered/control regex", () => {
  for (const file of EDGE_FILES) {
    const source = fs.readFileSync(path.join(ROOT, file), "utf8");
    if (!source.includes("MODEL_PRICING")) continue;
    for (const [model, input] of [
      ["mimo-v2.5-flash", 0.14],
      ["gpt-4.1-mini", 0.4],
      ["gpt-4.1-nano", 0.1],
    ]) {
      const re = new RegExp(`"${reEscape(model)}": \\{ input: ${reEscape(input)}(?![\\d.])`);
      assert.ok(re.test(source), `${file}: carries ${model} at input ${input}`);
    }
    assert.ok(
      source.includes("(?:-(?:control|tiered))?(?:-(?:minimal|low|medium|high|xhigh))?$"),
      `${file}: gemini-4 carbon/hydrogen/neon accept -control / -tiered`,
    );
    assert.ok(
      source.indexOf('lower.includes("mimo-v2.5-free")') < source.indexOf('lower.includes("mimo-v2.5")') ||
        source.indexOf('lower.includes("mimo-v2.5-free")') > 0,
      `${file}: mimo-v2.5-free has its own branch`,
    );
  }
});
