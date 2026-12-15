#!/usr/bin/env node
/**
 * W8-A: Real Multi-Connection PostgreSQL 17 Concurrency & Reliability Verification.
 *
 * STRICTLY targets an EMPTY, ephemeral, non-production test database. Refuses
 * any database with existing tables, existing auth.users rows, or managed
 * production hostnames BEFORE creating any schema or writing any data.
 *
 * Usage:
 *   TT_TEST_PG_URL="postgres://postgres:postgres@127.0.0.1:5432/tt_w8_pg_test" \
 *     node scripts/leaderboard/verify-pg-concurrency.cjs --isolated-ok [--track self-host|hosted]
 */
"use strict";

const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");

function loadPgClient(requireFn = require) {
  try {
    const mod = requireFn("pg");
    if (!mod || typeof mod.Client !== "function") {
      throw new Error("missing Client export");
    }
    return mod.Client;
  } catch {
    const err = new Error("REAL-PG-CONCURRENCY BLOCKED: 'pg' package unavailable in node_modules");
    err.exitCode = 2;
    throw err;
  }
}

const manifest = require("../self-host/manifest.cjs");
const { adaptSqlForSupabase } = require("../supabase/build-migrations.cjs");

function parseArgs(argv) {
  let url = process.env.TT_TEST_PG_URL || "";
  let isolatedOk = process.env.TT_TEST_ISOLATED_OK === "1";
  let track = "self-host";
  let withArchive = true;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--url" && argv[i + 1]) {
      url = argv[++i];
    } else if (argv[i] === "--isolated-ok") {
      isolatedOk = true;
    } else if (argv[i] === "--track" && argv[i + 1]) {
      track = argv[++i];
    } else if (argv[i] === "--no-archive") {
      withArchive = false;
    }
  }
  return { url: url.trim(), isolatedOk, track, withArchive };
}

function assertSafeTargetUrl(url, isolatedOk) {
  if (!url) {
    console.error(
      "REAL-PG-CONCURRENCY BLOCKED: set TT_TEST_PG_URL (empty ephemeral PostgreSQL) + --isolated-ok",
    );
    process.exit(2);
  }
  if (!isolatedOk) {
    console.error("REFUSED: pass --isolated-ok after confirming target is an empty scratch DB.");
    process.exit(2);
  }
  const parsed = new URL(url);
  if (/supabase\.(co|in)|rds\.amazonaws\.com|neon\.tech|pooler\.supabase/i.test(parsed.hostname)) {
    throw new Error(`Safety guard refused managed/prod hostname: ${parsed.hostname}`);
  }
  if (!/^(localhost|127\.0\.0\.1|postgres|pg|db)$/i.test(parsed.hostname) && !/test/i.test(parsed.pathname)) {
    throw new Error(`Safety guard requires local/CI host or *test* database name (got ${parsed.hostname}${parsed.pathname})`);
  }
}

async function assertEmptyScratchDatabase(monitor) {
  const info = (await monitor.query(`
    SELECT version() AS pg_version,
           current_database() AS db,
           current_user AS usr,
           (SELECT count(*)::int FROM information_schema.tables WHERE table_schema = 'public') AS pub_tables,
           to_regclass('public.tokentracker_hourly') IS NOT NULL AS has_tt_hourly,
           to_regclass('auth.users') IS NOT NULL AS has_auth_users
  `)).rows[0];

  let authUserCount = 0;
  if (info.has_auth_users) {
    authUserCount = (await monitor.query("SELECT count(*)::int AS c FROM auth.users")).rows[0].c;
  }
  if (info.pub_tables > 0 || info.has_tt_hourly || authUserCount > 0) {
    throw new Error(
      `REFUSED non-empty database (${info.db}): pub_tables=${info.pub_tables}, has_tt_hourly=${info.has_tt_hourly}, auth_users=${authUserCount}`,
    );
  }
  return info;
}

async function installStack(adminClient, track, withArchive) {
  await adminClient.query(`
    CREATE SCHEMA IF NOT EXISTS auth;
    DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'supabase_auth_admin') THEN
        CREATE ROLE supabase_auth_admin NOLOGIN;
      END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN BYPASSRLS; END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'project_admin') THEN CREATE ROLE project_admin NOLOGIN BYPASSRLS; END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_migrator') THEN
        CREATE ROLE app_migrator LOGIN PASSWORD 'migrator_test_pw' NOSUPERUSER NOCREATEDB NOCREATEROLE;
      END IF;
    END $$;
    CREATE TABLE IF NOT EXISTS auth.users (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      email text,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT NULL::uuid $$;
    GRANT USAGE ON SCHEMA auth TO public, anon, authenticated, service_role, project_admin;
    GRANT SELECT, INSERT, UPDATE, DELETE ON auth.users TO service_role, project_admin;
    GRANT USAGE ON SCHEMA public TO project_admin, service_role;
    CREATE TABLE IF NOT EXISTS public.tokentracker_self_host_installations (
      step text PRIMARY KEY, checksum text NOT NULL, installed_at timestamptz NOT NULL DEFAULT clock_timestamp()
    );
  `);

  if (track === "hosted") {
    await adminClient.query("ALTER TABLE auth.users OWNER TO supabase_auth_admin");
    await adminClient.query("CREATE EXTENSION IF NOT EXISTS pgcrypto;");
  }

  const allSteps = manifest.steps();
  const preIds = [
    "01-private-baseline",
    "02-account-sessions",
    "03-device-identity",
    "04-private-aggregation",
    "04b-deepseek-time-priced-patterns",
    "04c-self-host-public-face",
    "04d-public-views-revoke",
    "04e-achievement-badges",
    "04f-user-settings-name",
    "20261003120000_cloud-subscriptions",
    "20261004120000_cloud-machine-access",
    "10-self-hosted-policy",
    "11-token-environment-validation",
    "19-account-badges",
  ];
  const adapt = (s) => (track === "hosted" ? adaptSqlForSupabase(s) : s);

  const preSteps = allSteps.filter((x) => preIds.includes(x.id));
  const postSteps = allSteps.filter((x) => !preIds.includes(x.id));
  const runStep = async (sql) => {
    const stmt = adapt(sql);
    if (track === "hosted" && /tokentracker_auth_users_w7c_epoch_bef_del/.test(stmt)) {
      await adminClient.query(stmt);
      let nonOwnerFailed = false;
      await adminClient.query("BEGIN; SET LOCAL ROLE app_migrator;");
      try {
        await adminClient.query("CREATE TRIGGER test_auth_priv BEFORE DELETE ON auth.users FOR EACH STATEMENT EXECUTE FUNCTION public.leaderboard_bump_accounting_epoch()");
      } catch (err) {
        nonOwnerFailed = err.code === "42501";
      }
      await adminClient.query("ROLLBACK;");
      assert.equal(nonOwnerFailed, true, "hosted non-owner must hit 42501 on auth.users trigger creation");
      await adminClient.query("DROP TRIGGER IF EXISTS tokentracker_auth_users_w7c_epoch_bef_del ON auth.users");
    } else {
      await adminClient.query(stmt);
    }
  };

  for (const s of preSteps) await runStep(s.sql);
  await runStep(
    manifest.read("supabase/migrations/20261209000700_tokentracker_leaderboard_refresh_rpcs.sql").replace(/\bservice_role\b/g, "project_admin"),
  );
  await runStep(
    manifest.read("migrations/20260904083630_add-single-scan-account-usage-candidate.sql").replaceAll("account_usage_grouped_single_scan_candidate", "account_usage_grouped"),
  );
  if (withArchive) {
    await runStep(manifest.read("migrations/20261005120000_cloud-usage-archive.sql"));
  } else {
    await adminClient.query("CREATE TABLE IF NOT EXISTS public.agentmeter_leaderboard_snapshots (user_id uuid, generated_at timestamptz NOT NULL DEFAULT clock_timestamp());");
    await runStep(manifest.read("migrations/20261015120000_cloud-device-usage-reset.sql"));
  }
  for (const s of postSteps) await runStep(s.sql);
  await adminClient.query("GRANT USAGE ON SCHEMA public TO project_admin, service_role; GRANT ALL ON ALL TABLES IN SCHEMA public TO project_admin, service_role; GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO project_admin, service_role;");
}

async function seedUser(client, tag, { dayOffset = 0 } = {}) {
  const userId = randomUUID();
  const deviceId = randomUUID();
  const d = new Date();
  d.setUTCHours(0, 0, 0, 0);
  d.setUTCDate(d.getUTCDate() + dayOffset);
  const day = d.toISOString().slice(0, 10);

  await client.query("INSERT INTO auth.users(id, email) VALUES($1, $2)", [userId, `${tag}@example.invalid`]);
  await client.query(
    "INSERT INTO public.tokentracker_user_settings(user_id, leaderboard_public, leaderboard_anonymous) VALUES($1, true, false)",
    [userId],
  );
  await client.query(
    "INSERT INTO public.tokentracker_devices(id, user_id, device_name, platform, machine_id) VALUES($1, $2, $3, 'test', $4)",
    [deviceId, userId, `${tag}-dev`, randomUUID()],
  );
  await client.query(
    `INSERT INTO public.tokentracker_hourly
      (user_id, device_id, hour_start, source, model, input_tokens, cached_input_tokens,
       cache_creation_input_tokens, output_tokens, reasoning_output_tokens, total_tokens,
       billable_total_tokens, conversations, total_cost_usd, cache_observed_input_tokens, credits, cost_cny)
     VALUES ($1, $2, $3::timestamptz, 'trae-cn', 'deepseek-v4.1-flash',
       1000000, 0, 0, 0, 0, 1000000, 1000000, 1, 0, 0, 0, 0)`,
    [userId, deviceId, `${day}T10:00:00Z`],
  );
  await client.query(
    `INSERT INTO public.tokentracker_account_trae_evidence(user_id, edition, model, hits, volume)
     VALUES ($1, 'trae-cn', 'deepseek-v4.1-flash', 900, 1000)
     ON CONFLICT (user_id, edition, model) DO UPDATE SET hits = EXCLUDED.hits, volume = EXCLUDED.volume`,
    [userId],
  );
  return { userId, deviceId, day };
}

async function stageGen(client, userId, deviceId, period, fromDay, toDay, tokens = 1000000, cost = 0.27) {
  const genId = randomUUID();
  await client.query(
    `INSERT INTO public.tokentracker_leaderboard_snapshot_staging
      (generation_id, is_device_row, period, from_day, to_day, user_id, device_id,
       rank, display_name, total_tokens, estimated_cost_usd, input_tokens, output_tokens,
       cached_input_tokens, conversation_count, models, is_public)
     VALUES
      ($1, false, $2, $3::date, $4::date, $5, '', 1, 'pg-user', $6, $7, $6, 0, 0, 1, '{}'::jsonb, true),
      ($1, true, $2, $3::date, $4::date, $5, $8, 1, 'pg-user · dev', $6, $7, $6, 0, 0, 1, '{}'::jsonb, true)`,
    [genId, period, fromDay, toDay, userId, tokens, cost, deviceId],
  );
  return genId;
}

async function waitForLockWait(monitorClient, pid, timeoutMs = 4000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const res = await monitorClient.query(
      "SELECT wait_event_type, wait_event, state FROM pg_stat_activity WHERE pid = $1",
      [pid],
    );
    if (res.rows[0]?.wait_event_type === "Lock") {
      return Date.now() - t0;
    }
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Expected backend pid ${pid} to block on Lock within ${timeoutMs}ms`);
}

async function main() {
  const Client = loadPgClient();
  const { url, isolatedOk, track, withArchive } = parseArgs(process.argv.slice(2));
  assertSafeTargetUrl(url, isolatedOk);

  const connA = new Client({ connectionString: url, statement_timeout: 15000 });
  const connB = new Client({ connectionString: url, statement_timeout: 15000 });
  const monitor = new Client({ connectionString: url, statement_timeout: 30000 });
  await Promise.all([connA.connect(), connB.connect(), monitor.connect()]);

  const metrics = {
    track,
    withArchive,
    pg_version: null,
    auth_trigger_installed: false,
    cases_passed: [],
    lock_waits_ms: [],
    deadlocks_detected: 0,
  };

  try {
    const dbInfo = await assertEmptyScratchDatabase(monitor);
    metrics.pg_version = dbInfo.pg_version;

    await installStack(monitor, track, withArchive);

    const authTrigCnt = (await monitor.query(`
      SELECT count(*)::int AS c
      FROM pg_trigger t
      JOIN pg_class c ON c.oid = t.tgrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'auth' AND c.relname = 'users' AND t.tgname = 'tokentracker_auth_users_w7c_epoch_bef_del'
    `)).rows[0].c;
    metrics.auth_trigger_installed = authTrigCnt === 1;
    if (track === "self-host") {
      assert.equal(authTrigCnt, 1, "self-host track MUST install auth.users BEFORE DELETE barrier trigger");
    }

    const { userId, deviceId, day } = await seedUser(monitor, "w8a-main", { dayOffset: 0 });
    const histDay = await seedUser(monitor, "w8a-hist", { dayOffset: -120 });

    const pidA = (await connA.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
    const pidB = (await connB.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;

    const assertBidirectional = async (name, mutateSql, mutateParams) => {
      // Direction 1: Writer starts & touches tracked table -> Publish enters & blocks -> Writer commits -> Publish returns version_mismatch
      const tok1 = (await connA.query("SELECT public.leaderboard_read_version_token(true) AS tok")).rows[0].tok;
      const gen1 = await stageGen(connA, userId, deviceId, "week", day, day, 1000000, 0.27);
      await connB.query("BEGIN");
      await connB.query(mutateSql, mutateParams);
      const pPub = connA.query(
        "SELECT public.leaderboard_publish_snapshot_generation($1,'week',$2::date,$2::date,clock_timestamp(),1,1,$3,$4) AS res",
        [gen1, day, tok1.epoch, Number(tok1.read_seq)],
      );
      metrics.lock_waits_ms.push({ case: `${name}-write-first`, wait_ms: await waitForLockWait(monitor, pidA) });
      await connB.query("COMMIT");
      const pubRes1 = (await pPub).rows[0].res;
      assert.equal(pubRes1.published, false, `${name} write-first must fail version check`);
      assert.equal(pubRes1.reason, "version_mismatch");

      // Direction 2: Publish acquires FOR SHARE epoch barrier first -> Writer executes & blocks -> Publish commits -> Writer commits cleanly
      const tok2 = (await connA.query("SELECT public.leaderboard_read_version_token(true) AS tok")).rows[0].tok;
      const gen2 = await stageGen(connA, userId, deviceId, "week", day, day, 1000000, 0.25);
      await connA.query("BEGIN");
      const pubRes2 = (await connA.query(
        "SELECT public.leaderboard_publish_snapshot_generation($1,'week',$2::date,$2::date,clock_timestamp(),1,1,$3,$4) AS res",
        [gen2, day, tok2.epoch, Number(tok2.read_seq)],
      )).rows[0].res;
      assert.equal(pubRes2.published, true, `${name} publish-first must publish cleanly`);
      const pWrite = connB.query(mutateSql, mutateParams);
      metrics.lock_waits_ms.push({ case: `${name}-publish-first`, wait_ms: await waitForLockWait(monitor, pidB) });
      await connA.query("COMMIT");
      await pWrite;
      metrics.cases_passed.push(name);
    };

    // 1. observed revision (bidirectional)
    await assertBidirectional(
      "01-observed",
      "UPDATE public.tokentracker_hourly SET cache_observed_input_tokens = cache_observed_input_tokens + 100 WHERE user_id = $1 AND source = 'trae-cn'",
      [userId],
    );

    // 2. TRAE evidence standalone update (bidirectional)
    await assertBidirectional(
      "02-trae-evidence",
      "UPDATE public.tokentracker_account_trae_evidence SET hits = hits + 1 WHERE user_id = $1",
      [userId],
    );

    // 3. Reported cost standalone update (bidirectional)
    await monitor.query(
      `INSERT INTO public.tokentracker_hourly
        (user_id, device_id, hour_start, source, model, input_tokens, cached_input_tokens,
         cache_creation_input_tokens, output_tokens, reasoning_output_tokens, total_tokens,
         billable_total_tokens, conversations, total_cost_usd, cache_observed_input_tokens, credits, cost_cny)
       VALUES ($1, $2, $3::timestamptz, 'grok', 'grok-4', 1000, 0, 0, 0, 0, 1000, 1000, 1, 1.00, 0, 0, 0)`,
      [userId, deviceId, `${day}T11:00:00Z`],
    );
    await assertBidirectional(
      "03-reported-cost",
      "UPDATE public.tokentracker_hourly SET total_cost_usd = total_cost_usd + 0.50 WHERE user_id = $1 AND source = 'grok'",
      [userId],
    );

    // 4. Device / cluster change (bidirectional)
    const clusterTag = `cl-${randomUUID().slice(0, 8)}`;
    await assertBidirectional(
      "04-device-cluster",
      "INSERT INTO public.tokentracker_device_machine(device_id, machine_cluster_id) VALUES ($1, $2) ON CONFLICT (device_id) DO UPDATE SET machine_cluster_id = EXCLUDED.machine_cluster_id || '-x'",
      [deviceId, clusterTag],
    );

    // 5. History rebuild & archive commit (when archive enabled) OR cloud_reset_device_usage (when online-only --no-archive)
    if (withArchive) {
      const tok5 = (await connA.query("SELECT public.leaderboard_read_version_token(true) AS tok")).rows[0].tok;
      const gen5 = await stageGen(connA, histDay.userId, histDay.deviceId, "total", histDay.day, day, 1000000, 0.27);
      const archGen = (await monitor.query("SELECT public.cloud_prepare_usage_archive($1, $2, $3::date) AS g", [histDay.userId, histDay.deviceId, histDay.day])).rows[0].g;
      await connB.query("BEGIN");
      await connB.query("SELECT public.cloud_commit_usage_archive($1)", [archGen]);
      const pPub5 = connA.query(
        "SELECT public.leaderboard_publish_snapshot_generation($1,'total',$2::date,$3::date,clock_timestamp(),1,1,$4,$5) AS res",
        [gen5, histDay.day, day, tok5.epoch, Number(tok5.read_seq)],
      );
      metrics.lock_waits_ms.push({ case: "05-archive-commit", wait_ms: await waitForLockWait(monitor, pidA) });
      await connB.query("COMMIT");
      assert.equal((await pPub5).rows[0].res.reason, "version_mismatch");
      metrics.cases_passed.push("05-archive-commit");
    } else {
      // Online-only DB: verify cloud_reset_device_usage serialization & lock barrier
      const rstUser = await seedUser(monitor, "w8a-reset", { dayOffset: 0 });
      await monitor.query("INSERT INTO public.tokentracker_leaderboard_rollup_meta_v2(id,through,repair_from,rebuilt_at) VALUES (1, $1::timestamptz, $2::date, now()) ON CONFLICT (id) DO NOTHING", [`${day}T00:00:00Z`, day]);
      await monitor.query("SELECT public.cloud_reconcile_machines($1, 'live')", [rstUser.userId]);
      const tokRst = (await connA.query("SELECT public.leaderboard_read_version_token(true) AS tok")).rows[0].tok;
      const genRst = await stageGen(connA, rstUser.userId, rstUser.deviceId, "week", day, day, 1000000, 0.27);
      await connB.query("BEGIN");
      const rstRes = (await connB.query("SELECT public.cloud_reset_device_usage($1,'live',$2,$3) AS res", [rstUser.userId, rstUser.deviceId, randomUUID()])).rows[0].res;
      assert.equal(rstRes.ok, true);
      const pPubRst = connA.query(
        "SELECT public.leaderboard_publish_snapshot_generation($1,'week',$2::date,$2::date,clock_timestamp(),1,1,$3,$4) AS res",
        [genRst, day, tokRst.epoch, Number(tokRst.read_seq)],
      );
      metrics.lock_waits_ms.push({ case: "05-device-reset", wait_ms: await waitForLockWait(monitor, pidA) });
      await connB.query("COMMIT");
      assert.equal((await pPubRst).rows[0].res.reason, "version_mismatch");
      metrics.cases_passed.push("05-online-device-reset");
    }

    const tok5r = (await connA.query("SELECT public.leaderboard_read_version_token(true) AS tok")).rows[0].tok;
    const gen5r = await stageGen(connA, histDay.userId, histDay.deviceId, "total", histDay.day, day, 1000000, 0.27);
    await connB.query("BEGIN");
    await connB.query("SELECT public.leaderboard_pricing_daily_rebuild_v1($1::date, $2::date)", [histDay.day, day]);
    const pPub5r = connA.query(
      "SELECT public.leaderboard_publish_snapshot_generation($1,'total',$2::date,$3::date,clock_timestamp(),1,1,$4,$5) AS res",
      [gen5r, histDay.day, day, tok5r.epoch, Number(tok5r.read_seq)],
    );
    metrics.lock_waits_ms.push({ case: "05-pricing-rebuild", wait_ms: await waitForLockWait(monitor, pidA) });
    await connB.query("COMMIT");
    assert.equal((await pPub5r).rows[0].res.reason, "version_mismatch");
    metrics.cases_passed.push("05-pricing-rebuild");

    // 6. Privacy withdrawal (leaderboard_public = false)
    const tok6 = (await connA.query("SELECT public.leaderboard_read_version_token(true) AS tok")).rows[0].tok;
    const gen6 = await stageGen(connA, userId, deviceId, "week", day, day, 1000000, 0.27);
    await connB.query("BEGIN");
    await connB.query("UPDATE public.tokentracker_user_settings SET leaderboard_public = false WHERE user_id = $1", [userId]);
    const pPub6 = connA.query(
      "SELECT public.leaderboard_publish_snapshot_generation($1,'week',$2::date,$2::date,clock_timestamp(),1,1,$3,$4) AS res",
      [gen6, day, tok6.epoch, Number(tok6.read_seq)],
    );
    await waitForLockWait(monitor, pidA);
    await connB.query("COMMIT");
    assert.equal((await pPub6).rows[0].res.reason, "version_mismatch");
    metrics.cases_passed.push("06-privacy-withdraw");

    // 7. cloud_erase_user_usage (auth_preserved=true) + direct auth.users delete (bidirectional check)
    // Add stub tokentracker_cloud_archive_tasks / erase_operations tables if only present when archive installed
    if ((await monitor.query("SELECT to_regprocedure('public.cloud_erase_user_usage(uuid,uuid,uuid)') IS NOT NULL AS ok")).rows[0].ok) {
      const eraseUser = await seedUser(monitor, "w8a-erase", { dayOffset: 0 });
      const tok7 = (await connA.query("SELECT public.leaderboard_read_version_token(true) AS tok")).rows[0].tok;
      const gen7 = await stageGen(connA, eraseUser.userId, eraseUser.deviceId, "week", day, day, 1000000, 0.27);
      await connB.query("BEGIN");
      await connB.query("SELECT public.cloud_erase_user_usage(gen_random_uuid(), $1, $1)", [eraseUser.userId]);
      const pPub7 = connA.query(
        "SELECT public.leaderboard_publish_snapshot_generation($1,'week',$2::date,$2::date,clock_timestamp(),1,1,$3,$4) AS res",
        [gen7, day, tok7.epoch, Number(tok7.read_seq)],
      );
      await waitForLockWait(monitor, pidA);
      await connB.query("COMMIT");
      assert.equal((await pPub7).rows[0].res.reason, "version_mismatch");
      assert.equal((await monitor.query("SELECT count(*)::int c FROM public.tokentracker_leaderboard_snapshots WHERE user_id=$1", [eraseUser.userId])).rows[0].c, 0);
      metrics.cases_passed.push("07-cloud-erase-auth-preserved");
    }

    const delUser = await seedUser(monitor, "w8a-authdel", { dayOffset: 0 });
    const tok8 = (await connA.query("SELECT public.leaderboard_read_version_token(true) AS tok")).rows[0].tok;
    const gen8 = await stageGen(connA, delUser.userId, delUser.deviceId, "week", day, day, 1000000, 0.27);
    await connB.query("BEGIN");
    await connB.query("DELETE FROM auth.users WHERE id = $1", [delUser.userId]);
    const pPub8 = connA.query(
      "SELECT public.leaderboard_publish_snapshot_generation($1,'week',$2::date,$2::date,clock_timestamp(),1,1,$3,$4) AS res",
      [gen8, day, tok8.epoch, Number(tok8.read_seq)],
    );
    await waitForLockWait(monitor, pidA);
    await connB.query("COMMIT");
    assert.equal((await pPub8).rows[0].res.reason, "version_mismatch");
    metrics.cases_passed.push("08-auth-users-delete");

    // 9. Two TRULY OVERLAPPING concurrent publish transactions (advisory lock contention on same period, independent on week vs month)
    const pubUser = await seedUser(monitor, "w8a-crosspub", { dayOffset: 0 });
    const tokLow = (await monitor.query("SELECT public.leaderboard_read_version_token(true) AS tok")).rows[0].tok;
    const tokHigh = (await monitor.query("SELECT public.leaderboard_read_version_token(true) AS tok")).rows[0].tok;
    const genHigh = await stageGen(connA, pubUser.userId, pubUser.deviceId, "week", day, day, 1000000, 0.27);
    const genLow = await stageGen(connB, pubUser.userId, pubUser.deviceId, "week", day, day, 1000000, 0.27);
    const tsHigh = new Date(Date.now() + 5000).toISOString();
    const tsLow = new Date(Date.now() - 5000).toISOString();

    await connA.query("BEGIN");
    const rHigh = (await connA.query(
      "SELECT public.leaderboard_publish_snapshot_generation($1,'week',$2::date,$2::date,$3::timestamptz,1,1,$4,$5) AS res",
      [genHigh, day, tsHigh, tokHigh.epoch, Number(tokHigh.read_seq)],
    )).rows[0].res;
    assert.equal(rHigh.published, true);

    // connB enters WHILE connA still holds advisory lock + uncommitted snapshot swap!
    const pLow = connB.query(
      "SELECT public.leaderboard_publish_snapshot_generation($1,'week',$2::date,$2::date,$3::timestamptz,1,1,$4,$5) AS res",
      [genLow, day, tsLow, tokLow.epoch, Number(tokLow.read_seq)],
    );
    metrics.lock_waits_ms.push({ case: "09-crossing-publish", wait_ms: await waitForLockWait(monitor, pidB) });
    await connA.query("COMMIT");
    const rLow = (await pLow).rows[0].res;
    assert.equal(rLow.published, false);
    assert.equal(rLow.reason, "stale_generation");

    // Different period (month) publishes concurrently while week holds lock
    const genWeekHold = await stageGen(connA, pubUser.userId, pubUser.deviceId, "week", day, day, 1000000, 0.27);
    const genMonth = await stageGen(connB, pubUser.userId, pubUser.deviceId, "month", day, day, 1000000, 0.27);
    const tokBoth = (await monitor.query("SELECT public.leaderboard_read_version_token(true) AS tok")).rows[0].tok;
    await connA.query("BEGIN");
    await connA.query(
      "SELECT public.leaderboard_publish_snapshot_generation($1,'week',$2::date,$2::date,clock_timestamp() + interval '10s',1,1,$3,$4)",
      [genWeekHold, day, tokBoth.epoch, Number(tokBoth.read_seq) + 1],
    );
    const rMonth = (await connB.query(
      "SELECT public.leaderboard_publish_snapshot_generation($1,'month',$2::date,$2::date,clock_timestamp() + interval '10s',1,1,$3,$4) AS res",
      [genMonth, day, tokBoth.epoch, Number(tokBoth.read_seq) + 1],
    )).rows[0].res;
    assert.equal(rMonth.published, true, "month publish must not block on week advisory lock");
    await connA.query("COMMIT");
    metrics.cases_passed.push("09-concurrent-publishes");

    // 10. Inside-tx SQL failure rollback under real PG
    const baseSnaps = (await monitor.query("SELECT period, from_day, to_day, user_id, device_id, total_tokens, estimated_cost_usd FROM public.tokentracker_leaderboard_snapshots WHERE period='week' ORDER BY user_id, device_id")).rows;
    const tok10 = (await monitor.query("SELECT public.leaderboard_read_version_token(true) AS tok")).rows[0].tok;
    const genFail = await stageGen(monitor, pubUser.userId, pubUser.deviceId, "week", day, day, 888888, 9.99);
    await monitor.query(`
      CREATE OR REPLACE FUNCTION public.w8a_fail_trig_fn() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'w8a_injected_fail'; END $$;
      CREATE TRIGGER w8a_fail_trig BEFORE INSERT ON public.tokentracker_leaderboard_snapshots FOR EACH ROW WHEN (NEW.device_id <> '') EXECUTE FUNCTION public.w8a_fail_trig_fn();
    `);
    try {
      await assert.rejects(
        connA.query(
          "SELECT public.leaderboard_publish_snapshot_generation($1,'week',$2::date,$2::date,clock_timestamp() + interval '20s',1,1,$3,$4)",
          [genFail, day, tok10.epoch, Number(tok10.read_seq) + 2],
        ),
        /w8a_injected_fail/,
      );
    } finally {
      await monitor.query("DROP TRIGGER IF EXISTS w8a_fail_trig ON public.tokentracker_leaderboard_snapshots; DROP FUNCTION IF EXISTS public.w8a_fail_trig_fn();");
      await monitor.query("SELECT public.leaderboard_discard_staged_generation($1)", [genFail]);
    }
    const afterFailSnaps = (await monitor.query("SELECT period, from_day, to_day, user_id, device_id, total_tokens, estimated_cost_usd FROM public.tokentracker_leaderboard_snapshots WHERE period='week' ORDER BY user_id, device_id")).rows;
    assert.deepEqual(afterFailSnaps, baseSnaps);
    metrics.cases_passed.push("10-inside-tx-sql-rollback");

    // 11. Self-host commit barrier contract (two-connection lock + commit)
    const tok11 = (await connA.query("SELECT public.leaderboard_read_version_token(true) AS tok")).rows[0].tok;
    await connA.query("BEGIN");
    await connA.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`leaderboard-publish:week:${day}:${day}`]);
    const lockedEp = (await connA.query("SELECT public.leaderboard_lock_and_read_epoch() AS e")).rows[0].e;
    assert.equal(lockedEp, tok11.epoch);
    const pUpd11 = connB.query("UPDATE public.tokentracker_hourly SET cache_observed_input_tokens = 321 WHERE user_id = $1 AND source = 'trae-cn'", [pubUser.userId]);
    metrics.lock_waits_ms.push({ case: "11-self-host-barrier", wait_ms: await waitForLockWait(monitor, pidB) });
    await connA.query("COMMIT");
    await pUpd11;
    metrics.cases_passed.push("11-self-host-commit-barrier");

    // Verify pg_stat_database deadlocks = 0 for our test database!
    const dl = (await monitor.query("SELECT deadlocks::int AS d FROM pg_stat_database WHERE datname = current_database()")).rows[0].d;
    metrics.deadlocks_detected = dl;
    assert.equal(dl, 0, `expected 0 deadlocks in test DB, observed ${dl}`);

    console.log("REAL-PG-CONCURRENCY PASS");
    console.log(JSON.stringify(metrics, null, 2));
  } finally {
    await Promise.allSettled([connA.end(), connB.end(), monitor.end()]);
  }
}

if (require.main === module) {
  main().catch((err) => {
    if (err && err.exitCode === 2) {
      console.error(err.message);
      process.exit(2);
    }
    console.error("REAL-PG-CONCURRENCY FAILED:", err);
    process.exit(1);
  });
}

module.exports = { parseArgs, assertSafeTargetUrl, assertEmptyScratchDatabase, loadPgClient };
