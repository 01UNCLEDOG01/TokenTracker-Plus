/**
 * Behavioral equivalence tests for TT-ENG-V1 E3-B Ark quota providers.
 *
 * Strictly distinguishes two verification levels (never conflated):
 *   1. Domain contract verification (always runs, 0 skipped): normalized
 *      quota windows, cache files/paths, profile identity guard, CLI
 *      invocation (args/options/timeouts/shell), unsubscribe cache drop,
 *      ambiguous payload retention, failure fallback and error wording for
 *      both parallel providers (Coding Plan and Agent Plan).
 *   2. Isolated frozen baseline dual-run verification:
 *      Materializes the frozen tree of the accepted main baseline
 *      (0f16c24d5bbbc99a3ca46d4aa5cb418cef2c8d3a: src/** + package.json)
 *      into an isolated tempdir via git archive so baseline require("./...")
 *      calls NEVER touch live workspace files.
 *      Set TOKENTRACKER_E3B_REQUIRE_BASELINE=1 to fail closed if the frozen
 *      baseline snapshot cannot be loaded (used for stage acceptance gates).
 */
"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const { makeTempDir, canonicalPath } = require("./helpers/temp-dir");

const liveCoding = require("../src/lib/ark-coding-plan-limits");
const liveAgent = require("../src/lib/ark-agent-plan-limits");

const REPO_ROOT = path.resolve(__dirname, "..");
const BASELINE_SHA = "0f16c24d5bbbc99a3ca46d4aa5cb418cef2c8d3a";
const REQUIRE_BASELINE = process.env.TOKENTRACKER_E3B_REQUIRE_BASELINE === "1";
const NOW_MS = Date.UTC(2026, 11, 16, 12, 0, 0);

const parityStats = {
  contractScenariosPassed: 0,
  dualRunBaselineScenariosPassed: 0,
  mode: "uninitialized",
  snapshotDir: null,
};

let cachedBaselineState;
function loadIsolatedBaseline({ sha = BASELINE_SHA, requireBaseline = REQUIRE_BASELINE, recordStats = true } = {}) {
  let baselineAvailable = false;
  try {
    execFileSync(
      "git",
      ["cat-file", "-e", `${sha}:src/lib/ark-coding-plan-limits.js`],
      { cwd: REPO_ROOT, stdio: "ignore" },
    );
    execFileSync(
      "git",
      ["cat-file", "-e", `${sha}:src/lib/ark-agent-plan-limits.js`],
      { cwd: REPO_ROOT, stdio: "ignore" },
    );
    baselineAvailable = true;
  } catch (err) {
    if (requireBaseline) {
      throw new Error(
        `TOKENTRACKER_E3B_REQUIRE_BASELINE=1: E3-B baseline commit ${sha} is unavailable in git history (${err?.message || "missing"})`,
      );
    }
    const mode = "contract-only (shallow git clone)";
    if (recordStats) parityStats.mode = mode;
    return { module: null, mode };
  }

  if (baselineAvailable) {
    const snapDir = makeTempDir("tt-e3b-snap-");
    process.once("exit", () => {
      try { fs.rmSync(snapDir, { recursive: true, force: true }); } catch {}
    });
    const archive = execFileSync(
      "git",
      ["archive", "--format=tar", sha, "src", "package.json"],
      { cwd: REPO_ROOT, maxBuffer: 32 * 1024 * 1024 },
    );
    execFileSync("tar", ["-xf", "-", "-C", snapDir.replace(/\\/g, "/")], { input: archive, maxBuffer: 32 * 1024 * 1024 });

    const rootNodeModules = path.join(REPO_ROOT, "node_modules");
    const snapNodeModules = path.join(snapDir, "node_modules");
    if (fs.existsSync(rootNodeModules) && !fs.existsSync(snapNodeModules)) {
      fs.symlinkSync(
        rootNodeModules,
        snapNodeModules,
        process.platform === "win32" ? "junction" : "dir",
      );
    }

    const codingPath = path.join(snapDir, "src", "lib", "ark-coding-plan-limits.js");
    const agentPath = path.join(snapDir, "src", "lib", "ark-agent-plan-limits.js");
    const baselineModule = {
      coding: require(codingPath),
      agent: require(agentPath),
    };

    // Guarantee zero accidental fallback to live workspace src/ files.
    // Compare through canonicalPath so the macOS `/var` vs `/private/var`
    // realpath split and Windows case/separator differences do not mislead
    // the prefix match.
    const liveSrcPrefix = canonicalPath(path.join(REPO_ROOT, "src"));
    const snapSrcPrefix = canonicalPath(path.join(snapDir, "src"));
    const snapCacheEntries = Object.keys(require.cache).filter((k) => canonicalPath(k).startsWith(snapSrcPrefix));
    assert.ok(snapCacheEntries.length >= 3, "expected isolated snapshot modules in require.cache");
    for (const snapKey of snapCacheEntries) {
      const m = require.cache[snapKey];
      for (const child of m?.children || []) {
        assert.equal(
          canonicalPath(child.filename).startsWith(liveSrcPrefix),
          false,
          `isolated baseline ${snapKey} polluted by live workspace dependency ${child.filename}`,
        );
      }
    }

    const result = {
      module: baselineModule,
      mode: "dual-run-isolated-frozen-snapshot",
      snapshotDir: snapDir,
    };
    if (recordStats) {
      parityStats.mode = result.mode;
      parityStats.snapshotDir = snapDir;
    }
    return result;
  }
}

function getIsolatedBaseline() {
  if (cachedBaselineState !== undefined) return cachedBaselineState;
  cachedBaselineState = loadIsolatedBaseline();
  return cachedBaselineState;
}

function normalizeValue(value, dir) {
  if (typeof value === "string") {
    let out = value;
    const slashDir = dir.replace(/\\/g, "/");
    const escapedDir = JSON.stringify(dir).slice(1, -1);
    out = out.split(dir).join("<TMP>");
    out = out.split(slashDir).join("<TMP>");
    out = out.split(escapedDir).join("<TMP>");
    return out;
  }
  if (Array.isArray(value)) return value.map((item) => normalizeValue(item, dir));
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = normalizeValue(v, dir);
    return out;
  }
  return value;
}

function normalizeForDiff(value, dir) {
  return JSON.parse(JSON.stringify(normalizeValue(value, dir)));
}

function snapshotCacheFiles(home) {
  const trackerDir = path.join(home, ".tokentracker", "tracker");
  let entries;
  try {
    entries = fs.readdirSync(trackerDir, { withFileTypes: true });
  } catch {
    return {};
  }
  const out = {};
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isFile()) continue;
    try {
      out[entry.name] = fs.readFileSync(path.join(trackerDir, entry.name), "utf8");
    } catch {}
  }
  return out;
}

function captureSync(fn) {
  try {
    return { ok: true, value: fn() };
  } catch (error) {
    return { ok: false, error: { name: error.name, message: error.message } };
  }
}

async function captureAsync(fn) {
  try {
    return { ok: true, value: await fn() };
  } catch (error) {
    return { ok: false, error: { name: error.name, message: error.message } };
  }
}

function iso(ms) {
  return new Date(ms).toISOString();
}

function codingUsageBody({ nowMs = NOW_MS, withTier = false, subscribed = true, product = "coding-plan", periods } = {}) {
  return {
    viewer: {
      auth_method: "sso",
      user_id: "test-user-001",
      profile: "coding-plan_test_region_personal",
    },
    items: [
      {
        product,
        edition: "personal",
        subscribed,
        ...(withTier ? { tier: "lite" } : {}),
        periods: periods || [
          { label: "session", percent: 32.7377, reset_at: iso(nowMs + 3 * 3600_000) },
          { label: "weekly", percent: 15.670588333333333, reset_at: iso(nowMs + 3 * 86400_000) },
          { label: "monthly", percent: 8.179090833333333, reset_at: iso(nowMs + 20 * 86400_000) },
        ],
      },
    ],
  };
}

function agentUsageBody({ nowMs = NOW_MS, withTier = true, subscribed = true, product = "agent-plan", periods } = {}) {
  return {
    viewer: {
      auth_method: "sso",
      user_id: "test-user-001",
      profile: "agent-plan_cn-beijing_personal",
    },
    items: [
      {
        product,
        edition: "personal",
        subscribed,
        ...(withTier ? { tier: "medium" } : {}),
        periods: periods || [
          { label: "5h", used: 250, total: 10000, percent: 2.5, reset_at: iso(nowMs + 3 * 3600_000) },
          { label: "weekly", used: 5961.07, total: 35000, percent: 17.03162857142857, reset_at: iso(nowMs + 3 * 86400_000) },
          { label: "monthly", used: 5961.07, total: 100000, percent: 5.961069999999999, reset_at: iso(nowMs + 20 * 86400_000) },
          { label: "daily", used: 100, total: 1000, percent: 10, reset_at: iso(nowMs + 12 * 3600_000) },
        ],
      },
    ],
  };
}

function makeMockRunner({
  which = true,
  usageBodies = {},
  usageStatus = 0,
  usageError = null,
  usageStderr = "",
  plansStdout = "{}",
  plansStatus = 0,
  plansError = null,
  profileStdout = null,
  profileStatus = 0,
  profileError = null,
  win32 = false,
} = {}) {
  const calls = [];
  const runner = (command, args, options) => {
    const call = {
      command: String(command),
      args: Array.isArray(args) ? [...args] : [],
      options: options
        ? {
            platform: options.platform,
            useShell: options.useShell,
            timeout: options.timeout,
            killProcessGroup: options.killProcessGroup,
            hasSignal: Boolean(options.signal),
            hasEnv: Boolean(options.env && typeof options.env === "object"),
          }
        : null,
    };
    calls.push(call);
    if (command === "which" || command === "where") {
      if (!which) return { status: 1, stdout: "", stderr: "" };
      return win32
        ? { status: 0, stdout: "C:\\Program Files\\arkcli.exe\r\n", stderr: "" }
        : { status: 0, stdout: "/usr/local/bin/arkcli\n", stderr: "" };
    }
    if (/arkcli(\.exe|\.cmd)?$/i.test(String(command || ""))) {
      if (args[0] === "usage") {
        const productHint = usageBodies.byCommand;
        const body = typeof productHint === "function" ? productHint() : (usageBodies.default ?? {});
        return {
          status: usageStatus,
          stdout: typeof body === "string" ? body : JSON.stringify(body),
          stderr: usageStderr,
          ...(usageError ? { error: usageError } : {}),
        };
      }
      if (args[0] === "plans") {
        return {
          status: plansStatus,
          stdout: plansStdout,
          stderr: "",
          ...(plansError ? { error: plansError } : {}),
        };
      }
      if (args[0] === "profile") {
        const body = profileStdout ?? { profile: "coding-plan_test_region_personal", user_id: "test-user-001" };
        return {
          status: profileStatus,
          stdout: typeof body === "string" ? body : JSON.stringify(body),
          stderr: "",
          ...(profileError ? { error: profileError } : {}),
        };
      }
    }
    return { status: 1, stdout: "", stderr: "unknown command" };
  };
  runner.calls = calls;
  return runner;
}

async function runParityScenario(t, scenario) {
  const baseline = getIsolatedBaseline();
  const curHome = makeTempDir("ark-e3b-cur-");
  t.after(() => fs.rmSync(curHome, { recursive: true, force: true }));
  const curOut = await scenario({
    coding: liveCoding,
    agent: liveAgent,
    home: curHome,
    nowMs: NOW_MS,
  });

  if (baseline.module) {
    const baseHome = makeTempDir("ark-e3b-base-");
    t.after(() => fs.rmSync(baseHome, { recursive: true, force: true }));
    const baseOut = await scenario({
      coding: baseline.module.coding,
      agent: baseline.module.agent,
      home: baseHome,
      nowMs: NOW_MS,
    });
    assert.deepStrictEqual(
      normalizeForDiff(curOut, curHome),
      normalizeForDiff(baseOut, baseHome),
      "current output must equal frozen baseline output",
    );
    parityStats.dualRunBaselineScenariosPassed++;
  }

  parityStats.contractScenariosPassed++;
  return curOut;
}

// ---------------------------------------------------------------------------
// Scenarios
// ---------------------------------------------------------------------------

test("E3-B parity: public export surface, aliases and constants stay identical", async (t) => {
  const out = await runParityScenario(t, async ({ coding, agent }) => {
    const describeModule = (mod) => {
      const keys = Object.keys(mod).sort();
      const types = {};
      const arities = {};
      for (const key of keys) {
        types[key] = typeof mod[key];
        if (typeof mod[key] === "function") arities[key] = mod[key].length;
      }
      return {
        keys,
        types,
        arities,
        aliasAgentPlans: mod.normalizeArkPlansResponse === mod.normalizeArkAgentPlansResponse,
        aliasAgentPlan: mod.normalizeArkCodingPlanResponse === mod.normalizeArkAgentPlanResponse,
        periodWindow: mod.ARK_PERIOD_WINDOW,
        periodWindowKeyOrder: Object.keys(mod.ARK_PERIOD_WINDOW),
        personalProducts: mod.ARK_PERSONAL_PRODUCTS,
        productPriority: mod.ARK_PRODUCT_PRIORITY,
      };
    };
    return {
      coding: describeModule(coding),
      agent: describeModule(agent),
      sameObject: coding === agent,
      sameFetch: coding.fetchArkCodingPlanLimits === agent.fetchArkAgentPlanLimits,
    };
  });

  assert.deepEqual(out.coding.keys, [
    "ARK_PERIOD_WINDOW",
    "ARK_PERSONAL_PRODUCTS",
    "ARK_PRODUCT_PRIORITY",
    "arkProfileIdentity",
    "fetchArkCodingPlanLimits",
    "hasArkCliInstallEvidence",
    "normalizeArkCodingPlanResponse",
    "normalizeArkPlansResponse",
    "percentFromPeriod",
    "readArkCodingPlanLimitsCache",
    "resolveArkProductItem",
    "writeArkCodingPlanLimitsCache",
  ]);
  assert.deepEqual(out.agent.keys, [
    "ARK_PERIOD_WINDOW",
    "ARK_PERSONAL_PRODUCTS",
    "ARK_PRODUCT_PRIORITY",
    "arkProfileIdentity",
    "fetchArkAgentPlanLimits",
    "hasArkCliInstallEvidence",
    "normalizeArkAgentPlanResponse",
    "normalizeArkAgentPlansResponse",
    "normalizeArkCodingPlanResponse",
    "normalizeArkPlansResponse",
    "percentFromPeriod",
    "readArkAgentPlanLimitsCache",
    "resolveArkProductItem",
    "writeArkAgentPlanLimitsCache",
  ]);
  assert.equal(out.coding.aliasAgentPlans, false);
  assert.equal(out.agent.aliasAgentPlans, true);
  assert.equal(out.agent.aliasAgentPlan, true);
  assert.deepEqual(out.coding.periodWindowKeyOrder, ["session", "5h", "weekly", "monthly"]);
  assert.deepEqual(out.agent.periodWindowKeyOrder, ["5h", "session", "weekly", "monthly"]);
  assert.deepEqual(out.coding.personalProducts, ["coding-plan"]);
  assert.deepEqual(out.agent.personalProducts, ["agent-plan"]);
  assert.equal(out.sameObject, false);
  assert.equal(out.sameFetch, false);
});

test("E3-B parity: normalize payloads for coding and agent plans", async (t) => {
  const out = await runParityScenario(t, async ({ coding, agent, nowMs }) => {
    const runMatrix = (mod, normalizeResponse, normalizePlans, ownProduct, otherProduct) => {
      const cases = {
        fullCoding: captureSync(() => normalizeResponse(codingUsageBody({ nowMs }))),
        fullAgent: captureSync(() => normalizeResponse(agentUsageBody({ nowMs }))),
        withTier: captureSync(() => normalizeResponse(codingUsageBody({ nowMs, withTier: true }))),
        missingPercent: captureSync(() => normalizeResponse(agentUsageBody({
          nowMs,
          periods: [
            { label: "5h", total: 10000, percent: 0 },
            { label: "weekly", used: 5961.07, total: 35000, percent: null, reset_at: iso(nowMs + 3600_000) },
            { label: "monthly", used: 5961.07, total: 100000, percent: "", reset_at: iso(nowMs + 7200_000) },
          ],
        }))),
        numericResetSeconds: captureSync(() => normalizeResponse(agentUsageBody({
          nowMs,
          periods: [
            { label: "5h", percent: 10, reset_at: 1796190086 },
            { label: "weekly", percent: 20, reset_at: 1796190086000 },
            { label: "monthly", percent: 30, reset_at: "not-a-date" },
          ],
        }))),
        dailySkipped: captureSync(() => normalizeResponse(agentUsageBody({ nowMs }))),
        teamProductIgnored: captureSync(() => normalizeResponse(codingUsageBody({
          nowMs,
          product: `${ownProduct}-team`,
        }))),
        otherProductIgnored: captureSync(() => normalizeResponse(codingUsageBody({
          nowMs,
          product: otherProduct,
        }))),
        unsubscribed: captureSync(() => normalizeResponse(codingUsageBody({ nowMs, subscribed: false }))),
        emptyItems: captureSync(() => normalizeResponse({ items: [] })),
        nullBody: captureSync(() => normalizeResponse(null)),
        unusablePeriods: captureSync(() => normalizeResponse({
          items: [{ product: ownProduct, subscribed: true, periods: [] }],
        })),
        plansMatch: captureSync(() => normalizePlans({ plans: [{ key: ownProduct, tier: "lite" }] })),
        plansOther: captureSync(() => normalizePlans({ plans: [{ key: otherProduct, tier: "pro" }] })),
        plansEmpty: captureSync(() => normalizePlans({ plans: [] })),
        plansNull: captureSync(() => normalizePlans(null)),
      };
      return cases;
    };
    return {
      coding: runMatrix(coding, coding.normalizeArkCodingPlanResponse, coding.normalizeArkPlansResponse, "coding-plan", "agent-plan"),
      agent: runMatrix(agent, agent.normalizeArkAgentPlanResponse, agent.normalizeArkAgentPlansResponse, "agent-plan", "coding-plan"),
      agentAliases: {
        plansAlias: captureSync(() => agent.normalizeArkPlansResponse({ plans: [{ key: "agent-plan", tier: "max" }] })),
        codingAlias: captureSync(() => agent.normalizeArkCodingPlanResponse(codingUsageBody({ nowMs }))),
      },
    };
  });

  assert.equal(out.coding.fullCoding.ok, true);
  assert.equal(out.coding.fullCoding.value.plan_label, null);
  assert.equal(out.coding.fullCoding.value.primary_window.used_percent, 32.7377);
  assert.equal(out.coding.fullCoding.value.primary_window.reset_at, iso(NOW_MS + 3 * 3600_000));
  assert.equal(out.coding.fullCoding.value.secondary_window.used_percent, 15.670588333333333);
  assert.equal(out.coding.fullCoding.value.tertiary_window.used_percent, 8.179090833333333);
  assert.equal(out.coding.fullCoding.value.profile_identity, "coding-plan_test_region_personal:test-user-001");
  assert.equal(out.coding.otherProductIgnored.value, null);
  assert.equal(out.coding.unsubscribed.value, null);
  assert.equal(out.coding.nullBody.ok, false);
  assert.match(out.coding.nullBody.error.message, /^Ark Coding Plan response is not an object\.$/);
  assert.match(out.coding.unusablePeriods.error.message, /^Ark Coding Plan response contains no usable quota periods\.$/);
  assert.equal(out.coding.plansMatch.value, "lite");
  assert.equal(out.coding.plansOther.value, null);

  assert.equal(out.agent.fullAgent.value.plan_label, "Medium");
  assert.equal(out.agent.fullAgent.value.primary_window.used_percent, 2.5);
  assert.equal(out.agent.fullAgent.value.secondary_window.used_percent, 17.03162857142857);
  assert.equal(out.agent.fullAgent.value.tertiary_window.used_percent, 5.961069999999999);
  assert.equal(out.agent.fullAgent.value.profile_identity, "agent-plan_cn-beijing_personal:test-user-001");
  assert.equal(out.agent.missingPercent.value.primary_window.used_percent, 0);
  assert.equal(out.agent.missingPercent.value.secondary_window.used_percent, (5961.07 / 35000) * 100);
  assert.equal(out.agent.missingPercent.value.tertiary_window.used_percent, (5961.07 / 100000) * 100);
  assert.equal(out.agent.numericResetSeconds.value.primary_window.reset_at, new Date(1796190086 * 1000).toISOString());
  assert.equal(out.agent.numericResetSeconds.value.secondary_window.reset_at, new Date(1796190086000).toISOString());
  assert.equal(out.agent.numericResetSeconds.value.tertiary_window.reset_at, null);
  assert.equal(out.agent.dailySkipped.value.primary_window.used_percent, 2.5);
  assert.equal(out.agent.teamProductIgnored.value, null);
  assert.equal(out.agent.otherProductIgnored.value, null);
  assert.equal(out.agent.unsubscribed.value, null);
  assert.equal(out.agent.emptyItems.value, null);
  assert.equal(out.agent.nullBody.ok, false);
  assert.match(out.agent.nullBody.error.message, /^Ark Agent Plan response is not an object\.$/);
  assert.match(out.agent.unusablePeriods.error.message, /^Ark Agent Plan response contains no usable quota periods\.$/);
  assert.equal(out.agent.plansMatch.value, "lite");
  assert.equal(out.agent.plansOther.value, null);
  assert.equal(out.agent.plansNull.value, null);
  assert.equal(out.agentAliases.plansAlias.value, "max");
  assert.equal(out.agentAliases.codingAlias.value, null);
});

test("E3-B parity: shared pure helpers and install evidence", async (t) => {
  const out = await runParityScenario(t, async ({ coding, agent, home }) => {
    const percentCases = [
      { percent: null, used: 250, total: 1000 },
      { percent: "", used: 250, total: 1000 },
      { percent: undefined, used: 1, total: 4 },
      { percent: 0 },
      { percent: 10, used: 250, total: 1000 },
      { percent: "abc", used: 3, total: 4 },
      { percent: null },
      { used: 5, total: 0 },
      {},
    ];
    const profileCases = [
      { profile: "coding-plan_test_region_personal", user_id: "test-user-001" },
      { name: "coding-plan_cn-beijing_personal", owner_trn: "trn:iam::1234567890:root", identity_key: "volc-1234567890" },
      { name: "p", identity_key: "volc-9876543210" },
      { profile: { name: "p2", userId: "u2" } },
      { profile: { profile_name: "p3", user_id: "u3" } },
      {},
      null,
    ];
    const productCases = [
      [{ product: "coding-plan", subscribed: true }, { product: "agent-plan", subscribed: true }],
      [{ product: "coding-plan", subscribed: false }],
      [{ product: "coding-plan-team", subscribed: true }],
      [],
    ];
    const mkEvidence = (name) => {
      const dir = path.join(home, name);
      fs.mkdirSync(dir, { recursive: true });
      return dir;
    };
    const emptyHome = path.join(home, "empty-home");
    fs.mkdirSync(emptyHome, { recursive: true });
    const dotArkcliHome = path.join(home, "dot-arkcli-home");
    fs.mkdirSync(path.join(dotArkcliHome, ".arkcli"), { recursive: true });
    const xdgHome = path.join(home, "xdg-home");
    fs.mkdirSync(path.join(xdgHome, ".config", "arkcli"), { recursive: true });
    const winHome = path.join(home, "win-home");
    fs.mkdirSync(path.join(winHome, "AppData", "Roaming", "arkcli"), { recursive: true });
    const fileNotDirHome = path.join(home, "file-home");
    fs.mkdirSync(fileNotDirHome, { recursive: true });
    fs.writeFileSync(path.join(fileNotDirHome, ".arkcli"), "not a dir");
    mkEvidence("unused");

    return {
      percent: {
        coding: percentCases.map((c) => String(coding.percentFromPeriod(c))),
        agent: percentCases.map((c) => String(agent.percentFromPeriod(c))),
      },
      profile: {
        coding: profileCases.map((c) => coding.arkProfileIdentity(c)),
        agent: profileCases.map((c) => agent.arkProfileIdentity(c)),
      },
      product: {
        coding: productCases.map((c) => coding.resolveArkProductItem(c)?.product ?? null),
        agent: productCases.map((c) => agent.resolveArkProductItem(c)?.product ?? null),
      },
      evidence: {
        coding: {
          empty: coding.hasArkCliInstallEvidence({ home: emptyHome, platform: "linux" }),
          dot: coding.hasArkCliInstallEvidence({ home: dotArkcliHome, platform: "linux" }),
          xdg: coding.hasArkCliInstallEvidence({ home: xdgHome, platform: "darwin" }),
          win: coding.hasArkCliInstallEvidence({ home: winHome, platform: "win32" }),
          file: coding.hasArkCliInstallEvidence({ home: fileNotDirHome, platform: "linux" }),
        },
        agent: {
          empty: agent.hasArkCliInstallEvidence({ home: emptyHome, platform: "linux" }),
          dot: agent.hasArkCliInstallEvidence({ home: dotArkcliHome, platform: "linux" }),
          xdg: agent.hasArkCliInstallEvidence({ home: xdgHome, platform: "darwin" }),
          win: agent.hasArkCliInstallEvidence({ home: winHome, platform: "win32" }),
          file: agent.hasArkCliInstallEvidence({ home: fileNotDirHome, platform: "linux" }),
        },
      },
    };
  });

  assert.deepEqual(out.percent.coding, ["25", "25", "25", "0", "10", "75", "NaN", "NaN", "NaN"]);
  assert.deepEqual(out.percent.agent, out.percent.coding);
  assert.equal(out.profile.coding[0], "coding-plan_test_region_personal:test-user-001");
  assert.equal(out.profile.coding[1], "coding-plan_cn-beijing_personal:1234567890");
  assert.equal(out.profile.coding[2], "p:9876543210");
  assert.equal(out.profile.coding[3], "p2:u2");
  assert.equal(out.profile.coding[4], "p3:u3");
  assert.equal(out.profile.coding[5], null);
  assert.equal(out.profile.coding[6], null);
  assert.deepEqual(out.product.coding, ["coding-plan", null, null, null]);
  assert.deepEqual(out.product.agent, ["agent-plan", null, null, null]);
  assert.deepEqual(out.evidence.coding, { empty: false, dot: true, xdg: true, win: true, file: false });
  assert.deepEqual(out.evidence.agent, out.evidence.coding);
});

test("E3-B parity: cache roundtrip, expiry and identity guard for both providers", async (t) => {
  const out = await runParityScenario(t, async ({ coding, agent, home, nowMs }) => {
    const codingHome = path.join(home, "coding");
    const agentHome = path.join(home, "agent");
    fs.mkdirSync(codingHome, { recursive: true });
    fs.mkdirSync(agentHome, { recursive: true });

    const codingLimits = {
      configured: true,
      error: null,
      plan_label: "Lite",
      product: "coding-plan",
      profile_identity: "coding-profile:1",
      primary_window: { used_percent: 32.7377, reset_at: iso(nowMs + 3 * 3600_000), unit: "calls" },
      secondary_window: { used_percent: 15.6, reset_at: iso(nowMs + 3 * 86400_000), unit: "calls" },
      tertiary_window: { used_percent: 8.1, reset_at: iso(nowMs + 20 * 86400_000), unit: "calls" },
    };
    const agentLimits = {
      configured: true,
      error: null,
      plan_label: "Medium",
      product: "agent-plan",
      profile_identity: "agent-profile:2",
      primary_window: { used_percent: 2.5, reset_at: iso(nowMs + 3 * 3600_000), unit: "calls" },
      secondary_window: null,
      tertiary_window: { used_percent: 6, reset_at: iso(nowMs + 20 * 86400_000), unit: "calls" },
    };

    coding.writeArkCodingPlanLimitsCache(codingLimits, { home: codingHome, nowMs });
    agent.writeArkAgentPlanLimitsCache(agentLimits, { home: agentHome, nowMs });
    // Error / unconfigured writes must be no-ops.
    coding.writeArkCodingPlanLimitsCache({ configured: true, error: "boom" }, { home: codingHome, nowMs });
    agent.writeArkAgentPlanLimitsCache({ configured: false }, { home: agentHome, nowMs });

    const result = {
      codingRoundtrip: coding.readArkCodingPlanLimitsCache({ home: codingHome, nowMs }),
      agentRoundtrip: agent.readArkAgentPlanLimitsCache({ home: agentHome, nowMs }),
      codingProfileMatch: coding.readArkCodingPlanLimitsCache({
        home: codingHome,
        nowMs,
        profileIdentity: "coding-profile:1",
      }),
      codingProfileMismatch: coding.readArkCodingPlanLimitsCache({
        home: codingHome,
        nowMs,
        profileIdentity: "other:9",
      }),
      agentProfileMatch: agent.readArkAgentPlanLimitsCache({
        home: agentHome,
        nowMs,
        profileIdentity: "agent-profile:2",
      }),
      agentProfileMismatch: agent.readArkAgentPlanLimitsCache({
        home: agentHome,
        nowMs,
        profileIdentity: "other:9",
      }),
      missing: coding.readArkCodingPlanLimitsCache({ home: path.join(home, "missing"), nowMs }),
      futureCachedAt: (() => {
        const h = path.join(home, "future");
        coding.writeArkCodingPlanLimitsCache(codingLimits, { home: h, nowMs: nowMs + 120_000 });
        return coding.readArkCodingPlanLimitsCache({ home: h, nowMs });
      })(),
      corrupted: (() => {
        const h = path.join(home, "corrupt");
        fs.mkdirSync(path.join(h, ".tokentracker", "tracker"), { recursive: true });
        fs.writeFileSync(path.join(h, ".tokentracker", "tracker", "ark-coding-plan-limits-cache.json"), "{bad");
        return coding.readArkCodingPlanLimitsCache({ home: h, nowMs });
      })(),
      files: {
        coding: snapshotCacheFiles(codingHome),
        agent: snapshotCacheFiles(agentHome),
      },
    };

    // Expired reset windows are dropped; undated windows expire after 12h.
    const expiredHome = path.join(home, "expired");
    coding.writeArkCodingPlanLimitsCache({
      configured: true,
      plan_label: "Lite",
      profile_identity: "p:1",
      primary_window: { used_percent: 100, reset_at: iso(nowMs - 60_000), unit: "calls" },
      secondary_window: { used_percent: 50, reset_at: iso(nowMs + 60_000), unit: "calls" },
      tertiary_window: { used_percent: 10, reset_at: iso(nowMs - 60_000), unit: "calls" },
    }, { home: expiredHome, nowMs });
    result.expiredPartial = coding.readArkCodingPlanLimitsCache({ home: expiredHome, nowMs });
    const allExpiredHome = path.join(home, "all-expired");
    coding.writeArkCodingPlanLimitsCache({
      configured: true,
      plan_label: "Lite",
      primary_window: { used_percent: 100, reset_at: iso(nowMs - 60_000), unit: "calls" },
    }, { home: allExpiredHome, nowMs });
    result.expiredAll = coding.readArkCodingPlanLimitsCache({ home: allExpiredHome, nowMs });
    const undatedHome = path.join(home, "undated");
    coding.writeArkCodingPlanLimitsCache({
      configured: true,
      primary_window: { used_percent: 90, reset_at: null, unit: "calls" },
      secondary_window: { used_percent: 20, reset_at: iso(nowMs + 86400_000), unit: "calls" },
    }, { home: undatedHome, nowMs: nowMs - 13 * 3600_000 });
    result.undated = coding.readArkCodingPlanLimitsCache({ home: undatedHome, nowMs });

    // Historical cache shape compatibility: raw JSON payload written in the
    // pre-refactor field order/shape must still be readable by both providers.
    const legacyHome = path.join(home, "legacy-cache-shape");
    const legacyTrackerDir = path.join(legacyHome, ".tokentracker", "tracker");
    fs.mkdirSync(legacyTrackerDir, { recursive: true });
    const legacyWindow = { used_percent: 33, reset_at: iso(nowMs + 3600_000), unit: "calls" };
    fs.writeFileSync(path.join(legacyTrackerDir, "ark-coding-plan-limits-cache.json"), JSON.stringify({
      plan_label: "Lite",
      product: "coding-plan",
      profile_identity: "legacy-coding:1",
      primary_window: legacyWindow,
      secondary_window: null,
      tertiary_window: null,
      cached_at: iso(nowMs - 1000),
    }, null, 2));
    fs.writeFileSync(path.join(legacyTrackerDir, "ark-agent-plan-limits-cache.json"), JSON.stringify({
      plan_label: "Medium",
      product: "agent-plan",
      profile_identity: "legacy-agent:2",
      primary_window: { used_percent: 44, reset_at: iso(nowMs + 3600_000), unit: "calls" },
      secondary_window: null,
      tertiary_window: null,
      cached_at: iso(nowMs - 1000),
    }, null, 2));
    result.legacyCodingRead = coding.readArkCodingPlanLimitsCache({
      home: legacyHome,
      nowMs,
      profileIdentity: "legacy-coding:1",
    });
    result.legacyAgentRead = agent.readArkAgentPlanLimitsCache({
      home: legacyHome,
      nowMs,
      profileIdentity: "legacy-agent:2",
    });

    return result;
  });

  assert.equal(out.codingRoundtrip.cached, true);
  assert.equal(out.codingRoundtrip.stale, true);
  assert.equal(out.codingRoundtrip.source, "disk-cache");
  assert.equal(out.codingRoundtrip.plan_label, "Lite");
  assert.equal(out.codingRoundtrip.primary_window.used_percent, 32.7377);
  assert.equal(out.codingRoundtrip.cached_at, iso(NOW_MS));
  assert.equal(out.agentRoundtrip.cached, true);
  assert.equal(out.agentRoundtrip.plan_label, "Medium");
  assert.equal(out.agentRoundtrip.secondary_window, null);
  assert.equal(out.codingProfileMatch.primary_window.used_percent, 32.7377);
  assert.equal(out.codingProfileMismatch, null);
  assert.equal(out.agentProfileMatch.primary_window.used_percent, 2.5);
  assert.equal(out.agentProfileMismatch, null);
  assert.equal(out.missing, null);
  assert.equal(out.futureCachedAt, null);
  assert.equal(out.corrupted, null);
  assert.deepEqual(Object.keys(out.files.coding), ["ark-coding-plan-limits-cache.json"]);
  assert.deepEqual(Object.keys(out.files.agent), ["ark-agent-plan-limits-cache.json"]);
  assert.equal(out.expiredPartial.primary_window, null);
  assert.equal(out.expiredPartial.secondary_window.used_percent, 50);
  assert.equal(out.expiredPartial.tertiary_window, null);
  assert.equal(out.expiredAll, null);
  assert.equal(out.undated.primary_window, null);
  assert.equal(out.undated.secondary_window.used_percent, 20);
  assert.equal(out.legacyCodingRead.cached, true);
  assert.equal(out.legacyCodingRead.plan_label, "Lite");
  assert.equal(out.legacyCodingRead.primary_window.used_percent, 33);
  assert.equal(out.legacyAgentRead.cached, true);
  assert.equal(out.legacyAgentRead.plan_label, "Medium");
  assert.equal(out.legacyAgentRead.primary_window.used_percent, 44);
});

test("E3-B parity: fetch success path, tier lookup and CLI options for both providers", async (t) => {
  const out = await runParityScenario(t, async ({ coding, agent, home, nowMs }) => {
    const codingHome = path.join(home, "coding");
    const agentHome = path.join(home, "agent");
    fs.mkdirSync(path.join(codingHome, ".arkcli"), { recursive: true });
    fs.mkdirSync(path.join(agentHome, ".arkcli"), { recursive: true });

    const controller = new AbortController();
    const codingRunner = makeMockRunner({
      usageBodies: { default: codingUsageBody({ nowMs }) },
      plansStdout: JSON.stringify({ plans: [{ key: "coding-plan", tier: "lite" }] }),
      profileStdout: { profile: "coding-plan_test_region_personal", user_id: "test-user-001" },
    });
    const codingResult = await coding.fetchArkCodingPlanLimits({
      commandRunner: codingRunner,
      home: codingHome,
      nowMs,
      signal: controller.signal,
    });
    const codingSignalOk = codingRunner.calls
      .filter((call) => /arkcli/i.test(call.command))
      .every((call) => call.options.hasSignal === true);

    const codingTierHome = path.join(home, "coding-tier");
    fs.mkdirSync(path.join(codingTierHome, ".arkcli"), { recursive: true });
    const codingTierRunner = makeMockRunner({
      usageBodies: { default: codingUsageBody({ nowMs, withTier: true }) },
      plansStdout: JSON.stringify({ plans: [{ key: "coding-plan", tier: "pro" }] }),
    });
    const codingTierResult = await coding.fetchArkCodingPlanLimits({
      commandRunner: codingTierRunner,
      home: codingTierHome,
      nowMs,
    });

    const agentRunner = makeMockRunner({
      usageBodies: { default: agentUsageBody({ nowMs, withTier: false }) },
      plansStdout: JSON.stringify({ plans: [{ key: "agent-plan", tier: "max" }] }),
      profileStdout: { profile: "agent-plan_cn-beijing_personal", user_id: "test-user-001" },
    });
    const agentResult = await agent.fetchArkAgentPlanLimits({
      commandRunner: agentRunner,
      home: agentHome,
      nowMs,
    });

    const winHome = path.join(home, "win");
    fs.mkdirSync(path.join(winHome, ".arkcli"), { recursive: true });
    const winRunner = makeMockRunner({
      win32: true,
      usageBodies: { default: agentUsageBody({ nowMs, withTier: true }) },
    });
    const winResult = await agent.fetchArkAgentPlanLimits({
      commandRunner: winRunner,
      home: winHome,
      nowMs,
      platform: "win32",
    });

    const summarizeCalls = (runner) => runner.calls.map((call) => ({
      command: /arkcli/i.test(call.command) ? "arkcli" : call.command,
      args: call.args,
      options: call.options,
    }));

    return {
      codingResult,
      codingCalls: summarizeCalls(codingRunner),
      codingSignalOk,
      codingTierResult,
      codingTierCalls: summarizeCalls(codingTierRunner),
      agentResult,
      agentCalls: summarizeCalls(agentRunner),
      winResult,
      winCalls: summarizeCalls(winRunner),
      files: {
        coding: snapshotCacheFiles(codingHome),
        agent: snapshotCacheFiles(agentHome),
        win: snapshotCacheFiles(winHome),
      },
    };
  });

  assert.equal(out.codingResult.configured, true);
  assert.equal(out.codingResult.error, null);
  assert.equal(out.codingResult.plan_label, "Lite");
  assert.equal(out.codingResult.primary_window.used_percent, 32.7377);
  assert.equal(out.codingSignalOk, true);
  assert.equal(out.codingTierResult.plan_label, "Lite");
  const callKinds = (calls) => calls.map((c) => (c.command === "arkcli" ? c.args[0] : c.command));
  const discoveryCommand = process.platform === "win32" ? "where" : "which";
  assert.deepEqual(
    callKinds(out.codingTierCalls),
    [discoveryCommand, "usage"],
  );
  assert.deepEqual(
    callKinds(out.codingCalls),
    [discoveryCommand, "usage", "plans"],
  );
  const usageCall = out.codingCalls.find((c) => c.args[0] === "usage");
  assert.equal(usageCall.command, "arkcli");
  assert.deepEqual(usageCall.args, ["usage", "plan", "--format", "json"]);
  assert.equal(usageCall.options.platform, process.platform);
  assert.equal(usageCall.options.useShell, process.platform === "win32");
  assert.equal(usageCall.options.timeout, 10_000);
  assert.equal(usageCall.options.killProcessGroup, true);
  assert.equal(usageCall.options.hasSignal, true);
  const profileCall = out.codingCalls.find((c) => c.args[0] === "profile");
  assert.equal(profileCall, undefined, "happy path must not call profile show");
  assert.equal(out.agentResult.plan_label, "Max");
  assert.equal(out.agentResult.primary_window.used_percent, 2.5);
  assert.deepEqual(
    callKinds(out.agentCalls),
    [discoveryCommand, "usage", "plans"],
  );
  assert.equal(out.winResult.plan_label, "Medium");
  const whereCall = out.winCalls.find((c) => c.command === "where");
  assert.ok(whereCall);
  assert.deepEqual(whereCall.args, ["arkcli"]);
  assert.equal(whereCall.options.useShell, false);
  const winArkCalls = out.winCalls.filter((c) => c.command === "arkcli");
  assert.ok(winArkCalls.length >= 1);
  assert.ok(winArkCalls.every((c) => c.options.platform === "win32" && c.options.useShell === true));
  assert.ok(out.files.coding["ark-coding-plan-limits-cache.json"]);
  assert.ok(out.files.agent["ark-agent-plan-limits-cache.json"]);
  assert.ok(out.files.win["ark-agent-plan-limits-cache.json"]);
  const codingCache = JSON.parse(out.files.coding["ark-coding-plan-limits-cache.json"]);
  assert.equal(codingCache.plan_label, "Lite");
  assert.equal(codingCache.profile_identity, "coding-plan_test_region_personal:test-user-001");
  assert.equal(codingCache.cached_at, iso(NOW_MS));
});

test("E3-B parity: install-evidence gating, global-bin discovery and signal forwarding", async (t) => {
  const out = await runParityScenario(t, async ({ coding, agent, home, nowMs }) => {
    const noEvidenceHome = path.join(home, "no-evidence");
    fs.mkdirSync(noEvidenceHome, { recursive: true });
    const calls = [];
    const countingRunner = (command, args, options) => {
      calls.push({ command, args, options });
      return makeMockRunner()(command, args, options);
    };
    const noEvidence = await coding.fetchArkCodingPlanLimits({
      commandRunner: countingRunner,
      home: noEvidenceHome,
      nowMs,
      globalBinDirs: [],
    });
    const noEvidenceCalls = calls.length;

    const missingHome = path.join(home, "missing");
    fs.mkdirSync(path.join(missingHome, ".arkcli"), { recursive: true });
    const missing = await coding.fetchArkCodingPlanLimits({
      commandRunner: makeMockRunner({ which: false }),
      home: missingHome,
      nowMs,
      globalBinDirs: [],
    });

    const binDir = path.join(home, "bin");
    fs.mkdirSync(binDir, { recursive: true });
    const fakeArkcli = path.join(binDir, "arkcli");
    fs.writeFileSync(fakeArkcli, "#!/bin/sh\n");
    const globalRunner = makeMockRunner({
      which: false,
      usageBodies: { default: codingUsageBody({ nowMs, withTier: true }) },
    });
    const globalResult = await coding.fetchArkCodingPlanLimits({
      commandRunner: globalRunner,
      home: path.join(home, "global-home"),
      nowMs,
      globalBinDirs: [binDir],
    });

    const controller = new AbortController();
    const signalRunner = makeMockRunner({
      usageBodies: { default: agentUsageBody({ nowMs, withTier: true }) },
    });
    const signalHome = path.join(home, "signal");
    fs.mkdirSync(path.join(signalHome, ".arkcli"), { recursive: true });
    const signalResult = await agent.fetchArkAgentPlanLimits({
      commandRunner: signalRunner,
      home: signalHome,
      nowMs,
      signal: controller.signal,
    });
    const allSignalsForwarded = signalRunner.calls.every((call) => call.options?.hasSignal === true);

    return {
      noEvidence,
      noEvidenceCalls,
      missing,
      globalResult,
      globalCalls: globalRunner.calls.map((call) => ({
        command: /arkcli/i.test(call.command) ? "arkcli" : call.command,
        args: call.args,
        options: call.options,
      })),
      signalResult,
      allSignalsForwarded,
    };
  });

  assert.deepEqual(out.noEvidence, { configured: false });
  assert.equal(out.noEvidenceCalls, 0);
  assert.deepEqual(out.missing, { configured: false });
  assert.equal(out.globalResult.configured, true);
  assert.equal(out.globalResult.plan_label, "Lite");
  assert.deepEqual(
    out.globalCalls.map((c) => c.command),
    ["arkcli"],
  );
  assert.equal(out.signalResult.configured, true);
  assert.equal(out.allSignalsForwarded, true);
});

test("E3-B parity: unsubscribe drops only own cache; ambiguous and sibling payloads preserve it", async (t) => {
  const out = await runParityScenario(t, async ({ coding, agent, home, nowMs }) => {
    const codingHome = path.join(home, "coding");
    const agentHome = path.join(home, "agent");
    fs.mkdirSync(path.join(codingHome, ".arkcli"), { recursive: true });
    fs.mkdirSync(path.join(agentHome, ".arkcli"), { recursive: true });
    const seedCoding = {
      configured: true,
      plan_label: "Lite",
      profile_identity: "coding-profile:1",
      primary_window: { used_percent: 42, reset_at: iso(nowMs + 3600_000), unit: "calls" },
    };
    const seedAgent = {
      configured: true,
      plan_label: "Medium",
      profile_identity: "agent-profile:2",
      primary_window: { used_percent: 25, reset_at: iso(nowMs + 3600_000), unit: "calls" },
    };
    coding.writeArkCodingPlanLimitsCache(seedCoding, { home: codingHome, nowMs });
    agent.writeArkAgentPlanLimitsCache(seedAgent, { home: agentHome, nowMs });

    // Sibling product explicitly unsubscribed must not touch the other cache.
    const siblingUnsub = await coding.fetchArkCodingPlanLimits({
      commandRunner: makeMockRunner({
        usageBodies: {
          default: codingUsageBody({ nowMs, product: "agent-plan", subscribed: false }),
        },
      }),
      home: codingHome,
      nowMs,
    });
    const codingCacheAfterSibling = fs.existsSync(
      path.join(codingHome, ".tokentracker", "tracker", "ark-coding-plan-limits-cache.json"),
    );

    // Ambiguous payloads never destroy the cache.
    const ambiguousResults = [];
    for (const body of [{}, { items: [] }, { items: [{ product: "some-other-plan", subscribed: true }] }]) {
      ambiguousResults.push(await coding.fetchArkCodingPlanLimits({
        commandRunner: makeMockRunner({ usageBodies: { default: body } }),
        home: codingHome,
        nowMs,
      }));
    }
    const codingCacheAfterAmbiguous = fs.existsSync(
      path.join(codingHome, ".tokentracker", "tracker", "ark-coding-plan-limits-cache.json"),
    );

    // Explicit own-product unsubscribe drops own cache only.
    const codingUnsub = await coding.fetchArkCodingPlanLimits({
      commandRunner: makeMockRunner({
        usageBodies: { default: codingUsageBody({ nowMs, subscribed: false }) },
      }),
      home: codingHome,
      nowMs,
    });
    const codingCacheAfterUnsub = fs.existsSync(
      path.join(codingHome, ".tokentracker", "tracker", "ark-coding-plan-limits-cache.json"),
    );
    const agentCacheAfterCodingUnsub = fs.existsSync(
      path.join(agentHome, ".tokentracker", "tracker", "ark-agent-plan-limits-cache.json"),
    );
    const agentUnsub = await agent.fetchArkAgentPlanLimits({
      commandRunner: makeMockRunner({
        usageBodies: { default: agentUsageBody({ nowMs, subscribed: false }) },
      }),
      home: agentHome,
      nowMs,
    });
    const agentCacheAfterUnsub = fs.existsSync(
      path.join(agentHome, ".tokentracker", "tracker", "ark-agent-plan-limits-cache.json"),
    );

    // Retired plan must not resurrect from cache after a later failure.
    coding.writeArkCodingPlanLimitsCache(seedCoding, { home: codingHome, nowMs });
    await coding.fetchArkCodingPlanLimits({
      commandRunner: makeMockRunner({
        usageBodies: { default: codingUsageBody({ nowMs, subscribed: false }) },
      }),
      home: codingHome,
      nowMs,
    });
    const afterUnsubFailure = await coding.fetchArkCodingPlanLimits({
      commandRunner: makeMockRunner({
        usageError: new Error("ETIMEDOUT"),
        usageStatus: null,
        usageStderr: "",
      }),
      home: codingHome,
      nowMs,
    });

    return {
      siblingUnsub,
      codingCacheAfterSibling,
      ambiguousResults,
      codingCacheAfterAmbiguous,
      codingUnsub,
      codingCacheAfterUnsub,
      agentCacheAfterCodingUnsub,
      agentUnsub,
      agentCacheAfterUnsub,
      afterUnsubFailure,
    };
  });

  assert.deepEqual(out.siblingUnsub, { configured: false });
  assert.equal(out.codingCacheAfterSibling, true);
  assert.ok(out.ambiguousResults.every((r) => r.configured === false));
  assert.equal(out.codingCacheAfterAmbiguous, true);
  assert.deepEqual(out.codingUnsub, { configured: false });
  assert.equal(out.codingCacheAfterUnsub, false);
  assert.equal(out.agentCacheAfterCodingUnsub, true);
  assert.deepEqual(out.agentUnsub, { configured: false });
  assert.equal(out.agentCacheAfterUnsub, false);
  assert.equal(out.afterUnsubFailure.stale, undefined);
  assert.equal(out.afterUnsubFailure.cached, undefined);
  assert.match(out.afterUnsubFailure.error, /ETIMEDOUT/);
});

test("E3-B parity: failure fallback, identity guard, stderr trim and error wording", async (t) => {
  const out = await runParityScenario(t, async ({ coding, agent, home, nowMs }) => {
    const setupHome = (name, withArkcli = true) => {
      const dir = path.join(home, name);
      if (withArkcli) fs.mkdirSync(path.join(dir, ".arkcli"), { recursive: true });
      else fs.mkdirSync(dir, { recursive: true });
      return dir;
    };
    const seedCache = (mod, writeName, dir) => {
      mod[writeName]({
        configured: true,
        plan_label: "Lite",
        profile_identity: "coding-plan_test_region_personal:test-user-001",
        primary_window: { used_percent: 42, reset_at: iso(nowMs + 3600_000), unit: "calls" },
      }, { home: dir, nowMs });
    };

    // 1) Command error with cache -> stale disk-cache result.
    const cachedHome = setupHome("cached");
    seedCache(coding, "writeArkCodingPlanLimitsCache", cachedHome);
    const cachedFallback = await coding.fetchArkCodingPlanLimits({
      commandRunner: makeMockRunner({
        usageError: new Error("ETIMEDOUT"),
        usageStatus: null,
      }),
      home: cachedHome,
      nowMs,
    });

    // 2) Command error without cache -> surfaced error.
    const errHome = setupHome("err");
    const errResult = await coding.fetchArkCodingPlanLimits({
      commandRunner: makeMockRunner({
        usageError: new Error("ETIMEDOUT"),
        usageStatus: null,
      }),
      home: errHome,
      nowMs,
    });

    // 3) Exit 127 with long stderr -> actionable hint + trimmed stderr.
    const longStderr = "x".repeat(450);
    const exit127Home = setupHome("exit127");
    const exit127Result = await agent.fetchArkAgentPlanLimits({
      commandRunner: makeMockRunner({
        usageStatus: 127,
        usageStderr: longStderr,
      }),
      home: exit127Home,
      nowMs,
    });

    // 4) Exit 127 with cache -> stale result.
    const exit127CachedHome = setupHome("exit127-cached");
    agent.writeArkAgentPlanLimitsCache({
      configured: true,
      plan_label: "Medium",
      primary_window: { used_percent: 25, reset_at: iso(nowMs + 3600_000), unit: "calls" },
    }, { home: exit127CachedHome, nowMs });
    const exit127Cached = await agent.fetchArkAgentPlanLimits({
      commandRunner: makeMockRunner({
        usageStatus: 127,
        usageStderr: "command not found",
        profileStatus: 127,
      }),
      home: exit127CachedHome,
      nowMs,
    });

    // 5) Invalid JSON / non-object / unusable periods.
    const invalidJson = await coding.fetchArkCodingPlanLimits({
      commandRunner: makeMockRunner({ usageBodies: { default: "{not-json" } }),
      home: setupHome("invalid-json"),
      nowMs,
    });
    const nonObject = await agent.fetchArkAgentPlanLimits({
      commandRunner: makeMockRunner({ usageBodies: { default: "null" } }),
      home: setupHome("non-object"),
      nowMs,
    });
    const unusable = await coding.fetchArkCodingPlanLimits({
      commandRunner: makeMockRunner({
        usageBodies: {
          default: { items: [{ product: "coding-plan", subscribed: true, periods: [] }] },
        },
      }),
      home: setupHome("unusable"),
      nowMs,
    });

    // 6) Profile identity mismatch refuses cache; profile failure is fail-open.
    const mismatchHome = setupHome("mismatch");
    seedCache(coding, "writeArkCodingPlanLimitsCache", mismatchHome);
    const mismatchResult = await coding.fetchArkCodingPlanLimits({
      commandRunner: makeMockRunner({
        usageError: new Error("ETIMEDOUT"),
        usageStatus: null,
        profileStdout: { profile: "coding-plan_test_region_personal", user_id: "other-user" },
      }),
      home: mismatchHome,
      nowMs,
    });
    const profileFailedHome = setupHome("profile-failed");
    seedCache(coding, "writeArkCodingPlanLimitsCache", profileFailedHome);
    const profileFailedResult = await coding.fetchArkCodingPlanLimits({
      commandRunner: makeMockRunner({
        usageError: new Error("ETIMEDOUT"),
        usageStatus: null,
        profileStatus: 1,
      }),
      home: profileFailedHome,
      nowMs,
    });

    // 7) Plans get failure leaves plan_label null but keeps live windows.
    const plansFail = await coding.fetchArkCodingPlanLimits({
      commandRunner: makeMockRunner({
        usageBodies: { default: codingUsageBody({ nowMs }) },
        plansStatus: 1,
      }),
      home: setupHome("plans-fail"),
      nowMs,
    });

    // 8) Expired cache is not served as stale data.
    const expiredHome = setupHome("expired");
    coding.writeArkCodingPlanLimitsCache({
      configured: true,
      plan_label: "Lite",
      profile_identity: "coding-plan_test_region_personal:test-user-001",
      primary_window: { used_percent: 100, reset_at: iso(nowMs - 60_000), unit: "calls" },
    }, { home: expiredHome, nowMs });
    const expiredResult = await coding.fetchArkCodingPlanLimits({
      commandRunner: makeMockRunner({
        usageError: new Error("ETIMEDOUT"),
        usageStatus: null,
      }),
      home: expiredHome,
      nowMs,
    });

    return {
      cachedFallback,
      errResult,
      exit127Result,
      exit127Cached,
      invalidJson,
      nonObject,
      unusable,
      mismatchResult,
      profileFailedResult,
      plansFail,
      expiredResult,
    };
  });

  assert.equal(out.cachedFallback.cached, true);
  assert.equal(out.cachedFallback.stale, true);
  assert.equal(out.cachedFallback.source, "disk-cache");
  assert.equal(out.cachedFallback.primary_window.used_percent, 42);
  assert.equal(out.errResult.configured, true);
  assert.match(out.errResult.error, /ETIMEDOUT/);
  assert.match(out.exit127Result.error, /check its runtime\/PATH or update arkcli: npm i -g @volcengine\/ark-cli: x{400}…$/);
  assert.equal(out.exit127Result.error.includes("x".repeat(401)), false);
  assert.equal(out.exit127Cached.cached, true);
  assert.equal(out.exit127Cached.primary_window.used_percent, 25);
  assert.match(out.invalidJson.error, /^arkcli usage plan returned invalid JSON\.$/);
  assert.match(out.nonObject.error, /^Ark Agent Plan response is not an object\.$/);
  assert.match(out.unusable.error, /^Ark Coding Plan response contains no usable quota periods\.$/);
  assert.equal(out.mismatchResult.stale, undefined);
  assert.match(out.mismatchResult.error, /ETIMEDOUT/);
  assert.equal(out.profileFailedResult.cached, true);
  assert.equal(out.profileFailedResult.primary_window.used_percent, 42);
  assert.equal(out.plansFail.configured, true);
  assert.equal(out.plansFail.plan_label, null);
  assert.equal(out.plansFail.primary_window.used_percent, 32.7377);
  assert.equal(out.expiredResult.stale, undefined);
  assert.match(out.expiredResult.error, /ETIMEDOUT/);
});

test("E3-B parity: drained provider budget returns plan-specific timeout without arkcli spawn", async (t) => {
  const out = await runParityScenario(t, async ({ coding, agent, home, nowMs }) => {
    const codingHome = path.join(home, "coding");
    const agentHome = path.join(home, "agent");
    fs.mkdirSync(path.join(codingHome, ".arkcli"), { recursive: true });
    fs.mkdirSync(path.join(agentHome, ".arkcli"), { recursive: true });
    const codingRunner = makeMockRunner();
    const agentRunner = makeMockRunner();
    const codingResult = await coding.fetchArkCodingPlanLimits({
      commandRunner: codingRunner,
      home: codingHome,
      nowMs,
      providerTimeoutMs: 1_500,
    });
    const agentResult = await agent.fetchArkAgentPlanLimits({
      commandRunner: agentRunner,
      home: agentHome,
      nowMs,
      providerTimeoutMs: 1_500,
    });
    return {
      codingResult,
      codingArkSpawns: codingRunner.calls.filter((c) => /arkcli/i.test(c.command)).map((c) => c.args),
      agentResult,
      agentArkSpawns: agentRunner.calls.filter((c) => /arkcli/i.test(c.command)).map((c) => c.args),
    };
  });

  assert.deepEqual(out.codingResult, {
    configured: true,
    error: "Ark Coding Plan provider timed out before arkcli could run.",
  });
  assert.deepEqual(out.codingArkSpawns, []);
  assert.deepEqual(out.agentResult, {
    configured: true,
    error: "Ark Agent Plan provider timed out before arkcli could run.",
  });
  assert.deepEqual(out.agentArkSpawns, []);
});

test("E3-B parity: concurrent Coding/Agent isolation across shared home, caches, unsubscribe, identity, fallback and budgets", async (t) => {
  const out = await runParityScenario(t, async ({ coding, agent, home, nowMs }) => {
    const setup = (name) => {
      const dir = path.join(home, name);
      fs.mkdirSync(path.join(dir, ".arkcli"), { recursive: true });
      return dir;
    };
    const seed = (mod, writeName, dir, { planLabel, profileIdentity, percent }) => {
      mod[writeName]({
        configured: true,
        plan_label: planLabel,
        product: planLabel === "Lite" ? "coding-plan" : "agent-plan",
        profile_identity: profileIdentity,
        primary_window: { used_percent: percent, reset_at: iso(nowMs + 3600_000), unit: "calls" },
      }, { home: dir, nowMs });
    };
    const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

    // A. Same home, same mock response containing BOTH products, concurrent calls.
    const concurrentHome = setup("concurrent");
    const combinedUsage = {
      viewer: { auth_method: "sso", user_id: "shared-user", profile: "shared-profile" },
      items: [
        {
          product: "coding-plan",
          edition: "personal",
          subscribed: true,
          periods: [
            { label: "session", percent: 31, reset_at: iso(nowMs + 3 * 3600_000) },
            { label: "weekly", percent: 12, reset_at: iso(nowMs + 3 * 86400_000) },
            { label: "monthly", percent: 5, reset_at: iso(nowMs + 20 * 86400_000) },
          ],
        },
        {
          product: "agent-plan",
          edition: "personal",
          subscribed: true,
          periods: [
            { label: "5h", percent: 7, reset_at: iso(nowMs + 3 * 3600_000) },
            { label: "weekly", percent: 22, reset_at: iso(nowMs + 3 * 86400_000) },
            { label: "monthly", percent: 9, reset_at: iso(nowMs + 20 * 86400_000) },
            { label: "daily", percent: 50, reset_at: iso(nowMs + 12 * 3600_000) },
          ],
        },
      ],
    };
    const combinedPlans = {
      plans: [
        { key: "coding-plan", tier: "pro" },
        { key: "agent-plan", tier: "medium" },
      ],
    };
    const sharedRunner = makeMockRunner({
      usageBodies: { default: combinedUsage },
      plansStdout: JSON.stringify(combinedPlans),
      profileStdout: { profile: "shared-profile", user_id: "shared-user" },
    });
    const delayedSharedRunner = async (command, args, options) => {
      await delay(5);
      return sharedRunner(command, args, options);
    };
    const [codingConcurrent, agentConcurrent] = await Promise.all([
      coding.fetchArkCodingPlanLimits({ commandRunner: delayedSharedRunner, home: concurrentHome, nowMs }),
      agent.fetchArkAgentPlanLimits({ commandRunner: delayedSharedRunner, home: concurrentHome, nowMs }),
    ]);
    const concurrentFiles = snapshotCacheFiles(concurrentHome);
    const concurrentCaches = Object.fromEntries(
      Object.entries(concurrentFiles).map(([name, raw]) => [name, JSON.parse(raw)]),
    );

    // B. Different cache files in same home do not cross-read or overwrite.
    const cacheHome = setup("cache-isolation");
    seed(coding, "writeArkCodingPlanLimitsCache", cacheHome, { planLabel: "Lite", profileIdentity: "coding:1", percent: 11 });
    seed(agent, "writeArkAgentPlanLimitsCache", cacheHome, { planLabel: "Medium", profileIdentity: "agent:2", percent: 22 });
    const cacheIsolation = {
      codingRead: coding.readArkCodingPlanLimitsCache({ home: cacheHome, nowMs }),
      agentRead: agent.readArkAgentPlanLimitsCache({ home: cacheHome, nowMs }),
      files: snapshotCacheFiles(cacheHome),
    };

    // C. Single-product unsubscribe while sibling succeeds concurrently.
    const unsubHome = setup("unsubscribe");
    seed(coding, "writeArkCodingPlanLimitsCache", unsubHome, { planLabel: "Lite", profileIdentity: "shared-profile:shared-user", percent: 33 });
    seed(agent, "writeArkAgentPlanLimitsCache", unsubHome, { planLabel: "Medium", profileIdentity: "shared-profile:shared-user", percent: 44 });
    const codingUnsubBody = {
      viewer: combinedUsage.viewer,
      items: [{ product: "coding-plan", subscribed: false }],
    };
    const agentLiveBody = {
      viewer: combinedUsage.viewer,
      items: [{
        product: "agent-plan",
        subscribed: true,
        tier: "max",
        periods: [{ label: "5h", percent: 15, reset_at: iso(nowMs + 3 * 3600_000) }],
      }],
    };
    const [codingUnsubResult, agentLiveResult] = await Promise.all([
      coding.fetchArkCodingPlanLimits({
        commandRunner: makeMockRunner({ usageBodies: { default: codingUnsubBody } }),
        home: unsubHome,
        nowMs,
      }),
      agent.fetchArkAgentPlanLimits({
        commandRunner: makeMockRunner({ usageBodies: { default: agentLiveBody } }),
        home: unsubHome,
        nowMs,
      }),
    ]);
    const unsubFiles = snapshotCacheFiles(unsubHome);

    // D. Identity mismatch refuses only mismatched product cache; sibling match serves stale.
    const identityHome = setup("identity");
    seed(coding, "writeArkCodingPlanLimitsCache", identityHome, { planLabel: "Lite", profileIdentity: "coding-a:1", percent: 41 });
    seed(agent, "writeArkAgentPlanLimitsCache", identityHome, { planLabel: "Medium", profileIdentity: "agent-a:2", percent: 26 });
    const identityBefore = snapshotCacheFiles(identityHome);
    const [codingIdentityResult, agentIdentityResult] = await Promise.all([
      coding.fetchArkCodingPlanLimits({
        commandRunner: makeMockRunner({
          usageError: new Error("ETIMEDOUT"),
          usageStatus: null,
          profileStdout: { profile: "coding-a", user_id: "1" },
        }),
        home: identityHome,
        nowMs,
      }),
      agent.fetchArkAgentPlanLimits({
        commandRunner: makeMockRunner({
          usageError: new Error("ETIMEDOUT"),
          usageStatus: null,
          profileStdout: { profile: "agent-b", user_id: "9" },
        }),
        home: identityHome,
        nowMs,
      }),
    ]);
    const identityAfter = snapshotCacheFiles(identityHome);

    // E. Concurrent failure fallback serves each product's own stale cache.
    const fallbackHome = setup("fallback");
    seed(coding, "writeArkCodingPlanLimitsCache", fallbackHome, { planLabel: "Lite", profileIdentity: "coding-f:1", percent: 51 });
    seed(agent, "writeArkAgentPlanLimitsCache", fallbackHome, { planLabel: "Medium", profileIdentity: "agent-f:2", percent: 62 });
    const [codingFallback, agentFallback] = await Promise.all([
      coding.fetchArkCodingPlanLimits({
        commandRunner: makeMockRunner({ usageError: new Error("ETIMEDOUT"), usageStatus: null, profileStatus: 127 }),
        home: fallbackHome,
        nowMs,
      }),
      agent.fetchArkAgentPlanLimits({
        commandRunner: makeMockRunner({ usageError: new Error("ETIMEDOUT"), usageStatus: null, profileStatus: 127 }),
        home: fallbackHome,
        nowMs,
      }),
    ]);

    // F. Independent request budgets: one tiny budget times out without affecting sibling normal budget.
    const budgetHome = setup("budget");
    const tinyCodingRunner = makeMockRunner({
      usageBodies: { default: codingUsageBody({ nowMs, withTier: true }) },
    });
    const normalAgentRunner = makeMockRunner({
      usageBodies: { default: agentUsageBody({ nowMs, withTier: true }) },
    });
    const [tinyCodingResult, normalAgentResult] = await Promise.all([
      coding.fetchArkCodingPlanLimits({
        commandRunner: tinyCodingRunner,
        home: budgetHome,
        nowMs,
        providerTimeoutMs: 1_500,
      }),
      agent.fetchArkAgentPlanLimits({
        commandRunner: async (command, args, options) => {
          await delay(15);
          return normalAgentRunner(command, args, options);
        },
        home: budgetHome,
        nowMs,
        providerTimeoutMs: 15_000,
      }),
    ]);
    const normalCodingRunner = makeMockRunner({
      usageBodies: { default: codingUsageBody({ nowMs, withTier: true }) },
    });
    const tinyAgentRunner = makeMockRunner({
      usageBodies: { default: agentUsageBody({ nowMs, withTier: true }) },
    });
    const [normalCodingResult, tinyAgentResult] = await Promise.all([
      coding.fetchArkCodingPlanLimits({
        commandRunner: async (command, args, options) => {
          await delay(15);
          return normalCodingRunner(command, args, options);
        },
        home: budgetHome,
        nowMs,
        providerTimeoutMs: 15_000,
      }),
      agent.fetchArkAgentPlanLimits({
        commandRunner: tinyAgentRunner,
        home: budgetHome,
        nowMs,
        providerTimeoutMs: 1_500,
      }),
    ]);

    return {
      codingConcurrent,
      agentConcurrent,
      concurrentCaches,
      distinctConstants: {
        periodWindow: coding.ARK_PERIOD_WINDOW !== agent.ARK_PERIOD_WINDOW,
        personalProducts: coding.ARK_PERSONAL_PRODUCTS !== agent.ARK_PERSONAL_PRODUCTS,
        productPriority: coding.ARK_PRODUCT_PRIORITY !== agent.ARK_PRODUCT_PRIORITY,
      },
      cacheIsolation,
      codingUnsubResult,
      agentLiveResult,
      unsubFiles,
      codingIdentityResult,
      agentIdentityResult,
      identityFilesUnchanged: JSON.stringify(identityBefore) === JSON.stringify(identityAfter),
      codingFallback,
      agentFallback,
      budget: {
        tinyCodingResult,
        tinyCodingArkSpawns: tinyCodingRunner.calls.filter((c) => /arkcli/i.test(c.command)).length,
        normalAgentResult,
        normalAgentUsageTimeout: normalAgentRunner.calls.find((c) => c.args[0] === "usage")?.options?.timeout,
        normalCodingResult,
        normalCodingUsageTimeout: normalCodingRunner.calls.find((c) => c.args[0] === "usage")?.options?.timeout,
        tinyAgentResult,
        tinyAgentArkSpawns: tinyAgentRunner.calls.filter((c) => /arkcli/i.test(c.command)).length,
      },
    };
  });

  assert.equal(out.codingConcurrent.configured, true);
  assert.equal(out.codingConcurrent.product, "coding-plan");
  assert.equal(out.codingConcurrent.plan_label, "Pro");
  assert.equal(out.codingConcurrent.primary_window.used_percent, 31);
  assert.equal(out.agentConcurrent.configured, true);
  assert.equal(out.agentConcurrent.product, "agent-plan");
  assert.equal(out.agentConcurrent.plan_label, "Medium");
  assert.equal(out.agentConcurrent.primary_window.used_percent, 7);
  assert.equal(out.agentConcurrent.secondary_window.used_percent, 22);
  assert.deepEqual(Object.keys(out.concurrentCaches).sort(), [
    "ark-agent-plan-limits-cache.json",
    "ark-coding-plan-limits-cache.json",
  ]);
  assert.equal(out.concurrentCaches["ark-coding-plan-limits-cache.json"].product, "coding-plan");
  assert.equal(out.concurrentCaches["ark-coding-plan-limits-cache.json"].plan_label, "Pro");
  assert.equal(out.concurrentCaches["ark-coding-plan-limits-cache.json"].primary_window.used_percent, 31);
  assert.equal(out.concurrentCaches["ark-agent-plan-limits-cache.json"].product, "agent-plan");
  assert.equal(out.concurrentCaches["ark-agent-plan-limits-cache.json"].plan_label, "Medium");
  assert.equal(out.concurrentCaches["ark-agent-plan-limits-cache.json"].primary_window.used_percent, 7);
  assert.deepEqual(out.distinctConstants, { periodWindow: true, personalProducts: true, productPriority: true });

  assert.equal(out.cacheIsolation.codingRead.primary_window.used_percent, 11);
  assert.equal(out.cacheIsolation.agentRead.primary_window.used_percent, 22);
  assert.equal(out.cacheIsolation.codingRead.plan_label, "Lite");
  assert.equal(out.cacheIsolation.agentRead.plan_label, "Medium");
  assert.deepEqual(Object.keys(out.cacheIsolation.files).sort(), [
    "ark-agent-plan-limits-cache.json",
    "ark-coding-plan-limits-cache.json",
  ]);

  assert.deepEqual(out.codingUnsubResult, { configured: false });
  assert.equal(out.agentLiveResult.configured, true);
  assert.equal(out.agentLiveResult.plan_label, "Max");
  assert.equal(out.agentLiveResult.primary_window.used_percent, 15);
  assert.deepEqual(Object.keys(out.unsubFiles), ["ark-agent-plan-limits-cache.json"]);

  assert.equal(out.codingIdentityResult.cached, true);
  assert.equal(out.codingIdentityResult.primary_window.used_percent, 41);
  assert.equal(out.agentIdentityResult.stale, undefined);
  assert.match(out.agentIdentityResult.error, /ETIMEDOUT/);
  assert.equal(out.identityFilesUnchanged, true);

  assert.equal(out.codingFallback.cached, true);
  assert.equal(out.codingFallback.primary_window.used_percent, 51);
  assert.equal(out.codingFallback.plan_label, "Lite");
  assert.equal(out.agentFallback.cached, true);
  assert.equal(out.agentFallback.primary_window.used_percent, 62);
  assert.equal(out.agentFallback.plan_label, "Medium");

  assert.deepEqual(out.budget.tinyCodingResult, {
    configured: true,
    error: "Ark Coding Plan provider timed out before arkcli could run.",
  });
  assert.equal(out.budget.tinyCodingArkSpawns, 0);
  assert.equal(out.budget.normalAgentResult.configured, true);
  assert.equal(out.budget.normalAgentResult.plan_label, "Medium");
  assert.equal(out.budget.normalAgentUsageTimeout, 10_000);
  assert.equal(out.budget.normalCodingResult.configured, true);
  assert.equal(out.budget.normalCodingResult.plan_label, "Lite");
  assert.equal(out.budget.normalCodingUsageTimeout, 10_000);
  assert.deepEqual(out.budget.tinyAgentResult, {
    configured: true,
    error: "Ark Agent Plan provider timed out before arkcli could run.",
  });
  assert.equal(out.budget.tinyAgentArkSpawns, 0);
});

test("E3-B parity accounting: report contract-only vs isolated frozen baseline dual-run", (t) => {
  const EXPECTED_SCENARIOS = 10;
  t.diagnostic(
    `mode=${parityStats.mode} contract=${parityStats.contractScenariosPassed}/${EXPECTED_SCENARIOS} dualRunBaseline=${parityStats.dualRunBaselineScenariosPassed}/${EXPECTED_SCENARIOS}`,
  );
  assert.equal(parityStats.contractScenariosPassed, EXPECTED_SCENARIOS);
  if (REQUIRE_BASELINE || parityStats.mode === "dual-run-isolated-frozen-snapshot") {
    assert.equal(
      parityStats.dualRunBaselineScenariosPassed,
      EXPECTED_SCENARIOS,
      "Every scenario must pass isolated frozen baseline dual-run verification",
    );
  }
});

test("E3-B mandatory baseline mode fails closed when frozen SHA is unavailable", () => {
  const missingSha = "0000000000000000000000000000000000000000";
  assert.throws(
    () => loadIsolatedBaseline({ sha: missingSha, requireBaseline: true, recordStats: false }),
    /TOKENTRACKER_E3B_REQUIRE_BASELINE=1: E3-B baseline commit/,
  );
  const relaxed = loadIsolatedBaseline({ sha: missingSha, requireBaseline: false, recordStats: false });
  assert.equal(relaxed.module, null);
  assert.equal(relaxed.mode, "contract-only (shallow git clone)");
});
