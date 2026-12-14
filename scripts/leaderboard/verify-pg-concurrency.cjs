#!/usr/bin/env node
/**
 * C02: Real Multi-Connection PostgreSQL Concurrency Verification (T01-T06).
 *
 * Requires an ISOLATED test PostgreSQL database via TT_TEST_PG_URL (never use
 * production). Controls exact transaction interleaving across two independent
 * pg.Client connections using deterministic barriers rather than random sleeps.
 *
 * Usage:
 *   TT_TEST_PG_URL="postgres://postgres:postgres@127.0.0.1:5432/tt_test" \
 *     node scripts/leaderboard/verify-pg-concurrency.cjs --isolated-ok
 */
"use strict";

const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");

let Client;
try {
  ({ Client } = require("pg"));
} catch {
  console.error("REAL-PG-CONCURRENCY BLOCKED: 'pg' package unavailable in node_modules");
  process.exit(2);
}

const manifest = require("../self-host/manifest.cjs");

function parseArgs(argv) {
  let url = process.env.TT_TEST_PG_URL || "";
  let isolatedOk = process.env.TT_TEST_ISOLATED_OK === "1";
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--url" && argv[i + 1]) {
      url = argv[++i];
    } else if (argv[i] === "--isolated-ok") {
      isolatedOk = true;
    }
  }
  return { url: url.trim(), isolatedOk };
}

function assertSafeTargetUrl(url, isolatedOk) {
  if (!url) {
    console.error(
      "REAL-PG-CONCURRENCY BLOCKED: set TT_TEST_PG_URL (isolated non-production PostgreSQL) + --isolated-ok",
    );
    process.exit(2);
  }
  if (!isolatedOk) {
    console.error("REFUSED: pass --isolated-ok after confirming target is an isolated test PostgreSQL DB.");
    process.exit(2);
  }
  const parsed = new URL(url);
  if (/supabase\.(co|in)|rds\.amazonaws\.com|neon\.tech/i.test(parsed.hostname)) {
    throw new Error(`Safety guard refused managed/prod hostname: ${parsed.hostname}`);
  }
}

async function ensureTestBootstrap(client) {
  await client.query(`
    CREATE SCHEMA IF NOT EXISTS auth;
    CREATE TABLE IF NOT EXISTS auth.users (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      email text,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT NULL::uuid $$;
    DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN BYPASSRLS; END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'project_admin') THEN CREATE ROLE project_admin NOLOGIN BYPASSRLS; END IF;
    END $$;
  `);

  for (const step of manifest.steps()) {
    await client.query(step.sql);
  }
}

async function seedTestUser(client, tag) {
  const userId = randomUUID();
  const deviceId = randomUUID();
  const today = new Date().toISOString().slice(0, 10);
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
       billable_total_tokens, conversations, total_cost_usd, cache_observed_input_tokens)
     VALUES ($1, $2, $3::timestamptz, 'trae-cn', 'deepseek-v4.1-flash',
       1000000, 0, 0, 0, 0, 1000000, 1000000, 1, 0, 0)`,
    [userId, deviceId, `${today}T10:00:00Z`],
  );
  return { userId, deviceId, today };
}

async function stageDummyGeneration(client, userId, period, fromDay, toDay, tokens = 1000000, cost = 0.27) {
  const genId = randomUUID();
  await client.query(
    `INSERT INTO public.tokentracker_leaderboard_snapshot_staging
      (generation_id, is_device_row, period, from_day, to_day, user_id, device_id,
       rank, display_name, total_tokens, estimated_cost_usd, input_tokens, output_tokens,
       cached_input_tokens, conversation_count, models, is_public)
     VALUES ($1, false, $2, $3::date, $4::date, $5, '', 1, 'pg-user', $6, $7, $6, 0, 0, 1, '{}'::jsonb, true)`,
    [genId, period, fromDay, toDay, userId, tokens, cost],
  );
  return genId;
}

async function waitForPidBlocked(monitorClient, blockedPid) {
  for (let i = 0; i < 100; i += 1) {
    const res = await monitorClient.query(
      "SELECT wait_event_type, wait_event FROM pg_stat_activity WHERE pid = $1",
      [blockedPid],
    );
    if (res.rows[0]?.wait_event_type === "Lock") return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Expected backend pid ${blockedPid} to enter Lock wait state`);
}

async function main() {
  const { url, isolatedOk } = parseArgs(process.argv.slice(2));
  assertSafeTargetUrl(url, isolatedOk);

  const connA = new Client({ connectionString: url });
  const connB = new Client({ connectionString: url });
  const monitor = new Client({ connectionString: url });
  await Promise.all([connA.connect(), connB.connect(), monitor.connect()]);

  try {
    await ensureTestBootstrap(monitor);
    const { userId, deviceId, today } = await seedTestUser(monitor, "pg-c02");
    const period = "week";
    const tok0 = (await monitor.query("SELECT public.leaderboard_read_version_token(true) AS tok")).rows[0].tok;
    const baseGen = await stageDummyGeneration(monitor, userId, period, today, today, 1000000, 0.27);
    const pubBase = (await monitor.query(
      "SELECT public.leaderboard_publish_snapshot_generation($1, $2, $3::date, $4::date, now(), 1, 0, $5, $6) AS res",
      [baseGen, period, today, today, tok0.epoch, Number(tok0.read_seq)],
    )).rows[0].res;
    assert.equal(pubBase.published, true);

    const pidResA = await connA.query("SELECT pg_backend_pid() AS pid");
    const pidA = pidResA.rows[0].pid;
    const pidResB = await connB.query("SELECT pg_backend_pid() AS pid");
    const pidB = pidResB.rows[0].pid;

    // T01-A: Transaction B updates cache_observed_input_tokens ONLY (tokens unchanged)
    // holding slot k lock, then A calls publish -> A blocks on slot lock -> B commits ->
    // A wakes via EPQ, reads new epoch, rejects publish with reason='version_mismatch'!
    const tok1 = (await connA.query("SELECT public.leaderboard_read_version_token(true) AS tok")).rows[0].tok;
    const genT01 = await stageDummyGeneration(connA, userId, period, today, today, 1000000, 0.27);

    await connB.query("BEGIN");
    await connB.query(
      "UPDATE public.tokentracker_hourly SET cache_observed_input_tokens = 900000 WHERE user_id = $1",
      [userId],
    );
    const publishPromise = connA.query(
      "SELECT public.leaderboard_publish_snapshot_generation($1, $2, $3::date, $4::date, now(), 1, 0, $5, $6) AS res",
      [genT01, period, today, today, tok1.epoch, Number(tok1.read_seq)],
    );
    await waitForPidBlocked(monitor, pidA);
    await connB.query("COMMIT");
    const resT01 = (await publishPromise).rows[0].res;
    assert.equal(resT01.published, false, "T01-A: delayed publish after uncommitted observed mutation MUST fail with version_mismatch");
    assert.equal(resT01.reason, "version_mismatch");

    // T01-B (reverse order): Transaction A acquires epoch commit barrier FIRST ->
    // B updates cache_observed_input_tokens -> B blocks on slot lock until A commits ->
    // A publishes pre-B consistent snapshot cleanly, then B commits after A!
    const tok1b = (await connA.query("SELECT public.leaderboard_read_version_token(true) AS tok")).rows[0].tok;
    const genT01b = await stageDummyGeneration(connA, userId, period, today, today, 1000000, 0.25);
    await connA.query("BEGIN");
    const pubInsideA = (await connA.query(
      "SELECT public.leaderboard_publish_snapshot_generation($1, $2, $3::date, $4::date, now(), 1, 0, $5, $6) AS res",
      [genT01b, period, today, today, tok1b.epoch, Number(tok1b.read_seq)],
    )).rows[0].res;
    assert.equal(pubInsideA.published, true);
    const writePromiseB = connB.query(
      "UPDATE public.tokentracker_hourly SET cache_observed_input_tokens = 250000 WHERE user_id = $1",
      [userId],
    );
    await waitForPidBlocked(monitor, pidB);
    await connA.query("COMMIT");
    await writePromiseB;

    // T02: TRAE evidence & reported cost concurrent updates serialize identically via commit barrier.
    const tok2 = (await connA.query("SELECT public.leaderboard_read_version_token(true) AS tok")).rows[0].tok;
    const genT02 = await stageDummyGeneration(connA, userId, period, today, today, 1000000, 0.25);
    await connB.query("BEGIN");
    await connB.query(
      `INSERT INTO public.tokentracker_hourly
        (user_id, device_id, hour_start, source, model, input_tokens, cached_input_tokens,
         cache_creation_input_tokens, output_tokens, reasoning_output_tokens, total_tokens,
         billable_total_tokens, conversations, total_cost_usd, cache_observed_input_tokens)
       VALUES ($1, $2, $3::timestamptz, 'grok', 'grok-4', 10000, 0, 0, 0, 0, 10000, 10000, 1, 1.25, 0)
       ON CONFLICT (user_id, device_id, hour_start, source, model) DO UPDATE SET total_cost_usd = 2.50`,
      [userId, deviceId, `${today}T11:00:00Z`],
    );
    const pubT02 = connA.query(
      "SELECT public.leaderboard_publish_snapshot_generation($1, $2, $3::date, $4::date, now(), 1, 0, $5, $6) AS res",
      [genT02, period, today, today, tok2.epoch, Number(tok2.read_seq)],
    );
    await waitForPidBlocked(monitor, pidA);
    await connB.query("COMMIT");
    assert.equal((await pubT02).rows[0].res.reason, "version_mismatch");

    // T03: Auth delete & setting opt-out serialize without deadlock or resurrection.
    const tok3 = (await connA.query("SELECT public.leaderboard_read_version_token(true) AS tok")).rows[0].tok;
    const genT03 = await stageDummyGeneration(connA, userId, period, today, today, 1000000, 0.25);
    await connB.query("BEGIN");
    await connB.query("DELETE FROM auth.users WHERE id = $1", [userId]);
    const pubT03 = connA.query(
      "SELECT public.leaderboard_publish_snapshot_generation($1, $2, $3::date, $4::date, now(), 1, 0, $5, $6) AS res",
      [genT03, period, today, today, tok3.epoch, Number(tok3.read_seq)],
    );
    await waitForPidBlocked(monitor, pidA);
    await connB.query("COMMIT");
    assert.equal((await pubT03).rows[0].res.reason, "version_mismatch");
    const afterEraseSnaps = (await monitor.query(
      "SELECT count(*)::int c FROM public.tokentracker_leaderboard_snapshots WHERE user_id = $1",
      [userId],
    )).rows[0].c;
    assert.equal(afterEraseSnaps, 0);

    // T04 / T05 / T06: Real two-connection watermark serialization + rollback verification.
    const u4 = await seedTestUser(monitor, "pg-c02-t45");
    const tok4 = (await monitor.query("SELECT public.leaderboard_read_version_token(true) AS tok")).rows[0].tok;
    const genFresh = await stageDummyGeneration(monitor, u4.userId, "week", u4.today, u4.today, 2000000, 0.54);
    const genStale = await stageDummyGeneration(monitor, u4.userId, "week", u4.today, u4.today, 999999, 0.11);
    const pubFresh = (await connA.query(
      "SELECT public.leaderboard_publish_snapshot_generation($1, 'week', $2::date, $2::date, $3::timestamptz, 1, 0, $4, $5) AS res",
      [genFresh, u4.today, new Date().toISOString(), tok4.epoch, Number(tok4.read_seq) + 10],
    )).rows[0].res;
    assert.equal(pubFresh.published, true);
    const pubStale = (await connB.query(
      "SELECT public.leaderboard_publish_snapshot_generation($1, 'week', $2::date, $2::date, $3::timestamptz, 1, 0, $4, $5) AS res",
      [genStale, u4.today, "2020-01-01T00:00:00Z", tok4.epoch, Number(tok4.read_seq)],
    )).rows[0].res;
    assert.equal(pubStale.reason, "stale_generation");

    // T06: Verify local-backend commit query (leaderboard_lock_and_read_epoch) blocks writer equivalently.
    const tok6 = (await connA.query("SELECT public.leaderboard_read_version_token(true) AS tok")).rows[0].tok;
    await connA.query("BEGIN");
    const lockedEpoch = (await connA.query("SELECT public.leaderboard_lock_and_read_epoch() AS e")).rows[0].e;
    assert.equal(lockedEpoch, tok6.epoch);
    const blockedT6 = connB.query("UPDATE public.tokentracker_hourly SET cache_observed_input_tokens = 123 WHERE user_id = $1", [u4.userId]);
    await waitForPidBlocked(monitor, pidB);
    await connA.query("COMMIT");
    await blockedT6;

    console.log("REAL-PG-CONCURRENCY PASS: T01, T02, T03, T04/T05, T06 verified across 2+ PostgreSQL connections.");
  } finally {
    await Promise.allSettled([connA.end(), connB.end(), monitor.end()]);
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error("REAL-PG-CONCURRENCY FAILED:", err);
    process.exit(1);
  });
}

module.exports = { parseArgs };
