// TT-LB-02 W4-R2: Cursor statistics/display decoupling and positive-Token
// TRAE CN coverage through the real ingest SQL.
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
  }, owner)).data;
}

async function insertRow({ owner, device, source, model, tokens = 1000, hour = "2026-08-01T00:00:00Z", credits = 0, costCny = 0, input = tokens, output = 0 }) {
  await instance.db.query(`INSERT INTO public.tokentracker_hourly
    (user_id, device_id, hour_start, source, model, input_tokens, cached_input_tokens,
     cache_creation_input_tokens, output_tokens, reasoning_output_tokens, total_tokens,
     billable_total_tokens, conversations, total_cost_usd, credits, cost_cny)
    VALUES ($1,$2,$3,$4,$5,$6,0,0,$7,0,$8,$8,1,0,$9,$10)`,
  [owner, device, hour, source, model, input, output, tokens, credits, costCny]);
}

async function accountSum(owner, from, to, source, deviceIds = null) {
  const r = await instance.db.query(
    `SELECT public.account_usage_grouped($1,$2,$3,$4,'hour',NULL,0) AS j`,
    [owner, deviceIds ?? [], from, to],
  );
  return String((r.rows[0].j || [])
    .filter((x) => !source || x.source === source)
    .reduce((sum, x) => sum + Number(x.total_tokens || 0), 0));
}

async function activeDevices(owner) {
  const r = await instance.db.query(`SELECT id FROM public.tokentracker_devices WHERE user_id=$1 AND revoked_at IS NULL`, [owner]);
  return r.rows.map((x) => x.id);
}

async function v2Sum(owner, from = "2026-01-01", to = "2027-01-01") {
  const r = await instance.db.query(
    `SELECT COALESCE(sum(total_tokens),0)::bigint AS n FROM public.leaderboard_hourly_dedup_v2($1,$2) WHERE user_id=$3`,
    [from, to, owner],
  );
  return String(r.rows[0].n);
}

async function cursorOwners(owner, from = "2026-01-01", to = "2027-01-01") {
  const r = await instance.db.query(
    `SELECT DISTINCT device_id::text AS id FROM public.leaderboard_canonical_hourly($1,$2)
     WHERE user_id=$3 AND source='cursor'`,
    [from, to, owner],
  );
  return r.rows.map((x) => x.id).sort();
}

async function canonicalField(owner, field, from = "2026-01-01", to = "2027-01-01") {
  const r = await instance.db.query(
    `SELECT ${field} AS v FROM public.leaderboard_canonical_hourly($1,$2) WHERE user_id=$3 AND source='cursor'`,
    [from, to, owner],
  );
  return r.rows.map((x) => Number(x.v));
}

test("C01: non-overlapping PC/Mac Cursor history sums; display owner stays fixed", async () => {
  const owner = await instance.user();
  const pc = (await issue(owner, "PC")).device_id;
  const mac = (await issue(owner, "Mac")).device_id;
  await insertRow({ owner, device: pc, source: "cursor", model: "auto", tokens: 1000, hour: "2026-06-01T00:00:00Z" });
  await insertRow({ owner, device: mac, source: "cursor", model: "auto", tokens: 500, hour: "2026-12-08T00:00:00Z" });
  assert.equal(await v2Sum(owner), "1500");
  assert.equal(await accountSum(owner, "2026-01-01", "2027-01-01", "cursor", await activeDevices(owner)), "1500");
  assert.equal(await v2Sum(owner, "2026-12-07", "2026-12-14"), "500");
  assert.deepEqual(await cursorOwners(owner), [pc]);
});

test("C02: same bucket two devices 1000 -> 1000", async () => {
  const owner = await instance.user();
  const a = (await issue(owner, "A")).device_id;
  const b = (await issue(owner, "B")).device_id;
  await insertRow({ owner, device: a, source: "cursor", model: "auto", tokens: 1000 });
  await insertRow({ owner, device: b, source: "cursor", model: "auto", tokens: 1000 });
  assert.equal(await v2Sum(owner), "1000");
});

test("C03: same bucket 1000/1500 uses the full winning 1500 row", async () => {
  const owner = await instance.user();
  const a = (await issue(owner, "A")).device_id;
  const b = (await issue(owner, "B")).device_id;
  await insertRow({ owner, device: a, source: "cursor", model: "auto", tokens: 1000, input: 1000 });
  await insertRow({ owner, device: b, source: "cursor", model: "auto", tokens: 1500, input: 1500 });
  assert.equal(await v2Sum(owner), "1500");
  assert.deepEqual(await canonicalField(owner, "input_tokens"), [1500]);
});

test("C04: same total different breakdown keeps one complete row, never mixes fields", async () => {
  const owner = await instance.user();
  const a = (await issue(owner, "A")).device_id;
  const b = (await issue(owner, "B")).device_id;
  await insertRow({ owner, device: a, source: "cursor", model: "auto", tokens: 1000, input: 1000, output: 0 });
  await insertRow({ owner, device: b, source: "cursor", model: "auto", tokens: 1000, input: 600, output: 400 });
  const inputs = await canonicalField(owner, "input_tokens");
  const outputs = await canonicalField(owner, "output_tokens");
  assert.equal(inputs.length, 1);
  assert.ok((inputs[0] === 1000 && outputs[0] === 0) || (inputs[0] === 600 && outputs[0] === 400));
});

test("C05: owner differs from upload device; account stats still include it once", async () => {
  const owner = await instance.user();
  const ownerDev = (await issue(owner, "Owner")).device_id;
  const uploadDev = (await issue(owner, "Uploader")).device_id;
  // Owner must actually have Cursor history, otherwise it is not an owner.
  await insertRow({ owner, device: ownerDev, source: "cursor", model: "auto", tokens: 500, hour: "2026-06-01T00:00:00Z" });
  await insertRow({ owner, device: uploadDev, source: "cursor", model: "auto", tokens: 1000, hour: "2026-12-08T00:00:00Z" });
  assert.equal(await v2Sum(owner), "1500");
  assert.equal(await accountSum(owner, "2026-01-01", "2027-01-01", "cursor", await activeDevices(owner)), "1500");
  assert.equal(await accountSum(owner, "2026-01-01", "2027-01-01", "cursor", [uploadDev]), "0");
  assert.deepEqual(await cursorOwners(owner), [ownerDev]);
});

test("C06: owner revoked -> display owner moves, history does not disappear", async () => {
  const owner = await instance.user();
  const first = (await issue(owner, "First")).device_id;
  const second = (await issue(owner, "Second")).device_id;
  await insertRow({ owner, device: first, source: "cursor", model: "auto", tokens: 1000, hour: "2026-06-01T00:00:00Z" });
  await insertRow({ owner, device: second, source: "cursor", model: "auto", tokens: 500, hour: "2026-06-02T00:00:00Z" });
  await instance.db.query(`UPDATE public.tokentracker_devices SET revoked_at=now() WHERE id=$1`, [first]);
  assert.equal(await v2Sum(owner), "1500");
  assert.deepEqual(await cursorOwners(owner), [second]);
});

test("C07: no active owner keeps account history, device rows do not fabricate", async () => {
  const owner = await instance.user();
  const dev = (await issue(owner, "Only")).device_id;
  await insertRow({ owner, device: dev, source: "cursor", model: "auto", tokens: 1000 });
  await instance.db.query(`UPDATE public.tokentracker_devices SET revoked_at=now() WHERE id=$1`, [dev]);
  assert.equal(await v2Sum(owner), "1000");
  assert.equal(await accountSum(owner, "2026-01-01", "2027-01-01", "cursor", []), "1000");
  assert.deepEqual(await cursorOwners(owner), [null]);
});

test("C08: week/month/total keep the same owner", async () => {
  const owner = await instance.user();
  const pc = (await issue(owner, "PC")).device_id;
  const mac = (await issue(owner, "Mac")).device_id;
  await insertRow({ owner, device: pc, source: "cursor", model: "auto", tokens: 1000, hour: "2026-06-01T00:00:00Z" });
  await insertRow({ owner, device: mac, source: "cursor", model: "auto", tokens: 500, hour: "2026-12-08T00:00:00Z" });
  for (const [from, to] of [["2026-12-07", "2026-12-14"], ["2026-12-01", "2027-01-01"], ["2026-01-01", "2027-01-01"]]) {
    assert.deepEqual(await cursorOwners(owner, from, to), [pc], `${from}..${to}`);
  }
});

// ── Z: real ingest SQL ───────────────────────────────────────────────
function row(source, model, tokens, hour, credits = 0, costCny = 0) {
  return {
    hour_start: hour, source, model,
    input_tokens: tokens, cached_input_tokens: 0, cache_creation_input_tokens: 0,
    output_tokens: 0, reasoning_output_tokens: 0, total_tokens: tokens,
    billable_total_tokens: tokens, conversations: 1, total_cost_usd: 0,
    credits, cost_cny: costCny,
  };
}

async function upload(device, buckets) {
  const r = await instance.request("tokentracker-ingest", { buckets }, device.token);
  assert.equal(r.response.status, 200, r.data?.error || "ingest failed");
  return r.data;
}

async function countRows(owner) {
  const r = await instance.db.query(
    `SELECT source, count(*)::int AS n, sum(total_tokens)::bigint AS tokens
     FROM public.tokentracker_hourly WHERE user_id=$1 GROUP BY source ORDER BY source`,
    [owner],
  );
  return r.rows;
}

test("Z01: same batch old TRAE 1000 + zero-Token CN credit row both persist", async () => {
  const owner = await instance.user();
  const dev = await issue(owner, "Z01");
  await upload(dev, [
    row("trae", "Kimi-K2.7-Code", 1000, "2026-08-01T10:00:00Z"),
    row("trae-cn", "kimi-k2.7-code", 0, "2026-08-01T10:30:00Z", 10, 2),
  ]);
  const rows = await countRows(owner);
  assert.equal(String(rows.find((x) => x.source === "trae")?.tokens), "1000");
  assert.equal(String(rows.find((x) => x.source === "trae-cn")?.n), "1");
  assert.equal(await v2Sum(owner), "1000");
});

test("Z02: zero-Token CN first, old TRAE 1000 later is not rejected by SQL", async () => {
  const owner = await instance.user();
  const dev = await issue(owner, "Z02");
  await upload(dev, [row("trae-cn", "kimi-k2.7-code", 0, "2026-08-01T10:30:00Z", 10, 2)]);
  await upload(dev, [row("trae", "Kimi-K2.7-Code", 1000, "2026-08-01T10:00:00Z")]);
  assert.equal(String((await countRows(owner)).find((x) => x.source === "trae")?.tokens), "1000");
});

test("Z03: old TRAE first, zero-Token CN later keeps 1000", async () => {
  const owner = await instance.user();
  const dev = await issue(owner, "Z03");
  await upload(dev, [row("trae", "Kimi-K2.7-Code", 1000, "2026-08-01T10:00:00Z")]);
  await upload(dev, [row("trae-cn", "kimi-k2.7-code", 0, "2026-08-01T10:30:00Z", 10, 2)]);
  assert.equal(await v2Sum(owner), "1000");
  assert.equal(await accountSum(owner, "2026-01-01", "2027-01-01", "trae", await activeDevices(owner)), "1000");
});

test("Z04: positive-Token CN still covers old TRAE", async () => {
  const owner = await instance.user();
  const dev = await issue(owner, "Z04");
  await upload(dev, [
    row("trae", "Kimi-K2.7-Code", 1000, "2026-08-01T10:00:00Z"),
    row("trae-cn", "kimi-k2.7-code", 1000, "2026-08-01T10:30:00Z"),
  ]);
  const rows = await countRows(owner);
  assert.equal(rows.some((x) => x.source === "trae"), false);
  assert.equal(await v2Sum(owner), "1000");
});

test("Z05: case/offset with zero CN keeps old TRAE; positive CN covers", async () => {
  const owner = await instance.user();
  const dev = await issue(owner, "Z05");
  await upload(dev, [
    row("trae", "Kimi-K2.7-Code", 1000, "2026-08-01T10:00:00Z"),
    row("trae-cn", "kimi-k2.7-code", 0, "2026-08-01T10:30:00Z", 10, 2),
  ]);
  assert.equal(await v2Sum(owner), "1000");
});

test("Z06: zero Token/credits/CN does not cover old TRAE", async () => {
  const owner = await instance.user();
  const dev = await issue(owner, "Z06");
  await upload(dev, [
    row("trae", "Kimi-K2.7-Code", 1000, "2026-08-01T10:00:00Z"),
    row("trae-cn", "kimi-k2.7-code", 0, "2026-08-01T10:30:00Z", 0, 0),
  ]);
  assert.equal(await v2Sum(owner), "1000");
});

test("Z07: different users are never covered across accounts", async () => {
  const one = await instance.user();
  const two = await instance.user();
  const a = await issue(one, "Z07a");
  const b = await issue(two, "Z07b");
  await upload(a, [row("trae", "Kimi-K2.7-Code", 1000, "2026-08-01T10:00:00Z")]);
  await upload(b, [row("trae-cn", "kimi-k2.7-code", 0, "2026-08-01T10:30:00Z", 10, 2)]);
  assert.equal(await v2Sum(one), "1000");
});

test("Z08: real ingest then account and leaderboard read the same 1000", async () => {
  const owner = await instance.user();
  const dev = await issue(owner, "Z08");
  await upload(dev, [
    row("trae", "Kimi-K2.7-Code", 1000, "2026-08-01T10:00:00Z"),
    row("trae-cn", "kimi-k2.7-code", 0, "2026-08-01T10:30:00Z", 10, 2),
  ]);
  assert.equal(await v2Sum(owner), "1000");
  assert.equal(await accountSum(owner, "2026-01-01", "2027-01-01", "trae", await activeDevices(owner)), "1000");
});
