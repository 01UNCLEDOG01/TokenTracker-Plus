// TT-LB-02 W5-R1: real refresh handler, component fold, R01 nonlinearity.
const test = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { fixture } = require("./helpers/self-host-fixture.cjs");
const { computeRowCost, foldTraeRowCost, __setTraeFoldStateForTest } = require("../src/lib/local-api");

let instance;
test.before(async () => { instance = await fixture(); });
test.after(async () => { await instance?.close(); });

async function insert(owner, device, { input, cacheWrite = 0, observed = 0, hour }) {
  await instance.db.query(`INSERT INTO public.tokentracker_hourly
    (user_id,device_id,hour_start,source,model,input_tokens,cached_input_tokens,
     cache_creation_input_tokens,output_tokens,reasoning_output_tokens,total_tokens,
     billable_total_tokens,conversations,total_cost_usd,cache_observed_input_tokens,credits,cost_cny)
    VALUES ($1,$2,$3,'trae-cn','deepseek-v4.1-flash',$4,0,$5,0,0,$6,$6,1,0,$7,0,0)`,
  [owner, device, hour, input, cacheWrite, input + cacheWrite, observed]);
}

test("R01/R06: refresh folds per-row eligible input, not the aggregate min", async () => {
  // The self-host manifest does not install the hosted compact RPCs; the real
  // refresh handler needs them. Install the hosted RPC migration verbatim.
  const fs = require("node:fs");
  const path = require("node:path");
  await instance.db.exec("CREATE ROLE service_role;");
  await instance.db.exec(fs.readFileSync(path.join(__dirname, "..", "supabase/migrations/20261209000700_tokentracker_leaderboard_refresh_rpcs.sql"), "utf8"));
  // The legacy hosted RPC migration redefines v2 with the pre-W4 body; replay
  // the W4/W5 candidates to restore the reviewed semantics.
  for (const file of [
    "20261213180000_leaderboard_canonical_usage.sql",
    "20261213190000_leaderboard_trae_coverage_and_cursor.sql",
    "20261213200000_leaderboard_pricing_components.sql",
  ]) {
    await instance.db.exec(fs.readFileSync(path.join(__dirname, "..", "supabase/migrations", file), "utf8"));
  }
  await instance.db.exec("GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO project_admin; GRANT ALL ON ALL TABLES IN SCHEMA public TO project_admin;");
  const owner = await instance.user();
  const issued = (await instance.request("tokentracker-device-token-issue", {
    device_name: "R01 refresh", platform: "test", machine_id: randomUUID(),
  }, owner)).data;
  await insert(owner, issued.device_id, { input: 1000000, cacheWrite: 1000000, observed: 0, hour: "2026-12-08T02:00:00Z" });
  await insert(owner, issued.device_id, { input: 1000000, cacheWrite: 0, observed: 400000, hour: "2026-12-08T03:00:00Z" });
  await instance.db.query(`INSERT INTO public.tokentracker_account_trae_evidence
    (user_id,edition,model,hits,volume) VALUES ($1,'trae-cn','deepseek-v4.1-flash',900,1000)
    ON CONFLICT (user_id,edition,model) DO UPDATE SET hits=EXCLUDED.hits, volume=EXCLUDED.volume`,
  [owner]);

  const res = await instance.request("tokentracker-leaderboard-refresh",
    { period: "week", force: true }, instance.env.INSFORGE_SERVICE_ROLE_KEY);
  assert.equal(res.response.status, 200, res.data?.error || "refresh failed");

  __setTraeFoldStateForTest({
    byModel: { "deepseek-v4.1-flash": { hits: 900, volume: 1000 } },
    recognizedRate: 0.9,
    edition: "trae-cn",
  });
  const rows = [
    { source: "trae-cn", model: "deepseek-v4.1-flash", hour_start: "2026-12-08T02:00:00Z", input_tokens: 1000000, cached_input_tokens: 0, cache_creation_input_tokens: 1000000, output_tokens: 0, reasoning_output_tokens: 0, total_cost_usd: 0, cache_observed_input_tokens: 0 },
    { source: "trae-cn", model: "deepseek-v4.1-flash", hour_start: "2026-12-08T03:00:00Z", input_tokens: 1000000, cached_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, total_cost_usd: 0, cache_observed_input_tokens: 400000 },
  ];
  const expected = rows.reduce((sum, row) => sum + foldTraeRowCost(row, computeRowCost(row), undefined), 0);

  const snap = await instance.db.query(
    `SELECT estimated_cost_usd, total_tokens FROM public.tokentracker_leaderboard_snapshots
     WHERE period='week' AND device_id='' AND user_id=$1 ORDER BY generated_at DESC LIMIT 1`,
    [owner],
  );
  assert.equal(Number(snap.rows[0].total_tokens), 3000000);
  assert.ok(Number(snap.rows[0].estimated_cost_usd) > 0);
  assert.ok(Math.abs(Number(snap.rows[0].estimated_cost_usd) - expected) < 0.01,
    `${snap.rows[0].estimated_cost_usd} != ${expected}`);

  const devSnap = await instance.db.query(
    `SELECT estimated_cost_usd FROM public.tokentracker_leaderboard_snapshots
     WHERE period='week' AND device_id<>'' AND user_id=$1 ORDER BY generated_at DESC LIMIT 1`,
    [owner],
  );
  assert.ok(devSnap.rows.length === 1 && Number(devSnap.rows[0].estimated_cost_usd) > 0);
  assert.ok(Math.abs(Number(devSnap.rows[0].estimated_cost_usd) - Number(snap.rows[0].estimated_cost_usd)) < 0.01);

  // R06.8: a second refresh must not accumulate.
  const again = await instance.request("tokentracker-leaderboard-refresh",
    { period: "week", force: true }, instance.env.INSFORGE_SERVICE_ROLE_KEY);
  assert.equal(again.response.status, 200);
  const count = await instance.db.query(
    `SELECT count(*)::int AS n FROM public.tokentracker_leaderboard_snapshots
     WHERE period='week' AND device_id='' AND user_id=$1`,
    [owner],
  );
  assert.equal(count.rows[0].n, 1);
});

test("C02.3: refresh without a valid secret/token is rejected", async () => {
  const res = await instance.request("tokentracker-leaderboard-refresh", { period: "week" });
  assert.equal(res.response.status, 401);
});
