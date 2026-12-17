"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { classifyCiRisk } = require("../scripts/lib/ci-risk.cjs");
const { detectChangedFilesFromEnv, shouldRunE3bBaseline, shouldRunE3dBaseline } = require("../scripts/ci-detect-changes.cjs");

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

test("docs-only whitelist rejects non-doc files inside docs/ or archive/", () => {
  for (const dangerous of ["docs/helper.js", "docs/pipeline.yml", "docs/data.json", "archive/seed.sql", "archive/tool.cjs"]) {
    const res = classifyCiRisk([dangerous], { eventName: "pull_request" });
    assert.equal(res.isDocsOnly, false, `${dangerous} must not be docs-only`);
    assert.ok(["full", "core-high-risk"].includes(res.profile), `${dangerous} unexpected profile=${res.profile}`);
    assert.equal(res.matrix.runUbuntuNode, true, `${dangerous} must run Ubuntu Node`);
    assert.equal(res.matrix.runWindowsNode, true, `${dangerous} must run Windows Node`);
  }
});

test("workflow_dispatch, tag push, and windows-full-test label consistently enable bundled Windows Node", () => {
  const dispatch = classifyCiRisk(null, { eventName: "workflow_dispatch", ref: "refs/heads/main" });
  assert.equal(dispatch.profile, "full");
  assert.equal(dispatch.matrix.runWindowsPackage, true);
  assert.equal(dispatch.matrix.runWindowsBundledNode, true);

  const tagPush = classifyCiRisk(null, { eventName: "push", ref: "refs/tags/v1.60.0", detectionFailed: true });
  assert.equal(tagPush.profile, "full");
  assert.equal(tagPush.matrix.runWindowsPackage, true);
  assert.equal(tagPush.matrix.runWindowsBundledNode, true);

  const labelCli = classifyCiRisk(["src/lib/zed-parser.js"], {
    eventName: "pull_request",
    labels: ["windows-full-test"],
  });
  assert.equal(labelCli.profile, "full");
  assert.equal(labelCli.matrix.runWindowsPackage, true);
  assert.equal(labelCli.matrix.runWindowsBundledNode, true);

  const labelDocs = classifyCiRisk(["README.md"], {
    eventName: "pull_request",
    labels: ["windows-full-test"],
  });
  assert.equal(labelDocs.isDocsOnly, false);
  assert.equal(labelDocs.profile, "full");
  assert.equal(labelDocs.matrix.runWindowsBundledNode, true);
});


test("E3-B mandatory baseline gate runs only for Ark/CI changes on Node matrix", () => {
  const arkDecision = classifyCiRisk(["src/lib/ark-coding-plan-limits.js"], { eventName: "pull_request" });
  assert.equal(shouldRunE3bBaseline(["src/lib/ark-coding-plan-limits.js"], arkDecision), true);
  assert.equal(shouldRunE3bBaseline(["src/lib/ark-plan-limits-shared.js"], arkDecision), true);
  assert.equal(shouldRunE3bBaseline(["test/ark-plan-limits-e3b-parity.test.js"], arkDecision), true);
  assert.equal(shouldRunE3bBaseline(["src/lib/zed-parser.js"], arkDecision), false);

  const docsDecision = classifyCiRisk(["README.md"], { eventName: "pull_request" });
  assert.equal(shouldRunE3bBaseline(["README.md"], docsDecision), false);

  const workflowDecision = classifyCiRisk([".github/workflows/ci.yml"], { eventName: "pull_request" });
  assert.equal(shouldRunE3bBaseline([".github/workflows/ci.yml"], workflowDecision), true);

  const failedDecision = classifyCiRisk([], { detectionFailed: true, eventName: "pull_request" });
  assert.equal(shouldRunE3bBaseline(null, failedDecision), true);
});


test("E3-D mandatory baseline gate runs only for local-api/CI changes on Node matrix", () => {
  const apiDecision = classifyCiRisk(["src/lib/local-api.js"], { eventName: "pull_request" });
  assert.equal(shouldRunE3dBaseline(["src/lib/local-api.js"], apiDecision), true);
  assert.equal(shouldRunE3dBaseline(["src/lib/local-api/helpers.js"], apiDecision), true);
  assert.equal(shouldRunE3dBaseline(["test/local-api-e3d-behavioral-parity.test.js"], apiDecision), true);
  assert.equal(shouldRunE3dBaseline(["src/lib/zed-parser.js"], apiDecision), false);
  const docsDecision = classifyCiRisk(["README.md"], { eventName: "pull_request" });
  assert.equal(shouldRunE3dBaseline(["README.md"], docsDecision), false);
  const failedDecision = classifyCiRisk([], { detectionFailed: true, eventName: "pull_request" });
  assert.equal(shouldRunE3dBaseline(null, failedDecision), true);
});
