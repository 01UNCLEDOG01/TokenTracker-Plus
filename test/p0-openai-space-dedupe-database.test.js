"use strict";

/**
 * TT-OAI-V5 P0 (2026-12-21): OpenAI official-supplement space dedupe — cloud ingest.
 *
 * The official supplement is ACCOUNT/SPACE-level official usage (one ChatGPT
 * workspace daily bucket). Before this rule every device bound to a workspace
 * uploaded its own residual (official_day − its own overlap), so two devices on
 * the same workspace summed into official counted twice while neither residual
 * deducted the other device's overlap.
 *
 * manifest step 55 adds the space fingerprint + ledger operands to
 * tokentracker_hourly and makes cloud_ingest_usage recompute
 *     supplement = GREATEST(0, official_day − Σ_devices overlap)
 * once per (space, hour, model): the uploading device keeps the amount, every
 * other device copy of the same space-day is zeroed (metadata kept), distinct
 * spaces are never merged and legacy rows without a fingerprint are untouched.
 *
 * Runs the real generated install ledger in PGlite.
 */

const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { test, before, after } = require("node:test");
const { PGlite } = require("@electric-sql/pglite");
const { buildSupabaseMigrationSql } = require("../scripts/supabase/build-migrations.cjs");

const SPACE_A = "cfbe4dbca6a2e64c";
const SPACE_B = "e0c821ed82ddfbc1";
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

async function makeAccount() {
  const userId = randomUUID();
  await db.query("INSERT INTO auth.users(id) VALUES($1)", [userId]);
  return userId;
}

async function issueDevice(userId) {
  const tokenHash = `tok-${randomUUID()}`;
  const label = `P0 device ${randomUUID().slice(0, 8)}`;
  const issued = await db.query(
    "SELECT cloud_issue_device_token($1, 'sandbox', $2, 'web', $3, $4::text[], $5, $6, false, NULL) AS r",
    [userId, label, `machine-${randomUUID()}`, [label], randomUUID(), tokenHash],
  );
  assert.equal(issued.rows[0].r.ok, true, JSON.stringify(issued.rows[0].r));
  return { tokenHash, deviceId: issued.rows[0].r.device_id };
}

function openAiRow({ day = "2026-12-18", tokens, cost, space = null, official = null, overlap = 0 }) {
  return {
    hour_start: `${day}T00:00:00Z`,
    source: "openai",
    model: "OpenAI",
    input_tokens: tokens,
    cached_input_tokens: 0,
    cache_creation_input_tokens: 0,
    output_tokens: 0,
    reasoning_output_tokens: 0,
    total_tokens: tokens,
    billable_total_tokens: tokens,
    total_cost_usd: cost,
    conversations: 0,
    ...(space ? {
      official_space_hash: space,
      official_day_tokens: official,
      official_overlap_tokens: overlap,
    } : {}),
  };
}

async function ingest(tokenHash, rows) {
  const res = await db.query(
    "SELECT public.cloud_ingest_usage($1, 'sandbox', $2::jsonb, '[]'::jsonb, NULL) AS r",
    [tokenHash, JSON.stringify(rows)],
  );
  assert.equal(res.rows[0].r.ok, true, JSON.stringify(res.rows[0].r));
  return res.rows[0].r;
}

async function openAiState(userId) {
  const res = await db.query(
    `SELECT device_id, total_tokens::bigint AS total_tokens, total_cost_usd::numeric AS total_cost_usd,
            official_space_hash, official_day_tokens::bigint AS official_day_tokens,
            official_overlap_tokens::bigint AS official_overlap_tokens
       FROM public.tokentracker_hourly
      WHERE user_id=$1 AND source='openai' AND hour_start='2026-12-18T00:00:00Z'
      ORDER BY device_id`,
    [userId],
  );
  return res.rows;
}

const sumTokens = (rows) => rows.reduce((s, r) => s + Number(r.total_tokens), 0);
const sumCost = (rows) => rows.reduce((s, r) => s + Number(r.total_cost_usd), 0);

test("two devices on the SAME space: official counted once, both overlaps deducted once", async () => {
  const userId = await makeAccount();
  const a = await issueDevice(userId);
  const b = await issueDevice(userId);

  // Device A: official 1000 − its overlap 200 = 800
  await ingest(a.tokenHash, [openAiRow({ tokens: 800, cost: 8, space: SPACE_A, official: 1000, overlap: 200 })]);
  let rows = await openAiState(userId);
  assert.equal(sumTokens(rows), 800);

  // Device B (same workspace, same day): official 1000 − its overlap 100 = 900 locally
  await ingest(b.tokenHash, [openAiRow({ tokens: 900, cost: 9, space: SPACE_A, official: 1000, overlap: 100 })]);
  rows = await openAiState(userId);
  // Cloud truth: 1000 − (200 + 100) = 700, carried by exactly one row.
  assert.equal(sumTokens(rows), 700, "official supplement counted once for the space (not 800+900)");
  assert.equal(rows.length, 2, "both device rows exist; the non-owner copy is zeroed, not deleted");
  const owner = rows.find((r) => r.device_id === b.deviceId);
  const superseded = rows.find((r) => r.device_id === a.deviceId);
  assert.equal(Number(owner.total_tokens), 700);
  assert.equal(Number(superseded.total_tokens), 0);
  // Cost follows the token ratio: 17 × 700/1700 = 7.
  assert.equal(sumCost(rows), 7);
  // Metadata survives on the zeroed row so a third device can still sum overlaps.
  assert.equal(superseded.official_space_hash, SPACE_A);
  assert.equal(Number(superseded.official_overlap_tokens), 200);
  assert.equal(ownersOf(rows, SPACE_A).length, 2);
});

function ownersOf(rows, space) {
  return rows.filter((r) => r.official_space_hash === space);
}

test("a third device on the same space keeps the formula: official − Σ all three overlaps", async () => {
  const userId = await makeAccount();
  const a = await issueDevice(userId);
  const b = await issueDevice(userId);
  const c = await issueDevice(userId);
  await ingest(a.tokenHash, [openAiRow({ tokens: 800, cost: 8, space: SPACE_A, official: 1000, overlap: 200 })]);
  await ingest(b.tokenHash, [openAiRow({ tokens: 900, cost: 9, space: SPACE_A, official: 1000, overlap: 100 })]);
  await ingest(c.tokenHash, [openAiRow({ tokens: 950, cost: 9.5, space: SPACE_A, official: 1000, overlap: 50 })]);
  const rows = await openAiState(userId);
  assert.equal(sumTokens(rows), 650, "1000 − (200+100+50)");
  assert.equal(1, rows.filter((r) => Number(r.total_tokens) > 0).length, "exactly one row owns the supplement");
});

test("different spaces (personal Plus vs Business Team) are never merged or deduped", async () => {
  const userId = await makeAccount();
  const a = await issueDevice(userId);
  const b = await issueDevice(userId);
  await ingest(a.tokenHash, [openAiRow({ tokens: 800, cost: 8, space: SPACE_A, official: 1000, overlap: 200 })]);
  await ingest(b.tokenHash, [openAiRow({ tokens: 500, cost: 5, space: SPACE_B, official: 500, overlap: 0 })]);
  const rows = await openAiState(userId);
  assert.equal(rows.length, 2);
  assert.equal(sumTokens(rows), 1300, "two independent workspaces keep their own official numbers");
  assert.equal(rows.find((r) => r.device_id === a.deviceId).official_space_hash, SPACE_A);
  assert.equal(rows.find((r) => r.device_id === b.deviceId).official_space_hash, SPACE_B);
});

test("repeat sync of a revised snapshot replaces the space value instead of stacking", async () => {
  const userId = await makeAccount();
  const a = await issueDevice(userId);
  await ingest(a.tokenHash, [openAiRow({ tokens: 800, cost: 8, space: SPACE_A, official: 1000, overlap: 100 })]);
  await ingest(a.tokenHash, [openAiRow({ tokens: 900, cost: 9, space: SPACE_A, official: 1000, overlap: 100 })]);
  let rows = await openAiState(userId);
  assert.equal(rows.length, 1, "same device + day stays one row");
  assert.equal(Number(rows[0].total_tokens), 900);

  // Official day grows: 1200 − 100 = 1100; cost scales with the single row (ratio 1).
  await ingest(a.tokenHash, [openAiRow({ tokens: 1100, cost: 11, space: SPACE_A, official: 1200, overlap: 100 })]);
  rows = await openAiState(userId);
  assert.equal(Number(rows[0].total_tokens), 1100);
  assert.equal(Number(rows[0].total_cost_usd), 11);
});

test("a day whose local overlap now exceeds official becomes 0 and stays 0", async () => {
  const userId = await makeAccount();
  const a = await issueDevice(userId);
  await ingest(a.tokenHash, [openAiRow({ tokens: 500, cost: 5, space: SPACE_A, official: 600, overlap: 100 })]);
  // Tombstone emitted when the day disappears from the supplement.
  await ingest(a.tokenHash, [openAiRow({ tokens: 0, cost: 0, space: SPACE_A, official: 0, overlap: 0 })]);
  const rows = await openAiState(userId);
  assert.equal(sumTokens(rows), 0);
  assert.equal(sumCost(rows), 0);
});

test("legacy rows without a space fingerprint are left untouched (no value-based dedupe)", async () => {
  const userId = await makeAccount();
  const a = await issueDevice(userId);
  const b = await issueDevice(userId);
  // Pre-upgrade row: same day, same tokens/cost, no fingerprint.
  await ingest(a.tokenHash, [openAiRow({ tokens: 800, cost: 8 })]);
  let rows = await openAiState(userId);
  assert.equal(sumTokens(rows), 800);
  assert.equal(rows[0].official_space_hash, null);

  // A space-aware row on another device must not zero the legacy row: the
  // legacy row cannot be attributed to a space without guessing from values.
  await ingest(b.tokenHash, [openAiRow({ tokens: 500, cost: 5, space: SPACE_B, official: 500, overlap: 0 })]);
  rows = await openAiState(userId);
  const legacy = rows.find((r) => r.device_id === a.deviceId);
  assert.equal(Number(legacy.total_tokens), 800, "legacy row untouched");
  assert.equal(rows.find((r) => r.device_id === b.deviceId).official_space_hash, SPACE_B);
});