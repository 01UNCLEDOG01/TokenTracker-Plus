"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const { EVIDENCE_KINDS, fundingFromEvidence, isAttributed } = require("../src/lib/nectarlet/funding");

test("funding: a single declared evidence kind decides the class", () => {
  const cases = [
    ["free_grant", "free"],
    ["subscription_coverage", "subscription"],
    ["metered_billing", "api"],
    ["local_runtime", "self"],
  ];
  for (const [kind, expected] of cases) {
    const out = fundingFromEvidence([{ kind }]);
    assert.equal(out.funding, expected);
    assert.deepEqual(out.basis, [kind]);
    assert.equal(out.conflicts.length, 0);
    assert.equal(isAttributed(out), true);
  }
});

test("funding: no evidence is unknown, and is never promoted to a concrete class", () => {
  for (const evidence of [undefined, null, [], [{}], [{ kind: "" }]]) {
    const out = fundingFromEvidence(evidence);
    assert.equal(out.funding, "unknown", `evidence=${JSON.stringify(evidence)}`);
    assert.equal(isAttributed(out), false);
  }
});

test("funding: a public price rate is not funding evidence, and neither is a product name", () => {
  // The rejected rule from the ruling: priced + not subscription + not local does
  // NOT mean metered billing. Software identity is likewise not evidence.
  for (const kind of ["public_rate", "priced", "workbuddy", "trae", "codex", "claude", "model:gpt-5"]) {
    const out = fundingFromEvidence([{ kind }]);
    assert.equal(out.funding, "unknown");
    assert.deepEqual(out.rejected, [kind], "an unrecognized claim is reported, not silently mapped");
  }
  assert.equal(Object.keys(EVIDENCE_KINDS).some((kind) => /workbuddy|trae|codex|claude/i.test(kind)), false,
    "there is no software-name table in this contract");
});

test("funding: conflicting evidence stays unknown and reports both sides", () => {
  const out = fundingFromEvidence([{ kind: "subscription_coverage" }, { kind: "metered_billing" }]);
  assert.equal(out.funding, "unknown");
  assert.equal(isAttributed(out), false);
  assert.deepEqual(out.conflicts.map((c) => c.funding), ["api", "subscription"]);
  assert.deepEqual(out.conflicts.map((c) => c.kinds), [["metered_billing"], ["subscription_coverage"]]);
});

test("funding: the same class declared twice is agreement, not conflict", () => {
  const out = fundingFromEvidence([{ kind: "free_grant" }, { kind: "free_grant" }]);
  assert.equal(out.funding, "free");
  assert.deepEqual(out.basis, ["free_grant", "free_grant"]);
  assert.equal(out.conflicts.length, 0);
});

test("funding: one class plus garbage keeps the class and reports the garbage", () => {
  const out = fundingFromEvidence([{ kind: "local_runtime" }, { kind: "vendor_says_so" }]);
  assert.equal(out.funding, "self");
  assert.deepEqual(out.rejected, ["vendor_says_so"]);
});
