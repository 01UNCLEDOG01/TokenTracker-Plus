"use strict";

/**
 * TT-OAI-V5 R3 W03-A/B/C (2026-12-21): OpenAI official-supplement space/day
 * ledger semantics — real PGlite execution of the generated install ledger.
 *
 * Semantics under test:
 *   - official bucket is SPACE-DAY level, authenticated by the newest ACTIVE
 *     snapshot (observed_at), never by a tombstone;
 *   - per-device record state: active | tombstone (revokes that device only);
 *   - NULL official bucket (unknown), explicit 0 (withdrawn/zero) and tombstone
 *     are distinct;
 *   - recompute is per (space, UTC day), not per (hour, model);
 *   - the primary key carries official_space_hash: one device can hold two
 *     workspaces on one day without overwriting one another;
 *   - cost = round(space_supplement * authoritative_rate_per_million / 1e6, 6),
 *     no old-cost scaling/cap heuristic;
 *   - different TokenTracker accounts, different spaces and legacy rows without
 *     a fingerprint are never merged.
 */

const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { test, before, after } = require("node:test");
const { PGlite } = require("@electric-sql/pglite");
const { buildSupabaseMigrationSql } = require("../scripts/supabase/build-migrations.cjs");

const SPACE_A = "cfbe4dbca6a2e64c";
const SPACE_B = "e0c821ed82ddfbc1";
const RATE = 10000; // $10 / 1M tokens → readable costs
const OBS = "2026-12-21T10:00:00.000Z";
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

function openAiRow({
  day = "2026-12-18",
  hour = `${day}T00:00:00Z`,
  tokens = 0,
  cost = 0,
  space = null,
  official = null,
  overlap = 0,
  rate = RATE,
  observedAt = OBS,
  state = "active",
  source = "openai",
  model = "OpenAI",
} = {}) {
  return {
    hour_start: hour,
    source,
    model,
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
      official_record_state: state,
      official_rate_usd_per_million: rate,
      official_observed_at: observedAt,
    } : {}),
  };
}

function tombstoneRow({ day = "2026-12-18", space, observedAt = "2026-12-21T15:00:00.000Z" }) {
  return openAiRow({ day, space, state: "tombstone", official: null, overlap: null, rate: null, observedAt });
}

async function ingest(tokenHash, rows) {
  const res = await db.query(
    "SELECT public.cloud_ingest_usage($1, 'sandbox', $2::jsonb, '[]'::jsonb, NULL) AS r",
    [tokenHash, JSON.stringify(rows)],
  );
  assert.equal(res.rows[0].r.ok, true, JSON.stringify(res.rows[0].r));
  return res.rows[0].r;
}

async function openAiState(userId, day = "2026-12-18") {
  const res = await db.query(
    `SELECT device_id, total_tokens::bigint AS total_tokens, input_tokens::bigint AS input_tokens,
            total_cost_usd::numeric AS total_cost_usd,
            official_space_hash, official_day_tokens::bigint AS official_day_tokens,
            official_overlap_tokens::bigint AS official_overlap_tokens,
            official_record_state, official_rate_usd_per_million, hour_start, model
       FROM public.tokentracker_hourly
      WHERE user_id=$1 AND lower(btrim(source))='openai'
        AND hour_start >= $2::date AND hour_start < $2::date + interval '1 day'
      ORDER BY official_space_hash, device_id, hour_start, model`,
    [userId, day],
  );
  return res.rows;
}

const sumTokens = (rows) => rows.reduce((s, r) => s + Number(r.total_tokens), 0);
const sumCost = (rows) => rows.reduce((s, r) => s + Number(r.total_cost_usd), 0);
const byDevice = (rows, id) => rows.find((r) => r.device_id === id);

test("two devices on the SAME space: official counted once, both overlaps deducted once, cost from authoritative rate", async () => {
  const userId = await makeAccount();
  const a = await issueDevice(userId);
  const b = await issueDevice(userId);

  await ingest(a.tokenHash, [openAiRow({ tokens: 800, cost: 8, space: SPACE_A, official: 1000, overlap: 200 })]);
  assert.equal(sumTokens(await openAiState(userId)), 800);

  await ingest(b.tokenHash, [openAiRow({ tokens: 900, cost: 9, space: SPACE_A, official: 1000, overlap: 100 })]);
  const rows = await openAiState(userId);
  assert.equal(sumTokens(rows), 700, "1000 − (200 + 100), counted once");
  assert.equal(rows.length, 2);
  // Keeper = larger overlap device (A); cost = 700 * 10000 / 1e6 = 7 (linear rate, NOT old cost scaling).
  assert.equal(sumCost(rows), 7);
  assert.equal(Number(byDevice(rows, a.deviceId).total_tokens), 700);
  assert.equal(Number(byDevice(rows, b.deviceId).total_tokens), 0);
  assert.equal(byDevice(rows, b.deviceId).official_space_hash, SPACE_A);
  assert.equal(Number(byDevice(rows, b.deviceId).official_overlap_tokens), 100, "zeroed row keeps its operand");
});

test("P0 2027-01-02: the official supplement's total is never stored as input_tokens", async () => {
  const userId = await makeAccount();
  const a = await issueDevice(userId);
  // Both active and operand rows carry total_tokens only; the synthetic input
  // simulates an up-level client that still sent the old all-input shape.
  await ingest(a.tokenHash, [openAiRow({ tokens: 800, cost: 8, space: SPACE_A, official: 1000, overlap: 200 })]);
  const rows = await openAiState(userId);
  assert.equal(sumTokens(rows), 800);
  for (const row of rows) {
    assert.equal(Number(row.input_tokens), 0, "unknown split must not be reported as ordinary input");
    assert.equal(Number(row.total_tokens), 800, "the real total survives");
  }
  // A full-overlap day (supplement 0) also stores no input tokens.
  await ingest(a.tokenHash, [openAiRow({ day: "2026-12-19", tokens: 0, cost: 0, space: SPACE_A, official: 500, overlap: 500 })]);
  const operand = await openAiState(userId, "2026-12-19");
  assert.equal(operand.length, 1);
  assert.equal(Number(operand[0].input_tokens), 0);
});

test("third device keeps official − Σ all overlaps and still exactly one owner", async () => {
  const userId = await makeAccount();
  const a = await issueDevice(userId);
  const b = await issueDevice(userId);
  const c = await issueDevice(userId);
  await ingest(a.tokenHash, [openAiRow({ tokens: 800, cost: 8, space: SPACE_A, official: 1000, overlap: 200 })]);
  await ingest(b.tokenHash, [openAiRow({ tokens: 900, cost: 9, space: SPACE_A, official: 1000, overlap: 100 })]);
  await ingest(c.tokenHash, [openAiRow({ tokens: 950, cost: 9.5, space: SPACE_A, official: 1000, overlap: 50 })]);
  const rows = await openAiState(userId);
  assert.equal(sumTokens(rows), 650);
  assert.equal(rows.filter((r) => Number(r.total_tokens) > 0).length, 1);
  assert.equal(Number(byDevice(rows, a.deviceId).total_tokens), 650);
});

test("different spaces are independent; one device bound to TWO spaces same day owns two rows", async () => {
  const userId = await makeAccount();
  const a = await issueDevice(userId);
  await ingest(a.tokenHash, [
    openAiRow({ tokens: 800, cost: 8, space: SPACE_A, official: 1000, overlap: 200 }),
    openAiRow({ tokens: 500, cost: 5, space: SPACE_B, official: 500, overlap: 0 }),
  ]);
  let rows = await openAiState(userId);
  assert.equal(rows.length, 2, "PK includes official_space_hash: no overwrite");
  assert.equal(sumTokens(rows), 1300);
  assert.equal(sumCost(rows), 13);
  const b = await issueDevice(userId);
  await ingest(b.tokenHash, [openAiRow({ tokens: 400, cost: 4, space: SPACE_B, official: 500, overlap: 100 })]);
  rows = await openAiState(userId);
  const spaceA = rows.filter((r) => r.official_space_hash === SPACE_A);
  const spaceB = rows.filter((r) => r.official_space_hash === SPACE_B);
  assert.equal(sumTokens(spaceA), 800);
  // 500 − (0 + 100) = 400, owned by B (larger overlap).
  assert.equal(sumTokens(spaceB), 400);
  assert.equal(sumTokens(rows), 1200);
});

test("W03-A: tombstone revokes THIS DEVICE only — remaining device keeps official − its overlap", async () => {
  const userId = await makeAccount();
  const a = await issueDevice(userId);
  const b = await issueDevice(userId);
  await ingest(a.tokenHash, [openAiRow({ tokens: 800, cost: 8, space: SPACE_A, official: 1000, overlap: 200 })]);
  await ingest(b.tokenHash, [openAiRow({ tokens: 900, cost: 9, space: SPACE_A, official: 1000, overlap: 100 })]);
  // B revokes its record (e.g. signed out of this workspace): 1000 − 200 = 800.
  await ingest(b.tokenHash, [tombstoneRow({ space: SPACE_A })]);
  const rows = await openAiState(userId);
  assert.equal(sumTokens(rows), 800, "tombstone must not resurrect old residual nor zero the space");
  assert.equal(Number(byDevice(rows, a.deviceId).total_tokens), 800);
  assert.equal(Number(byDevice(rows, b.deviceId).total_tokens), 0);
  assert.equal(byDevice(rows, b.deviceId).official_record_state, "tombstone");
  assert.equal(byDevice(rows, b.deviceId).official_day_tokens, null);
  assert.equal(byDevice(rows, b.deviceId).official_overlap_tokens, null);
});

test("W03-A: withdrawn positive day stays 0 (tombstone is not an official claim)", async () => {
  const userId = await makeAccount();
  const a = await issueDevice(userId);
  await ingest(a.tokenHash, [openAiRow({ tokens: 800, cost: 8, space: SPACE_A, official: 1000, overlap: 200 })]);
  await ingest(a.tokenHash, [tombstoneRow({ space: SPACE_A })]);
  const rows = await openAiState(userId);
  assert.equal(sumTokens(rows), 0);
  assert.equal(sumCost(rows), 0);
  assert.equal(rows[0].official_record_state, "tombstone");
});

test("W03-A/B: explicit zero official bucket withdraws; NULL bucket is unknown and cannot zero a valid day", async () => {
  const userId = await makeAccount();
  const a = await issueDevice(userId);
  await ingest(a.tokenHash, [openAiRow({ tokens: 800, cost: 8, space: SPACE_A, official: 1000, overlap: 200, observedAt: "2026-12-21T10:00:00Z" })]);
  // Explicit zero with newer observation → withdrawn → 0.
  await ingest(a.tokenHash, [openAiRow({ tokens: 0, cost: 0, space: SPACE_A, official: 0, overlap: 200, observedAt: "2026-12-21T11:00:00Z" })]);
  let rows = await openAiState(userId);
  assert.equal(sumTokens(rows), 0);
  assert.equal(Number(rows[0].official_day_tokens), 0);
  // NULL bucket (unknown) with even newer timestamp carries no authority.
  await ingest(a.tokenHash, [openAiRow({ tokens: 0, cost: 0, space: SPACE_A, official: null, overlap: 200, observedAt: "2026-12-21T12:00:00Z" })]);
  rows = await openAiState(userId);
  assert.equal(sumTokens(rows), 0, "NULL bucket does not override the explicit 0 authority");
  assert.equal(rows[0].official_day_tokens, null);
});

test("W03-A/C: newest observed_at wins across devices; stale reconnect cannot revert a revision; cost is linear not capped", async () => {
  const userId = await makeAccount();
  const a = await issueDevice(userId);
  const b = await issueDevice(userId);
  await ingest(a.tokenHash, [openAiRow({ tokens: 800, cost: 8, space: SPACE_A, official: 1000, overlap: 200, observedAt: "2026-12-21T10:00:00Z", rate: 10000 })]);
  // Revision up: official 3000 observed 11:00, rate 500 → supp = 3000 − (200+100) = 2700, cost = 2700*500/1e6 = 1.35
  await ingest(b.tokenHash, [openAiRow({ tokens: 2900, cost: 1.45, space: SPACE_A, official: 3000, overlap: 100, observedAt: "2026-12-21T11:00:00Z", rate: 500 })]);
  let rows = await openAiState(userId);
  assert.equal(sumTokens(rows), 2700);
  assert.equal(sumCost(rows), 1.35, "cost follows revised space supplement × authoritative rate; not capped by old $8");
  // A reconnects with stale snapshot (10:00, official 1000): must NOT revert the 11:00 revision.
  await ingest(a.tokenHash, [openAiRow({ tokens: 800, cost: 8, space: SPACE_A, official: 1000, overlap: 200, observedAt: "2026-12-21T10:00:00Z", rate: 10000 })]);
  rows = await openAiState(userId);
  assert.equal(sumTokens(rows), 2700, "stale observed_at cannot override newer official bucket");
  assert.equal(sumCost(rows), 1.35);
});

test("W03-B: same space-day written under two hours/models is recomputed ONCE per day, never per hour/model", async () => {
  const userId = await makeAccount();
  const a = await issueDevice(userId);
  const b = await issueDevice(userId);
  await ingest(a.tokenHash, [openAiRow({ hour: "2026-12-18T05:00:00Z", tokens: 300, cost: 3, space: SPACE_A, official: 1000, overlap: 200 })]);
  await ingest(b.tokenHash, [openAiRow({ hour: "2026-12-18T09:00:00Z", model: "openai-legacy", tokens: 400, cost: 4, space: SPACE_A, official: 1000, overlap: 100 })]);
  const rows = await openAiState(userId);
  assert.equal(rows.length, 2);
  assert.equal(sumTokens(rows), 700, "1000 − 300 once for the UTC day, not 700 twice");
  assert.equal(sumCost(rows), 7);
});

test("R3/W03-B: duplicate rows inside one batch pick newest observed_at (tie: later ordinal), never MAX-token or active-beats-tombstone", async () => {
  const userId = await makeAccount();
  const a = await issueDevice(userId);
  // Case 1: downward revision with newer observed_at wins over larger stale row.
  await ingest(a.tokenHash, [
    openAiRow({ tokens: 800, cost: 8, space: ` ${SPACE_A} `, official: 1000, overlap: 200, source: " OpenAI ", observedAt: "2026-12-21T10:00:00Z" }),
    openAiRow({ tokens: 100, cost: 1, space: SPACE_A.toUpperCase(), official: 200, overlap: 100, observedAt: "2026-12-21T11:00:00Z" }),
  ]);
  let rows = await openAiState(userId);
  assert.equal(rows.length, 1, "same normalized key dedupes inside one batch");
  assert.equal(rows[0].official_space_hash, SPACE_A.toLowerCase());
  assert.equal(rows[0].official_record_state, "active");
  assert.equal(sumTokens(rows), 100, "downward revision must NOT be dropped by MAX total_tokens");
  assert.equal(Number(rows[0].official_overlap_tokens), 100);

  // Case 2: newer tombstone in same batch beats older active row.
  await ingest(a.tokenHash, [
    openAiRow({ tokens: 800, cost: 8, space: SPACE_A, official: 1000, overlap: 200, observedAt: "2026-12-21T12:00:00Z" }),
    openAiRow({ day: "2026-12-18", space: SPACE_A, state: "tombstone", official: null, overlap: null, rate: null, observedAt: "2026-12-21T13:00:00Z" }),
  ]);
  rows = await openAiState(userId);
  assert.equal(rows[0].official_record_state, "tombstone", "newer tombstone must beat older active row in same batch");
  assert.equal(sumTokens(rows), 0);

  // Case 3: older active row arriving in a later batch MUST NOT overwrite newer tombstone.
  await ingest(a.tokenHash, [
    openAiRow({ tokens: 999, cost: 9.99, space: SPACE_A, official: 1200, overlap: 200, observedAt: "2026-12-21T12:30:00Z" }),
  ]);
  rows = await openAiState(userId);
  assert.equal(rows[0].official_record_state, "tombstone", "older active must NOT overwrite newer tombstone across batches");
  assert.equal(sumTokens(rows), 0);
});

test("R3: environment isolation keeps sandbox and live OpenAI recomputes separate", async () => {
  const userId = await makeAccount();
  const liveDev = await issueDevice(userId);
  const sandboxDev = await issueDevice(userId);
  // Register liveDev under 'live' environment (sandboxDev is already under 'sandbox').
  await db.query(
    `INSERT INTO public.tokentracker_cloud_policy (environment, phase, launch_at)
     VALUES ('live', 'active', clock_timestamp()) ON CONFLICT (environment) DO NOTHING`,
  );
  const liveTok = `tok-live-${randomUUID()}`;
  const liveIssued = await db.query(
    "SELECT cloud_issue_device_token($1, 'live', $2, 'web', $3, $4::text[], $5, $6, false, NULL) AS r",
    [userId, `Live-${randomUUID().slice(0, 6)}`, `machine-live-${randomUUID()}`, ["Live"], randomUUID(), liveTok],
  );
  assert.equal(liveIssued.rows[0].r.ok, true);
  const liveDeviceId = liveIssued.rows[0].r.device_id;

  await ingest(sandboxDev.tokenHash, [
    openAiRow({ tokens: 800, cost: 8, space: SPACE_A, official: 1000, overlap: 200, observedAt: "2026-12-21T10:00:00Z" }),
  ]);
  const liveRes = await db.query(
    "SELECT public.cloud_ingest_usage($1, 'live', $2::jsonb, '[]'::jsonb, NULL) AS r",
    [liveTok, JSON.stringify([openAiRow({ tokens: 500, cost: 5, space: SPACE_A, official: 600, overlap: 100, observedAt: "2026-12-21T11:00:00Z" })])],
  );
  assert.equal(liveRes.rows[0].r.ok, true);
  const rows = await openAiState(userId);
  assert.equal(Number(byDevice(rows, sandboxDev.deviceId).total_tokens), 800, "sandbox row must not be zeroed by live upload");
  assert.equal(Number(byDevice(rows, liveDeviceId).total_tokens), 500, "live row must not deduct sandbox overlap");
  assert.ok(liveDev.deviceId);
});

test("R3: operand-only newer bucket with NULL rate preserves newest non-NULL rate in space-day", async () => {
  const userId = await makeAccount();
  const a = await issueDevice(userId);
  const b = await issueDevice(userId);
  await ingest(a.tokenHash, [
    openAiRow({ tokens: 800, cost: 8, space: SPACE_A, official: 1000, overlap: 200, rate: 10000, observedAt: "2026-12-21T10:00:00Z" }),
  ]);
  await ingest(b.tokenHash, [
    openAiRow({ tokens: 0, cost: 0, space: SPACE_A, official: 1200, overlap: 100, rate: null, observedAt: "2026-12-21T11:00:00Z" }),
  ]);
  const rows = await openAiState(userId);
  // supplement = 1200 - (200 + 100) = 900; rate fallback = 10000 → cost = 9.00
  assert.equal(sumTokens(rows), 900);
  assert.equal(sumCost(rows), 9);
});

test("W03-B boundary: another TokenTracker account is never deduped; legacy fingerprintless rows untouched", async () => {
  const u1 = await makeAccount();
  const u2 = await makeAccount();
  const a = await issueDevice(u1);
  const b = await issueDevice(u2);
  await ingest(a.tokenHash, [openAiRow({ tokens: 800, cost: 8, space: SPACE_A, official: 1000, overlap: 200 })]);
  await ingest(b.tokenHash, [openAiRow({ tokens: 800, cost: 8, space: SPACE_A, official: 1000, overlap: 200 })]);
  assert.equal(sumTokens(await openAiState(u1)), 800);
  assert.equal(sumTokens(await openAiState(u2)), 800);

  const u3 = await makeAccount();
  const c = await issueDevice(u3);
  const d = await issueDevice(u3);
  await ingest(c.tokenHash, [openAiRow({ tokens: 800, cost: 8 })]);
  await ingest(d.tokenHash, [openAiRow({ tokens: 500, cost: 5, space: SPACE_B, official: 500, overlap: 0 })]);
  const rows = await openAiState(u3);
  const legacy = byDevice(rows, c.deviceId);
  assert.equal(Number(legacy.total_tokens), 800);
  assert.equal(legacy.official_space_hash, "");
});

test("R3: newer active re-bind beats older tombstone across batches", async () => {
  const userId = await makeAccount();
  const a = await issueDevice(userId);
  await ingest(a.tokenHash, [
    openAiRow({ tokens: 800, cost: 8, space: SPACE_A, official: 1000, overlap: 200, observedAt: "2026-12-21T10:00:00Z" }),
  ]);
  await ingest(a.tokenHash, [
    openAiRow({ day: "2026-12-18", space: SPACE_A, state: "tombstone", official: null, overlap: null, rate: null, observedAt: "2026-12-21T11:00:00Z" }),
  ]);
  let rows = await openAiState(userId);
  assert.equal(rows[0].official_record_state, "tombstone");
  assert.equal(sumTokens(rows), 0);

  // Stale active retry must NOT overwrite tombstone.
  await ingest(a.tokenHash, [
    openAiRow({ tokens: 800, cost: 8, space: SPACE_A, official: 1000, overlap: 200, observedAt: "2026-12-21T10:30:00Z" }),
  ]);
  rows = await openAiState(userId);
  assert.equal(rows[0].official_record_state, "tombstone");
  assert.equal(sumTokens(rows), 0);

  // Newer active re-bind DOES restore active state cleanly.
  await ingest(a.tokenHash, [
    openAiRow({ tokens: 600, cost: 6, space: SPACE_A, official: 900, overlap: 300, observedAt: "2026-12-21T12:00:00Z" }),
  ]);
  rows = await openAiState(userId);
  assert.equal(rows[0].official_record_state, "active");
  assert.equal(sumTokens(rows), 600);

  // Unstamped tombstone (official_observed_at: null) must NOT overwrite a newer
  // stamped active re-bind (HIGH-5: strict JS/Edge/SQL parity).
  await ingest(a.tokenHash, [
    tombstoneRow({ space: SPACE_A, observedAt: null }),
  ]);
  rows = await openAiState(userId);
  assert.equal(rows[0].official_record_state, "active", "unstamped tombstone must not override stamped active row");
  assert.equal(sumTokens(rows), 600);
});

test("R3: refresh_tokentracker_device_identity merges legacy device under 6-column PK preserving distinct spaces", async () => {
  const userId = await makeAccount();
  const machineId = `machine-merge-${randomUUID()}`;
  const label = `MergeDev-${randomUUID().slice(0, 6)}`;
  const canonTok = `tok-canon-${randomUUID()}`;
  const issuedCanon = await db.query(
    "SELECT cloud_issue_device_token($1, 'sandbox', $2, 'windows', $3, $4::text[], $5, $6, false, NULL) AS r",
    [userId, `${label}-canon`, machineId, [`${label}-canon`], randomUUID(), canonTok],
  );
  assert.equal(issuedCanon.rows[0].r.ok, true);
  const canonId = issuedCanon.rows[0].r.device_id;

  // Create a legacy (machine_id IS NULL) device with the same name/platform.
  const legacyId = randomUUID();
  await db.query(
    `INSERT INTO public.tokentracker_devices (id, user_id, device_name, default_device_name, platform, machine_id)
     VALUES ($1, $2, $3, $3, 'windows', NULL)`,
    [legacyId, userId, label],
  );
  // Seed legacy device with SPACE_A (older) and SPACE_B (unique to legacy).
  await db.query(
    `INSERT INTO public.tokentracker_hourly (
       user_id, device_id, hour_start, source, model, official_space_hash,
       input_tokens, cached_input_tokens, cache_creation_input_tokens, output_tokens, reasoning_output_tokens,
       total_tokens, billable_total_tokens, conversations, total_cost_usd,
       official_day_tokens, official_overlap_tokens, official_record_state, official_observed_at
     ) VALUES
       ($1, $2, '2026-12-18T00:00:00Z', 'openai', 'OpenAI', $3, 500, 0, 0, 0, 0, 500, 500, 0, 5, 1000, 500, 'active', '2026-12-21T09:00:00Z'),
       ($1, $2, '2026-12-18T00:00:00Z', 'openai', 'OpenAI', $4, 300, 0, 0, 0, 0, 300, 300, 0, 3, 300, 0, 'active', '2026-12-21T09:00:00Z')`,
    [userId, legacyId, SPACE_A, SPACE_B],
  );
  // Seed canonical device with SPACE_A (newer).
  await ingest(canonTok, [
    openAiRow({ tokens: 800, cost: 8, space: SPACE_A, official: 1000, overlap: 200, observedAt: "2026-12-21T11:00:00Z" }),
  ]);

  const merged = await db.query(
    "SELECT public.refresh_tokentracker_device_identity($1, $2, $3, 'windows') AS ok",
    [userId, canonId, label],
  );
  assert.equal(merged.rows[0].ok, true);

  const rows = await openAiState(userId);
  assert.equal(rows.length, 2, "distinct spaces must both survive 6-column PK merge");
  assert.ok(rows.every((r) => r.device_id === canonId));
  const rowA = rows.find((r) => r.official_space_hash === SPACE_A);
  const rowB = rows.find((r) => r.official_space_hash === SPACE_B);
  assert.equal(Number(rowA.total_tokens), 800, "newer observed_at on SPACE_A wins");
  assert.equal(Number(rowB.total_tokens), 300, "SPACE_B from legacy device is preserved");
});

test("R3 MEDIUM-1: device moved from sandbox (revoked) to live (active) does not leak into sandbox; permanently revoked device keeps overlap", async () => {
  const userId = await makeAccount();
  await db.query(
    `INSERT INTO public.tokentracker_cloud_policy (environment, phase, launch_at)
     VALUES ('live', 'active', clock_timestamp()) ON CONFLICT (environment) DO NOTHING`,
  );
  // Device A stays in sandbox; Device B starts in sandbox then gets revoked and moved to live; Device C is permanently revoked in sandbox.
  const devA = await issueDevice(userId);
  const devB = await issueDevice(userId);
  const devC = await issueDevice(userId);

  await ingest(devC.tokenHash, [
    openAiRow({ tokens: 800, cost: 8, space: SPACE_A, official: 1000, overlap: 200, observedAt: "2026-12-21T09:00:00Z" }),
  ]);
  await ingest(devB.tokenHash, [
    openAiRow({ tokens: 700, cost: 7, space: SPACE_A, official: 1000, overlap: 300, observedAt: "2026-12-21T09:30:00Z" }),
  ]);

  // Permanently revoke devC's sandbox token (no active token in any other env).
  await db.query("UPDATE public.tokentracker_device_tokens SET revoked_at = clock_timestamp() WHERE token_hash = $1", [devC.tokenHash]);
  // Revoke devB's sandbox token and issue an active live token for the SAME device_id.
  await db.query("UPDATE public.tokentracker_device_tokens SET revoked_at = clock_timestamp() WHERE token_hash = $1", [devB.tokenHash]);
  const movedLiveTok = `tok-moved-live-${randomUUID()}`;
  await db.query(
    `INSERT INTO public.tokentracker_device_tokens (user_id, device_id, token_hash, cloud_environment)
     VALUES ($1, $2, $3, 'live')`,
    [userId, devB.deviceId, movedLiveTok],
  );

  // Device A ingests in sandbox: should deduct devA(100) + permanently revoked devC(200) = 300, NOT moved devB(300)!
  // Keeper is devC (largest overlap 200 > 100), so space total = 700 and devB stays 0.
  await ingest(devA.tokenHash, [
    openAiRow({ tokens: 900, cost: 9, space: SPACE_A, official: 1000, overlap: 100, observedAt: "2026-12-21T10:00:00Z" }),
  ]);
  const rows = await openAiState(userId);
  const sandboxSum = Number(byDevice(rows, devA.deviceId).total_tokens) + Number(byDevice(rows, devC.deviceId).total_tokens);
  assert.equal(sandboxSum, 700, "1000 - (100 devA + 200 revoked devC) = 700; moved devB excluded from sandbox");
  assert.equal(Number(byDevice(rows, devC.deviceId).total_tokens), 700, "permanently revoked devC retains larger overlap keeper slot");
  assert.equal(Number(byDevice(rows, devA.deviceId).total_tokens), 0);
  // devB moved to live was excluded from sandbox recompute (prior row 500 untouched by sandbox, owned by live recompute).
  assert.equal(Number(byDevice(rows, devB.deviceId).total_tokens), 500, "moved devB must not be zeroed by sandbox recompute");
});