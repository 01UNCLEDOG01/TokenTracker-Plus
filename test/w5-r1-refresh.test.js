// TT-LB-02 W5-R1: real refresh handler, correct force_refresh field,
// dynamic UTC dates, real RPC/write assertions and non-accumulating refresh.
const test = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { fixture } = require("./helpers/self-host-fixture.cjs");
const { computeRowCost, foldTraeRowCost, __setTraeFoldStateForTest } = require("../src/lib/local-api");

let instance;
test.before(async () => {
  instance = await fixture();
  await instance.installRefreshSchema();
});
test.after(async () => { await instance?.close(); });

function weekHours() {
  const now = new Date();
  const monday = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  monday.setUTCDate(monday.getUTCDate() - ((monday.getUTCDay() + 6) % 7));
  const at = (day, hour) => {
    const date = new Date(monday);
    date.setUTCDate(date.getUTCDate() + day);
    date.setUTCHours(hour, 0, 0, 0);
    return date.toISOString();
  };
  return { first: at(1, 2), second: at(2, 3) };
}

async function insert(owner, device, { input, cacheWrite = 0, observed = 0, hour }) {
  await instance.db.query(`INSERT INTO public.tokentracker_hourly
    (user_id,device_id,hour_start,source,model,input_tokens,cached_input_tokens,
     cache_creation_input_tokens,output_tokens,reasoning_output_tokens,total_tokens,
     billable_total_tokens,conversations,total_cost_usd,cache_observed_input_tokens,credits,cost_cny)
    VALUES ($1,$2,$3,'trae-cn','deepseek-v4.1-flash',$4,0,$5,0,0,$6,$6,1,0,$7,0,0)`,
  [owner, device, hour, input, cacheWrite, input + cacheWrite, observed]);
}

async function setEvidence(owner, hits) {
  await instance.db.query(`INSERT INTO public.tokentracker_account_trae_evidence
    (user_id,edition,model,hits,volume) VALUES ($1,'trae-cn','deepseek-v4.1-flash',$2,1000)
    ON CONFLICT (user_id,edition,model) DO UPDATE SET hits=EXCLUDED.hits, volume=EXCLUDED.volume`,
  [owner, hits]);
  __setTraeFoldStateForTest({
    byModel: { "deepseek-v4.1-flash": { hits, volume: 1000 } },
    recognizedRate: hits / 1000,
    edition: "trae-cn",
  });
}

function expectedCost(hours) {
  return hours.reduce((sum, row) => sum + foldTraeRowCost(row, computeRowCost(row), undefined), 0);
}

async function snapshots(owner) {
  const account = await instance.db.query(
    `SELECT user_id,device_id,total_tokens,estimated_cost_usd,rank,generated_at
     FROM public.tokentracker_leaderboard_snapshots
     WHERE period='week' AND device_id='' AND user_id=$1`, [owner]);
  const device = await instance.db.query(
    `SELECT user_id,device_id,total_tokens,estimated_cost_usd,rank,generated_at
     FROM public.tokentracker_leaderboard_snapshots
     WHERE period='week' AND device_id<>'' AND user_id=$1`, [owner]);
  return { account: account.rows, device: device.rows };
}

test("W5-R1: force_refresh bypasses throttle, executes real RPCs and never accumulates", async () => {
  const owner = await instance.user();
  const issued = (await instance.request("tokentracker-device-token-issue", {
    device_name: "R01 refresh", platform: "test", machine_id: randomUUID(),
  }, owner)).data;
  const hours = weekHours();
  await insert(owner, issued.device_id, { input: 1000000, cacheWrite: 1000000, observed: 0, hour: hours.first });
  await insert(owner, issued.device_id, { input: 1000000, cacheWrite: 0, observed: 400000, hour: hours.second });
  await setEvidence(owner, 900);

  instance.control.clearRequests();
  const first = await instance.request("tokentracker-leaderboard-refresh",
    { period: "week", force_refresh: true }, instance.env.INSFORGE_SERVICE_ROLE_KEY);
  assert.equal(first.response.status, 200, first.data?.error || "refresh failed");
  assert.equal(first.data.results.week.skipped, undefined, "force_refresh must not report skipped");
  assert.equal(first.data.results.week.upserted, 1);
  const rpcs = instance.control.requests().filter((entry) => entry.rpc).map((entry) => entry.rpc);
  for (const rpc of ["leaderboard_usage_compact", "leaderboard_trae_pricing_components", "leaderboard_usage_compact_by_device"]) {
    assert.ok(rpcs.includes(rpc), `real refresh must call ${rpc}; got ${rpcs.join(",")}`);
  }
  const stagedWrites = instance.control.requests({ table: "tokentracker_leaderboard_snapshot_staging", method: "POST" });
  const publishCalls = instance.control.requests({ rpc: "leaderboard_publish_snapshot_generation" });
  assert.ok(stagedWrites.length >= 2, "must stage account and device snapshots before atomic publish");
  assert.equal(publishCalls.length, 1, "must atomically commit staged snapshots once per period");

  const original = await instance.db.query(
    `SELECT estimated_cost_usd, total_tokens FROM public.tokentracker_leaderboard_snapshots
     WHERE period='week' AND device_id='' AND user_id=$1`, [owner]);
  assert.equal(Number(original.rows[0].total_tokens), 3000000);
  const expectedAt900 = expectedCost([
    { source: "trae-cn", model: "deepseek-v4.1-flash", hour_start: hours.first, input_tokens: 1000000, cached_input_tokens: 0, cache_creation_input_tokens: 1000000, output_tokens: 0, reasoning_output_tokens: 0, total_cost_usd: 0, cache_observed_input_tokens: 0 },
    { source: "trae-cn", model: "deepseek-v4.1-flash", hour_start: hours.second, input_tokens: 1000000, cached_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, total_cost_usd: 0, cache_observed_input_tokens: 400000 },
  ]);
  assert.ok(Math.abs(Number(original.rows[0].estimated_cost_usd) - expectedAt900) < 0.01,
    `${original.rows[0].estimated_cost_usd} != ${expectedAt900}`);

  // Prove the amount is recomputed from changed data, then prove a second
  // refresh with unchanged data does not accumulate.
  await setEvidence(owner, 100);
  const changed = await instance.request("tokentracker-leaderboard-refresh",
    { period: "week", force_refresh: true }, instance.env.INSFORGE_SERVICE_ROLE_KEY);
  assert.equal(changed.response.status, 200, changed.data?.error || "second refresh failed");
  assert.equal(changed.data.results.week.skipped, undefined);
  const afterChange = await instance.db.query(
    `SELECT estimated_cost_usd, total_tokens FROM public.tokentracker_leaderboard_snapshots
     WHERE period='week' AND device_id='' AND user_id=$1`, [owner]);
  assert.ok(Number(afterChange.rows[0].estimated_cost_usd) > Number(original.rows[0].estimated_cost_usd),
    "lower hit-rate evidence must produce a higher non-discounted amount");
  assert.equal(Number(afterChange.rows[0].total_tokens), 3000000, "unchanged usage tokens must not double");

  const again = await instance.request("tokentracker-leaderboard-refresh",
    { period: "week", force_refresh: true }, instance.env.INSFORGE_SERVICE_ROLE_KEY);
  assert.equal(again.response.status, 200);
  assert.equal(again.data.results.week.skipped, undefined);
  const afterAgain = await snapshots(owner);
  assert.equal(afterAgain.account.length, 1);
  assert.equal(afterAgain.device.length, 1);
  assert.equal(Number(afterAgain.account[0].estimated_cost_usd), Number(afterChange.rows[0].estimated_cost_usd));
  assert.equal(Number(afterAgain.account[0].total_tokens), 3000000);
  assert.equal(Number(afterAgain.device[0].estimated_cost_usd), Number(afterAgain.account[0].estimated_cost_usd));
  assert.equal(afterAgain.account[0].device_id, "");
  assert.notEqual(afterAgain.device[0].device_id, "");
  assert.equal(afterAgain.account[0].user_id, owner);
  assert.equal(afterAgain.device[0].user_id, owner);
  assert.equal(afterAgain.account[0].rank, 1);
});

test("C02.3: refresh without a valid secret/token is rejected", async () => {
  const res = await instance.request("tokentracker-leaderboard-refresh", { period: "week" });
  assert.equal(res.response.status, 401);
});
