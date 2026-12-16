"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { verifyCiAdmission } = require("../scripts/check-ci-admission.cjs");

test("verifyCiAdmission accepts full mainline run when all required jobs succeeded", () => {
  const res = verifyCiAdmission({
    profile: "full",
    eventName: "push",
    ref: "refs/heads/main",
    matrix: {
      runDocsGate: false,
      runUbuntuDashboard: true,
      runUbuntuNode: true,
      runWindowsNode: true,
      runWindowsPackage: true,
      runWindowsBundledNode: true,
    },
    needs: {
      docs_gate: { result: "skipped" },
      ubuntu_dashboard: { result: "success" },
      ubuntu_node: { result: "success" },
      windows_node: { result: "success" },
      windows_package: { result: "success" },
      windows_bundled_node: { result: "success" },
    },
  });
  assert.equal(res.ok, true);
});

test("verifyCiAdmission rejects mainline push when bundled Node runtime was skipped", () => {
  const res = verifyCiAdmission({
    profile: "full",
    eventName: "push",
    ref: "refs/heads/main",
    matrix: {
      runDocsGate: false,
      runUbuntuDashboard: true,
      runUbuntuNode: true,
      runWindowsNode: true,
      runWindowsPackage: true,
      runWindowsBundledNode: true,
    },
    needs: {
      docs_gate: { result: "skipped" },
      ubuntu_dashboard: { result: "success" },
      ubuntu_node: { result: "success" },
      windows_node: { result: "success" },
      windows_package: { result: "success" },
      windows_bundled_node: { result: "skipped" },
    },
  });
  assert.equal(res.ok, false);
  assert.ok(res.failures.some((f) => f.includes("windows_bundled_node")));
});

test("verifyCiAdmission accepts docs-only PR when docs_gate succeeded", () => {
  const res = verifyCiAdmission({
    profile: "docs-only",
    eventName: "pull_request",
    matrix: { runDocsGate: true },
    needs: {
      docs_gate: { result: "success" },
      ubuntu_dashboard: { result: "skipped" },
      ubuntu_node: { result: "skipped" },
      windows_node: { result: "skipped" },
      windows_package: { result: "skipped" },
      windows_bundled_node: { result: "skipped" },
    },
  });
  assert.equal(res.ok, true);
});

test("verifyCiAdmission accepts GitHub Actions kebab-case workflow job keys from CI_NEEDS_JSON", () => {
  const res = verifyCiAdmission({
    profile: "full",
    eventName: "pull_request",
    matrix: {
      runDocsGate: false,
      runUbuntuDashboard: true,
      runUbuntuNode: true,
      runWindowsNode: true,
      runWindowsPackage: true,
      runWindowsBundledNode: false,
    },
    needs: {
      detect: { result: "success" },
      "docs-gate": { result: "skipped" },
      "ubuntu-dashboard": { result: "success" },
      "ubuntu-node-test": { result: "success" },
      "windows-package": { result: "success" },
      "windows-node-test": { result: "success" },
      "windows-bundled-node-test": { result: "skipped" },
    },
  });
  assert.equal(res.ok, true);
});

test("verifyCiAdmission enforces bundled Windows Node on tag push and workflow_dispatch", () => {
  const tagMissingBundled = verifyCiAdmission({
    profile: "full",
    eventName: "push",
    ref: "refs/tags/v1.60.0",
    matrix: {
      runDocsGate: false,
      runUbuntuDashboard: true,
      runUbuntuNode: true,
      runWindowsNode: true,
      runWindowsPackage: true,
      runWindowsBundledNode: false,
    },
    needs: {
      "ubuntu-dashboard": { result: "success" },
      "ubuntu-node-test": { result: "success" },
      "windows-node-test": { result: "success" },
      "windows-package": { result: "success" },
      "windows-bundled-node-test": { result: "skipped" },
    },
  });
  assert.equal(tagMissingBundled.ok, false);
  assert.ok(tagMissingBundled.failures.some((f) => f.includes("windows_bundled_node")));
});
