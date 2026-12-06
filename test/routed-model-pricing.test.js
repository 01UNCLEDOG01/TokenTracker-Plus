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