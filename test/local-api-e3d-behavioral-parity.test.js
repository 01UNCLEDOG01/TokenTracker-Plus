/**
 * E3-D request-level behavioral parity: frozen baseline d5c4c83b5 vs current
 * local-api.js. Each scenario runs in an isolated HOME and compares normalized
 * responses, status codes, errors, side-effect files and public helper outputs.
 */
"use strict";
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { Readable } = require("node:stream");
const test = require("node:test");

const { makeTempDir, canonicalPath } = require("./helpers/temp-dir");

const REPO_ROOT = path.resolve(__dirname, "..");
const BASELINE_SHA = "d5c4c83b57bcb03dee2bb3d6adb6239ebebe9b2e";
const REQUIRE_BASELINE = process.env.TOKENTRACKER_E3D_REQUIRE_BASELINE === "1";
const current = require(path.join(REPO_ROOT, "src/lib/local-api.js"));
const stats = { mode: "uninitialized", contract: 0, dualRun: 0, scenarios: 25 };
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
  const snap = makeTempDir("tt-e3d-snap-");
  process.once("exit", () => { try { fs.rmSync(snap, { recursive: true, force: true }); } catch {} });
  const archive = execFileSync("git", ["archive", "--format=tar", BASELINE_SHA, "src", "package.json"], { cwd: REPO_ROOT, maxBuffer: 32 * 1024 * 1024 });
  execFileSync("tar", ["-xf", "-", "-C", snap.replace(/\\/g, "/")], { input: archive, maxBuffer: 32 * 1024 * 1024 });
  const nm = path.join(snap, "node_modules");
  if (!fs.existsSync(nm)) fs.symlinkSync(path.join(REPO_ROOT, "node_modules"), nm, process.platform === "win32" ? "junction" : "dir");
  const mod = require(path.join(snap, "src/lib/local-api.js"));
  const snapPrefix = canonicalPath(path.join(snap, "src"));
  const livePrefix = canonicalPath(path.join(REPO_ROOT, "src"));
  for (const key of Object.keys(require.cache).filter((k) => canonicalPath(k).startsWith(snapPrefix))) {
    for (const child of require.cache[key]?.children || []) {
      assert.equal(canonicalPath(child.filename).startsWith(livePrefix), false, `baseline polluted by live module: ${child.filename}`);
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

async function call(handler, method, route, { body = null, token = null, crossSite = false, csv = false } = {}) {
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
  const headers = {};
  const res = {
    statusCode: 200,
    setHeader(key, value) { headers[key.toLowerCase()] = value; },
    writeHead(statusCode) { this.statusCode = statusCode; },
    end(push) { if (push) chunks.push(push); },
  };
  await handler(req, res, new URL(`http://localhost${route}`));
  const raw = chunks.join("");
  if (csv) return { status: res.statusCode, headers, body: raw };
  return { status: res.statusCode, body: raw ? JSON.parse(raw) : null };
}

async function run(mod, scenario, home = makeTempDir("tt-e3d-"), root = REPO_ROOT) {
  const trackerDir = path.join(home, ".tokentracker", "tracker");
  fs.mkdirSync(trackerDir, { recursive: true });
  fs.writeFileSync(path.join(trackerDir, "config.json"), JSON.stringify({ machineId: "fixed-machine-id", installedAt: "2026-01-01T00:00:00.000Z" }));
  const realHome = process.env.HOME;
  const realProfile = process.env.USERPROFILE;
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  try {
    const handler = mod.createLocalApiHandler({ queuePath: path.join(trackerDir, "queue.jsonl") });
    const out = await scenario(handler, trackerDir, home, mod, root);
    return normalize(out, home);
  } finally {
    if (realHome === undefined) delete process.env.HOME;
    else process.env.HOME = realHome;
    if (realProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = realProfile;
    fs.rmSync(home, { recursive: true, force: true });
  }
}

function freshModule(root) {
  const srcPrefix = canonicalPath(path.join(root, "src"));
  for (const key of Object.keys(require.cache)) {
    const keyPath = canonicalPath(key);
    if (keyPath.startsWith(srcPrefix) && (keyPath.includes("/local-api") || keyPath.endsWith("/provider-status.js") || keyPath.endsWith("/deepseek-status.js"))) {
      delete require.cache[key];
    }
  }
  return require(path.join(root, "src/lib/local-api.js"));
}

async function parityFresh(t, name, scenario) {
  const currentMod = freshModule(REPO_ROOT);
  // Recreate an empty fixture at the identical path for absolute skill target comparisons.
  const home = makeTempDir("tt-e3d-");
  const currentOut = await run(currentMod, scenario, home);
  const baseline = loadBaseline();
  if (baseline.mod) {
    const baselineMod = freshModule(baseline.snapDir);
    const baselineOut = await run(baselineMod, scenario, home, baseline.snapDir);
    let currentComparable = currentOut;
    if (name === "leaderboard") {
      // W04-B intentionally added 10 named fork provider columns to local leaderboard rows.
      // Assert each exists and equals 0 on this fixture, then compare all remaining fields
      // strictly against the pre-W04-B frozen baseline.
      const W04B_COLS = [
        "zcode_tokens", "dsh_tokens", "trae_cn_tokens", "workbuddy_tokens",
        "workbuddy_ai_tokens", "antigravity_tokens", "qoder_tokens", "qoder_cn_tokens",
        "codearts_tokens", "agent2api_tokens",
      ];
      const stripW04b = (row) => {
        if (!row || typeof row !== "object") return row;
        const copy = { ...row };
        for (const col of W04B_COLS) {
          assert.equal(copy[col], 0, `leaderboard row missing W04-B column ${col}`);
          delete copy[col];
        }
        return copy;
      };
      const normalizeBoard = (resp) => ({
        ...resp,
        body: {
          ...resp.body,
          entries: Array.isArray(resp.body?.entries) ? resp.body.entries.map(stripW04b) : resp.body?.entries,
          me: stripW04b(resp.body?.me),
        },
      });
      currentComparable = {
        ...currentOut,
        first: normalizeBoard(currentOut.first),
        invalid: normalizeBoard(currentOut.invalid),
      };
    }
    assert.deepStrictEqual(currentComparable, baselineOut, `${name}: current output must equal frozen baseline`);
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
    const baselineOut = await run(baseline.mod, scenario, undefined, baseline.snapDir);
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
  const out = await parity(t, "helpers", async (_handler, _dir, _home, mod) => ({
    legacyCodex: mod.normalizeQueueRow({ source: "codex", input_tokens: 1200, cached_input_tokens: 400, output_tokens: 300, total_tokens: 1500, billable_total_tokens: 1100 }),
    cursorHealing: mod.normalizeQueueRow({ source: "cursor", input_tokens: 10, total_tokens: 100, billable_total_tokens: 0 }),
    supersede: mod.resolveQueueRow({ source: "antigravity", total_tokens: 50 }, { source: "antigravity", total_tokens: 0 }),
    foldKey: mod.queueRowFoldKey({ source: "codex", model: "gpt", hour_start: "2026-01-01T00:00:00Z" }),
    skipKey: mod.queueRowFoldKey({ kind: "account_session_state", source: "codex" }),
    deviceName: mod.getSystemDeviceName(),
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

const fn = (name) => "/functions/tokentracker-" + name;

test("E3-D stars: offline, recovery, HEAD cache and method", async (t) => {
  const out = await parityFresh(t, "stars", async (handler) => {
    let calls = 0;
    const now = Date.now;
    Date.now = () => 1780000000000;
    try {
      return await withFetch(async () => {
        if (++calls === 1) throw new Error("offline");
        return { ok: true, json: async () => ({ stargazers_count: 42 }) };
      }, async () => ({
        post: await call(handler, "POST", "/api/github-stars"),
        offline: await call(handler, "GET", "/api/github-stars"),
        ok: await call(handler, "GET", "/api/github-stars"),
        head: await call(handler, "HEAD", "/api/github-stars"),
        calls,
      }));
    } finally { Date.now = now; }
  });
  assert.equal(out.post.status, 405);
  assert.equal(out.offline.body.stars, null);
  assert.equal(out.ok.body.stars, 42);
  assert.equal(out.head.body.cached, true);
  assert.equal(out.calls, 2);
});

test("E3-D queue revision: guard order and file changes", async (t) => {
  const out = await parityFresh(t, "revision", async (handler, dir) => {
    const route = "/api/queue-revision";
    const { token } = (await call(handler, "GET", "/api/local-auth")).body;
    const get = () => call(handler, "GET", route, { token });
    const missing = await get();
    const file = path.join(dir, "queue.jsonl");
    fs.writeFileSync(file, "{}\n");
    fs.utimesSync(file, 1700000000, 1700000000);
    return {
      missing, present: await get(),
      denied: await call(handler, "GET", route),
      foreign: await call(handler, "GET", route, { token, crossSite: true }),
      wrong: await call(handler, "POST", route, { crossSite: true }),
    };
  });
  assert.equal(out.missing.body.revision, "");
  assert.match(out.present.body.revision, /^1700000000000:3:/);
  assert.deepEqual([out.denied.status, out.foreign.status, out.wrong.status], [401, 401, 405]);
});

test("E3-D telemetry reads configuration afresh", async (t) => {
  const out = await parityFresh(t, "telemetry", async (handler, dir) => {
    const file = path.join(dir, "config.json");
    fs.writeFileSync(file, "{");
    const malformed = await call(handler, "GET", fn("telemetry-pref"));
    fs.writeFileSync(file, '{"telemetry":false}');
    return { malformed, disabled: await call(handler, "GET", fn("telemetry-pref")),
      method: await call(handler, "POST", fn("telemetry-pref"), { crossSite: true }),
      file: fs.readFileSync(file, "utf8") };
  });
  assert.equal(out.malformed.status, 200);
  assert.equal(out.disabled.body.disabled, true);
  assert.equal(out.file, '{"telemetry":false}');
});

test("E3-D catalog reads and mutation boundaries", async (t) => {
  for (const name of ["pets", "skills"]) {
    const out = await parityFresh(t, name, async (handler, dir) => {
      const { token } = (await call(handler, "GET", "/api/local-auth")).body;
      const route = fn(name);
      const body = { action: "unknown" };
      return {
        list: await call(handler, "GET", route),
        other: await call(handler, "GET", route + (name === "pets" ? "?scope=codex" : "?mode=unknown")),
        method: await call(handler, "PUT", route),
        denied: await call(handler, "POST", route, { token, body, crossSite: true }),
        invalid: await call(handler, "POST", route, { token, body }),
        files: fs.readdirSync(dir).sort(),
      };
    });
    assert.equal(out.list.status, 200);
    assert.equal(out.other.status, name === "pets" ? 200 : 400);
    assert.deepEqual([out.method.status, out.denied.status, out.invalid.status], [405, 401, 400]);
  }
});

const range = "from=2026-01-01&to=2026-01-31&day=2026-01-02&tz=UTC";
function seedUsage(dir) {
  const rows = [12, 30, 99].map((total_tokens, i) => ({
    source: "claude", model: "claude-sonnet-4", project_key: i ? "b" : "a",
    project_ref: i ? "b" : "a", hour_start: ["2026-01-02", "2026-01-03", "2026-02-02"][i] + "T12:00:00.000Z",
    input_tokens: total_tokens, total_tokens, billable_total_tokens: total_tokens, conversation_count: 1,
  }));
  for (const file of ["queue.jsonl", "project.queue.jsonl"]) {
    fs.writeFileSync(path.join(dir, file), rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
  }
}

test("E3-D trend windows, projects and local board", async (t) => {
  for (const name of ["usage-daily", "usage-hourly", "usage-monthly", "project-usage-summary", "project-usage-detail", "leaderboard"]) {
    const out = await parityFresh(t, name, async (handler, dir) => {
      seedUsage(dir);
      const route = fn(name) + "?" + range + "&limit=1&project_key=b&period=all";
      const get = () => call(handler, "GET", route);
      const pair = await Promise.all([get(), get()]);
      assert.deepEqual(normalize(pair[0], dir), normalize(pair[1], dir));
      return { first: pair[0], invalid: await call(handler, "GET", fn(name) + "?limit=bad&day=bad&from=z&to=a") };
    });
    assert.equal(out.first.status, 200);
    const body = out.first.body;
    if (name.startsWith("usage-")) {
      assert.equal(body.data.reduce((sum, r) => sum + r.total_tokens, 0), name === "usage-hourly" ? 12 : 42);
    }
    if (name === "project-usage-detail") {
      assert.equal(out.invalid.status, 400);
      assert.equal(body.totals.total_tokens, 30);
      assert.equal(body.range_total_tokens, 42);
    }
    if (name === "project-usage-summary") assert.equal(body.entries.length, 1);
  }
});

test("E3-D quota and cloud mutations reject unauthenticated requests before writes", async (t) => {
  const out = await parityFresh(t, "denials", async (handler, dir) => {
    const config = path.join(dir, "config.json");
    const before = fs.readFileSync(config, "utf8");
    const replies = [];
    for (const name of ["usage-limits?refresh=1", "cloud-session", "cloud-usage-reset", "cloud-sync-pref", "pet-prefs"]) {
      replies.push(await call(handler, name.startsWith("usage") ? "GET" : "POST", fn(name), { body: {} }));
    }
    assert.equal(fs.readFileSync(config, "utf8"), before);
    return { replies, files: fs.readdirSync(dir).sort() };
  });
  assert.deepEqual(out.replies.map((r) => r.status), [401, 401, 401, 401, 401]);
});

test("E3-D session insights: JSON, CSV and scanner failure", async (t) => {
  const out = await parityFresh(t, "session insights", async (handler, dir, home, mod, root) => {
    const analytics = require(path.join(root, "src/lib/session-analytics"));
    const original = analytics.buildSessionAnalytics;
    const flags = [];
    try {
      analytics.buildSessionAnalytics = async ({ force }) => {
        flags.push(force);
        if (force) throw new Error("fixture unavailable");
        return [];
      };
      const route = fn("session-insights") + "?" + range;
      return {
        json: await call(handler, "GET", route + "&include_sessions=1"),
        csv: await call(handler, "GET", route + "&format=csv", { csv: true }),
        error: await call(handler, "GET", route + "&refresh=true"),
        flags,
      };
    } finally { analytics.buildSessionAnalytics = original; }
  });
  assert.deepEqual(out.flags, [false, false, true]);
  assert.equal(out.json.status, 200);
  assert.match(out.csv.headers["content-type"], /text\/csv/);
  assert.equal(out.error.status, 500);
});

test("E3-D skills pagination and rejected upstream search", async (t) => {
  const out = await parityFresh(t, "skill search", async (handler, dir, home, mod, root) => {
    const skills = require(path.join(root, "src/lib/skills-manager"));
    const original = skills.searchSkillsSh;
    try {
      skills.searchSkillsSh = async (query, limit, offset) => {
        if (!query) throw new Error("fixture search unavailable");
        return { query, limit, offset };
      };
      const route = fn("skills") + "?mode=search";
      return {
        failure: await call(handler, "GET", route),
        page: await call(handler, "GET", route + "&q=git&limit=5&offset=10"),
      };
    } finally { skills.searchSkillsSh = original; }
  });
  assert.equal(out.failure.status, 500);
  assert.deepEqual(out.page.body, { query: "git", limit: 5, offset: 10 });
});

test("E3-D loopback HTTP dashboard fan-out", async (t) => {
  const http = require("node:http");
  const out = await parityFresh(t, "loopback", async (handler, dir) => {
    seedUsage(dir);
    const server = http.createServer((req, res) => {
      handler(req, res, new URL(req.url, "http://localhost")).catch((error) => res.destroy(error));
    });
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    try {
      const base = "http://127.0.0.1:" + server.address().port;
      return await Promise.all([
        "machine-id", "pet-prefs", "skills?mode=activity", "pets",
        "usage-daily?" + range, "project-usage-detail", "telemetry-pref",
      ].map(async (name) => {
        const response = await fetch(base + fn(name), { headers: { connection: "close" } });
        return { status: response.status, type: response.headers.get("content-type"), body: await response.json() };
      }));
    } finally { await new Promise((resolve) => server.close(resolve)); }
  });
  assert.deepEqual(out.map((r) => r.status), [200, 200, 200, 200, 200, 400, 200]);
  for (const response of out) assert.match(response.type, /application\/json/);
});

test("E3-D parity accounting", (t) => {
  const baseline = loadBaseline();
  t.diagnostic(`mode=${baseline.mode} contract=${stats.contract}/${stats.scenarios} dualRunBaseline=${stats.dualRun}/${stats.scenarios}`);
  assert.equal(stats.contract, stats.scenarios);
  if (REQUIRE_BASELINE || baseline.mod) assert.equal(stats.dualRun, stats.scenarios);
});
