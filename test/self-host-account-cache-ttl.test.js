"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { platform } = require("./helpers/self-host-fixture.cjs");
const { install } = require("../scripts/self-host/install.cjs");
const { steps } = require("../scripts/self-host/manifest.cjs");

const ROOT = path.resolve(__dirname, "..");
const MIGRATION_NAME = "20261201033000_self-host-account-cache-ttl.sql";
const RESTORE_MIGRATION_NAME = "20261201040000_self-host-account-cache-write-invalidation.sql";
const migration = fs.readFileSync(path.join(ROOT, "migrations", MIGRATION_NAME), "utf8");
const restoreMigration = fs.readFileSync(path.join(ROOT, "migrations", RESTORE_MIGRATION_NAME), "utf8");

const USER = randomUUID();
const DEVICE = randomUUID();
const CACHE_PREFIX = "v2-ttl5m";
const AGGREGATE_FUNCTIONS = [
  "account_usage_grouped_cached",
  "account_usage_grouped_v2",
  "account_summary_compact",
  "account_daily_compact",
  "account_model_breakdown_compact",
  "account_heatmap_compact",
  "account_summary_wire",
  "account_daily_wire",
  "account_model_breakdown_wire",
  "account_heatmap_wire",
];

function cacheKey(userId, deviceId, from, to, trunc, tz, offset) {
  return [
    CACHE_PREFIX,
    userId,
    deviceId || "",
    from,
    to,
    trunc,
    tz || "",
    offset == null ? "" : String(offset),
  ].join(String.fromCharCode(31));
}

async function insertHourly(db, hourStart, total) {
  await db.query(
    `INSERT INTO public.tokentracker_hourly
      (user_id,device_id,hour_start,source,model,input_tokens,cached_input_tokens,
       cache_creation_input_tokens,output_tokens,reasoning_output_tokens,total_tokens,
       billable_total_tokens,total_cost_usd,conversations)
     VALUES ($1,$2,$3,'codex','gpt-5',$4,0,0,0,0,$4,$4,0,1)`,
    [USER, DEVICE, hourStart, total],
  );
}

test("step 31 is registered and states the account-cache freshness contract", () => {
  assert.ok(steps().some((step) => step.id === "31-account-cache-ttl"));
  assert.match(migration, /DROP TRIGGER IF EXISTS self_host_hourly_insert_cache/);
  assert.match(migration, /DROP TRIGGER IF EXISTS self_host_hourly_update_cache/);
  assert.match(migration, /DROP TRIGGER IF EXISTS self_host_sessions_insert_cache/);
  assert.match(migration, /DROP TRIGGER IF EXISTS self_host_sessions_update_cache/);
  // The corrective delete paths must keep invalidating.
  assert.doesNotMatch(migration, /DROP TRIGGER IF EXISTS self_host_hourly_delete_cache/);
  assert.doesNotMatch(migration, /DROP TRIGGER IF EXISTS self_host_sessions_delete_cache/);
  assert.match(migration, /interval '5 minutes'/);
  assert.doesNotMatch(migration, /interval '30 seconds'/);
  assert.match(migration, /SET statement_timeout TO '15s'/);
  // Step 32 restores the write-path invalidation that step 31 removed: an
  // upload must be visible in the very next account read.
  assert.ok(steps().some((step) => step.id === "32-account-cache-write-invalidation"));
  assert.match(restoreMigration, /CREATE TRIGGER self_host_hourly_insert_cache/);
  assert.match(restoreMigration, /CREATE TRIGGER self_host_hourly_update_cache/);
  assert.match(restoreMigration, /CREATE TRIGGER self_host_sessions_insert_cache/);
  assert.match(restoreMigration, /CREATE TRIGGER self_host_sessions_update_cache/);
});

test("an upload still forces a fresh account aggregate (step 32 restored the invalidation)", async () => {
  const db = await platform();
  try {
    await install(db);
    await db.query("INSERT INTO auth.users(id) VALUES($1)", [USER]);
    await db.query(
      "INSERT INTO public.tokentracker_devices(id,user_id,device_name) VALUES($1,$2,$3)",
      [DEVICE, USER, "Cache TTL host"],
    );

    const key = cacheKey(USER, "", "2026-12-01T00:00:00.000000", "2026-12-02T00:00:00.000000", "day", "UTC", "");
    await db.query(
      "INSERT INTO public.tokentracker_account_usage_cache(cache_key,fetched_at,result) VALUES($1,clock_timestamp(),'[{\"marker\":\"kept\"}]'::jsonb)",
      [key],
    );

    // The upload path (INSERT + the session-state upsert) must not evict it.
    await insertHourly(db, "2026-12-01T05:00:00Z", 4242);
    await db.query(
      `INSERT INTO public.tokentracker_account_session_states
        (user_id,source,session_id,model,bucket_start,input_tokens,output_tokens,
         cached_input_tokens,cache_creation_input_tokens,reasoning_output_tokens,
         total_tokens,snapshot_verified_at)
       VALUES ($1,'trae-cn','sess-1','model-x','2026-12-01T05:00:00Z',10,10,0,0,0,20,clock_timestamp())
       ON CONFLICT (user_id,source,session_id) DO UPDATE SET total_tokens=EXCLUDED.total_tokens`,
      [USER],
    );

    const kept = await db.query(
      "SELECT count(*)::int AS n FROM public.tokentracker_account_usage_cache WHERE cache_key=$1",
      [key],
    );
    assert.equal(kept.rows[0].n, 0, "an upload must evict the account aggregate cache so the next read is fresh");

    // A corrective delete still invalidates immediately.
    await db.query("DELETE FROM public.tokentracker_hourly WHERE user_id=$1 AND device_id=$2", [USER, DEVICE]);
    const evicted = await db.query(
      "SELECT count(*)::int AS n FROM public.tokentracker_account_usage_cache WHERE cache_key=$1",
      [key],
    );
    assert.equal(evicted.rows[0].n, 0, "a corrective delete must still evict the cache");
  } finally {
    await db.close();
  }
});

test("the aggregate cache is reused for five minutes instead of thirty seconds", async () => {
  const db = await platform();
  try {
    await install(db);
    await db.query("INSERT INTO auth.users(id) VALUES($1)", [USER]);
    await db.query(
      "INSERT INTO public.tokentracker_devices(id,user_id,device_name) VALUES($1,$2,$3)",
      [DEVICE, USER, "Cache TTL host"],
    );
    await insertHourly(db, "2026-12-01T05:00:00Z", 777);

    const from = "2026-12-01T00:00:00.000000";
    const to = "2026-12-02T00:00:00.000000";
    const key = cacheKey(USER, "", from, to, "day", "UTC", "");
    const args = [USER, null, "2026-12-01T00:00:00Z", "2026-12-02T00:00:00Z", "day", "UTC", null];

    // One minute old: still inside the five minute window, so it is a hit.
    await db.query(
      "INSERT INTO public.tokentracker_account_usage_cache(cache_key,fetched_at,result) VALUES($1,clock_timestamp() - interval '1 minute','[{\"marker\":\"five-minute-ttl\"}]'::jsonb)",
      [key],
    );
    const hit = await db.query("SELECT public.account_usage_grouped_cached($1,$2,$3,$4,$5,$6,$7) AS j", args);
    assert.equal(hit.rows[0].j[0].marker, "five-minute-ttl", "a one minute old entry must still be served");

    // Six minutes old: expired, so the aggregate is recomputed.
    await db.query("UPDATE public.tokentracker_account_usage_cache SET fetched_at=clock_timestamp() - interval '6 minutes' WHERE cache_key=$1", [key]);
    const miss = await db.query("SELECT public.account_usage_grouped_cached($1,$2,$3,$4,$5,$6,$7) AS j", args);
    assert.notEqual(miss.rows[0].j?.[0]?.marker, "five-minute-ttl", "an expired entry must be recomputed");
    assert.ok(Array.isArray(miss.rows[0].j), "the recomputed aggregate must still be an array");
  } finally {
    await db.close();
  }
});

test("the aggregate path carries a 15s statement timeout", async () => {
  const db = await platform();
  try {
    await install(db);
    const rows = await db.query(
      `SELECT p.proname AS name, p.proconfig AS config
       FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
       WHERE n.nspname='public' AND p.proname = ANY($1)`,
      [AGGREGATE_FUNCTIONS],
    );
    assert.ok(rows.rows.length > 0, "the aggregate functions must exist");
    for (const row of rows.rows) {
      const timeout = (row.config || []).find((entry) => entry.startsWith("statement_timeout="));
      assert.equal(timeout, "statement_timeout=15s", `${row.name} must allow 15s`);
    }
  } finally {
    await db.close();
  }
});
