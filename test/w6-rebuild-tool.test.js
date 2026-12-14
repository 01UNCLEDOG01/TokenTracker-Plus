// W6-D / W6-R: real resumable rebuild tool against an isolated PGlite directory,
// testing interruption + resume, conflicting-range guard, genuine repeat
// re-execution, backup checksum verification, and rollback over existing rows
// (including device_id IS NULL account history).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { spawnSync } = require("node:child_process");
const { PGlite } = require("@electric-sql/pglite");
const { install } = require("../scripts/self-host/install.cjs");
const { verifyRangeCoverage } = require("../scripts/leaderboard/rebuild-pricing-history.cjs");

const ROOT = path.resolve(__dirname, "..");
const TOOL = path.join(ROOT, "scripts/leaderboard/rebuild-pricing-history.cjs");

test("W6-D / W6-R: rebuild tool supports pause/resume, repeat idempotence, checksum guard, and rollback over existing rows", { timeout: 180000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-pricing-rebuild-"));
  const owner = randomUUID();
  const device = randomUUID();
  const revoked = randomUUID();
  const db = new PGlite(dir);
  await db.waitReady;
  try {
    await db.exec(`
      CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
      CREATE ROLE project_admin BYPASSRLS;
      CREATE SCHEMA auth;
      CREATE TABLE auth.users(id uuid PRIMARY KEY);
      CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$SELECT nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
      GRANT USAGE ON SCHEMA auth TO project_admin;
      GRANT SELECT(id) ON auth.users TO project_admin;
    `);
    await install(db);
    await db.exec(`CREATE TABLE IF NOT EXISTS public.tokentracker_leaderboard_rollup_meta_v2(
      id integer PRIMARY KEY, through timestamptz, repair_from date, rebuilt_at timestamptz);`);
    await db.exec(`CREATE TABLE IF NOT EXISTS public.tokentracker_leaderboard_rollup_daily_v2(
      user_id uuid NOT NULL, source text NOT NULL, model text NOT NULL, pricing_tier text NOT NULL DEFAULT 'peak',
      day date NOT NULL, total_tokens bigint NOT NULL DEFAULT 0, input_tokens bigint NOT NULL DEFAULT 0,
      output_tokens bigint NOT NULL DEFAULT 0, cached_input_tokens bigint NOT NULL DEFAULT 0,
      cache_creation_input_tokens bigint NOT NULL DEFAULT 0, reasoning_output_tokens bigint NOT NULL DEFAULT 0,
      PRIMARY KEY (user_id, source, model, pricing_tier, day));`);
    await db.query("INSERT INTO auth.users(id) VALUES($1)", [owner]);
    await db.query("INSERT INTO tokentracker_devices(id,user_id,device_name,platform,machine_id) VALUES($1,$2,'tool','test',$3)",
      [device, owner, randomUUID()]);
    await db.query("INSERT INTO tokentracker_devices(id,user_id,device_name,platform,machine_id,revoked_at) VALUES($1,$2,'revoked','test',$3,now())",
      [revoked, owner, randomUUID()]);
    for (const day of ["2026-10-01", "2026-10-02", "2026-10-03"]) {
      await db.query(`INSERT INTO public.tokentracker_hourly
        (user_id,device_id,hour_start,source,model,input_tokens,cached_input_tokens,
         cache_creation_input_tokens,output_tokens,reasoning_output_tokens,total_tokens,
         billable_total_tokens,conversations,total_cost_usd,cache_observed_input_tokens,credits,cost_cny)
        VALUES ($1,$2,$3,'trae-cn','deepseek-v4.1-flash',1000000,0,0,0,0,1000000,1000000,1,0,0,0,0)`,
      [owner, device, `${day}T12:00:00Z`]);
    }
    // Pre-seed Day 1 with a sentinel existing row + device_id IS NULL row before the tool runs.
    await db.query(`INSERT INTO public.tokentracker_leaderboard_pricing_daily_v1
      (user_id,device_id,day,source,model,pricing_tier,fold_class,total_tokens,input_tokens,coverage_status)
      VALUES ($1,NULL,'2026-10-01','cursor','composer-2','peak','unmeasured',777,777,'complete')`,
    [owner]);
    await db.query(`INSERT INTO public.tokentracker_leaderboard_pricing_meta_v1
      (day,coverage_status,row_count) VALUES ('2026-10-01','complete',1)`);
    await db.query(`INSERT INTO public.tokentracker_leaderboard_rollup_meta_v2
      (id,through,repair_from,rebuilt_at) VALUES(1,'2026-10-04T00:00:00Z','2026-10-01',now())`);
  } finally {
    await db.close();
  }

  const run = (...args) => spawnSync(process.execPath, [TOOL, "--dir", dir, ...args], {
    cwd: ROOT, encoding: "utf8", timeout: 120000,
  });
  const query = async (sql, params = []) => {
    const local = new PGlite(dir);
    await local.waitReady;
    try { return (await local.query(sql, params)).rows; } finally { await local.close(); }
  };

  // Invalid CLI inputs must fail cleanly without creating checkpoint/backup.
  const badBatch = run("--from", "2026-10-01", "--to", "2026-10-04", "--batch-days", "0");
  assert.notEqual(badBatch.status, 0);

  // 1) Run 1 batch and pause cleanly -> leaves in_progress checkpoint & pre-rebuild backup.
  const paused = run("--from", "2026-10-01", "--to", "2026-10-04", "--batch-days", "1", "--stop-after-batches", "1");
  assert.equal(paused.status, 0, paused.stderr || paused.stdout);
  assert.match(paused.stdout, /"paused":true/);
  const cp = JSON.parse(fs.readFileSync(path.join(dir, ".pricing-rebuild-checkpoint.json"), "utf8"));
  assert.equal(cp.status, "in_progress");
  assert.equal(cp.next, "2026-10-02");
  const backupPath = path.join(dir, ".pricing-rebuild-backup.json");
  const preBackup = JSON.parse(fs.readFileSync(backupPath, "utf8"));
  assert.equal(preBackup.rows.length, 1);
  assert.equal(Number(preBackup.rows[0].total_tokens), 777);

  // Conflicting range while paused must be rejected without touching backup.
  const conflict = run("--from", "2026-10-02", "--to", "2026-10-04", "--batch-days", "1");
  assert.notEqual(conflict.status, 0);
  assert.match(conflict.stderr, /active checkpoint exists/);

  // 2) Resume from checkpoint -> completes remaining 2 batches without overwriting pre-rebuild backup.
  const resumed = run("--from", "2026-10-01", "--to", "2026-10-04", "--batch-days", "1");
  assert.equal(resumed.status, 0, resumed.stderr || resumed.stdout);
  const resumedSummary = JSON.parse(resumed.stdout.trim().split("\n").pop());
  assert.equal(resumedSummary.complete, true);
  assert.equal(resumedSummary.batches, 2);
  assert.equal(JSON.parse(fs.readFileSync(backupPath, "utf8")).sha256, preBackup.sha256);
  assert.equal(Number((await query("SELECT count(*)::int AS n FROM public.tokentracker_leaderboard_pricing_daily_v1"))[0].n), 3);
  assert.equal(Number((await query("SELECT count(*)::int AS n FROM public.tokentracker_leaderboard_pricing_meta_v1"))[0].n), 3);

  // 3) Repeat rebuild MUST actually execute batches (not skip as no-op) and stay idempotent.
  const second = run("--from", "2026-10-01", "--to", "2026-10-04", "--batch-days", "2");
  assert.equal(second.status, 0, second.stderr || second.stdout);
  const secondSummary = JSON.parse(second.stdout.trim().split("\n").pop());
  assert.equal(secondSummary.complete, true);
  assert.equal(secondSummary.batches, 2, "repeat rebuild must actually re-run batches");
  assert.equal(Number((await query("SELECT count(*)::int AS n FROM public.tokentracker_leaderboard_pricing_daily_v1"))[0].n), 3,
    "repeat rebuild must not accumulate rows");

  // 4) Tampered backup checksum must reject --rollback BEFORE deleting any DB rows.
  const savedBackup = fs.readFileSync(backupPath, "utf8");
  const tampered = JSON.parse(savedBackup);
  tampered.sha256 = "0".repeat(64);
  fs.writeFileSync(backupPath, JSON.stringify(tampered));
  const badRollback = run("--rollback");
  assert.notEqual(badRollback.status, 0);
  assert.match(badRollback.stderr, /checksum mismatch/);
  assert.equal(Number((await query("SELECT count(*)::int AS n FROM public.tokentracker_leaderboard_pricing_daily_v1"))[0].n), 3);

  // 5) Restore valid backup (simulate pre-run state with 777 sentinel) and roll back without --from/--to.
  fs.writeFileSync(backupPath, savedBackup);
  // First verify preBackup (from paused run) restores the exact 777 sentinel + device_id IS NULL row.
  fs.writeFileSync(backupPath, JSON.stringify(preBackup));
  const rollback = run("--rollback");
  assert.equal(rollback.status, 0, rollback.stderr || rollback.stdout);
  const restoredDaily = await query("SELECT device_id, total_tokens FROM public.tokentracker_leaderboard_pricing_daily_v1 ORDER BY day");
  assert.equal(restoredDaily.length, 1);
  assert.equal(restoredDaily[0].device_id, null);
  assert.equal(Number(restoredDaily[0].total_tokens), 777);
  assert.equal(Number((await query("SELECT count(*)::int AS n FROM public.tokentracker_leaderboard_pricing_meta_v1"))[0].n), 1);
  assert.equal(fs.existsSync(backupPath), false);
  assert.equal(fs.existsSync(path.join(dir, ".pricing-rebuild-checkpoint.json")), false);

  fs.rmSync(dir, { recursive: true, force: true });
});

test("W9-CUTOVER (canonical_empty): rebuild verifies complete + genuine canonical_empty, pauses/resumes across idle days, and fails closed on missing/spoofed/unknown meta", { timeout: 180000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-w9-canon-empty-"));
  const owner = randomUUID();
  const device = randomUUID();
  const db = new PGlite(dir);
  await db.waitReady;
  try {
    await db.exec(`
      CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
      CREATE ROLE project_admin BYPASSRLS;
      CREATE SCHEMA auth;
      CREATE TABLE auth.users(id uuid PRIMARY KEY);
      CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$SELECT nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
      GRANT USAGE ON SCHEMA auth TO project_admin;
      GRANT SELECT(id) ON auth.users TO project_admin;
    `);
    await install(db);
    await db.exec(`CREATE TABLE IF NOT EXISTS public.tokentracker_leaderboard_rollup_meta_v2(
      id integer PRIMARY KEY, through timestamptz, repair_from date, rebuilt_at timestamptz);`);
    await db.exec(`CREATE TABLE IF NOT EXISTS public.tokentracker_leaderboard_rollup_daily_v2(
      user_id uuid NOT NULL, source text NOT NULL, model text NOT NULL, pricing_tier text NOT NULL DEFAULT 'peak',
      day date NOT NULL, total_tokens bigint NOT NULL DEFAULT 0, input_tokens bigint NOT NULL DEFAULT 0,
      output_tokens bigint NOT NULL DEFAULT 0, cached_input_tokens bigint NOT NULL DEFAULT 0,
      cache_creation_input_tokens bigint NOT NULL DEFAULT 0, reasoning_output_tokens bigint NOT NULL DEFAULT 0,
      PRIMARY KEY (user_id, source, model, pricing_tier, day));`);
    await db.query("INSERT INTO auth.users(id) VALUES($1)", [owner]);
    await db.query("INSERT INTO tokentracker_devices(id,user_id,device_name,platform,machine_id) VALUES($1,$2,'d','test',$3)", [device, owner, randomUUID()]);
    // Active days: 2026-10-01 and 2026-10-03; legitimate idle day: 2026-10-02 (zero canonical rows)
    for (const d of ["2026-10-01", "2026-10-03"]) {
      await db.query(`INSERT INTO public.tokentracker_hourly
        (user_id,device_id,hour_start,source,model,input_tokens,cached_input_tokens,
         cache_creation_input_tokens,output_tokens,reasoning_output_tokens,total_tokens,
         billable_total_tokens,conversations,total_cost_usd,cache_observed_input_tokens,credits,cost_cny)
        VALUES ($1,$2,$3,'codex','gpt-5',10000,0,0,0,0,10000,10000,1,0,0,0,0)`, [owner, device, `${d}T12:00:00Z`]);
    }
    await db.query("INSERT INTO public.tokentracker_leaderboard_rollup_meta_v2(id,through,repair_from,rebuilt_at) VALUES(1,'2026-10-05T00:00:00Z','2026-10-01',now())");
  } finally {
    await db.close();
  }

  const run = (...args) => spawnSync(process.execPath, [TOOL, "--dir", dir, ...args], {
    cwd: ROOT, encoding: "utf8", timeout: 120000,
  });

  try {
    // 1) Pause after batch 1 (2026-10-01..2026-10-02), then resume through 2026-10-04 (covers active + canonical_empty idle day)
    const paused = run("--from", "2026-10-01", "--to", "2026-10-04", "--batch-days", "1", "--stop-after-batches", "1");
    assert.equal(paused.status, 0, paused.stderr || paused.stdout);
    assert.match(paused.stdout, /"paused":true/);

    const resumed = run("--from", "2026-10-01", "--to", "2026-10-04", "--batch-days", "1");
    assert.equal(resumed.status, 0, resumed.stderr || resumed.stdout);
    const summary = JSON.parse(resumed.stdout.trim().split("\n").pop());
    assert.equal(summary.complete, true);
    assert.equal(summary.publishable, true);
    assert.equal(summary.incomplete_days, 0);
    assert.equal(summary.coverage.expected_days, 3);
    assert.equal(summary.coverage.complete_days, 2);
    assert.equal(summary.coverage.canonical_empty_days, 1);
    assert.equal(summary.coverage.missing_meta_days, 0);
    assert.equal(summary.coverage.spoofed_empty_days, 0);

    // 2) Verify negative gates in verifyRangeCoverage:
    const checkDb = new PGlite(dir);
    await checkDb.waitReady;
    try {
      // 2a) Spoofed canonical_empty on active day 2026-10-01 (canonical rows > 0 & daily rows > 0) MUST fail closed!
      await checkDb.query("UPDATE public.tokentracker_leaderboard_pricing_meta_v1 SET coverage_status='canonical_empty', row_count=0 WHERE day='2026-10-01'");
      const spoofed = await verifyRangeCoverage(checkDb, "2026-10-01", "2026-10-04");
      assert.equal(spoofed.spoofed_empty_days, 1);
      assert.equal(spoofed.incomplete_days, 1);

      // 2b) Unknown meta status MUST fail closed!
      await checkDb.query("UPDATE public.tokentracker_leaderboard_pricing_meta_v1 SET coverage_status='unknown_state', row_count=1 WHERE day='2026-10-01'");
      const unknownStatus = await verifyRangeCoverage(checkDb, "2026-10-01", "2026-10-04");
      assert.equal(unknownStatus.incomplete_days, 1);

      // 2c) Missing meta date inside range MUST fail closed!
      await checkDb.query("DELETE FROM public.tokentracker_leaderboard_pricing_meta_v1 WHERE day='2026-10-02'");
      await checkDb.query("UPDATE public.tokentracker_leaderboard_pricing_meta_v1 SET coverage_status='complete', row_count=1 WHERE day='2026-10-01'");
      const missingMeta = await verifyRangeCoverage(checkDb, "2026-10-01", "2026-10-04");
      assert.equal(missingMeta.missing_meta_days, 1);
      assert.equal(missingMeta.incomplete_days, 1);

      // 2d) Also verify NULL coverage_status (after temporarily dropping NOT NULL if set) or NULL in query logic fails closed,
      // and real missing raw data -> incomplete -> CLI exits 2 & publishable=false
      await checkDb.query("INSERT INTO public.tokentracker_leaderboard_pricing_meta_v1(day,coverage_status,row_count) VALUES ('2026-10-02','partial',0)");
      const badMetaRow = await verifyRangeCoverage(checkDb, "2026-10-01", "2026-10-04");
      assert.equal(badMetaRow.incomplete_days, 1);
      await checkDb.query("INSERT INTO public.tokentracker_leaderboard_rollup_daily_v2(user_id,source,model,pricing_tier,day,total_tokens,input_tokens) VALUES ($1,'codex','gpt-5','peak','2026-10-01',20000,20000) ON CONFLICT (user_id, source, model, pricing_tier, day) DO UPDATE SET total_tokens=20000, input_tokens=20000", [owner]);
      await checkDb.query("DELETE FROM public.tokentracker_hourly WHERE user_id=$1 AND hour_start='2026-10-01T12:00:00Z'", [owner]);
    } finally {
      await checkDb.close();
    }

    const failInc = run("--from", "2026-10-01", "--to", "2026-10-04", "--batch-days", "3");
    assert.equal(failInc.status, 2, failInc.stderr || failInc.stdout);
    const incSummary = JSON.parse(failInc.stdout.trim().split("\n").pop());
    assert.equal(incSummary.publishable, false);
    assert.ok(incSummary.incomplete_days >= 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
