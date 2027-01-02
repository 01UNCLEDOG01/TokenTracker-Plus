"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  FILENAME,
  readRoutedModelOverride,
  writeRoutedModelOverride,
  resolvePricingModel,
} = require("../src/lib/routed-model-pricing");
const { repriceSessionRecord } = require("../src/lib/session-analytics");

test("routed-model pricing override round-trips through the tracker root", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "routed-pricing-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  assert.equal(readRoutedModelOverride({ home }), null, "absent file is unpriced, not an error");
  writeRoutedModelOverride("qwen4-max", { home });
  assert.equal(readRoutedModelOverride({ home }), "qwen4-max");
  const raw = JSON.parse(fs.readFileSync(path.join(home, ".tokentracker", "tracker", FILENAME), "utf8"));
  assert.deepEqual(raw, { "routed-model": "qwen4-max" });

  writeRoutedModelOverride("  ", { home });
  assert.equal(readRoutedModelOverride({ home }), null, "blank mapping clears back to unpriced");
  assert.deepEqual(
    JSON.parse(fs.readFileSync(path.join(home, ".tokentracker", "tracker", FILENAME), "utf8")),
    {},
  );
});

test("a malformed override file degrades to unpriced", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "routed-pricing-bad-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dir = path.join(home, ".tokentracker", "tracker");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, FILENAME), "{not json");
  assert.equal(readRoutedModelOverride({ home }), null);
  fs.writeFileSync(path.join(dir, FILENAME), JSON.stringify({ "routed-model": 42 }));
  assert.equal(readRoutedModelOverride({ home }), null, "non-string mapping is ignored");
});

test("resolvePricingModel only redirects anonymized teleagent rows", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "routed-pricing-resolve-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  writeRoutedModelOverride("qwen4-max", { home });

  assert.equal(resolvePricingModel({ model: "routed-model", source: "teleagent", home }), "qwen4-max");
  assert.equal(resolvePricingModel({ model: "routed-model", source: "opencode", home }), "routed-model",
    "another source's same-named model is untouched");
  assert.equal(resolvePricingModel({ model: "claude-sonnet", source: "teleagent", home }), "claude-sonnet",
    "a concrete teleagent model is untouched");
  // No override: the honest unpriced label survives.
  const bare = fs.mkdtempSync(path.join(os.tmpdir(), "routed-pricing-bare-"));
  t.after(() => fs.rmSync(bare, { recursive: true, force: true }));
  assert.equal(resolvePricingModel({ model: "routed-model", source: "teleagent", home: bare }), "routed-model");
});

test("repeated override reads inside the revalidation window skip the disk", async (t) => {
  // Regression: repriceSessionRecord calls resolvePricingModel once per usage
  // bucket, so the override path resolution (existsSync chain) and statSync ran
  // thousands of times per build — ~3.1 s of syscalls in a cold-rebuild profile.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "routed-pricing-memo-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dir = path.join(home, ".tokentracker", "tracker");
  fs.mkdirSync(dir, { recursive: true });
  const target = path.join(dir, FILENAME);
  fs.writeFileSync(target, JSON.stringify({ "routed-model": "qwen4-max" }));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const realStatSync = fs.statSync;
  let stats = 0;
  fs.statSync = function patchedStatSync(...args) {
    stats += 1;
    return realStatSync.apply(this, args);
  };
  t.after(() => { fs.statSync = realStatSync; });

  assert.equal(readRoutedModelOverride({ home }), "qwen4-max");
  const baseline = stats;
  for (let i = 0; i < 25; i += 1) {
    assert.equal(readRoutedModelOverride({ home }), "qwen4-max");
  }
  assert.equal(stats, baseline, "reads inside the window must not touch the disk");

  const realNow = Date.now;
  Date.now = () => realNow.call(Date) + 5_000;
  t.after(() => { Date.now = realNow; });
  fs.writeFileSync(target, JSON.stringify({ "routed-model": "edited-model" }));
  assert.equal(readRoutedModelOverride({ home }), "edited-model",
    "a hand-edited override is picked up once the window expires");
  assert.ok(stats > baseline, "expiry revalidates with a stat");
});

test("reprice prices a routed-model row with the override, not the row's own label", async (t) => {
  // Regression: computeRowCost received { model: pricingModel, ...row } — the row's
  // own `model` field (the anonymized label) spread AFTER the override and
  // silently won, pricing every routed-model row as unpriced. The override must
  // survive the spread.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "routed-pricing-reprice-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const prevHome = process.env.TOKENTRACKER_HOME;
  process.env.TOKENTRACKER_HOME = home;
  t.after(() => {
    if (prevHome === undefined) delete process.env.TOKENTRACKER_HOME;
    else process.env.TOKENTRACKER_HOME = prevHome;
  });
  writeRoutedModelOverride("qwen4-max", { home });

  const record = {
    source: "teleagent",
    model: "routed-model",
    model_usage: [{
      model: "routed-model",
      input_tokens: 1_000_000,
      cached_input_tokens: 0,
      output_tokens: 100_000,
      total_tokens: 1_100_000,
    }],
    total_tokens: 1_100_000,
  };
  repriceSessionRecord(record);
  assert.ok(record.model_usage[0].cost_usd > 0,
    "the override must survive the row spread: priced rows carry a real cost");
  assert.equal(record.model_usage[0].pricing.status, "priced");
  assert.equal(record.cost_source, "model_pricing");
});