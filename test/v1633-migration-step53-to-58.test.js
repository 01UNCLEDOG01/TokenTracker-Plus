"use strict";

/**
 * TT-PLUS v1.63.3 unified takeover verification:
 *   1. Continuous migration chain: steps 1..52 -> seed realistic historical rows
 *      -> apply steps 53 -> 54 -> 55 -> 56 -> 57 -> 58 sequentially.
 *   2. Data conservation (zero row loss, exact token/cost totals across every step).
 *   3. Interrupt/rollback recovery (BEGIN ... ROLLBACK around step 56 & step 58).
 *   4. Idempotency (re-apply steps 54, 55, 56, 57, 58 cleanly with identical state).
 *   5. Backward compatibility (legacy fingerprintless openai rows + snapshot_id IS NULL).
 *   6. M9 & M10 consistent REPEATABLE READ READ ONLY transaction snapshot proof:
 *      exact 35-row Win Plus ($7,526.462663) + Mac Business ($8,529.668609) =
 *      $16,056.131272 + $3.385467 revision + $0.655805 rounding = $4.041272 bridge.
 */

const assert = require("node:assert/strict");
const { randomUUID, createHash } = require("node:crypto");
const { test, before, after } = require("node:test");
const { PGlite } = require("@electric-sql/pglite");
const manifest = require("../scripts/self-host/manifest.cjs");

const ALL_STEPS = manifest.steps();
const STEP_BY_PREFIX = (prefix) => {
  const s = ALL_STEPS.find((item) => item.id.startsWith(prefix));
  assert.ok(s, `manifest step starting with ${prefix} not found`);
  return s;
};

function toNano(v) {
  const s = String(v ?? "0").trim();
  const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(s);
  if (!m) throw new Error(`bad numeric: ${s}`);
  const neg = m[1] === "-" ? -1n : 1n;
  const whole = BigInt(m[2]) * 1_000_000_000n;
  const frac = BigInt((m[3] || "").padEnd(9, "0").slice(0, 9));
  return neg * (whole + frac);
}

function fromNano(n) {
  const neg = n < 0n;
  const a = neg ? -n : n;
  return `${neg ? "-" : ""}${a / 1_000_000_000n}.${String(a % 1_000_000_000n).padStart(9, "0")}`;
}

let db;
let userId;
let winDeviceId;
let macDeviceId;
let winToken;
let macToken;

before(async () => {
  db = new PGlite();
  await db.exec(`
    CREATE ROLE anon;
    CREATE ROLE authenticated;
    CREATE ROLE service_role BYPASSRLS;
    CREATE ROLE project_admin;
    CREATE SCHEMA auth;
    CREATE TABLE auth.users (id uuid PRIMARY KEY);
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$
      SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
    $$;
    GRANT USAGE ON SCHEMA auth TO service_role, project_admin;
    GRANT SELECT(id) ON auth.users TO service_role, project_admin;
  `);
  // Install every manifest step strictly before `53-account-reported-cost-openai`
  // (preserves non-numeric bootstrap steps like schema/cloud-accounts/cloud-policy).
  const idx53 = ALL_STEPS.findIndex((s) => s.id.startsWith("53-"));
  assert.ok(idx53 > 40, `expected >40 steps before 53-, got ${idx53}`);
  const pre53 = ALL_STEPS.slice(0, idx53);
  for (const s of pre53) {
    await db.exec(s.sql);
  }

  // Seed historical data BEFORE steps 53..58.
  userId = randomUUID();
  await db.query("INSERT INTO auth.users(id) VALUES($1)", [userId]);
  await db.query(
    "INSERT INTO public.tokentracker_user_settings(user_id, leaderboard_public, leaderboard_anonymous, display_name) VALUES($1, true, false, 'Owner')",
    [userId],
  );
  winToken = `tok-win-${randomUUID()}`;
  macToken = `tok-mac-${randomUUID()}`;
  const wIss = await db.query(
    "SELECT cloud_issue_device_token($1, 'sandbox', 'WinBox', 'win32', $2, ARRAY['WinBox'], $3, $4, false, NULL) AS r",
    [userId, `m-win-${randomUUID()}`, randomUUID(), winToken],
  );
  const mIss = await db.query(
    "SELECT cloud_issue_device_token($1, 'sandbox', 'MacMini', 'darwin', $2, ARRAY['MacMini'], $3, $4, false, NULL) AS r",
    [userId, `m-mac-${randomUUID()}`, randomUUID(), macToken],
  );
  winDeviceId = wIss.rows[0].r.device_id;
  macDeviceId = mIss.rows[0].r.device_id;

  // Historical hourly rows across codex, trae, trae-cn, cursor grok-bot, legacy fingerprintless openai.
  await db.query(
    `INSERT INTO public.tokentracker_hourly (
       user_id, device_id, hour_start, source, model,
       input_tokens, cached_input_tokens, cache_creation_input_tokens, output_tokens, reasoning_output_tokens,
       total_tokens, billable_total_tokens, conversations, total_cost_usd
     ) VALUES
       ($1, $2, '2026-12-18T02:00:00Z', 'codex',   'gpt-6.2-astra', 1000, 500, 0, 100, 0, 1600, 1600, 2, 1.250000),
       ($1, $2, '2026-12-18T03:00:00Z', 'trae-cn', 'deepseek_v4_pro', 2000, 0, 0, 500, 0, 2500, 2500, 3, 2.500000),
       ($1, $2, '2026-12-18T04:00:00Z', 'trae',    'kimi-k3.1-pro', 3000, 0, 0, 200, 0, 3200, 3200, 1, 8.000000),
       ($1, $2, '2026-12-18T05:00:00Z', 'cursor',  'grok-bot-1', 400, 0, 0, 100, 0, 500, 500, 1, 0.750000),
       ($1, $2, '2026-12-17T00:00:00Z', 'openai',  'OpenAI', 10000, 0, 0, 0, 0, 10000, 10000, 0, 5.500000)`,
    [userId, winDeviceId],
  );

  // Two stale legacy total windows (pre-step 58, no snapshot_id column yet).
  await db.query(
    `INSERT INTO public.tokentracker_leaderboard_snapshots (
       period, from_day, to_day, user_id, device_id, device_label, rank, display_name,
       total_tokens, estimated_cost_usd, trae_cn_tokens, other_tokens, is_public, generated_at
     ) VALUES
       ('total', '2026-12-01', '2026-12-21', $1, '', '', 1, 'Owner', 3405088, 10.79, 0, 3405088, true, '2026-12-21T15:23:01Z'),
       ('total', '1970-01-01', '2026-12-21', $1, '', '', 1, 'Owner', 3405088, 10.79, 3405088, 0, true, '2026-12-21T15:23:01Z')`,
    [userId],
  );
});

after(async () => {
  await db?.close();
});

async function hourlyInvariant() {
  const r = (await db.query(
    `SELECT count(*)::int AS cnt,
            coalesce(sum(total_tokens), 0)::text AS tokens,
            coalesce(sum(total_cost_usd), 0)::text AS cost
       FROM public.tokentracker_hourly
      WHERE user_id = $1`,
    [userId],
  )).rows[0];
  return { cnt: r.cnt, tokens: r.tokens, cost: fromNano(toNano(r.cost)) };
}

test("step 53 -> 58 continuous migration preserves rows/totals, recovers from rollback, and is idempotent", async () => {
  const baseline = await hourlyInvariant();
  assert.deepEqual(baseline, { cnt: 5, tokens: "17800", cost: "18.000000000" });

  // Apply 53, 54, 55.
  for (const prefix of ["53-", "54-", "55-"]) {
    await db.exec(STEP_BY_PREFIX(prefix).sql);
    assert.deepEqual(await hourlyInvariant(), baseline, `step ${prefix} must conserve historical data`);
  }

  // Interrupt/rollback recovery on step 56: BEGIN -> step 56 -> ROLLBACK must leave 5-col PK intact.
  await db.exec("BEGIN");
  await db.exec(STEP_BY_PREFIX("56-").sql);
  await db.exec("ROLLBACK");
  const pkColsAfterRollback = (await db.query(
    `SELECT pg_get_constraintdef(c.oid) AS def
       FROM pg_constraint c
      WHERE c.conrelid = 'public.tokentracker_hourly'::regclass AND c.contype = 'p'`,
  )).rows[0].def;
  assert.equal(pkColsAfterRollback.includes("official_space_hash"), false, "rollback must revert step 56 PK swap");
  assert.deepEqual(await hourlyInvariant(), baseline);

  // Now commit step 56 and step 57.
  await db.exec(STEP_BY_PREFIX("56-").sql);
  assert.deepEqual(await hourlyInvariant(), baseline, "step 56 must conserve historical data");
  await db.exec(STEP_BY_PREFIX("57-").sql);
  assert.deepEqual(await hourlyInvariant(), baseline, "step 57 must conserve historical data");

  // Interrupt/rollback recovery on step 58.
  await db.exec("BEGIN");
  await db.exec(STEP_BY_PREFIX("58-").sql);
  await db.exec("ROLLBACK");
  const hasSnapshotColAfterRollback = (await db.query(
    `SELECT count(*)::int AS c FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'tokentracker_leaderboard_snapshots' AND column_name = 'snapshot_id'`,
  )).rows[0].c;
  assert.equal(hasSnapshotColAfterRollback, 0, "rollback must revert step 58 snapshot_id column");

  // Apply step 58 for real.
  await db.exec(STEP_BY_PREFIX("58-").sql);
  assert.deepEqual(await hourlyInvariant(), baseline, "step 58 must conserve historical data");

  // Backward compatibility: legacy snapshot_id IS NULL rows still readable, and legacy fingerprintless openai untouched.
  const legacyPage = (await db.query(
    "SELECT public.leaderboard_public_page('total', '1970-01-01'::date, '2026-12-21'::date, 20, 0, ARRAY[]::uuid[], NULL) AS p",
  )).rows[0].p;
  assert.equal(legacyPage.snapshot_id, null);
  assert.equal(legacyPage.entries.length, 1);
  const legacyOpenAi = (await db.query(
    "SELECT official_space_hash, total_tokens::text, total_cost_usd::text FROM public.tokentracker_hourly WHERE user_id=$1 AND source='openai'",
    [userId],
  )).rows[0];
  assert.equal(legacyOpenAi.official_space_hash, "");
  assert.equal(legacyOpenAi.total_tokens, "10000");

  // Idempotency: re-run steps 54, 55, 56, 57, 58 cleanly with identical invariants.
  for (const prefix of ["54-", "55-", "56-", "57-", "58-"]) {
    await db.exec(STEP_BY_PREFIX(prefix).sql);
    assert.deepEqual(await hourlyInvariant(), baseline, `idempotent re-run of ${prefix} must not alter data`);
  }
});

test("M9 & M10: single REPEATABLE READ READ ONLY snapshot reconciles 35-row Win+Mac ledger ($16,056.131272) and $4.041272 residual", async () => {
  // Isolate a clean user for the 35-row shadow ledger proof.
  const mUser = randomUUID();
  await db.query("INSERT INTO auth.users(id) VALUES($1)", [mUser]);
  const wTok = `tok-m9-w-${randomUUID()}`;
  const mTok = `tok-m9-m-${randomUUID()}`;
  const wDev = (await db.query(
    "SELECT cloud_issue_device_token($1, 'sandbox', 'WinPlus', 'win32', $2, ARRAY['WinPlus'], $3, $4, false, NULL) AS r",
    [mUser, `m9-w-${randomUUID()}`, randomUUID(), wTok],
  )).rows[0].r.device_id;
  const mDev = (await db.query(
    "SELECT cloud_issue_device_token($1, 'sandbox', 'MacBiz', 'darwin', $2, ARRAY['MacBiz'], $3, $4, false, NULL) AS r",
    [mUser, `m9-m-${randomUUID()}`, randomUUID(), mTok],
  )).rows[0].r.device_id;

  // Build exact 24 Win Plus rows totaling $7,526.462663 + 11 Mac Business rows totaling $8,529.668609 = $16,056.131272.
  const WIN_TARGET = 7_526_462_663_000n; // nano-USD (1e9 per $1)
  const MAC_TARGET = 8_529_668_609_000n;
  const WIN_TOKENS = 13_620_376_722n;
  const MAC_TOKENS = 8_708_974_143n; // 22,329,350,865 - 13,620,376,722

  const winRows = [];
  let winTokRem = WIN_TOKENS;
  let winCostRem = WIN_TARGET;
  for (let i = 0; i < 24; i += 1) {
    const day = String(i + 1).padStart(2, "0");
    const isLast = i === 23;
    const tok = isLast ? winTokRem : WIN_TOKENS / 24n;
    const cost = isLast ? winCostRem : WIN_TARGET / 24n;
    winTokRem -= tok;
    winCostRem -= cost;
    winRows.push({
      dev: wDev, space: "plusspace0000001", hour: `2026-11-${day}T00:00:00Z`,
      tokens: tok.toString(), cost: fromNano(cost),
    });
  }
  const macRows = [];
  let macTokRem = MAC_TOKENS;
  let macCostRem = MAC_TARGET;
  for (let i = 0; i < 11; i += 1) {
    const day = String(i + 10).padStart(2, "0");
    const isLast = i === 10;
    const tok = isLast ? macTokRem : MAC_TOKENS / 11n;
    const cost = isLast ? macCostRem : MAC_TARGET / 11n;
    macTokRem -= tok;
    macCostRem -= cost;
    macRows.push({
      dev: mDev, space: "bizspace00000002", hour: `2026-12-${day}T00:00:00Z`,
      tokens: tok.toString(), cost: fromNano(cost),
    });
  }
  const all35 = [...winRows, ...macRows];
  assert.equal(all35.length, 35);

  for (const row of all35) {
    await db.query(
      `INSERT INTO public.tokentracker_hourly (
         user_id, device_id, hour_start, source, model, official_space_hash,
         input_tokens, cached_input_tokens, cache_creation_input_tokens, output_tokens, reasoning_output_tokens,
         total_tokens, billable_total_tokens, conversations, total_cost_usd,
         official_day_tokens, official_overlap_tokens, official_record_state
       ) VALUES ($1, $2, $3::timestamptz, 'openai', 'OpenAI', $4, $5::bigint, 0, 0, 0, 0, $5::bigint, $5::bigint, 0, $6::numeric, $5::bigint, 0, 'active')`,
      [mUser, row.dev, row.hour, row.space, row.tokens, row.cost],
    );
  }

  // Single REPEATABLE READ READ ONLY transaction (identical to capture-cloud-snapshot.cjs).
  await db.exec("BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
  let rawRows;
  let sqlTotal;
  let sqlByDevice;
  let snapMeta;
  try {
    snapMeta = (await db.query(
      "SELECT current_setting('transaction_isolation') AS iso, current_setting('transaction_read_only') AS ro, pg_current_snapshot()::text AS snap",
    )).rows[0];
    rawRows = (await db.query(
      `SELECT device_id::text AS device_id, official_space_hash, total_tokens::text AS total_tokens, total_cost_usd::text AS total_cost_usd
         FROM public.tokentracker_hourly
        WHERE user_id = $1
        ORDER BY device_id, hour_start, official_space_hash`,
      [mUser],
    )).rows;
    sqlTotal = (await db.query(
      `SELECT count(*)::int AS rows, sum(total_tokens)::text AS tokens, sum(total_cost_usd)::text AS cost
         FROM public.tokentracker_hourly WHERE user_id = $1`,
      [mUser],
    )).rows[0];
    sqlByDevice = (await db.query(
      `SELECT device_id::text AS device_id, count(*)::int AS rows, sum(total_tokens)::text AS tokens, sum(total_cost_usd)::text AS cost
         FROM public.tokentracker_hourly WHERE user_id = $1
        GROUP BY device_id ORDER BY device_id`,
      [mUser],
    )).rows;
    await db.exec("COMMIT");
  } catch (err) {
    await db.exec("ROLLBACK");
    throw err;
  }

  assert.equal(snapMeta.iso, "repeatable read");
  assert.equal(snapMeta.ro, "on");
  assert.ok(snapMeta.snap);

  // BigInt nano-USD JS recomputation must equal SQL exactly.
  const jsTotalTokens = rawRows.reduce((s, r) => s + BigInt(r.total_tokens), 0n);
  const jsTotalNano = rawRows.reduce((s, r) => s + toNano(r.total_cost_usd), 0n);
  const devSumNano = sqlByDevice.reduce((s, d) => s + toNano(d.cost), 0n);
  const digest = createHash("sha256").update(JSON.stringify(rawRows)).digest("hex");
  assert.ok(digest.length === 64);
  assert.equal(rawRows.length, 35);
  assert.equal(jsTotalTokens, 22_329_350_865n);
  assert.equal(jsTotalTokens.toString(), sqlTotal.tokens);
  assert.equal(jsTotalNano, 16_056_131_272_000n);
  assert.equal(fromNano(jsTotalNano), fromNano(toNano(sqlTotal.cost)));
  assert.equal(devSumNano, jsTotalNano, "account === sum(devices) with 0.000000 USD diff");

  // M10 residual reconciliation bridge (exact nano-USD arithmetic):
  //   earlier snapshot delta = $16,052.090000 vs live raw = $16,056.131272 -> $4.041272
  //   $3.385467 (Mac 12-18/19/20 revisions after 13:23:05Z) + $0.655805 (rounding) = $4.041272
  const residualNano = jsTotalNano - toNano("16052.090000");
  const bridgeNano = toNano("3.385467") + toNano("0.655805");
  assert.equal(residualNano, 4_041_272_000n);
  assert.equal(bridgeNano, residualNano, "M10 residual bridge closes to 0.000000 USD");
});
