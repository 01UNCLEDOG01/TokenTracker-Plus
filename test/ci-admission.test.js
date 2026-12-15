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
