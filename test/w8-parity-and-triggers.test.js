// W8 Parity, Epoch Trigger Precision, Self-Host Public Read & M01 Hosted Ledger Tests:
// - W8-A: verify-pg-concurrency.cjs safety guards (non-empty DB + managed hostname rejection)
// - W8-B: step 50 vs step 51 counterexample & fix (hourly.updated_at, archive_revision, devices.created_at)
// - W8-C: real local-backend.cjs 7-case public read parity (leaderboard, profile, account-summary, devices[])
// - W8-E: M01 hosted-track ledger reconciliation + pre-W4 drift + M02 obsolete cron fail-closed guard
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { spawn, spawnSync } = require("node:child_process");
const { once } = require("node:events");
const { PGlite } = require("@electric-sql/pglite");
const { platform } = require("./helpers/self-host-fixture.cjs");
const { steps, read: manifestRead } = require("../scripts/self-host/manifest.cjs");
const { adaptSqlForSupabase } = require("../scripts/supabase/build-migrations.cjs");
const { reconcileLegacySteps } = require("../scripts/self-host/reconcile-ledger.cjs");
const { assertSafeTargetUrl, assertEmptyScratchDatabase, loadPgClient } = require("../scripts/leaderboard/verify-pg-concurrency.cjs");
const { computeRowCost, foldTraeRowCost, __setTraeFoldStateForTest } = require("../src/lib/local-api");

const ROOT = path.resolve(__dirname, "..");
const BACKEND = path.join(ROOT, "scripts/self-host/local-backend.cjs");
const MODEL = "deepseek-v4.1-flash";
// 台账 checksum 唯一定义在 install.cjs（CRLF 归一后再摘要），这里复用同一实现，
// 避免工作树 CRLF 时把校验契约误判成迁移漂移。
const { digest } = require("../scripts/self-host/install.cjs");

function utcDayOffset(days) {
  const d = new Date();
  d.setUTCHours(0, 0, 0, 0);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function startBackend(dir, port, extra = {}) {
  const child = spawn(process.execPath, [BACKEND, "--port", String(port)], {
    cwd: ROOT,
    env: { ...process.env, TOKENTRACKER_LOCAL_BACKEND_DIR: dir, ...extra },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  child.stdout.on("data", (c) => { log += String(c); });
  child.stderr.on("data", (c) => { log += String(c); });
  return { child, log: () => log };
}

async function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

async function waitHealth(port, child, getLog) {
  for (let i = 0; i < 300; i += 1) {
    if (child.exitCode !== null) throw new Error(`backend exited early (${child.exitCode}): ${getLog ? getLog() : ""}`);
    try {
      const res = await fetch(`http://127.0.0.1:${port}/healthz`);
      if (res.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`backend health timeout: ${getLog ? getLog() : ""}`);
}

async function waitRefreshLog(getLog) {
  for (let i = 0; i < 120; i += 1) {
    const out = getLog();
    if (/leaderboard snapshots? refreshed|leaderboard snapshot refresh failed/.test(out)) return out;
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error("refresh log timeout: " + getLog());
}

async function stopBackend(child) {
  if (child.exitCode !== null) return;
  child.kill("SIGTERM");
  await Promise.race([once(child, "exit"), new Promise((r) => setTimeout(r, 5000))]);
  if (child.exitCode === null) {
    child.kill("SIGKILL");
    await Promise.race([once(child, "exit"), new Promise((r) => setTimeout(r, 2000))]);
  }
}

async function httpJson(port, route, { method = "GET", body = null, token = null } = {}) {
  const res = await fetch(`http://127.0.0.1:${port}${route}`, {
    method,
    headers: {
      ...(body ? { "Content-Type": "application/json" } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}

async function installUpToStep(db, maxStepId, { withArchive = false } = {}) {
  await db.exec(`
    CREATE TABLE IF NOT EXISTS public.tokentracker_self_host_installations(
      step text PRIMARY KEY,checksum text NOT NULL,installed_at timestamptz NOT NULL DEFAULT clock_timestamp());
    ALTER TABLE public.tokentracker_self_host_installations ENABLE ROW LEVEL SECURITY;
    REVOKE ALL ON public.tokentracker_self_host_installations FROM PUBLIC,anon,authenticated;
    GRANT ALL ON public.tokentracker_self_host_installations TO project_admin;
  `);
  const list = steps();
  const stopIdx = list.findIndex((s) => s.id === maxStepId);
  assert.ok(stopIdx >= 0, `missing ${maxStepId}`);
  const subset = list.slice(0, stopIdx + 1);
  if (withArchive) {
    const preIds = ["01-private-baseline","02-account-sessions","03-device-identity","04-private-aggregation","04b-deepseek-time-priced-patterns","04c-self-host-public-face","04d-public-views-revoke","04e-achievement-badges","04f-user-settings-name","20261003120000_cloud-subscriptions","20261004120000_cloud-machine-access","10-self-hosted-policy","11-token-environment-validation","19-account-badges"];
    for (const s of subset.filter((x) => preIds.includes(x.id))) {
      await db.exec(s.sql);
      await db.query("INSERT INTO public.tokentracker_self_host_installations(step, checksum) VALUES ($1, $2)", [s.id, digest(s.sql)]);
    }
    await db.exec(manifestRead("supabase/migrations/20261209000700_tokentracker_leaderboard_refresh_rpcs.sql").replace(/\bservice_role\b/g, "project_admin"));
    await db.exec(manifestRead("migrations/20260904083630_add-single-scan-account-usage-candidate.sql").replaceAll("account_usage_grouped_single_scan_candidate", "account_usage_grouped"));
    await db.exec(manifestRead("migrations/20261005120000_cloud-usage-archive.sql"));
    for (const s of subset.filter((x) => !preIds.includes(x.id))) {
      await db.exec(s.sql);
      await db.query("INSERT INTO public.tokentracker_self_host_installations(step, checksum) VALUES ($1, $2)", [s.id, digest(s.sql)]);
    }
    return;
  }
  for (const step of subset) {
    await db.exec(step.sql);
    await db.query(
      "INSERT INTO public.tokentracker_self_host_installations(step, checksum) VALUES ($1, $2)",
      [step.id, digest(step.sql)],
    );
  }
}

// ---------------------------------------------------------------------------
// W8-A: Concurrency Harness Safety Guards (Hostname + Empty Scratch DB)
// ---------------------------------------------------------------------------

test("W8-A: verify-pg-concurrency safety guards refuse managed hosts and non-empty DBs", async () => {
  assert.throws(
    () => assertSafeTargetUrl("postgres://user:pass@db.abcdefg.supabase.co:5432/postgres", true),
    /managed\/prod hostname/i,
  );
  assert.throws(
    () => assertSafeTargetUrl("postgres://user:pass@prod.rds.amazonaws.com:5432/prod", true),
    /managed\/prod hostname/i,
  );
  assert.throws(
    () => assertSafeTargetUrl("postgres://user:pass@pg.internal.company:5432/app_db", true),
    /local\/CI host or \*test\* database/i,
  );
  assertSafeTargetUrl("postgres://postgres:postgres@127.0.0.1:5432/postgres", true);
  assertSafeTargetUrl("postgres://postgres:postgres@ci-db.example:5432/w8_pg_test", true);

  const db = await platform();
  try {
    // Minimal clean DB without pre-seeded auth.users passes preflight
    await db.exec("DROP TABLE auth.users;");
    await assertEmptyScratchDatabase(db);

    // Non-empty auth.users must be rejected
    await db.exec("CREATE TABLE auth.users(id uuid PRIMARY KEY); INSERT INTO auth.users(id) VALUES (gen_random_uuid());");
    await assert.rejects(assertEmptyScratchDatabase(db), /REFUSED non-empty database/i);

    // Any existing public table must be rejected
    await db.exec("TRUNCATE auth.users; CREATE TABLE public.sentinel_existing(id int);");
    await assert.rejects(assertEmptyScratchDatabase(db), /REFUSED non-empty database/i);
  } finally {
    await db.close();
  }
});

test("W8-A (R01): verify-pg-concurrency imports cleanly without pg installed and still exits 2 when invoked as CLI", () => {
  assert.throws(
    () => loadPgClient(() => {
      const err = new Error("Cannot find module 'pg'");
      err.code = "MODULE_NOT_FOUND";
      throw err;
    }),
    (err) => err.exitCode === 2 && /REAL-PG-CONCURRENCY BLOCKED: 'pg' package unavailable/.test(err.message),
  );

  const scriptPath = path.join(ROOT, "scripts/leaderboard/verify-pg-concurrency.cjs");
  const blockPgScript = (entryExpr) => `
    const Module = require("node:module");
    const origLoad = Module._load;
    Module._load = function patched(request, parent, isMain) {
      if (request === "pg") {
        const err = new Error("Cannot find module 'pg'");
        err.code = "MODULE_NOT_FOUND";
        throw err;
      }
      return origLoad.call(this, request, parent, isMain);
    };
    ${entryExpr}
  `;

  // 1) Importing module helpers must succeed even when pg is absent (CI / clean npm ci).
  const importRes = spawnSync(
    process.execPath,
    ["-e", blockPgScript(`const mod = require(${JSON.stringify(scriptPath)}); if (typeof mod.assertSafeTargetUrl !== "function") process.exit(9); mod.assertSafeTargetUrl("postgres://postgres:postgres@127.0.0.1:5432/postgres", true); console.log("IMPORT_OK");`)],
    { cwd: ROOT, encoding: "utf8" },
  );
  assert.equal(importRes.status, 0, `expected clean import without pg, got stderr: ${importRes.stderr}`);
  assert.match(importRes.stdout, /IMPORT_OK/);

  // 2) Running CLI entrypoint directly without pg must still exit 2 explicitly.
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-w8-nopg-"));
  const preloadPath = path.join(tmpDir, "block-pg.cjs");
  fs.writeFileSync(preloadPath, blockPgScript(""), "utf8");
  try {
    const cliRes = spawnSync(
      process.execPath,
      ["-r", preloadPath, scriptPath],
      { cwd: ROOT, encoding: "utf8" },
    );
    assert.equal(cliRes.status, 2, `expected exit 2 when CLI runs without pg, got ${cliRes.status}: ${cliRes.stderr}`);
    assert.match(cliRes.stderr, /REAL-PG-CONCURRENCY BLOCKED: 'pg' package unavailable in node_modules/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// W8-B: Epoch Trigger Tie-Breaker Precision (Step 50 Bug vs Step 51 Fix)
// ---------------------------------------------------------------------------

test("W8-B: reproduces step 50 winner/owner blind spots and verifies step 51 fixes all three while preserving no-op suppression", async () => {
  const db = await platform();
  try {
    await installUpToStep(db, "50-leaderboard-w7-close", { withArchive: true });
    const step51 = steps().find((s) => s.id === "51-leaderboard-w8-parity-and-triggers");
    assert.ok(step51, "missing step 51");

    const uid = randomUUID();
    const d1 = randomUUID();
    const d2 = randomUUID();
    const sharedMachine = randomUUID();
    const curDevA = randomUUID();
    const curDevB = randomUUID();
    const today = utcDayOffset(0);
    const hour = `${today}T10:00:00Z`;

    await db.query("INSERT INTO auth.users(id) VALUES ($1)", [uid]);
    await db.query(
      `INSERT INTO public.tokentracker_devices(id, user_id, device_name, platform, machine_id, created_at)
       VALUES
        ($1, $5, 'cluster-a', 'win32', $6, '2026-12-01T00:00:00Z'),
        ($2, $5, 'cluster-b', 'win32', $7, '2026-12-02T00:00:00Z'),
        ($3, $5, 'cur-a', 'win32', $8, '2026-12-01T00:00:00Z'),
        ($4, $5, 'cur-b', 'win32', $9, '2026-12-02T00:00:00Z')`,
      [d1, d2, curDevA, curDevB, uid, sharedMachine, randomUUID(), randomUUID(), randomUUID()],
    );
    await db.query("INSERT INTO public.tokentracker_device_machine(device_id, machine_cluster_id) VALUES ($1,$2),($3,$2)",
      [d1, sharedMachine, d2]);

    // Same cluster, same hour, same model, IDENTICAL total_tokens=500000, DIFFERENT observed (0 vs 250000):
    await db.query(
      `INSERT INTO public.tokentracker_hourly
        (user_id,device_id,hour_start,source,model,input_tokens,cached_input_tokens,
         cache_creation_input_tokens,output_tokens,reasoning_output_tokens,total_tokens,
         billable_total_tokens,conversations,total_cost_usd,cache_observed_input_tokens,credits,cost_cny,archive_revision,updated_at)
       VALUES
        ($1,$2,$5::timestamptz,'codex','gpt-5',500000,0,0,0,0,500000,500000,1,0,0,0,0,1,'2026-12-10T01:00:00Z'),
        ($1,$3,$5::timestamptz,'codex','gpt-5',500000,0,0,0,0,500000,500000,1,0,250000,0,0,1,'2026-12-10T00:00:00Z'),
        ($1,$4,$5::timestamptz,'cursor','gpt-5',100000,0,0,0,0,100000,100000,1,0,0,0,0,1,'2026-12-10T01:00:00Z')`,
      [uid, d1, d2, curDevB, hour],
    );

    const readCanonicalObs = async () => Number((await db.query(
      "SELECT cache_observed_input_tokens FROM public.leaderboard_canonical_hourly($1::timestamptz, ($1::timestamptz + interval '1 hour')) WHERE user_id=$2 AND source='codex'",
      [hour, uid],
    )).rows[0].cache_observed_input_tokens);
    const readCursorOwner = async () => (await db.query(
      "SELECT public.leaderboard_source_owner($1, 'cursor') AS o",
      [uid],
    )).rows[0].o;
    const readEpoch = async () => (await db.query(
      "SELECT public.leaderboard_read_version_token(false)->>'epoch' AS e",
    )).rows[0].e;

    assert.equal(await readCanonicalObs(), 0, "initially d1 (newer updated_at) wins");
    assert.equal(await readCursorOwner(), curDevB, "curDevB is only active cursor uploader");
    // Give curDevA cursor too so curDevA (earlier created_at) becomes owner
    await db.query(
      `INSERT INTO public.tokentracker_hourly
        (user_id,device_id,hour_start,source,model,input_tokens,cached_input_tokens,
         cache_creation_input_tokens,output_tokens,reasoning_output_tokens,total_tokens,
         billable_total_tokens,conversations,total_cost_usd,cache_observed_input_tokens,credits,cost_cny,archive_revision,updated_at)
       VALUES ($1,$2,$3::timestamptz,'cursor','gpt-5',100000,0,0,0,0,100000,100000,1,0,0,0,0,1,'2026-12-10T01:00:00Z')`,
      [uid, curDevA, hour],
    );
    assert.equal(await readCursorOwner(), curDevA);

    // Proof of Step 50 bugs:
    const epBefore50 = await readEpoch();
    await db.query(
      "UPDATE public.tokentracker_hourly SET updated_at='2026-12-10T02:00:00Z' WHERE user_id=$1 AND device_id=$2 AND source='codex'",
      [uid, d2],
    );
    assert.equal(await readCanonicalObs(), 250000, "updating updated_at FLIPPED canonical winner to d2!");
    assert.equal(await readEpoch(), epBefore50, "Step 50 MISSED updated_at winner flip!");

    await db.query(
      "UPDATE public.tokentracker_hourly SET archive_revision=5 WHERE user_id=$1 AND device_id=$2 AND source='codex'",
      [uid, d2],
    );
    assert.equal(await readEpoch(), epBefore50, "Step 50 MISSED archive_revision update!");

    await db.query(
      "UPDATE public.tokentracker_devices SET created_at='2026-11-01T00:00:00Z' WHERE id=$1",
      [curDevB],
    );
    assert.equal(await readCursorOwner(), curDevB, "updating devices.created_at FLIPPED cursor owner to curDevB!");
    assert.equal(await readEpoch(), epBefore50, "Step 50 MISSED devices.created_at owner flip!");

    // Now install Step 51 and verify ALL THREE flip triggers bump epoch:
    await db.exec(step51.sql);

    const ep0 = await readEpoch();
    await db.query(
      "UPDATE public.tokentracker_hourly SET updated_at='2026-12-10T03:00:00Z' WHERE user_id=$1 AND device_id=$2 AND source='codex'",
      [uid, d1],
    );
    assert.equal(await readCanonicalObs(), 0, "canonical winner flipped back to d1");
    const ep1 = await readEpoch();
    assert.notEqual(ep1, ep0, "Step 51 MUST bump epoch when tokentracker_hourly.updated_at changes");

    await db.query(
      "UPDATE public.tokentracker_hourly SET archive_revision=9 WHERE user_id=$1 AND device_id=$2 AND source='codex'",
      [uid, d1],
    );
    const ep2 = await readEpoch();
    assert.notEqual(ep2, ep1, "Step 51 MUST bump epoch when tokentracker_hourly.archive_revision changes");

    await db.query(
      "UPDATE public.tokentracker_devices SET created_at='2026-10-01T00:00:00Z' WHERE id=$1",
      [curDevA],
    );
    assert.equal(await readCursorOwner(), curDevA, "cursor owner flipped back to curDevA");
    const ep3 = await readEpoch();
    assert.notEqual(ep3, ep2, "Step 51 MUST bump epoch when tokentracker_devices.created_at changes");

    // Verify 0-row DML and device metadata heartbeats suppress epoch bumps on archive-enabled DBs
    // (Note: on archive DBs, any >=1-row UPDATE on tokentracker_hourly intentionally fires
    // cloud_hourly_revision BEFORE UPDATE which advances NEW.archive_revision via nextval.)
    await db.query("UPDATE public.tokentracker_hourly SET input_tokens=input_tokens WHERE user_id=$1 AND false", [uid]);
    await db.query(
      "UPDATE public.tokentracker_devices SET platform='darwin', machine_id=$1 WHERE id=$2",
      [randomUUID(), curDevA],
    );
    assert.equal(await readEpoch(), ep3, "Step 51 must keep 0-row and device heartbeat suppression under archive schema");
  } finally {
    await db.close();
  }

  // Also verify online-only (non-archive) Step 51: byte-identical hourly UPDATE & hourly.created_at-only suppress epoch,
  // while tokentracker_hourly.updated_at and tokentracker_devices.created_at bump epoch.
  const onlineDb = await platform();
  try {
    await installUpToStep(onlineDb, "51-leaderboard-w8-parity-and-triggers", { withArchive: false });
    const uid2 = randomUUID();
    const dOnline = randomUUID();
    await onlineDb.query("INSERT INTO auth.users(id) VALUES ($1)", [uid2]);
    await onlineDb.query(
      "INSERT INTO public.tokentracker_devices(id,user_id,device_name,platform,machine_id) VALUES ($1,$2,'online','win32',$3)",
      [dOnline, uid2, randomUUID()],
    );
    await onlineDb.query(
      `INSERT INTO public.tokentracker_hourly
        (user_id,device_id,hour_start,source,model,input_tokens,cached_input_tokens,
         cache_creation_input_tokens,output_tokens,reasoning_output_tokens,total_tokens,
         billable_total_tokens,conversations,total_cost_usd,cache_observed_input_tokens,credits,cost_cny,updated_at)
       VALUES ($1,$2,'2026-12-14T10:00:00Z','codex','gpt-5',500000,0,0,0,0,500000,500000,1,0,0,0,0,'2026-12-14T10:05:00Z')`,
      [uid2, dOnline],
    );
    const ep = async () => (await onlineDb.query("SELECT public.leaderboard_read_version_token(false)->>'epoch' AS e")).rows[0].e;
    const epBase = await ep();
    await onlineDb.query("UPDATE public.tokentracker_hourly SET created_at=clock_timestamp() WHERE user_id=$1", [uid2]);
    await onlineDb.query("UPDATE public.tokentracker_hourly SET input_tokens=input_tokens WHERE user_id=$1 AND false", [uid2]);
    await onlineDb.query("UPDATE public.tokentracker_hourly SET input_tokens=500000 WHERE user_id=$1 AND device_id=$2", [uid2, dOnline]);
    await onlineDb.query("UPDATE public.tokentracker_devices SET platform='linux', machine_id=$1 WHERE id=$2", [randomUUID(), dOnline]);
    assert.equal(await ep(), epBase, "Online-only Step 51 must suppress created_at, 0-row, identical hourly, and device metadata updates");

    await onlineDb.query("UPDATE public.tokentracker_hourly SET updated_at='2026-12-14T10:10:00Z' WHERE user_id=$1", [uid2]);
    const epUpd = await ep();
    assert.notEqual(epUpd, epBase, "Online-only Step 51 must bump on tokentracker_hourly.updated_at");
    await onlineDb.query("UPDATE public.tokentracker_devices SET created_at='2026-12-01T00:00:00Z' WHERE id=$1", [dOnline]);
    assert.notEqual(await ep(), epUpd, "Online-only Step 51 must bump on tokentracker_devices.created_at");
  } finally {
    await onlineDb.close();
  }
});

// ---------------------------------------------------------------------------
// W8-C: Real local-backend.cjs 7-Case Public Read E2E Reconciliation
// ---------------------------------------------------------------------------

test("W8-C: real local-backend public reads reconcile canonical account/cluster/anonymous/private/revoked parity across all 7 cases", { timeout: 240000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-w8c-public-"));
  const port = await freePort();
  const password = `Pass-${randomUUID()}aA1!`;
  let activeChild = null;
  let db = null;

  const mkUser = (tag) => {
    const email = `${tag}-${randomUUID().slice(0, 8)}@example.invalid`;
    const r = spawnSync(process.execPath, [BACKEND, "--create-user", email, "--port", String(port)], {
      cwd: ROOT,
      env: {
        ...process.env,
        TOKENTRACKER_LOCAL_BACKEND_DIR: dir,
        TOKENTRACKER_LOCAL_BACKEND_PASSWORD: password,
        TOKENTRACKER_LOCAL_BACKEND_MULTI_USER: "1",
      },
      encoding: "utf8",
      timeout: 120000,
    });
    assert.equal(r.status, 0, r.stderr || r.stdout);
    return { email, password };
  };

  try {
    const specs = ["single", "twocluster", "mixed", "anon", "priv", "revoked", "dupcluster"];
    const creds = Object.fromEntries(specs.map((k) => [k, mkUser(k)]));

    let running = startBackend(dir, port, { TOKENTRACKER_LOCAL_BACKEND_MULTI_USER: "1" });
    activeChild = running.child;
    await waitHealth(port, running.child, running.log);
    await waitRefreshLog(running.log);

    const accounts = {};
    for (const k of specs) {
      const login = await httpJson(port, "/api/auth/sessions", { method: "POST", body: creds[k] });
      assert.equal(login.status, 200, JSON.stringify(login.data));
      accounts[k] = { token: login.data.accessToken, userId: login.data.user.id };
    }

    const issue = async (k, name, machineId = randomUUID()) => {
      const r = await httpJson(port, "/functions/tokentracker-device-token-issue", {
        method: "POST",
        token: accounts[k].token,
        body: { device_name: name, platform: "test", machine_id: machineId },
      });
      assert.equal(r.status, 200, JSON.stringify(r.data));
      return r.data;
    };

    const today = utcDayOffset(0);
    const mk = (hour, source, model, input) => ({
      hour_start: `${today}T${hour}:00Z`, source, model,
      input_tokens: input, cached_input_tokens: 0, cache_creation_input_tokens: 0,
      output_tokens: 0, reasoning_output_tokens: 0, total_tokens: input,
      billable_total_tokens: input, total_cost_usd: 0, conversation_count: 1, cache_observed_input_tokens: 0,
    });
    const ingest = async (devToken, buckets) => {
      const r = await httpJson(port, "/functions/tokentracker-ingest", { method: "POST", token: devToken, body: { buckets } });
      assert.equal(r.status, 200, JSON.stringify(r.data));
    };

    // 1) single: 300k
    const sDev = await issue("single", "single-pc");
    await ingest(sDev.token, [mk("01:00", "codex", "gpt-5", 300000)]);

    // 2) twocluster: 500k + 400k = 900k
    const tDev1 = await issue("twocluster", "two-c1");
    const tDev2 = await issue("twocluster", "two-c2");
    await ingest(tDev1.token, [mk("02:00", "codex", "gpt-5", 500000)]);
    await ingest(tDev2.token, [mk("03:00", "claude", "claude-sonnet-4-6", 400000)]);

    // 3) mixed: two active clusters (500k + 400k) + revoked cursor(300k)/agent2api(200k) = 1.4M
    const mDev1 = await issue("mixed", "mix-c1");
    const mDev2 = await issue("mixed", "mix-c2");
    const mRev = await issue("mixed", "mix-rev");
    await ingest(mDev1.token, [mk("04:00", "codex", "gpt-5", 500000)]);
    await ingest(mDev2.token, [mk("05:00", "claude", "claude-sonnet-4-6", 400000)]);
    await ingest(mRev.token, [mk("06:00", "cursor", "gpt-5", 300000), mk("07:00", "agent2api", "gpt-5", 200000)]);

    // 4) anon: anonymous account with two clusters (350k + 250k = 600k)
    const aDev1 = await issue("anon", "anon-c1");
    const aDev2 = await issue("anon", "anon-c2");
    await ingest(aDev1.token, [mk("08:00", "codex", "gpt-5", 350000)]);
    await ingest(aDev2.token, [mk("09:00", "claude", "claude-sonnet-4-6", 250000)]);

    // 5) priv: private account (800k)
    const pDev = await issue("priv", "priv-pc");
    await ingest(pDev.token, [mk("10:00", "codex", "gpt-5", 800000)]);

    // 6) revoked: devA(cursor 300k) + devB(cursor 300k + claude 200k) -> devA revoked => 500k, ownership -> devB
    const rDevA = await issue("revoked", "rev-a");
    const rDevB = await issue("revoked", "rev-b");
    await ingest(rDevA.token, [mk("11:00", "cursor", "gpt-5", 300000)]);
    await ingest(rDevB.token, [mk("11:00", "cursor", "gpt-5", 300000), mk("12:00", "claude", "claude-sonnet-4-6", 200000)]);

    // 7) dupcluster: shared machine cluster across two devices (both upload identical 600k trae-cn + 150k codex) + second cluster (100k) => 850k total (1x dedup!)
    const sharedMid = randomUUID();
    const dDev1a = await issue("dupcluster", "dup-c1a", sharedMid);
    const dDev1b = await issue("dupcluster", "dup-c1b", sharedMid);
    const dDev2 = await issue("dupcluster", "dup-c2");
    await ingest(dDev1a.token, [mk("13:00", "trae-cn", MODEL, 600000), mk("14:00", "codex", "gpt-5", 150000)]);
    await ingest(dDev1b.token, [mk("13:00", "trae-cn", MODEL, 600000), mk("14:00", "codex", "gpt-5", 150000)]);
    await ingest(dDev2.token, [mk("15:00", "claude", "claude-sonnet-4-6", 100000)]);

    await stopBackend(running.child);
    activeChild = null;

    db = new PGlite(dir);
    await db.waitReady;
    for (const k of specs) {
      await db.query(
        `INSERT INTO public.tokentracker_user_settings(user_id, leaderboard_public, leaderboard_anonymous)
         VALUES ($1, $2, $3)
         ON CONFLICT (user_id) DO UPDATE SET leaderboard_public=EXCLUDED.leaderboard_public, leaderboard_anonymous=EXCLUDED.leaderboard_anonymous`,
        [accounts[k].userId, k !== "priv", k === "anon"],
      );
      await db.query(
        `INSERT INTO public.tokentracker_user_profiles(user_id, display_name)
         VALUES ($1, $2)
         ON CONFLICT (user_id) DO UPDATE SET display_name=EXCLUDED.display_name`,
        [accounts[k].userId, `User-${k}`],
      );
    }
    await db.query("UPDATE public.tokentracker_devices SET revoked_at=now() WHERE id IN ($1, $2)", [mRev.device_id, rDevA.device_id]);
    await db.query("UPDATE public.tokentracker_device_machine SET machine_cluster_id=$1 WHERE device_id=$2", [dDev1a.device_id, dDev1b.device_id]);
    await db.close();
    db = null;

    running = startBackend(dir, port, { TOKENTRACKER_LOCAL_BACKEND_MULTI_USER: "1" });
    activeChild = running.child;
    await waitHealth(port, running.child, running.log);
    await waitRefreshLog(running.log);

    // Call real public endpoints using single's JWT as viewer
    const lbRes = await httpJson(port, "/functions/tokentracker-leaderboard?period=week&limit=50", { token: accounts.single.token });
    assert.equal(lbRes.status, 200, JSON.stringify(lbRes.data));
    const entries = lbRes.data.entries || [];
    assert.equal(entries.length, 6, "private user excluded, 6 public/anon accounts returned: " + JSON.stringify(entries.map((e) => e.display_name)));

    const byName = new Map(entries.map((e) => [e.display_name, e]));
    assert.equal(byName.has("User-priv"), false, "private user must never appear in public entries");

    const anonEntry = entries.find((e) => e.is_anonymous === true || e.display_name === "Anonymous");
    assert.ok(anonEntry, "anonymous account with 2 clusters must stay on board");
    assert.equal(Number(anonEntry.total_tokens), 600000, "anonymous account retains full 600k across both clusters");
    assert.deepEqual(anonEntry.devices || [], [], "anonymous entry must not expose devices[]");
    assert.equal(anonEntry.user_id, null, "anonymous entry must redact user_id to other viewers");

    const expectEntries = [
      { key: "single", tokens: 300000, devices: 0 },
      { key: "twocluster", tokens: 900000, devices: 2 },
      { key: "mixed", tokens: 1400000, devices: 2 },
      { key: "revoked", tokens: 500000, devices: 0 },
      { key: "dupcluster", tokens: 850000, devices: 2 },
    ];
    for (const exp of expectEntries) {
      const entry = byName.get(`User-${exp.key}`);
      assert.ok(entry, `missing public entry User-${exp.key}`);
      assert.equal(Number(entry.total_tokens), exp.tokens, `leaderboard ${exp.key} tokens`);
      assert.equal((entry.devices || []).length, exp.devices, `leaderboard ${exp.key} devices length`);
      if (exp.key === "mixed") {
        const subSum = entry.devices.reduce((s, d) => s + Number(d.total_tokens), 0);
        assert.equal(subSum, 900000, "mixed sub-devices carry active clusters only (900k), while account holds full 1.4M");
      }
      if (exp.key === "dupcluster") {
        assert.equal(entry.devices.reduce((s, d) => s + Number(d.total_tokens), 0), 850000, "duplicate machine_cluster deduped in devices[]");
      }

      const prof = await httpJson(port, `/functions/tokentracker-leaderboard-profile?user_id=${accounts[exp.key].userId}&period=week&tz=UTC`, {
        token: accounts.single.token,
      });
      assert.equal(prof.status, 200, `profile ${exp.key}: ${JSON.stringify(prof.data)}`);
      assert.equal(Number(prof.data.totals.total_tokens), exp.tokens, `profile ${exp.key} tokens`);
      assert.ok(Math.abs(Number(prof.data.totals.estimated_cost_usd) - Number(entry.estimated_cost_usd)) < 0.02,
        `profile cost ${prof.data.totals.estimated_cost_usd} != leaderboard cost ${entry.estimated_cost_usd} for ${exp.key}`);

      const sum = await httpJson(port, `/functions/tokentracker-account-summary?from=${today}&to=${today}&tz=UTC`, {
        token: accounts[exp.key].token,
      });
      assert.equal(sum.status, 200);
      assert.equal(Number(sum.data.totals.total_tokens), exp.tokens, `account-summary ${exp.key} tokens`);
    }

    // Check anonymous self me + profile + account-summary, and private self me vs viewer 404
    const anonLb = await httpJson(port, "/functions/tokentracker-leaderboard?period=week", { token: accounts.anon.token });
    assert.equal(Number(anonLb.data.me.total_tokens), 600000);
    const privLb = await httpJson(port, "/functions/tokentracker-leaderboard?period=week", { token: accounts.priv.token });
    assert.equal(Number(privLb.data.me.total_tokens), 800000);
    assert.equal((await httpJson(port, `/functions/tokentracker-leaderboard-profile?user_id=${accounts.priv.userId}&period=week`, {
      token: accounts.single.token,
    })).status, 404, "private user profile must return 404 to non-owner");

    await stopBackend(running.child);
    activeChild = null;
  } finally {
    if (db) await db.close().catch(() => {});
    if (activeChild) await stopBackend(activeChild);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// W8-E (M01/M02): Hosted Ledger Checksums + Pre-W4 Drift + Active Cron Guard
// ---------------------------------------------------------------------------

test("W8-E (M01): reconciles hosted prod ledger state with adaptSqlForSupabase, blocks on obsolete cron & unapproved drift", async () => {
  const db = await platform();
  try {
    await db.exec(`
      CREATE TABLE IF NOT EXISTS public.tokentracker_self_host_installations(
        step text PRIMARY KEY, checksum text NOT NULL, installed_at timestamptz NOT NULL DEFAULT clock_timestamp());
      CREATE SCHEMA IF NOT EXISTS cron;
      CREATE TABLE cron.job(jobid bigint PRIMARY KEY, jobname text, command text, active boolean);
      INSERT INTO cron.job VALUES (3, 'tokentracker-leaderboard-devices', 'SELECT public.leaderboard_device_snapshot_refresh();', true);
    `);

    const exactDec9 = {
      "31-account-cache-ttl": "28426e2321ea21e363b5bccfc153f22ffe9cdb1f6dcae374b95d5312716dd47a",
      "33-account-daily-wire-names": "c6d1e0c53f283d75d5ba5e9c1f9ecd8a52082587c5912cc26ad1c2475a13c366",
    };
    const all = steps();
    const stopIdx = all.findIndex((s) => s.id === "35-claims-revision");
    for (const s of all.slice(0, stopIdx + 1)) {
      await db.exec(adaptSqlForSupabase(s.sql));
      // Hosted track executes adaptSqlForSupabase; 31 & 33 use exact verified Dec-9 prod hashes
      const recorded = exactDec9[s.id] || digest(adaptSqlForSupabase(s.sql));
      await db.query(
        "INSERT INTO public.tokentracker_self_host_installations(step, checksum) VALUES ($1, $2)",
        [s.id, recorded],
      );
    }
    // Simulate hosted extra row 34b-leaderboard-public-privacy-grants
    await db.query(
      "INSERT INTO public.tokentracker_self_host_installations(step, checksum) VALUES ('34b-leaderboard-public-privacy-grants', 'legacy-34b')",
    );
    // Apply 36, 37, 38 out-of-band without ledger entries (hosted-adapted)
    for (const id of ["36-trae-cn-bill-credits", "37-leaderboard-account-first", "38-leaderboard-trae-cn-hourly-source"]) {
      await db.exec(adaptSqlForSupabase(all.find((s) => s.id === id).sql));
    }

    // 0) Arbitrary unapproved pre-W4 checksum drift MUST still fail closed even when allowKnownPreW4Drift=true
    const orig32 = (await db.query("SELECT checksum FROM public.tokentracker_self_host_installations WHERE step='32-account-cache-write-invalidation'")).rows[0].checksum;
    await db.query("UPDATE public.tokentracker_self_host_installations SET checksum='arbitrary-unlisted-drift' WHERE step='32-account-cache-write-invalidation'");
    await assert.rejects(
      reconcileLegacySteps(db, { apply: false, track: "hosted", allowKnownPreW4Drift: true }),
      /checksum mismatch for 32-account-cache-write-invalidation/,
    );
    await db.query("UPDATE public.tokentracker_self_host_installations SET checksum=$1 WHERE step='32-account-cache-write-invalidation'", [orig32]);

    // 1) Without track='hosted' (forcing self-host track), hosted Dec-9 hashes fail closed as mismatch;
    //    when track='hosted' or 'auto' (via 34b), they match adaptSqlForSupabase cleanly (0 unexpected drift)!
    await assert.rejects(
      reconcileLegacySteps(db, { apply: true, track: "self-host" }),
      /checksum mismatch/,
    );
    // 2) Active obsolete cron (jobid=3) still blocks apply
    await assert.rejects(
      reconcileLegacySteps(db, { apply: true, track: "hosted", allowKnownPreW4Drift: true }),
      /obsolete leaderboard_device_snapshot_refresh cron is active/,
    );

    // 3) Retire obsolete cron (M02) -> verify privilege gate catches anon EXECUTE before clean apply
    await db.query("UPDATE cron.job SET active = false WHERE jobid = 3");
    await db.exec("GRANT EXECUTE ON FUNCTION public.cloud_ingest_usage(text,text,jsonb,jsonb,text) TO anon");
    await assert.rejects(
      reconcileLegacySteps(db, { apply: false, track: "hosted", allowKnownPreW4Drift: true }),
      /still executable by anon\/authenticated/,
    );
    await db.exec("REVOKE EXECUTE ON FUNCTION public.cloud_ingest_usage(text,text,jsonb,jsonb,text) FROM anon");

    const dry = await reconcileLegacySteps(db, { apply: false, track: "auto", allowKnownPreW4Drift: true });
    assert.equal(dry.track, "hosted");
    assert.deepEqual(dry.preW4DriftSteps, []);
    assert.equal(dry.steps.every((s) => s.status === "eligible_dry_run"), true);

    const applied = await reconcileLegacySteps(db, { apply: true, track: "hosted", allowKnownPreW4Drift: true });
    assert.equal(applied.steps.every((s) => s.status === "registered"), true);
    const ledger = (await db.query(
      "SELECT step, checksum FROM public.tokentracker_self_host_installations WHERE step IN ('36-trae-cn-bill-credits','37-leaderboard-account-first','38-leaderboard-trae-cn-hourly-source') ORDER BY step",
    )).rows;
    assert.equal(ledger.length, 3);
    for (const row of ledger) {
      assert.equal(row.checksum, digest(adaptSqlForSupabase(all.find((s) => s.id === row.step).sql)));
    }
  } finally {
    await db.close();
  }
});

// ---------------------------------------------------------------------------
// W9-PRE (P02): rebuild-pricing-history.cjs fail-closed on incomplete days
// ---------------------------------------------------------------------------

test("W9-PRE (P02): rebuild-pricing-history exits code 2 (publishable=false) on incomplete coverage and preserves prior snapshots", { timeout: 120000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-w9-reb-"));
  const db = new PGlite(dir);
  await db.waitReady;
  try {
    await db.exec(`
      CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role; CREATE ROLE project_admin BYPASSRLS;
      CREATE SCHEMA auth; CREATE TABLE auth.users(id uuid PRIMARY KEY);
      CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$SELECT NULL::uuid$$;
      GRANT USAGE ON SCHEMA auth TO project_admin;
      GRANT SELECT(id) ON auth.users TO project_admin;
    `);
    for (const s of steps()) await db.exec(s.sql);
    await db.exec("CREATE TABLE IF NOT EXISTS public.tokentracker_leaderboard_rollup_meta_v2(id integer PRIMARY KEY, through timestamptz, repair_from date, rebuilt_at timestamptz);");
    const uid = randomUUID();
    const dev = randomUUID();
    await db.query("INSERT INTO auth.users(id) VALUES ($1)", [uid]);
    await db.query("INSERT INTO public.tokentracker_devices(id,user_id,device_name,platform,machine_id) VALUES ($1,$2,'d','test',$3)", [dev, uid, randomUUID()]);
    await db.exec(`CREATE TABLE IF NOT EXISTS public.tokentracker_leaderboard_rollup_daily_v2(
      user_id uuid NOT NULL, source text NOT NULL, model text NOT NULL, pricing_tier text NOT NULL DEFAULT 'peak',
      day date NOT NULL, total_tokens bigint NOT NULL DEFAULT 0, input_tokens bigint NOT NULL DEFAULT 0,
      output_tokens bigint NOT NULL DEFAULT 0, cached_input_tokens bigint NOT NULL DEFAULT 0,
      cache_creation_input_tokens bigint NOT NULL DEFAULT 0, reasoning_output_tokens bigint NOT NULL DEFAULT 0,
      PRIMARY KEY (user_id, source, model, pricing_tier, day)
    );`);
    await db.query(
      "INSERT INTO public.tokentracker_hourly(user_id,device_id,hour_start,source,model,input_tokens,cached_input_tokens,cache_creation_input_tokens,output_tokens,reasoning_output_tokens,total_tokens,billable_total_tokens,conversations,total_cost_usd,cache_observed_input_tokens,credits,cost_cny) VALUES ($1,$2,'2026-10-01T12:00:00Z','codex','gpt-5',5000,0,0,0,0,5000,5000,1,0,0,0,0),($1,$2,'2026-10-01T13:00:00Z','codex','gpt-5',5000,0,0,0,0,5000,5000,1,0,0,0,0)",
      [uid, dev],
    );
    await db.query("INSERT INTO public.tokentracker_leaderboard_rollup_meta_v2(id,through,repair_from,rebuilt_at) VALUES (1,'2026-10-03T00:00:00Z','2026-10-01',now())");
    await db.query("INSERT INTO public.tokentracker_leaderboard_rollup_daily_v2(user_id,source,model,pricing_tier,day,total_tokens,input_tokens) VALUES ($1,'codex','gpt-5','peak','2026-10-01',10000,10000)", [uid]);
    await db.query("DELETE FROM public.tokentracker_hourly WHERE user_id=$1 AND hour_start='2026-10-01T13:00:00Z'", [uid]);
    await db.query("INSERT INTO public.tokentracker_leaderboard_snapshots(user_id,period,from_day,to_day,rank,display_name,is_public,device_id,total_tokens,estimated_cost_usd) VALUES ($1,'total','1970-01-01','2026-10-02',1,'u',true,'',5000,0.01)", [uid]);
  } finally {
    await db.close();
  }

  try {
    const res = spawnSync(
      process.execPath,
      [path.join(ROOT, "scripts/leaderboard/rebuild-pricing-history.cjs"), "--dir", dir, "--from", "2026-10-01", "--to", "2026-10-02", "--batch-days", "1"],
      { cwd: ROOT, encoding: "utf8", timeout: 120000 },
    );
    assert.equal(res.status, 2, res.stderr || res.stdout);
    const summary = JSON.parse(res.stdout.trim().split("\n").pop());
    assert.equal(summary.complete, true);
    assert.equal(summary.publishable, false);
    assert.ok(summary.incomplete_days >= 1);

    const checkDb = new PGlite(dir);
    await checkDb.waitReady;
    try {
      const snaps = (await checkDb.query("SELECT total_tokens FROM public.tokentracker_leaderboard_snapshots")).rows;
      assert.equal(snaps.length, 1);
      assert.equal(Number(snaps[0].total_tokens), 5000, "prior valid snapshot must stay intact");
    } finally {
      await checkDb.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
