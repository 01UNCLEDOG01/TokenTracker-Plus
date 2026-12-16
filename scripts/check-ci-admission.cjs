#!/usr/bin/env node
"use strict";

const JOB_ALIAS_TO_CANONICAL = Object.freeze({
  "docs-gate": "docs_gate",
  "ubuntu-dashboard": "ubuntu_dashboard",
  "ubuntu-node-test": "ubuntu_node",
  "windows-node-test": "windows_node",
  "windows-package": "windows_package",
  "windows-bundled-node-test": "windows_bundled_node",
});

function normalizeNeeds(needs = {}) {
  const out = {};
  for (const [key, value] of Object.entries(needs)) {
    const canonical = JOB_ALIAS_TO_CANONICAL[key] || key;
    out[canonical] = value;
  }
  return out;
}

function verifyCiAdmission({
  profile,
  eventName,
  ref = "",
  matrix = {},
  needs = {},
} = {}) {
  const failures = [];
  const isMainPush = eventName === "push" && ref === "refs/heads/main";
  const isTagPush = eventName === "push" && String(ref).startsWith("refs/tags/");
  const isWorkflowDispatch = eventName === "workflow_dispatch";
  const normalizedNeeds = normalizeNeeds(needs);

  const requiredMap = {
    docs_gate: Boolean(matrix.runDocsGate),
    ubuntu_dashboard: Boolean(matrix.runUbuntuDashboard),
    ubuntu_node: Boolean(matrix.runUbuntuNode),
    windows_node: Boolean(matrix.runWindowsNode),
    windows_package: Boolean(matrix.runWindowsPackage),
    windows_bundled_node: Boolean(matrix.runWindowsBundledNode),
  };

  const requireBundledMatrix =
    (isMainPush && profile !== "docs-only") || isTagPush || isWorkflowDispatch;
  if (requireBundledMatrix) {
    for (const key of ["ubuntu_dashboard", "ubuntu_node", "windows_node", "windows_package", "windows_bundled_node"]) {
      if (!requiredMap[key]) {
        failures.push(`full integration (${eventName || "unknown"}) must enable ${key} for profile=${profile}`);
      }
    }
  }

  for (const [jobKey, status] of Object.entries(normalizedNeeds)) {
    const result = status?.result;
    if (result === "failure" || result === "cancelled") {
      failures.push(`job ${jobKey} ended with ${result}`);
      continue;
    }
    if (requiredMap[jobKey] && result !== "success") {
      failures.push(`required job ${jobKey} did not succeed (result=${result || "missing"})`);
    }
  }

  for (const [jobKey, isRequired] of Object.entries(requiredMap)) {
    if (isRequired && !(jobKey in normalizedNeeds)) {
      failures.push(`required job ${jobKey} missing from CI needs context`);
    }
  }

  return {
    ok: failures.length === 0,
    failures,
    profile,
    isMainPush,
    requiredJobs: Object.entries(requiredMap).filter(([, req]) => req).map(([k]) => k),
  };
}

function main() {
  const verdict = verifyCiAdmission({
    profile: process.env.CI_PROFILE || "full",
    eventName: process.env.GITHUB_EVENT_NAME || "",
    ref: process.env.GITHUB_REF || "",
    matrix: {
      runDocsGate: process.env.RUN_DOCS_GATE === "true",
      runUbuntuDashboard: process.env.RUN_UBUNTU_DASHBOARD === "true",
      runUbuntuNode: process.env.RUN_UBUNTU_NODE === "true",
      runWindowsNode: process.env.RUN_WINDOWS_NODE === "true",
      runWindowsPackage: process.env.RUN_WINDOWS_PACKAGE === "true",
      runWindowsBundledNode: process.env.RUN_WINDOWS_BUNDLED_NODE === "true",
    },
    needs: JSON.parse(process.env.CI_NEEDS_JSON || "{}"),
  });

  console.log("[ci-admission]", JSON.stringify(verdict, null, 2));
  if (!verdict.ok) {
    for (const f of verdict.failures) console.error(`  - ${f}`);
    process.exit(1);
  }
}

module.exports = { verifyCiAdmission };

if (require.main === module) main();
