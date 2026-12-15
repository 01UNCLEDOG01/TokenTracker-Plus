#!/usr/bin/env node
"use strict";

/**
 * Verifies a release tag against the repository's accepted commit SHA,
 * version metadata, and (when --require-ci is passed) successful CI status
 * for that exact commit SHA without modifying any git refs.
 *
 * Usage:
 *   node scripts/verify-release-tag.cjs --tag v1.59.0 [--expected-sha <sha>] [--require-ci] [--repo owner/name]
 */
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const ROOT = path.resolve(__dirname, "..");
const DEFAULT_REPO = "01UNCLEDOG01/TokenTracker-Plus";

function parseArgs(argv) {
  const out = {
    tag: null,
    expectedSha: null,
    requireCi: false,
    repo: DEFAULT_REPO,
  };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--tag" && argv[i + 1]) {
      out.tag = argv[++i];
    } else if (argv[i] === "--expected-sha" && argv[i + 1]) {
      out.expectedSha = argv[++i];
    } else if (argv[i] === "--repo" && argv[i + 1]) {
      out.repo = argv[++i];
    } else if (argv[i] === "--require-ci") {
      out.requireCi = true;
    }
  }
  return out;
}

function git(args) {
  return execFileSync("git", args, { cwd: ROOT, encoding: "utf8" }).trim();
}

async function fetchCiRunsForCommit(repo, sha) {
  const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN || "";
  if (typeof fetch === "function") {
    const url = `https://api.github.com/repos/${repo}/actions/workflows/ci.yml/runs?head_sha=${encodeURIComponent(sha)}&per_page=20`;
    const headers = {
      Accept: "application/vnd.github+json",
      "User-Agent": "tokentracker-verify-release-tag",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    };
    const res = await fetch(url, { headers });
    if (res.ok) {
      const data = await res.json();
      return Array.isArray(data.workflow_runs) ? data.workflow_runs : [];
    }
  }
  const raw = execFileSync(
    "gh",
    [
      "run",
      "list",
      "--repo",
      repo,
      "--commit",
      sha,
      "--workflow",
      "ci.yml",
      "--json",
      "databaseId,status,conclusion,headSha,htmlUrl",
    ],
    { cwd: ROOT, encoding: "utf8" },
  );
  return JSON.parse(raw);
}

async function verifyCiSuccessForSha(repo, sha) {
  const runs = await fetchCiRunsForCommit(repo, sha);
  const green = runs.find(
    (r) =>
      String(r.head_sha || r.headSha || "") === sha &&
      r.status === "completed" &&
      r.conclusion === "success",
  );
  if (!green) {
    const summary = runs
      .map((r) => `${r.id || r.databaseId}:${r.status}/${r.conclusion}`)
      .join(", ") || "none";
    throw new Error(`No passing CI workflow (ci.yml) run found for commit ${sha} on ${repo} (found: ${summary})`);
  }
  return {
    runId: green.id || green.databaseId,
    url: green.html_url || green.htmlUrl || null,
    conclusion: green.conclusion,
  };
}

async function verifyReleaseTag({
  tag,
  expectedSha = null,
  requireCi = false,
  repo = DEFAULT_REPO,
} = {}) {
  if (!tag || !/^v\d+\.\d+\.\d+$/.test(tag)) {
    throw new Error(`Invalid or missing --tag (expected vX.Y.Z): ${tag}`);
  }
  const ref = `refs/tags/${tag}`;
  const refType = git(["cat-file", "-t", ref]);
  const tagKind = refType === "tag" ? "annotated" : refType === "commit" ? "lightweight" : refType;
  const targetSha = git(["rev-list", "-n1", ref]);

  if (expectedSha) {
    const resolvedExpected = git(["rev-parse", expectedSha]);
    if (targetSha !== resolvedExpected) {
      throw new Error(`Tag ${tag} points to ${targetSha}, expected ${resolvedExpected}`);
    }
  }

  const pkgRaw = git(["show", `${targetSha}:package.json`]);
  const pkgVersion = JSON.parse(pkgRaw).version;
  const expectedVersion = tag.slice(1);
  if (pkgVersion !== expectedVersion) {
    throw new Error(`Tag ${tag} package.json version (${pkgVersion}) != ${expectedVersion}`);
  }

  const csprojRaw = git(["show", `${targetSha}:TokenTrackerWin/TokenTrackerWin.csproj`]);
  const csprojMatch = csprojRaw.match(/<Version>([^<]+)<\/Version>/);
  const csprojVersion = csprojMatch ? csprojMatch[1].trim() : null;
  if (csprojVersion !== expectedVersion) {
    throw new Error(`Tag ${tag} TokenTrackerWin.csproj version (${csprojVersion}) != ${expectedVersion}`);
  }

  let ci = null;
  if (requireCi) {
    ci = await verifyCiSuccessForSha(repo, targetSha);
  }

  return {
    ok: true,
    tag,
    tagKind,
    targetSha,
    pkgVersion,
    csprojVersion,
    ...(ci ? { ci } : {}),
  };
}

if (require.main === module) {
  (async () => {
    const args = parseArgs(process.argv.slice(2));
    const result = await verifyReleaseTag(args);
    console.log(JSON.stringify(result, null, 2));
  })().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}

module.exports = { verifyReleaseTag, verifyCiSuccessForSha, parseArgs };
