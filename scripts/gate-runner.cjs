#!/usr/bin/env node
"use strict";

const { execFileSync, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { classifyCiRisk, isDocsPath } = require("./lib/ci-risk.cjs");

const ROOT = path.resolve(__dirname, "..");

const HIGH_RISK_PATH_PATTERNS = [
  /^src\/lib\/(rollout|local-api|badge-thresholds|sqlite-reader|pricing|cost|cloud-.*|insforge-.*|supabase-.*|backup|usage-limits).*\.js$/,
  /^src\/commands\/(sync|serve|init)\.js$/,
  /^supabase\//,
  /^supabase-candidates\//,
  /^migrations\//,
  /^scripts\/self-host\//,
  /^scripts\/verify-release-tag\.cjs$/,
  /^\.github\/workflows\/release-windows\.yml$/,
];

function normalizeChangedPath(p) {
  return String(p || "").trim().replace(/\\/g, "/").replace(/^\.\//, "");
}

function classifyRiskPaths(changedFiles = []) {
  const files = [...new Set(changedFiles.map(normalizeChangedPath).filter(Boolean))];
  const remoteRisk = classifyCiRisk(files, { eventName: "pull_request" });
  const domains = new Set();

  for (const file of files) {
    if (/^(src|bin|test)\//.test(file) || file === "package.json" || file === "package-lock.json") {
      domains.add("cli");
    }
    if (/^dashboard\//.test(file)) {
      domains.add("dashboard");
    }
    if (/^(supabase|supabase-candidates|migrations|scripts\/supabase|scripts\/self-host)\//.test(file) || /\.sql$/i.test(file)) {
      domains.add("supabase");
    }
    if (/^TokenTrackerWin\//.test(file) || file === "windows-package-manifest.json") {
      domains.add("windows");
    }
    if (/^TokenTrackerMac\//.test(file)) {
      domains.add("macos");
    }
    if (/^scripts\//.test(file)) {
      domains.add("scripts");
    }
    if (/^\.github\//.test(file)) {
      domains.add("ci");
    }
    if (isDocsPath(file)) {
      domains.add("docs");
    }
  }

  return {
    files,
    domains: [...domains].sort(),
    highRisk: remoteRisk.highRiskFiles.length > 0 || remoteRisk.profile === "core-high-risk" || remoteRisk.profile === "full",
    highRiskFiles: remoteRisk.highRiskFiles,
    isDocsOnly: remoteRisk.isDocsOnly,
    remoteProfile: remoteRisk.profile,
  };
}

function detectChangedFiles({ root = ROOT, baseRef = null } = {}) {
  const out = new Set();
  const runGit = (args) => {
    try {
      return execFileSync("git", args, { cwd: root, encoding: "utf8" });
    } catch {
      return "";
    }
  };
  const statusOut = runGit(["status", "--porcelain"]);
  for (const line of statusOut.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const raw = line.slice(3).trim();
    const arrow = raw.indexOf(" -> ");
    out.add(arrow >= 0 ? raw.slice(arrow + 4) : raw);
  }
  if (baseRef) {
    const diffOut = runGit(["diff", "--name-only", `${baseRef}...HEAD`]);
    for (const line of diffOut.split(/\r?\n/)) {
      if (line.trim()) out.add(line.trim());
    }
  }
  return [...out];
}

function buildStepsForTier(
  tier,
  {
    changedFiles = null,
    platform = process.platform,
    bundledNodePath = path.join(ROOT, "TokenTrackerWin", "publish", "EmbeddedServer", "node.exe"),
    windowsPublishDir = path.join(ROOT, "TokenTrackerWin", "publish"),
    hasEmbeddedNode = fs.existsSync(bundledNodePath),
    hasWindowsPublish = fs.existsSync(windowsPublishDir),
    tag = process.env.RELEASE_TAG || null,
  } = {},
) {
  const npmCmd = platform === "win32" ? "npm.cmd" : "npm";
  const npxCmd = platform === "win32" ? "npx.cmd" : "npx";
  const risk = Array.isArray(changedFiles) ? classifyRiskPaths(changedFiles) : null;

  const candidateCore = [
    { id: "edge-generated", label: "Check Edge Functions generated tree", cmd: npmCmd, args: ["run", "check:edge-generated"] },
    { id: "migrations-generated", label: "Check Supabase migrations generated tree", cmd: npmCmd, args: ["run", "check:migrations-generated"] },
    { id: "validate-fast", label: "Run 11 fast validators", cmd: process.execPath, args: ["scripts/validate-fast.cjs"] },
    { id: "dashboard-typecheck", label: "Dashboard TypeScript typecheck", cmd: npmCmd, args: ["--prefix", "dashboard", "run", "typecheck"] },
    { id: "dashboard-lint", label: "Dashboard ESLint", cmd: npmCmd, args: ["--prefix", "dashboard", "run", "lint"] },
    { id: "dashboard-build", label: "Build dashboard", cmd: npmCmd, args: ["run", "dashboard:build"] },
    { id: "validate-dist", label: "Verify built dashboard assets", cmd: process.execPath, args: ["scripts/validate-dist-assets.cjs", "dashboard/dist"] },
    { id: "dashboard-vitest", label: "Full dashboard Vitest suite", cmd: npmCmd, args: ["--prefix", "dashboard", "test"] },
    { id: "node-full-test", label: "Full Node test suite", cmd: npmCmd, args: ["test"] },
  ];

  if (tier === "daily") {
    if (risk && risk.isDocsOnly) {
      return {
        tier,
        risk,
        steps: [
          { id: "validate-readme", label: "README facts gate", cmd: process.execPath, args: ["scripts/validate-readme-stats.cjs"] },
          { id: "validate-docs", label: "Doc facts gate", cmd: process.execPath, args: ["scripts/validate-doc-facts.cjs"] },
          { id: "validate-retros", label: "Retrospective structure gate", cmd: process.execPath, args: ["scripts/validate-retros.cjs"] },
          { id: "validate-versions", label: "Version alignment gate", cmd: process.execPath, args: ["scripts/validate-versions.cjs"] },
          {
            id: "validate-about-local",
            label: "Local About surface gate",
            cmd: process.execPath,
            args: ["scripts/validate-about-gate.cjs", "--offline"],
          },
        ],
      };
    }

    const steps = [
      {
        id: "validate-fast",
        label: "Run 11 fast validators (local About)",
        cmd: process.execPath,
        args: ["scripts/validate-fast.cjs"],
        env: { TOKENTRACKER_ABOUT_OFFLINE: "1" },
      },
    ];

    const needSupabase = !risk || risk.domains.includes("supabase") || risk.domains.includes("scripts") || risk.domains.includes("ci");
    const needCli = !risk || risk.domains.includes("cli") || risk.domains.includes("scripts") || risk.domains.includes("supabase") || risk.domains.includes("ci") || risk.domains.includes("windows") || risk.domains.includes("macos");
    const needDashboard = !risk || risk.domains.includes("dashboard") || risk.domains.includes("scripts") || risk.domains.includes("ci") || risk.domains.includes("macos");
    const needWindows = platform === "win32" && (!risk || risk.domains.includes("windows") || risk.domains.includes("ci"));

    if (needSupabase) {
      steps.push(
        { id: "edge-generated", label: "Check Edge Functions generated tree", cmd: npmCmd, args: ["run", "check:edge-generated"] },
        { id: "migrations-generated", label: "Check Supabase migrations generated tree", cmd: npmCmd, args: ["run", "check:migrations-generated"] },
      );
    }
    if (needDashboard) {
      steps.push(
        { id: "dashboard-typecheck", label: "Dashboard TypeScript typecheck", cmd: npmCmd, args: ["--prefix", "dashboard", "run", "typecheck"] },
        { id: "dashboard-lint", label: "Dashboard ESLint", cmd: npmCmd, args: ["--prefix", "dashboard", "run", "lint"] },
        { id: "dashboard-vitest", label: "Dashboard Vitest suite", cmd: npmCmd, args: ["--prefix", "dashboard", "test"] },
      );
    }
    if (needCli) {
      if (risk?.highRisk) {
        steps.push({ id: "node-full-test", label: "High-risk change: full Node test suite", cmd: npmCmd, args: ["test"] });
      } else {
        steps.push({ id: "node-fast-test", label: "Fast Node CLI suite", cmd: npmCmd, args: ["run", "test:fast"] });
      }
    }
    if (needWindows) {
      steps.push({
        id: "dotnet-test",
        label: "Windows updater dotnet tests",
        cmd: "dotnet",
        args: ["test", "TokenTrackerWin.Tests/TokenTrackerWin.Tests.csproj", "--configuration", "Release"],
      });
    }
    return { tier, risk, steps };
  }

  if (tier === "candidate") {
    return { tier, risk, steps: candidateCore };
  }

  if (tier === "main") {
    const steps = [...candidateCore];
    if (platform === "win32") {
      steps.push({
        id: "dotnet-test",
        label: "Windows updater dotnet tests",
        cmd: "dotnet",
        args: ["test", "TokenTrackerWin.Tests/TokenTrackerWin.Tests.csproj", "--configuration", "Release"],
      });
      if (hasWindowsPublish) {
        steps.push({
          id: "verify-windows-package",
          label: "Verify Windows publish manifest",
          cmd: process.execPath,
          args: ["scripts/verify-windows-package.cjs", windowsPublishDir, "windows-package-manifest.json"],
        });
      } else {
        steps.push({
          id: "verify-windows-package",
          label: "Verify Windows publish manifest (fail closed when publish dir missing)",
          cmd: process.execPath,
          args: ["-e", `throw new Error("Missing required Windows publish artifact dir: ${windowsPublishDir.replace(/\\/g, "\\\\")}")`],
        });
      }
      if (hasEmbeddedNode) {
        steps.push({
          id: "bundled-node-test",
          label: "Full suite under bundled Windows Node runtime",
          cmd: bundledNodePath,
          args: ["--test", "--test-timeout=120000", "--test-concurrency=4", "test/*.test.js"],
        });
      } else {
        steps.push({
          id: "bundled-node-test",
          label: "Full suite under bundled Windows Node runtime (fail closed when runtime missing)",
          cmd: process.execPath,
          args: ["-e", `throw new Error("Missing required bundled Windows Node runtime: ${bundledNodePath.replace(/\\/g, "\\\\")}")`],
        });
      }
    }
    return { tier, risk, steps };
  }

  if (tier === "release") {
    const steps = [...buildStepsForTier("main", { changedFiles, platform, bundledNodePath, windowsPublishDir, hasEmbeddedNode, hasWindowsPublish, tag }).steps];
    const tagArgs = ["scripts/verify-release-tag.cjs", "--require-ci"];
    if (tag) tagArgs.push("--tag", tag);
    steps.push(
      { id: "verify-release-tag", label: "Verify release tag and step-level CI evidence", cmd: process.execPath, args: tagArgs },
    );
    return { tier, risk, steps };
  }

  throw new Error(`Unknown gate tier: ${tier} (expected daily | candidate | main | release)`);
}

function parseCliArgs(argv) {
  const tier = argv.find((a) => !a.startsWith("-")) || "daily";
  const dryRun = argv.includes("--dry-run");
  const changed = argv.includes("--changed");
  const baseIdx = argv.indexOf("--base");
  const baseRef = baseIdx >= 0 ? argv[baseIdx + 1] : null;
  const tagIdx = argv.indexOf("--tag");
  const tag = tagIdx >= 0 ? argv[tagIdx + 1] : null;
  return { tier, dryRun, changed, baseRef, tag };
}

function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  const changedFiles = opts.changed || opts.baseRef
    ? detectChangedFiles({ root: ROOT, baseRef: opts.baseRef })
    : null;
  const plan = buildStepsForTier(opts.tier, {
    changedFiles,
    ...(opts.tag ? { tag: opts.tag } : {}),
  });

  console.log(`[GATE] tier=${plan.tier}${plan.risk ? ` domains=[${plan.risk.domains.join(",")}] highRisk=${plan.risk.highRisk} docsOnly=${plan.risk.isDocsOnly}` : ""}`);
  for (const step of plan.steps) {
    console.log(`  - ${step.id}: ${step.cmd} ${step.args.join(" ")}`);
  }

  if (opts.dryRun) return;

  for (const step of plan.steps) {
    const started = Date.now();
    const res = spawnSync(step.cmd, step.args, {
      cwd: ROOT,
      stdio: "inherit",
      env: step.env ? { ...process.env, ...step.env } : process.env,
      shell: process.platform === "win32" && /\.(cmd|bat)$/i.test(step.cmd),
    });
    const secs = ((Date.now() - started) / 1000).toFixed(2);
    if (res.error || res.status !== 0) {
      console.error(`[GATE] FAILED at ${step.id} (${secs}s): ${res.error ? res.error.message : `exit ${res.status}`}`);
      process.exit(res.status || 1);
    }
    console.log(`[GATE] ${step.id} ok (${secs}s)`);
  }
  console.log(`[GATE] tier=${plan.tier} PASSED (${plan.steps.length} checks).`);
}

module.exports = {
  HIGH_RISK_PATH_PATTERNS,
  classifyRiskPaths,
  buildStepsForTier,
};

if (require.main === module) main();
