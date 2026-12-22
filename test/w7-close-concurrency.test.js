// W7-CLOSE Final Concurrency, Commit Barrier, Mixed Ownership & Load Gate:
// - C01: 64-slot FOR SHARE commit barrier + complete path epoch triggers
// - C02 (PGlite reproducible slice): T03/T04 true mid-tx SQL failure rollback + T05 watermarks
//   (Multi-connection PostgreSQL concurrency lives in scripts/leaderboard/verify-pg-concurrency.cjs)
// - C03: Real local-backend.cjs mixed active-cluster + unowned revoked-device history,
//   shared-source cluster conflict, re-ownership after revoke, and all-fail protection
// - C04: Zero-row/no-op/session telemetry suppression + isolated multi-user concurrency metrics
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { spawn, spawnSync } = require("node:child_process");
const { once } = require("node:events");
const { PGlite } = require("@electric-sql/pglite");
const { fixture } = require("./helpers/self-host-fixture.cjs");
const { computeRowCost, foldTraeRowCost, __setTraeFoldStateForTest } = require("../src/lib/local-api");

const ROOT = path.resolve(__dirname, "..");
const BACKEND = path.join(ROOT, "scripts/self-host/local-backend.cjs");
const MODEL = "deepseek-v4.1-flash";

function utcDayOffset(days) {
  const d = new Date();
  d.setUTCHours(0, 0, 0, 0);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

async function issueUser(instance, name) {
  const owner = await instance.user();
  const dev = await instance.request("tokentracker-device-token-issue", {
    device_name: name, platform: "test", machine_id: randomUUID(),
  }, owner);
  assert.equal(dev.response.status, 200, JSON.stringify(dev.data));
  return { owner, device: dev.data.device_id, machineId: dev.data.machine_id };
}

async function insertHourly(instance, owner, device, {
  day = utcDayOffset(0), hour = "12:00", source = "codex", model = "gpt-5",
  input = 500000, observed = 0, reported = 0,
} = {}) {
  await instance.db.query(`INSERT INTO public.tokentracker_hourly
    (user_id,device_id,hour_start,source,model,input_tokens,cached_input_tokens,
     cache_creation_input_tokens,output_tokens,reasoning_output_tokens,total_tokens,
     billable_total_tokens,conversations,total_cost_usd,cache_observed_input_tokens,credits,cost_cny)
    VALUES ($1,$2,$3,$4,$5,$6,0,0,0,0,$6,$6,1,$7,$8,0,0)
    ON CONFLICT (user_id,device_id,hour_start,source,model,official_space_hash) DO UPDATE SET
      input_tokens=EXCLUDED.input_tokens, total_tokens=EXCLUDED.total_tokens,
      billable_total_tokens=EXCLUDED.billable_total_tokens,
      total_cost_usd=EXCLUDED.total_cost_usd, cache_observed_input_tokens=EXCLUDED.cache_observed_input_tokens`,
  [owner, device, `${day}T${hour}:00Z`, source, model, input, reported, observed]);
}

async function refresh(instance, period = "week") {
  return instance.request(
    "tokentracker-leaderboard-refresh",
    { period, force_refresh: true },
    instance.env.INSFORGE_SERVICE_ROLE_KEY,
  );
}

async function snapshots(instance, period = "week", userId = null) {
  const q = userId
    ? "SELECT * FROM public.tokentracker_leaderboard_snapshots WHERE period=$1 AND user_id=$2 ORDER BY user_id, device_id"
    : "SELECT * FROM public.tokentracker_leaderboard_snapshots WHERE period=$1 ORDER BY user_id, device_id";
  return (await instance.db.query(q, userId ? [period, userId] : [period])).rows;
}

async function readEpoch(db) {
  return (await db.query("SELECT public.leaderboard_read_version_token(false)->>'epoch' AS e")).rows[0].e;
}

// ---------------------------------------------------------------------------
// C01: Commit Barrier ACLs + Complete Path Trigger Coverage + Auth-Preserved Erase
// ---------------------------------------------------------------------------
test("C01: leaderboard_lock_and_read_epoch commit barrier and all accounting paths bump epoch cleanly without gaps", async () => {
  const instance = await fixture({ withArchive: true });
  try {
    await instance.installRefreshSchema();
    const u = await issueUser(instance, "c01-main");
    await instance.db.query(
      "INSERT INTO public.tokentracker_user_settings (user_id, leaderboard_public) VALUES ($1, true) ON CONFLICT (user_id) DO UPDATE SET leaderboard_public=true",
      [u.owner],
    );

    const acl = (await instance.db.query(`SELECT
      has_function_privilege('anon','leaderboard_lock_and_read_epoch()','EXECUTE') AS anon_exec,
      has_function_privilege('authenticated','leaderboard_lock_and_read_epoch()','EXECUTE') AS auth_exec
    `)).rows[0];
    assert.deepEqual(acl, { anon_exec: false, auth_exec: false });

    const lockedEpoch = (await instance.db.query("SELECT public.leaderboard_lock_and_read_epoch() AS e")).rows[0].e;
    assert.equal(lockedEpoch, await readEpoch(instance.db));

    const dHist = utcDayOffset(-120);
    await insertHourly(instance, u.owner, u.device, { day: dHist, hour: "02:00", source: "codex", model: "gpt-5", input: 500000 });

    // 1. Direct rollup_daily_v2 mutation
    let prev = await readEpoch(instance.db);
    await instance.db.query(
      "INSERT INTO public.tokentracker_leaderboard_rollup_daily_v2(user_id,source,model,pricing_tier,day,total_tokens) VALUES ($1,'codex','gpt-5','standard',$2::date,123)",
      [u.owner, dHist],
    );
    let next = await readEpoch(instance.db);
    assert.notEqual(next, prev, "direct rollup_daily_v2 INSERT must bump epoch");

    // 2. Direct rollup_total_v2 mutation
    prev = next;
    await instance.db.query(
      "UPDATE public.tokentracker_leaderboard_rollup_total_v2 SET total_tokens = total_tokens + 100 WHERE user_id = $1 AND source = 'codex'",
      [u.owner],
    );
    next = await readEpoch(instance.db);
    assert.notEqual(next, prev, "direct rollup_total_v2 UPDATE must bump epoch");

    // 3. Direct pricing_daily_v1 mutation / manual rollback delete
    prev = next;
    await instance.db.query(
      `INSERT INTO public.tokentracker_leaderboard_pricing_daily_v1
        (user_id,device_id,day,source,model,pricing_tier,fold_class,total_tokens)
       VALUES ($1,$2,$3::date,'codex','gpt-5','standard','unmeasured',500000)`,
      [u.owner, u.device, dHist],
    );
    next = await readEpoch(instance.db);
    assert.notEqual(next, prev, "direct pricing_daily_v1 INSERT must bump epoch");
    prev = next;
    await instance.db.query("DELETE FROM public.tokentracker_leaderboard_pricing_daily_v1 WHERE user_id=$1 AND day=$2::date", [u.owner, dHist]);
    next = await readEpoch(instance.db);
    assert.notEqual(next, prev, "direct pricing_daily_v1 DELETE rollback must bump epoch");

    // 4. TRAE evidence & user settings / profile & alias map
    prev = next;
    await instance.db.query(
      "INSERT INTO public.tokentracker_account_trae_evidence(user_id,edition,model,hits,volume) VALUES ($1,'trae-cn',$2,500,1000)",
      [u.owner, MODEL],
    );
    next = await readEpoch(instance.db);
    assert.notEqual(next, prev, "evidence INSERT must bump epoch");

    prev = next;
    await instance.db.query("UPDATE public.tokentracker_user_settings SET leaderboard_anonymous=true WHERE user_id=$1", [u.owner]);
    next = await readEpoch(instance.db);
    assert.notEqual(next, prev, "user settings change must bump epoch");
    await instance.db.query("UPDATE public.tokentracker_user_settings SET leaderboard_anonymous=false WHERE user_id=$1", [u.owner]);

    prev = next;
    await instance.db.query("UPDATE public.tokentracker_user_profiles SET display_name='renamed-c01' WHERE user_id=$1", [u.owner]);
    next = await readEpoch(instance.db);
    assert.notEqual(next, prev, "user profile change must bump epoch");

    prev = next;
    await instance.db.query("INSERT INTO public.tokentracker_agent2api_antigravity_model_aliases(alias_key,canonical_key) VALUES ('testalias','testcanon')");
    next = await readEpoch(instance.db);
    assert.notEqual(next, prev, "agent2api alias update must bump epoch");

    // 5. Commit archive generation bumps epoch; auth_preserved cloud_erase_user_usage blocks stale publish
    prev = next;
    const genId = (await instance.db.query("SELECT public.cloud_prepare_usage_archive($1,$2,$3::date) AS g", [u.owner, u.device, dHist])).rows[0].g;
    // Prepared (uncommitted) archive must NOT churn global epoch!
    assert.equal(await readEpoch(instance.db), prev, "prepared uncommitted archive must not bump epoch");
    await instance.db.query("SELECT public.cloud_commit_usage_archive($1)", [genId]);
    next = await readEpoch(instance.db);
    assert.notEqual(next, prev, "committed archive must bump epoch");

    // 6. Verify T03 auth_preserved erasure prevents delayed generation with pre-erase epoch from resurrecting user
    const tokBeforeErase = (await instance.db.query("SELECT public.leaderboard_read_version_token(true) AS tok")).rows[0].tok;
    const delayedGen = randomUUID();
    await instance.db.query(
      `INSERT INTO public.tokentracker_leaderboard_snapshot_staging
        (generation_id,is_device_row,period,from_day,to_day,user_id,device_id,rank,display_name,total_tokens,estimated_cost_usd,is_public)
       VALUES ($1,false,'total',$2::date,$3::date,$4,'',1,'c01-main',500000,0.5,true)`,
      [delayedGen, dHist, utcDayOffset(0), u.owner],
    );
    await instance.db.query("SELECT public.cloud_erase_user_usage(gen_random_uuid(),$1,$1)", [u.owner]);
    const eraseAuthCheck = (await instance.db.query("SELECT count(*)::int c FROM auth.users WHERE id=$1", [u.owner])).rows[0].c;
    assert.equal(eraseAuthCheck, 1, "auth_preserved=true retains auth.users row");
    const delayedPublish = (await instance.db.query(
      "SELECT public.leaderboard_publish_snapshot_generation($1,'total',$2::date,$3::date,now(),1,0,$4,$5) AS res",
      [delayedGen, dHist, utcDayOffset(0), tokBeforeErase.epoch, Number(tokBeforeErase.read_seq)],
    )).rows[0].res;
    assert.equal(delayedPublish.published, false);
    assert.equal(delayedPublish.reason, "version_mismatch");
    assert.equal((await snapshots(instance, "total", u.owner)).length, 0);

    // 7. Verify BEFORE DELETE trigger installed on auth.users and direct delete bumps epoch
    const authTrigCnt = (await instance.db.query(
      "SELECT count(*)::int c FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='auth' AND c.relname='users' AND t.tgname='tokentracker_auth_users_w7c_epoch_bef_del'",
    )).rows[0].c;
    assert.equal(authTrigCnt, 1);
    const epBeforeDel = await readEpoch(instance.db);
    await instance.db.query("DELETE FROM auth.users WHERE id=$1", [u.owner]);
    assert.notEqual(await readEpoch(instance.db), epBeforeDel, "direct auth.users delete must bump epoch via BEFORE trigger");
  } finally {
    await instance.close();
  }
});

// ---------------------------------------------------------------------------
// C02 (PGlite slice): T04 Inside-Transaction SQL Failures & T05 Watermarks
// ---------------------------------------------------------------------------
test("C02 (T04/T05 PGlite slice): inside-tx cleanup/account-insert/device-insert SQL failures roll back completely & preserve watermarks", async () => {
  const instance = await fixture({ withArchive: false });
  try {
    await instance.installRefreshSchema();
    const u1 = await issueUser(instance, "t04-u1");
    const u2 = await issueUser(instance, "t04-u2");
    const today = utcDayOffset(0);
    await insertHourly(instance, u1.owner, u1.device, { day: today, hour: "10:00", source: "codex", model: "gpt-5", input: 1000000 });
    await insertHourly(instance, u2.owner, u2.device, { day: today, hour: "11:00", source: "codex", model: "gpt-5", input: 500000 });
    await instance.db.query(
      "INSERT INTO public.tokentracker_user_settings (user_id, leaderboard_public) VALUES ($1, true), ($2, true)",
      [u1.owner, u2.owner],
    );

    assert.equal((await refresh(instance, "week")).response.status, 200);
    assert.equal((await refresh(instance, "month")).response.status, 200);
    const baseWeekSnaps = await snapshots(instance, "week");
    const baseMonthSnaps = await snapshots(instance, "month");
    const baseWm = (await instance.db.query(
      "SELECT * FROM public.tokentracker_leaderboard_publish_watermarks WHERE period='week'",
    )).rows;
    assert.equal(baseWeekSnaps.length, 4); // 2 account + 2 device
    assert.equal(baseWm.length, 1);

    const fromDay = baseWeekSnaps[0].from_day;
    const toDay = baseWeekSnaps[0].to_day;

    const injectAndVerifyRollback = async (triggerSql, expectedMsg) => {
      const tok = (await instance.db.query("SELECT public.leaderboard_read_version_token(true) AS tok")).rows[0].tok;
      const genId = randomUUID();
      await instance.db.query(
        `INSERT INTO public.tokentracker_leaderboard_snapshot_staging
          (generation_id,is_device_row,period,from_day,to_day,user_id,device_id,device_label,rank,display_name,total_tokens,estimated_cost_usd,is_public)
         VALUES
          ($1,false,'week',$2::date,$3::date,$4,'','',1,'new-u1',9999999,99.99,true),
          ($1,true,'week',$2::date,$3::date,$4,$5,'dev-u1',1,'new-u1',9999999,99.99,true)`,
        [genId, fromDay, toDay, u1.owner, u1.device],
      );
      await instance.db.exec(`
        CREATE OR REPLACE FUNCTION public.t04_fail_fn() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          RAISE EXCEPTION '${expectedMsg}';
        END $$;
        ${triggerSql}
      `);
      try {
        await assert.rejects(
          instance.db.query(
            "SELECT public.leaderboard_publish_snapshot_generation($1,'week',$2::date,$3::date,clock_timestamp(),1,1,$4,$5)",
            [genId, fromDay, toDay, tok.epoch, Number(tok.read_seq)],
          ),
          new RegExp(expectedMsg),
        );
      } finally {
        await instance.db.exec("DROP TRIGGER IF EXISTS t04_fail_trig ON public.tokentracker_leaderboard_snapshots; DROP FUNCTION IF EXISTS public.t04_fail_fn();");
        await instance.db.query("SELECT public.leaderboard_discard_staged_generation($1)", [genId]);
      }
      assert.deepEqual(await snapshots(instance, "week"), baseWeekSnaps, `${expectedMsg}: week snapshots must rollback 100%`);
      assert.deepEqual(await snapshots(instance, "month"), baseMonthSnaps, `${expectedMsg}: month snapshots must remain untouched`);
      assert.deepEqual(
        (await instance.db.query("SELECT * FROM public.tokentracker_leaderboard_publish_watermarks WHERE period='week'")).rows,
        baseWm,
        `${expectedMsg}: watermark must rollback 100%`,
      );
    };

    // 1. Old snapshot cleanup failure inside transaction
    await injectAndVerifyRollback(
      "CREATE TRIGGER t04_fail_trig BEFORE DELETE ON public.tokentracker_leaderboard_snapshots FOR EACH STATEMENT EXECUTE FUNCTION public.t04_fail_fn();",
      "injected_cleanup_sql_failure",
    );
    // 2. Account row insert failure AFTER old snapshot DELETE succeeded in the same transaction
    await injectAndVerifyRollback(
      "CREATE TRIGGER t04_fail_trig BEFORE INSERT ON public.tokentracker_leaderboard_snapshots FOR EACH ROW WHEN (NEW.device_id = '') EXECUTE FUNCTION public.t04_fail_fn();",
      "injected_account_insert_sql_failure",
    );
    // 3. Device row insert failure AFTER DELETE + account INSERT succeeded in the same transaction
    await injectAndVerifyRollback(
      "CREATE TRIGGER t04_fail_trig BEFORE INSERT ON public.tokentracker_leaderboard_snapshots FOR EACH ROW WHEN (NEW.device_id <> '') EXECUTE FUNCTION public.t04_fail_fn();",
      "injected_device_insert_sql_failure",
    );

    // T05: Different periods & switched window maintain independent watermarks.
    // Pick an adjacent window 7 days earlier than the published week window. Fixed
    // -3/+3 offsets can collide with a Monday-Sunday window on Thursday/Friday.
    const tokAlt = (await instance.db.query("SELECT public.leaderboard_read_version_token(true) AS tok")).rows[0].tok;
    const altGen = randomUUID();
// Use a genuinely different week window (the previous 7-day window).
    // A fixed "today +/- 3 days" range equals the current week on Thursdays,
    // making this test replace the original window and fail by calendar date.
    const shiftUtcDay = (day, delta) => {
      const d = new Date(day);
      d.setUTCDate(d.getUTCDate() + delta);
      return d.toISOString().slice(0, 10);
    };
    const altFrom = shiftUtcDay(fromDay, -7);
    const altTo = shiftUtcDay(toDay, -7);
    const origWindow = (await instance.db.query(
      "SELECT $1::date::text AS from_day, $2::date::text AS to_day",
      [fromDay, toDay],
    )).rows[0];
    assert.notEqual(
      `${altFrom}..${altTo}`,
      `${origWindow.from_day}..${origWindow.to_day}`,
      "switched window fixture must differ from the published window",
    );
    await instance.db.query(
      `INSERT INTO public.tokentracker_leaderboard_snapshot_staging
        (generation_id,is_device_row,period,from_day,to_day,user_id,device_id,rank,display_name,total_tokens,estimated_cost_usd,is_public)
       VALUES ($1,false,'week',$2::date,$3::date,$4,'',1,'u1-alt',1000000,1.5,true)`,
      [altGen, altFrom, altTo, u1.owner],
    );
    const altPub = (await instance.db.query(
      "SELECT public.leaderboard_publish_snapshot_generation($1,'week',$2::date,$3::date,clock_timestamp(),1,0,$4,$5) AS res",
      [altGen, altFrom, altTo, tokAlt.epoch, Number(tokAlt.read_seq)],
    )).rows[0].res;
    assert.equal(altPub.published, true, "window switch must maintain separate window watermark");
    const origWindowAfter = (await instance.db.query(
      "SELECT * FROM public.tokentracker_leaderboard_snapshots WHERE period='week' AND from_day=$1::date AND to_day=$2::date ORDER BY user_id, device_id",
      [fromDay, toDay],
    )).rows;
    assert.deepEqual(origWindowAfter, baseWeekSnaps, "original window rows untouched");
    assert.deepEqual(
      (await instance.db.query(
        "SELECT * FROM public.tokentracker_leaderboard_publish_watermarks WHERE period='week' AND from_day=$1::date AND to_day=$2::date",
        [fromDay, toDay],
      )).rows,
      baseWm,
      "original window watermark untouched",
    );
    const altWm = (await instance.db.query(
      "SELECT * FROM public.tokentracker_leaderboard_publish_watermarks WHERE period='week' AND from_day=$1::date AND to_day=$2::date",
      [altFrom, altTo],
    )).rows;
    assert.equal(altWm.length, 1, "switched window has its own watermark");
  } finally {
    await instance.close();
  }
});

// ---------------------------------------------------------------------------
// C03: Real local-backend.cjs Mixed Active-Cluster + Unowned Revoked-Device History
// ---------------------------------------------------------------------------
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

async function waitHealth(port, child) {
  for (let i = 0; i < 120; i += 1) {
    if (child.exitCode !== null) throw new Error("backend exited early");
    try {
      const res = await fetch(`http://127.0.0.1:${port}/healthz`);
      if (res.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error("backend health timeout");
}

async function waitRefreshLog(getLog) {
  for (let i = 0; i < 100; i += 1) {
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

async function httpPost(port, route, body, token) {
  const res = await fetch(`http://127.0.0.1:${port}${route}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}

test("C03: real local-backend accounts mixed active-clusters + unowned revoked cursor/agent2api, shared-source dedup, owner transfer & all-fail protection", { timeout: 180000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-w7c-c03-"));
  const port = 19700 + Math.floor(Math.random() * 250);
  const email = `c03-${randomUUID()}@example.invalid`;
  const password = `Pass-${randomUUID()}aA1!`;
  let activeChild = null;
  let db = null;
  try {
    const created = spawnSync(process.execPath, [BACKEND, "--create-user", email, "--port", String(port)], {
      cwd: ROOT, env: { ...process.env, TOKENTRACKER_LOCAL_BACKEND_DIR: dir, TOKENTRACKER_LOCAL_BACKEND_PASSWORD: password },
      encoding: "utf8", timeout: 120000,
    });
    assert.equal(created.status, 0, created.stderr || created.stdout);

    let running = startBackend(dir, port);
    activeChild = running.child;
    await waitHealth(port, running.child);
    await waitRefreshLog(running.log);

    const login = await httpPost(port, "/api/auth/sessions", { email, password });
    assert.equal(login.status, 200);
    const access = login.data.accessToken;

    const c1 = await httpPost(port, "/functions/tokentracker-device-token-issue",
      { device_name: "c03-cluster1", platform: "test", machine_id: randomUUID() }, access);
    const c2 = await httpPost(port, "/functions/tokentracker-device-token-issue",
      { device_name: "c03-cluster2", platform: "test", machine_id: randomUUID() }, access);
    const revDev = await httpPost(port, "/functions/tokentracker-device-token-issue",
      { device_name: "c03-revoked", platform: "test", machine_id: randomUUID() }, access);
    assert.equal(c1.status, 200, JSON.stringify(c1.data));
    assert.equal(c2.status, 200, JSON.stringify(c2.data));
    assert.equal(revDev.status, 200, JSON.stringify(revDev.data));

    const today = utcDayOffset(0);
    const mk = (hour, source, model, input) => ({
      hour_start: `${today}T${hour}:00Z`, source, model,
      input_tokens: input, cached_input_tokens: 0, cache_creation_input_tokens: 0,
      output_tokens: 0, reasoning_output_tokens: 0, total_tokens: input,
      billable_total_tokens: input, total_cost_usd: 0, conversation_count: 1, cache_observed_input_tokens: 0,
    });

    // Cluster 1: codex 500k; Cluster 2: claude 400k; Revoked device: cursor 300k + agent2api 200k
    assert.equal((await httpPost(port, "/functions/tokentracker-ingest", { buckets: [mk("10:00", "codex", "gpt-5", 500000)] }, c1.data.token)).status, 200);
    assert.equal((await httpPost(port, "/functions/tokentracker-ingest", { buckets: [mk("11:00", "claude", "claude-sonnet-4-6", 400000)] }, c2.data.token)).status, 200);
    assert.equal((await httpPost(port, "/functions/tokentracker-ingest", {
      buckets: [mk("12:00", "cursor", "gpt-5", 300000), mk("13:00", "agent2api", "gpt-5", 200000)],
    }, revDev.data.token)).status, 200);
    await stopBackend(running.child);

    db = new PGlite(dir); await db.waitReady;
    await db.query("UPDATE public.tokentracker_devices SET revoked_at=now() WHERE id=$1", [revDev.data.device_id]);
    await db.close(); db = null;

    // 1) Mixed ownership: 2 active clusters + unowned revoked cursor & agent2api
    running = startBackend(dir, port);
    activeChild = running.child;
    await waitHealth(port, running.child);
    await waitRefreshLog(running.log);

    const acctSummary = await fetch(
      `http://127.0.0.1:${port}/functions/tokentracker-account-summary?from=${today}&to=${today}&tz=UTC`,
      { headers: { Authorization: `Bearer ${access}` } },
    );
    assert.equal(acctSummary.status, 200);
    const summaryJson = await acctSummary.json();
    await stopBackend(running.child);

    const expC1Cost = computeRowCost({ model: "gpt-5", source: "codex", hour_start: `${today}T10:00:00Z`, input_tokens: 500000, cached_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0 });
    const expC2Cost = computeRowCost({ model: "claude-sonnet-4-6", source: "claude", hour_start: `${today}T11:00:00Z`, input_tokens: 400000, cached_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0 });
    const expUnownedCost =
      computeRowCost({ model: "gpt-5", source: "cursor", hour_start: `${today}T12:00:00Z`, input_tokens: 300000, cached_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0 })
      + computeRowCost({ model: "gpt-5", source: "agent2api", hour_start: `${today}T13:00:00Z`, input_tokens: 200000, cached_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0 });

    assert.equal(Number(summaryJson.totals.total_tokens), 1400000, "account-summary must include owned + unowned cursor/agent2api");
    assert.ok(Math.abs(Number(summaryJson.totals.total_cost_usd) - (expC1Cost + expC2Cost + expUnownedCost)) < 0.005);

    db = new PGlite(dir); await db.waitReady;
    const mixedWeek = (await db.query(
      "SELECT device_id, total_tokens, cursor_tokens, agent2api_tokens, estimated_cost_usd FROM public.tokentracker_leaderboard_snapshots WHERE period='week' ORDER BY device_id",
    )).rows;
    assert.equal(mixedWeek.length, 3, "must store canonical account row('') + c1 + c2 without dropping deviceless history or faking owner");
    const acctMixedRow = mixedWeek.find((r) => r.device_id === "");
    const c1Row = mixedWeek.find((r) => r.device_id === c1.data.device_id);
    const c2Row = mixedWeek.find((r) => r.device_id === c2.data.device_id);
    assert.ok(acctMixedRow && c1Row && c2Row);
    assert.equal(Number(acctMixedRow.total_tokens), 1400000, "canonical account row must hold c1 + c2 + unowned(500k) = 1.4M");
    assert.equal(Number(acctMixedRow.cursor_tokens), 300000);
    assert.equal(Number(acctMixedRow.agent2api_tokens), 200000);
    assert.ok(Math.abs(Number(acctMixedRow.estimated_cost_usd) - Number(summaryJson.totals.total_cost_usd)) < 0.005,
      `account row cost ${acctMixedRow.estimated_cost_usd} must equal full account cost ${summaryJson.totals.total_cost_usd}`);
    assert.equal(Number(c1Row.total_tokens), 500000);
    assert.equal(Number(c2Row.total_tokens), 400000);
    const snapClusterSum = Number(c1Row.estimated_cost_usd) + Number(c2Row.estimated_cost_usd);
    assert.ok(Math.abs((snapClusterSum + expUnownedCost) - Number(acctMixedRow.estimated_cost_usd)) < 0.005,
      `clusters(${snapClusterSum}) + unowned(${expUnownedCost}) must equal canonical account(${acctMixedRow.estimated_cost_usd})`);

    // 2) Inject ALL cluster/unowned pricing RPC failures -> must abort & preserve complete mixed snapshots
    await db.exec(`
      ALTER FUNCTION public.account_cluster_pricing_payload(uuid,text,timestamptz,timestamptz,text,integer) RENAME TO account_cluster_pricing_payload_orig;
      CREATE FUNCTION public.account_cluster_pricing_payload(uuid,text,timestamptz,timestamptz,text,integer) RETURNS jsonb LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'all cluster pricing failed'; END $$;
      ALTER FUNCTION public.account_unowned_pricing_payload(uuid,timestamptz,timestamptz,text,integer) RENAME TO account_unowned_pricing_payload_orig;
      CREATE FUNCTION public.account_unowned_pricing_payload(uuid,timestamptz,timestamptz,text,integer) RETURNS jsonb LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'all unowned pricing failed'; END $$;
    `);
    await db.close(); db = null;

    running = startBackend(dir, port);
    activeChild = running.child;
    await waitHealth(port, running.child);
    const allFailLog = await waitRefreshLog(running.log);
    assert.match(allFailLog, /leaderboard snapshot refresh failed/);
    await stopBackend(running.child);

    db = new PGlite(dir); await db.waitReady;
    const afterAllFail = (await db.query(
      "SELECT device_id, total_tokens, cursor_tokens, agent2api_tokens, estimated_cost_usd FROM public.tokentracker_leaderboard_snapshots WHERE period='week' ORDER BY device_id",
    )).rows;
    assert.deepEqual(afterAllFail, mixedWeek, "all-pricing-fail must preserve previous snapshots with zero fallback");

    // Restore pricing functions, add shared-source cursor/agent2api across BOTH c1 & c2 + revoke c1 later -> verify owner transfer & zero dup
    await db.exec(`
      DROP FUNCTION public.account_cluster_pricing_payload(uuid,text,timestamptz,timestamptz,text,integer);
      ALTER FUNCTION public.account_cluster_pricing_payload_orig(uuid,text,timestamptz,timestamptz,text,integer) RENAME TO account_cluster_pricing_payload;
      DROP FUNCTION public.account_unowned_pricing_payload(uuid,timestamptz,timestamptz,text,integer);
      ALTER FUNCTION public.account_unowned_pricing_payload_orig(uuid,timestamptz,timestamptz,text,integer) RENAME TO account_unowned_pricing_payload;
    `);
    await db.close(); db = null;

    running = startBackend(dir, port);
    activeChild = running.child;
    await waitHealth(port, running.child);
    await waitRefreshLog(running.log);
    // Both c1 & c2 upload identical cursor/agent2api hours -> deduped onto earliest active owner c1!
    assert.equal((await httpPost(port, "/functions/tokentracker-ingest", {
      buckets: [mk("12:00", "cursor", "gpt-5", 300000), mk("13:00", "agent2api", "gpt-5", 200000)],
    }, c1.data.token)).status, 200);
    assert.equal((await httpPost(port, "/functions/tokentracker-ingest", {
      buckets: [mk("12:00", "cursor", "gpt-5", 300000), mk("13:00", "agent2api", "gpt-5", 200000)],
    }, c2.data.token)).status, 200);
    await stopBackend(running.child);

    running = startBackend(dir, port);
    activeChild = running.child;
    await waitHealth(port, running.child);
    await waitRefreshLog(running.log);
    await stopBackend(running.child);

    db = new PGlite(dir); await db.waitReady;
    const sharedRows = (await db.query(
      "SELECT device_id, total_tokens, cursor_tokens, agent2api_tokens FROM public.tokentracker_leaderboard_snapshots WHERE period='week' ORDER BY device_id",
    )).rows;
    assert.equal(sharedRows.length, 3, "canonical account row('') + 2 active cluster sub-rows");
    const sharedAcct = sharedRows.find((r) => r.device_id === "");
    const sharedDevices = sharedRows.filter((r) => r.device_id !== "");
    assert.ok(sharedAcct);
    assert.equal(Number(sharedAcct.total_tokens), 1400000);
    assert.equal(sharedDevices.reduce((s, r) => s + Number(r.total_tokens), 0), 1400000, "shared source across two clusters must dedupe to 1x");
    const c1Shared = sharedDevices.find((r) => r.device_id === c1.data.device_id);
    const c2Shared = sharedDevices.find((r) => r.device_id === c2.data.device_id);
    assert.equal(Number(c1Shared.cursor_tokens) + Number(c2Shared.cursor_tokens), 300000);

    // Revoke c1 -> cursor & agent2api ownership transfers cleanly to active c2!
    await db.query("UPDATE public.tokentracker_devices SET revoked_at=now() WHERE id=$1", [c1.data.device_id]);
    await db.close(); db = null;

    running = startBackend(dir, port);
    activeChild = running.child;
    await waitHealth(port, running.child);
    await waitRefreshLog(running.log);
    await stopBackend(running.child);

    db = new PGlite(dir); await db.waitReady;
    const afterTransfer = (await db.query(
      "SELECT device_id, total_tokens, cursor_tokens, agent2api_tokens FROM public.tokentracker_leaderboard_snapshots WHERE period='week'",
    )).rows;
    assert.equal(afterTransfer.length, 1);
    assert.equal(Number(afterTransfer[0].total_tokens), 900000, "c2 claude 400k + transferred cursor 300k + agent2api 200k");
    assert.equal(Number(afterTransfer[0].cursor_tokens), 300000);
    assert.equal(Number(afterTransfer[0].agent2api_tokens), 200000);
    await db.close(); db = null;
  } finally {
    if (db) await db.close().catch(() => {});
    if (activeChild) await stopBackend(activeChild);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// C04: No-op / Zero-Row / Telemetry Suppression & Isolated Multi-User Load Metrics
// ---------------------------------------------------------------------------
test("C04: no-op/zero-row/session telemetry updates do not bump epoch & multi-user upload/query/refresh/rebuild workload succeeds cleanly", async () => {
  const instance = await fixture({ withArchive: false });
  try {
    await instance.installRefreshSchema();
    const users = [];
    for (let i = 0; i < 6; i += 1) {
      const u = await issueUser(instance, `c04-u${i}`);
      await instance.db.query(
        "INSERT INTO public.tokentracker_user_settings (user_id, leaderboard_public) VALUES ($1, true)",
        [u.owner],
      );
      users.push(u);
    }

    const today = utcDayOffset(0);
    const oldDay = utcDayOffset(-10);
    await insertHourly(instance, users[0].owner, users[0].device, { day: today, hour: "08:00", source: "codex", model: "gpt-5", input: 100000 });
    await instance.db.query(
      "INSERT INTO public.tokentracker_leaderboard_rollup_meta_v2(id,through,repair_from,rebuilt_at) VALUES (1,$1::timestamptz,$2::date,clock_timestamp()) ON CONFLICT (id) DO UPDATE SET through=EXCLUDED.through, repair_from=EXCLUDED.repair_from",
      [`${utcDayOffset(-3)}T00:00:00Z`, oldDay],
    );

    // 1. Verify no-op, zero-row, metadata-only, and session telemetry updates cause ZERO epoch bumps
    // (W8-B tracks tokentracker_hourly.updated_at & archive_revision as winner tie-breakers, so created_at is the non-tie-break metadata column)
    const epBaseline = await readEpoch(instance.db);
    await instance.db.query("DELETE FROM public.tokentracker_hourly WHERE user_id=$1", [randomUUID()]); // 0-row delete
    await instance.db.query("UPDATE public.tokentracker_hourly SET created_at=clock_timestamp() WHERE user_id=$1", [users[0].owner]); // non-tiebreak timestamp-only
    await insertHourly(instance, users[0].owner, users[0].device, { day: today, hour: "08:00", source: "codex", model: "gpt-5", input: 100000 }); // identical upsert
    await instance.db.query("UPDATE public.tokentracker_devices SET platform='win32', machine_id=$1 WHERE id=$2", [randomUUID(), users[0].device]); // device metadata
    await instance.db.query("UPDATE public.tokentracker_leaderboard_rollup_meta_v2 SET rebuilt_at=clock_timestamp() WHERE id=1"); // rebuilt_at-only
    await instance.db.query(
      `INSERT INTO public.tokentracker_account_session_states
        (user_id,source,session_id,bucket_start,model,total_tokens,input_tokens,output_tokens,cached_input_tokens,cache_creation_input_tokens,reasoning_output_tokens,snapshot_verified_at)
       VALUES ($1,'codex','sess-1',$2::timestamptz,'gpt-5',1000,1000,0,0,0,0,clock_timestamp())`,
      [users[0].owner, `${today}T08:00:00Z`],
    );
    assert.equal(await readEpoch(instance.db), epBaseline, "zero-row, no-op, metadata, and session telemetry writes must NOT bump epoch");

    // 2. Mixed multi-user workload: uploads + repeated identical uploads + account reads + rebuild + week/month/total refreshes
    const startedAt = Date.now();
    await Promise.all(
      users.map((u, idx) =>
        Promise.all([
          insertHourly(instance, u.owner, u.device, { day: today, hour: "09:00", source: "codex", model: "gpt-5", input: 100000 * (idx + 1) }),
          insertHourly(instance, u.owner, u.device, { day: oldDay, hour: "09:00", source: "claude", model: "claude-sonnet-4-6", input: 50000 * (idx + 1) }),
        ]),
      ),
    );
    const epAfterUploads = await readEpoch(instance.db);
    // Repeated identical uploads across all 6 users must NOT churn epoch!
    await Promise.all(
      users.map((u, idx) =>
        insertHourly(instance, u.owner, u.device, { day: today, hour: "09:00", source: "codex", model: "gpt-5", input: 100000 * (idx + 1) }),
      ),
    );
    assert.equal(await readEpoch(instance.db), epAfterUploads, "idempotent repeat uploads must keep epoch stable");

    const accountReads = await Promise.all([
      ...users.map((u) => instance.request("tokentracker-account-summary", undefined, u.owner, { from: oldDay, to: today, tz: "UTC" })),
      ...users.map((u) => instance.request("tokentracker-account-daily", undefined, u.owner, { from: oldDay, to: today, tz: "UTC" })),
    ]);
    for (const res of accountReads) {
      assert.equal(res.response.status, 200);
    }

    const rebuildRes = await instance.db.query("SELECT public.leaderboard_pricing_daily_rebuild_v1($1::date,$2::date) AS r", [oldDay, utcDayOffset(-9)]);
    assert.ok(rebuildRes.rows[0].r);

    const tRef = Date.now();
    const weekRes = await refresh(instance, "week");
    const monthRes = await refresh(instance, "month");
    const totalRes = await refresh(instance, "total");
    const refreshMs = Date.now() - tRef;
    const elapsedMs = Date.now() - startedAt;

    assert.equal(weekRes.response.status, 200);
    assert.equal(monthRes.response.status, 200);
    assert.equal(totalRes.response.status, 200);
    assert.equal((await snapshots(instance, "total")).filter((r) => r.device_id === "").length, 6);
    assert.ok(elapsedMs < 30000, `isolated multi-user workload took ${elapsedMs}ms`);
    console.log(JSON.stringify({
      scope: "w7-close-c04-load",
      users: users.length,
      account_queries_ok: accountReads.length,
      refresh_periods_ok: 3,
      refresh_ms: refreshMs,
      total_workload_ms: elapsedMs,
    }));
  } finally {
    await instance.close();
  }
});
