"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");

const ROOT = path.resolve(__dirname, "..");
const GUARD_URL = pathToFileURL(path.join(ROOT, "scripts", "test-entry-guard.mjs")).href;

async function loadGuard() {
  return import(GUARD_URL);
}

test("test-entry-guard: aborts when launched from repository root without --config", async () => {
  const { assertCorrectTestEntry, REPO_ROOT, DASHBOARD_ROOT } = await loadGuard();
  let exitCode = null;
  let stderr = "";
  assertCorrectTestEntry({
    cwd: REPO_ROOT,
    argv: ["node", "vitest", "run"],
    dashboardRoot: DASHBOARD_ROOT,
    repoRoot: REPO_ROOT,
    exit: (code) => { exitCode = code; },
    writeErr: (text) => { stderr += text; },
  });
  assert.equal(exitCode, 1);
  assert.match(stderr, /测试入口不对/);
  assert.match(stderr, /npm --prefix dashboard test/);
});

test("test-entry-guard: aborts when launched from simulated parent workspace root", async () => {
  const { assertCorrectTestEntry, REPO_ROOT, DASHBOARD_ROOT } = await loadGuard();
  const fakeParent = fs.mkdtempSync(path.join(os.tmpdir(), "tt-parent-"));
  try {
    let exitCode = null;
    let stderr = "";
    assertCorrectTestEntry({
      cwd: fakeParent,
      argv: ["node", "vitest", "run"],
      dashboardRoot: DASHBOARD_ROOT,
      repoRoot: REPO_ROOT,
      exit: (code) => { exitCode = code; },
      writeErr: (text) => { stderr += text; },
    });
    assert.equal(exitCode, 1);
    assert.match(stderr, /已中止本次运行/);
  } finally {
    fs.rmSync(fakeParent, { recursive: true, force: true });
  }
});

test("test-entry-guard: allows when launched inside dashboard directory", async () => {
  const { assertCorrectTestEntry, REPO_ROOT, DASHBOARD_ROOT } = await loadGuard();
  let exitCode = null;
  let stderr = "";
  assertCorrectTestEntry({
    cwd: DASHBOARD_ROOT,
    argv: ["node", "vitest", "run"],
    dashboardRoot: DASHBOARD_ROOT,
    repoRoot: REPO_ROOT,
    exit: (code) => { exitCode = code; },
    writeErr: (text) => { stderr += text; },
  });
  assert.equal(exitCode, null);
  assert.equal(stderr, "");
});

test("test-entry-guard: allows explicit --config pointing to dashboard/vitest.config.ts", async () => {
  const { assertCorrectTestEntry, REPO_ROOT, DASHBOARD_ROOT } = await loadGuard();
  for (const argv of [
    ["node", "vitest", "run", "--config", "dashboard/vitest.config.ts"],
    ["node", "vitest", "run", "--config=dashboard/vitest.config.ts"],
    ["node", "vitest", "run", "-c", path.join(DASHBOARD_ROOT, "vitest.config.ts")],
  ]) {
    let exitCode = null;
    let stderr = "";
    assertCorrectTestEntry({
      cwd: REPO_ROOT,
      argv,
      dashboardRoot: DASHBOARD_ROOT,
      repoRoot: REPO_ROOT,
      exit: (code) => { exitCode = code; },
      writeErr: (text) => { stderr += text; },
    });
    assert.equal(exitCode, null, `expected allow for ${argv.join(" ")}`);
    assert.equal(stderr, "");
  }
});

test("test-entry-guard: win32 path comparison is case-insensitive", { skip: process.platform !== "win32" }, async () => {
  const { assertCorrectTestEntry, REPO_ROOT, DASHBOARD_ROOT } = await loadGuard();
  const upperDashboard = DASHBOARD_ROOT.toUpperCase();
  let exitCode = null;
  let stderr = "";
  assertCorrectTestEntry({
    cwd: upperDashboard,
    argv: ["node", "vitest", "run"],
    dashboardRoot: DASHBOARD_ROOT,
    repoRoot: REPO_ROOT,
    platform: "win32",
    exit: (code) => { exitCode = code; },
    writeErr: (text) => { stderr += text; },
  });
  assert.equal(exitCode, null);
  assert.equal(stderr, "");
});
