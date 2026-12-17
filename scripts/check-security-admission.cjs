#!/usr/bin/env node
"use strict";

const { classifyCodeqlApplicability, normalizeRepoPath } = require("./lib/codeql-applicability.cjs");

const ANALYZE_JOB_NAME = "Analyze (javascript-typescript)";
const CODEQL_CHECK_NAME = "CodeQL";
const CODEQL_CHECK_APP = "github-advanced-security";
const SELF_CHANGE_LABEL = "security-gate-review-approved";
const SECURITY_GATE_SELF_CHANGE_FILES = Object.freeze([
  ".github/workflows/security-admission.yml",
  ".github/workflows/codeql.yml",
  "scripts/check-security-admission.cjs",
  "scripts/lib/codeql-applicability.cjs",
]);
const ASSOCIATION_GRACE_MS = 5 * 60 * 1000;
const DEFAULT_MAX_ATTEMPTS = 40;
const DEFAULT_INTERVAL_MS = 15000;
const DEFAULT_REQUEST_TIMEOUT_MS = 20000;
const MAX_PAGES = 50;

function findSecurityGateSelfChanges(changedFiles) {
  if (!Array.isArray(changedFiles)) return [];
  const gateSet = new Set(SECURITY_GATE_SELF_CHANGE_FILES);
  return [...new Set(changedFiles.map(normalizeRepoPath).filter(Boolean))]
    .filter((file) => gateSet.has(file) || file.startsWith(".github/codeql/"))
    .sort();
}

function pullRequestContextMatches(item, { prNumber, expectedSha, baseSha }) {
  const entries = Array.isArray(item?.pull_requests) ? item.pull_requests : [];
  return entries.some(
    (entry) =>
      Number(entry?.number) === Number(prNumber) &&
      entry?.head?.sha === expectedSha &&
      entry?.base?.ref === "main" &&
      entry?.base?.sha === baseSha,
  );
}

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

function sortRunsNewestFirst(runs) {
  if (!Array.isArray(runs) || runs.length === 0) return [];
  return [...runs].sort((a, b) => {
    const ta = Date.parse(a?.run_started_at || a?.created_at || a?.updated_at || "") || 0;
    const tb = Date.parse(b?.run_started_at || b?.created_at || b?.updated_at || "") || 0;
    if (ta !== tb) return tb - ta;
    return (Number(b?.id) || 0) - (Number(a?.id) || 0);
  });
}

function latestWorkflowRun(runs) {
  return sortRunsNewestFirst(runs)[0] || null;
}

function findPriorRunWithCheck(runs, jobsByRun, newestRun, { prNumber, expectedSha, baseSha, checkStart }) {
  const olderSuccessfulRuns = sortRunsNewestFirst(
    (Array.isArray(runs) ? runs : []).filter(
      (run) =>
        run &&
        run.id !== newestRun?.id &&
        run.head_sha === expectedSha &&
        run.event === "pull_request" &&
        run.status === "completed" &&
        run.conclusion === "success" &&
        pullRequestContextMatches(run, { prNumber, expectedSha, baseSha }),
    ),
  );
  for (const run of olderSuccessfulRuns) {
    const jobs = jobsByRun?.[run.id] ?? jobsByRun?.[String(run.id)] ?? [];
    const analyzeJob = newestBy(
      (Array.isArray(jobs) ? jobs : []).filter(
        (job) =>
          job?.name === ANALYZE_JOB_NAME &&
          job.head_sha === expectedSha &&
          Number(job.run_id) === Number(run.id),
      ),
      (job) => job?.started_at || job?.completed_at,
    );
    if (!analyzeJob || analyzeJob.status !== "completed" || analyzeJob.conclusion !== "success") continue;
    const start = Date.parse(analyzeJob.started_at || "");
    const end = Date.parse(analyzeJob.completed_at || "");
    if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) continue;
    if (checkStart >= start && checkStart <= end + ASSOCIATION_GRACE_MS) {
      return { workflowRun: run, analyzeJob };
    }
  }
  return null;
}

function createGitHubClient({
  token,
  apiUrl = "https://api.github.com",
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
} = {}) {
  if (typeof fetchImpl !== "function") throw new Error("fetch is unavailable in this runtime");
  if (!token) throw new Error("GITHUB_TOKEN is required");
  const base = String(apiUrl || "https://api.github.com").replace(/\/+$/, "");
  return {
    async getJson(apiPath) {
      let res;
      const controller = typeof AbortController === "function" ? new AbortController() : null;
      const timer = controller
        ? setTimeout(() => controller.abort(), timeoutMs)
        : null;
      try {
        res = await fetchImpl(`${base}${apiPath}`, {
          headers: {
            Accept: "application/vnd.github+json",
            "User-Agent": "tokentracker-security-admission",
            Authorization: `Bearer ${token}`,
            "X-GitHub-Api-Version": "2022-11-28",
          },
          ...(controller ? { signal: controller.signal } : {}),
        });
      } catch (err) {
        if (controller?.signal?.aborted) {
          throw new Error(`GitHub API request timed out after ${timeoutMs}ms for ${apiPath}`);
        }
        throw new Error(`GitHub API request failed for ${apiPath}: ${err?.message || err}`);
      } finally {
        if (timer) clearTimeout(timer);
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

async function fetchMainHead(client, repo) {
  const data = await client.getJson(`/repos/${repo}/git/ref/heads/main`);
  const sha = String(data?.object?.sha || "").toLowerCase();
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error("main branch ref SHA is missing");
  return sha;
}

async function fetchPullRequestFiles(client, repo, prNumber, expectedChangedFiles) {
  if (!Number.isInteger(expectedChangedFiles) || expectedChangedFiles < 0) {
    throw new Error("Pull request changed_files count is missing or invalid");
  }
  const changed = [];
  let fileCount = 0;
  for (let page = 1; page <= 50; page += 1) {
    const batch = await client.getJson(`/repos/${repo}/pulls/${prNumber}/files?per_page=100&page=${page}`);
    if (!Array.isArray(batch)) throw new Error("Pull request files response is not an array");
    for (const file of batch) {
      if (typeof file?.filename !== "string" || !file.filename) {
        throw new Error("Pull request files response contains an entry without filename");
      }
      fileCount += 1;
      changed.push(file.filename);
      if (typeof file?.previous_filename === "string" && file.previous_filename) changed.push(file.previous_filename);
    }
    if (fileCount > expectedChangedFiles) {
      throw new Error(`Pull request files count mismatch: expected ${expectedChangedFiles}, got at least ${fileCount}`);
    }
    if (batch.length < 100) {
      if (fileCount !== expectedChangedFiles) {
        throw new Error(`Pull request files incomplete: expected ${expectedChangedFiles}, got ${fileCount}`);
      }
      return changed;
    }
  }
  throw new Error("Pull request files pagination exceeded 50 pages");
}

async function fetchPages(client, buildPath, arrayKey, label, maxPages = MAX_PAGES) {
  const all = [];
  for (let page = 1; page <= maxPages; page += 1) {
    const data = await client.getJson(buildPath(page));
    const batch = data?.[arrayKey];
    if (!Array.isArray(batch)) throw new Error(`${label} response missing ${arrayKey}`);
    all.push(...batch);
    if (batch.length < 100) return all;
  }
  throw new Error(`${label} pagination exceeded ${maxPages} pages`);
}

async function fetchCodeqlRuns(client, repo, expectedSha) {
  const runs = await fetchPages(
    client,
    (page) => `/repos/${repo}/actions/workflows/codeql.yml/runs?head_sha=${encodeURIComponent(expectedSha)}&per_page=100&page=${page}`,
    "workflow_runs",
    "CodeQL workflow runs",
  );
  return runs.filter((run) => run?.head_sha === expectedSha && run?.event === "pull_request");
}

async function fetchRunJobs(client, repo, runId) {
  return fetchPages(
    client,
    (page) => `/repos/${repo}/actions/runs/${encodeURIComponent(String(runId))}/jobs?per_page=100&page=${page}`,
    "jobs",
    `Jobs for run ${runId}`,
    20,
  );
}

async function fetchCommitCheckRuns(client, repo, expectedSha) {
  return fetchPages(
    client,
    (page) => `/repos/${repo}/commits/${encodeURIComponent(expectedSha)}/check-runs?per_page=100&page=${page}`,
    "check_runs",
    "Check runs",
  );
}

function evaluateSecurityEvidence({
  expectedSha,
  prNumber,
  baseSha,
  runs,
  jobsByRun,
  checkRuns,
} = {}) {
  if (!expectedSha) return { state: "fail", reason: "missing-expected-sha" };
  if (!prNumber || !baseSha) return { state: "fail", reason: "missing-pr-context" };
  const matchingRuns = (Array.isArray(runs) ? runs : []).filter(
    (run) => run?.head_sha === expectedSha && run?.event === "pull_request",
  );
  const workflowRun = latestWorkflowRun(matchingRuns);
  if (!workflowRun) return { state: "pending", reason: "codeql-workflow-missing" };
  if (!pullRequestContextMatches(workflowRun, { prNumber, expectedSha, baseSha })) {
    return { state: "fail", reason: "codeql-workflow-context-mismatch", workflowRun };
  }
  if (workflowRun.status !== "completed") {
    return { state: "pending", reason: `codeql-workflow-${workflowRun.status || "unknown"}`, workflowRun };
  }
  if (workflowRun.conclusion !== "success") {
    return { state: "fail", reason: `codeql-workflow-${workflowRun.conclusion || "unknown"}`, workflowRun };
  }

  const jobs = jobsByRun?.[workflowRun.id] ?? jobsByRun?.[String(workflowRun.id)] ?? [];
  const analyzeJob = newestBy(
    (Array.isArray(jobs) ? jobs : []).filter(
      (job) =>
        job?.name === ANALYZE_JOB_NAME &&
        job.head_sha === expectedSha &&
        Number(job.run_id) === Number(workflowRun.id),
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
  const analyzeStart = Date.parse(analyzeJob.started_at || "");
  const analyzeEnd = Date.parse(analyzeJob.completed_at || "");
  if (!Number.isFinite(analyzeStart) || !Number.isFinite(analyzeEnd) || analyzeEnd < analyzeStart) {
    return { state: "fail", reason: "analyze-job-timestamps-invalid", workflowRun, analyzeJob };
  }

  const candidateChecks = (Array.isArray(checkRuns) ? checkRuns : []).filter(
    (check) =>
      check?.head_sha === expectedSha &&
      check?.name === CODEQL_CHECK_NAME &&
      check?.app?.slug === CODEQL_CHECK_APP,
  );
  const checkRun = newestBy(
    candidateChecks,
    (check) => check?.started_at || check?.completed_at,
  );
  if (!checkRun) return { state: "pending", reason: "codeql-check-missing", workflowRun, analyzeJob };
  const checkStart = Date.parse(checkRun.started_at || "");
  if (!Number.isFinite(checkStart)) {
    return { state: "fail", reason: "codeql-check-timestamps-invalid", workflowRun, analyzeJob, checkRun };
  }
  if (!pullRequestContextMatches(checkRun, { prNumber, expectedSha, baseSha })) {
    return { state: "fail", reason: "codeql-check-context-mismatch", workflowRun, analyzeJob, checkRun };
  }
  if (checkStart < analyzeStart) {
    const prior = findPriorRunWithCheck(runs, jobsByRun, workflowRun, {
      prNumber,
      expectedSha,
      baseSha,
      checkStart,
    });
    if (!prior) {
      return { state: "pending", reason: "codeql-check-awaiting-current-run", workflowRun, analyzeJob, checkRun };
    }
    if (checkRun.status !== "completed") {
      return { state: "pending", reason: `codeql-check-${checkRun.status || "unknown"}`, workflowRun, analyzeJob: prior.analyzeJob, checkRun };
    }
    const priorCheckCompleted = Date.parse(checkRun.completed_at || "");
    if (!Number.isFinite(priorCheckCompleted) || priorCheckCompleted < checkStart) {
      return { state: "fail", reason: "codeql-check-timestamps-invalid", workflowRun, analyzeJob: prior.analyzeJob, checkRun };
    }
    if (checkRun.conclusion !== "success") {
      return {
        state: "fail",
        reason: `codeql-check-${checkRun.conclusion || "unknown"}`,
        workflowRun,
        analyzeJob: prior.analyzeJob,
        checkRun,
      };
    }
    return {
      state: "pass",
      reason: "codeql-verified",
      workflowRun: prior.workflowRun,
      analyzeJob: prior.analyzeJob,
      checkRun,
      reusedPriorRun: true,
      currentWorkflowRun: workflowRun,
      currentAnalyzeJob: analyzeJob,
    };
  }
  if (checkStart > analyzeEnd + ASSOCIATION_GRACE_MS) {
    return { state: "fail", reason: "codeql-check-outside-run-window", workflowRun, analyzeJob, checkRun };
  }
  if (checkRun.status !== "completed") {
    return { state: "pending", reason: `codeql-check-${checkRun.status || "unknown"}`, workflowRun, analyzeJob, checkRun };
  }
  const checkCompleted = Date.parse(checkRun.completed_at || "");
  if (!Number.isFinite(checkCompleted) || checkCompleted < checkStart) {
    return { state: "fail", reason: "codeql-check-timestamps-invalid", workflowRun, analyzeJob, checkRun };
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
  return {
    state: "pass",
    reason: "codeql-verified",
    workflowRun,
    analyzeJob,
    checkRun,
    reusedPriorRun: false,
    currentWorkflowRun: workflowRun,
    currentAnalyzeJob: analyzeJob,
  };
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

async function assertFinalContext(client, repo, prNumber, expectedSha, baseSha) {
  const pr = await fetchPullRequest(client, repo, prNumber);
  assertPrMatchesHead(pr, expectedSha, prNumber);
  const mainSha = await fetchMainHead(client, repo);
  if (mainSha !== baseSha) {
    throw new Error(`main moved: expected ${baseSha}, got ${mainSha || "missing"}`);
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
        timeoutMs: positiveInt(env.SECURITY_ADMISSION_REQUEST_TIMEOUT_MS, DEFAULT_REQUEST_TIMEOUT_MS),
      });

  let changedFiles = null;
  let lastPending = "unclassified";
  let baseSha = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const pr = await fetchPullRequest(client, repo, prNumber);
    assertPrMatchesHead(pr, expectedSha, prNumber);
    if (baseSha === null) {
      baseSha = await fetchMainHead(client, repo);
    }

    if (changedFiles === null) {
      changedFiles = await fetchPullRequestFiles(client, repo, prNumber, pr?.changed_files);
    }
    const labelSet = new Set(
      (Array.isArray(pr.labels) ? pr.labels : []).map((label) =>
        String(label?.name ?? label ?? "").trim().toLowerCase(),
      ),
    );
    const selfChanges = findSecurityGateSelfChanges(changedFiles);
    const repoOwner = repo.split("/")[0].toLowerCase();
    const prAuthor = String(pr?.user?.login || "").toLowerCase();
    const isOwnerAuthor = pr?.author_association === "OWNER" || (prAuthor && prAuthor === repoOwner);
    const selfLabelPresent = labelSet.has(SELF_CHANGE_LABEL);
    if (selfChanges.length > 0 && !isOwnerAuthor && !selfLabelPresent) {
      throw new Error(
        `Security gate self-change requires independent review label '${SELF_CHANGE_LABEL}': ${selfChanges.join(", ")}`,
      );
    }
    const selfChangeMeta = selfChanges.length
      ? {
          selfChangeFiles: selfChanges,
          selfChangeReviewRequired: true,
          // This workflow can only detect the self-change and surface metadata.
          // It cannot verify that a human independent review actually happened.
          selfChangeReviewVerified: false,
          selfChangeReviewBasis: isOwnerAuthor ? "owner-authored" : "review-label-present",
          selfChangeReviewLabelPresent: selfLabelPresent,
        }
      : {};
    const applicability = classifyCodeqlApplicability(changedFiles);
    if (!applicability.applicable) {
      await assertFinalContext(client, repo, prNumber, expectedSha, baseSha);
      return {
        ok: true,
        mode: "not-applicable",
        reason: applicability.reason,
        sha: expectedSha,
        pr: Number(prNumber),
        attempts: attempt,
        excludedFiles: applicability.excludedFiles,
        ...selfChangeMeta,
      };
    }

    const runs = await fetchCodeqlRuns(client, repo, expectedSha);
    const jobsByRun = {};
    const newestRun = latestWorkflowRun(runs);
    if (newestRun && newestRun.status === "completed" && newestRun.conclusion === "success") {
      jobsByRun[newestRun.id] = await fetchRunJobs(client, repo, newestRun.id);
      const priorSuccessfulRuns = sortRunsNewestFirst(runs)
        .filter(
          (run) =>
            run &&
            run.id !== newestRun.id &&
            run.head_sha === expectedSha &&
            run.event === "pull_request" &&
            run.status === "completed" &&
            run.conclusion === "success" &&
            pullRequestContextMatches(run, { prNumber: Number(prNumber), expectedSha, baseSha }),
        )
        .slice(0, 4);
      for (const run of priorSuccessfulRuns) {
        jobsByRun[run.id] = await fetchRunJobs(client, repo, run.id);
      }
    }
    const checkRuns = await fetchCommitCheckRuns(client, repo, expectedSha);
    const verdict = evaluateSecurityEvidence({
      expectedSha,
      prNumber: Number(prNumber),
      baseSha,
      runs,
      jobsByRun,
      checkRuns,
    });

    if (verdict.state === "pass") {
      await assertFinalContext(client, repo, prNumber, expectedSha, baseSha);
      return {
        ok: true,
        mode: "codeql-verified",
        reason: verdict.reason,
        sha: expectedSha,
        pr: Number(prNumber),
        attempts: attempt,
        ...selfChangeMeta,
        evidence: {
          reusedFromPriorRun: Boolean(verdict.reusedPriorRun),
          currentRun: {
            workflowRunId: verdict.currentWorkflowRun?.id ?? null,
            workflowRunUrl: verdict.currentWorkflowRun?.html_url ?? null,
            workflowRunConclusion: verdict.currentWorkflowRun?.conclusion ?? null,
            analyzeJobId: verdict.currentAnalyzeJob?.id ?? null,
            analyzeJobConclusion: verdict.currentAnalyzeJob?.conclusion ?? null,
          },
          reusedRun: verdict.reusedPriorRun
            ? {
                workflowRunId: verdict.workflowRun?.id ?? null,
                workflowRunUrl: verdict.workflowRun?.html_url ?? null,
                workflowRunConclusion: verdict.workflowRun?.conclusion ?? null,
                analyzeJobId: verdict.analyzeJob?.id ?? null,
                analyzeJobConclusion: verdict.analyzeJob?.conclusion ?? null,
              }
            : null,
          codeqlCheck: {
            id: verdict.checkRun?.id ?? null,
            url: verdict.checkRun?.details_url ?? null,
            conclusion: verdict.checkRun?.conclusion ?? null,
          },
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
  SELF_CHANGE_LABEL,
  SECURITY_GATE_SELF_CHANGE_FILES,
  ASSOCIATION_GRACE_MS,
  DEFAULT_MAX_ATTEMPTS,
  DEFAULT_INTERVAL_MS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  findSecurityGateSelfChanges,
  latestWorkflowRun,
  createGitHubClient,
  fetchPullRequest,
  fetchMainHead,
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
