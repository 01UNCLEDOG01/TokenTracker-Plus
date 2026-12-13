// TT-LB-02 W4: TRAE CN follows the canonical machine-cluster contract.
//
// Step 38 read hourly rows but collapsed every device with a global MAX. W4
// replaces that with the account aggregation's machine-cluster semantics:
// duplicate device_ids on ONE physical machine collapse; independent machines
// keep their local usage and sum.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { fixture } = require("./helpers/self-host-fixture.cjs");

const ROOT = path.resolve(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");
const migration = read("migrations/20261213180000_leaderboard-canonical-usage.sql");
const hosted = read("supabase/migrations/20261213180000_leaderboard_canonical_usage.sql");
const manifest = read("scripts/self-host/manifest.cjs");
const refreshEdge = read("dashboard/edge-patches/tokentracker-leaderboard-refresh.ts");

let instance;
test.before(async () => { instance = await fixture(); });
test.after(async () => { await instance?.close(); });

test("step 39 is installable and the hosted migration mirrors it", () => {
  assert.match(manifest, /39-leaderboard-canonical-usage/);
  assert.match(manifest, /20261213180000_leaderboard-canonical-usage\.sql/);
  for (const [label, sql] of [["self-host", migration], ["hosted", hosted]]) {
    assert.match(sql, /CREATE OR REPLACE FUNCTION public\.leaderboard_canonical_hourly/, `${label} canonical fn`);
    assert.match(sql, /COALESCE\(b\.machine_cluster_id, b\.device_id::text\)/, `${label} cluster key`);
    assert.match(sql, /b\.source NOT IN \('cursor', 'agent2api'\)/, `${label} machine sources`);
    assert.match(sql, /tc\.source = 'trae-cn'/, `${label} old TRAE span guard`);
  }
  // W5 replaced the zeroing with component + evidence fold wiring.
  assert.match(refreshEdge, /leaderboard_trae_pricing_components/);
  assert.match(refreshEdge, /fetchTraeEvidence/);
  assert.ok(!refreshEdge.includes('row.source === "trae-cn" ? 0 : computeRowCost(row)'));
});

async function issue(owner, name) {
  return (await instance.request("tokentracker-device-token-issue", {
    device_name: name, platform: "test", machine_id: randomUUID(),
  }, owner)).data.device_id;
}

async function insertTrae(owner, device, tokens, hour = "2026-08-01T00:00:00Z") {
  await instance.db.query(`INSERT INTO public.tokentracker_hourly
    (user_id, device_id, hour_start, source, model, input_tokens, cached_input_tokens,
     cache_creation_input_tokens, output_tokens, reasoning_output_tokens, total_tokens,
     billable_total_tokens, conversations, total_cost_usd)
    VALUES ($1,$2,$3,'trae-cn','Kimi-K2.7-Code',$4,0,0,0,0,$4,$4,1,0)`,
  [owner, device, hour, tokens]);
}

async function sumV2(owner) {
  const r = await instance.db.query(
    `SELECT COALESCE(sum(total_tokens),0)::bigint AS n FROM public.leaderboard_hourly_dedup_v2('2026-01-01','2027-01-01') WHERE user_id=$1`,
    [owner],
  );
  return String(r.rows[0].n);
}

test("T02: two device_ids on one physical machine collapse to one copy", async () => {
  const owner = await instance.user();
  const first = await issue(owner, "Same machine A");
  const second = await issue(owner, "Same machine B");
  const cluster = `cluster-${randomUUID()}`;
  await instance.db.query(`INSERT INTO public.tokentracker_device_machine(device_id,machine_cluster_id) VALUES ($1,$2),($3,$2)`,
    [first, cluster, second]);
  await insertTrae(owner, first, 1000);
  await insertTrae(owner, second, 1000);
  assert.equal(await sumV2(owner), "1000");
});

test("T03: two independent machines keep their own TRAE CN usage and sum", async () => {
  const owner = await instance.user();
  const first = await issue(owner, "Independent A");
  const second = await issue(owner, "Independent B");
  await insertTrae(owner, first, 1000);
  await insertTrae(owner, second, 600);
  assert.equal(await sumV2(owner), "1600");
});

test("T04: non-overlapping device history is fully preserved", async () => {
  const owner = await instance.user();
  const first = await issue(owner, "History A");
  const second = await issue(owner, "History B");
  await insertTrae(owner, first, 1000, "2026-08-01T00:00:00Z");
  await insertTrae(owner, second, 600, "2026-08-01T02:00:00Z");
  assert.equal(await sumV2(owner), "1600");
});
