#!/usr/bin/env node
"use strict";

/**
 * Verifies a release tag against:
 *   1. Tag existence & type (annotated / lightweight), resolving targetSha.
 *   2. Actual checked-out HEAD matches targetSha (independent of workflow
 *      trigger ref, so later docs commits on main do not cause false rejects).
 *   3. Optional --expected-sha (accepted release SHA) matches targetSha.
 *   4. package.json and TokenTrackerWin/TokenTrackerWin.csproj versions match tag.
 *   5. When --require-ci is passed: targetSha has a completed green CI run
 *      (ci.yml) whose required jobs all completed with conclusion=success.
 *
 * Usage:
 *   node scripts/verify-release-tag.cjs --tag v1.59.0 [--expected-sha <sha>] [--require-ci] [--repo owner/name]
 */
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const ROOT = path.resolve(__dirname, "..");
const DEFAULT_REPO = "01UNCLEDOG01/TokenTracker-Plus";
const DEFAULT_REQUIRED_CI_JOBS = Object.freeze(["test + validate + build", "Windows build"]);
const DEFAULT_REQUIRED_CI_STEPS = Object.freeze({
  "test + validate + build": Object.freeze(["Test dashboard surfaces", "Test and validate"]),
  "Windows build": Object.freeze([
    "Test Windows updater",
    "Test suite on Windows",
    "Bundle and verify Windows review package",
    "Test suite with the bundled Windows Node runtime",
  ]),
});

function parseArgs(argv) {
  const out = {
    tag: null,
    expectedSha: null,
    requireCi: false,
    repo: DEFAULT_REPO,
    requiredJobs: [...DEFAULT_REQUIRED_CI_JOBS],
  };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--tag" && argv[i + 1]) {
      out.tag = argv[++i];
    } else if (argv[i] === "--expected-sha" && argv[i + 1]) {
      out.expectedSha = argv[++i];
    } else if (argv[i] === "--repo" && argv[i + 1]) {
      out.repo = argv[++i];
    } else if (argv[i] === "--required-jobs" && argv[i + 1]) {
      out.requiredJobs = argv[++i].split(",").map((s) => s.trim()).filter(Boolean);
    } else if (argv[i] === "--require-ci") {
      out.requireCi = true;
    }
  }
  return out;
}

function defaultGit(args, cwd = ROOT) {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

async function defaultFetchJson(url, token) {
  if (typeof fetch !== "function") return null;
  const headers = {
    Accept: "application/vnd.github+json",
    "User-Agent": "tokentracker-verify-release-tag",
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };
  const res = await fetch(url, { headers });
  if (!res.ok) return null;
  return res.json();
}

async function fetchCiRunsForCommit(repo, sha, deps = {}) {
  const token = deps.token ?? (process.env.GH_TOKEN || process.env.GITHUB_TOKEN || "");
  const fetchJson = deps.fetchJson || defaultFetchJson;
  const apiRes = await fetchJson(
    `https://api.github.com/repos/${repo}/actions/workflows/ci.yml/runs?head_sha=${encodeURIComponent(sha)}&per_page=20`,
    token,
  );
  if (apiRes && Array.isArray(apiRes.workflow_runs)) {
    return apiRes.workflow_runs;
  }
  const execGh = deps.execGh || ((args) => execFileSync("gh", args, { cwd: ROOT, encoding: "utf8" }));
  const raw = execGh([
    "run",
    "list",
    "--repo",
    repo,
    "--commit",
    sha,
    "--workflow",
    "ci.yml",
    "--json",
    "databaseId,status,conclusion,headSha,url",
  ]);
  return JSON.parse(raw);
}

async function fetchJobsForRun(repo, runId, deps = {}) {
  const token = deps.token ?? (process.env.GH_TOKEN || process.env.GITHUB_TOKEN || "");
  const fetchJson = deps.fetchJson || defaultFetchJson;
  const apiRes = await fetchJson(
    `https://api.github.com/repos/${repo}/actions/runs/${encodeURIComponent(String(runId))}/jobs?per_page=50`,
    token,
  );
  if (apiRes && Array.isArray(apiRes.jobs)) {
    return apiRes.jobs;
  }
  const execGh = deps.execGh || ((args) => execFileSync("gh", args, { cwd: ROOT, encoding: "utf8" }));
  const raw = execGh(["run", "view", String(runId), "--repo", repo, "--json", "jobs"]);
  const parsed = JSON.parse(raw);
  return Array.isArray(parsed.jobs) ? parsed.jobs : [];
}

async function verifyCiSuccessForSha(
  repo,
  sha,
  {
    requiredJobs = DEFAULT_REQUIRED_CI_JOBS,
    requiredSteps = DEFAULT_REQUIRED_CI_STEPS,
    deps = {},
  } = {},
) {
  const runs = await fetchCiRunsForCommit(repo, sha, deps);
  const candidates = runs.filter(
    (r) =>
      String(r.head_sha || r.headSha || "") === sha &&
      r.status === "completed" &&
      r.conclusion === "success",
  );
  if (candidates.length === 0) {
    const summary = runs
      .map((r) => `${r.id || r.databaseId}:${r.status}/${r.conclusion}`)
      .join(", ") || "none";
    throw new Error(`No passing CI workflow (ci.yml) run found for commit ${sha} on ${repo} (found: ${summary})`);
  }

  let lastReason = "";
  for (const run of candidates) {
    const runId = run.id || run.databaseId;
    const jobs = await fetchJobsForRun(repo, runId, deps);
    const missingOrBad = [];
    const matchedJobs = [];
    for (const requiredName of requiredJobs) {
      const job = jobs.find((j) => j.name === requiredName);
      if (!job) {
        missingOrBad.push(`${requiredName}:missing`);
      } else if (job.status !== "completed" || job.conclusion !== "success") {
        missingOrBad.push(`${requiredName}:${job.status}/${job.conclusion}`);
      } else {
        const expectedSteps = Array.isArray(requiredSteps?.[requiredName]) ? requiredSteps[requiredName] : [];
        const steps = Array.isArray(job.steps) ? job.steps : [];
        const verifiedSteps = [];
        for (const stepName of expectedSteps) {
          const step = steps.find((s) => s.name === stepName);
          if (!step) {
            missingOrBad.push(`${requiredName} -> ${stepName}:missing`);
          } else if (step.status !== "completed" || step.conclusion !== "success") {
            missingOrBad.push(`${requiredName} -> ${stepName}:${step.status}/${step.conclusion}`);
          } else {
            verifiedSteps.push(step.name);
          }
        }
        if (missingOrBad.length === 0) {
          matchedJobs.push({ name: job.name, conclusion: job.conclusion, steps: verifiedSteps });
        }
      }
    }
    if (missingOrBad.length === 0) {
      return {
        runId,
        url: run.html_url || run.url || run.htmlUrl || null,
        conclusion: run.conclusion,
        jobs: matchedJobs,
      };
    }
    lastReason = `run ${runId} missing/failing required jobs or steps (${missingOrBad.join(", ")})`;
  }

  throw new Error(`CI workflow (ci.yml) on ${sha} did not pass all required jobs/steps: ${lastReason}`);
}

async function verifyReleaseTag({
  tag,
  expectedSha = null,
  requireCi = false,
  repo = DEFAULT_REPO,
  requiredJobs = DEFAULT_REQUIRED_CI_JOBS,
  requiredSteps = DEFAULT_REQUIRED_CI_STEPS,
  deps = {},
} = {}) {
  if (!tag || !/^v\d+\.\d+\.\d+$/.test(tag)) {
    throw new Error(`Invalid or missing --tag (expected vX.Y.Z): ${tag}`);
  }
  const git = deps.git || defaultGit;
  const ref = `refs/tags/${tag}`;
  const refType = git(["cat-file", "-t", ref]);
  const tagKind = refType === "tag" ? "annotated" : refType === "commit" ? "lightweight" : refType;
  const targetSha = git(["rev-list", "-n1", ref]);
  const checkoutHead = git(["rev-parse", "HEAD"]);

  if (checkoutHead !== targetSha) {
    throw new Error(`Checked-out HEAD (${checkoutHead}) does not match tag ${tag} target (${targetSha})`);
  }

  let acceptedSha = targetSha;
  if (expectedSha && String(expectedSha).trim()) {
    const resolvedExpected = git(["rev-parse", String(expectedSha).trim()]);
    if (targetSha !== resolvedExpected) {
      throw new Error(`Tag ${tag} points to ${targetSha}, expected accepted SHA ${resolvedExpected}`);
    }
    acceptedSha = resolvedExpected;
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
    ci = await verifyCiSuccessForSha(repo, targetSha, { requiredJobs, requiredSteps, deps });
  }

  return {
    ok: true,
    tag,
    tagKind,
    targetSha,
    checkoutHead,
    acceptedSha,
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

module.exports = {
  DEFAULT_REQUIRED_CI_JOBS,
  DEFAULT_REQUIRED_CI_STEPS,
  verifyReleaseTag,
  verifyCiSuccessForSha,
  parseArgs,
};
