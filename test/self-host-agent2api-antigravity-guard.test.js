"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { randomUUID } = require("node:crypto");
const { PGlite } = require("@electric-sql/pglite");
const { platform } = require("./helpers/self-host-fixture.cjs");
const { install } = require("../scripts/self-host/install.cjs");
const { steps } = require("../scripts/self-host/manifest.cjs");

const ROOT = path.resolve(__dirname, "..");
const MIGRATION_NAME = "20261130100000_self-host-agent2api-antigravity-guard.sql";
const ALIAS_MIGRATION_NAME = "20261130110000_self-host-agent2api-antigravity-alias-guard.sql";
const MODEL_MAP_MIGRATION_NAME = "20261130120000_self-host-agent2api-antigravity-model-map.sql";
const CROSS_DEVICE_MIGRATION_NAME = "20261130140000_self-host-agent2api-cross-device-dedup.sql";
const LEADERBOARD_MIGRATION_NAME = "20261130150000_self-host-leaderboard-agent2api-dedup.sql";
const migration = fs.readFileSync(path.join(ROOT, "migrations", MIGRATION_NAME), "utf8");
const aliasMigration = fs.readFileSync(path.join(ROOT, "migrations", ALIAS_MIGRATION_NAME), "utf8");
const modelMapMigration = fs.readFileSync(path.join(ROOT, "migrations", MODEL_MAP_MIGRATION_NAME), "utf8");
const crossDeviceMigration = fs.readFileSync(path.join(ROOT, "migrations", CROSS_DEVICE_MIGRATION_NAME), "utf8");
const leaderboardMigration = fs.readFileSync(path.join(ROOT, "migrations", LEADERBOARD_MIGRATION_NAME), "utf8");

function hourly(source, model, hourStart, total) {
  return {
    source,
    model,
    hour_start: hourStart,
    input_tokens: total,
    cached_input_tokens: 0,
    cache_creation_input_tokens: 0,
    output_tokens: 0,
    reasoning_output_tokens: 0,
    total_tokens: total,
    billable_total_tokens: total,
    total_cost_usd: 0,
    conversations: 1,
  };
}

async function insertHourly(db, deviceId, userId, row) {
  await db.query(
    `INSERT INTO public.tokentracker_hourly
      (user_id,device_id,hour_start,source,model,input_tokens,cached_input_tokens,
       cache_creation_input_tokens,output_tokens,reasoning_output_tokens,total_tokens,
       billable_total_tokens,total_cost_usd,conversations)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
    [userId, deviceId, row.hour_start, row.source, row.model, row.input_tokens,
      row.cached_input_tokens, row.cache_creation_input_tokens, row.output_tokens,
      row.reasoning_output_tokens, row.total_tokens, row.billable_total_tokens,
      row.total_cost_usd, row.conversations],
  );
}

test("Agent2API cloud guard is installed without shipping a production data repair", () => {
  assert.ok(steps().some((step) => step.id === "25-agent2api-antigravity-guard"));
  assert.ok(steps().some((step) => step.id === "26-agent2api-antigravity-alias-guard"));
  assert.ok(steps().some((step) => step.id === "27-agent2api-antigravity-model-map"));
  assert.ok(steps().some((step) => step.id === "28-agent2api-antigravity-alias-grants"));
  assert.ok(steps().some((step) => step.id === "29-agent2api-cross-device-dedup"));
  assert.ok(steps().some((step) => step.id === "30-leaderboard-agent2api-dedup"));
  assert.match(leaderboardMigration, /self_host_usage_hourly_dedup/);
  assert.match(leaderboardMigration, /tokentracker_agent2api_antigravity_model_aliases/);
  assert.doesNotMatch(leaderboardMigration, /DELETE FROM public\.tokentracker_hourly/i);
  assert.match(crossDeviceMigration, /gateway_owner/);
  assert.match(crossDeviceMigration, /DISTINCT ON \([\s\S]*h\.cache_observed_input_tokens, h\.total_cost_usd/);
  assert.match(crossDeviceMigration, /h\.source NOT IN \('cursor', 'agent2api'\)/);
  assert.doesNotMatch(crossDeviceMigration, /DELETE FROM public\.tokentracker_hourly/i);
  assert.match(modelMapMigration, /tokentracker_agent2api_antigravity_model_aliases/);
  assert.match(modelMapMigration, /geminiproorchestratorg1pro/);
  assert.match(aliasMigration, /tokentracker_hourly_antigravity_model_key_idx/);
  assert.match(aliasMigration, /regexp_replace\(lower\(ag\.model\), '\[\^a-z0-9\]\+', '', 'g'\)/);
  assert.match(migration, /tokentracker_hourly_antigravity_cover_idx/);
  assert.match(migration, /self_host_skip_agent2api_antigravity_duplicate/);
  assert.match(migration, /h\.source <> 'agent2api'/);
  assert.match(migration, /lower\(ag\.model\) = lower\(h\.model\)/);
  assert.match(migration, /DELETE FROM public\.tokentracker_account_usage_cache/);
  assert.doesNotMatch(migration, /DELETE FROM public\.tokentracker_hourly/i);
  assert.doesNotMatch(migration, /CREATE TABLE.*backup/i);
});

test("account reads hide Agent2API rows covered by Antigravity but keep real gateway traffic", async () => {
  const db = await platform();
  try {
    await install(db);
    const userId = randomUUID();
    const deviceId = randomUUID();
    await db.query("INSERT INTO auth.users(id) VALUES($1)", [userId]);
    await db.query("INSERT INTO public.tokentracker_devices(id,user_id,device_name) VALUES($1,$2,$3)", [deviceId, userId, "Guard host"]);
    await insertHourly(db, deviceId, userId, hourly("agent2api", "claude-opus-4-6-thinking", "2026-11-30T12:00:00Z", 1000));
    await insertHourly(db, deviceId, userId, hourly("antigravity", "claude-opus-4-6", "2026-11-30T12:00:00Z", 900));
    await insertHourly(db, deviceId, userId, hourly("agent2api", "glm-5.3-flash", "2026-11-30T12:00:00Z", 500));

    const result = await db.query(
      "SELECT public.account_usage_grouped($1,$2,$3,$4,$5,$6,$7) AS rows",
      [userId, [deviceId], "2026-11-30T00:00:00Z", "2026-12-01T00:00:00Z", "hour", "UTC", null],
    );
    const rows = result.rows[0].rows;
    assert.equal(rows.find((row) => row.source === "antigravity")?.total_tokens, 900);
    assert.equal(rows.find((row) => row.source === "agent2api" && row.model === "glm-5.3-flash")?.total_tokens, 500);
    assert.equal(rows.some((row) => row.source === "agent2api" && row.model === "claude-opus-4-6-thinking"), false);
  } finally {
    await db.close();
  }
});

test("one-off cleanup backs up and deletes only covered Agent2API rows", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-agent2api-cloud-cleanup-"));
  const db = new PGlite(dir);
  try {
    await db.exec(`CREATE TABLE public.tokentracker_hourly (
      user_id uuid, device_id uuid, hour_start timestamptz, source text, model text, total_tokens bigint);
      CREATE TABLE public.tokentracker_account_usage_cache (cache_key text PRIMARY KEY, result jsonb);`);
    const userId = randomUUID();
    const deviceId = randomUUID();
    await db.query("INSERT INTO public.tokentracker_hourly VALUES($1,$2,$3,$4,$5,$6)", [userId, deviceId, "2026-11-30T12:00:00Z", "agent2api", "gemini-flash-worker-agy", 1000]);
    await db.query("INSERT INTO public.tokentracker_hourly VALUES($1,$2,$3,$4,$5,$6)", [userId, deviceId, "2026-11-30T12:00:00Z", "antigravity", "antigravity-orchestrator", 900]);
    await db.query("INSERT INTO public.tokentracker_hourly VALUES($1,$2,$3,$4,$5,$6)", [userId, deviceId, "2026-11-30T12:00:00Z", "agent2api", "glm-5.3-flash", 500]);
  } finally {
    await db.close();
  }
  try {
    const run = spawnSync(process.execPath, [path.join(ROOT, "scripts/self-host/cleanup-agent2api-antigravity.cjs")], {
      env: { ...process.env, TOKENTRACKER_LOCAL_BACKEND_DIR: dir },
      encoding: "utf8",
    });
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(JSON.parse(run.stdout.trim()), {
      backupTable: "tokentracker_hourly_agent2api_antigravity_backup_20261130",
      before: 1,
      deleted: 1,
      remaining: 0,
    });
    const verify = new PGlite(dir);
    try {
      const rows = (await verify.query("SELECT source, model, total_tokens FROM public.tokentracker_hourly ORDER BY source, model")).rows;
      assert.equal(rows.length, 2);
      assert.equal(rows.some((row) => row.source === "agent2api" && row.model === "gemini-flash-worker-agy"), false);
      assert.equal(rows.some((row) => row.source === "agent2api" && row.model === "glm-5.3-flash"), true);
      assert.equal((await verify.query("SELECT count(*)::int AS n FROM public.tokentracker_hourly_agent2api_antigravity_backup_20261130")).rows[0].n, 1);
    } finally {
      await verify.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("ingest trigger rejects replayed Agent2API rows inside a covered Antigravity span", async () => {
  const db = await platform();
  try {
    await install(db);
    const userId = randomUUID();
    const deviceId = randomUUID();
    await db.query("INSERT INTO auth.users(id) VALUES($1)", [userId]);
    await db.query("INSERT INTO public.tokentracker_devices(id,user_id,device_name) VALUES($1,$2,$3)", [deviceId, userId, "Replay host"]);
    await insertHourly(db, deviceId, userId, hourly("antigravity", "antigravity-orchestrator", "2026-11-30T12:00:00Z", 900));
    await insertHourly(db, deviceId, userId, hourly("agent2api", "gemini-pro-orchestrator-g1-pro", "2026-11-30T11:45:00Z", 2000));
    const count = await db.query(
      "SELECT count(*)::int AS n FROM public.tokentracker_hourly WHERE user_id=$1 AND source='agent2api' AND model='gemini-pro-orchestrator-g1-pro'",
      [userId],
    );
    assert.equal(count.rows[0].n, 0);
  } finally {
    await db.close();
  }
});

test("account reads collapse only identical cross-device Agent2API snapshots and keep device totals additive", async () => {
  const db = await platform();
  try {
    await install(db);
    const userId = randomUUID();
    const ownerId = randomUUID();
    const copyId = randomUUID();
    const differentId = randomUUID();
    await db.query("INSERT INTO auth.users(id) VALUES($1)", [userId]);
    await db.query(
      "INSERT INTO public.tokentracker_devices(id,user_id,device_name,created_at) VALUES($1,$2,$3,$4),($5,$2,$6,$7),($8,$2,$9,$10)",
      [ownerId, userId, "Owner", "2026-11-01T00:00:00Z", copyId, "Copy", "2026-11-02T00:00:00Z", differentId, "Different", "2026-11-03T00:00:00Z"],
    );
    await insertHourly(db, ownerId, userId, hourly("agent2api", "glm-5.3-flash", "2026-11-30T12:00:00Z", 1000));
    await insertHourly(db, copyId, userId, hourly("agent2api", "glm-5.3-flash", "2026-11-30T12:00:00Z", 1000));
    await insertHourly(db, differentId, userId, hourly("agent2api", "glm-5.3-flash", "2026-11-30T12:00:00Z", 700));
    await insertHourly(db, copyId, userId, hourly("agent2api", "glm-5.3-flash", "2026-11-30T13:00:00Z", 300));

    const query = async (deviceIds) => {
      const result = await db.query(
        "SELECT public.account_usage_grouped($1,$2,$3,$4,$5,$6,$7) AS rows",
        [userId, deviceIds, "2026-11-30T00:00:00Z", "2026-12-01T00:00:00Z", "hour", "UTC", null],
      );
      return result.rows[0].rows;
    };
    const sum = (rows) => rows.reduce((total, row) => total + Number(row.total_tokens), 0);
    const accountRows = await query([ownerId, copyId, differentId]);
    assert.equal(sum(accountRows), 2000);
    assert.equal(accountRows.find((row) => row.bucket === "2026-11-30T12:00:00")?.total_tokens, 1700);
    assert.equal(accountRows.find((row) => row.bucket === "2026-11-30T13:00:00")?.total_tokens, 300);
    assert.equal(sum(await query([ownerId])), 2000);
    assert.equal(sum(await query([copyId])), 0);
    assert.equal(sum(await query([differentId])), 0);
    assert.equal(sum(await query([])), 2000);
  } finally {
    await db.close();
  }
});

test("leaderboard and badge hourly scan collapse Agent2API copies and keep the Antigravity read guard", async () => {
  const db = await platform();
  try {
    await install(db);
    const userId = randomUUID();
    const ownerId = randomUUID();
    const copyId = randomUUID();
    const differentId = randomUUID();
    await db.query("INSERT INTO auth.users(id) VALUES($1)", [userId]);
    await db.query(
      "INSERT INTO public.tokentracker_devices(id,user_id,device_name,created_at) VALUES($1,$2,$3,$4),($5,$2,$6,$7),($8,$2,$9,$10)",
      [ownerId, userId, "Owner", "2026-11-01T00:00:00Z", copyId, "Copy", "2026-11-02T00:00:00Z", differentId, "Different", "2026-11-03T00:00:00Z"],
    );
    await db.query("INSERT INTO public.tokentracker_device_machine(device_id,machine_cluster_id) VALUES($1,$2)", [ownerId, "owner-cluster"]);
    await insertHourly(db, ownerId, userId, hourly("agent2api", "glm-5.3-flash", "2026-11-30T12:00:00Z", 1000));
    await insertHourly(db, copyId, userId, hourly("agent2api", "glm-5.3-flash", "2026-11-30T12:00:00Z", 1000));
    await insertHourly(db, differentId, userId, hourly("agent2api", "glm-5.3-flash", "2026-11-30T12:00:00Z", 700));
    await insertHourly(db, copyId, userId, hourly("agent2api", "claude-opus-4-6-thinking", "2026-11-30T14:00:00Z", 900));
    await insertHourly(db, ownerId, userId, hourly("antigravity", "claude-opus-4-6", "2026-11-30T14:00:00Z", 800));

    const gatewayRows = (await db.query(
      "SELECT dev_id, total_tokens FROM public.self_host_usage_hourly_dedup($1) WHERE source='agent2api' ORDER BY total_tokens",
      [userId],
    )).rows;
    assert.deepEqual(gatewayRows.map((row) => Number(row.total_tokens)), [700, 1000]);
    assert.ok(gatewayRows.every((row) => row.dev_id === "owner-cluster"));
    const scanTotal = Number((await db.query(
      "SELECT COALESCE(SUM(total_tokens),0)::bigint AS tokens FROM public.self_host_usage_hourly_dedup($1) WHERE source='agent2api'",
      [userId],
    )).rows[0].tokens);
    const grouped = await db.query(
      "SELECT public.account_usage_grouped($1,$2,$3,$4,'hour','UTC',null) AS rows",
      [userId, [ownerId, copyId, differentId], "2026-11-30T00:00:00Z", "2026-12-01T00:00:00Z"],
    );
    const groupedTotal = grouped.rows[0].rows.filter((row) => row.source === "agent2api")
      .reduce((total, row) => total + Number(row.total_tokens), 0);
    assert.equal(scanTotal, 1700);
    assert.equal(groupedTotal, scanTotal);
    const antigravityRows = (await db.query(
      "SELECT dev_id, total_tokens FROM public.self_host_usage_hourly_dedup($1) WHERE source='antigravity'",
      [userId],
    )).rows;
    assert.equal(antigravityRows.length, 1);
    assert.equal(Number(antigravityRows[0].total_tokens), 800);
  } finally {
    await db.close();
  }
});
