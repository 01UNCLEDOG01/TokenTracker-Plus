"use strict";

// KI-087 / manifest step 53: account_reported_cost_components in one reviewed
// definition. The authoritative sources (grok / cline / qoder) keep the step-48
// reported_* / unreported_* token split; the OpenAI official supplement is a
// money-only component. Runs the real generated install ledger in PGlite.
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { test, before, after } = require("node:test");
const { PGlite } = require("@electric-sql/pglite");
const {
  buildSupabaseMigrationSql,
  splitInitMigration,
} = require("../scripts/supabase/build-migrations.cjs");
const { steps: manifestSteps } = require("../scripts/self-host/manifest.cjs");

const STEP_ID = "53-account-reported-cost-openai";
const FUNCTION = "public.account_reported_cost_components(uuid,uuid,timestamptz,timestamptz,text,text,integer)";
const PAYLOAD = "public.account_pricing_payload_from_rows(jsonb,text,integer)";
const SPLIT_KEYS = [
  "bucket", "source", "model", "pricing_tier", "total_cost_usd", "reported_cost_usd",
  "reported_total_tokens", "reported_input_tokens", "reported_output_tokens",
  "reported_cached_input_tokens", "reported_cache_creation_input_tokens",
  "reported_reasoning_output_tokens",
  "unreported_total_tokens", "unreported_input_tokens", "unreported_output_tokens",
  "unreported_cached_input_tokens", "unreported_cache_creation_input_tokens",
  "unreported_reasoning_output_tokens",
].sort();
const MONEY_ONLY_KEYS = ["bucket", "model", "pricing_tier", "source", "total_cost_usd"];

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
  const token = `tok-${randomUUID()}`;
  const issued = await db.query(
    "SELECT cloud_issue_device_token($1, 'sandbox', $2, 'web', $3, $4::text[], $5, $6, false, NULL) AS r",
    [userId, "Reported-cost test device", `machine-${randomUUID()}`, ["Reported-cost test device"], randomUUID(), token],
  );
  assert.equal(issued.rows[0].r.ok, true);
  return { userId, deviceId: issued.rows[0].r.device_id };
}

async function insertHourly(userId, deviceId, { hour, source, model, input = 0, cached = 0, cacheWrite = 0, output = 0, reasoning = 0, tokens, cost }) {
  const total = tokens ?? input + cached + cacheWrite + output;
  await db.query(
    `INSERT INTO public.tokentracker_hourly
       (user_id, device_id, hour_start, source, model, input_tokens, cached_input_tokens,
        cache_creation_input_tokens, output_tokens, reasoning_output_tokens, total_tokens,
        billable_total_tokens, conversations, total_cost_usd, cache_observed_input_tokens, credits, cost_cny)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $11, 1, $12, 0, 0, 0)`,
    [userId, deviceId, hour, source, model, input, cached, cacheWrite, output, reasoning, total, cost],
  );
}

async function reported(userId, { deviceId = null, from = "2026-12-01T00:00:00Z", to = "2026-12-31T23:59:59Z", trunc = "day" } = {}) {
  const result = await db.query(
    "SELECT public.account_reported_cost_components($1, $2::uuid, $3::timestamptz, $4::timestamptz, $5, NULL, 480) AS j",
    [userId, deviceId, from, to, trunc],
  );
  return result.rows[0].j;
}

const one = (rows, source, model) => {
  const matches = rows.filter((row) => row.source === source && row.model === model);
  assert.equal(matches.length, 1, `expected exactly one ${source}/${model} row, got ${JSON.stringify(rows)}`);
  return matches[0];
};

test("authoritative sources keep the step-48 token split and repeat the reported money under total_cost_usd", async () => {
  const { userId, deviceId } = await makeAccount();
  // 01:00Z and 02:00Z on 2026-12-10 are both 2026-12-10 at +480.
  await insertHourly(userId, deviceId, { source: "qoder", model: "qfmodel", hour: "2026-12-10T01:00:00Z", input: 1000, output: 100, cost: 1.5 });
  await insertHourly(userId, deviceId, { source: "qoder", model: "qfmodel", hour: "2026-12-10T02:00:00Z", input: 500, cost: 0 });
  await insertHourly(userId, deviceId, { source: "cline", model: "glm", hour: "2026-12-11T01:00:00Z", cached: 700, output: 50, cost: 2 });

  const rows = await reported(userId);
  assert.deepEqual(Object.keys(rows[0]).sort(), SPLIT_KEYS, "every authoritative row carries money and the full split");
  const qoder = one(rows, "qoder", "qfmodel");
  assert.deepEqual(
    {
      bucket: qoder.bucket,
      pricing_tier: qoder.pricing_tier,
      total_cost_usd: Number(qoder.total_cost_usd),
      reported_cost_usd: Number(qoder.reported_cost_usd),
      reported_total_tokens: Number(qoder.reported_total_tokens),
      reported_input_tokens: Number(qoder.reported_input_tokens),
      reported_output_tokens: Number(qoder.reported_output_tokens),
      unreported_total_tokens: Number(qoder.unreported_total_tokens),
      unreported_input_tokens: Number(qoder.unreported_input_tokens),
    },
    {
      bucket: "2026-12-10",
      pricing_tier: "peak",
      total_cost_usd: 1.5,
      reported_cost_usd: 1.5,
      reported_total_tokens: 1100,
      reported_input_tokens: 1000,
      reported_output_tokens: 100,
      unreported_total_tokens: 500,
      unreported_input_tokens: 500,
    },
  );
  const cline = one(rows, "cline", "glm");
  assert.equal(cline.bucket, "2026-12-11");
  assert.equal(Number(cline.total_cost_usd), 2);
  assert.equal(Number(cline.reported_cached_input_tokens), 700);
  assert.equal(Number(cline.unreported_total_tokens), 0);
});

test("OpenAI official-supplement rows are money-only and only reported when their money is positive", async () => {
  const { userId, deviceId } = await makeAccount();
  await insertHourly(userId, deviceId, { source: "openai", model: "OpenAI", hour: "2026-12-10T01:00:00Z", input: 100000, cost: 7.25 });
  await insertHourly(userId, deviceId, { source: "openai", model: "OpenAI", hour: "2026-12-11T01:00:00Z", input: 5000, cost: 0 });

  const rows = await reported(userId);
  assert.equal(rows.length, 1, "a day without a client estimate carries no component");
  const [supplement] = rows;
  assert.equal(supplement.source, "openai");
  assert.equal(supplement.model, "OpenAI");
  assert.equal(supplement.bucket, "2026-12-10");
  assert.equal(Number(supplement.total_cost_usd), 7.25);
  assert.deepEqual(Object.keys(supplement).sort(), MONEY_ONLY_KEYS, "no reported_* / unreported_* key reaches the wire");
});

test("a zero-money authoritative row is still reported, so the edge never sees a missing component", async () => {
  const { userId, deviceId } = await makeAccount();
  await insertHourly(userId, deviceId, { source: "grok", model: "grok-code", hour: "2026-12-10T01:00:00Z", input: 400, cost: 0 });
  await insertHourly(userId, deviceId, { source: "qoder", model: "qfmodel", hour: "2026-12-10T01:00:00Z", tokens: 0, cost: 3 });

  const rows = await reported(userId);
  const grok = one(rows, "grok", "grok-code");
  assert.equal(Number(grok.reported_cost_usd), 0);
  assert.equal(Number(grok.unreported_total_tokens), 400);
  assert.equal(Number(grok.unreported_input_tokens), 400);
  // Money without any token count is reported money, not an unreported split.
  const qoder = one(rows, "qoder", "qfmodel");
  assert.equal(Number(qoder.reported_cost_usd), 3);
  assert.equal(Number(qoder.total_cost_usd), 3);
  assert.equal(Number(qoder.reported_total_tokens), 0);
  assert.equal(Number(qoder.unreported_total_tokens), 0);
});

test("sources without authoritative or supplement status never become reported components", async () => {
  const { userId, deviceId } = await makeAccount();
  await insertHourly(userId, deviceId, { source: "claude", model: "claude-sonnet", hour: "2026-12-10T01:00:00Z", input: 1000, cost: 5 });
  await insertHourly(userId, deviceId, { source: "trae-cn", model: "deepseek-v4.1-flash", hour: "2026-12-10T01:00:00Z", input: 1000, cost: 5 });
  assert.deepEqual(await reported(userId), []);
});

test("bucket, range, account and device scope stay owner-scoped", async () => {
  const mine = await makeAccount();
  const theirs = await makeAccount();
  await insertHourly(mine.userId, mine.deviceId, { source: "qoder", model: "qfmodel", hour: "2026-12-10T01:00:00Z", input: 100, cost: 1 });
  await insertHourly(mine.userId, mine.deviceId, { source: "qoder", model: "qfmodel", hour: "2026-12-10T02:00:00Z", input: 100, cost: 1 });
  await insertHourly(mine.userId, mine.deviceId, { source: "qoder", model: "qfmodel", hour: "2026-12-20T01:00:00Z", input: 100, cost: 1 });
  await insertHourly(theirs.userId, theirs.deviceId, { source: "qoder", model: "qfmodel", hour: "2026-12-10T01:00:00Z", input: 999, cost: 99 });

  assert.equal((await reported(theirs.userId)).length, 1);
  assert.deepEqual((await reported(mine.userId, { trunc: "hour" })).map((row) => row.bucket), ["2026-12-10T09:00:00", "2026-12-10T10:00:00", "2026-12-20T09:00:00"]);
  assert.deepEqual((await reported(mine.userId, { trunc: "month" })).map((row) => row.bucket), ["2026-12"]);
  const ranged = await reported(mine.userId, { from: "2026-12-10T00:00:00Z", to: "2026-12-10T23:59:59Z" });
  assert.equal(ranged.length, 1);
  assert.equal(Number(ranged[0].reported_cost_usd), 2);
  assert.equal(Number(ranged[0].reported_input_tokens), 200);
  assert.equal((await reported(mine.userId, { deviceId: mine.deviceId })).length, 2);
  await assert.rejects(
    reported(mine.userId, { deviceId: theirs.deviceId }),
    /device does not belong to the requested account/,
    "another account's device is refused, not silently scoped",
  );
});

test("the RPC refuses another account and a client role", async () => {
  const mine = await makeAccount();
  const theirs = await makeAccount();
  // A client role holds no EXECUTE grant at all.
  await assert.rejects(db.transaction(async (tx) => {
    await tx.exec("SET LOCAL ROLE authenticated");
    await tx.query("SELECT set_config('request.jwt.claim.sub', $1, true)", [mine.userId]);
    await tx.query("SELECT public.account_reported_cost_components($1, NULL::uuid, '2026-12-01T00:00:00Z', '2026-12-31T23:59:59Z', 'day', NULL, NULL)", [mine.userId]);
  }), /permission denied for function/);
  // The privileged caller (the edge function's role) is still bound to the caller's account.
  await assert.rejects(db.transaction(async (tx) => {
    await tx.query("SELECT set_config('request.jwt.claim.role', 'authenticated', true), set_config('request.jwt.claim.sub', $1, true)", [theirs.userId]);
    await tx.query("SELECT public.account_reported_cost_components($1, NULL::uuid, '2026-12-01T00:00:00Z', '2026-12-31T23:59:59Z', 'day', NULL, NULL)", [mine.userId]);
  }), /owner-scoped/);
  await db.transaction(async (tx) => {
    await tx.query("SELECT set_config('request.jwt.claim.role', 'authenticated', true), set_config('request.jwt.claim.sub', $1, true)", [mine.userId]);
    const own = await tx.query("SELECT public.account_reported_cost_components($1, NULL::uuid, '2026-12-01T00:00:00Z', '2026-12-31T23:59:59Z', 'day', NULL, NULL) AS j", [mine.userId]);
    assert.deepEqual(own.rows[0].j, []);
  });
  await assert.rejects(
    db.query("SELECT public.account_reported_cost_components($1, $2::uuid, '2026-12-01T00:00:00Z', '2026-12-31T23:59:59Z', 'week', NULL, NULL)", [mine.userId, mine.deviceId]),
    /unsupported account cost bucket/,
  );
});

test("privileges stay restricted and the install ledger records the step", async () => {
  const priv = await db.query(`SELECT
    has_function_privilege('anon', $1, 'EXECUTE') AS anon_exec,
    has_function_privilege('authenticated', $1, 'EXECUTE') AS auth_exec,
    has_function_privilege('service_role', $1, 'EXECUTE') AS svc_exec`, [FUNCTION]);
  assert.deepEqual({ ...priv.rows[0] }, { anon_exec: false, auth_exec: false, svc_exec: true });
  const ledger = await db.query("SELECT checksum FROM public.tokentracker_self_host_installations WHERE step = $1", [STEP_ID]);
  assert.equal(ledger.rows.length, 1);
  assert.match(ledger.rows[0].checksum, /^[a-f0-9]{64}$/);
});

// The hosted database carried the step-42 money-only definition with `openai`
// added outside the migration chain. Rebuild that state from the step-42 source
// and apply only this step's install block, as an existing installation does.
function moneyOnlyOutOfBandDefinition() {
  const step42 = manifestSteps().find((step) => step.id === "42-account-pricing-components").sql;
  const start = step42.indexOf("CREATE OR REPLACE FUNCTION public.account_reported_cost_components(");
  const end = step42.indexOf("$func$;", start) + "$func$;".length;
  assert.ok(start > 0 && end > start, "step 42 still defines the RPC");
  const definition = step42.slice(start, end);
  const sources = "source IN ('grok', 'cline', 'qoder') AND total_cost_usd > 0";
  assert.ok(definition.includes(sources), "step 42 source list is the one the hosted copy widened");
  return definition.replace(sources, "source IN ('grok', 'cline', 'qoder', 'openai') AND total_cost_usd > 0");
}

async function currentDefinition() {
  const result = await db.query("SELECT p.oid::text AS oid, pg_get_functiondef(p.oid) AS def FROM pg_proc p WHERE p.oid = $1::regprocedure", [FUNCTION]);
  return { oid: result.rows[0].oid, def: result.rows[0].def };
}

test("the cluster-scope payload counts the OpenAI supplement's carried money", async () => {
  const { userId } = await makeAccount();
  // qoder with reported money and a split, plus one OpenAI supplement day.
  const rows = [
    { hour_start: "2026-12-10T01:00:00Z", source: "qoder", model: "qfmodel", input_tokens: 1000, cached_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 100, reasoning_output_tokens: 0, total_tokens: 1100, billable_total_tokens: 1100, total_cost_usd: 2, conversations: 1, cache_observed_input_tokens: 0, credits: 0, cost_cny: 0 },
    { hour_start: "2026-12-10T02:00:00Z", source: "openai", model: "OpenAI", input_tokens: 100000, cached_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, total_tokens: 100000, billable_total_tokens: 100000, total_cost_usd: 7.25, conversations: 1, cache_observed_input_tokens: 0, credits: 0, cost_cny: 0 },
    // A zero-money OpenAI day carries no component at all.
    { hour_start: "2026-12-11T02:00:00Z", source: "openai", model: "OpenAI", input_tokens: 5000, cached_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, total_tokens: 5000, billable_total_tokens: 5000, total_cost_usd: 0, conversations: 1, cache_observed_input_tokens: 0, credits: 0, cost_cny: 0 },
  ];
  const vRows = JSON.stringify(rows);
  const payload = await db.query(
    "SELECT public.account_pricing_payload_from_rows($1::jsonb, NULL, 480) AS j", [vRows],
  );
  const reported = payload.rows[0].j.reported;
  assert.equal(reported.length, 2, "one qoder component and one money-only openai component");
  const openai = reported.find((row) => row.source === "openai");
  // The payload's rep CTE keeps the split columns as JSON nulls (no
  // jsonb_strip_nulls there) EXCEPT reported_total_tokens, which is a NULL
  // bigint the union types to a numeric 0-like null in JSON; the edge's
  // reportedCostsByKey handles either wire, so assert money-only semantics:
  // the money appears under BOTH carriers and no token count is invented.
  assert.deepEqual(
    ["reported_total_tokens", "unreported_total_tokens"].map((key) => Number(openai[key])),
    [0, 0],
    "no token split is invented for the supplement",
  );
  // The payload wire states the money under `reported_cost_usd` (the summary
  // edge's reportedCostOrZero reads that column for scoped payloads); the
  // account RPC's money-only rows state it under `total_cost_usd`. Assert the
  // column this wire actually carries.
  assert.equal(Number(openai.reported_cost_usd), 7.25);
  assert.equal(openai.total_cost_usd, undefined);
  assert.equal(Number(openai.bucket.slice(5, 7)), 12, "bucket follows the +480 local day");
  const qoder = reported.find((row) => row.source === "qoder");
  assert.equal(Number(qoder.reported_cost_usd), 2);
  assert.equal(Number(qoder.reported_total_tokens), 1100);
  const priv = await db.query(`SELECT
    has_function_privilege('anon', $1, 'EXECUTE') AS anon_exec,
    has_function_privilege('authenticated', $1, 'EXECUTE') AS auth_exec,
    has_function_privilege('service_role', $1, 'EXECUTE') AS svc_exec`, [PAYLOAD]);
  assert.deepEqual({ ...priv.rows[0] }, { anon_exec: false, auth_exec: false, svc_exec: true });
});

test("applying the step over the money-only definition replaces it in place", async () => {
  const { userId, deviceId } = await makeAccount();
  await insertHourly(userId, deviceId, { source: "qoder", model: "qfmodel", hour: "2026-12-10T01:00:00Z", input: 1000, cost: 1.5 });
  await insertHourly(userId, deviceId, { source: "qoder", model: "qfmodel", hour: "2026-12-10T02:00:00Z", input: 500, cost: 0 });
  await insertHourly(userId, deviceId, { source: "openai", model: "OpenAI", hour: "2026-12-10T01:00:00Z", input: 100000, cost: 7.25 });

  await db.exec(moneyOnlyOutOfBandDefinition());
  const before = await currentDefinition();
  const moneyOnly = await reported(userId);
  assert.equal(moneyOnly.length, 2, "the out-of-band shape reports qoder and openai only through positive money");
  assert.deepEqual(Object.keys(moneyOnly[0]).sort(), MONEY_ONLY_KEYS);

  const block = splitInitMigration(buildSupabaseMigrationSql()).blocks.find((entry) => entry.id === STEP_ID)?.text;
  assert.ok(block, "the generated init carries the step's install block");
  try {
    await db.query("DELETE FROM public.tokentracker_self_host_installations WHERE step = $1", [STEP_ID]);
    await db.exec(block);

    const after = await currentDefinition();
    assert.equal(after.oid, before.oid, "the function is replaced, not dropped and recreated");
    assert.match(after.def, /reported_cost_usd/);
    assert.match(after.def, /'openai'/);
    assert.doesNotMatch(after.def, /account_usage_grouped_cached/, "the canonical-rows source is back");
    const priv = await db.query(`SELECT
      has_function_privilege('anon', $1, 'EXECUTE') AS anon_exec,
      has_function_privilege('authenticated', $1, 'EXECUTE') AS auth_exec,
      has_function_privilege('service_role', $1, 'EXECUTE') AS svc_exec`, [FUNCTION]);
    assert.deepEqual({ ...priv.rows[0] }, { anon_exec: false, auth_exec: false, svc_exec: true });
    assert.equal((await db.query("SELECT count(*)::int AS n FROM public.tokentracker_self_host_installations WHERE step = $1", [STEP_ID])).rows[0].n, 1);

    const rows = await reported(userId);
    assert.deepEqual(Object.keys(one(rows, "qoder", "qfmodel")).sort(), SPLIT_KEYS);
    assert.equal(Number(one(rows, "qoder", "qfmodel").unreported_total_tokens), 500);
    assert.deepEqual(Object.keys(one(rows, "openai", "OpenAI")).sort(), MONEY_ONLY_KEYS);

    // Re-running the step is a no-op once the ledger row exists.
    await db.exec(block);
    assert.deepEqual(await currentDefinition(), after);
  } finally {
    // This test swaps the shared RPC definition and rewrites the ledger row;
    // restore the install-ledger state so later additions to this file (and
    // any reordering) never inherit the money-only body.
    await db.query("DELETE FROM public.tokentracker_self_host_installations WHERE step = $1", [STEP_ID]);
    await db.exec(splitInitMigration(buildSupabaseMigrationSql()).blocks.find((entry) => entry.id === STEP_ID)?.text);
    const restored = await currentDefinition();
    assert.ok(restored.def.includes("account_usage_canonical_rows"), "the reviewed definition is back in place");
  }
});
