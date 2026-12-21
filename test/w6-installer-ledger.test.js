// W6-E / W6-R: isolated installer ledger drills:
//   A/B/E: fresh install, repeat install, unique ledger
//   C:     real step36/37/38 out-of-band production state simulation + safe ledger compensation + upgrade to latest
//   C-neg: fail-closed when live artifacts are missing
//   D:     mid-install fault injection verifying single-transaction rollback
//   F:     tampered installed checksum rejected without replay
const test = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { fixture, platform } = require("./helpers/self-host-fixture.cjs");
const { install, digest } = require("../scripts/self-host/install.cjs");
const { steps } = require("../scripts/self-host/manifest.cjs");
const { reconcileLegacySteps } = require("../scripts/self-host/reconcile-ledger.cjs");

// 台账 checksum 的唯一定义在 install.cjs（先归一 CRLF 再 sha256）。这里直接复用，
// 不再各算一遍：工作树行尾是 CRLF 时，裸 createHash(sql) 与台账值不等，会把
// 「校验契约」误判成 36/37/38 迁移漂移。

test("W6-E A/B/E & F: fresh install, repeat install, idempotent ledger and checksum tampering", async (t) => {
  const instance = await fixture();
  t.after(() => instance.close());
  const count = async () => Number((await instance.db.query(
    "SELECT count(*)::int AS n FROM public.tokentracker_self_host_installations")).rows[0].n);

  const first = await count();
  assert.equal(first, steps().length);
  await install(instance.db);
  assert.equal(await count(), first, "repeat install must not append or replay");
  const rows = (await instance.db.query(
    "SELECT step FROM public.tokentracker_self_host_installations ORDER BY step")).rows;
  assert.equal(new Set(rows.map((row) => row.step)).size, rows.length);

  const step = steps().find((entry) => entry.id.startsWith("36-"));
  await instance.db.query(
    "UPDATE public.tokentracker_self_host_installations SET checksum='tampered' WHERE step=$1",
    [step.id]);
  await assert.rejects(install(instance.db), /Installed step has changed/);
  await instance.db.query(
    "UPDATE public.tokentracker_self_host_installations SET checksum=$1 WHERE step=$2",
    [digest(step.sql), step.id]);
  await install(instance.db);
});

async function installUpToStep(db, maxStepId) {
  await db.exec(`
    CREATE TABLE IF NOT EXISTS public.tokentracker_self_host_installations(
      step text PRIMARY KEY,checksum text NOT NULL,installed_at timestamptz NOT NULL DEFAULT clock_timestamp());
    ALTER TABLE public.tokentracker_self_host_installations ENABLE ROW LEVEL SECURITY;
    REVOKE ALL ON public.tokentracker_self_host_installations FROM PUBLIC,anon,authenticated;
    GRANT ALL ON public.tokentracker_self_host_installations TO project_admin;
  `);
  const list = steps();
  const stopIdx = list.findIndex((s) => s.id === maxStepId);
  assert.ok(stopIdx >= 0, `missing ${maxStepId}`);
  for (const step of list.slice(0, stopIdx + 1)) {
    await db.exec(step.sql);
    await db.query(
      "INSERT INTO public.tokentracker_self_host_installations(step, checksum) VALUES ($1, $2)",
      [step.id, digest(step.sql)],
    );
  }
}

test("W6-E C & D: safe step36-38 compensation preserves device snapshots and upgrades cleanly; mid-install fault rolls back", async (t) => {
  const db = await platform();
  t.after(() => db.close());

  // 1) Replicate production state: ledger stops at 35-claims-revision.
  await installUpToStep(db, "35-claims-revision");
  const ledgerBefore = Number((await db.query("SELECT count(*)::int AS n FROM public.tokentracker_self_host_installations")).rows[0].n);

  // Negative check: compensating BEFORE 36/37/38 SQL actually ran must FAIL CLOSED.
  await assert.rejects(reconcileLegacySteps(db, { apply: true }), /Refusing ledger compensation/);
  assert.equal(Number((await db.query("SELECT count(*)::int AS n FROM public.tokentracker_self_host_installations")).rows[0].n), ledgerBefore);

  // 2) Apply 36, 37, 38 out-of-band without writing ledger rows.
  const allSteps = steps();
  for (const id of ["36-trae-cn-bill-credits", "37-leaderboard-account-first", "38-leaderboard-trae-cn-hourly-source"]) {
    const step = allSteps.find((s) => s.id === id);
    await db.exec(step.sql);
  }

  // Seed live snapshot rows (account + device) and two independent machines for trae-cn.
  const owner = randomUUID();
  const devA = randomUUID();
  const devB = randomUUID();
  await db.query("INSERT INTO auth.users(id) VALUES($1)", [owner]);
  await db.query("INSERT INTO tokentracker_devices(id,user_id,device_name,platform,machine_id) VALUES ($1,$2,'mac','darwin',$3),($4,$2,'pc','win32',$5)",
    [devA, owner, randomUUID(), devB, randomUUID()]);
  await db.query(`INSERT INTO public.tokentracker_hourly
    (user_id,device_id,hour_start,source,model,input_tokens,cached_input_tokens,
     cache_creation_input_tokens,output_tokens,reasoning_output_tokens,total_tokens,
     billable_total_tokens,conversations,total_cost_usd)
    VALUES ($1,$2,'2026-08-01T00:00:00Z','trae-cn','glm-5.2',1000,0,0,0,0,1000,1000,1,0),
           ($1,$3,'2026-08-01T00:00:00Z','trae-cn','glm-5.2',600,0,0,0,0,600,600,1,0)`,
  [owner, devA, devB]);
  await db.query(`INSERT INTO public.tokentracker_leaderboard_snapshots
    (user_id,period,from_day,to_day,rank,total_tokens,estimated_cost_usd,display_name,is_public,device_id,device_label)
    VALUES ($1,'week','2026-08-01','2026-08-07',1,1600,1.0,'u',true,'',''),
           ($1,'week','2026-08-01','2026-08-07',1,1000,0.6,'u · mac',true,$2,'mac')`,
  [owner, devA]);

  // Step 38's MAX semantics give 1000 before step 39.
  assert.equal(Number((await db.query("SELECT COALESCE(sum(total_tokens),0)::bigint AS n FROM public.leaderboard_hourly_dedup_v2('2026-01-01','2027-01-01') WHERE user_id=$1", [owner])).rows[0].n), 1000);

  // 3) Dry-run then apply safe compensation.
  const dryRun = await reconcileLegacySteps(db, { apply: false });
  assert.equal(dryRun.applied, false);
  assert.ok(dryRun.steps.every((s) => s.status === "eligible_dry_run"));
  assert.equal(Number((await db.query("SELECT count(*)::int AS n FROM public.tokentracker_self_host_installations")).rows[0].n), ledgerBefore);

  const applied = await reconcileLegacySteps(db, { apply: true });
  assert.equal(applied.applied, true);
  assert.ok(applied.steps.every((s) => s.status === "registered"));
  assert.equal(Number((await db.query("SELECT count(*)::int AS n FROM public.tokentracker_self_host_installations")).rows[0].n), ledgerBefore + 3);
  // Device snapshot row MUST NOT be deleted by compensation!
  assert.equal(Number((await db.query("SELECT count(*)::int AS n FROM public.tokentracker_leaderboard_snapshots WHERE user_id=$1 AND device_id<>''", [owner])).rows[0].n), 1);

  // 4) Fault-injection rollback test (W6-E D): simulate a failing upgrade inside install transaction.
  await assert.rejects(db.transaction(async (tx) => {
    const { buildSql } = require("../scripts/self-host/install.cjs");
    await tx.exec(buildSql({ transactional: false }));
    await tx.exec("SELECT 1 / 0");
  }), /division by zero/);
  // Ledger count and step46 table must be completely rolled back!
  assert.equal(Number((await db.query("SELECT count(*)::int AS n FROM public.tokentracker_self_host_installations")).rows[0].n), ledgerBefore + 3);
  assert.equal((await db.query("SELECT to_regclass('public.tokentracker_leaderboard_pricing_daily_v1') AS t")).rows[0].t, null);

  // 5) Real upgrade from 38 -> latest (47) preserves device snapshots and activates step39+ cluster semantics.
  await install(db);
  assert.equal(Number((await db.query("SELECT count(*)::int AS n FROM public.tokentracker_self_host_installations")).rows[0].n), allSteps.length);
  assert.equal(Number((await db.query("SELECT count(*)::int AS n FROM public.tokentracker_leaderboard_snapshots WHERE user_id=$1 AND device_id<>''", [owner])).rows[0].n), 1,
    "upgrade after compensation must not re-run step37 DELETE");
  assert.equal(Number((await db.query("SELECT COALESCE(sum(total_tokens),0)::bigint AS n FROM public.leaderboard_hourly_dedup_v2('2026-01-01','2027-01-01') WHERE user_id=$1", [owner])).rows[0].n), 1600,
    "step39+ cluster semantics must not be overwritten by step38");
});
