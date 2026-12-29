"use strict";

// Codex records a Priority (Fast) subset on its hourly rows, and local pricing
// charges that subset a published multiplier. Before this change the cloud
// dropped those columns at ingest, so every account view re-priced the same
// tokens at Standard and showed half the local total (owner report
// 2026-12-28: $206.09 local vs $103.05 account for identical gpt-6.3-astra
// tokens). These cases pin the whole chain: ingest keeps the subset, every
// rollup carries it, and a legacy payload still lands as zeros.

const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { test, before, after } = require("node:test");
const { PGlite } = require("@electric-sql/pglite");
const { buildSupabaseMigrationSql } = require("../scripts/supabase/build-migrations.cjs");
const { steps } = require("../scripts/self-host/manifest.cjs");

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
  await db.exec(buildSupabaseMigrationSql());
});

after(async () => {
  await db?.close();
});

test("the Priority migration is a registered self-host step", () => {
  assert.ok(steps().some((step) => step.id === "61-codex-priority-cloud-cost"));
});

async function makeAccount() {
  const userId = randomUUID();
  await db.query("INSERT INTO auth.users(id) VALUES($1)", [userId]);
  const token = `tok-${randomUUID()}`;
  const issued = await db.query(
    `SELECT cloud_issue_device_token($1, 'sandbox', $2, 'web', $3, $4::text[], $5, $6, false, NULL) AS r`,
    [userId, "Codex priority device", `machine-${randomUUID()}`, ["Codex priority device"], randomUUID(), token],
  );
  assert.equal(issued.rows[0].r.ok, true);
  return { userId, deviceId: issued.rows[0].r.device_id, token };
}

function codexRow(overrides = {}) {
  return {
    hour_start: "2026-12-28T02:00:00Z",
    source: "codex",
    model: "gpt-6.3-astra",
    input_tokens: 1_000,
    cached_input_tokens: 200_000,
    cache_creation_input_tokens: 0,
    output_tokens: 4_000,
    reasoning_output_tokens: 1_000,
    total_tokens: 205_000,
    billable_total_tokens: 205_000,
    total_cost_usd: 0,
    conversations: 1,
    ...overrides,
  };
}

async function ingestV2({ token, rows, uploadId = randomUUID() }) {
  const result = await db.query(
    `SELECT cloud_ingest_usage_v2($1, 'sandbox', $2::jsonb, '[]'::jsonb, $3, NULL, NULL, NULL) AS r`,
    [token, JSON.stringify(rows), uploadId],
  );
  return result.rows[0].r;
}

async function priorityColumns(userId, deviceId) {
  const result = await db.query(
    `SELECT priority_input_tokens, priority_cached_input_tokens,
            priority_cache_creation_input_tokens, priority_output_tokens,
            priority_reasoning_output_tokens
       FROM tokentracker_hourly WHERE user_id=$1 AND device_id=$2`,
    [userId, deviceId],
  );
  return result.rows;
}

async function wire(name, userId, deviceId) {
  const result = await db.query(
    `SELECT ${name}($1,$2,$3::timestamptz,$4::timestamptz,'Asia/Shanghai',480,'2026-12-28','2026-12-28') AS r`,
    [userId, deviceId, "2026-12-27T16:00:00Z", "2026-12-28T16:00:00Z"],
  );
  return result.rows[0].r;
}

const PRIORITY = {
  priority_input_tokens: 1_000,
  priority_cached_input_tokens: 160_000,
  priority_cache_creation_input_tokens: 0,
  priority_output_tokens: 4_000,
  priority_reasoning_output_tokens: 1_000,
};

test("ingest keeps the Codex Priority subset on the hourly row", async () => {
  const { userId, deviceId, token } = await makeAccount();
  const result = await ingestV2({ token, rows: [codexRow(PRIORITY)] });
  assert.equal(result.ok, true);
  assert.deepEqual(
    { ...(await priorityColumns(userId, deviceId))[0] },
    {
      priority_input_tokens: 1000,
      priority_cached_input_tokens: 160000,
      priority_cache_creation_input_tokens: 0,
      priority_output_tokens: 4000,
      priority_reasoning_output_tokens: 1000,
    },
  );
});

test("a legacy payload without Priority columns still ingests as Standard", async () => {
  const { userId, deviceId, token } = await makeAccount();
  const result = await ingestV2({ token, rows: [codexRow()] });
  assert.equal(result.ok, true);
  assert.deepEqual(
    { ...(await priorityColumns(userId, deviceId))[0] },
    {
      priority_input_tokens: 0,
      priority_cached_input_tokens: 0,
      priority_cache_creation_input_tokens: 0,
      priority_output_tokens: 0,
      priority_reasoning_output_tokens: 0,
    },
  );
});

test("every account wire carries the Priority slots for the same row", async () => {
  const { userId, deviceId, token } = await makeAccount();
  assert.equal((await ingestV2({ token, rows: [codexRow(PRIORITY)] })).ok, true);

  const summary = await wire("account_summary_wire", userId, deviceId);
  // The wire picks the smaller of the dictionary form and the raw compact
  // object; a one-row fixture stays raw, where the dim is
  // [source, model, tier, input, output, cache_read, cache_write, reasoning,
  //  cache_observed, pi, pcr, pcw, po, pr].
  assert.equal(summary.cost_dims.length, 1, "summary cost dim exists");
  assert.deepEqual(summary.cost_dims[0].slice(9, 14), [1000, 160000, 0, 4000, 1000]);

  const daily = await wire("account_daily_wire", userId, deviceId);
  const dailyDim = daily.cost_dims.find((dim) => dim[0] === "2026-12-28");
  assert.ok(dailyDim, "daily cost dim exists");
  assert.deepEqual(dailyDim.slice(10, 15), [1000, 160000, 0, 4000, 1000]);

  const breakdown = await wire("account_model_breakdown_wire", userId, deviceId);
  // Small results keep the legacy flat array instead of the dictionary wire.
  const breakdownDims = Array.isArray(breakdown) ? breakdown : breakdown.dims;
  assert.equal(breakdownDims.length, 1, "model breakdown dim exists");
  assert.deepEqual(
    breakdownDims[0].slice(-5).map(Number),
    [1000, 160000, 0, 4000, 1000],
  );
});

test("a Priority subset that exceeds its base tokens is rejected fail-closed", async () => {
  const { userId, deviceId, token } = await makeAccount();
  const bad = codexRow({ ...PRIORITY, priority_cached_input_tokens: 999_999 });
  const result = await ingestV2({ token, rows: [bad] });
  assert.equal(result.ok, false);
  assert.equal(result.code, "cloud_invalid_priority_usage");
  assert.equal((await priorityColumns(userId, deviceId)).length, 0, "no row is written for a bad subset");
});

test("Priority columns are backfilled to zero for rows that predate the migration", async () => {
  const { userId, deviceId } = await makeAccount();
  const hour = "2026-12-27T02:00:00Z";
  // Simulate a pre-migration row by writing only the legacy columns.
  await db.query(
    `INSERT INTO tokentracker_hourly
       (user_id, device_id, hour_start, source, model, input_tokens, cached_input_tokens,
        cache_creation_input_tokens, output_tokens, reasoning_output_tokens, total_tokens,
        billable_total_tokens, total_cost_usd, conversations)
     VALUES ($1,$2,$3,'codex','gpt-6.3-astra',10,20,0,30,5,65,65,0,1)`,
    [userId, deviceId, hour],
  );
  const [row] = await priorityColumns(userId, deviceId);
  assert.deepEqual(
    { ...row },
    {
      priority_input_tokens: 0,
      priority_cached_input_tokens: 0,
      priority_cache_creation_input_tokens: 0,
      priority_output_tokens: 0,
      priority_reasoning_output_tokens: 0,
    },
  );
});

test("ingest never grants the Priority columns to anonymous callers", async () => {
  const result = await db.query(
    `SELECT has_table_privilege('anon', 'public.tokentracker_hourly', 'SELECT') AS anon_tbl,
            has_table_privilege('authenticated', 'public.tokentracker_hourly', 'SELECT') AS auth_tbl,
            has_function_privilege('anon', 'public.cloud_ingest_usage_v2(text,text,jsonb,jsonb,text,jsonb,jsonb,jsonb)', 'EXECUTE') AS anon_v2,
            has_function_privilege('authenticated', 'public.cloud_ingest_usage_v2(text,text,jsonb,jsonb,text,jsonb,jsonb,jsonb)', 'EXECUTE') AS auth_v2`,
  );
  assert.equal(result.rows[0].anon_tbl, false);
  assert.equal(result.rows[0].auth_tbl, false);
  assert.equal(result.rows[0].anon_v2, false);
  assert.equal(result.rows[0].auth_v2, false);
});

test("a later payload without Priority keys never erases a stored subset", async () => {
  // An older client (or a queue row parsed before the subset existed) re-sends
  // the same hour with no priority_* keys at all. That must leave the stored
  // subset alone, otherwise every mixed-version device would silently reset the
  // account back to Standard.
  const { userId, deviceId, token } = await makeAccount();
  assert.equal((await ingestV2({ token, rows: [codexRow(PRIORITY)] })).ok, true);
  assert.equal((await ingestV2({ token, rows: [codexRow()] })).ok, true);
  assert.deepEqual(
    { ...(await priorityColumns(userId, deviceId))[0] },
    {
      priority_input_tokens: 1000,
      priority_cached_input_tokens: 160000,
      priority_cache_creation_input_tokens: 0,
      priority_output_tokens: 4000,
      priority_reasoning_output_tokens: 1000,
    },
  );
});

test("a reported zero still overwrites, so a real downward correction lands", async () => {
  const { userId, deviceId, token } = await makeAccount();
  assert.equal((await ingestV2({ token, rows: [codexRow(PRIORITY)] })).ok, true);
  assert.equal((await ingestV2({ token, rows: [codexRow({ ...PRIORITY, priority_cached_input_tokens: 0, priority_reasoning_output_tokens: 0 })] })).ok, true);
  const [row] = await priorityColumns(userId, deviceId);
  assert.equal(row.priority_cached_input_tokens, 0, "an explicit zero replaces the stored subset");
  assert.equal(row.priority_reasoning_output_tokens, 0);
  assert.equal(row.priority_input_tokens, 1000, "untouched keys keep their value");
});

test("a Priority reasoning subset larger than the output tokens is rejected", async () => {
  const { userId, deviceId, token } = await makeAccount();
  const result = await ingestV2({ token, rows: [codexRow({ ...PRIORITY, priority_reasoning_output_tokens: 9_999 })] });
  assert.equal(result.ok, false);
  assert.equal(result.code, "cloud_invalid_priority_usage");
  assert.equal(result.status, 400);
  assert.equal((await priorityColumns(userId, deviceId)).length, 0, "a rejected batch writes nothing");
});

test("the Priority migration step can be re-run without failing on its constraints", async () => {
  const step = steps().find((entry) => entry.id === "61-codex-priority-cloud-cost");
  assert.ok(step, "step 61 is registered");
  // This fixture builds the frozen init only, so the installer role the step
  // grants to has to exist before the step can be replayed.
  await db.exec(`DO $role$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'project_admin') THEN
      CREATE ROLE project_admin;
    END IF;
  END $role$;`);
  await db.exec(step.sql);
  await db.exec(step.sql);
});
