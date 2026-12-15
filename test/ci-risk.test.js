"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { classifyCiRisk } = require("../scripts/lib/ci-risk.cjs");
const { detectChangedFilesFromEnv } = require("../scripts/ci-detect-changes.cjs");

test("docs-only PR routes exclusively to docs-gate without heavy jobs", () => {
  const res = classifyCiRisk(["README.md", "docs/SUPABASE-DEPLOY.md"], {
    eventName: "pull_request",
    ref: "refs/pull/17/merge",
  });
  assert.equal(res.profile, "docs-only");
  assert.equal(res.isDocsOnly, true);
  assert.equal(res.matrix.runDocsGate, true);
  assert.equal(res.matrix.runUbuntuDashboard, false);
  assert.equal(res.matrix.runUbuntuNode, false);
  assert.equal(res.matrix.runWindowsNode, false);
  assert.equal(res.matrix.runWindowsPackage, false);
  assert.equal(res.matrix.runWindowsBundledNode, false);
});

test("dashboard-local PR runs full dashboard suite and skips redundant CLI/Windows builds", () => {
  const res = classifyCiRisk(["dashboard/src/pages/SessionsPage.jsx", "dashboard/src/pages/SessionsPage.test.jsx"], {
    eventName: "pull_request",
  });
  assert.equal(res.profile, "dashboard-local");
  assert.equal(res.matrix.runUbuntuDashboard, true);
  assert.equal(res.matrix.runDocsGate, false);
  assert.equal(res.matrix.runUbuntuNode, false);
  assert.equal(res.matrix.runWindowsPackage, false);
});

test("cli-local parser PR runs Ubuntu + Windows Node shards without dashboard rebuild", () => {
  const res = classifyCiRisk(["src/lib/zed-parser.js", "test/zed-parser.test.js"], {
    eventName: "pull_request",
  });
  assert.equal(res.profile, "cli-local");
  assert.equal(res.matrix.runDocsGate, true);
  assert.equal(res.matrix.runUbuntuNode, true);
  assert.equal(res.matrix.runWindowsNode, true);
  assert.equal(res.matrix.runUbuntuDashboard, false);
  assert.equal(res.matrix.runWindowsPackage, false);
});

test("database migration and core accounting PRs trigger full Ubuntu + Windows Node verification", () => {
  const dbRes = classifyCiRisk(["supabase/migrations/20261216_test.sql"], { eventName: "pull_request" });
  assert.equal(dbRes.profile, "core-high-risk");
  assert.ok(dbRes.domains.includes("db-migration"));
  assert.equal(dbRes.matrix.runUbuntuDashboard, true);
  assert.equal(dbRes.matrix.runUbuntuNode, true);
  assert.equal(dbRes.matrix.runWindowsNode, true);

  const coreRes = classifyCiRisk(["src/lib/rollout.js"], { eventName: "pull_request" });
  assert.equal(coreRes.profile, "core-high-risk");
  assert.equal(coreRes.matrix.runUbuntuDashboard, true);
  assert.equal(coreRes.matrix.runWindowsNode, true);
});

test("cross-module dashboard registries trigger full CLI + dashboard checks", () => {
  const res = classifyCiRisk(["dashboard/src/ui/achievements/badge-catalog.js"], {
    eventName: "pull_request",
  });
  assert.equal(res.profile, "cross-module");
  assert.equal(res.matrix.runUbuntuDashboard, true);
  assert.equal(res.matrix.runUbuntuNode, true);
  assert.equal(res.matrix.runWindowsNode, true);
});

test("TokenTrackerMac changes classify as cross-platform with honest CI scope note", () => {
  const res = classifyCiRisk(["TokenTrackerMac/Sources/AppDelegate.swift"], {
    eventName: "pull_request",
  });
  assert.equal(res.profile, "cross-platform");
  assert.equal(res.hasMacosChanges, true);
  assert.match(res.macosCiNote, /no macOS runner/);
  assert.equal(res.matrix.runUbuntuDashboard, true);
  assert.equal(res.matrix.runUbuntuNode, true);
  assert.equal(res.matrix.runWindowsPackage, false);
});

test("TokenTrackerWin and infra changes trigger Windows packaging", () => {
  const winRes = classifyCiRisk(["TokenTrackerWin/MainForm.cs"], { eventName: "pull_request" });
  assert.equal(winRes.profile, "cross-platform");
  assert.equal(winRes.matrix.runWindowsPackage, true);

  const infraRes = classifyCiRisk([".github/workflows/ci.yml"], { eventName: "pull_request" });
  assert.equal(infraRes.profile, "full");
  assert.equal(infraRes.matrix.runWindowsPackage, true);
});

test("mainline non-doc push enables full matrix including bundled Windows Node 22.22.2", () => {
  const res = classifyCiRisk(["src/lib/zed-parser.js"], {
    eventName: "push",
    ref: "refs/heads/main",
  });
  assert.equal(res.profile, "full");
  assert.equal(res.matrix.runWindowsPackage, true);
  assert.equal(res.matrix.runWindowsBundledNode, true);

  const docsMain = classifyCiRisk(["README.md"], {
    eventName: "push",
    ref: "refs/heads/main",
  });
  assert.equal(docsMain.profile, "docs-only");
  assert.equal(docsMain.matrix.runDocsGate, true);
  assert.equal(docsMain.matrix.runWindowsBundledNode, false);
});

test("detection failures or unknown files fail safe to full profile", () => {
  const failed = classifyCiRisk([], { detectionFailed: true, eventName: "pull_request" });
  assert.equal(failed.profile, "full");
  assert.equal(failed.matrix.runWindowsPackage, true);

  const unknown = classifyCiRisk(["Dockerfile.custom"], { eventName: "pull_request" });
  assert.equal(unknown.profile, "full");
  assert.deepEqual(unknown.unknownFiles, ["Dockerfile.custom"]);

  const envFallback = detectChangedFilesFromEnv({ GITHUB_EVENT_NAME: "pull_request" }, {
    execGit: () => { throw new Error("shallow"); },
  });
  assert.equal(envFallback.detectionFailed, true);
});
