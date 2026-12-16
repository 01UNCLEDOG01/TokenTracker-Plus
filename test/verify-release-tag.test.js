"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");

const {
  DEFAULT_REQUIRED_CI_JOBS,
  DEFAULT_REQUIRED_CI_STEPS,
  SHARDED_REQUIRED_CI_JOBS,
  SHARDED_REQUIRED_CI_STEPS,
  verifyReleaseTag,
  verifyCiSuccessForSha,
  verifyCiEvidenceWithEquivalentTree,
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

function buildShardedJobs({ skipBundledShard2 = false } = {}) {
  return SHARDED_REQUIRED_CI_JOBS.map((name) => ({
    name,
    status: "completed",
    conclusion: skipBundledShard2 && name === "Windows bundled Node suite (2/2)" ? "skipped" : "success",
    steps: (SHARDED_REQUIRED_CI_STEPS[name] || []).map((stepName) => ({
      name: stepName,
      status: "completed",
      conclusion: "success",
    })),
  }));
}

test("verify-release-tag: verifyCiSuccessForSha validates sharded-v2 CI layout and rejects skipped bundled shard", async () => {
  const sha = "a93899ca3b6e9daa127a9c561992e0a9bbcc1604";
  const ok = await verifyCiSuccessForSha("o/r", sha, {
    deps: {
      fetchJson: createFakeFetchJson({
        runs: [{ id: 10, head_sha: sha, status: "completed", conclusion: "success" }],
        jobsByRun: { 10: buildShardedJobs() },
      }),
    },
  });
  assert.equal(ok.layout, "sharded-v2");
  assert.equal(ok.jobs.length, SHARDED_REQUIRED_CI_JOBS.length);

  await assert.rejects(
    verifyCiSuccessForSha("o/r", sha, {
      deps: {
        fetchJson: createFakeFetchJson({
          runs: [{ id: 11, head_sha: sha, status: "completed", conclusion: "success" }],
          jobsByRun: { 11: buildShardedJobs({ skipBundledShard2: true }) },
        }),
      },
    }),
    /Windows bundled Node suite \(2\/2\):completed\/skipped/,
  );
});

test("verify-release-tag: verifyCiEvidenceWithEquivalentTree reuses ancestor full CI only for identical tree or docs-only delta", async () => {
  const anc = "1111111111111111111111111111111111111111";
  const headSameTree = "2222222222222222222222222222222222222222";
  const headDocsDelta = "3333333333333333333333333333333333333333";
  const headCodeDelta = "4444444444444444444444444444444444444444";

  const runs = [
    { id: 20, head_sha: anc, status: "completed", conclusion: "success" },
    { id: 21, head_sha: headDocsDelta, status: "completed", conclusion: "success" },
  ];
  const jobsByRun = {
    20: buildShardedJobs(),
    21: [
      { name: "Docs & fact gates", status: "completed", conclusion: "success", steps: [] },
      { name: "CI Admission Summary", status: "completed", conclusion: "success", steps: [] },
    ],
  };

  const fakeGit = (args) => {
    if (args[0] === "rev-parse" && args[1] === `${anc}^{tree}`) return "tree-aaa";
    if (args[0] === "rev-parse" && args[1] === `${headSameTree}^{tree}`) return "tree-aaa";
    if (args[0] === "rev-parse" && args[1] === `${headDocsDelta}^{tree}`) return "tree-bbb";
    if (args[0] === "rev-parse" && args[1] === `${headCodeDelta}^{tree}`) return "tree-ccc";
    if (args[0] === "rev-list") return `${args[4]}\n${anc}`;
    if (args[0] === "diff" && args[2] === `${anc}..${headDocsDelta}`) return "docs/README.md\nCHANGELOG.md";
    if (args[0] === "diff" && args[2] === `${anc}..${headCodeDelta}`) return "src/index.js\ndocs/README.md";
    throw new Error(`Unexpected git args: ${args.join(" ")}`);
  };

  const sameRes = await verifyCiEvidenceWithEquivalentTree({
    repo: "o/r",
    targetSha: headSameTree,
    git: fakeGit,
    deps: { fetchJson: createFakeFetchJson({ runs, jobsByRun }) },
  });
  assert.equal(sameRes.reuseMode, "identical-tree");
  assert.equal(sameRes.verifiedSha, anc);

  const docsRes = await verifyCiEvidenceWithEquivalentTree({
    repo: "o/r",
    targetSha: headDocsDelta,
    git: fakeGit,
    deps: { fetchJson: createFakeFetchJson({ runs, jobsByRun }) },
  });
  assert.equal(docsRes.reuseMode, "docs-only-delta");
  assert.equal(docsRes.verifiedSha, anc);

  await assert.rejects(
    verifyCiEvidenceWithEquivalentTree({
      repo: "o/r",
      targetSha: headCodeDelta,
      git: fakeGit,
      deps: { fetchJson: createFakeFetchJson({ runs, jobsByRun }) },
    }),
    /No passing CI workflow/,
  );
});

test("verify-release-tag: parseArgs default options recognize sharded-v2 layout and real CLI rejects non-matching tag HEAD cleanly", async () => {
  const { execFileSync } = require("node:child_process");
  const path = require("node:path");
  const sha = "a93899ca3b6e9daa127a9c561992e0a9bbcc1604";

  // Verify default parseArgs output works seamlessly with verifyReleaseTag on sharded-v2 CI.
  const cliLikeArgs = parseArgs(["--tag", "v1.59.0", "--require-ci"]);
  const verified = await verifyReleaseTag({
    ...cliLikeArgs,
    repo: "o/r",
    deps: {
      git: createFakeGit({ tagKind: "tag", targetSha: sha, checkoutHead: sha }),
      fetchJson: createFakeFetchJson({
        runs: [{ id: 30, head_sha: sha, status: "completed", conclusion: "success" }],
        jobsByRun: { 30: buildShardedJobs() },
      }),
    },
  });
  assert.equal(verified.ok, true);
  assert.equal(verified.ci.layout, "sharded-v2");

  // Verify real CLI entrypoint executes end-to-end and fails closed when HEAD != tag target.
  assert.throws(
    () => execFileSync(process.execPath, [path.resolve(__dirname, "../scripts/verify-release-tag.cjs"), "--tag", "v1.59.0"], { encoding: "utf8", stdio: "pipe" }),
    /does not match tag v1\.59\.0 target/,
  );
});

test("verify-release-tag: rejects sharded-v2 run if any required Node shard step was skipped", async () => {
  const sha = "a93899ca3b6e9daa127a9c561992e0a9bbcc1604";
  const jobs = buildShardedJobs();
  const ubuntuShard2 = jobs.find((j) => j.name === "Ubuntu Node suite (2/2)");
  ubuntuShard2.steps = ubuntuShard2.steps.map((s) =>
    s.name === "Run Ubuntu Node shard 2/2" ? { ...s, conclusion: "skipped" } : s,
  );

  await assert.rejects(
    verifyCiSuccessForSha("o/r", sha, {
      deps: {
        fetchJson: createFakeFetchJson({
          runs: [{ id: 31, head_sha: sha, status: "completed", conclusion: "success" }],
          jobsByRun: { 31: jobs },
        }),
      },
    }),
    /Ubuntu Node suite \(2\/2\) -> Run Ubuntu Node shard 2\/2:completed\/skipped/,
  );
});

test("verify-release-tag: equivalent tree reuse never masks a known failed CI run on targetSha", async () => {
  const anc = "1111111111111111111111111111111111111111";
  const brokenHead = "5555555555555555555555555555555555555555";
  const runs = [
    { id: 40, head_sha: anc, status: "completed", conclusion: "success" },
    { id: 41, head_sha: brokenHead, status: "completed", conclusion: "failure" },
  ];
  const jobsByRun = {
    40: buildShardedJobs(),
    41: [],
  };
  const fakeGit = (args) => {
    if (args[0] === "rev-parse" && args[1].endsWith("^{tree}")) return "tree-same";
    if (args[0] === "rev-list") return `${brokenHead}\n${anc}`;
    return "";
  };

  await assert.rejects(
    verifyCiEvidenceWithEquivalentTree({
      repo: "o/r",
      targetSha: brokenHead,
      git: fakeGit,
      deps: { fetchJson: createFakeFetchJson({ runs, jobsByRun }) },
    }),
    /No passing CI workflow/,
  );
});
