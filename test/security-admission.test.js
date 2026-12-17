"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {
  CODEQL_DOCS_IGNORE_PATTERNS,
  classifyCodeqlApplicability,
  isCodeqlIgnoredPath,
} = require("../scripts/lib/codeql-applicability.cjs");
const {
  SECURITY_GATE_SELF_CHANGE_FILES,
  SELF_CHANGE_LABEL,
  createGitHubClient,
  evaluateSecurityEvidence,
  fetchCodeqlRuns,
  fetchCommitCheckRuns,
  fetchPullRequestFiles,
  fetchRunJobs,
  findSecurityGateSelfChanges,
  runSecurityAdmission,
} = require("../scripts/check-security-admission.cjs");

const ROOT = path.resolve(__dirname, "..");
const SHA = "a".repeat(40);
const OLD_SHA = "b".repeat(40);
const BASE_SHA = "c".repeat(40);
const NEW_BASE_SHA = "d".repeat(40);
const REPO = "owner/repo";
const PR = "42";
const BASE_ENV = { GITHUB_REPOSITORY: REPO, PR_NUMBER: PR, EXPECTED_HEAD_SHA: SHA };

function prRef(headSha = SHA, baseSha = BASE_SHA) {
  return { number: Number(PR), head: { sha: headSha }, base: { ref: "main", sha: baseSha } };
}

function prObject(headSha = SHA, overrides = {}) {
  return {
    state: "open",
    base: { ref: "main", sha: BASE_SHA },
    head: { sha: headSha },
    labels: [],
    changed_files: 1,
    ...overrides,
  };
}

function workflowRun(id = 100, overrides = {}) {
  return {
    id,
    event: "pull_request",
    head_sha: SHA,
    status: "completed",
    conclusion: "success",
    created_at: "2026-12-17T00:00:00Z",
    run_started_at: "2026-12-17T00:00:00Z",
    html_url: "https://example.test/run",
    pull_requests: [prRef(SHA)],
    ...overrides,
  };
}

function analyzeJob(id = 500, overrides = {}) {
  return {
    id,
    run_id: 100,
    name: "Analyze (javascript-typescript)",
    head_sha: SHA,
    status: "completed",
    conclusion: "success",
    started_at: "2026-12-17T00:00:00Z",
    completed_at: "2026-12-17T00:01:00Z",
    ...overrides,
  };
}

function codeqlCheck(id = 200, overrides = {}) {
  return {
    id,
    name: "CodeQL",
    head_sha: SHA,
    status: "completed",
    conclusion: "success",
    app: { slug: "github-advanced-security" },
    started_at: "2026-12-17T00:00:10Z",
    completed_at: "2026-12-17T00:00:50Z",
    details_url: "https://example.test/check",
    pull_requests: [prRef(SHA)],
    ...overrides,
  };
}

function createFakeApi({
  files = ["src/a.js"],
  pr = null,
  prSequence = null,
  mainSha = BASE_SHA,
  mainSequence = null,
  runs = [],
  checkRuns = [],
  jobsByRun = {},
} = {}) {
  const calls = [];
  const fileEntries = files.map((filename) => (typeof filename === "string" ? { filename } : filename));
  const resolvedPr = pr || prObject(SHA, { changed_files: fileEntries.length });
  let prCall = 0;
  let mainCall = 0;
  async function fetchJson(apiPath) {
    calls.push(apiPath);
    if (apiPath === `/repos/${REPO}/git/ref/heads/main`) {
      if (Array.isArray(mainSequence)) {
        const next = mainSequence[Math.min(mainCall, mainSequence.length - 1)];
        mainCall += 1;
        return { object: { sha: next } };
      }
      return { object: { sha: mainSha } };
    }
    if (apiPath.startsWith(`/repos/${REPO}/pulls/${PR}/files`)) {
      const url = new URL(`https://x${apiPath}`);
      const page = Number(url.searchParams.get("page")) || 1;
      const perPage = Number(url.searchParams.get("per_page")) || 100;
      return fileEntries.slice((page - 1) * perPage, page * perPage);
    }
    if (apiPath === `/repos/${REPO}/pulls/${PR}`) {
      if (Array.isArray(prSequence)) {
        const next = prSequence[Math.min(prCall, prSequence.length - 1)];
        prCall += 1;
        return next;
      }
      return resolvedPr;
    }
    if (apiPath.startsWith(`/repos/${REPO}/actions/workflows/codeql.yml/runs`)) {
      return { workflow_runs: runs };
    }
    const jobMatch = apiPath.match(new RegExp(`^/repos/${REPO}/actions/runs/([^/]+)/jobs`));
    if (jobMatch) return { jobs: jobsByRun[jobMatch[1]] || [] };
    if (apiPath.startsWith(`/repos/${REPO}/commits/`) && apiPath.includes("/check-runs")) {
      return { check_runs: checkRuns };
    }
    throw new Error(`unexpected API path: ${apiPath}`);
  }
  return { fetchJson, calls };
}

async function runWith(api, overrides = {}) {
  return runSecurityAdmission({
    env: BASE_ENV,
    fetchJson: api.fetchJson,
    sleepFn: async () => {},
    maxAttempts: 2,
    intervalMs: 0,
    ...overrides,
  });
}

test("CodeQL applicability mirrors codeql.yml paths-ignore and never widens the waiver", () => {
  const docsOnly = classifyCodeqlApplicability([
    "AGENTS.md",
    "docs/readme.md",
    "docs/nested/notes.txt",
    ".gitignore",
  ]);
  assert.equal(docsOnly.applicable, false);
  assert.equal(docsOnly.reason, "docs-only");
  assert.deepEqual(docsOnly.excludedFiles.sort(), [".gitignore", "AGENTS.md", "docs/nested/notes.txt", "docs/readme.md"]);

  for (const file of [
    "src/a.js",
    "docs/demo.js",
    "README.txt",
    "README.MD",
    "notes.mdx",
    ".github/workflows/ci.yml",
    "scripts/tool.cjs",
  ]) {
    assert.equal(isCodeqlIgnoredPath(file), false, `${file} must remain CodeQL-applicable`);
    assert.equal(classifyCodeqlApplicability([file, "AGENTS.md"]).applicable, true, file);
  }
  assert.equal(classifyCodeqlApplicability([]).applicable, true);
  assert.equal(classifyCodeqlApplicability(null).applicable, true);
});

test("workflow paths-ignore blocks are exactly the applicability list", () => {
  const raw = fs.readFileSync(path.join(ROOT, ".github/workflows/codeql.yml"), "utf8");
  const blocks = [...raw.matchAll(/paths-ignore:\s*\n((?:\s+- .+\n?)+)/g)].map((match) =>
    match[1]
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => line.replace(/^-\s*/, "").replace(/^["']|["']$/g, "")),
  );
  assert.equal(blocks.length, 2);
  for (const block of blocks) assert.deepEqual(block, [...CODEQL_DOCS_IGNORE_PATTERNS]);
});

test("security admission workflow keeps stable name, read-only permissions and PR concurrency", () => {
  const raw = fs.readFileSync(path.join(ROOT, ".github/workflows/security-admission.yml"), "utf8");
  assert.match(raw, /^name:\s*Security Admission$/m);
  assert.match(raw, /^\s{2}pull_request:\s*$/m);
  assert.doesNotMatch(raw, /^\s{2}workflow_dispatch:\s*$/m);
  assert.doesNotMatch(raw, /\bready_for_review\b/);
  assert.match(raw, /github\.event\.pull_request\.number/);
  assert.match(raw, /github\.event\.pull_request\.head\.sha/);
  assert.doesNotMatch(raw, /pull_request_target/);
  assert.doesNotMatch(raw, /^\s+push:\s*$/m);
  assert.doesNotMatch(raw, /^\s+paths(?:-ignore)?:\s*$/m);
  assert.match(raw, /types:\s*\[opened, synchronize, reopened\]/);
  assert.match(raw, /group:\s*security-admission-\$\{\{\s*github\.event\.pull_request\.number\s*\}\}/);
  assert.match(raw, /cancel-in-progress:\s*true/);
  assert.match(raw, /name:\s*Security Admission Summary/);
  assert.match(raw, /persist-credentials:\s*false/);
  assert.match(raw, /run:\s*node scripts\/check-security-admission\.cjs/);
  assert.doesNotMatch(raw, /\bwrite\b/, "workflow must not request write permissions");
  for (const permission of ["contents: read", "pull-requests: read", "checks: read", "actions: read"]) {
    assert.ok(raw.includes(permission), `missing least-privilege permission: ${permission}`);
  }
});

test("docs-only PR passes without querying CodeQL or checks", async () => {
  const api = createFakeApi({ files: ["AGENTS.md", "docs/notes.txt", ".gitignore"] });
  const res = await runWith(api);
  assert.equal(res.ok, true);
  assert.equal(res.mode, "not-applicable");
  assert.equal(res.sha, SHA);
  assert.ok(!api.calls.some((p) => p.includes("/actions/") || p.includes("/check-runs")));
  assert.ok(api.calls.every((p) => p.includes(`/pulls/${PR}`) || p === `/repos/${REPO}/git/ref/heads/main`));
});

test("code PR passes only when workflow, Analyze job and independent CodeQL check all succeed", async () => {
  const api = createFakeApi({
    runs: [workflowRun(100)],
    jobsByRun: { 100: [analyzeJob(500)] },
    checkRuns: [codeqlCheck(200)],
  });
  const res = await runWith(api);
  assert.equal(res.ok, true);
  assert.equal(res.mode, "codeql-verified");
  assert.equal(res.evidence.reusedFromPriorRun, false);
  assert.equal(res.evidence.currentRun.workflowRunId, 100);
  assert.equal(res.evidence.currentRun.analyzeJobId, 500);
  assert.equal(res.evidence.currentRun.analyzeJobConclusion, "success");
  assert.equal(res.evidence.reusedRun, null);
  assert.equal(res.evidence.codeqlCheck.id, 200);
  assert.equal(res.evidence.codeqlCheck.conclusion, "success");
});

test("workflow success + Analyze success + independent CodeQL failure is blocked", async () => {
  const api = createFakeApi({
    runs: [workflowRun(100)],
    jobsByRun: { 100: [analyzeJob(500)] },
    checkRuns: [codeqlCheck(200, { conclusion: "failure" })],
  });
  await assert.rejects(runWith(api), /codeql-check-failure/);
});

test("Analyze success + missing independent check times out fail-closed", async () => {
  let sleeps = 0;
  const api = createFakeApi({
    runs: [workflowRun(100)],
    jobsByRun: { 100: [analyzeJob(500)] },
    checkRuns: [],
  });
  await assert.rejects(
    runSecurityAdmission({
      env: BASE_ENV,
      fetchJson: api.fetchJson,
      sleepFn: async () => { sleeps += 1; },
      maxAttempts: 3,
      intervalMs: 0,
    }),
    /timed out after 3 attempts.*codeql-check-missing/,
  );
  assert.equal(sleeps, 2);
});

test("GitHub client fails closed on missing token and non-2xx responses", async () => {
  assert.throws(() => createGitHubClient({ token: "" }), /GITHUB_TOKEN is required/);
  const client = createGitHubClient({
    token: "fixture-token",
    fetchImpl: async () => ({ status: 403, json: async () => ({}) }),
  });
  await assert.rejects(client.getJson("/repos/o/r/pulls/1"), /HTTP 403/);
});

test("API errors block immediately", async () => {
  const api = createFakeApi({
    runs: [workflowRun(100)],
    jobsByRun: { 100: [analyzeJob(500)] },
  });
  const original = api.fetchJson;
  const failing = {
    fetchJson: async (apiPath) => {
      if (apiPath.includes("/check-runs")) throw new Error("GitHub API HTTP 403 for check-runs");
      return original(apiPath);
    },
  };
  await assert.rejects(runWith(failing), /HTTP 403/);
});

test("old SHA success cannot pass a newer expected SHA", async () => {
  const api = createFakeApi({
    runs: [workflowRun(100, { head_sha: OLD_SHA })],
    jobsByRun: { 100: [analyzeJob(500, { head_sha: OLD_SHA })] },
    checkRuns: [codeqlCheck(200, { head_sha: OLD_SHA })],
  });
  await assert.rejects(runWith(api), /timed out after 2 attempts.*codeql-workflow-missing/);
});

test("in-progress work is waited bounded and then fails on timeout", async () => {
  let sleeps = 0;
  const api = createFakeApi({
    runs: [workflowRun(100, { status: "in_progress", conclusion: null })],
    checkRuns: [codeqlCheck(200, { status: "in_progress", conclusion: null })],
  });
  await assert.rejects(
    runSecurityAdmission({
      env: BASE_ENV,
      fetchJson: api.fetchJson,
      sleepFn: async () => { sleeps += 1; },
      maxAttempts: 2,
      intervalMs: 0,
    }),
    /timed out after 2 attempts.*codeql-workflow-in_progress/,
  );
  assert.equal(sleeps, 1);
});

test("PR head update during wait blocks even if the old head's evidence looked green", async () => {
  const api = createFakeApi({
    prSequence: [prObject(SHA), prObject(OLD_SHA)],
    runs: [workflowRun(100)],
    jobsByRun: { 100: [analyzeJob(500)] },
    checkRuns: [codeqlCheck(200)],
  });
  await assert.rejects(runWith(api), /head moved: expected .* got /);
});

test("newer failed independent check beats an older successful check for the same SHA", async () => {
  const api = createFakeApi({
    runs: [workflowRun(100)],
    jobsByRun: { 100: [analyzeJob(500)] },
    checkRuns: [
      codeqlCheck(200, { started_at: "2026-12-17T00:00:00Z", completed_at: "2026-12-17T00:00:40Z", conclusion: "success" }),
      codeqlCheck(201, { started_at: "2026-12-17T00:05:00Z", completed_at: "2026-12-17T00:05:30Z", conclusion: "failure" }),
    ],
  });
  await assert.rejects(runWith(api), /codeql-check-failure/);
});

test("newer pending workflow run is not bypassed by an older successful run", async () => {
  const api = createFakeApi({
    runs: [
      workflowRun(100, { created_at: "2026-12-17T00:00:00Z", status: "completed", conclusion: "success" }),
      workflowRun(101, { created_at: "2026-12-17T00:05:00Z", status: "in_progress", conclusion: null }),
    ],
    jobsByRun: { 100: [analyzeJob(500)] },
    checkRuns: [codeqlCheck(200)],
  });
  await assert.rejects(runWith(api), /timed out after 2 attempts.*codeql-workflow-in_progress/);
});

test("skipped, failed or missing Analyze job blocks even when workflow and CodeQL check are green", async () => {
  for (const jobOverrides of [
    { status: "completed", conclusion: "skipped" },
    { status: "completed", conclusion: "failure" },
    { status: "in_progress", conclusion: null },
  ]) {
    const api = createFakeApi({
      runs: [workflowRun(100)],
      jobsByRun: { 100: [analyzeJob(500, jobOverrides)] },
      checkRuns: [codeqlCheck(200)],
    });
    await assert.rejects(runWith(api));
  }
  const missing = createFakeApi({
    runs: [workflowRun(100)],
    jobsByRun: { 100: [] },
    checkRuns: [codeqlCheck(200)],
  });
  await assert.rejects(runWith(missing), /analyze-job-missing/);
});

test("CodeQL check from the wrong app or wrong name is ignored", async () => {
  const api = createFakeApi({
    runs: [workflowRun(100)],
    jobsByRun: { 100: [analyzeJob(500)] },
    checkRuns: [
      codeqlCheck(200, { app: { slug: "github-actions" } }),
      codeqlCheck(201, { name: "CodeQL (other)" }),
    ],
  });
  await assert.rejects(runWith(api), /timed out after 2 attempts.*codeql-check-missing/);
});

test("closed PR, non-main base or mismatched expected SHA fails closed", async () => {
  for (const [pr, pattern] of [
    [prObject(SHA, { state: "closed" }), /not open/],
    [prObject(SHA, { base: { ref: "release" } }), /expected main/],
  ]) {
    const api = createFakeApi({ pr, runs: [workflowRun(100)] });
    await assert.rejects(runWith(api), pattern);
  }
  const api = createFakeApi({ pr: prObject(OLD_SHA), runs: [workflowRun(100)] });
  await assert.rejects(runWith(api), /head moved/);
});

test("evaluateSecurityEvidence is pure and requires exact SHA/PR/base/event/app matches", () => {
  const context = { prNumber: Number(PR), baseSha: BASE_SHA };
  const ok = evaluateSecurityEvidence({
    expectedSha: SHA,
    ...context,
    runs: [workflowRun(100)],
    jobsByRun: { 100: [analyzeJob(500)] },
    checkRuns: [codeqlCheck(200)],
  });
  assert.equal(ok.state, "pass");

  const wrongEvent = evaluateSecurityEvidence({
    expectedSha: SHA,
    ...context,
    runs: [workflowRun(100, { event: "push" })],
    jobsByRun: { 100: [analyzeJob(500)] },
    checkRuns: [codeqlCheck(200)],
  });
  assert.equal(wrongEvent.state, "pending");
  assert.equal(wrongEvent.reason, "codeql-workflow-missing");

  const wrongBase = evaluateSecurityEvidence({
    expectedSha: SHA,
    ...context,
    runs: [workflowRun(100, { pull_requests: [prRef(SHA, OLD_SHA)] })],
    jobsByRun: { 100: [analyzeJob(500)] },
    checkRuns: [codeqlCheck(200)],
  });
  assert.equal(wrongBase.state, "fail");
  assert.equal(wrongBase.reason, "codeql-workflow-context-mismatch");
});

test("main branch update during wait blocks even when head and old-base evidence were green", async () => {
  const api = createFakeApi({
    mainSequence: [BASE_SHA, NEW_BASE_SHA],
    runs: [workflowRun(100)],
    jobsByRun: { 100: [analyzeJob(500)] },
    checkRuns: [codeqlCheck(200)],
  });
  await assert.rejects(runWith(api), /main moved: expected .* got /);
});

test("evidence from an old base is rejected after main advances", async () => {
  const api = createFakeApi({
    mainSha: NEW_BASE_SHA,
    runs: [workflowRun(100)],
    jobsByRun: { 100: [analyzeJob(500)] },
    checkRuns: [codeqlCheck(200)],
  });
  await assert.rejects(runWith(api), /codeql-workflow-context-mismatch/);
});

test("same-SHA rerun awaits a check started by the current Analyze job window", async () => {
  const oldCheck = codeqlCheck(200, {
    started_at: "2026-12-17T00:00:10Z",
    completed_at: "2026-12-17T00:00:50Z",
    conclusion: "failure",
  });
  const pendingApi = createFakeApi({
    runs: [workflowRun(101, { run_started_at: "2026-12-17T00:10:00Z" })],
    jobsByRun: {
      101: [analyzeJob(501, { run_id: 101, started_at: "2026-12-17T00:10:00Z", completed_at: "2026-12-17T00:11:00Z" })],
    },
    checkRuns: [oldCheck],
  });
  await assert.rejects(runWith(pendingApi), /timed out after 2 attempts.*codeql-check-awaiting-current-run/);

  const freshCheck = codeqlCheck(202, {
    started_at: "2026-12-17T00:10:10Z",
    completed_at: "2026-12-17T00:10:50Z",
  });
  const freshApi = createFakeApi({
    runs: [workflowRun(101, { run_started_at: "2026-12-17T00:10:00Z" })],
    jobsByRun: {
      101: [analyzeJob(501, { run_id: 101, started_at: "2026-12-17T00:10:00Z", completed_at: "2026-12-17T00:11:00Z" })],
    },
    checkRuns: [oldCheck, freshCheck],
  });
  const res = await runWith(freshApi);
  assert.equal(res.ok, true);
  assert.equal(res.evidence.reusedFromPriorRun, false);
  assert.equal(res.evidence.currentRun.workflowRunId, 101);
  assert.equal(res.evidence.codeqlCheck.id, 202);
});

test("reopened same-SHA run without a fresh check reuses a validated prior successful run", async () => {
  const priorRun = workflowRun(100, {
    created_at: "2026-12-17T00:00:00Z",
    run_started_at: "2026-12-17T00:00:00Z",
  });
  const reopenedRun = workflowRun(101, {
    created_at: "2026-12-17T00:10:00Z",
    run_started_at: "2026-12-17T00:10:00Z",
  });
  const api = createFakeApi({
    runs: [priorRun, reopenedRun],
    jobsByRun: {
      100: [analyzeJob(500, { run_id: 100, started_at: "2026-12-17T00:00:00Z", completed_at: "2026-12-17T00:01:00Z" })],
      101: [analyzeJob(501, { run_id: 101, started_at: "2026-12-17T00:10:00Z", completed_at: "2026-12-17T00:11:00Z" })],
    },
    checkRuns: [
      codeqlCheck(200, {
        started_at: "2026-12-17T00:00:10Z",
        completed_at: "2026-12-17T00:00:50Z",
      }),
    ],
  });
  const res = await runWith(api);
  assert.equal(res.ok, true);
  assert.equal(res.evidence.reusedFromPriorRun, true);
  assert.equal(res.evidence.currentRun.workflowRunId, 101);
  assert.equal(res.evidence.currentRun.analyzeJobId, 501);
  assert.equal(res.evidence.currentRun.analyzeJobConclusion, "success");
  assert.equal(res.evidence.reusedRun.workflowRunId, 100);
  assert.equal(res.evidence.reusedRun.analyzeJobId, 500);
  assert.equal(res.evidence.reusedRun.analyzeJobConclusion, "success");
  assert.equal(res.evidence.codeqlCheck.id, 200);
});

test("prior-run check reuse stays fail-closed when the prior run has a different base", async () => {
  const priorRun = workflowRun(100, {
    created_at: "2026-12-17T00:00:00Z",
    run_started_at: "2026-12-17T00:00:00Z",
    pull_requests: [prRef(SHA, OLD_SHA)],
  });
  const reopenedRun = workflowRun(101, {
    created_at: "2026-12-17T00:10:00Z",
    run_started_at: "2026-12-17T00:10:00Z",
  });
  const api = createFakeApi({
    runs: [priorRun, reopenedRun],
    jobsByRun: {
      100: [analyzeJob(500, { run_id: 100, started_at: "2026-12-17T00:00:00Z", completed_at: "2026-12-17T00:01:00Z" })],
      101: [analyzeJob(501, { run_id: 101, started_at: "2026-12-17T00:10:00Z", completed_at: "2026-12-17T00:11:00Z" })],
    },
    checkRuns: [
      codeqlCheck(200, {
        started_at: "2026-12-17T00:00:10Z",
        completed_at: "2026-12-17T00:00:50Z",
      }),
    ],
  });
  await assert.rejects(runWith(api), /timed out after 2 attempts.*codeql-check-awaiting-current-run/);
});

test("current workflow failure, missing Analyze job or context change is never overridden by prior success", async () => {
  const priorRun = workflowRun(100, {
    created_at: "2026-12-17T00:00:00Z",
    run_started_at: "2026-12-17T00:00:00Z",
  });
  const priorJob = analyzeJob(500, {
    run_id: 100,
    started_at: "2026-12-17T00:00:00Z",
    completed_at: "2026-12-17T00:01:00Z",
  });
  const priorCheck = codeqlCheck(200, {
    started_at: "2026-12-17T00:00:10Z",
    completed_at: "2026-12-17T00:00:50Z",
  });

  const failedCurrent = createFakeApi({
    runs: [
      priorRun,
      workflowRun(101, {
        created_at: "2026-12-17T00:10:00Z",
        run_started_at: "2026-12-17T00:10:00Z",
        conclusion: "failure",
      }),
    ],
    jobsByRun: { 100: [priorJob] },
    checkRuns: [priorCheck],
  });
  await assert.rejects(runWith(failedCurrent), /codeql-workflow-failure/);

  const missingAnalyzeCurrent = createFakeApi({
    runs: [
      priorRun,
      workflowRun(101, {
        created_at: "2026-12-17T00:10:00Z",
        run_started_at: "2026-12-17T00:10:00Z",
      }),
    ],
    jobsByRun: { 100: [priorJob], 101: [] },
    checkRuns: [priorCheck],
  });
  await assert.rejects(runWith(missingAnalyzeCurrent), /analyze-job-missing/);

  const contextChangedCurrent = createFakeApi({
    runs: [
      priorRun,
      workflowRun(101, {
        created_at: "2026-12-17T00:10:00Z",
        run_started_at: "2026-12-17T00:10:00Z",
        pull_requests: [prRef(SHA, OLD_SHA)],
      }),
    ],
    jobsByRun: {
      100: [priorJob],
      101: [analyzeJob(501, { run_id: 101, started_at: "2026-12-17T00:10:00Z", completed_at: "2026-12-17T00:11:00Z" })],
    },
    checkRuns: [priorCheck],
  });
  await assert.rejects(runWith(contextChangedCurrent), /codeql-workflow-context-mismatch/);
});

test("Analyze job from another workflow run is not accepted", async () => {
  const api = createFakeApi({
    runs: [workflowRun(100)],
    jobsByRun: { 100: [analyzeJob(500, { run_id: 999 })] },
    checkRuns: [codeqlCheck(200)],
  });
  await assert.rejects(runWith(api), /analyze-job-missing/);
});

test("gate self-change requires the independent-review label even for docs-only changes", async () => {
  const gateFiles = [
    SECURITY_GATE_SELF_CHANGE_FILES[0],
    ".github/workflows/codeql.yml",
    "scripts/check-security-admission.cjs",
    ".github/codeql/custom.yml",
  ];
  for (const file of gateFiles) {
    assert.deepEqual(findSecurityGateSelfChanges([file]), [file]);
    const blocked = createFakeApi({
      files: [file],
      runs: [workflowRun(100)],
      jobsByRun: { 100: [analyzeJob(500)] },
      checkRuns: [codeqlCheck(200)],
    });
    await assert.rejects(runWith(blocked), /Security gate self-change requires independent review label/);
  }

  const approved = createFakeApi({
    files: [SECURITY_GATE_SELF_CHANGE_FILES[0]],
    pr: prObject(SHA, { labels: [{ name: SELF_CHANGE_LABEL }] }),
    runs: [workflowRun(100)],
    jobsByRun: { 100: [analyzeJob(500)] },
    checkRuns: [codeqlCheck(200)],
  });
  const res = await runWith(approved);
  assert.equal(res.ok, true);
  assert.deepEqual(res.selfChangeFiles, [SECURITY_GATE_SELF_CHANGE_FILES[0]]);
  assert.equal(res.selfChangeReviewRequired, true);
  assert.equal(res.selfChangeReviewVerified, false);
  assert.equal(res.selfChangeReviewBasis, "review-label-present");
  assert.equal(res.selfChangeReviewLabelPresent, true);

  const ownerAuthored = createFakeApi({
    files: [SECURITY_GATE_SELF_CHANGE_FILES[0]],
    pr: prObject(SHA, { user: { login: "owner" }, author_association: "OWNER" }),
    runs: [workflowRun(100)],
    jobsByRun: { 100: [analyzeJob(500)] },
    checkRuns: [codeqlCheck(200)],
  });
  const ownerRes = await runWith(ownerAuthored);
  assert.equal(ownerRes.ok, true);
  assert.equal(ownerRes.selfChangeReviewRequired, true);
  assert.equal(ownerRes.selfChangeReviewVerified, false);
  assert.equal(ownerRes.selfChangeReviewBasis, "owner-authored");
  assert.equal(ownerRes.selfChangeReviewLabelPresent, false);
});

test("pull request file pagination and changed_files completeness fail closed", async () => {
  const manyFiles = Array.from({ length: 101 }, (_, i) => `src/file-${i}.js`);
  const complete = createFakeApi({
    files: manyFiles,
    pr: prObject(SHA, { changed_files: 101 }),
    runs: [workflowRun(100)],
    jobsByRun: { 100: [analyzeJob(500)] },
    checkRuns: [codeqlCheck(200)],
  });
  const ok = await runWith(complete);
  assert.equal(ok.ok, true);
  assert.ok(complete.calls.some((p) => p.includes("/pulls/42/files") && p.includes("page=1")));
  assert.ok(complete.calls.some((p) => p.includes("/pulls/42/files") && p.includes("page=2")));

  const incomplete = createFakeApi({
    files: ["src/a.js"],
    pr: prObject(SHA, { changed_files: 2 }),
    runs: [workflowRun(100)],
  });
  await assert.rejects(runWith(incomplete), /Pull request files incomplete: expected 2, got 1/);

  const excessive = createFakeApi({
    files: ["src/a.js", "src/b.js"],
    pr: prObject(SHA, { changed_files: 1 }),
    runs: [workflowRun(100)],
  });
  await assert.rejects(runWith(excessive), /Pull request files count mismatch: expected 1, got at least 2/);

  const missingCount = createFakeApi({
    files: ["src/a.js"],
    pr: prObject(SHA, { changed_files: undefined }),
    runs: [workflowRun(100)],
  });
  await assert.rejects(runWith(missingCount), /changed_files count is missing or invalid/);

  const malformedEntry = createFakeApi({
    files: [{ previous_filename: "src/renamed.js" }],
    pr: prObject(SHA, { changed_files: 1 }),
    runs: [workflowRun(100)],
  });
  await assert.rejects(runWith(malformedEntry), /entry without filename/);

  const client = createFakeApi({ files: ["src/a.js"], pr: prObject(SHA, { changed_files: 1 }) });
  assert.deepEqual(await fetchPullRequestFiles({ getJson: client.fetchJson }, REPO, PR, 1), ["src/a.js"]);
});

test("Analyze job requires explicit matching run_id and head_sha", async () => {
  for (const overrides of [
    { run_id: undefined },
    { run_id: null },
    { run_id: 999 },
    { head_sha: undefined },
    { head_sha: OLD_SHA },
  ]) {
    const api = createFakeApi({
      runs: [workflowRun(100)],
      jobsByRun: { 100: [analyzeJob(500, overrides)] },
      checkRuns: [codeqlCheck(200)],
    });
    await assert.rejects(runWith(api), /analyze-job-missing/);
  }
});

test("completed CodeQL check requires a valid completion timestamp", async () => {
  for (const completed_at of [undefined, null, "not-a-date", "2026-12-17T00:00:05Z"]) {
    const api = createFakeApi({
      runs: [workflowRun(100)],
      jobsByRun: { 100: [analyzeJob(500)] },
      checkRuns: [codeqlCheck(200, { completed_at })],
    });
    await assert.rejects(runWith(api), /codeql-check-timestamps-invalid/);
  }
});

test("pagination helpers consume all pages and stop on short pages", async () => {
  const calls = [];
  const client = {
    getJson: async (apiPath) => {
      calls.push(apiPath);
      if (apiPath.includes("/commits/")) {
        const page = Number(new URL(`https://x${apiPath}`).searchParams.get("page"));
        return { check_runs: page === 1 ? Array.from({ length: 100 }, (_, i) => ({ id: i })) : [{ id: 100 }] };
      }
      if (apiPath.includes("/actions/workflows/codeql.yml/runs")) {
        const page = Number(new URL(`https://x${apiPath}`).searchParams.get("page"));
        return { workflow_runs: page === 1 ? Array.from({ length: 100 }, () => ({ head_sha: SHA, event: "pull_request" })) : [] };
      }
      if (apiPath.includes("/actions/runs/")) {
        const page = Number(new URL(`https://x${apiPath}`).searchParams.get("page"));
        return { jobs: page === 1 ? Array.from({ length: 100 }, (_, i) => ({ id: i })) : [{ id: 100 }] };
      }
      throw new Error(`unexpected ${apiPath}`);
    },
  };
  assert.equal((await fetchCommitCheckRuns(client, REPO, SHA)).length, 101);
  assert.equal((await fetchCodeqlRuns(client, REPO, SHA)).length, 100);
  assert.equal((await fetchRunJobs(client, REPO, 5)).length, 101);
  assert.ok(calls.some((p) => p.includes("page=2")));
});

test("GitHub client times out a hung request and fails closed", async () => {
  const client = createGitHubClient({
    token: "fixture-token",
    timeoutMs: 10,
    fetchImpl: (_url, options) =>
      new Promise((_resolve, reject) => {
        options.signal.addEventListener("abort", () => reject(new Error("aborted")));
      }),
  });
  await assert.rejects(client.getJson("/hung"), /timed out after 10ms/);
});

test("workflow failure/cancelled conclusions block immediately", async () => {
  for (const conclusion of ["failure", "cancelled", "timed_out", "skipped"]) {
    const api = createFakeApi({
      runs: [workflowRun(100, { conclusion })],
      checkRuns: [codeqlCheck(200)],
    });
    await assert.rejects(runWith(api), new RegExp(`codeql-workflow-${conclusion}`));
  }
});
