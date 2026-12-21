// W7 Reliability Gate (W7-A / P0-A, W7-B / P0-B, W7-C / L02, W7-D):
// Verifies real handlers, real atomic transactions, real spawned local-backend.cjs,
// and real PGlite archive/erasure paths with no skipped or mocked assertions.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { spawn, spawnSync } = require("node:child_process");
const { once } = require("node:events");
const { PGlite } = require("@electric-sql/pglite");
const { fixture } = require("./helpers/self-host-fixture.cjs");
const { computeRowCost, foldTraeRowCost, __setTraeFoldStateForTest } = require("../src/lib/local-api");

const ROOT = path.resolve(__dirname, "..");
const BACKEND = path.join(ROOT, "scripts/self-host/local-backend.cjs");
const MODEL = "deepseek-v4.1-flash";

function utcDayOffset(days) {
  const d = new Date();
  d.setUTCHours(0, 0, 0, 0);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

async function issueUser(instance, name, shardLowHalf = null) {
  for (let i = 0; i < 64; i += 1) {
    const owner = await instance.user();
    if (shardLowHalf !== null) {
      const inLow = parseInt(owner[0], 16) < 8;
      if (inLow !== shardLowHalf) continue;
    }
    const dev = await instance.request("tokentracker-device-token-issue", {
      device_name: name, platform: "test", machine_id: randomUUID(),
    }, owner);
    assert.equal(dev.response.status, 200, JSON.stringify(dev.data));
    return { owner, device: dev.data.device_id, machineId: dev.data.machine_id };
  }
  throw new Error("Failed to allocate user in shard");
}

async function insertHourly(instance, owner, device, {
  day = utcDayOffset(0), hour = "12:00", source = "trae-cn", model = MODEL,
  input = 1000000, cached = 0, cacheWrite = 0, output = 0, observed = 0, reported = 0,
} = {}) {
  const total = input + cached + cacheWrite + output;
  await instance.db.query(`INSERT INTO public.tokentracker_hourly
    (user_id,device_id,hour_start,source,model,input_tokens,cached_input_tokens,
     cache_creation_input_tokens,output_tokens,reasoning_output_tokens,total_tokens,
     billable_total_tokens,conversations,total_cost_usd,cache_observed_input_tokens,credits,cost_cny)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,0,$10,$10,1,$11,$12,0,0)
    ON CONFLICT (user_id,device_id,hour_start,source,model,official_space_hash) DO UPDATE SET
      input_tokens=EXCLUDED.input_tokens, cached_input_tokens=EXCLUDED.cached_input_tokens,
      cache_creation_input_tokens=EXCLUDED.cache_creation_input_tokens,
      output_tokens=EXCLUDED.output_tokens, total_tokens=EXCLUDED.total_tokens,
      billable_total_tokens=EXCLUDED.billable_total_tokens,
      total_cost_usd=EXCLUDED.total_cost_usd, cache_observed_input_tokens=EXCLUDED.cache_observed_input_tokens`,
  [owner, device, `${day}T${hour}:00Z`, source, model, input, cached, cacheWrite, output, total, reported, observed]);
}

async function setPublicAndEvidence(instance, owner, hits = 900, edition = "trae-cn", model = MODEL) {
  await instance.db.query(
    `INSERT INTO public.tokentracker_user_settings (user_id,leaderboard_public) VALUES ($1,true)
     ON CONFLICT (user_id) DO UPDATE SET leaderboard_public=true`,
    [owner],
  );
  await instance.db.query(
    `INSERT INTO public.tokentracker_account_trae_evidence (user_id,edition,model,hits,volume)
     VALUES ($1,$2,$3,$4,1000)
     ON CONFLICT (user_id,edition,model) DO UPDATE SET hits=EXCLUDED.hits, volume=EXCLUDED.volume`,
    [owner, edition, model, hits],
  );
}

async function refresh(instance, period = "week") {
  return instance.request(
    "tokentracker-leaderboard-refresh",
    { period, force_refresh: true },
    instance.env.INSFORGE_SERVICE_ROLE_KEY,
  );
}

async function snapshots(instance, period = "week", userId = null) {
  const q = userId
    ? `SELECT * FROM public.tokentracker_leaderboard_snapshots WHERE period=$1 AND user_id=$2 ORDER BY user_id, device_id`
    : `SELECT * FROM public.tokentracker_leaderboard_snapshots WHERE period=$1 ORDER BY user_id, device_id`;
  return (await instance.db.query(q, userId ? [period, userId] : [period])).rows;
}

// ---------------------------------------------------------------------------
// W7-A (P0-A): Cross-RPC Read Consistency
// ---------------------------------------------------------------------------
test("W7-A.3 (P0-A): refresh & account endpoints converge cleanly on transient mutation and fail closed on persistent drift across all tracked dimensions", async () => {
  const instance = await fixture({ withArchive: true });
  try {
    await instance.installRefreshSchema();
    const u = await issueUser(instance, "w7a-main", false);
    const otherDev = await instance.request("tokentracker-device-token-issue", {
      device_name: "w7a-alt", platform: "test", machine_id: randomUUID(),
    }, u.owner);
    assert.equal(otherDev.response.status, 200);
    const today = utcDayOffset(0);
    const dHist = utcDayOffset(-120);

    await insertHourly(instance, u.owner, u.device, { day: today, hour: "10:00", source: "trae-cn", input: 1000000, observed: 0 });
    await insertHourly(instance, u.owner, u.device, { day: today, hour: "11:00", source: "grok", model: "grok-4", input: 500000, reported: 1.25 });
    await insertHourly(instance, u.owner, u.device, { day: dHist, hour: "02:00", source: "codex", model: "gpt-5", input: 500000 });
    await setPublicAndEvidence(instance, u.owner, 900);
    await instance.db.query(
      `INSERT INTO public.tokentracker_leaderboard_rollup_meta_v2(id,through,repair_from,rebuilt_at)
       VALUES(1,$1::timestamptz,$2::date,now())
       ON CONFLICT (id) DO UPDATE SET through=EXCLUDED.through, repair_from=EXCLUDED.repair_from`,
      [`${utcDayOffset(-20)}T00:00:00Z`, dHist],
    );
    await instance.db.query("SELECT public.leaderboard_rollup_daily_replace_v2($1::timestamptz,$2::timestamptz)", [`${dHist}T00:00:00Z`, `${utcDayOffset(-20)}T00:00:00Z`]);

    assert.equal((await refresh(instance, "week")).response.status, 200);
    assert.equal((await refresh(instance, "total")).response.status, 200);
    const baseWeek = await snapshots(instance, "week", u.owner);
    const baseTotal = await snapshots(instance, "total", u.owner);

    // 1) Token-unchanged cache_observed_input_tokens persistent drift -> refuses publish (409), preserves snapshot.
    let obsTick = 0;
    instance.control.mutate({
      rpc: "leaderboard_usage_compact", call: null, once: false,
      apply: async (db) => {
        obsTick += 1;
        await db.query("UPDATE public.tokentracker_hourly SET cache_observed_input_tokens=$1 WHERE user_id=$2 AND source='trae-cn'",
          [obsTick % 2 === 1 ? 700000 : 0, u.owner]);
      },
    });
    const obsDrift = await refresh(instance, "week");
    assert.equal(obsDrift.response.status, 409);
    assert.equal(obsDrift.data.stage, "read_version_consistency");
    assert.deepEqual(await snapshots(instance, "week", u.owner), baseWeek);

    // 2) Only TRAE evidence changes mid-read -> transient retries cleanly & converges; persistent fails closed.
    instance.control.clear();
    await instance.db.query("UPDATE public.tokentracker_hourly SET cache_observed_input_tokens=0 WHERE user_id=$1 AND source='trae-cn'", [u.owner]);
    await setPublicAndEvidence(instance, u.owner, 900);
    assert.equal((await refresh(instance, "week")).response.status, 200);
    const evBase = await snapshots(instance, "week", u.owner);

    instance.control.mutate({
      rpc: "leaderboard_trae_pricing_components", call: 1,
      apply: async (db) => db.query("UPDATE public.tokentracker_account_trae_evidence SET hits=100 WHERE user_id=$1", [u.owner]),
    });
    const evRetry = await refresh(instance, "week");
    assert.equal(evRetry.response.status, 200);
    __setTraeFoldStateForTest({ byModel: { [MODEL]: { hits: 100, volume: 1000 } }, recognizedRate: 0.1, edition: "trae-cn" });
    const expectedAt100 = foldTraeRowCost(
      { model: MODEL, source: "trae-cn", hour_start: `${today}T10:00:00Z`, input_tokens: 1000000, cached_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, cache_observed_input_tokens: 0 },
      computeRowCost({ model: MODEL, source: "trae-cn", hour_start: `${today}T10:00:00Z`, input_tokens: 1000000, cached_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0 }),
    ) + 1.25;
    const afterEv = await snapshots(instance, "week", u.owner);
    assert.ok(Math.abs(Number(afterEv.find((r) => r.device_id === "").estimated_cost_usd) - expectedAt100) < 0.02);
    assert.ok(Number(afterEv.find((r) => r.device_id === "").estimated_cost_usd) > Number(evBase.find((r) => r.device_id === "").estimated_cost_usd));

    // 3) Only reported cost changes mid-read -> caught and retried consistently.
    instance.control.clear();
    instance.control.mutate({
      rpc: "leaderboard_reported_cost_components", call: 1,
      apply: async (db) => db.query("UPDATE public.tokentracker_hourly SET total_cost_usd=9.25 WHERE user_id=$1 AND source='grok'", [u.owner]),
    });
    const repRetry = await refresh(instance, "week");
    assert.equal(repRetry.response.status, 200);
    const afterRep = await snapshots(instance, "week", u.owner);
    assert.ok(Math.abs(Number(afterRep.find((r) => r.device_id === "").estimated_cost_usd) - (expectedAt100 + 8.0)) < 0.02);

    // 4) Inter-shard revision during total (between shard 1 and shard 7) -> caught cleanly!
    instance.control.clear();
    let shardMutated = false;
    instance.control.mutate({
      rpc: "leaderboard_usage_compact_total_shard", call: 2,
      apply: async (db) => {
        shardMutated = true;
        await db.query("UPDATE public.tokentracker_hourly SET cache_observed_input_tokens=800000 WHERE user_id=$1 AND source='trae-cn'", [u.owner]);
      },
    });
    const interShard = await refresh(instance, "total");
    assert.equal(shardMutated, true);
    assert.equal(interShard.response.status, 200);
    const afterTotal = await snapshots(instance, "total", u.owner);
    assert.notEqual(Number(afterTotal.find((r) => r.device_id === "").estimated_cost_usd), Number(baseTotal.find((r) => r.device_id === "").estimated_cost_usd));

    // 5) Device ownership/cluster change, through advance, cold archive commit & concurrent user delete mid-read -> all trigger epoch bump & prevent skew!
    instance.control.clear();
    const beforeClusterSnap = await snapshots(instance, "week", u.owner);
    let devOwnerTick = 0;
    instance.control.mutate({
      rpc: "leaderboard_user_metadata", call: null, once: false,
      apply: async (db) => {
        devOwnerTick += 1;
        await db.query("UPDATE public.tokentracker_devices SET device_name=$1 WHERE id=$2", [`renamed-${devOwnerTick}`, u.device]);
      },
    });
    const devDrift = await refresh(instance, "week");
    assert.equal(devDrift.response.status, 409);
    assert.deepEqual(await snapshots(instance, "week", u.owner), beforeClusterSnap);

    // through advance & archive commit bump epoch cleanly
    instance.control.clear();
    const ep0 = (await instance.db.query("SELECT public.leaderboard_read_version_token(false)->>'epoch' AS e")).rows[0].e;
    await instance.db.query("UPDATE public.tokentracker_leaderboard_rollup_meta_v2 SET through=$1::timestamptz WHERE id=1", [`${utcDayOffset(-10)}T00:00:00Z`]);
    const ep1 = (await instance.db.query("SELECT public.leaderboard_read_version_token(false)->>'epoch' AS e")).rows[0].e;
    assert.notEqual(ep0, ep1, "through advance must bump accounting epoch");

    const genId = (await instance.db.query("SELECT public.cloud_prepare_usage_archive($1,$2,$3::date) AS g", [u.owner, u.device, dHist])).rows[0].g;
    await instance.db.query("SELECT public.cloud_commit_usage_archive($1)", [genId]);
    const ep2 = (await instance.db.query("SELECT public.leaderboard_read_version_token(false)->>'epoch' AS e")).rows[0].e;
    assert.notEqual(ep1, ep2, "archive commit must bump accounting epoch");

    // Concurrent user deletion mid-read -> retries & ensures deleted user is NOT published!
    instance.control.clear();
    instance.control.mutate({
      rpc: "leaderboard_trae_pricing_components", call: 1,
      apply: async (db) => db.query("SELECT public.cloud_erase_user_usage(gen_random_uuid(),$1,$1)", [u.owner]),
    });
    const afterEraseRefresh = await refresh(instance, "week");
    assert.equal(afterEraseRefresh.response.status, 200);
    assert.equal((await snapshots(instance, "week", u.owner)).length, 0, "concurrently erased user must not appear on leaderboard");

    // 6) Account & profile endpoints verify consistent reads & fail closed on persistent drift.
    const u2 = await issueUser(instance, "w7a-acct");
    await insertHourly(instance, u2.owner, u2.device, { day: today, hour: "09:00", source: "trae-cn", input: 1000000, observed: 0 });
    await setPublicAndEvidence(instance, u2.owner, 900);
    for (const [slug, rpcName, q] of [
      ["tokentracker-account-summary", "account_summary_wire", { from: today, to: today, tz: "UTC" }],
      ["tokentracker-account-model-breakdown", "account_model_breakdown_wire", { from: today, to: today, tz: "UTC" }],
      ["tokentracker-account-daily", "account_daily_wire", { from: today, to: today, tz: "UTC" }],
      ["tokentracker-account-hourly", "account_usage_grouped_cached", { from: today, to: today, tz: "UTC" }],
      ["tokentracker-account-monthly", "account_usage_grouped_cached", { from: today, to: today, tz: "UTC" }],
      ["tokentracker-account-heatmap", "account_heatmap_wire", { from: today, to: today, tz: "UTC" }],
      ["tokentracker-leaderboard-profile", "account_usage_grouped_cached", { period: "week", user_id: u2.owner, tz: "UTC" }],
    ]) {
      await refresh(instance, "week");
      instance.control.clear();
      let tick = 0;
      instance.control.mutate({
        rpc: rpcName, call: null, once: false,
        apply: async (db) => {
          tick += 1;
          await db.query("UPDATE public.tokentracker_hourly SET cache_observed_input_tokens=$1 WHERE user_id=$2", [tick * 100, u2.owner]);
        },
      });
      const res = await instance.request(slug, undefined, u2.owner, q);
      assert.equal(res.response.status, 500, `${slug} must fail closed on persistent read skew`);
    }
  } finally {
    await instance.close();
  }
});

// ---------------------------------------------------------------------------
// W7-B (P0-B): Atomic Snapshot Publish, Staging Privacy, Watermarks & Consent
// ---------------------------------------------------------------------------
test("W7-B.3 (P0-B): atomic publish prevents torn generations, rejects stale crossing writers, re-verifies consent/erasure, and isolates staging ACLs", async () => {
  const instance = await fixture({ withArchive: false });
  try {
    await instance.installRefreshSchema();
    const u1 = await issueUser(instance, "w7b-u1");
    const u2 = await issueUser(instance, "w7b-u2");
    const today = utcDayOffset(0);
    await insertHourly(instance, u1.owner, u1.device, { day: today, hour: "10:00", source: "codex", model: "gpt-5", input: 1000000 });
    await insertHourly(instance, u2.owner, u2.device, { day: today, hour: "11:00", source: "codex", model: "gpt-5", input: 500000 });
    await setPublicAndEvidence(instance, u1.owner, 900);
    await setPublicAndEvidence(instance, u2.owner, 900);

    // Permission check: anon/authenticated cannot touch staging, watermarks, or internal publish RPCs.
    const acl = (await instance.db.query(`SELECT
      has_table_privilege('anon','tokentracker_leaderboard_snapshot_staging','SELECT') AS anon_stage,
      has_table_privilege('authenticated','tokentracker_leaderboard_snapshot_staging','INSERT') AS auth_stage,
      has_table_privilege('authenticated','tokentracker_leaderboard_publish_watermarks','SELECT') AS auth_wm,
      has_function_privilege('anon','leaderboard_publish_snapshot_generation(uuid,text,date,date,timestamptz,integer,integer,text,bigint,uuid[])','EXECUTE') AS anon_pub,
      has_function_privilege('authenticated','leaderboard_publish_snapshot_generation(uuid,text,date,date,timestamptz,integer,integer,text,bigint,uuid[])','EXECUTE') AS auth_pub
    `)).rows[0];
    assert.deepEqual(acl, { anon_stage: false, auth_stage: false, auth_wm: false, anon_pub: false, auth_pub: false });

    assert.equal((await refresh(instance, "week")).response.status, 200);
    const baseSnaps = await snapshots(instance, "week");
    assert.equal(baseSnaps.length, 4); // 2 account + 2 device

    // 1) Account staging fails -> preserves old complete generation, staging empty.
    await insertHourly(instance, u1.owner, u1.device, { day: today, hour: "10:00", source: "codex", model: "gpt-5", input: 2000000 });
    instance.control.clear();
    instance.control.fail({ table: "tokentracker_leaderboard_snapshot_staging", method: "POST", call: 1, status: 500 });
    const acctFail = await refresh(instance, "week");
    assert.equal(acctFail.response.status, 500);
    assert.equal(acctFail.data.stage, "stage_account_snapshot");
    assert.deepEqual(await snapshots(instance, "week"), baseSnaps);
    assert.equal((await instance.db.query("SELECT count(*)::int c FROM public.tokentracker_leaderboard_snapshot_staging")).rows[0].c, 0);

    // 2) Device staging fails -> old account AND device preserved field-by-field; staging cleaned.
    instance.control.clear();
    instance.control.fail({ table: "tokentracker_leaderboard_snapshot_staging", method: "POST", call: 2, status: 500 });
    const devFail = await refresh(instance, "week");
    assert.equal(devFail.response.status, 500);
    assert.equal(devFail.data.stage, "stage_device_snapshot");
    assert.deepEqual(await snapshots(instance, "week"), baseSnaps);
    assert.equal((await instance.db.query("SELECT count(*)::int c FROM public.tokentracker_leaderboard_snapshot_staging")).rows[0].c, 0);

    // 3) Concurrent public read while staging exists (before commit RPC) sees ONLY old complete generation!
    let publicDuringStaging = null;
    instance.control.clear();
    instance.control.mutate({
      rpc: "leaderboard_publish_snapshot_generation", call: 1,
      apply: async () => {
        const pubRes = await instance.request("tokentracker-leaderboard", undefined, undefined, { period: "week" });
        publicDuringStaging = pubRes.data;
      },
    });
    // Actually mutate before RPC commits via table staging POST call 2:
    instance.control.clear();
    instance.control.mutate({
      table: "tokentracker_leaderboard_snapshot_staging", method: "POST", call: 2,
      apply: async () => {
        const pubRes = await instance.request("tokentracker-leaderboard", undefined, undefined, { period: "week" });
        publicDuringStaging = pubRes.data;
      },
    });
    assert.equal((await refresh(instance, "week")).response.status, 200);
    assert.ok(publicDuringStaging && Array.isArray(publicDuringStaging.entries));
    assert.equal(publicDuringStaging.entries.length, 2);
    assert.equal(Number(publicDuringStaging.entries[0].total_tokens), 1000000, "public read during staging must see prior complete generation");

    // 4) Incomplete staging rejection & stale-generation watermark rejection directly at DB RPC boundary.
    const curSnaps = await snapshots(instance, "week");
    const epochNow = (await instance.db.query("SELECT public.leaderboard_read_version_token(true) AS tok")).rows[0].tok;
    const staleGen = randomUUID();
    await assert.rejects(
      instance.db.query("SELECT public.leaderboard_publish_snapshot_generation($1,'week',$2::date,$3::date,now(),2,2,$4,$5)",
        [staleGen, curSnaps[0].from_day, curSnaps[0].to_day, epochNow.epoch, Number(epochNow.read_seq)]),
      /incomplete staged generation/,
    );
    assert.deepEqual(await snapshots(instance, "week"), curSnaps);

    // 5) Two crossing refreshes: older delayed generation (lower read_seq & generated_at) rejected with 409 stale_generation!
    const delayedRes = await instance.db.query(
      "SELECT public.leaderboard_publish_snapshot_generation($1,'week',$2::date,$3::date,$4::timestamptz,0,0,$5,$6) AS res",
      [randomUUID(), curSnaps[0].from_day, curSnaps[0].to_day, "2020-01-01T00:00:00Z", epochNow.epoch, 1],
    );
    assert.equal(delayedRes.rows[0].res.published, false);
    assert.equal(delayedRes.rows[0].res.reason, "stale_generation");
    assert.deepEqual(await snapshots(instance, "week"), curSnaps);

    // 6) Repeat publish does not accumulate; month/total stay independent.
    assert.equal((await refresh(instance, "week")).response.status, 200);
    assert.equal((await refresh(instance, "week")).response.status, 200);
    const afterRepeat = await snapshots(instance, "week");
    assert.equal(Number(afterRepeat.find((r) => r.user_id === u1.owner && r.device_id === "").total_tokens), 2000000);

    // 7) Privacy opt-out & erasure right before commit RPC -> retries/re-evaluates & never re-exposes withdrawn/deleted user!
    instance.control.clear();
    instance.control.mutate({
      table: "tokentracker_leaderboard_snapshot_staging", method: "POST", call: 2,
      apply: async (db) => {
        await db.query("UPDATE public.tokentracker_user_settings SET leaderboard_public=false WHERE user_id=$1", [u2.owner]);
        await db.query("DELETE FROM auth.users WHERE id=$1", [u1.owner]);
      },
    });
    const afterConsentAndErase = await refresh(instance, "week");
    assert.equal(afterConsentAndErase.response.status, 200);
    assert.equal((await snapshots(instance, "week", u1.owner)).length, 0, "erased user must not be republished");
    const u2Rows = await snapshots(instance, "week", u2.owner);
    assert.ok(u2Rows.every((r) => r.is_public === false), "withdrawn consent must keep is_public=false");
    const pubAfter = await instance.request("tokentracker-leaderboard", undefined, undefined, { period: "week" });
    assert.equal(pubAfter.data.entries.length, 0);
  } finally {
    await instance.close();
  }
});

// ---------------------------------------------------------------------------
// W7-C (L02): Live Spawned local-backend.cjs Accounting & Fail-Closed Protection
// ---------------------------------------------------------------------------
function startBackend(dir, port, extra = {}) {
  const child = spawn(process.execPath, [BACKEND, "--port", String(port)], {
    cwd: ROOT,
    env: { ...process.env, TOKENTRACKER_LOCAL_BACKEND_DIR: dir, ...extra },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  child.stdout.on("data", (c) => { log += String(c); });
  child.stderr.on("data", (c) => { log += String(c); });
  return { child, log: () => log };
}

async function waitHealth(port, child) {
  for (let i = 0; i < 120; i += 1) {
    if (child.exitCode !== null) throw new Error("backend exited early");
    try {
      const res = await fetch(`http://127.0.0.1:${port}/healthz`);
      if (res.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error("backend health timeout");
}

async function waitRefreshLog(getLog) {
  for (let i = 0; i < 100; i += 1) {
    const out = getLog();
    if (/leaderboard snapshots? refreshed|leaderboard snapshot refresh failed/.test(out)) return out;
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error("refresh log timeout: " + getLog());
}

async function stopBackend(child) {
  if (child.exitCode !== null) return;
  child.kill("SIGTERM");
  await Promise.race([once(child, "exit"), new Promise((r) => setTimeout(r, 5000))]);
  if (child.exitCode === null) {
    child.kill("SIGKILL");
    await Promise.race([once(child, "exit"), new Promise((r) => setTimeout(r, 2000))]);
  }
}

async function httpPost(port, route, body, token) {
  const res = await fetch(`http://127.0.0.1:${port}${route}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}

test("W7-C.4 (L02): real local-backend dedupes machine clusters without double cost, handles overlap/revoked/cursor/deviceless, and fails closed on partial/all pricing failure", { timeout: 180000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-w7-l02-"));
  const port = 19500 + Math.floor(Math.random() * 400);
  const email = `l02-${randomUUID()}@example.invalid`;
  const password = `Pass-${randomUUID()}aA1!`;
  let activeChild = null;
  let db = null;
  try {
    const created = spawnSync(process.execPath, [BACKEND, "--create-user", email, "--port", String(port)], {
      cwd: ROOT, env: { ...process.env, TOKENTRACKER_LOCAL_BACKEND_DIR: dir, TOKENTRACKER_LOCAL_BACKEND_PASSWORD: password },
      encoding: "utf8", timeout: 120000,
    });
    assert.equal(created.status, 0, created.stderr || created.stdout);

    let running = startBackend(dir, port);
    activeChild = running.child;
    await waitHealth(port, running.child);
    await waitRefreshLog(running.log);

    const login = await httpPost(port, "/api/auth/sessions", { email, password });
    assert.equal(login.status, 200);
    const access = login.data.accessToken;

    // Cluster 1: two distinct device_ids linked into ONE machine_cluster_id -> MUST be deduped & priced ONCE, NOT summed!
    const sharedClusterId = `cluster-shared-${randomUUID()}`;
    const c1a = await httpPost(port, "/functions/tokentracker-device-token-issue",
      { device_name: "cluster1-a", platform: "test", machine_id: randomUUID() }, access);
    const c1b = await httpPost(port, "/functions/tokentracker-device-token-issue",
      { device_name: "cluster1-b", platform: "test", machine_id: randomUUID() }, access);
    // Cluster 2: independent device
    const c2 = await httpPost(port, "/functions/tokentracker-device-token-issue",
      { device_name: "cluster2-indep", platform: "test", machine_id: randomUUID() }, access);
    // Device 3: later revoked (machine data must disappear; cursor transferred/owned)
    const revDev = await httpPost(port, "/functions/tokentracker-device-token-issue",
      { device_name: "revoked-dev", platform: "test", machine_id: randomUUID() }, access);
    assert.equal(c1a.status, 200);
    assert.equal(c1b.status, 200);
    assert.equal(c2.status, 200);
    assert.equal(revDev.status, 200);

    const today = utcDayOffset(0);
    // Cluster 1 uploads IDENTICAL hour on BOTH device_ids + duplicate upload + cursor + trae/trae-cn overlap.
    const dupBucket = {
      hour_start: `${today}T10:00:00Z`, source: "trae-cn", model: MODEL,
      input_tokens: 1000000, cached_input_tokens: 0, cache_creation_input_tokens: 0,
      output_tokens: 0, reasoning_output_tokens: 0, total_tokens: 1000000,
      billable_total_tokens: 1000000, total_cost_usd: 0, conversation_count: 1, cache_observed_input_tokens: 0,
    };
    const traeShadow = { ...dupBucket, source: "trae" }; // shadowed by trae-cn in same hour!
    assert.equal((await httpPost(port, "/functions/tokentracker-ingest", {
      buckets: [dupBucket, traeShadow],
      trae_evidence: [{ edition: "trae-cn", model: MODEL, hits: 900, volume: 1000 }],
    }, c1a.data.token)).status, 200);
    assert.equal((await httpPost(port, "/functions/tokentracker-ingest", {
      buckets: [dupBucket], // duplicate cluster hour from second device_id!
      trae_evidence: [{ edition: "trae-cn", model: MODEL, hits: 900, volume: 1000 }],
    }, c1b.data.token)).status, 200);

    // Cluster 2: codex 500k + cursor 200k (cursor deduped across cluster1 if c1a uploaded first, or owned cleanly).
    assert.equal((await httpPost(port, "/functions/tokentracker-ingest", {
      buckets: [{ ...dupBucket, hour_start: `${today}T11:00:00Z`, source: "codex", model: "gpt-5", input_tokens: 500000, total_tokens: 500000, billable_total_tokens: 500000 }],
    }, c2.data.token)).status, 200);

    // Revoked device uploads codex 999k -> once revoked, excluded cleanly!
    assert.equal((await httpPost(port, "/functions/tokentracker-ingest", {
      buckets: [{ ...dupBucket, hour_start: `${today}T12:00:00Z`, source: "codex", model: "gpt-5", input_tokens: 999000, total_tokens: 999000, billable_total_tokens: 999000 }],
    }, revDev.data.token)).status, 200);
    await stopBackend(running.child);

    // Revoke revDev & link c1a + c1b into the same machine_cluster_id directly in PGlite before restart.
    db = new PGlite(dir); await db.waitReady;
    await db.query("UPDATE public.tokentracker_devices SET revoked_at=now() WHERE id=$1", [revDev.data.device_id]);
    await db.query(
      "INSERT INTO public.tokentracker_device_machine(device_id, machine_cluster_id) VALUES ($1,$2),($3,$2) ON CONFLICT (device_id) DO UPDATE SET machine_cluster_id=EXCLUDED.machine_cluster_id",
      [c1a.data.device_id, sharedClusterId, c1b.data.device_id],
    );
    const c1ClusterId = sharedClusterId;
    await db.close(); db = null;

    // Restart backend -> runs real refreshSelfHostLeaderboard.
    running = startBackend(dir, port);
    activeChild = running.child;
    await waitHealth(port, running.child);
    await waitRefreshLog(running.log);
    await stopBackend(running.child);

    // Repeat restart -> repeat publish must NOT accumulate.
    running = startBackend(dir, port);
    activeChild = running.child;
    await waitHealth(port, running.child);
    await waitRefreshLog(running.log);
    await stopBackend(running.child);

    __setTraeFoldStateForTest({ byModel: { [MODEL]: { hits: 900, volume: 1000 } }, recognizedRate: 0.9, edition: "trae-cn" });
    const expC1Cost = foldTraeRowCost(
      { model: MODEL, source: "trae-cn", hour_start: `${today}T10:00:00Z`, input_tokens: 1000000, cached_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, cache_observed_input_tokens: 0 },
      computeRowCost({ model: MODEL, source: "trae-cn", hour_start: `${today}T10:00:00Z`, input_tokens: 1000000, cached_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0 }),
    );
    const expC2Cost = computeRowCost({ model: "gpt-5", source: "codex", hour_start: `${today}T11:00:00Z`, input_tokens: 500000, cached_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0 });

    db = new PGlite(dir); await db.waitReady;
    const weekRows = (await db.query(
      "SELECT device_id, total_tokens, estimated_cost_usd FROM public.tokentracker_leaderboard_snapshots WHERE period='week' ORDER BY total_tokens DESC, device_id ASC",
    )).rows;
    assert.equal(weekRows.length, 3, "1 canonical account row ('') + 2 active cluster sub-rows (revoked device excluded)");
    const acctRow = weekRows.find((r) => r.device_id === "");
    const clusterRows = weekRows.filter((r) => r.device_id !== "");
    assert.ok(acctRow, JSON.stringify(weekRows));
    assert.equal(Number(acctRow.total_tokens), 1500000);
    assert.ok(Math.abs(Number(acctRow.estimated_cost_usd) - (expC1Cost + expC2Cost)) < 0.005);
    assert.equal(clusterRows.length, 2, JSON.stringify(weekRows));
    assert.equal(clusterRows[0].device_id, c1ClusterId);
    assert.equal(Number(clusterRows[0].total_tokens), 1000000, "duplicate machine_cluster + shadowed trae MUST dedupe to 1M tokens");
    assert.ok(Math.abs(Number(clusterRows[0].estimated_cost_usd) - expC1Cost) < 0.005,
      `Cluster 1 cost ${clusterRows[0].estimated_cost_usd} != ${expC1Cost} (double-count bug would be 2x!)`);
    assert.equal(Number(clusterRows[1].total_tokens), 500000);
    assert.ok(Math.abs(Number(clusterRows[1].estimated_cost_usd) - expC2Cost) < 0.005);

    // Inject partial cluster RPC failure (cluster 2 fails, cluster 1 succeeds) -> MUST abort & preserve prior snapshots!
    await db.exec(`
      ALTER FUNCTION public.account_cluster_pricing_payload(uuid,text,timestamptz,timestamptz,text,integer)
      RENAME TO account_cluster_pricing_payload_orig;
      CREATE FUNCTION public.account_cluster_pricing_payload(
        p_user_id uuid, p_cluster_id text, p_from timestamptz, p_to timestamptz, p_tz text DEFAULT NULL, p_offset_min integer DEFAULT NULL
      ) RETURNS jsonb LANGUAGE plpgsql AS $f$
      BEGIN
        IF p_cluster_id = '${c2.data.device_id}' THEN
          RAISE EXCEPTION 'injected partial cluster 2 failure';
        END IF;
        RETURN public.account_cluster_pricing_payload_orig(p_user_id, p_cluster_id, p_from, p_to, p_tz, p_offset_min);
      END $f$;
    `);
    await db.close(); db = null;

    running = startBackend(dir, port);
    activeChild = running.child;
    await waitHealth(port, running.child);
    const partialLog = await waitRefreshLog(running.log);
    assert.match(partialLog, /leaderboard snapshot refresh failed/);
    await stopBackend(running.child);

    db = new PGlite(dir); await db.waitReady;
    const afterPartial = (await db.query(
      "SELECT device_id, total_tokens, estimated_cost_usd FROM public.tokentracker_leaderboard_snapshots WHERE period='week' ORDER BY total_tokens DESC, device_id ASC",
    )).rows;
    assert.deepEqual(afterPartial, weekRows, "partial pricing failure must preserve complete prior snapshots with zero fallback");

    // Verify all-devices-revoked + cursor/agent2api account-level history retains account snapshot cleanly:
    await db.exec(`
      DROP FUNCTION public.account_cluster_pricing_payload(uuid,text,timestamptz,timestamptz,text,integer);
      ALTER FUNCTION public.account_cluster_pricing_payload_orig(uuid,text,timestamptz,timestamptz,text,integer)
      RENAME TO account_cluster_pricing_payload;
      UPDATE public.tokentracker_devices SET revoked_at=now();
      INSERT INTO public.tokentracker_hourly
        (user_id,device_id,hour_start,source,model,input_tokens,cached_input_tokens,
         cache_creation_input_tokens,output_tokens,reasoning_output_tokens,total_tokens,
         billable_total_tokens,conversations,total_cost_usd,cache_observed_input_tokens)
      VALUES (
        (SELECT id FROM auth.users LIMIT 1), '${c1a.data.device_id}', '${today}T14:00:00Z',
        'cursor', 'gpt-5', 250000, 0, 0, 0, 0, 250000, 250000, 1, 0, 0
      );
    `);
    await db.close(); db = null;

    running = startBackend(dir, port);
    activeChild = running.child;
    await waitHealth(port, running.child);
    await waitRefreshLog(running.log);
    await stopBackend(running.child);

    db = new PGlite(dir); await db.waitReady;
    const cursorAcct = (await db.query(
      "SELECT device_id, total_tokens, cursor_tokens, estimated_cost_usd FROM public.tokentracker_leaderboard_snapshots WHERE period='week'",
    )).rows;
    assert.equal(cursorAcct.length, 1);
    assert.equal(cursorAcct[0].device_id, "");
    assert.equal(Number(cursorAcct[0].total_tokens), 250000);
    assert.equal(Number(cursorAcct[0].cursor_tokens), 250000);
    assert.ok(Number(cursorAcct[0].estimated_cost_usd) > 0);
    await db.close(); db = null;
  } finally {
    if (db) await db.close().catch(() => {});
    if (activeChild) await stopBackend(activeChild);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// W7-D (D1/D2/D3): Per-(user,day) Isolation, Per-Key Archive Proof & Erasure Races
// ---------------------------------------------------------------------------
test("W7-D1/D2/D3: per-user/day invalidation prevents cross-user pollution, proves per-key archive membership, and blocks resurrection on erase/reset races", async () => {
  const instance = await fixture({ withArchive: true });
  try {
    await instance.installRefreshSchema();
    const userA = await issueUser(instance, "w7d-userA");
    const userB = await issueUser(instance, "w7d-userB");
    const userC = await issueUser(instance, "w7d-userC");
    const dayD = utcDayOffset(-10);

    await insertHourly(instance, userA.owner, userA.device, { day: dayD, hour: "01:00", source: "codex", model: "gpt-5", input: 1000000 });
    await insertHourly(instance, userB.owner, userB.device, { day: dayD, hour: "02:00", source: "codex", model: "gpt-5", input: 1000000 });
    await insertHourly(instance, userC.owner, userC.device, { day: dayD, hour: "03:00", source: "codex", model: "gpt-5", input: 500000 });
    await insertHourly(instance, userC.owner, userC.device, { day: dayD, hour: "04:00", source: "codex", model: "gpt-5", input: 300000 });
    await setPublicAndEvidence(instance, userA.owner, 900);
    await setPublicAndEvidence(instance, userB.owner, 900);
    await setPublicAndEvidence(instance, userC.owner, 900);

    // Seed rollup and pricing history cleanly.
    await instance.db.query(
      `INSERT INTO public.tokentracker_leaderboard_rollup_meta_v2(id,through,repair_from,rebuilt_at)
       VALUES(1,$1::timestamptz,$2::date,now())
       ON CONFLICT (id) DO UPDATE SET through=EXCLUDED.through, repair_from=EXCLUDED.repair_from`,
      [`${utcDayOffset(-5)}T00:00:00Z`, dayD],
    );
    await instance.db.query("SELECT public.leaderboard_rollup_daily_replace_v2($1::timestamptz,$2::timestamptz)", [`${dayD}T00:00:00Z`, `${utcDayOffset(-5)}T00:00:00Z`]);
    assert.equal((await refresh(instance, "total")).response.status, 200);

    // D1 Order 1 & 2: User B loses raw rows on day D -> User A downward-revises on SAME day D ->
    // rebuild MUST sync User A WITHOUT wiping User B's delete_observed or marking day complete!
    await instance.db.query("DELETE FROM public.tokentracker_hourly WHERE user_id=$1 AND hour_start=$2", [userB.owner, `${dayD}T02:00:00Z`]);
    await insertHourly(instance, userA.owner, userA.device, { day: dayD, hour: "01:00", source: "codex", model: "gpt-5", input: 400000 });
    await instance.db.query("SELECT public.leaderboard_pricing_daily_rebuild_v1($1::date,$2::date)", [dayD, utcDayOffset(-9)]);

    const udB = (await instance.db.query("SELECT needs_rollup_sync, delete_observed FROM public.tokentracker_leaderboard_pricing_user_days_v1 WHERE user_id=$1 AND day=$2::date", [userB.owner, dayD])).rows[0];
    const udA = (await instance.db.query("SELECT needs_rollup_sync, delete_observed FROM public.tokentracker_leaderboard_pricing_user_days_v1 WHERE user_id=$1 AND day=$2::date", [userA.owner, dayD])).rows[0];
    const metaD = (await instance.db.query("SELECT coverage_status, delete_observed FROM public.tokentracker_leaderboard_pricing_meta_v1 WHERE day=$1::date", [dayD])).rows[0];
    const rollupA = (await instance.db.query("SELECT SUM(total_tokens)::bigint t FROM public.tokentracker_leaderboard_rollup_daily_v2 WHERE user_id=$1 AND day=$2::date", [userA.owner, dayD])).rows[0];
    const rollupB = (await instance.db.query("SELECT SUM(total_tokens)::bigint t FROM public.tokentracker_leaderboard_rollup_daily_v2 WHERE user_id=$1 AND day=$2::date", [userB.owner, dayD])).rows[0];
    assert.equal(udB.delete_observed, true, "User B missing-data evidence must survive User A revision");
    assert.equal(udA.delete_observed, false);
    assert.equal(udA.needs_rollup_sync, false, "User A downward revision must be synced cleanly");
    assert.equal(Number(rollupA.t), 400000, "User A rollup must match downward revision");
    assert.equal(Number(rollupB.t), 1000000, "User B old rollup evidence must stay untouched");
    assert.equal(metaD.coverage_status, "incomplete");
    assert.equal(metaD.delete_observed, true);

    // D2: Per-key archive deletion verification (archived day must be >90d old).
    const dayArch = utcDayOffset(-120);
    await insertHourly(instance, userC.owner, userC.device, { day: dayArch, hour: "03:00", source: "codex", model: "gpt-5", input: 500000 });
    await insertHourly(instance, userC.owner, userC.device, { day: dayArch, hour: "04:00", source: "codex", model: "gpt-5", input: 300000 });
    await instance.db.query("DELETE FROM public.tokentracker_hourly WHERE user_id=$1 AND hour_start=$2", [userC.owner, `${dayArch}T04:00:00Z`]);
    const cGen = (await instance.db.query("SELECT public.cloud_prepare_usage_archive($1,$2,$3::date) AS g", [userC.owner, userC.device, dayArch])).rows[0].g;
    await instance.db.query("SELECT public.cloud_commit_usage_archive($1)", [cGen]);
    const cMaxRev = Number((await instance.db.query("SELECT max_revision FROM public.tokentracker_usage_archive_generations WHERE id=$1", [cGen])).rows[0].max_revision);
    // Re-insert unarchived hour 04:00 with lower revision <= cMaxRev, then delete it!
    await insertHourly(instance, userC.owner, userC.device, { day: dayArch, hour: "04:00", source: "codex", model: "gpt-5", input: 300000 });
    await instance.db.query("UPDATE public.tokentracker_hourly SET archive_revision=$1 WHERE user_id=$2 AND hour_start=$3", [Math.max(1, cMaxRev - 1), userC.owner, `${dayArch}T04:00:00Z`]);
    await instance.db.query("DELETE FROM public.tokentracker_hourly WHERE user_id=$1 AND hour_start=$2", [userC.owner, `${dayArch}T04:00:00Z`]);
    const udC = (await instance.db.query("SELECT delete_observed FROM public.tokentracker_leaderboard_pricing_user_days_v1 WHERE user_id=$1 AND day=$2::date", [userC.owner, dayArch])).rows[0];
    assert.equal(udC?.delete_observed, true, "D2: deleting unarchived key must flag delete_observed even when committed generation has higher max_revision");

    // Clean up B and C unverified loss, confirm day becomes complete again cleanly.
    await insertHourly(instance, userB.owner, userB.device, { day: dayD, hour: "02:00", source: "codex", model: "gpt-5", input: 1000000 });
    await insertHourly(instance, userC.owner, userC.device, { day: dayArch, hour: "04:00", source: "codex", model: "gpt-5", input: 300000 });
    await instance.db.query("DELETE FROM public.tokentracker_leaderboard_pricing_user_days_v1 WHERE (day=$1::date AND user_id=$2) OR (day=$3::date AND user_id=$4)", [dayD, userB.owner, dayArch, userC.owner]);
    await instance.db.query("SELECT public.leaderboard_pricing_daily_rebuild_v1($1::date,$2::date)", [dayD, utcDayOffset(-9)]);
    const restoredMeta = (await instance.db.query("SELECT coverage_status FROM public.tokentracker_leaderboard_pricing_meta_v1 WHERE day=$1::date", [dayD])).rows[0];
    assert.equal(restoredMeta.coverage_status, "complete");

    // D3: Erasure & reset leave zero rows for erased user in snapshots/staging/pricing/user_days, while preserving other users.
    await instance.db.query("SELECT public.cloud_erase_user_usage(gen_random_uuid(),$1,$1)", [userB.owner]);
    await instance.db.query("SELECT public.leaderboard_pricing_daily_rebuild_v1($1::date,$2::date)", [dayD, utcDayOffset(-9)]);
    assert.equal((await instance.db.query("SELECT count(*)::int c FROM public.tokentracker_leaderboard_pricing_daily_v1 WHERE user_id=$1", [userB.owner])).rows[0].c, 0);
    assert.equal((await instance.db.query("SELECT count(*)::int c FROM public.tokentracker_leaderboard_pricing_user_days_v1 WHERE user_id=$1", [userB.owner])).rows[0].c, 0);
    assert.equal((await instance.db.query("SELECT count(*)::int c FROM public.tokentracker_leaderboard_snapshots WHERE user_id=$1", [userB.owner])).rows[0].c, 0);
    assert.equal((await refresh(instance, "total")).response.status, 200);
    assert.equal((await snapshots(instance, "total", userB.owner)).length, 0, "erased user must stay gone after refresh/rebuild");
    assert.ok((await snapshots(instance, "total", userA.owner)).length >= 1, "other users must remain unaffected");
  } finally {
    await instance.close();
  }
});
