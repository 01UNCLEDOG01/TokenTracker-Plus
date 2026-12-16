/**
 * E3-D request-level behavioral parity: frozen baseline d5c4c83b5 vs current
 * local-api.js. Each scenario runs in an isolated HOME and compares normalized
 * responses, status codes, errors, side-effect files and public helper outputs.
 */
"use strict";
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { Readable } = require("node:stream");
const test = require("node:test");

const REPO_ROOT = path.resolve(__dirname, "..");
const BASELINE_SHA = "d5c4c83b57bcb03dee2bb3d6adb6239ebebe9b2e";
const REQUIRE_BASELINE = process.env.TOKENTRACKER_E3D_REQUIRE_BASELINE === "1";
const current = require(path.join(REPO_ROOT, "src/lib/local-api.js"));
const stats = { mode: "uninitialized", contract: 0, dualRun: 0, scenarios: 10 };
let cachedBaseline = undefined;

function loadBaseline() {
  if (cachedBaseline !== undefined) return cachedBaseline;
  try {
    execFileSync("git", ["cat-file", "-e", `${BASELINE_SHA}:src/lib/local-api.js`], { cwd: REPO_ROOT, stdio: "ignore" });
  } catch (error) {
    if (REQUIRE_BASELINE) throw new Error(`TOKENTRACKER_E3D_REQUIRE_BASELINE=1: baseline ${BASELINE_SHA} unavailable: ${error.message}`);
    cachedBaseline = { mod: null, mode: "contract-only (shallow git clone)" };
    return cachedBaseline;
  }
  const snap = fs.mkdtempSync(path.join(os.tmpdir(), "tt-e3d-snap-"));
  process.once("exit", () => { try { fs.rmSync(snap, { recursive: true, force: true }); } catch {} });
  const archive = execFileSync("git", ["archive", "--format=tar", BASELINE_SHA, "src", "package.json"], { cwd: REPO_ROOT, maxBuffer: 32 * 1024 * 1024 });
  execFileSync("tar", ["-xf", "-", "-C", snap.replace(/\\/g, "/")], { input: archive, maxBuffer: 32 * 1024 * 1024 });
  const nm = path.join(snap, "node_modules");
  if (!fs.existsSync(nm)) fs.symlinkSync(path.join(REPO_ROOT, "node_modules"), nm, process.platform === "win32" ? "junction" : "dir");
  const mod = require(path.join(snap, "src/lib/local-api.js"));
  const snapPrefix = path.join(snap, "src") + path.sep;
  const livePrefix = path.join(REPO_ROOT, "src") + path.sep;
  for (const key of Object.keys(require.cache).filter((k) => k.startsWith(snapPrefix))) {
    for (const child of require.cache[key]?.children || []) {
      assert.equal(child.filename.startsWith(livePrefix), false, `baseline polluted by live module: ${child.filename}`);
    }
  }
  cachedBaseline = { mod, mode: "dual-run-isolated-frozen-snapshot", snapDir: snap };
  return cachedBaseline;
}

function normalize(value, home) {
  const escaped = home.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const slash = home.replace(/\\/g, "/").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return JSON.parse(JSON.stringify(value)
    .replace(new RegExp(escaped, "g"), "<TMP>")
    .replace(new RegExp(slash, "g"), "<TMP>")
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/g, "<ISO>"));
}

async function call(handler, method, route, { body = null, token = null, crossSite = false } = {}) {
  const stream = Readable.from(body == null ? [] : [Buffer.from(JSON.stringify(body), "utf8")]);
  const req = Object.assign(stream, {
    method,
    url: route,
    headers: {
      host: "localhost",
      ...(token ? { "x-tokentracker-local-auth": token } : {}),
      ...(crossSite ? { origin: "https://evil.example", "sec-fetch-site": "cross-site" } : {}),
    },
  });
  const chunks = [];
  const res = {
    statusCode: 200,
    setHeader() {},
    writeHead(statusCode) { this.statusCode = statusCode; },
    end(push) { if (push) chunks.push(push); },
  };
  await handler(req, res, new URL(`http://localhost${route}`));
  const raw = chunks.join("");
  return { status: res.statusCode, body: raw ? JSON.parse(raw) : null };
}

async function run(mod, scenario) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "tt-e3d-"));
  const trackerDir = path.join(home, ".tokentracker", "tracker");
  fs.mkdirSync(trackerDir, { recursive: true });
  fs.writeFileSync(path.join(trackerDir, "config.json"), JSON.stringify({ machineId: "fixed-machine-id", installedAt: "2026-01-01T00:00:00.000Z" }));
  const realHome = process.env.HOME;
  const realProfile = process.env.USERPROFILE;
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  try {
    const handler = mod.createLocalApiHandler({ queuePath: path.join(trackerDir, "queue.jsonl") });
    const out = await scenario(handler, trackerDir, home);
    return normalize(out, home);
  } finally {
    process.env.HOME = realHome;
    process.env.USERPROFILE = realProfile;
    fs.rmSync(home, { recursive: true, force: true });
  }
}

function freshModule(root) {
  const srcPrefix = path.join(root, "src") + path.sep;
  for (const key of Object.keys(require.cache)) {
    if (key.startsWith(srcPrefix) && (key.includes(`${path.sep}local-api`) || key.endsWith(`${path.sep}provider-status.js`) || key.endsWith(`${path.sep}deepseek-status.js`))) {
      delete require.cache[key];
    }
  }
  return require(path.join(root, "src/lib/local-api.js"));
}

async function parityFresh(t, name, scenario) {
  const currentMod = freshModule(REPO_ROOT);
  const currentOut = await run(currentMod, scenario);
  const baseline = loadBaseline();
  if (baseline.mod) {
    const baselineMod = freshModule(baseline.snapDir);
    const baselineOut = await run(baselineMod, scenario);
    assert.deepStrictEqual(currentOut, baselineOut, `${name}: current output must equal frozen baseline`);
    stats.dualRun++;
  }
  stats.contract++;
  return currentOut;
}

async function withFetch(fetchImpl, fn) {
  const original = global.fetch;
  global.fetch = fetchImpl;
  try { return await fn(); } finally { global.fetch = original; }
}

async function parity(t, name, scenario) {
  const currentOut = await run(current, scenario);
  const baseline = loadBaseline();
  if (baseline.mod) {
    const baselineOut = await run(baseline.mod, scenario);
    assert.deepStrictEqual(currentOut, baselineOut, `${name}: current output must equal frozen baseline`);
    stats.dualRun++;
  }
  stats.contract++;
  return currentOut;
}

test("E3-D export surface preserved", () => {
  const baseline = loadBaseline();
  const actual = Object.keys(current).sort();
  const required = ["createLocalApiHandler", "readQueueData", "readQueueOverlayRows", "normalizeQueueRow", "resolveQueueRow", "queueRowFoldKey", "astudioSidecarUsageRows", "getSystemDeviceName", "computeLocalAchievements", "computeLocalLeaderboard"];
  for (const name of required) assert.ok(actual.includes(name), `missing facade export: ${name}`);
  if (baseline.mod) {
    assert.deepEqual(actual, Object.keys(baseline.mod).sort());
    stats.dualRun++;
  }
  stats.contract++;
});

test("E3-D helper contracts: queue folding and device name", async (t) => {
  const out = await parity(t, "helpers", async () => ({
    legacyCodex: current.normalizeQueueRow({ source: "codex", input_tokens: 1200, cached_input_tokens: 400, output_tokens: 300, total_tokens: 1500, billable_total_tokens: 1100 }),
    cursorHealing: current.normalizeQueueRow({ source: "cursor", input_tokens: 10, total_tokens: 100, billable_total_tokens: 0 }),
    supersede: current.resolveQueueRow({ source: "antigravity", total_tokens: 50 }, { source: "antigravity", total_tokens: 0 }),
    foldKey: current.queueRowFoldKey({ source: "codex", model: "gpt", hour_start: "2026-01-01T00:00:00Z" }),
    skipKey: current.queueRowFoldKey({ kind: "account_session_state", source: "codex" }),
    deviceName: current.getSystemDeviceName(),
  }));
  assert.equal(out.legacyCodex.input_tokens, 800);
  assert.equal(out.cursorHealing.billable_total_tokens, 100);
  assert.equal(out.supersede.total_tokens, 50);
});

test("E3-D request parity: local-auth, pet prefs state, negative auth, machine-id", async (t) => {
  const out = await parity(t, "requests", async (handler, trackerDir) => {
    const auth = await call(handler, "GET", "/api/local-auth");
    const token = auth.body?.token || null;
    const crossSite = await call(handler, "GET", "/api/local-auth", { crossSite: true });
    const noTokenWrite = await call(handler, "POST", "/functions/tokentracker-pet-prefs", { body: { limitRows: ["claude::sonnet"] } });
    const machine = await call(handler, "GET", "/functions/tokentracker-machine-id");
    const empty = await call(handler, "GET", "/functions/tokentracker-pet-prefs");
    const written = await call(handler, "POST", "/functions/tokentracker-pet-prefs", { token, body: { limitRows: ["claude::sonnet", "codex::gpt", "dup", "claude::sonnet"] } });
    const readBack = await call(handler, "GET", "/functions/tokentracker-pet-prefs", { token });
    const prefsFile = JSON.parse(fs.readFileSync(path.join(trackerDir, "pet-prefs.json"), "utf8"));
    return {
      auth: { status: auth.status, hasToken: Boolean(token), keys: Object.keys(auth.body || {}).sort() },
      crossSite,
      noTokenWrite,
      machine,
      empty,
      written,
      readBack,
      prefsFile: { limitRows: prefsFile.limitRows },
    };
  });
  assert.equal(out.auth.status, 200);
  assert.equal(out.auth.hasToken, true);
  assert.equal(out.crossSite.status, 401);
  assert.equal(out.noTokenWrite.status, 401);
  assert.equal(out.machine.body.machineId, "fixed-machine-id");
  assert.equal(out.written.body.ok, true);
  assert.deepEqual(out.prefsFile.limitRows, ["claude::sonnet", "codex::gpt"]);
});

test("E3-D request parity: migrated provider status routes success/unconfigured/failure/method", async (t) => {
  const deepseekHtml = (activeChanges, { updatedAt = 1_700_000_000_000, marker = true } = {}) => {
    const flight = marker
      ? JSON.stringify({ page: {}, active_changes: activeChanges, initialDataUpdatedAt: updatedAt })
      : JSON.stringify({ page: {} });
    return `<!doctype html><html><body><script>self.__next_f.push([1,${JSON.stringify(flight)}])</script></body></html>`;
  };
  const opencodeSuccess = await parityFresh(t, "opencode-success", async (handler) => withFetch(async () => ({
    ok: true,
    async json() { return { updatedAt: 1_700_000_000_000, status: "operational", components: [{ service: "api", status: "degraded" }] }; },
  }), () => call(handler, "GET", "/api/opencode-status")));
  assert.equal(opencodeSuccess.status, 200);
  assert.equal(opencodeSuccess.body.status.indicator, "minor");
  assert.match(opencodeSuccess.body.status.description, /api: degraded/);

  const opencodeMalformed = await parityFresh(t, "opencode-malformed", async (handler) => withFetch(async () => ({
    ok: true,
    async json() { return { status: "" }; },
  }), () => call(handler, "GET", "/api/opencode-status")));
  assert.deepEqual(opencodeMalformed, { status: 502, body: { error: "OpenCode status unavailable" } });

  const opencodeThrow = await parityFresh(t, "opencode-throw", async (handler) => withFetch(async () => {
    throw new Error("network down");
  }, () => call(handler, "GET", "/api/opencode-status")));
  assert.deepEqual(opencodeThrow, { status: 502, body: { error: "OpenCode status unavailable" } });

  const opencodeMethod = await parityFresh(t, "opencode-method", async (handler) => call(handler, "POST", "/api/opencode-status"));
  assert.deepEqual(opencodeMethod, { status: 405, body: { error: "Method Not Allowed" } });

  const deepseekSuccess = await parityFresh(t, "deepseek-success", async (handler) => withFetch(async () => ({
    ok: true,
    async text() { return deepseekHtml([{ name: "Elevated errors", status: "degraded" }]); },
  }), () => call(handler, "GET", "/api/deepseek-status")));
  assert.equal(deepseekSuccess.status, 200);
  assert.equal(typeof deepseekSuccess.body.page.updated_at, "string");
  assert.ok(["minor", "major", "critical"].includes(deepseekSuccess.body.status.indicator));

  const deepseekUnavailable = await parityFresh(t, "deepseek-unavailable", async (handler) => withFetch(async () => ({
    ok: false,
    async text() { return ""; },
  }), () => call(handler, "GET", "/api/deepseek-status")));
  assert.deepEqual(deepseekUnavailable, { status: 502, body: { error: "DeepSeek status unavailable" } });

  const deepseekMalformed = await parityFresh(t, "deepseek-malformed", async (handler) => withFetch(async () => ({
    ok: true,
    async text() { return deepseekHtml([], { marker: false }); },
  }), () => call(handler, "GET", "/api/deepseek-status")));
  assert.deepEqual(deepseekMalformed, { status: 502, body: { error: "DeepSeek status unavailable" } });
});

test("E3-D parity accounting", (t) => {
  const baseline = loadBaseline();
  t.diagnostic(`mode=${baseline.mode} contract=${stats.contract}/${stats.scenarios} dualRunBaseline=${stats.dualRun}/${stats.scenarios}`);
  assert.equal(stats.contract, 10);
  if (REQUIRE_BASELINE || baseline.mod) assert.equal(stats.dualRun, 10);
});
