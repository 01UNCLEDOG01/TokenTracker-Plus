#!/usr/bin/env node
"use strict";

const { classifyCodeqlApplicability } = require("./lib/codeql-applicability.cjs");

const ANALYZE_JOB_NAME = "Analyze (javascript-typescript)";
const CODEQL_CHECK_NAME = "CodeQL";
const CODEQL_CHECK_APP = "github-advanced-security";
const DEFAULT_MAX_ATTEMPTS = 40;
const DEFAULT_INTERVAL_MS = 15000;

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function positiveInt(value, fallback) {
  const n = Number.parseInt(String(value ?? ""), 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function newestBy(items, getTimestamp) {
  if (!Array.isArray(items) || items.length === 0) return null;
  return [...items].sort((a, b) => {
    const ta = Date.parse(getTimestamp(a) || "") || 0;
    const tb = Date.parse(getTimestamp(b) || "") || 0;
    if (ta !== tb) return tb - ta;
    return (Number(b?.id) || 0) - (Number(a?.id) || 0);
  })[0];
}

function latestWorkflowRun(runs) {
  return newestBy(runs, (r) => r?.created_at || r?.updated_at);
}

function createGitHubClient({ token, apiUrl = "https://api.github.com", fetchImpl = globalThis.fetch } = {}) {
  if (typeof fetchImpl !== "function") throw new Error("fetch is unavailable in this runtime");
  if (!token) throw new Error("GITHUB_TOKEN is required");
  const base = String(apiUrl || "https://api.github.com").replace(/\/+$/, "");
  return {
    async getJson(apiPath) {
      let res;
      try {
        res = await fetchImpl(`${base}${apiPath}`, {
          headers: {
            Accept: "application/vnd.github+json",
            "User-Agent": "tokentracker-security-admission",
            Authorization: `Bearer ${token}`,
            "X-GitHub-Api-Version": "2022-11-28",
          },
        });
      } catch (err) {
        throw new Error(`GitHub API request failed for ${apiPath}: ${err?.message || err}`);
      }
      if (!res || typeof res.status !== "number") {
        throw new Error(`GitHub API returned an invalid response for ${apiPath}`);
      }
      if (res.status < 200 || res.status >= 300) {
        throw new Error(`GitHub API HTTP ${res.status} for ${apiPath}`);
      }
      try {
        return await res.json();
      } catch (err) {
        throw new Error(`GitHub API returned invalid JSON for ${apiPath}: ${err?.message || err}`);
      }
    },
  };
}

async function fetchPullRequest(client, repo, prNumber) {
  const pr = await client.getJson(`/repos/${repo}/pulls/${prNumber}`);
  if (!pr || typeof pr !== "object") throw new Error("Pull request response missing");
  return pr;
}

async function fetchPullRequestFiles(client, repo, prNumber) {
  const changed = [];
  for (let page = 1; page <= 50; page += 1) {
    const batch = await client.getJson(`/repos/${repo}/pulls/${prNumber}/files?per_page=100&page=${page}`);
    if (!Array.isArray(batch)) throw new Error("Pull request files response is not an array");
    for (const file of batch) {
      if (typeof file?.filename === "string" && file.filename) changed.push(file.filename);
      if (typeof file?.previous_filename === "string" && file.previous_filename) changed.push(file.previous_filename);
    }
    if (batch.length < 100) return changed;
  }
  throw new Error("Pull request files pagination exceeded 50 pages");
}

async function fetchCodeqlRuns(client, repo, expectedSha) {
  const data = await client.getJson(
    `/repos/${repo}/actions/workflows/codeql.yml/runs?head_sha=${encodeURIComponent(expectedSha)}&per_page=100`,
  );
  if (!Array.isArray(data?.workflow_runs)) throw new Error("CodeQL workflow runs response missing workflow_runs");
  return data.workflow_runs.filter(
    (run) => run?.head_sha === expectedSha && run?.event === "pull_request",
  );
}

async function fetchRunJobs(client, repo, runId) {
  const data = await client.getJson(
    `/repos/${repo}/actions/runs/${encodeURIComponent(String(runId))}/jobs?per_page=100`,
  );
  if (!Array.isArray(data?.jobs)) throw new Error(`Jobs response missing for run ${runId}`);
  return data.jobs;
}

async function fetchCommitCheckRuns(client, repo, expectedSha) {
  const data = await client.getJson(
    `/repos/${repo}/commits/${encodeURIComponent(expectedSha)}/check-runs?per_page=100`,
  );
  if (!Array.isArray(data?.check_runs)) throw new Error("Check runs response missing check_runs");
  return data.check_runs;
}

function evaluateSecurityEvidence({ expectedSha, runs, jobsByRun, checkRuns } = {}) {
  if (!expectedSha) return { state: "fail", reason: "missing-expected-sha" };
  const matchingRuns = (Array.isArray(runs) ? runs : []).filter(
    (run) => run?.head_sha === expectedSha && run?.event === "pull_request",
  );
  const workflowRun = latestWorkflowRun(matchingRuns);
  if (!workflowRun) return { state: "pending", reason: "codeql-workflow-missing" };
  if (workflowRun.status !== "completed") {
    return { state: "pending", reason: `codeql-workflow-${workflowRun.status || "unknown"}`, workflowRun };
  }
  if (workflowRun.conclusion !== "success") {
    return { state: "fail", reason: `codeql-workflow-${workflowRun.conclusion || "unknown"}`, workflowRun };
  }

  const jobs = jobsByRun?.[workflowRun.id] ?? jobsByRun?.[String(workflowRun.id)] ?? [];
  const analyzeJob = newestBy(
    (Array.isArray(jobs) ? jobs : []).filter(
      (job) => job?.name === ANALYZE_JOB_NAME && (!job.head_sha || job.head_sha === expectedSha),
    ),
    (job) => job?.started_at || job?.completed_at,
  );
  if (!analyzeJob) return { state: "fail", reason: "analyze-job-missing", workflowRun };
  if (analyzeJob.status !== "completed") {
    return { state: "pending", reason: `analyze-job-${analyzeJob.status || "unknown"}`, workflowRun, analyzeJob };
  }
  if (analyzeJob.conclusion !== "success") {
    return {
      state: "fail",
      reason: `analyze-job-${analyzeJob.conclusion || "unknown"}`,
      workflowRun,
      analyzeJob,
    };
  }

  const checkRun = newestBy(
    (Array.isArray(checkRuns) ? checkRuns : []).filter(
      (check) =>
        check?.head_sha === expectedSha &&
        check?.name === CODEQL_CHECK_NAME &&
        check?.app?.slug === CODEQL_CHECK_APP,
    ),
    (check) => check?.started_at || check?.completed_at,
  );
  if (!checkRun) return { state: "pending", reason: "codeql-check-missing", workflowRun, analyzeJob };
  if (checkRun.status !== "completed") {
    return { state: "pending", reason: `codeql-check-${checkRun.status || "unknown"}`, workflowRun, analyzeJob, checkRun };
  }
  if (checkRun.conclusion !== "success") {
    return {
      state: "fail",
      reason: `codeql-check-${checkRun.conclusion || "unknown"}`,
      workflowRun,
      analyzeJob,
      checkRun,
    };
  }
  return { state: "pass", reason: "codeql-verified", workflowRun, analyzeJob, checkRun };
}

function assertPrMatchesHead(pr, expectedSha, prNumber) {
  if (pr?.state !== "open") {
    throw new Error(`PR #${prNumber} is not open (state=${pr?.state || "missing"})`);
  }
  if (pr?.base?.ref !== "main") {
    throw new Error(`PR #${prNumber} targets ${pr?.base?.ref || "unknown"}, expected main`);
  }
  const actual = pr?.head?.sha;
  if (actual !== expectedSha) {
    throw new Error(`PR #${prNumber} head moved: expected ${expectedSha}, got ${actual || "missing"}`);
  }
}

async function runSecurityAdmission({
  env = process.env,
  fetchJson = null,
  fetchImpl = globalThis.fetch,
  sleepFn = defaultSleep,
  maxAttempts = positiveInt(env.SECURITY_ADMISSION_MAX_ATTEMPTS, DEFAULT_MAX_ATTEMPTS),
  intervalMs = env.SECURITY_ADMISSION_INTERVAL_MS === "0"
    ? 0
    : positiveInt(env.SECURITY_ADMISSION_INTERVAL_MS, DEFAULT_INTERVAL_MS),
} = {}) {
  const repo = String(env.GITHUB_REPOSITORY || "").trim();
  const prNumber = String(env.PR_NUMBER || "").trim();
  const expectedSha = String(env.EXPECTED_HEAD_SHA || "").trim().toLowerCase();
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
    throw new Error("Missing or invalid GITHUB_REPOSITORY (expected owner/repo)");
  }
  if (!/^\d+$/.test(prNumber)) throw new Error("Missing or invalid PR_NUMBER");
  if (!/^[0-9a-f]{40}$/.test(expectedSha)) throw new Error("Missing or invalid EXPECTED_HEAD_SHA");
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) throw new Error("maxAttempts must be a positive integer");
  if (!Number.isFinite(intervalMs) || intervalMs < 0) throw new Error("intervalMs must be non-negative");

  const client = fetchJson
    ? { getJson: fetchJson }
    : createGitHubClient({
        token: env.GITHUB_TOKEN,
        apiUrl: env.GITHUB_API_URL || "https://api.github.com",
        fetchImpl,
      });

  let changedFiles = null;
  let lastPending = "unclassified";
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const pr = await fetchPullRequest(client, repo, prNumber);
    assertPrMatchesHead(pr, expectedSha, prNumber);

    if (changedFiles === null) {
      changedFiles = await fetchPullRequestFiles(client, repo, prNumber);
    }
    const applicability = classifyCodeqlApplicability(changedFiles);
    if (!applicability.applicable) {
      const finalPr = await fetchPullRequest(client, repo, prNumber);
      assertPrMatchesHead(finalPr, expectedSha, prNumber);
      return {
        ok: true,
        mode: "not-applicable",
        reason: applicability.reason,
        sha: expectedSha,
        pr: Number(prNumber),
        attempts: attempt,
        excludedFiles: applicability.excludedFiles,
      };
    }

    const runs = await fetchCodeqlRuns(client, repo, expectedSha);
    const jobsByRun = {};
    const newestRun = latestWorkflowRun(runs);
    if (newestRun && newestRun.status === "completed" && newestRun.conclusion === "success") {
      jobsByRun[newestRun.id] = await fetchRunJobs(client, repo, newestRun.id);
    }
    const checkRuns = await fetchCommitCheckRuns(client, repo, expectedSha);
    const verdict = evaluateSecurityEvidence({ expectedSha, runs, jobsByRun, checkRuns });

    if (verdict.state === "pass") {
      const finalPr = await fetchPullRequest(client, repo, prNumber);
      assertPrMatchesHead(finalPr, expectedSha, prNumber);
      return {
        ok: true,
        mode: "codeql-verified",
        reason: verdict.reason,
        sha: expectedSha,
        pr: Number(prNumber),
        attempts: attempt,
        evidence: {
          workflowRunId: verdict.workflowRun?.id ?? null,
          workflowRunUrl: verdict.workflowRun?.html_url ?? null,
          analyzeJobId: verdict.analyzeJob?.id ?? null,
          analyzeJobConclusion: verdict.analyzeJob?.conclusion ?? null,
          checkRunId: verdict.checkRun?.id ?? null,
          checkRunUrl: verdict.checkRun?.details_url ?? null,
          checkRunConclusion: verdict.checkRun?.conclusion ?? null,
        },
      };
    }
    if (verdict.state === "fail") {
      const details = [
        verdict.reason,
        verdict.workflowRun?.id ? `run=${verdict.workflowRun.id}` : null,
        verdict.analyzeJob?.id ? `analyzeJob=${verdict.analyzeJob.id}` : null,
        verdict.checkRun?.id ? `checkRun=${verdict.checkRun.id}` : null,
      ].filter(Boolean).join(" ");
      throw new Error(`Security admission failed for ${expectedSha}: ${details}`);
    }
    lastPending = verdict.reason;
    if (attempt < maxAttempts) await sleepFn(intervalMs);
  }
  throw new Error(
    `Security admission timed out after ${maxAttempts} attempts for ${expectedSha}: ${lastPending}`,
  );
}

async function main(env = process.env) {
  const verdict = await runSecurityAdmission({ env });
  console.log(`[security-admission] ${JSON.stringify(verdict)}`);
}

module.exports = {
  ANALYZE_JOB_NAME,
  CODEQL_CHECK_NAME,
  CODEQL_CHECK_APP,
  DEFAULT_MAX_ATTEMPTS,
  DEFAULT_INTERVAL_MS,
  latestWorkflowRun,
  createGitHubClient,
  fetchPullRequest,
  fetchPullRequestFiles,
  fetchCodeqlRuns,
  fetchRunJobs,
  fetchCommitCheckRuns,
  evaluateSecurityEvidence,
  assertPrMatchesHead,
  runSecurityAdmission,
  main,
};

if (require.main === module) {
  main().catch((err) => {
    console.error(`[security-admission] ERROR: ${err?.message || err}`);
    process.exitCode = 1;
  });
}

