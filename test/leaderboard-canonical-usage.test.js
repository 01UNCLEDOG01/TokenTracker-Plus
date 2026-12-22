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

async function insertRow({
  owner, device, source, model, tokens = 1000, hour = "2026-08-01T00:00:00Z",
  credits = 0, costCny = 0, conversations = 1,
  input = tokens, output = 0, cached = 0, cacheWrite = 0, reasoning = 0,
}) {
  await instance.db.query(`INSERT INTO public.tokentracker_hourly
    (user_id, device_id, hour_start, source, model, input_tokens, cached_input_tokens,
     cache_creation_input_tokens, output_tokens, reasoning_output_tokens, total_tokens,
     billable_total_tokens, conversations, total_cost_usd, credits, cost_cny)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$11,$12,0,$13,$14)`,
  [owner, device, hour, source, model, input, cached, cacheWrite, output, reasoning, tokens, conversations, credits, costCny]);
}

async function accountSum(owner, from, to, source = null) {
  const r = await instance.db.query(
    `SELECT public.account_usage_grouped($1,
       ARRAY(SELECT id FROM public.tokentracker_devices WHERE user_id=$1 AND revoked_at IS NULL),
       $2,$3,'hour',NULL,0) AS j`,
    [owner, from, to],
  );
  const rows = r.rows[0].j || [];
  return String(rows
    .filter((x) => !source || x.source === source)
    .reduce((sum, x) => sum + Number(x.total_tokens || 0), 0));
}

async function cursorDevice(owner, from, to) {
  const r = await instance.db.query(
    `SELECT DISTINCT device_id::text AS id
     FROM public.leaderboard_canonical_hourly($1,$2) WHERE user_id=$3 AND source='cursor'`,
    [from, to, owner],
  );
  return r.rows.map((x) => x.id);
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

// ── W4-R R01/R02/R03 ────────────────────────────────────────────────
async function sourceDevices(owner, from, to, source) {
  const r = await instance.db.query(
    `SELECT DISTINCT device_id::text AS id
     FROM public.leaderboard_canonical_hourly($1,$2) WHERE user_id=$3 AND source=$4`,
    [from, to, owner, source],
  );
  return r.rows.map((x) => x.id).sort();
}

test("R01-A: owner is chosen from all history, not the requested period", async () => {
  const owner = await instance.user();
  const first = await issue(owner, "Old owner");
  const second = await issue(owner, "New device");
  await insertRow({ owner, device: first, source: "cursor", model: "auto", tokens: 1000, hour: "2026-06-01T00:00:00Z" });
  await insertRow({ owner, device: second, source: "cursor", model: "auto", tokens: 500, hour: "2026-12-08T00:00:00Z" });
  assert.deepEqual(await sourceDevices(owner, "2026-01-01", "2027-01-01", "cursor"), [first]);
  // Week range keeps the 500 row from the new device but attributes it to the
  // fixed display owner; account statistics read every device copy.
  assert.deepEqual(await sourceDevices(owner, "2026-12-07", "2026-12-14", "cursor"), [first]);
  assert.equal(await sumV2(owner, "2026-12-07", "2026-12-14"), "500");
});

test("R01-B: Cursor account MAX matches the account function (1000 vs 1500)", async () => {
  const owner = await instance.user();
  const first = await issue(owner, "Cursor first");
  const second = await issue(owner, "Cursor second");
  await insertRow({ owner, device: first, source: "cursor", model: "auto", tokens: 1000 });
  await insertRow({ owner, device: second, source: "cursor", model: "auto", tokens: 1500 });
  assert.equal(await sumV2(owner), "1500");
  assert.equal(await accountSum(owner, "2026-01-01", "2027-01-01", "cursor"), "1500");
  assert.deepEqual(await sourceDevices(owner, "2026-01-01", "2027-01-01", "cursor"), [first]);
});

test("R01-C: revoking the old owner moves Cursor attribution to the next active device", async () => {
  const owner = await instance.user();
  const first = await issue(owner, "Owner to revoke");
  const second = await issue(owner, "Next owner");
  await insertRow({ owner, device: first, source: "cursor", model: "auto", tokens: 1000, hour: "2026-06-01T00:00:00Z" });
  await insertRow({ owner, device: second, source: "cursor", model: "auto", tokens: 500, hour: "2026-06-02T00:00:00Z" });
  await instance.db.query(`UPDATE public.tokentracker_devices SET revoked_at=now() WHERE id=$1`, [first]);
  assert.equal(await sumV2(owner), "1500");
  assert.deepEqual(await sourceDevices(owner, "2026-01-01", "2027-01-01", "cursor"), [second]);
});

test("R01-D: no active owner keeps account-level Cursor in account rows and out of device rows", async () => {
  const owner = await instance.user();
  const device = await issue(owner, "Revoked cursor");
  await insertRow({ owner, device, source: "cursor", model: "auto", tokens: 1000 });
  await instance.db.query(`UPDATE public.tokentracker_devices SET revoked_at=now() WHERE id=$1`, [device]);
  assert.equal(await sumV2(owner), "1000");
  assert.equal(await accountSum(owner, "2026-01-01", "2027-01-01", "cursor"), "1000");
  const deviceSum = await instance.db.query(
    `SELECT COALESCE(sum(total_tokens),0)::bigint AS n
     FROM public.leaderboard_canonical_hourly('2026-01-01','2027-01-01')
     WHERE user_id=$1 AND device_id IS NOT NULL`,
    [owner],
  );
  assert.equal(String(deviceSum.rows[0].n), "0");
});

test("R01-E: Agent2API owner stays fixed across week/month/total", async () => {
  const owner = await instance.user();
  const first = await issue(owner, "Gateway old");
  const second = await issue(owner, "Gateway new");
  await insertRow({ owner, device: first, source: "agent2api", model: "gpt-6", tokens: 1000, hour: "2026-06-01T00:00:00Z" });
  await insertRow({ owner, device: second, source: "agent2api", model: "gpt-6", tokens: 500, hour: "2026-12-08T00:00:00Z" });
  for (const [from, to] of [["2026-12-07", "2026-12-14"], ["2026-12-01", "2027-01-01"], ["2026-01-01", "2027-01-01"]]) {
    assert.deepEqual(await sourceDevices(owner, from, to, "agent2api"), [first], `${from}..${to}`);
  }
});

test("R02-A: identical Agent2API tuple including conversations counts once", async () => {
  const owner = await instance.user();
  const first = await issue(owner, "Tuple A");
  const second = await issue(owner, "Tuple B");
  await insertRow({ owner, device: first, source: "agent2api", model: "gpt-6", conversations: 2 });
  await insertRow({ owner, device: second, source: "agent2api", model: "gpt-6", conversations: 2 });
  assert.equal(await sumV2(owner), "1000");
});

test("R02-B: same tokens but different conversations follow the account tuple semantics", async () => {
  const owner = await instance.user();
  const first = await issue(owner, "Conv A");
  const second = await issue(owner, "Conv B");
  await insertRow({ owner, device: first, source: "agent2api", model: "gpt-6", conversations: 1 });
  await insertRow({ owner, device: second, source: "agent2api", model: "gpt-6", conversations: 2 });
  assert.equal(await sumV2(owner), "2000");
  assert.equal(await accountSum(owner, "2026-01-01", "2027-01-01", "agent2api"), "2000");
});

test("R02-C: same total but different token breakdown follows the account tuple semantics", async () => {
  const owner = await instance.user();
  const first = await issue(owner, "Breakdown A");
  const second = await issue(owner, "Breakdown B");
  await insertRow({ owner, device: first, source: "agent2api", model: "gpt-6", tokens: 1000, input: 1000, output: 0 });
  await insertRow({ owner, device: second, source: "agent2api", model: "gpt-6", tokens: 1000, input: 600, output: 400 });
  assert.equal(await sumV2(owner), "2000");
  assert.equal(await accountSum(owner, "2026-01-01", "2027-01-01", "agent2api"), "2000");
});

test("R03: zero-token credit row no longer covers old TRAE tokens", async () => {
  const owner = await instance.user();
  const device = await issue(owner, "Zero-token span");
  await insertRow({ owner, device, source: "trae", model: "Kimi-K2.7-Code", tokens: 1000, hour: "2026-08-01T10:00:00Z" });
  await insertRow({ owner, device, source: "trae-cn", model: "kimi-k2.7-code", tokens: 0, credits: 10, costCny: 2, hour: "2026-08-01T10:30:00Z" });
  // W4-R2: all four guards now require a positive-Token CN row. The old 1000
  // is retained; credits/cost_cny stay independent.
  assert.equal(await sumV2(owner), "1000");
  assert.equal(await accountSum(owner, "2026-01-01", "2027-01-01", "trae"), "1000");
  const fs = require("node:fs");
  const path = require("node:path");
  const ingest = fs.readFileSync(path.join(__dirname, "..", "dashboard/edge-patches/tokentracker-ingest.ts"), "utf8");
  const costEvidence = fs.readFileSync(path.join(__dirname, "..", "src/lib/cost-evidence.js"), "utf8");
  const localApi = fs.readFileSync(path.join(__dirname, "..", "src/lib/local-api.js"), "utf8");
  assert.match(ingest, /source !== "trae-cn" \|\| \(Number\(r\.total_tokens\) \|\| 0\) <= 0/);
  assert.ok(costEvidence.includes("!== 'trae-cn') continue;"));
  assert.ok(costEvidence.includes("!(Number(row?.total_tokens) > 0)) continue;"));
  assert.match(localApi, /applyTraeDoubleCountGuard/);
});

// ── W4-R R05 permissions / shard range ──────────────────────────────
test("R05-A: anon/authenticated cannot execute the internal canonical RPC", async () => {
  const r = await instance.db.query(
    `SELECT has_function_privilege('anon','public.leaderboard_canonical_hourly(timestamptz,timestamptz,uuid,uuid)','EXECUTE') AS anon,
            has_function_privilege('authenticated','public.leaderboard_canonical_hourly(timestamptz,timestamptz,uuid,uuid)','EXECUTE') AS auth`,
  );
  assert.equal(r.rows[0].anon, false);
  assert.equal(r.rows[0].auth, false);
});

test("R05-B: total shard passes its UUID range and does not include the other shard", async () => {
  await instance.db.exec(`
    CREATE TABLE IF NOT EXISTS public.tokentracker_leaderboard_rollup_meta_v2(
      id integer PRIMARY KEY, through timestamptz, repair_from date, rebuilt_at timestamptz);
    INSERT INTO public.tokentracker_leaderboard_rollup_meta_v2(id,through,repair_from,rebuilt_at)
      VALUES (1,'2026-05-11T00:00:00Z','2025-06-23',now())
      ON CONFLICT (id) DO NOTHING;
    CREATE TABLE IF NOT EXISTS public.tokentracker_leaderboard_rollup_total_v2(
      user_id uuid, source text, model text, pricing_tier text, total_tokens bigint,
      input_tokens bigint, output_tokens bigint, cached_input_tokens bigint,
      cache_creation_input_tokens bigint, reasoning_output_tokens bigint);
  `);
  const one = await instance.user();
  const two = await instance.user();
  const [low, high] = [one, two].sort();
  const devLow = await issue(low, "Shard low");
  const devHigh = await issue(high, "Shard high");
  await insertRow({ owner: low, device: devLow, source: "trae-cn", model: "glm-5.2", tokens: 1000 });
  await insertRow({ owner: high, device: devHigh, source: "trae-cn", model: "glm-5.2", tokens: 700 });

  const r = await instance.db.query(
    `SELECT public.leaderboard_usage_grouped_total_shard('2027-01-01',$1,$2) AS j`,
    [low, high],
  );
  const rows = r.rows[0].j || [];
  assert.ok(rows.every((x) => x.user_id >= low && x.user_id < high), "shard range must be respected");
  assert.ok(!rows.some((x) => x.user_id === high), "high boundary is exclusive");
  const lowRows = rows.filter((x) => x.user_id === low);
  assert.equal(String(lowRows.reduce((sum, x) => sum + Number(x.total_tokens || 0), 0)), "1000");
});

test("W6-A RED: total shard must not read future total rollup when p_to < through", async () => {
  await instance.db.exec(`
    CREATE TABLE IF NOT EXISTS public.tokentracker_leaderboard_rollup_meta_v2(
      id integer PRIMARY KEY, through timestamptz, repair_from date, rebuilt_at timestamptz);
    INSERT INTO public.tokentracker_leaderboard_rollup_meta_v2(id,through,repair_from,rebuilt_at)
      VALUES (1,'2026-05-11T00:00:00Z','2025-06-23',now())
      ON CONFLICT (id) DO UPDATE SET through=EXCLUDED.through;
    CREATE TABLE IF NOT EXISTS public.tokentracker_leaderboard_rollup_total_v2(
      user_id uuid, source text, model text, pricing_tier text, total_tokens bigint,
      input_tokens bigint, output_tokens bigint, cached_input_tokens bigint,
      cache_creation_input_tokens bigint, reasoning_output_tokens bigint);
  `);
  const owner = await instance.user();
  const device = await issue(owner, "W6 cut");
  await insertRow({ owner, device, source: "trae-cn", model: "glm-5.2", tokens: 1000, hour: "2026-05-01T10:00:00Z" });
  await insertRow({ owner, device, source: "trae-cn", model: "glm-5.2", tokens: 1000, hour: "2026-05-10T12:00:00Z" });
  await instance.db.query(
    `INSERT INTO public.tokentracker_leaderboard_rollup_total_v2
     (user_id,source,model,pricing_tier,total_tokens,input_tokens,output_tokens,
      cached_input_tokens,cache_creation_input_tokens,reasoning_output_tokens)
     VALUES ($1,'trae-cn','glm-5.2','peak',2000,2000,0,0,0,0)`, [owner]);
  const r = await instance.db.query(
    `SELECT public.leaderboard_usage_grouped_total_shard('2026-05-10T00:00:00Z',$1,$2) AS j`,
    [owner, "ffffffff-ffff-4fff-8fff-ffffffffffff"],
  );
  const rows = r.rows[0].j || [];
  const total = rows.reduce((sum, row) => sum + Number(row.total_tokens || 0), 0);
  assert.equal(total, 1000, `p_to before through must exclude future rows, got ${total}`);
});

test("R05-C: total shard body forwards the UUID range into canonical", () => {
  const sql = require("node:fs").readFileSync(
    require("node:path").join(__dirname, "..", "migrations/20261213180000_leaderboard-canonical-usage.sql"),
    "utf8",
  );
  assert.match(sql, /leaderboard_canonical_hourly\(v_cut, p_to, p_user_from, p_user_to\)/);
});

test("R02-D: one Agent2API user is not duplicated or lost across UUID shard boundaries", async () => {
  const one = await instance.user();
  const two = await instance.user();
  const [low, high] = [one, two].sort();
  const a = await issue(low, "Agent shard low");
  const b = await issue(high, "Agent shard high");
  await insertRow({ owner: low, device: a, source: "agent2api", model: "gpt-6", tokens: 1000 });
  await insertRow({ owner: high, device: b, source: "agent2api", model: "gpt-6", tokens: 700 });

  const r = await instance.db.query(
    `SELECT public.leaderboard_usage_grouped_total_shard('2027-01-01',$1,$2) AS j`,
    [low, high],
  );
  const rows = (r.rows[0].j || []).filter((x) => x.source === "agent2api");
  assert.ok(rows.every((x) => x.user_id >= low && x.user_id < high));
  assert.ok(!rows.some((x) => x.user_id === high));
  assert.equal(String(rows.filter((x) => x.user_id === low).reduce((s, x) => s + Number(x.total_tokens || 0), 0)), "1000");
});
