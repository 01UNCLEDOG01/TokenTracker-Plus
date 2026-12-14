// W6-D: real resumable rebuild tool against an isolated PGlite directory.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { spawnSync } = require("node:child_process");
const { PGlite } = require("@electric-sql/pglite");
const { install } = require("../scripts/self-host/install.cjs");

const ROOT = path.resolve(__dirname, "..");
const TOOL = path.join(ROOT, "scripts/leaderboard/rebuild-pricing-history.cjs");

test("W6-D: rebuild tool is batched, resumable, idempotent and rollbackable", { timeout: 180000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-pricing-rebuild-"));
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
    const owner = randomUUID();
    const device = randomUUID();
    await db.query("INSERT INTO auth.users(id) VALUES($1)", [owner]);
    await db.query("INSERT INTO tokentracker_devices(id,user_id,device_name,platform,machine_id) VALUES($1,$2,'tool','test',$3)",
      [device, owner, randomUUID()]);
    for (const day of ["2026-10-01", "2026-10-02", "2026-10-03"]) {
      await db.query(`INSERT INTO public.tokentracker_hourly
        (user_id,device_id,hour_start,source,model,input_tokens,cached_input_tokens,
         cache_creation_input_tokens,output_tokens,reasoning_output_tokens,total_tokens,
         billable_total_tokens,conversations,total_cost_usd,cache_observed_input_tokens,credits,cost_cny)
        VALUES ($1,$2,$3,'trae-cn','deepseek-v4.1-flash',1000000,0,0,0,0,1000000,1000000,1,0,0,0,0)`,
      [owner, device, `${day}T12:00:00Z`]);
    }
    await db.query(`INSERT INTO public.tokentracker_leaderboard_rollup_meta_v2
      (id,through,repair_from,rebuilt_at) VALUES(1,'2026-10-04T00:00:00Z','2026-10-01',now())`);
  } finally {
    await db.close();
  }
  const run = (...args) => spawnSync(process.execPath, [TOOL, "--dir", dir, ...args], {
    cwd: ROOT, encoding: "utf8", timeout: 120000,
  });
  const first = run("--from", "2026-10-01", "--to", "2026-10-04", "--batch-days", "1");
  assert.equal(first.status, 0, first.stderr || first.stdout);
  assert.match(first.stdout, /complete/);
  const query = async (sql, params = []) => {
    const local = new PGlite(dir);
    await local.waitReady;
    try { return (await local.query(sql, params)).rows; } finally { await local.close(); }
  };
  assert.equal(Number((await query("SELECT count(*)::int AS n FROM public.tokentracker_leaderboard_pricing_daily_v1"))[0].n), 3);
  assert.equal(Number((await query("SELECT count(*)::int AS n FROM public.tokentracker_leaderboard_pricing_meta_v1"))[0].n), 3);
  const second = run("--from", "2026-10-01", "--to", "2026-10-04", "--batch-days", "2");
  assert.equal(second.status, 0, second.stderr || second.stdout);
  assert.equal(Number((await query("SELECT count(*)::int AS n FROM public.tokentracker_leaderboard_pricing_daily_v1"))[0].n), 3,
    "repeat rebuild must not accumulate rows");
  const rollback = run("--from", "2026-10-01", "--to", "2026-10-04", "--rollback");
  assert.equal(rollback.status, 0, rollback.stderr || rollback.stdout);
  assert.equal(Number((await query("SELECT count(*)::int AS n FROM public.tokentracker_leaderboard_pricing_daily_v1"))[0].n), 0);
  assert.equal(Number((await query("SELECT count(*)::int AS n FROM public.tokentracker_leaderboard_pricing_meta_v1"))[0].n), 0);
  fs.rmSync(dir, { recursive: true, force: true });
});
