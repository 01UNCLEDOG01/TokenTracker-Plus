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
  createGitHubClient,
  evaluateSecurityEvidence,
  runSecurityAdmission,
} = require("../scripts/check-security-admission.cjs");

const ROOT = path.resolve(__dirname, "..");
const SHA = "a".repeat(40);
const OLD_SHA = "b".repeat(40);
const REPO = "owner/repo";
const PR = "42";
const BASE_ENV = { GITHUB_REPOSITORY: REPO, PR_NUMBER: PR, EXPECTED_HEAD_SHA: SHA };

function prObject(headSha = SHA, overrides = {}) {
  return { state: "open", base: { ref: "main" }, head: { sha: headSha }, ...overrides };
}

function workflowRun(id = 100, overrides = {}) {
  return {
    id,
    event: "pull_request",
    head_sha: SHA,
    status: "completed",
    conclusion: "success",
    created_at: "2026-12-17T00:00:00Z",
    html_url: "https://example.test/run",
    ...overrides,
  };
}

function analyzeJob(id = 500, overrides = {}) {
  return {
    id,
    name: "Analyze (javascript-typescript)",
    head_sha: SHA,
    status: "completed",
    conclusion: "success",
    started_at: "2026-12-17T00:00:00Z",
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
    started_at: "2026-12-17T00:00:00Z",
    completed_at: "2026-12-17T00:01:00Z",
    details_url: "https://example.test/check",
    ...overrides,
  };
}

function createFakeApi({ files = ["src/a.js"], pr = prObject(), prSequence = null, runs = [], checkRuns = [], jobsByRun = {} } = {}) {
  const calls = [];
  let prCall = 0;
  async function fetchJson(apiPath) {
    calls.push(apiPath);
    if (apiPath.startsWith(`/repos/${REPO}/pulls/${PR}/files`)) {
      return files.map((filename) => (typeof filename === "string" ? { filename } : filename));
    }
    if (apiPath === `/repos/${REPO}/pulls/${PR}`) {
      if (Array.isArray(prSequence)) {
        const next = prSequence[Math.min(prCall, prSequence.length - 1)];
        prCall += 1;
        return next;
      }
      return pr;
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
  assert.doesNotMatch(raw, /pull_request_target/);
  assert.doesNotMatch(raw, /^\s+push:\s*$/m);
  assert.doesNotMatch(raw, /^\s+paths(?:-ignore)?:\s*$/m);
  assert.match(raw, /types:\s*\[opened, synchronize, reopened, ready_for_review\]/);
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
  assert.ok(api.calls.every((p) => p.includes(`/pulls/${PR}`)), `unexpected API calls: ${api.calls.join(", ")}`);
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
  assert.equal(res.evidence.workflowRunId, 100);
  assert.equal(res.evidence.analyzeJobId, 500);
  assert.equal(res.evidence.checkRunId, 200);
  assert.equal(res.evidence.checkRunConclusion, "success");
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
      codeqlCheck(200, { started_at: "2026-12-17T00:00:00Z", conclusion: "success" }),
      codeqlCheck(201, { started_at: "2026-12-17T00:05:00Z", conclusion: "failure" }),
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

test("evaluateSecurityEvidence is pure and requires exact SHA/event/app matches", () => {
  const ok = evaluateSecurityEvidence({
    expectedSha: SHA,
    runs: [workflowRun(100)],
    jobsByRun: { 100: [analyzeJob(500)] },
    checkRuns: [codeqlCheck(200)],
  });
  assert.equal(ok.state, "pass");

  const wrongEvent = evaluateSecurityEvidence({
    expectedSha: SHA,
    runs: [workflowRun(100, { event: "push" })],
    jobsByRun: { 100: [analyzeJob(500)] },
    checkRuns: [codeqlCheck(200)],
  });
  assert.equal(wrongEvent.state, "pending");
  assert.equal(wrongEvent.reason, "codeql-workflow-missing");
});

