"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");

const {
  DEFAULT_REQUIRED_CI_JOBS,
  DEFAULT_REQUIRED_CI_STEPS,
  verifyReleaseTag,
  verifyCiSuccessForSha,
  parseArgs,
} = require("../scripts/verify-release-tag.cjs");

function createFakeGit({
  tagKind = "tag",
  targetSha = "a93899ca3b6e9daa127a9c561992e0a9bbcc1604",
  checkoutHead = "a93899ca3b6e9daa127a9c561992e0a9bbcc1604",
  pkgVersion = "1.59.0",
  csprojVersion = "1.59.0",
} = {}) {
  return (args) => {
    const cmd = args[0];
    if (cmd === "cat-file") return tagKind;
    if (cmd === "rev-list") return targetSha;
    if (cmd === "rev-parse") {
      if (args[1] === "HEAD") return checkoutHead;
      return args[1];
    }
    if (cmd === "show") {
      if (args[1].endsWith(":package.json")) {
        return JSON.stringify({ version: pkgVersion });
      }
      if (args[1].endsWith(":TokenTrackerWin/TokenTrackerWin.csproj")) {
        return `<Project><PropertyGroup><Version>${csprojVersion}</Version></PropertyGroup></Project>`;
      }
    }
    throw new Error(`Unexpected git call: ${args.join(" ")}`);
  };
}

function createFakeFetchJson({
  runs = [{ id: 1001, head_sha: "a93899ca3b6e9daa127a9c561992e0a9bbcc1604", status: "completed", conclusion: "success", html_url: "https://example.test/runs/1001" }],
  jobsByRun = {
    1001: [
      {
        name: "test + validate + build",
        status: "completed",
        conclusion: "success",
        steps: DEFAULT_REQUIRED_CI_STEPS["test + validate + build"].map((name) => ({
          name,
          status: "completed",
          conclusion: "success",
        })),
      },
      {
        name: "Windows build",
        status: "completed",
        conclusion: "success",
        steps: DEFAULT_REQUIRED_CI_STEPS["Windows build"].map((name) => ({
          name,
          status: "completed",
          conclusion: "success",
        })),
      },
    ],
  },
} = {}) {
  return async (url) => {
    if (url.includes("/actions/workflows/ci.yml/runs")) {
      return { workflow_runs: runs };
    }
    const m = url.match(/\/actions\/runs\/([^/]+)\/jobs/);
    if (m) {
      return { jobs: jobsByRun[m[1]] || [] };
    }
    return null;
  };
}

test("verify-release-tag: passes when annotated tag, checked-out HEAD, versions, and all required CI jobs match (even if main advanced)", async () => {
  const res = await verifyReleaseTag({
    tag: "v1.59.0",
    requireCi: true,
    deps: {
      git: createFakeGit(),
      fetchJson: createFakeFetchJson(),
    },
  });
  assert.equal(res.ok, true);
  assert.equal(res.tagKind, "annotated");
  assert.equal(res.checkoutHead, res.targetSha);
  assert.equal(res.ci.runId, 1001);
  assert.deepEqual(res.ci.jobs.map((j) => j.name), [...DEFAULT_REQUIRED_CI_JOBS]);
});

test("verify-release-tag: passes when optional expectedSha matches tag target", async () => {
  const sha = "a93899ca3b6e9daa127a9c561992e0a9bbcc1604";
  const res = await verifyReleaseTag({
    tag: "v1.59.0",
    expectedSha: sha,
    requireCi: false,
    deps: { git: createFakeGit({ targetSha: sha, checkoutHead: sha }) },
  });
  assert.equal(res.acceptedSha, sha);
});

test("verify-release-tag: rejects when checked-out HEAD differs from tag target", async () => {
  await assert.rejects(
    verifyReleaseTag({
      tag: "v1.59.0",
      deps: {
        git: createFakeGit({
          targetSha: "a93899ca3b6e9daa127a9c561992e0a9bbcc1604",
          checkoutHead: "67ea146b76981c1dad5521a6d36b0402903fa638",
        }),
      },
    }),
    /Checked-out HEAD .* does not match tag v1\.59\.0 target/,
  );
});

test("verify-release-tag: rejects when explicit expectedSha differs from tag target", async () => {
  await assert.rejects(
    verifyReleaseTag({
      tag: "v1.59.0",
      expectedSha: "67ea146b76981c1dad5521a6d36b0402903fa638",
      deps: { git: createFakeGit() },
    }),
    /expected accepted SHA 67ea146b76981c1dad5521a6d36b0402903fa638/,
  );
});

test("verify-release-tag: rejects when package.json or csproj version mismatches tag", async () => {
  await assert.rejects(
    verifyReleaseTag({
      tag: "v1.59.0",
      deps: { git: createFakeGit({ pkgVersion: "1.58.0" }) },
    }),
    /package\.json version \(1\.58\.0\) != 1\.59\.0/,
  );
  await assert.rejects(
    verifyReleaseTag({
      tag: "v1.59.0",
      deps: { git: createFakeGit({ csprojVersion: "1.58.0" }) },
    }),
    /TokenTrackerWin\.csproj version \(1\.58\.0\) != 1\.59\.0/,
  );
});

test("verify-release-tag: rejects when CI is missing, failed, or a required job did not succeed", async () => {
  const sha = "a93899ca3b6e9daa127a9c561992e0a9bbcc1604";
  await assert.rejects(
    verifyCiSuccessForSha("o/r", sha, {
      deps: { fetchJson: createFakeFetchJson({ runs: [{ id: 1, head_sha: sha, status: "completed", conclusion: "failure" }] }) },
    }),
    /No passing CI workflow/,
  );

  await assert.rejects(
    verifyCiSuccessForSha("o/r", sha, {
      deps: {
        fetchJson: createFakeFetchJson({
          runs: [{ id: 2, head_sha: sha, status: "completed", conclusion: "success" }],
          jobsByRun: {
            2: [
              { name: "test + validate + build", status: "completed", conclusion: "success", steps: [] },
              { name: "Windows build", status: "completed", conclusion: "skipped", steps: [] },
            ],
          },
        }),
      },
    }),
    /Windows build:completed\/skipped/,
  );

  // Reject PR-only green CI run where Windows build succeeded overall,
  // but "Test suite with the bundled Windows Node runtime" was skipped.
  await assert.rejects(
    verifyCiSuccessForSha("o/r", sha, {
      deps: {
        fetchJson: createFakeFetchJson({
          runs: [{ id: 3, head_sha: sha, status: "completed", conclusion: "success" }],
          jobsByRun: {
            3: [
              {
                name: "test + validate + build",
                status: "completed",
                conclusion: "success",
                steps: DEFAULT_REQUIRED_CI_STEPS["test + validate + build"].map((name) => ({
                  name,
                  status: "completed",
                  conclusion: "success",
                })),
              },
              {
                name: "Windows build",
                status: "completed",
                conclusion: "success",
                steps: DEFAULT_REQUIRED_CI_STEPS["Windows build"].map((name) => ({
                  name,
                  status: "completed",
                  conclusion: name === "Test suite with the bundled Windows Node runtime" ? "skipped" : "success",
                })),
              },
            ],
          },
        }),
      },
    }),
    /Test suite with the bundled Windows Node runtime:completed\/skipped/,
  );
});

test("verify-release-tag: parseArgs handles optional --expected-sha, --require-ci, and --required-jobs", () => {
  const parsed = parseArgs(["--tag", "v1.59.0", "--expected-sha", "abc123", "--require-ci", "--required-jobs", "jobA,jobB"]);
  assert.equal(parsed.tag, "v1.59.0");
  assert.equal(parsed.expectedSha, "abc123");
  assert.equal(parsed.requireCi, true);
  assert.deepEqual(parsed.requiredJobs, ["jobA", "jobB"]);
});
