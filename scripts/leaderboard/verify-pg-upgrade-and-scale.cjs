#!/usr/bin/env node
/**
 * W9-PRE (P02 / P04): Real PostgreSQL 17 Legacy-State Upgrade,
 * Checkpointed Rebuild, and Synthetic Prod-Scale Benchmark Drill.
 *
 * Reproduces the exact pre-upgrade production database layout (ledger at
 * step 35 + 34b + Dec-9 hashes on 31/33, out-of-band steps 36-38, active M02
 * jobid=3 cron, ~13,000 synthetic hourly rows across 150 days), then executes:
 *   1. M02 cron check -> M01 reconcile-ledger.cjs CLI (fail-closed while cron active, then dry-run+apply)
 *   2. Hosted step 39..51 schema upgrade (verifying existing snapshots + hourly preserved)
 *   3. rebuild-pricing-history.cjs --pg-url CLI (pause/resume checkpoint + per-batch verification + incomplete refusal + rollback/re-rebuild)
 *   4. P04 real PG 17 timing & EXPLAIN (ANALYZE, BUFFERS) strictly on STABLE read functions + 8 UUID shards
 */
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createHash, randomUUID } = require("node:crypto");
const { spawnSync } = require("node:child_process");

let Client;
try {
  ({ Client } = require("pg"));
} catch {
  console.error("verify-pg-upgrade-and-scale requires 'pg' package");
  process.exit(2);
}

const manifest = require("../self-host/manifest.cjs");
const { adaptSqlForSupabase } = require("../supabase/build-migrations.cjs");
const { parseArgs, assertSafeTargetUrl, assertEmptyScratchDatabase } = require("./verify-pg-concurrency.cjs");

const ROOT = path.resolve(__dirname, "../..");
const RECONCILE_CLI = path.join(ROOT, "scripts/self-host/reconcile-ledger.cjs");
const REBUILD_CLI = path.join(ROOT, "scripts/leaderboard/rebuild-pricing-history.cjs");

const DEC9_HASHES = {
  "31-account-cache-ttl": "28426e2321ea21e363b5bccfc153f22ffe9cdb1f6dcae374b95d5312716dd47a",
  "33-account-daily-wire-names": "c6d1e0c53f283d75d5ba5e9c1f9ecd8a52082587c5912cc26ad1c2475a13c366",
};

const digest = (s) => createHash("sha256").update(s).digest("hex");

function runCli(scriptPath, args, envExtra = {}) {
  return spawnSync(process.execPath, [scriptPath, ...args], {
    cwd: ROOT,
    env: { ...process.env, ...envExtra },
    encoding: "utf8",
    timeout: 120000,
  });
}

async function explainStable(client, label, sql, params) {
  const res = (await client.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${sql}`, params)).rows[0]["QUERY PLAN"][0];
  return {
    query: label,
    planning_ms: Number(res["Planning Time"]?.toFixed?.(3) ?? res["Planning Time"]),
    execution_ms: Number(res["Execution Time"]?.toFixed?.(3) ?? res["Execution Time"]),
    node_type: res.Plan?.["Node Type"],
    actual_rows: res.Plan?.["Actual Rows"],
    shared_hit_blocks: res.Plan?.["Shared Hit Blocks"],
    shared_read_blocks: res.Plan?.["Shared Read Blocks"],
  };
}

async function main() {
  const { url, isolatedOk } = parseArgs(process.argv.slice(2));
  assertSafeTargetUrl(url, isolatedOk);

  const client = new Client({ connectionString: url, statement_timeout: 60000 });
  await client.connect();
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-w9-pg-upgrade-"));

  try {
    const info = await assertEmptyScratchDatabase(client);

    // 1. Bootstrap minimal hosted-equivalent roles, auth schema, cron.job & ledger
    await client.query(`
      CREATE EXTENSION IF NOT EXISTS pgcrypto;
      CREATE SCHEMA IF NOT EXISTS auth;
      CREATE SCHEMA IF NOT EXISTS cron;
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'supabase_auth_admin') THEN CREATE ROLE supabase_auth_admin NOLOGIN; END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN BYPASSRLS; END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'project_admin') THEN CREATE ROLE project_admin NOLOGIN BYPASSRLS; END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_migrator') THEN
          CREATE ROLE app_migrator LOGIN PASSWORD 'migrator_test_pw' NOSUPERUSER NOCREATEDB NOCREATEROLE;
        END IF;
      END $$;
      CREATE TABLE auth.users (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        email text,
        created_at timestamptz NOT NULL DEFAULT now()
      );
      ALTER TABLE auth.users OWNER TO supabase_auth_admin;
      CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT NULL::uuid $$;
      GRANT USAGE ON SCHEMA auth TO public, anon, authenticated, service_role, project_admin;
      GRANT SELECT, INSERT, UPDATE, DELETE ON auth.users TO service_role, project_admin;
      GRANT USAGE ON SCHEMA public TO project_admin, service_role;
      CREATE TABLE public.tokentracker_self_host_installations (
        step text PRIMARY KEY, checksum text NOT NULL, installed_at timestamptz NOT NULL DEFAULT clock_timestamp()
      );
      CREATE TABLE cron.job (
        jobid bigint PRIMARY KEY, jobname text NOT NULL, schedule text NOT NULL, command text NOT NULL, active boolean NOT NULL DEFAULT true
      );
      INSERT INTO cron.job(jobid, jobname, schedule, command, active) VALUES
        (2, 'tokentracker-leaderboard-refresh-hourly', '23 * * * *', 'SELECT net.http_post()', true),
        (3, 'tokentracker-leaderboard-devices', '33 * * * *', 'SELECT public.leaderboard_device_snapshot_refresh();', true);
    `);

    // 2. Install hosted pre-W4 migrations up to step 35 + out-of-band 36..38
    const allSteps = manifest.steps();
    const preIds = [
      "01-private-baseline", "02-account-sessions", "03-device-identity", "04-private-aggregation",
      "04b-deepseek-time-priced-patterns", "04c-self-host-public-face", "04d-public-views-revoke",
      "04e-achievement-badges", "04f-user-settings-name", "20261003120000_cloud-subscriptions",
      "20261004120000_cloud-machine-access", "10-self-hosted-policy", "11-token-environment-validation",
      "19-account-badges",
    ];
    const idx35 = allSteps.findIndex((s) => s.id === "35-claims-revision");
    const pre35 = allSteps.slice(0, idx35 + 1);
    for (const s of pre35.filter((x) => preIds.includes(x.id))) {
      await client.query(adaptSqlForSupabase(s.sql));
      await client.query(
        "INSERT INTO public.tokentracker_self_host_installations(step, checksum) VALUES ($1, $2)",
        [s.id, DEC9_HASHES[s.id] || digest(adaptSqlForSupabase(s.sql))],
      );
    }
    await client.query(manifest.read("supabase/migrations/20261209000700_tokentracker_leaderboard_refresh_rpcs.sql"));
    await client.query(
      manifest.read("migrations/20260904083630_add-single-scan-account-usage-candidate.sql").replaceAll(
        "account_usage_grouped_single_scan_candidate",
        "account_usage_grouped",
      ),
    );
    for (const s of pre35.filter((x) => !preIds.includes(x.id))) {
      await client.query(adaptSqlForSupabase(s.sql));
      await client.query(
        "INSERT INTO public.tokentracker_self_host_installations(step, checksum) VALUES ($1, $2)",
        [s.id, DEC9_HASHES[s.id] || digest(adaptSqlForSupabase(s.sql))],
      );
    }
    await client.query(
      "INSERT INTO public.tokentracker_self_host_installations(step, checksum) VALUES ('34b-leaderboard-public-privacy-grants', 'legacy-34b')",
    );
    for (const id of ["36-trae-cn-bill-credits", "37-leaderboard-account-first", "38-leaderboard-trae-cn-hourly-source"]) {
      await client.query(adaptSqlForSupabase(allSteps.find((s) => s.id === id).sql));
    }

    // 3. Seed synthetic prod-shape dataset (~13,000 rows across 150 historical days + tail, 2 active devices + 10 synthetic users)
    const primaryUser = randomUUID();
    const devA = randomUUID();
    const devB = randomUUID();
    const extraUsers = Array.from({ length: 10 }, () => ({ uid: randomUUID(), dev: randomUUID() }));
    await client.query("INSERT INTO auth.users(id, email) VALUES ($1, 'primary@example.invalid')", [primaryUser]);
    await client.query("INSERT INTO public.tokentracker_user_settings(user_id, leaderboard_public) VALUES ($1, true)", [primaryUser]);
    await client.query("INSERT INTO public.tokentracker_user_profiles(user_id, display_name) VALUES ($1, 'PrimarySynth')", [primaryUser]);
    await client.query(
      `INSERT INTO public.tokentracker_devices(id, user_id, device_name, platform, machine_id, created_at) VALUES
        ($1, $3, 'synth-pc', 'win32', $4, '2026-06-01T00:00:00Z'),
        ($2, $3, 'synth-mac', 'darwin', $5, '2026-07-01T00:00:00Z')`,
      [devA, devB, primaryUser, randomUUID(), randomUUID()],
    );
    for (const u of extraUsers) {
      await client.query("INSERT INTO auth.users(id, email) VALUES ($1, $2)", [u.uid, `u-${u.uid.slice(0, 6)}@example.invalid`]);
      await client.query("INSERT INTO public.tokentracker_user_settings(user_id, leaderboard_public) VALUES ($1, true)", [u.uid]);
      await client.query("INSERT INTO public.tokentracker_user_profiles(user_id, display_name) VALUES ($1, $2)", [u.uid, `Synth-${u.uid.slice(0, 6)}`]);
      await client.query("INSERT INTO public.tokentracker_devices(id, user_id, device_name, platform, machine_id) VALUES ($1, $2, 'dev', 'linux', $3)", [u.dev, u.uid, randomUUID()]);
    }

    const base = new Date();
    base.setUTCHours(0, 0, 0, 0);
    const dayIso = (off) => {
      const d = new Date(base);
      d.setUTCDate(d.getUTCDate() + off);
      return d.toISOString().slice(0, 10);
    };
    const startDay = dayIso(-149);
    const tailDay = dayIso(0);

    // 150 days * 84 synthetic rows/day = 12,600 primary rows + 440 extra user rows = 13,040 rows
    await client.query(`
      INSERT INTO public.tokentracker_hourly
        (user_id, device_id, hour_start, source, model, input_tokens, cached_input_tokens,
         cache_creation_input_tokens, output_tokens, reasoning_output_tokens, total_tokens,
         billable_total_tokens, conversations, total_cost_usd, cache_observed_input_tokens, credits, cost_cny)
      SELECT
        $1::uuid,
        CASE WHEN gs_src % 3 = 0 THEN $2::uuid ELSE $3::uuid END,
        ($4::date + gs_day)::timestamptz + ((gs_src % 24) * interval '1 hour'),
        (ARRAY['codex','zcode','trae-cn','qoder','antigravity','workbuddy','cursor'])[1 + (gs_src % 7)],
        (ARRAY['gpt-5','claude-sonnet-4-6','deepseek-v4.1-flash','qoder-auto','gemini-2.5-pro'])[1 + (gs_src % 5)],
        800000, 150000, 0, 50000, 0, 1000000, 1000000, 3,
        CASE WHEN (ARRAY['codex','zcode','trae-cn','qoder','antigravity','workbuddy','cursor'])[1 + (gs_src % 7)] = 'qoder' AND gs_src < 10 THEN 0.25 ELSE 0 END,
        CASE WHEN gs_src % 11 = 0 THEN 50000 ELSE 0 END,
        CASE WHEN (ARRAY['codex','zcode','trae-cn','qoder','antigravity','workbuddy','cursor'])[1 + (gs_src % 7)] = 'trae-cn' THEN 2.0 ELSE 0 END,
        CASE WHEN (ARRAY['codex','zcode','trae-cn','qoder','antigravity','workbuddy','cursor'])[1 + (gs_src % 7)] = 'trae-cn' THEN 0.05 ELSE 0 END
      FROM generate_series(0, 149) AS gs_day
      CROSS JOIN generate_series(0, 83) AS gs_src
    `, [primaryUser, devA, devB, startDay]);

    for (const u of extraUsers) {
      await client.query(`
        INSERT INTO public.tokentracker_hourly
          (user_id, device_id, hour_start, source, model, input_tokens, cached_input_tokens,
           cache_creation_input_tokens, output_tokens, reasoning_output_tokens, total_tokens,
           billable_total_tokens, conversations, total_cost_usd, cache_observed_input_tokens, credits, cost_cny)
        SELECT
          $1::uuid, $2::uuid, ($3::date + gs)::timestamptz + interval '10 hours',
          'codex', 'gpt-5', 200000, 0, 0, 20000, 0, 220000, 220000, 1, 0, 0, 0, 0
        FROM generate_series(0, 43) AS gs
      `, [u.uid, u.dev, dayIso(-43)]);
    }

    await client.query(
      "INSERT INTO public.tokentracker_account_trae_evidence(user_id, edition, model, hits, volume) VALUES ($1, 'trae-cn', 'deepseek-v4.1-flash', 900, 1000)",
      [primaryUser],
    );
    await client.query(
      "INSERT INTO public.tokentracker_leaderboard_rollup_meta_v2(id, through, repair_from, rebuilt_at) VALUES (1, $1::timestamptz, $2::date, now()) ON CONFLICT (id) DO UPDATE SET through = EXCLUDED.through",
      [`${tailDay}T00:00:00Z`, startDay],
    );
    await client.query(`
      INSERT INTO public.tokentracker_leaderboard_snapshots
        (user_id, period, from_day, to_day, rank, display_name, is_public, device_id, total_tokens, estimated_cost_usd)
      VALUES ($1, 'total', '1970-01-01', $2::date, 1, 'PrimarySynth', true, '', 12600000000, 1234.56)
    `, [primaryUser, tailDay]);

    const seededRows = (await client.query("SELECT count(*)::int AS c FROM public.tokentracker_hourly")).rows[0].c;
    assert.ok(seededRows >= 13000, `expected >=13000 synthetic rows, got ${seededRows}`);

    // 4. M01 fail-closed check while obsolete cron jobid=3 is active -> retire M02 -> M01 CLI dry-run & apply
    const blockedReconcile = runCli(RECONCILE_CLI, ["--pg-url", url, "--track", "auto", "--allow-known-pre-w4-drift", "--apply"]);
    assert.notEqual(blockedReconcile.status, 0, "M01 must refuse apply while obsolete M02 cron is active");
    assert.match(blockedReconcile.stderr + blockedReconcile.stdout, /obsolete leaderboard_device_snapshot_refresh cron is active/);

    await client.query("UPDATE cron.job SET active = false WHERE jobid = 3");
    const m01Apply = runCli(RECONCILE_CLI, ["--pg-url", url, "--track", "auto", "--allow-known-pre-w4-drift", "--apply"]);
    assert.equal(m01Apply.status, 0, m01Apply.stderr || m01Apply.stdout);
    const m01Json = JSON.parse(m01Apply.stdout);
    assert.equal(m01Json.applied.track, "hosted");
    assert.deepEqual(m01Json.applied.preW4DriftSteps, []);
    assert.equal(m01Json.applied.steps.every((s) => s.status === "registered"), true);

    // 5. Upgrade step 39..51 (hosted track, simulating non-owner auth.users 42501 handling)
    const idx39 = allSteps.findIndex((s) => s.id === "39-leaderboard-canonical-usage");
    assert.ok(idx39 > idx35);
    for (const s of allSteps.slice(idx39)) {
      const sql = adaptSqlForSupabase(s.sql);
      await client.query(sql);
      if (/tokentracker_auth_users_w7c_epoch_bef_del/.test(sql)) {
        await client.query("DROP TRIGGER IF EXISTS tokentracker_auth_users_w7c_epoch_bef_del ON auth.users");
      }
      await client.query(
        "INSERT INTO public.tokentracker_self_host_installations(step, checksum) VALUES ($1, $2)",
        [s.id, digest(sql)],
      );
    }

    // 6. P02 real PostgreSQL rebuild-pricing-history.cjs pause/resume + coverage verification + incomplete refusal
    const pauseRun = runCli(REBUILD_CLI, [
      "--pg-url", url, "--state-dir", stateDir,
      "--from", startDay, "--to", tailDay, "--batch-days", "50", "--stop-after-batches", "1",
    ]);
    assert.equal(pauseRun.status, 0, pauseRun.stderr || pauseRun.stdout);
    assert.match(pauseRun.stdout, /"paused":true/);

    const resumeRun = runCli(REBUILD_CLI, [
      "--pg-url", url, "--state-dir", stateDir,
      "--from", startDay, "--to", tailDay, "--batch-days", "50",
    ]);
    assert.equal(resumeRun.status, 0, resumeRun.stderr || resumeRun.stdout);
    const resumeSummary = JSON.parse(resumeRun.stdout.trim().split("\n").pop());
    assert.equal(resumeSummary.complete, true);
    assert.equal(resumeSummary.publishable, true);
    assert.equal(resumeSummary.incomplete_days, 0);

    // Rollback preserves prior state cleanly, then re-run full rebuild for P04 benchmarks
    const rbRun = runCli(REBUILD_CLI, ["--pg-url", url, "--state-dir", stateDir, "--rollback"]);
    assert.equal(rbRun.status, 0, rbRun.stderr || rbRun.stdout);
    assert.equal(
      Number((await client.query("SELECT count(*)::int AS c FROM public.tokentracker_leaderboard_pricing_daily_v1")).rows[0].c),
      0,
    );

    const fullReb0 = Date.now();
    const fullReb = runCli(REBUILD_CLI, [
      "--pg-url", url, "--state-dir", stateDir,
      "--from", startDay, "--to", tailDay, "--batch-days", "30",
    ]);
    assert.equal(fullReb.status, 0, fullReb.stderr || fullReb.stdout);
    const rebuildMs = Date.now() - fullReb0;

    // Verify P02 incomplete coverage fails closed (exit 2) via real missing-raw trigger and preserves prior valid snapshot
    await client.query(
      `INSERT INTO public.tokentracker_leaderboard_rollup_daily_v2
        (user_id, source, model, pricing_tier, day, total_tokens, input_tokens)
       VALUES ($1, 'codex', 'gpt-5', 'peak', $2::date, 999999999, 999999999)
       ON CONFLICT (user_id, source, model, pricing_tier, day) DO UPDATE SET total_tokens = 999999999, input_tokens = 999999999`,
      [primaryUser, dayIso(-10)],
    );
    await client.query(
      "DELETE FROM public.tokentracker_hourly WHERE user_id=$1 AND hour_start >= $2::date::timestamptz AND hour_start < ($2::date + 1)::timestamptz AND source='codex'",
      [primaryUser, dayIso(-10)],
    );
    const incRun = runCli(REBUILD_CLI, [
      "--pg-url", url, "--state-dir", stateDir,
      "--from", dayIso(-11), "--to", dayIso(-9), "--batch-days", "2",
    ]);
    assert.equal(incRun.status, 2, `incomplete rebuild must exit 2: ${incRun.stderr || incRun.stdout}`);
    const incSummary = JSON.parse(incRun.stdout.trim().split("\n").pop());
    assert.equal(incSummary.publishable, false);
    assert.equal(
      Number((await client.query("SELECT count(*)::int AS c FROM public.tokentracker_leaderboard_snapshots WHERE user_id=$1", [primaryUser])).rows[0].c),
      1,
      "incomplete rebuild refusal must preserve prior valid snapshot",
    );
    await client.query(
      "DELETE FROM public.tokentracker_leaderboard_rollup_daily_v2 WHERE user_id=$1 AND day=$2::date",
      [primaryUser, dayIso(-10)],
    );
    await client.query(
      "DELETE FROM public.tokentracker_leaderboard_pricing_user_days_v1 WHERE user_id=$1 AND day=$2::date",
      [primaryUser, dayIso(-10)],
    );
    await client.query(
      "DELETE FROM public.tokentracker_leaderboard_pricing_meta_v1 WHERE day=$1::date",
      [dayIso(-10)],
    );
    const cleanInc = runCli(REBUILD_CLI, [
      "--pg-url", url, "--state-dir", stateDir,
      "--from", dayIso(-11), "--to", dayIso(-9), "--batch-days", "2",
    ]);
    assert.equal(cleanInc.status, 0, cleanInc.stderr || cleanInc.stdout);

    // 7. P04 real PG 17 timings + STABLE-only EXPLAIN (ANALYZE, BUFFERS) on ~13,040 rows
    const shardT0 = Date.now();
    let shardRowsTotal = 0;
    for (let s = 0; s < 8; s++) {
      const lo = `${(s * 2).toString(16)}0000000-0000-0000-0000-000000000000`;
      const hi = `${(s * 2 + 1).toString(16)}fffffff-ffff-ffff-ffff-ffffffffffff`;
      shardRowsTotal += Number((await client.query(
        "SELECT count(*)::int AS c FROM public.leaderboard_canonical_hourly($1::timestamptz, $2::timestamptz, $3::uuid, $4::uuid)",
        [`${startDay}T00:00:00Z`, `${dayIso(1)}T00:00:00Z`, lo, hi],
      )).rows[0].c);
    }
    const eightShardMs = Date.now() - shardT0;

    const plans = [
      await explainStable(
        client,
        "leaderboard_canonical_hourly(shard0)",
        "SELECT * FROM public.leaderboard_canonical_hourly($1::timestamptz, $2::timestamptz, $3::uuid, $4::uuid)",
        [`${startDay}T00:00:00Z`, `${dayIso(1)}T00:00:00Z`, "00000000-0000-0000-0000-000000000000", "ffffffff-ffff-ffff-ffff-ffffffffffff"],
      ),
      await explainStable(
        client,
        "leaderboard_pricing_components_combined_v1(month)",
        "SELECT * FROM public.leaderboard_pricing_components_combined_v1($1::timestamptz, $2::timestamptz, NULL, NULL, ARRAY['trae','trae-cn'])",
        [`${dayIso(-29)}T00:00:00Z`, `${dayIso(1)}T00:00:00Z`],
      ),
      await explainStable(
        client,
        "account_usage_grouped_v2(primaryUser,150d)",
        "SELECT * FROM public.account_usage_grouped_v2($1::uuid, NULL, $2::timestamptz, $3::timestamptz, 'day', 'UTC', 0)",
        [primaryUser, `${startDay}T00:00:00Z`, `${dayIso(1)}T00:00:00Z`],
      ),
      await explainStable(
        client,
        "leaderboard_public_page(total)",
        "SELECT * FROM public.leaderboard_public_page('total', '1970-01-01'::date, $1::date, 20, 0, ARRAY[]::uuid[], $2::uuid)",
        [tailDay, primaryUser],
      ),
    ];

    // Stage + publish total snapshot on PG 17 and verify old snapshot replaced atomically
    const tok = (await client.query("SELECT public.leaderboard_read_version_token(true) AS t")).rows[0].t;
    const genId = randomUUID();
    const tPub0 = Date.now();
    await client.query(
      `INSERT INTO public.tokentracker_leaderboard_snapshot_staging
        (generation_id, is_device_row, period, from_day, to_day, user_id, device_id,
         rank, display_name, total_tokens, estimated_cost_usd, input_tokens, output_tokens,
         cached_input_tokens, conversation_count, models, is_public)
       VALUES ($1, false, 'total', '1970-01-01', $2::date, $3, '', 1, 'PrimarySynth', 12600000000, 1234.56, 10080000000, 630000000, 1890000000, 37800, '{}'::jsonb, true)`,
      [genId, tailDay, primaryUser],
    );
    const pubRes = (await client.query(
      "SELECT public.leaderboard_publish_snapshot_generation($1,'total','1970-01-01'::date,$2::date,clock_timestamp(),1,0,$3,$4) AS res",
      [genId, tailDay, tok.epoch, Number(tok.read_seq)],
    )).rows[0].res;
    const publishMs = Date.now() - tPub0;
    assert.equal(pubRes.published, true);

    console.log("PG17-UPGRADE-AND-SCALE PASS");
    console.log(JSON.stringify({
      pg_version: info.pg_version,
      seeded_hourly_rows: seededRows,
      m01_applied_steps: m01Json.applied.steps.map((s) => s.step),
      rebuild_full_ms: rebuildMs,
      rebuild_summary: JSON.parse(fullReb.stdout.trim().split("\n").pop()),
      eight_shard_canonical_rows: shardRowsTotal,
      eight_shard_loop_ms: eightShardMs,
      publish_total_ms: publishMs,
      stable_explain_plans: plans,
    }, null, 2));
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
    await client.end().catch(() => {});
  }
}

main().catch((err) => {
  console.error("PG17-UPGRADE-AND-SCALE FAILED:", err);
  process.exit(1);
});
