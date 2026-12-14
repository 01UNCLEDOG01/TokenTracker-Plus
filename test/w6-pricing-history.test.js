// W6-B/C/D: real SQL tests for the additive pricing history.
const test = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { fixture } = require("./helpers/self-host-fixture.cjs");

let instance;
test.before(async () => { instance = await fixture(); await instance.installRefreshSchema(); });
test.after(async () => { await instance?.close(); });

async function issue(owner, name) {
  const result = await instance.request("tokentracker-device-token-issue",
    { device_name: name, platform: "test", machine_id: randomUUID() }, owner);
  assert.equal(result.response.status, 200, JSON.stringify(result.data));
  return result.data.device_id;
}

async function insert(owner, device, { day, hour = "12:00", source = "trae-cn", model = "deepseek-v4.1-flash",
  input = 1000000, cacheWrite = 0, observed = 0, reported = 0 } = {}) {
  const total = input + cacheWrite;
  await instance.db.query(`INSERT INTO public.tokentracker_hourly
    (user_id,device_id,hour_start,source,model,input_tokens,cached_input_tokens,
     cache_creation_input_tokens,output_tokens,reasoning_output_tokens,total_tokens,
     billable_total_tokens,conversations,total_cost_usd,cache_observed_input_tokens,credits,cost_cny)
    VALUES ($1,$2,$3,$4,$5,$6,0,$7,0,0,$8,$8,1,$9,$10,0,0)`,
  [owner, device, `${day}T${hour}:00Z`, source, model, input, cacheWrite, total, reported, observed]);
}

async function rebuild(from, to) {
  await instance.db.query("SELECT public.leaderboard_pricing_daily_rebuild_v1($1::date,$2::date)", [from, to]);
}

async function combined(owner, from, to) {
  const result = await instance.db.query(
    "SELECT public.leaderboard_pricing_components_combined_v1($1,$2,$3,$4) AS j",
    [`${from}T00:00:00Z`, `${to}T00:00:00Z`, owner, "ffffffff-ffff-4fff-8fff-ffffffffffff"]);
  return result.rows[0].j || [];
}

const sum = (rows, field) => rows.reduce((total, row) => total + Number(row[field] || 0), 0);

test("H01–H04/H09/H12: historical components preserve eligible, reported split and rebuild idempotence", async () => {
  const owner = await instance.user();
  const first = await issue(owner, "history-1");
  const second = await issue(owner, "history-2");
  await insert(owner, first, { day: "2026-06-01", input: 1000000, observed: 1000000 });
  await insert(owner, second, { day: "2026-06-01", input: 1000000, observed: 0 });
  await insert(owner, first, { day: "2026-06-02", input: 1000000, cacheWrite: 1000000, observed: 0 });
  await insert(owner, second, { day: "2026-06-02", input: 1000000, observed: 400000 });
  await insert(owner, first, { day: "2026-06-03", source: "grok", model: "grok-4", reported: 1.25 });
  await insert(owner, second, { day: "2026-06-03", source: "grok", model: "grok-4", reported: 0 });
  await instance.db.query(`INSERT INTO public.tokentracker_leaderboard_rollup_meta_v2
    (id,through,repair_from,rebuilt_at) VALUES (1,'2026-06-04T00:00:00Z','2026-06-01',now())
    ON CONFLICT (id) DO UPDATE SET through=EXCLUDED.through`);
  await rebuild("2026-06-01", "2026-06-04");
  const rows = await combined(owner, "2026-06-01", "2026-06-04");
  assert.equal(sum(rows, "total_tokens"), 7000000);
  assert.equal(sum(rows, "eligible_fold_input_tokens"), 4600000);
  assert.ok(Math.abs(sum(rows, "reported_cost_usd") - 1.25) < 1e-6);
  assert.equal(sum(rows, "unreported_total_tokens"), 6000000);
  await rebuild("2026-06-01", "2026-06-04");
  const again = await combined(owner, "2026-06-01", "2026-06-04");
  assert.equal(sum(again, "total_tokens"), 7000000);
  assert.equal(sum(again, "eligible_fold_input_tokens"), 4600000);
  assert.ok(Math.abs(sum(again, "reported_cost_usd") - 1.25) < 1e-6);

  await instance.db.query("DELETE FROM public.tokentracker_leaderboard_pricing_meta_v1 WHERE day='2026-06-02'");
  await assert.rejects(
    instance.db.query("SELECT public.leaderboard_pricing_components_combined_v1('2026-06-01T00:00:00Z','2026-06-04T00:00:00Z',$1,$2)",
      [owner, "ffffffff-ffff-4fff-8fff-ffffffffffff"]),
    /coverage gap/);
  await rebuild("2026-06-02", "2026-06-03");
});

test("H05/H06: through boundary has no overlap and historical p_to excludes future", async () => {
  const owner = await instance.user();
  const device = await issue(owner, "history-cut");
  await insert(owner, device, { day: "2026-07-01", input: 1000000, observed: 0 });
  await insert(owner, device, { day: "2026-07-02", input: 2000000, observed: 0 });
  await insert(owner, device, { day: "2026-07-03", input: 4000000, observed: 0 });
  await instance.db.query(`INSERT INTO public.tokentracker_leaderboard_rollup_meta_v2
    (id,through,repair_from,rebuilt_at) VALUES (1,'2026-07-03T00:00:00Z','2026-07-01',now())
    ON CONFLICT (id) DO UPDATE SET through=EXCLUDED.through`);
  await rebuild("2026-07-01", "2026-07-04");
  const boundary = await combined(owner, "2026-07-01", "2026-07-04");
  assert.equal(sum(boundary, "total_tokens"), 7000000, "history + tail must not overlap or omit");
  const before = await combined(owner, "2026-07-01", "2026-07-02");
  assert.equal(sum(before, "total_tokens"), 1000000, "p_to before through must exclude future days");
});

test("H07/H10: observed-only revision updates eligible and re-prices without rewriting tokens", async () => {
  const owner = await instance.user();
  const device = await issue(owner, "history-revise");
  await insert(owner, device, { day: "2026-08-01", input: 1000000, observed: 0 });
  await instance.db.query(`INSERT INTO public.tokentracker_leaderboard_rollup_meta_v2
    (id,through,repair_from,rebuilt_at) VALUES (1,'2026-08-02T00:00:00Z','2026-08-01',now())
    ON CONFLICT (id) DO UPDATE SET through=EXCLUDED.through`);
  await rebuild("2026-08-01", "2026-08-02");
  const before = await combined(owner, "2026-08-01", "2026-08-02");
  assert.equal(sum(before, "eligible_fold_input_tokens"), 1000000);
  await instance.db.query(`UPDATE public.tokentracker_hourly
    SET cache_observed_input_tokens=1000000 WHERE user_id=$1 AND device_id=$2`, [owner, device]);
  await rebuild("2026-08-01", "2026-08-02");
  const after = await combined(owner, "2026-08-01", "2026-08-02");
  assert.equal(sum(after, "total_tokens"), 1000000, "token total must not change");
  assert.equal(sum(after, "eligible_fold_input_tokens"), 0, "observed revision must update eligible");
});

test("H11: UUID shard ranges do not cross users", async () => {
  const one = await instance.user();
  const two = await instance.user();
  const [low, high] = [one, two].sort();
  const a = await issue(low, "shard-low");
  const b = await issue(high, "shard-high");
  await insert(low, a, { day: "2026-09-01", input: 1000, observed: 0 });
  await insert(high, b, { day: "2026-09-01", input: 700, observed: 0 });
  await instance.db.query(`INSERT INTO public.tokentracker_leaderboard_rollup_meta_v2
    (id,through,repair_from,rebuilt_at) VALUES (1,'2026-09-02T00:00:00Z','2026-09-01',now())
    ON CONFLICT (id) DO UPDATE SET through=EXCLUDED.through`);
  await rebuild("2026-09-01", "2026-09-02");
  const result = await instance.db.query(
    "SELECT public.leaderboard_pricing_components_combined_v1('2026-09-01T00:00:00Z','2026-09-02T00:00:00Z',$1,$2) AS j",
    [low, high]);
  const rows = result.rows[0].j || [];
  assert.ok(rows.every((row) => row.user_id >= low && row.user_id < high));
  assert.equal(sum(rows, "total_tokens"), 1000);
});
