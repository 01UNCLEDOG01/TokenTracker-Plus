"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { classifyRiskPaths, buildStepsForTier } = require("../scripts/gate-runner.cjs");

test("docs-only changes select lightweight doc gates without full test suites", () => {
  const plan = buildStepsForTier("daily", {
    changedFiles: ["README.md", "docs/SUPABASE-DEPLOY.md"],
    platform: "win32",
  });
  assert.equal(plan.risk.isDocsOnly, true);
  assert.deepEqual(
    plan.steps.map((s) => s.id),
    ["validate-readme", "validate-docs", "validate-retros", "validate-versions", "validate-about-local"],
  );
});

test("high-risk accounting/migration changes escalate daily gate from fast to full Node suite", () => {
  const lowRisk = buildStepsForTier("daily", {
    changedFiles: ["src/commands/doctor.js"],
    platform: "linux",
  });
  assert.equal(lowRisk.risk.highRisk, false);
  assert.ok(lowRisk.steps.some((s) => s.id === "node-fast-test"));
  assert.ok(lowRisk.steps.some((s) => s.id === "validate-fast"));

  const highRisk = buildStepsForTier("daily", {
    changedFiles: ["src/lib/rollout.js"],
    platform: "linux",
  });
  assert.equal(highRisk.risk.highRisk, true);
  assert.ok(highRisk.steps.some((s) => s.id === "node-full-test"));
});

test("candidate, main, and release tiers form a strict superset", () => {
  const candidate = buildStepsForTier("candidate", { platform: "win32" });
  const main = buildStepsForTier("main", {
    platform: "win32",
    hasEmbeddedNode: true,
    hasWindowsPublish: true,
  });
  const release = buildStepsForTier("release", {
    platform: "win32",
    hasEmbeddedNode: true,
    hasWindowsPublish: true,
    tag: "v1.59.0",
  });

  const candidateIds = candidate.steps.map((s) => s.id);
  const mainIds = main.steps.map((s) => s.id);
  const releaseIds = release.steps.map((s) => s.id);

  assert.ok(candidateIds.includes("validate-fast"));
  assert.ok(candidateIds.includes("validate-dist"));
  assert.ok(candidateIds.includes("dashboard-vitest"));
  assert.ok(candidateIds.includes("dashboard-lint"));
  for (const id of candidateIds) assert.ok(mainIds.includes(id), `main missing ${id}`);
  assert.ok(mainIds.includes("dotnet-test"));
  assert.ok(mainIds.includes("verify-windows-package"));
  assert.ok(mainIds.includes("bundled-node-test"));
  for (const id of mainIds) assert.ok(releaseIds.includes(id), `release missing ${id}`);
  assert.ok(releaseIds.includes("verify-release-tag"));
});

test("classifyRiskPaths flags Windows, Supabase, and Dashboard domains accurately", () => {
  const risk = classifyRiskPaths([
    "TokenTrackerWin/MainForm.cs",
    "supabase/migrations/20261216_x.sql",
    "dashboard/src/pages/PerksPage.jsx",
  ]);
  assert.deepEqual(risk.domains, ["dashboard", "supabase", "windows"]);
  assert.equal(risk.highRisk, true);
  assert.equal(risk.isDocsOnly, false);
});

test("gate-runner aligns with remote docs-only whitelist and fails closed when release artifacts are missing", () => {
  const nonDoc = classifyRiskPaths(["docs/helper.js"]);
  assert.equal(nonDoc.isDocsOnly, false);
  assert.equal(nonDoc.highRisk, true);

  const releaseMissing = buildStepsForTier("release", {
    platform: "win32",
    hasWindowsPublish: false,
    hasEmbeddedNode: false,
    tag: "v1.59.0",
  });
  const missingPublish = releaseMissing.steps.find((s) => s.id === "verify-windows-package");
  const missingNode = releaseMissing.steps.find((s) => s.id === "bundled-node-test");
  assert.ok(missingPublish && missingPublish.args.some((a) => /Missing required Windows publish artifact/.test(a)));
  assert.ok(missingNode && missingNode.args.some((a) => /Missing required bundled Windows Node runtime/.test(a)));
});
