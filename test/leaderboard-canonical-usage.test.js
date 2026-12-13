// TT-LB-02 W4: canonical hourly usage contract.
//
// Installs the real manifest (through step 39) and exercises account rows,
// device rows, Cursor owner attribution, Agent2API/Antigravity dedup, the old
// TRAE span guard, zero-token credits, revoked devices and session-state
// non-additivity.
const test = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { fixture } = require("./helpers/self-host-fixture.cjs");

let instance;
test.before(async () => { instance = await fixture(); });
test.after(async () => { await instance?.close(); });

async function issue(owner, name) {
  return (await instance.request("tokentracker-device-token-issue", {
    device_name: name, platform: "test", machine_id: randomUUID(),
  }, owner)).data.device_id;
}

async function insertRow({ owner, device, source, model, tokens = 1000, hour = "2026-08-01T00:00:00Z", credits = 0, costCny = 0 }) {
  await instance.db.query(`INSERT INTO public.tokentracker_hourly
    (user_id, device_id, hour_start, source, model, input_tokens, cached_input_tokens,
     cache_creation_input_tokens, output_tokens, reasoning_output_tokens, total_tokens,
     billable_total_tokens, conversations, total_cost_usd, credits, cost_cny)
    VALUES ($1,$2,$3,$4,$5,$6,0,0,0,0,$6,$6,1,0,$7,$8)`,
  [owner, device, hour, source, model, tokens, credits, costCny]);
}

async function sumV2(owner, from = "2026-01-01", to = "2027-01-01") {
  const r = await instance.db.query(
    `SELECT COALESCE(sum(total_tokens),0)::bigint AS n FROM public.leaderboard_hourly_dedup_v2($1,$2) WHERE user_id=$3`,
    [from, to, owner],
  );
  return String(r.rows[0].n);
}

async function canonical(owner) {
  const r = await instance.db.query(
    `SELECT COALESCE(sum(total_tokens),0)::bigint AS tokens, count(*)::int AS rows,
            COALESCE(sum(credits),0)::numeric AS credits
     FROM public.leaderboard_canonical_hourly('2026-01-01','2027-01-01') WHERE user_id=$1`,
    [owner],
  );
  return r.rows[0];
}

test("T01: one device TRAE CN 1000 -> account 1000", async () => {
  const owner = await instance.user();
  const device = await issue(owner, "Solo");
  await insertRow({ owner, device, source: "trae-cn", model: "Kimi-K2.7-Code" });
  assert.equal(await sumV2(owner), "1000");
});

test("T05: zero-token credits survive without inventing tokens", async () => {
  const owner = await instance.user();
  const device = await issue(owner, "Credits only");
  await insertRow({ owner, device, source: "trae-cn", model: "glm-5.2", tokens: 0, credits: 10, costCny: 2 });
  assert.equal(await sumV2(owner), "0");
  const c = await canonical(owner);
  assert.equal(String(c.rows), "1");
  assert.equal(String(c.credits), "10");
});

test("T06/T07: old TRAE overlapped by TRAE CN is dropped; case and half-hour offset still match", async () => {
  const owner = await instance.user();
  const device = await issue(owner, "TRAE overlap");
  await insertRow({ owner, device, source: "trae", model: "Kimi-K2.7-Code", tokens: 1000, hour: "2026-08-01T10:00:00Z" });
  await insertRow({ owner, device, source: "trae-cn", model: "kimi-k2.7-code", tokens: 1000, hour: "2026-08-01T10:30:00Z" });
  assert.equal(await sumV2(owner), "1000");
});

test("T08: two devices upload the same Agent2API gateway tuple -> one copy", async () => {
  const owner = await instance.user();
  const first = await issue(owner, "Gateway A");
  const second = await issue(owner, "Gateway B");
  await insertRow({ owner, device: first, source: "agent2api", model: "claude-4-sonnet" });
  await insertRow({ owner, device: second, source: "agent2api", model: "claude-4-sonnet" });
  assert.equal(await sumV2(owner), "1000");
});

test("T09: Agent2API row overlapped by Antigravity is dropped", async () => {
  const owner = await instance.user();
  const device = await issue(owner, "Antigravity");
  await insertRow({ owner, device, source: "agent2api", model: "Claude-4-Sonnet" });
  await insertRow({ owner, device, source: "antigravity", model: "claude 4 sonnet" });
  assert.equal(await sumV2(owner), "1000");
});

test("T10: Agent2API unique usage is preserved", async () => {
  const owner = await instance.user();
  const device = await issue(owner, "Gateway unique");
  await insertRow({ owner, device, source: "agent2api", model: "gpt-6" });
  assert.equal(await sumV2(owner), "1000");
});

test("T11: Cursor account-level copies collapse; device rows use the owner device", async () => {
  const owner = await instance.user();
  const first = await issue(owner, "Cursor owner");
  const second = await issue(owner, "Cursor copy");
  await insertRow({ owner, device: first, source: "cursor", model: "auto" });
  await insertRow({ owner, device: second, source: "cursor", model: "auto" });
  assert.equal(await sumV2(owner), "1000");
  const deviceSum = await instance.db.query(
    `SELECT COALESCE(sum(total_tokens),0)::bigint AS n
     FROM public.leaderboard_canonical_hourly('2026-01-01','2027-01-01')
     WHERE user_id=$1 AND device_id IS NOT NULL`,
    [owner],
  );
  assert.equal(String(deviceSum.rows[0].n), "1000");
});

test("T12: identical tuples from different users are not deduped together", async () => {
  const one = await instance.user();
  const two = await instance.user();
  const a = await issue(one, "User one");
  const b = await issue(two, "User two");
  await insertRow({ owner: one, device: a, source: "trae-cn", model: "glm-5.2" });
  await insertRow({ owner: two, device: b, source: "trae-cn", model: "glm-5.2" });
  assert.equal(await sumV2(one), "1000");
  assert.equal(await sumV2(two), "1000");
});

test("T13: revoked TRAE CN device rows leave the canonical machine arm", async () => {
  const owner = await instance.user();
  const device = await issue(owner, "Revoked");
  await insertRow({ owner, device, source: "trae-cn", model: "glm-5.2" });
  await instance.db.query(`UPDATE public.tokentracker_devices SET revoked_at=now() WHERE id=$1`, [device]);
  assert.equal(await sumV2(owner), "0");
});

test("T15: account rows equal the sum of canonical device rows", async () => {
  const owner = await instance.user();
  const first = await issue(owner, "Parity A");
  const second = await issue(owner, "Parity B");
  await insertRow({ owner, device: first, source: "trae-cn", model: "glm-5.2", tokens: 1000 });
  await insertRow({ owner, device: second, source: "trae-cn", model: "glm-5.2", tokens: 600 });
  const account = await sumV2(owner);
  const device = await instance.db.query(
    `SELECT COALESCE(sum(total_tokens),0)::bigint AS n
     FROM public.leaderboard_canonical_hourly('2026-01-01','2027-01-01')
     WHERE user_id=$1 AND device_id IS NOT NULL`,
    [owner],
  );
  assert.equal(account, "1600");
  assert.equal(String(device.rows[0].n), account);

  const packed = await instance.db.query(
    `SELECT public.leaderboard_usage_compact_by_device('2026-01-01','2027-01-01') AS p`,
  );
  const p = packed.rows[0].p;
  assert.equal(p.format, "leaderboard-usage-device-v1");
  const tokens = (p.rows || [])
    .filter((row) => p.user_ids[row[0]] === owner)
    .reduce((sum, row) => sum + Number(row[6] || 0), 0);
  assert.equal(String(tokens), "1600");
});

test("T16: session states are not added to hourly rows", async () => {
  const owner = await instance.user();
  const device = await issue(owner, "States");
  await insertRow({ owner, device, source: "trae-cn", model: "glm-5.2", tokens: 1000 });
  await instance.db.query(`INSERT INTO public.tokentracker_account_session_states
    (user_id, source, session_id, model, bucket_start, input_tokens, output_tokens,
     cached_input_tokens, cache_creation_input_tokens, reasoning_output_tokens,
     total_tokens, snapshot_verified_at)
    VALUES ($1,'trae-cn',$2,'glm-5.2','2026-08-01T00:00:00Z',999,0,0,0,0,999,now())`,
  [owner, randomUUID()]);
  assert.equal(await sumV2(owner), "1000");
});
