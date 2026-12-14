// R05: run the actual self-host local-backend and its real
// refreshSelfHostLeaderboard writer. No reimplementation of the writer here.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { spawn, spawnSync } = require("node:child_process");
const { once } = require("node:events");
const { PGlite } = require("@electric-sql/pglite");
const { computeRowCost, foldTraeRowCost, __setTraeFoldStateForTest } = require("../src/lib/local-api");

const ROOT = path.resolve(__dirname, "..");
const BACKEND = path.join(ROOT, "scripts/self-host/local-backend.cjs");
const MODEL = "deepseek-v4.1-flash";

function startBackend(dir, port, extra = {}) {
  const child = spawn(process.execPath, [BACKEND, "--port", String(port)], {
    cwd: ROOT,
    env: { ...process.env, TOKENTRACKER_LOCAL_BACKEND_DIR: dir, ...extra },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  child.stdout.on("data", (chunk) => { log += String(chunk); });
  child.stderr.on("data", (chunk) => { log += String(chunk); });
  return { child, log: () => log };
}

async function waitHealth(port, child) {
  for (let i = 0; i < 120; i += 1) {
    if (child.exitCode !== null) throw new Error("backend exited before health");
    try {
      const res = await fetch(`http://127.0.0.1:${port}/healthz`);
      if (res.ok) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error("backend health timeout");
}

async function waitRefresh(getLog) {
  for (let i = 0; i < 120; i += 1) {
    if (/leaderboard snapshots? refreshed|leaderboard snapshot refresh failed/.test(getLog())) return;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error("leaderboard refresh timeout: " + getLog());
}

async function stop(child) {
  if (child.exitCode !== null) return;
  child.kill("SIGTERM");
  await Promise.race([once(child, "exit"), new Promise((r) => setTimeout(r, 5000))]);
}

async function post(port, route, body, token) {
  const res = await fetch(`http://127.0.0.1:${port}${route}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

test("R05 single device: real writer writes one account snapshot", { timeout: 180000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-writer-one-"));
  const port = 19000 + Math.floor(Math.random() * 1000);
  const email = `writer-one-${randomUUID()}@example.invalid`;
  const password = `Pass-${randomUUID()}aA1!`;
  try {
    const created = spawnSync(process.execPath, [BACKEND, "--create-user", email, "--port", String(port)], {
      cwd: ROOT, env: { ...process.env, TOKENTRACKER_LOCAL_BACKEND_DIR: dir, TOKENTRACKER_LOCAL_BACKEND_PASSWORD: password },
      encoding: "utf8", timeout: 120000,
    });
    assert.equal(created.status, 0, created.stderr || created.stdout);
    let running = startBackend(dir, port);
    await waitHealth(port, running.child);
    const login = await post(port, "/api/auth/sessions", { email, password });
    assert.equal(login.status, 200, JSON.stringify(login.data));
    const device = await post(port, "/functions/tokentracker-device-token-issue",
      { device_name: "writer-single", platform: "test", machine_id: randomUUID() }, login.data.accessToken);
    assert.equal(device.status, 200, JSON.stringify(device.data));
    const today = new Date().toISOString().slice(0, 10);
    const upload = await post(port, "/functions/tokentracker-ingest", {
      buckets: [{
        hour_start: `${today}T13:00:00Z`, source: "trae-cn", model: MODEL,
        input_tokens: 1000000, cached_input_tokens: 0, cache_creation_input_tokens: 0,
        output_tokens: 0, reasoning_output_tokens: 0, total_tokens: 1000000,
        billable_total_tokens: 1000000, total_cost_usd: 0, conversation_count: 1,
        cache_observed_input_tokens: 0,
      }],
      trae_evidence: [{ edition: "trae-cn", model: MODEL, hits: 900, volume: 1000 }],
    }, device.data.token);
    assert.equal(upload.status, 200, JSON.stringify(upload.data));
    await stop(running.child);
    running = startBackend(dir, port);
    await waitHealth(port, running.child);
    await waitRefresh(running.log);
    await stop(running.child);

    __setTraeFoldStateForTest({ byModel: { [MODEL]: { hits: 900, volume: 1000 } }, recognizedRate: 0.9, edition: "trae-cn" });
    const row = {
      model: MODEL, source: "trae-cn", hour_start: `${today}T13:00:00Z`,
      input_tokens: 1000000, cached_input_tokens: 0, cache_creation_input_tokens: 0,
      output_tokens: 0, reasoning_output_tokens: 0, cache_observed_input_tokens: 0,
    };
    const expected = foldTraeRowCost(row, computeRowCost(row));
    const db = new PGlite(dir);
    await db.waitReady;
    const rows = (await db.query(
      `SELECT device_id,total_tokens,estimated_cost_usd
       FROM tokentracker_leaderboard_snapshots WHERE period='week'`)).rows;
    await db.close();
    assert.equal(rows.length, 1, JSON.stringify(rows));
    assert.equal(rows[0].device_id, "");
    assert.equal(Number(rows[0].total_tokens), 1000000);
    assert.ok(Math.abs(Number(rows[0].estimated_cost_usd) - expected) < 0.01,
      `${rows[0].estimated_cost_usd} != ${expected}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("R05: real refreshSelfHostLeaderboard writes deduped account/device costs", { timeout: 180000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-writer-"));
  const port = 18000 + Math.floor(Math.random() * 1000);
  const email = `writer-${randomUUID()}@example.invalid`;
  const password = `Pass-${randomUUID()}aA1!`;
  const env = { TOKENTRACKER_LOCAL_BACKEND_PASSWORD: password };
  try {
    const created = spawnSync(process.execPath, [BACKEND, "--create-user", email, "--port", String(port)], {
      cwd: ROOT, env: { ...process.env, TOKENTRACKER_LOCAL_BACKEND_DIR: dir, ...env },
      encoding: "utf8", timeout: 120000,
    });
    assert.equal(created.status, 0, created.stderr || created.stdout);

    let running = startBackend(dir, port);
    await waitHealth(port, running.child);
    const login = await post(port, "/api/auth/sessions", { email, password });
    assert.equal(login.status, 200, JSON.stringify(login.data));
    const access = login.data.accessToken;
    const first = await post(port, "/functions/tokentracker-device-token-issue",
      { device_name: "writer-1", platform: "test", machine_id: randomUUID() }, access);
    const second = await post(port, "/functions/tokentracker-device-token-issue",
      { device_name: "writer-2", platform: "test", machine_id: randomUUID() }, access);
    assert.equal(first.status, 200, JSON.stringify(first.data));
    assert.equal(second.status, 200, JSON.stringify(second.data));
    const today = new Date().toISOString().slice(0, 10);
    const bucket = (tokens, observed) => ({
      hour_start: `${today}T13:00:00Z`, source: "trae-cn", model: MODEL,
      input_tokens: tokens, cached_input_tokens: 0, cache_creation_input_tokens: 0,
      output_tokens: 0, reasoning_output_tokens: 0, total_tokens: tokens,
      billable_total_tokens: tokens, total_cost_usd: 0, conversation_count: 1,
      cache_observed_input_tokens: observed,
    });
    for (const [device, observed] of [[first, 1000000], [second, 0]]) {
      const upload = await post(port, "/functions/tokentracker-ingest", {
        buckets: [bucket(1000000, observed)],
        trae_evidence: [{ edition: "trae-cn", model: MODEL, hits: 900, volume: 1000 }],
      }, device.data.token);
      assert.equal(upload.status, 200, JSON.stringify(upload.data));
    }
    await stop(running.child);

    // Boot again: the real writer refreshes snapshots at startup.
    running = startBackend(dir, port);
    await waitHealth(port, running.child);
    await waitRefresh(running.log);
    await stop(running.child);

    __setTraeFoldStateForTest({ byModel: { [MODEL]: { hits: 900, volume: 1000 } }, recognizedRate: 0.9, edition: "trae-cn" });
    const priced = (observed) => foldTraeRowCost({
      model: MODEL, source: "trae-cn", hour_start: `${today}T13:00:00Z`,
      input_tokens: 1000000, cached_input_tokens: 0, cache_creation_input_tokens: 0,
      output_tokens: 0, reasoning_output_tokens: 0, cache_observed_input_tokens: observed,
    }, computeRowCost({
      model: MODEL, source: "trae-cn", hour_start: `${today}T13:00:00Z`,
      input_tokens: 1000000, cached_input_tokens: 0, cache_creation_input_tokens: 0,
      output_tokens: 0, reasoning_output_tokens: 0, cache_observed_input_tokens: observed,
    }));
    const expected = priced(1000000) + priced(0);

    const db = new PGlite(dir);
    await db.waitReady;
    const rows = (await db.query(
      `SELECT device_id,total_tokens,estimated_cost_usd
       FROM tokentracker_leaderboard_snapshots
       WHERE period='week' ORDER BY device_id`)).rows;
    await db.close();
    assert.equal(rows.length, 3, JSON.stringify(rows));
    const acct = rows.find((row) => !row.device_id);
    assert.ok(acct, JSON.stringify(rows));
    assert.equal(Number(acct.total_tokens), 2000000);
    assert.ok(Math.abs(Number(acct.estimated_cost_usd) - expected) < 0.01,
      `account row cost ${acct.estimated_cost_usd} != per-row reference ${expected}`);
    const devices = rows.filter((row) => row.device_id);
    assert.equal(devices.length, 2, JSON.stringify(rows));
    assert.equal(devices.reduce((sum, row) => sum + Number(row.total_tokens), 0), 2000000);
    const deviceSum = devices.reduce((sum, row) => sum + Number(row.estimated_cost_usd), 0);
    assert.ok(Math.abs(deviceSum - expected) < 0.01,
      `device sum ${deviceSum} != per-row reference ${expected}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
