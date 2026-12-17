#!/usr/bin/env node
"use strict";

const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { classifyCiRisk } = require("./lib/ci-risk.cjs");

const ROOT = path.resolve(__dirname, "..");
const ZERO_SHA = /^0+$/;
const E3B_BASELINE_PATTERNS = [
  /^src\/lib\/ark-(?:coding-plan|agent-plan)-limits\.js$/,
  /^src\/lib\/ark-plan-limits-shared\.js$/,
  /^test\/ark-(?:coding-plan-limits|agent-plan-limits|plan-limits-e3b-parity)\.test\.js$/,
  /^\.github\/workflows\/ci\.yml$/,
];

function shouldRunE3bBaseline(changedFiles, decision) {
  if (!decision?.matrix?.runUbuntuNode) return false;
  if (!Array.isArray(changedFiles) || changedFiles.length === 0) {
    return decision.profile === "full" || decision.profile === "core-high-risk";
  }
  return changedFiles.some((file) => {
    const normalized = String(file || "").trim().replace(/\\/g, "/").replace(/^\.\//, "");
    return E3B_BASELINE_PATTERNS.some((re) => re.test(normalized));
  });
}

const E3D_BASELINE_PATTERNS = [
  /^src\/lib\/local-api(?:\.js|\/)/,
  /^test\/local-api-e3d-behavioral-parity\.test\.js$/,
  /^test\/account-usage-dedup\.test\.js$/,
  /^\.github\/workflows\/ci\.yml$/,
];

function shouldRunE3dBaseline(changedFiles, decision) {
  if (!decision?.matrix?.runUbuntuNode) return false;
  if (!Array.isArray(changedFiles) || changedFiles.length === 0) {
    return decision.profile === "full" || decision.profile === "core-high-risk";
  }
  return changedFiles.some((file) => {
    const normalized = String(file || "").trim().replace(/\\/g, "/").replace(/^\.\//, "");
    return E3D_BASELINE_PATTERNS.some((re) => re.test(normalized));
  });
}

function detectChangedFilesFromEnv(env = process.env, deps = {}) {
  const eventName = env.GITHUB_EVENT_NAME || "";
  const ref = env.GITHUB_REF || "";
  const eventPath = env.GITHUB_EVENT_PATH;
  const cwd = deps.cwd || ROOT;
  const execGit = deps.execGit || ((args) => execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }));
  const fetchPrFiles = deps.fetchPrFiles || null;

  let payload = {};
  if (eventPath && fs.existsSync(eventPath)) {
    try {
      payload = JSON.parse(fs.readFileSync(eventPath, "utf8"));
    } catch {
      return { changedFiles: null, detectionFailed: true, reason: "invalid_event_payload", eventName, ref, labels: [] };
    }
  }

  const labels = Array.isArray(payload?.pull_request?.labels)
    ? payload.pull_request.labels.map((l) => l?.name).filter(Boolean)
    : [];

  if (eventName === "pull_request") {
    const baseSha = payload?.pull_request?.base?.sha;
    const headSha = payload?.pull_request?.head?.sha || "HEAD";
    if (baseSha) {
      try {
        const raw = execGit(["diff", "--name-only", `${baseSha}...${headSha}`]);
        const changedFiles = raw.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
        return { changedFiles, detectionFailed: false, reason: "git_diff_pr", eventName, ref, labels };
      } catch {
        // Fall through to gh pr view / API or conservative fallback.
      }
    }
    if (fetchPrFiles && payload?.pull_request?.number) {
      try {
        const apiFiles = fetchPrFiles(payload.pull_request.number);
        if (Array.isArray(apiFiles)) {
          return { changedFiles: apiFiles, detectionFailed: false, reason: "pr_files_api", eventName, ref, labels };
        }
      } catch {
        // Conservative fallback below.
      }
    }
    return { changedFiles: null, detectionFailed: true, reason: "pr_diff_unavailable", eventName, ref, labels };
  }

  if (eventName === "push") {
    const before = payload?.before;
    const after = payload?.after || env.GITHUB_SHA || "HEAD";
    if (!before || ZERO_SHA.test(before)) {
      return { changedFiles: null, detectionFailed: true, reason: "initial_or_forced_push", eventName, ref, labels };
    }
    try {
      const raw = execGit(["diff", "--name-only", `${before}..${after}`]);
      const changedFiles = raw.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      return { changedFiles, detectionFailed: false, reason: "git_diff_push", eventName, ref, labels };
    } catch {
      return { changedFiles: null, detectionFailed: true, reason: "push_diff_unavailable", eventName, ref, labels };
    }
  }

  if (eventName === "workflow_dispatch") {
    return { changedFiles: null, detectionFailed: false, reason: "workflow_dispatch_full", eventName, ref, labels };
  }

  return { changedFiles: null, detectionFailed: true, reason: `unsupported_event_${eventName || "unknown"}`, eventName, ref, labels };
}

function writeGithubOutput(outputPath, map) {
  if (!outputPath) return;
  const lines = Object.entries(map).map(([k, v]) => `${k}=${String(v)}`);
  fs.appendFileSync(outputPath, `${lines.join("\n")}\n`, "utf8");
}

function main() {
  const detection = detectChangedFilesFromEnv(process.env, {
    fetchPrFiles: (prNumber) => {
      const repo = process.env.GITHUB_REPOSITORY;
      if (!repo) throw new Error("missing GITHUB_REPOSITORY");
      const raw = execFileSync("gh", ["api", "--paginate", `repos/${repo}/pulls/${prNumber}/files`, "--jq", ".[].filename"], {
        cwd: ROOT,
        encoding: "utf8",
      });
      return raw.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    },
  });

  const decision = classifyCiRisk(detection.changedFiles, {
    eventName: detection.eventName,
    ref: detection.ref,
    detectionFailed: detection.detectionFailed,
    labels: detection.labels,
  });

  const outputs = {
    profile: decision.profile,
    is_docs_only: decision.isDocsOnly,
    detection_failed: decision.detectionFailed,
    run_docs_gate: decision.matrix.runDocsGate,
    run_ubuntu_dashboard: decision.matrix.runUbuntuDashboard,
    run_ubuntu_node: decision.matrix.runUbuntuNode,
    run_windows_node: decision.matrix.runWindowsNode,
    run_windows_package: decision.matrix.runWindowsPackage,
    run_windows_bundled_node: decision.matrix.runWindowsBundledNode,
    shard_count: decision.matrix.shardCount,
    has_macos_changes: decision.hasMacosChanges,
    run_e3b_baseline: shouldRunE3bBaseline(detection.changedFiles, decision),
    run_e3d_baseline: shouldRunE3dBaseline(detection.changedFiles, decision),
  };

  writeGithubOutput(process.env.GITHUB_OUTPUT, outputs);
  console.log("[ci-detect-changes]", JSON.stringify({
    reason: detection.reason,
    ...decision,
  }, null, 2));
}

module.exports = {
  detectChangedFilesFromEnv,
  shouldRunE3bBaseline,
  shouldRunE3dBaseline,
};

if (require.main === module) main();
