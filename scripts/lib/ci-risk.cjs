"use strict";

const HIGH_RISK_CORE_PATTERNS = [
  /^src\/lib\/(rollout|local-api|badge-thresholds|sqlite-reader|pricing|cost|cloud-.*|insforge-.*|supabase-.*|backup|usage-limits).*\.js$/,
  /^src\/commands\/(sync|serve|init)\.js$/,
  /^package\.json$/,
  /^package-lock\.json$/,
  /^dashboard\/package-lock\.json$/,
  /^windows-package-manifest\.json$/,
];

const DB_MIGRATION_PATTERNS = [
  /^supabase\//,
  /^supabase-candidates\//,
  /^migrations\//,
  /^scripts\/supabase\//,
  /^scripts\/self-host\//,
  /\.sql$/i,
];

const CROSS_MODULE_DASHBOARD_PATTERNS = [
  /^dashboard\/index\.html$/,
  /^dashboard\/vite\.config\./,
  /^dashboard\/tsconfig\.json$/,
  /^dashboard\/src\/content\//,
  /^dashboard\/src\/ui\/achievements\/(badge-catalog|title-registry)\.js$/,
  /^dashboard\/src\/lib\/(limits-providers|activity-heatmap|copy|locale|perks-claims|perks-estimates)/,
  /^dashboard\/src\/data\/perksData\.js$/,
  /^dashboard\/src\/pages\/Pet/,
  /^dashboard\/public\/achievements\//,
];

const DOCS_ONLY_PATTERNS = [
  /\.(?:md|mdx)$/i,
  /^(?:docs|archive)\/.+\.txt$/i,
  /^\.gitignore$/,
  /^LICENSE(?:\.txt|\.md)?$/i,
];

const INFRA_CI_PATTERNS = [
  /^\.github\//,
  /^scripts\/verify-release-tag\.cjs$/,
  /^scripts\/gate-runner\.cjs$/,
  /^scripts\/ci-detect-changes\.cjs$/,
  /^scripts\/check-ci-admission\.cjs$/,
  /^scripts\/test-shard\.cjs$/,
  /^scripts\/validate-.*\.cjs$/,
  /^scripts\/check-edge-generated\.cjs$/,
  /^scripts\/lib\/(ci-risk|product-facts|copy-csv)\.cjs$/,
];

const CLI_LOCAL_ALLOWED_PATTERNS = [
  /^src\//,
  /^bin\//,
  /^test\//,
];

const DASHBOARD_LOCAL_ALLOWED_PATTERNS = [
  /^dashboard\//,
];

function normalizePath(filePath) {
  return String(filePath || "").trim().replace(/\\/g, "/").replace(/^\.\//, "");
}

function isDocsPath(file) {
  return DOCS_ONLY_PATTERNS.some((re) => re.test(file));
}

function classifyCiRisk(
  changedFiles,
  {
    eventName = "pull_request",
    ref = "",
    detectionFailed = false,
    labels = [],
  } = {},
) {
  const isMainPush = eventName === "push" && ref === "refs/heads/main";
  const isTagPush = eventName === "push" && String(ref).startsWith("refs/tags/");
  const isWorkflowDispatch = eventName === "workflow_dispatch";
  const labelSet = new Set((Array.isArray(labels) ? labels : []).map((l) => String(l).toLowerCase()));
  const hasFullLabel = labelSet.has("windows-full-test");
  const forceFull =
    Boolean(detectionFailed) ||
    !Array.isArray(changedFiles) ||
    changedFiles.length === 0 ||
    isWorkflowDispatch ||
    isTagPush ||
    hasFullLabel;

  const files = Array.isArray(changedFiles)
    ? [...new Set(changedFiles.map(normalizePath).filter(Boolean))].sort()
    : [];

  const domains = new Set();
  const highRiskFiles = [];
  const unknownFiles = [];

  for (const file of files) {
    let matchedAny = false;
    if (isDocsPath(file)) {
      domains.add("docs");
      matchedAny = true;
    }
    if (DB_MIGRATION_PATTERNS.some((re) => re.test(file))) {
      domains.add("db-migration");
      highRiskFiles.push(file);
      matchedAny = true;
    }
    if (/^TokenTrackerWin\//.test(file) || file === "windows-package-manifest.json") {
      domains.add("windows");
      highRiskFiles.push(file);
      matchedAny = true;
    }
    if (/^TokenTrackerMac\//.test(file)) {
      domains.add("macos");
      matchedAny = true;
    }
    if (INFRA_CI_PATTERNS.some((re) => re.test(file))) {
      domains.add("infra-ci");
      highRiskFiles.push(file);
      matchedAny = true;
    }
    if (HIGH_RISK_CORE_PATTERNS.some((re) => re.test(file))) {
      domains.add("core-high-risk");
      highRiskFiles.push(file);
      matchedAny = true;
    }
    if (CROSS_MODULE_DASHBOARD_PATTERNS.some((re) => re.test(file))) {
      domains.add("cross-module");
      highRiskFiles.push(file);
      matchedAny = true;
    }
    if (CLI_LOCAL_ALLOWED_PATTERNS.some((re) => re.test(file))) {
      domains.add("cli");
      matchedAny = true;
    }
    if (DASHBOARD_LOCAL_ALLOWED_PATTERNS.some((re) => re.test(file))) {
      domains.add("dashboard");
      matchedAny = true;
    }
    if (/^scripts\//.test(file) && !matchedAny) {
      domains.add("scripts");
      highRiskFiles.push(file);
      matchedAny = true;
    }
    if (!matchedAny) {
      unknownFiles.push(file);
    }
  }

  const isDocsOnly = !forceFull && files.length > 0 && files.every(isDocsPath);
  const hasUnknown = forceFull || unknownFiles.length > 0 || domains.has("scripts");

  let profile;
  if (isDocsOnly) {
    profile = "docs-only";
  } else if (hasUnknown || domains.has("infra-ci") || hasFullLabel) {
    profile = "full";
  } else if (domains.has("windows") || domains.has("macos")) {
    profile = "cross-platform";
  } else if (domains.has("db-migration") || domains.has("core-high-risk")) {
    profile = "core-high-risk";
  } else if (domains.has("cross-module") || (domains.has("cli") && domains.has("dashboard"))) {
    profile = "cross-module";
  } else if (domains.has("dashboard") && !domains.has("cli")) {
    profile = "dashboard-local";
  } else if (domains.has("cli") && !domains.has("dashboard")) {
    profile = "cli-local";
  } else {
    profile = "full";
  }

  // Mainline non-doc pushes always run full verification (including bundled Node).
  if (isMainPush && profile !== "docs-only") {
    profile = "full";
  }

  const runUbuntuDashboard =
    profile === "dashboard-local" ||
    profile === "cross-module" ||
    profile === "core-high-risk" ||
    profile === "cross-platform" ||
    profile === "full";

  const runUbuntuNode =
    profile === "cli-local" ||
    profile === "cross-module" ||
    profile === "core-high-risk" ||
    profile === "cross-platform" ||
    profile === "full";

  // When ubuntu-dashboard does not run (docs-only or cli-local), docs-gate runs validate:fast.
  const runDocsGate = !runUbuntuDashboard;

  const runWindowsNode =
    profile === "cli-local" ||
    profile === "cross-module" ||
    profile === "core-high-risk" ||
    profile === "cross-platform" ||
    profile === "full";

  const runWindowsPackage =
    isMainPush && profile !== "docs-only" ||
    profile === "full" ||
    (profile === "cross-platform" && domains.has("windows")) ||
    files.some((f) => /^dashboard\/src\/pages\/Pet|^dashboard\/vite\.config\.|^package\.json$/.test(f));

  const runWindowsBundledNode =
    ((isMainPush || isTagPush || isWorkflowDispatch) && profile !== "docs-only") ||
    (hasFullLabel && runWindowsPackage);

  const shardCount = runUbuntuNode || runWindowsNode ? 2 : 1;

  return {
    profile,
    isMainPush,
    isDocsOnly,
    detectionFailed: Boolean(detectionFailed),
    hasUnknown,
    domains: [...domains].sort(),
    highRiskFiles: [...new Set(highRiskFiles)].sort(),
    unknownFiles,
    filesCount: files.length,
    hasMacosChanges: domains.has("macos"),
    macosCiNote: domains.has("macos")
      ? "TokenTrackerMac changes detected; CI runs shared CLI/dashboard/contract checks only (no macOS runner for Xcode build)."
      : "",
    matrix: {
      runDocsGate,
      runUbuntuDashboard,
      runUbuntuNode,
      runWindowsNode,
      runWindowsPackage,
      runWindowsBundledNode,
      shardCount,
    },
  };
}

module.exports = {
  HIGH_RISK_CORE_PATTERNS,
  DB_MIGRATION_PATTERNS,
  CROSS_MODULE_DASHBOARD_PATTERNS,
  DOCS_ONLY_PATTERNS,
  INFRA_CI_PATTERNS,
  isDocsPath,
  classifyCiRisk,
};
