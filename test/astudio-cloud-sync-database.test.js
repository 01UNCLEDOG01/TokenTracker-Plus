"use strict";

const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { test, before, after } = require("node:test");
const { PGlite } = require("@electric-sql/pglite");
const { buildSupabaseMigrationSql } = require("../scripts/supabase/build-migrations.cjs");

let db;

before(async () => {
  db = new PGlite();
  await db.exec(`
    CREATE ROLE anon;
    CREATE ROLE authenticated;
    CREATE ROLE service_role BYPASSRLS;
    CREATE SCHEMA auth;
    CREATE TABLE auth.users (id uuid PRIMARY KEY);
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$
      SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
    $$;
    GRANT USAGE ON SCHEMA auth TO service_role;
    GRANT SELECT(id) ON auth.users TO service_role;
  `);
  // Hosted-only audit tables already exist when step 52 is applied; create
  // minimal shapes here so the reset/erase cleanup triggers are exercised too.
  await db.exec(`
    CREATE TABLE public.tokentracker_cloud_usage_resets (
      operation_id uuid PRIMARY KEY, user_id uuid NOT NULL, environment text NOT NULL,
      device_id uuid NOT NULL, machine_id uuid NOT NULL, device_ids uuid[] NOT NULL
    );
    CREATE TABLE public.tokentracker_cloud_erase_operations (
      operation_id uuid PRIMARY KEY, user_id uuid NOT NULL, result jsonb
    );
  `);
  await db.exec(buildSupabaseMigrationSql());
});

after(async () => {
  await db?.close();
});

async function makeAccount() {
  const userId = randomUUID();
  await db.query("INSERT INTO auth.users(id) VALUES($1)", [userId]);
  const token = `tok-${randomUUID()}`;
  const machine = `machine-${randomUUID()}`;
  const issued = await db.query(
    `SELECT cloud_issue_device_token($1, 'sandbox', $2, 'web', $3, $4::text[], $5, $6, false, NULL) AS r`,
    [userId, "AStudio test device", machine, ["AStudio test device"], randomUUID(), token],
  );
  assert.equal(issued.rows[0].r.ok, true);
  return { userId, deviceId: issued.rows[0].r.device_id, machineId: issued.rows[0].r.machine_id, token };
}

function datedRow(overrides = {}) {
  return {
    hour_start: "2026-12-16T08:00:00Z",
    source: "astudio",
    model: "claude-sonnet-4",
    input_tokens: 1000,
    cached_input_tokens: 200,
    cache_creation_input_tokens: 50,
    output_tokens: 300,
    reasoning_output_tokens: 100,
    total_tokens: 1550,
    billable_total_tokens: 1550,
    total_cost_usd: 0,
    conversations: 3,
    ...overrides,
  };
}

function qualityRow(overrides = {}) {
  return {
    hour_start: "2026-12-16T08:00:00Z",
    source: "astudio",
    model: "claude-sonnet-4",
    conversation_count_unknown: true,
    cost_is_partial: true,
    ...overrides,
  };
}

function undatedRow(overrides = {}) {
  return {
    model: "total-only-model",
    date_quality: "unknown",
    token_split_unknown: true,
    input_tokens: 0,
    cached_input_tokens: 0,
    cache_creation_input_tokens: 0,
    output_tokens: 0,
    reasoning_output_tokens: 0,
    total_tokens: 777,
    ...overrides,
  };
}

async function ingestV2({ token, rows = [], quality = null, undated = null, uploadId = randomUUID() }) {
  const result = await db.query(
    `SELECT cloud_ingest_usage_v2($1, 'sandbox', $2::jsonb, '[]'::jsonb, $3, NULL, $4::jsonb, $5::jsonb) AS r`,
    [token, JSON.stringify(rows), uploadId, quality === null ? null : JSON.stringify(quality), undated === null ? null : JSON.stringify(undated)],
  );
  return result.rows[0].r;
}

test("ingest v2 stores dated AStudio row, sparse quality flags, and undated snapshot; idempotent retry", async () => {
  const { userId, deviceId, token } = await makeAccount();
  const rows = [datedRow()];
  const quality = [qualityRow()];
  const undated = [undatedRow()];

  const first = await ingestV2({ token, rows, quality, undated });
  assert.equal(first.ok, true);
  assert.equal(first.astudio_undated_rows, 1);
  assert.equal(first.row_quality_rows, 1);

  const hourly = await db.query(
    "SELECT source, model, input_tokens, cached_input_tokens, output_tokens, reasoning_output_tokens, total_tokens, conversations FROM tokentracker_hourly WHERE user_id=$1 AND device_id=$2",
    [userId, deviceId],
  );
  assert.equal(hourly.rows.length, 1);
  assert.equal(Number(hourly.rows[0].total_tokens), 1550);
  assert.equal(Number(hourly.rows[0].reasoning_output_tokens), 100);

  const q = await db.query("SELECT * FROM tokentracker_usage_quality WHERE user_id=$1", [userId]);
  assert.equal(q.rows.length, 1);
  assert.equal(q.rows[0].conversation_count_unknown, true);
  assert.equal(q.rows[0].cost_is_partial, true);

  const u = await db.query("SELECT * FROM tokentracker_astudio_undated WHERE user_id=$1", [userId]);
  assert.equal(u.rows.length, 1);
  assert.equal(Number(u.rows[0].total_tokens), 777);
  assert.equal(u.rows[0].token_split_unknown, true);

  // Same upload replayed: hourly max stays 1550, quality and undated remain single rows.
  const retry = await ingestV2({ token, rows, quality, undated, uploadId: randomUUID() });
  assert.equal(retry.ok, true);
  assert.equal((await db.query("SELECT count(*)::int n FROM tokentracker_usage_quality WHERE user_id=$1", [userId])).rows[0].n, 1);
  assert.equal((await db.query("SELECT count(*)::int n FROM tokentracker_astudio_undated WHERE user_id=$1", [userId])).rows[0].n, 1);

  // Clearing flags removes the sparse row; clearing undated snapshot deletes the snapshot.
  const clear = await ingestV2({
    token,
    rows: [datedRow()],
    quality: [qualityRow({ conversation_count_unknown: false, cost_is_partial: false })],
    undated: [],
    uploadId: randomUUID(),
  });
  assert.equal(clear.ok, true);
  assert.equal((await db.query("SELECT count(*)::int n FROM tokentracker_usage_quality WHERE user_id=$1", [userId])).rows[0].n, 0);
  assert.equal((await db.query("SELECT count(*)::int n FROM tokentracker_astudio_undated WHERE user_id=$1", [userId])).rows[0].n, 0);
});

test("account_quality_payload reads canonical dated flags and only includes undated for all-time", async () => {
  const { userId, deviceId, token } = await makeAccount();
  const uploaded = await ingestV2({
    token,
    rows: [datedRow()],
    quality: [qualityRow()],
    undated: [undatedRow()],
  });
  assert.equal(uploaded.ok, true);

  const call = async (allTime) => {
    const res = await db.query(
      `SELECT account_quality_payload($1::uuid, $2::uuid, $3::timestamptz, $4::timestamptz, 'UTC', 0, $5, $6, $7) AS r`,
      [userId, deviceId, "2026-12-16T00:00:00Z", "2026-12-16T23:59:59Z", "2026-12-16", "2026-12-16", allTime],
    );
    return res.rows[0].r;
  };
  const ranged = await call(false);
  assert.equal(ranged.dated.length, 1);
  assert.equal(ranged.dated[0].source, "astudio");
  assert.equal(ranged.dated[0].model, "claude-sonnet-4");
  assert.equal(Number(ranged.dated[0].conversations), 3);
  assert.equal(ranged.dated[0].conversation_count_unknown, true);
  assert.equal(ranged.dated[0].cost_is_partial, true);
  assert.deepEqual(ranged.undated, [], "undated history must not enter a date-bounded view");

  const allTime = await call(true);
  assert.equal(allTime.dated.length, 1);
  assert.equal(allTime.undated.length, 1);
  assert.equal(allTime.undated[0].model, "total-only-model");
  assert.equal(Number(allTime.undated[0].total_tokens), 777);
  assert.equal(allTime.undated[0].token_split_unknown, true);
  assert.equal(allTime.undated[0].conversation_count_unknown, true);
  assert.equal(allTime.undated[0].cost_is_partial, true);
  assert.equal(allTime.undated[0].date_quality, "unknown");

  // Other users / other devices are isolated by the RPC scope.
  const other = await makeAccount();
  const otherView = await db.query(
    `SELECT account_quality_payload($1::uuid, NULL::uuid, $2::timestamptz, $3::timestamptz, 'UTC', 0, $4, $5, true) AS r`,
    [other.userId, "2026-12-16T00:00:00Z", "2026-12-16T23:59:59Z", "2026-12-16", "2026-12-16"],
  );
  assert.deepEqual(otherView.rows[0].r, { dated: [], undated: [] });
});

test("undated-only v2 batch writes without hourly rows and rejects malformed payloads", async () => {
  const { userId, token } = await makeAccount();
  const only = await ingestV2({ token, undated: [undatedRow()] });
  assert.equal(only.ok, true);
  assert.equal(only.inserted, 0);
  assert.equal(only.astudio_undated_rows, 1);
  assert.equal((await db.query("SELECT count(*)::int n FROM tokentracker_hourly WHERE user_id=$1", [userId])).rows[0].n, 0);
  assert.equal((await db.query("SELECT count(*)::int n FROM tokentracker_astudio_undated WHERE user_id=$1", [userId])).rows[0].n, 1);

  const bad = await ingestV2({ token, undated: [{ ...undatedRow(), total_tokens: -1 }] });
  assert.equal(bad.ok, false);
  assert.equal(bad.code, "cloud_invalid_astudio_undated");

  const empty = await ingestV2({ token });
  assert.equal(empty.ok, false);
  assert.equal(empty.code, "cloud_upload_size_exceeded");
});

test("v2 RPC is privileged-only and legacy 6-arg ingest contract stays intact", async () => {
  const priv = await db.query(`SELECT
    has_function_privilege('anon', 'cloud_ingest_usage_v2(text,text,jsonb,jsonb,text,jsonb,jsonb,jsonb)', 'EXECUTE') AS anon_v2,
    has_function_privilege('authenticated', 'cloud_ingest_usage_v2(text,text,jsonb,jsonb,text,jsonb,jsonb,jsonb)', 'EXECUTE') AS auth_v2,
    has_function_privilege('service_role', 'cloud_ingest_usage_v2(text,text,jsonb,jsonb,text,jsonb,jsonb,jsonb)', 'EXECUTE') AS svc_v2,
    has_function_privilege('authenticated', 'account_quality_payload(uuid,uuid,timestamptz,timestamptz,text,integer,text,text,boolean)', 'EXECUTE') AS auth_quality,
    has_function_privilege('service_role', 'account_quality_payload(uuid,uuid,timestamptz,timestamptz,text,integer,text,text,boolean)', 'EXECUTE') AS svc_quality,
    has_function_privilege('anon', 'cloud_ingest_usage(text,text,jsonb,jsonb,text)', 'EXECUTE') AS anon_legacy`);
  assert.deepEqual({ ...priv.rows[0] }, {
    anon_v2: false,
    auth_v2: false,
    svc_v2: true,
    auth_quality: false,
    svc_quality: true,
    anon_legacy: false,
  });
});
test("reset completion trigger clears only the reset device's AStudio quality and undated rows", async () => {
  const first = await makeAccount();
  const secondToken = `tok-${randomUUID()}`;
  const secondMachine = `machine-${randomUUID()}`;
  const secondIssued = await db.query(
    `SELECT cloud_issue_device_token($1, 'sandbox', $2, 'web', $3, $4::text[], $5, $6, false, NULL) AS r`,
    [first.userId, "Second device", secondMachine, ["Second device"], randomUUID(), secondToken],
  );
  assert.equal(secondIssued.rows[0].r.ok, true);
  assert.equal((await ingestV2({ token: first.token, rows: [datedRow()], quality: [qualityRow()], undated: [undatedRow()] })).ok, true);
  assert.equal((await ingestV2({ token: secondToken, rows: [datedRow()], quality: [qualityRow()], undated: [undatedRow()] })).ok, true);

  await db.query(
    `INSERT INTO tokentracker_cloud_usage_resets(operation_id, user_id, environment, device_id, machine_id, device_ids)
     VALUES($1, $2, 'sandbox', $3, $4, ARRAY[$3]::uuid[])`,
    [randomUUID(), first.userId, first.deviceId, first.machineId],
  );
  const remaining = await db.query(
    `SELECT
       (SELECT count(*)::int FROM tokentracker_usage_quality WHERE user_id=$1 AND device_id=$2) AS q_first,
       (SELECT count(*)::int FROM tokentracker_astudio_undated WHERE user_id=$1 AND device_id=$2) AS u_first,
       (SELECT count(*)::int FROM tokentracker_usage_quality WHERE user_id=$1 AND device_id=$3) AS q_second,
       (SELECT count(*)::int FROM tokentracker_astudio_undated WHERE user_id=$1 AND device_id=$3) AS u_second`,
    [first.userId, first.deviceId, secondIssued.rows[0].r.device_id],
  );
  assert.deepEqual({ ...remaining.rows[0] }, { q_first: 0, u_first: 0, q_second: 1, u_second: 1 });
});
