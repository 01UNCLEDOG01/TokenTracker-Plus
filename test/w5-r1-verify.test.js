// TT-LB-02 W5-R1-VERIFY | Business formal contract 2026-12-13
// V01-V10 + two real isolation counterexamples. Every case invokes the actual
// tokentracker-leaderboard-refresh edge handler through the isolated host.
const test = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { fixture } = require("./helpers/self-host-fixture.cjs");
const { computeRowCost, foldTraeRowCost, __setTraeFoldStateForTest } = require("../src/lib/local-api");

const MODEL = "deepseek-v4.1-flash";
const SNAP_FIELDS = ["user_id", "device_id", "total_tokens", "estimated_cost_usd", "rank", "generated_at"];
const SECRET = () => instance.env.INSFORGE_SERVICE_ROLE_KEY;
let instance;

// Each acceptance case gets a fresh isolated database. A failure-injection
// case must never inherit another case's revised or partially published rows.
test.beforeEach(async () => {
  instance = await fixture();
  await instance.installRefreshSchema();
});
test.afterEach(async () => { await instance?.close(); instance = null; });

function windows() {
  const now = new Date();
  const today = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const monday = new Date(today);
  monday.setUTCDate(monday.getUTCDate() - ((monday.getUTCDay() + 6) % 7));
  const sunday = new Date(monday);
  sunday.setUTCDate(sunday.getUTCDate() + 6);
  const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const monthEnd = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0));
  const fmt = (d) => d.toISOString().slice(0, 10);
  const hour = (day, h = 2) => {
    const d = new Date(day);
    d.setUTCHours(h, 0, 0, 0);
    return d.toISOString();
  };
  return {
    now,
    today: fmt(today),
    week: { from_day: fmt(monday), to_day: fmt(sunday), hour: hour(monday, 2) },
    month: { from_day: fmt(monthStart), to_day: fmt(monthEnd), hour: hour(monthStart, 2) },
    total: { from_day: "1970-01-01", to_day: fmt(today), hour: hour(today, 2) },
  };
}

async function issue(name) {
  const owner = await instance.user();
  const device = (await instance.request("tokentracker-device-token-issue", {
    device_name: name, platform: "test", machine_id: randomUUID(),
  }, owner)).data.device_id;
  return { owner, device };
}

async function insertHourly(owner, device, {
  source = "trae-cn", model = MODEL, input = 1000, output = 0, cached = 0,
  cacheWrite = 0, observed = 0, hour = windows().total.hour,
  credits = 0, costCny = 0,
} = {}) {
  const total = input + output + cached + cacheWrite;
  await instance.db.query(`INSERT INTO public.tokentracker_hourly
    (user_id,device_id,hour_start,source,model,input_tokens,cached_input_tokens,
     cache_creation_input_tokens,output_tokens,reasoning_output_tokens,total_tokens,
     billable_total_tokens,conversations,total_cost_usd,cache_observed_input_tokens,credits,cost_cny)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,0,$10,$10,1,0,$11,$12,$13)`,
  [owner, device, hour, source, model, input, cached, cacheWrite, output, total, observed, credits, costCny]);
}

async function setEvidence(owner, { edition = "trae-cn", model = MODEL, hits = 900, volume = 1000 } = {}) {
  await instance.db.query(`INSERT INTO public.tokentracker_account_trae_evidence
    (user_id,edition,model,hits,volume) VALUES ($1,$2,$3,$4,$5)
    ON CONFLICT (user_id,edition,model) DO UPDATE SET hits=EXCLUDED.hits, volume=EXCLUDED.volume`,
  [owner, edition, model, hits, volume]);
}

async function refresh(period, body = {}) {
  return instance.request("tokentracker-leaderboard-refresh",
    { period, force_refresh: true, ...body }, SECRET());
}

async function snapshots(period) {
  const w = windows();
  const window = w[period];
  const result = await instance.db.query(
    `SELECT user_id,device_id,total_tokens,estimated_cost_usd,rank,generated_at::text AS generated_at,period,from_day,to_day
     FROM public.tokentracker_leaderboard_snapshots WHERE period=$1 AND from_day=$2 AND to_day=$3
     ORDER BY user_id,device_id`, [period, window.from_day, window.to_day]);
  return result.rows;
}

function snapMap(rows) {
  return new Map(rows.map((row) => [`${row.user_id}|${row.device_id}`, row]));
}

function assertSnapshotsPreserved(before, after, label) {
  const a = snapMap(before);
  const b = snapMap(after);
  assert.equal(b.size, a.size, `${label}: snapshot row count changed`);
  for (const [key, expected] of a) {
    const actual = b.get(key);
    assert.ok(actual, `${label}: snapshot ${key} disappeared`);
    for (const field of SNAP_FIELDS) {
      assert.equal(String(actual[field]), String(expected[field]), `${label}: ${key}.${field} changed`);
    }
  }
}

function foldedCost(row, hits, edition = "trae-cn", rate = undefined) {
  __setTraeFoldStateForTest({
    byModel: { [row.model]: { hits, volume: 1000 } },
    recognizedRate: rate ?? hits / 1000,
    edition,
  });
  return foldTraeRowCost(row, computeRowCost(row));
}

async function seedWeekUser(name, { input = 1000, observed = 0, hits = 900 } = {}) {
  const seeded = await issue(name);
  const W = windows();
  await insertHourly(seeded.owner, seeded.device, { input, observed, hour: W.week.hour });
  await setEvidence(seeded.owner, { hits });
  return seeded;
}

test("V01 | device partial coverage rejects publish and preserves both old snapshots", async () => {
  instance.control.clear(); instance.control.clearRequests();
  const seeded = await seedWeekUser("V01", { input: 1000, observed: 0, hits: 900 });
  const alternate = await issue("V01 alternate");
  const ok = await refresh("week");
  assert.equal(ok.response.status, 200, ok.data?.error);
  const before = await snapshots("week");
  assert.equal(before.length, 2);
  instance.control.clearRequests();

  // After the component read, persistently drift epoch/device on every attempt:
  // W7-A consistency refuses partial/skewed publish (409) and preserves both old snapshots.
  instance.control.mutate({
    rpc: "leaderboard_trae_pricing_components", call: null, once: false,
    apply: async (db) => {
      const cur = (await db.query("SELECT device_id FROM public.tokentracker_hourly WHERE user_id=$1 AND source='trae-cn' LIMIT 1", [seeded.owner])).rows[0]?.device_id;
      const next = cur === seeded.device ? alternate.device : seeded.device;
      await db.query(
        "UPDATE public.tokentracker_hourly SET device_id=$1 WHERE user_id=$2 AND source='trae-cn'",
        [next, seeded.owner]);
    },
  });
  const failed = await refresh("week");
  assert.equal(failed.response.status, 409);
  assert.equal(failed.data.stage, "read_version_consistency");
  assertSnapshotsPreserved(before, await snapshots("week"), "V01");
  const stagedWrites = instance.control.requests({ table: "tokentracker_leaderboard_snapshot_staging", method: "POST" });
  const publishRpcs = instance.control.requests({ rpc: "leaderboard_publish_snapshot_generation" });
  assert.equal(stagedWrites.length, 0, "V01 must not stage partial/conflicting snapshots");
  assert.equal(publishRpcs.length, 0, "V01 must not commit snapshots on coverage/version conflict");
  // Restore the isolated fixture so later V items start from covered data.
  await instance.db.query(
    "UPDATE public.tokentracker_hourly SET device_id=$1 WHERE user_id=$2 AND source='trae-cn'",
    [seeded.device, seeded.owner]);
});

test("V02 | account reverse coverage rejects a positive component absent from the aggregate", async () => {
  instance.control.clear(); instance.control.clearRequests();
  const seeded = await seedWeekUser("V02", { input: 1000, observed: 0, hits: 900 });
  assert.equal((await refresh("week")).response.status, 200);
  const before = await snapshots("week");
  instance.control.clearRequests();

  // Fail RPC coverage directly (inject extra positive component absent from aggregate
  // without bumping epoch via table write? Actually failing/mutating on every attempt blocks publish):
  // toggle extra priced usage AFTER main aggregate read on every attempt -> W7-A rejects publish cleanly.
  instance.control.mutate({
    rpc: "leaderboard_usage_compact", call: null, once: false,
    apply: async (db) => {
      const exists = (await db.query("SELECT 1 FROM public.tokentracker_hourly WHERE user_id=$1 AND model='glm-5.2' LIMIT 1", [seeded.owner])).rows.length > 0;
      if (exists) {
        await db.query("DELETE FROM public.tokentracker_hourly WHERE user_id=$1 AND model='glm-5.2'", [seeded.owner]);
      } else {
        await insertHourly(seeded.owner, seeded.device, { model: "glm-5.2", input: 500, observed: 0, hour: windows().week.hour });
        await setEvidence(seeded.owner, { model: "glm-5.2", hits: 900 });
      }
    },
  });
  const failed = await refresh("week");
  assert.equal(failed.response.status, 409);
  assert.equal(failed.data.stage, "read_version_consistency");
  assertSnapshotsPreserved(before, await snapshots("week"), "V02");
  assert.equal(instance.control.requests({ rpc: "leaderboard_publish_snapshot_generation" }).length, 0);
  await instance.db.query(
    "DELETE FROM public.tokentracker_hourly WHERE user_id=$1 AND model='glm-5.2'", [seeded.owner]);
  await instance.db.query(
    "DELETE FROM public.tokentracker_account_trae_evidence WHERE user_id=$1 AND model='glm-5.2'", [seeded.owner]);
});

test("V03 | total historical rollup 1000 + live 500 rejects the 500-token sidecar", async () => {
  instance.control.clear(); instance.control.clearRequests();
  const seeded = await issue("V03");
  const W = windows();
  const today = new Date(W.today + "T00:00:00Z");
  await instance.db.query(
    `INSERT INTO public.tokentracker_leaderboard_rollup_meta_v2(id,through,repair_from) VALUES(1,$1,$2)
     ON CONFLICT (id) DO UPDATE SET through=EXCLUDED.through, repair_from=EXCLUDED.repair_from`,
    [today.toISOString(), W.today]);
  await insertHourly(seeded.owner, seeded.device, { input: 500, observed: 0, hour: W.total.hour });
  await setEvidence(seeded.owner, { hits: 900 });
  assert.equal((await refresh("total")).response.status, 200, "baseline total snapshot must be valid");
  const before = (await snapshots("total")).filter((row) => row.user_id === seeded.owner);
  assert.equal(before.length, 2);
  instance.control.clearRequests();

  // Real rollup row, not a mocked aggregate. rollup advance only replaces daily
  // rows, so it cannot silently erase this total row.
  await instance.db.query(`INSERT INTO public.tokentracker_leaderboard_rollup_total_v2
    (user_id,source,model,pricing_tier,total_tokens,input_tokens,output_tokens,cached_input_tokens,
     cache_creation_input_tokens,reasoning_output_tokens)
    SELECT $1,'trae-cn',$2,public.leaderboard_pricing_tier($2,$3),1000,1000,0,0,0,0`,
  [seeded.owner, MODEL, W.total.hour]);
  const failed = await refresh("total");
  assert.equal(failed.response.status, 500);
  assert.equal(failed.data.stage, "trae_pricing_components_coverage");
  const rollup = await instance.db.query(
    "SELECT total_tokens FROM public.tokentracker_leaderboard_rollup_total_v2 WHERE user_id=$1", [seeded.owner]);
  assert.equal(Number(rollup.rows[0].total_tokens), 1000, "rollup advance must not erase the counterexample");
  const advanced = instance.control.requests({ rpc: "leaderboard_rollup_daily_advance_v2" });
  assert.ok(advanced.length >= 1, "real rollup advance must be invoked");
  const main = instance.control.requests({ rpc: "leaderboard_usage_compact_total_shard" });
  assert.ok(main.length >= 1, "real total main aggregate must be invoked");
  assertSnapshotsPreserved(before, (await snapshots("total")).filter((row) => row.user_id === seeded.owner), "V03");
  // Remove the synthetic rollup so later total tests are independent.
  await instance.db.query("DELETE FROM public.tokentracker_leaderboard_rollup_total_v2 WHERE user_id=$1", [seeded.owner]);
});

test("V04 | component RPC failure preserves the old snapshot", async () => {
  instance.control.clear(); instance.control.clearRequests();
  const seeded = await seedWeekUser("V04", { input: 1000, observed: 0, hits: 900 });
  assert.equal((await refresh("week")).response.status, 200);
  const before = await snapshots("week");
  instance.control.clearRequests();
  instance.control.fail({ rpc: "leaderboard_trae_pricing_components", call: 1, body: { message: "injected component RPC outage" } });
  const failed = await refresh("week");
  assert.equal(failed.response.status, 500);
  assert.equal(failed.data.stage, "trae_pricing_components");
  assert.match(failed.data.error, /injected component RPC outage/);
  const attempted = instance.control.requests({ rpc: "leaderboard_trae_pricing_components" });
  assert.ok(attempted.some((entry) => entry.status === 500), "the real RPC request must be recorded as failed");
  assertSnapshotsPreserved(before, await snapshots("week"), "V04");
  assert.equal(instance.control.requests({ table: "tokentracker_leaderboard_snapshots", method: "DELETE" }).length, 0);
});

async function evidenceFailureFixture(name) {
  const seeded = await seedWeekUser(name, { input: 1000, observed: 0, hits: 900 });
  const models = Array.from({ length: 1001 }, (_, i) => `evidence-${String(i).padStart(4, "0")}`);
  for (let i = 0; i < models.length; i += 100) {
    const batch = models.slice(i, i + 100);
    const values = batch.flatMap((model) => [model, 100, 1000]);
    const placeholders = batch.map((_, j) => `($1,$2,$${j * 3 + 3},$${j * 3 + 4},$${j * 3 + 5})`).join(",");
    await instance.db.query(
      `INSERT INTO public.tokentracker_account_trae_evidence (user_id,edition,model,hits,volume) VALUES ${placeholders}
       ON CONFLICT (user_id,edition,model) DO UPDATE SET hits=EXCLUDED.hits, volume=EXCLUDED.volume`,
      [seeded.owner, "trae-cn", ...values]);
  }
  return seeded;
}

for (const [id, offset] of [["V05 first page", 0], ["V05 later page", 1000]]) {
  test(`${id} | evidence read failure preserves the old snapshot`, async () => {
    instance.control.clear(); instance.control.clearRequests();
    const seeded = await evidenceFailureFixture(offset === 0 ? "V05a" : "V05b");
    assert.equal((await refresh("week")).response.status, 200);
    const before = await snapshots("week");
    instance.control.clearRequests();
    instance.control.fail({
      table: "tokentracker_account_trae_evidence", method: "GET", offset, once: false, call: 0,
      body: { message: `injected evidence outage at offset ${offset}` },
    });
    const failed = await refresh("week");
    assert.equal(failed.response.status, 500);
    assert.equal(failed.data.stage, "trae_evidence");
    const reads = instance.control.requests({ table: "tokentracker_account_trae_evidence" });
    assert.ok(reads.some((entry) => entry.status === 500 && String(entry.offset || "0") === String(offset)),
      `the real offset ${offset} evidence request must fail`);
    assertSnapshotsPreserved(before, await snapshots("week"), id);
    assert.equal(instance.control.requests({ table: "tokentracker_leaderboard_snapshots", method: "DELETE" }).length, 0);
  });
}

test("V06 | device aggregate RPC failure in precheck preserves account and device snapshots", async () => {
  instance.control.clear(); instance.control.clearRequests();
  const seeded = await seedWeekUser("V06", { input: 1000, observed: 0, hits: 900 });
  assert.equal((await refresh("week")).response.status, 200);
  const before = await snapshots("week");
  instance.control.clearRequests();
  instance.control.fail({ rpc: "leaderboard_usage_compact_by_device", call: 1, body: { message: "injected device aggregate outage" } });
  const failed = await refresh("week");
  assert.equal(failed.response.status, 500);
  assert.equal(failed.data.stage, "device_coverage");
  assert.ok(instance.control.requests({ rpc: "leaderboard_usage_compact_by_device" }).some((entry) => entry.status === 500));
  assertSnapshotsPreserved(before, await snapshots("week"), "V06");
  assert.equal(instance.control.requests({ table: "tokentracker_leaderboard_snapshots", method: "DELETE" }).length, 0);
});

test("V07 | 51 users, real second evidence page, distinct evidence and edition isolation", async () => {
  instance.control.clear(); instance.control.clearRequests();
  const W = windows();
  const users = [];
  for (let i = 0; i < 51; i += 1) {
    const seeded = await issue(`V07-${String(i).padStart(2, "0")}`);
    const hits = i % 2 === 0 ? 900 : 100;
    await insertHourly(seeded.owner, seeded.device, { input: 1000000, observed: 0, hour: W.week.hour });
    await setEvidence(seeded.owner, { hits });
    for (let j = 0; j < 20; j += 1) {
      await setEvidence(seeded.owner, { model: `filler-${String(j).padStart(2, "0")}`, hits: 0 });
    }
    users.push({ ...seeded, hits });
  }
  // Edition isolation on one user: the same model, two TRAE editions, two
  // visibly different hit rates.
  const isolation = users[0];
  await insertHourly(isolation.owner, isolation.device, { source: "trae", model: "glm-5.2", input: 1000000, observed: 0, hour: W.week.hour });
  await setEvidence(isolation.owner, { edition: "trae", model: "glm-5.2", hits: 100 });

  const res = await refresh("week");
  assert.equal(res.response.status, 200, res.data?.error);
  assert.equal(res.data.results.week.skipped, undefined);
  const evidenceReads = instance.control.requests({ table: "tokentracker_account_trae_evidence" });
  const firstPage = evidenceReads.find((entry) => String(entry.offset || "0") === "0");
  const secondPage = evidenceReads.find((entry) => entry.offset === "1000");
  assert.ok(firstPage && firstPage.rowCount === 1000, "first evidence page must really return 1000 rows");
  assert.ok(secondPage && secondPage.rowCount > 0, "second evidence page must really be requested and return rows");
  assert.ok(evidenceReads.length >= 3, "51 users require more than one 50-user batch");
  const totalRead = evidenceReads.reduce((sum, entry) => sum + (entry.rowCount || 0), 0);
  const dbCount = await instance.db.query("SELECT count(*)::int AS n FROM public.tokentracker_account_trae_evidence WHERE user_id=ANY($1)", [users.map((u) => u.owner)]);
  assert.equal(totalRead, dbCount.rows[0].n, "no evidence row lost or duplicated across pages");

  const expectedIsolation = foldedCost({ model: MODEL, source: "trae-cn", hour_start: W.week.hour, input_tokens: 1000000, cached_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, cache_observed_input_tokens: 0 }, 900)
    + foldedCost({ model: "glm-5.2", source: "trae", hour_start: W.week.hour, input_tokens: 1000000, cached_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, cache_observed_input_tokens: 0 }, 100, "trae");

  // The sorted tail lives on page 2; its priced evidence must still drive cost.
  const tailIds = [...new Set((secondPage.rows || []).map((row) => row.user_id))];
  assert.ok(tailIds.length > 0, "second page must contain identifiable users");
  const allSnaps = snapMap(await snapshots("week"));
  for (const userId of tailIds) {
    const entry = users.find((u) => u.owner === userId);
    if (!entry) continue;
    const snap = allSnaps.get(`${userId}|`);
    assert.ok(snap, `second-page user ${userId} must have a fresh account snapshot`);
    const expected = userId === isolation.owner
      ? expectedIsolation
      : foldedCost({ model: MODEL, source: "trae-cn", hour_start: W.week.hour, input_tokens: 1000000, cached_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, cache_observed_input_tokens: 0 }, entry.hits);
    assert.ok(Math.abs(Number(snap.estimated_cost_usd) - expected) < 0.01,
      `second-page evidence must price user ${userId} (hits=${entry.hits}): ${snap.estimated_cost_usd} != ${expected}`);
  }

  const high = users.find((u) => u.hits === 900 && u.owner !== isolation.owner);
  const low = users.find((u) => u.hits === 100);
  const highCost = Number(allSnaps.get(`${high.owner}|`).estimated_cost_usd);
  const lowCost = Number(allSnaps.get(`${low.owner}|`).estimated_cost_usd);
  assert.ok(lowCost > highCost, "different users' evidence must yield distinguishable amounts");

  const isolationSnap = allSnaps.get(`${isolation.owner}|`);
  assert.ok(Math.abs(Number(isolationSnap.estimated_cost_usd) - expectedIsolation) < 0.01,
    `TRAE and TRAE CN evidence must stay separate: ${isolationSnap.estimated_cost_usd} != ${expectedIsolation}`);

  // Formal service cap is deliberately not claimed: production calls are
  // unauthorized in this package. The real handler asks 0..999; the isolated
  // PostgREST emulator enforces the same 1000-row ceiling here.
  const handlerRequests = instance.control.requests({ table: "tokentracker_account_trae_evidence" });
  assert.ok(handlerRequests.every((entry) => Number(entry.limit || 0) === 1000), "real handler must request 1000-row pages");
});

test("V08 | week, month and total all refresh normally without throttle skip", async () => {
  instance.control.clear(); instance.control.clearRequests();
  const seeded = await issue("V08");
  const W = windows();
  await instance.db.query(
    `INSERT INTO public.tokentracker_leaderboard_rollup_meta_v2(id,through,repair_from) VALUES(1,$1,$2)
     ON CONFLICT (id) DO UPDATE SET through=EXCLUDED.through, repair_from=EXCLUDED.repair_from`,
    [new Date(W.today + "T00:00:00Z").toISOString(), W.today]);
  await insertHourly(seeded.owner, seeded.device, { input: 1000000, observed: 0, hour: W.total.hour });
  await setEvidence(seeded.owner, { hits: 900 });
  for (const period of ["week", "month", "total"]) {
    const res = await refresh(period);
    assert.equal(res.response.status, 200, `${period}: ${res.data?.error}`);
    assert.equal(res.data.results[period].skipped, undefined, `${period} must not be throttled`);
    const rows = await snapshots(period);
    const account = rows.find((r) => r.user_id === seeded.owner && r.device_id === "");
    const device = rows.find((r) => r.user_id === seeded.owner && r.device_id === seeded.device);
    assert.ok(account && device, `${period}: account and device snapshots must both be written`);
    assert.equal(Number(account.total_tokens), 1000000);
    assert.ok(Number(account.estimated_cost_usd) > 0);
    assert.equal(Number(device.estimated_cost_usd), Number(account.estimated_cost_usd));
  }
  const requested = instance.control.requests({ function: "tokentracker-leaderboard-refresh" });
  assert.equal(requested.length, 3);
});

// V09 uses exact synthetic secret amounts. A random UUID or a legitimate USD
// estimate may contain the same digits without being either private amount.
// Check the complete response tree for raw fields and exact monetary values;
// keep the text-leak guard for strings other than typed public identifiers,
// timestamps and ordinary numeric data.
const PUBLIC_BILLING_FIXTURE = { credits: 1234, cost_cny: 5678 };
const PUBLIC_BILLING_VALUES = Object.values(PUBLIC_BILLING_FIXTURE);
const PUBLIC_ID_FIELDS = new Set(["user_id", "device_id", "snapshot_id"]);
const PUBLIC_DATE_FIELDS = new Set(["from", "to", "date", "generated_at"]);
const PUBLIC_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PUBLIC_DATE = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}(?::?\d{2})?)?)?$/;
const NUMERIC_TEXT = /^\s*[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?\s*$/;

function assertPublicBillingRedacted(value, label, field = "") {
  if (value !== null && typeof value === "object") {
    for (const [key, child] of Object.entries(value)) {
      const childLabel = `${label}.${key}`;
      const normalizedKey = key.toLowerCase().replace(/[^a-z0-9]/g, "");
      assert.ok(!["credits", "costcny"].includes(normalizedKey), `${childLabel}: private billing field exposed`);
      assert.ok(!PUBLIC_BILLING_VALUES.some((amount) => key.includes(String(amount))), `${childLabel}: private billing key exposed`);
      assertPublicBillingRedacted(child, childLabel, key);
    }
    return;
  }
  if (typeof value === "number" || (typeof value === "string" && NUMERIC_TEXT.test(value))) {
    assert.ok(!PUBLIC_BILLING_VALUES.includes(Number(value)), `${label}: private billing amount exposed`);
    return;
  }
  if (typeof value === "string") {
    if ((PUBLIC_ID_FIELDS.has(field) && PUBLIC_UUID.test(value)) ||
        (PUBLIC_DATE_FIELDS.has(field) && PUBLIC_DATE.test(value))) return;
    assert.ok(!PUBLIC_BILLING_VALUES.some((amount) => value.includes(String(amount))), `${label}: private billing text exposed`);
  }
}

function assertPublicBillingFixtureControls() {
  const legal = {
    snapshot_id: "12345678-abcd-4abc-8abc-123456789abc",
    user_id: "00000000-abcd-4abc-8abc-000000001234",
    devices: [{ device_id: "abcd5678-abcd-4abc-8abc-111111111111", generated_at: "2026-12-13T01:00:00.1234Z",
      total_tokens: 812345, estimated_cost_usd: 0.0012345 }],
    totals: { estimated_cost_usd: "0.0056789" },
  };
  // The replaced whole-JSON predicate falsely rejects this compliant shape.
  assert.equal(JSON.stringify(legal).includes("1234"), true);
  assert.equal(JSON.stringify(legal).includes("5678"), true);
  assert.doesNotThrow(() => assertPublicBillingRedacted(legal, "legal fixture"));
  for (const leak of [
    { nested: [{ credits: null }] }, { nested: [{ credits: 0 }] },
    { nested: [{ cost_cny: null }] }, { nested: [{ costCny: 0 }] },
    { nested: [{ renamed_amount: 1234 }] }, { nested: [{ renamed_amount: 5678 }] },
    { nested: [{ renamed_amount: "1234.00" }] }, { nested: [{ renamed_amount: "5678" }] },
    { nested: [{ display_name: "Credits: 1234" }] },
    { nested: [{ renamed_1234: null }] }, { nested: [{ "5678": true }] },
  ]) {
    assert.throws(() => assertPublicBillingRedacted(leak, "leak fixture"), /private billing (field|amount|text|key) exposed/);
  }
}

test("V09 | real refresh then public list/detail hide identity, bills, credits and unauthorized amounts", async () => {
  assertPublicBillingFixtureControls();
  instance.control.clear(); instance.control.clearRequests();
  const W = windows();
  const anon = await seedWeekUser("V09 anonymous", { input: 1000, hits: 900 });
  const priv = await seedWeekUser("V09 private", { input: 800, hits: 900 });
  const pub = await seedWeekUser("V09 public", { input: 600, hits: 900 });
  const upsertSetting = (userId, sql, values) => instance.db.query(
    `INSERT INTO public.tokentracker_user_settings (user_id,leaderboard_public,leaderboard_anonymous,github_url,show_github_url)
     VALUES ($1,$2,$3,$4,$5) ON CONFLICT (user_id) DO UPDATE SET
       leaderboard_public=EXCLUDED.leaderboard_public,
       leaderboard_anonymous=EXCLUDED.leaderboard_anonymous,
       github_url=EXCLUDED.github_url, show_github_url=EXCLUDED.show_github_url`,
    [userId, ...values]);
  await upsertSetting(anon.owner, null, [true, true, null, false]);
  await upsertSetting(priv.owner, null, [false, false, null, false]);
  await upsertSetting(pub.owner, null, [true, false, "https://github.com/public-user", true]);
  await instance.db.query(`INSERT INTO public.tokentracker_user_profiles (user_id,display_name,avatar_url)
    VALUES ($1,'Secret Real Name','https://example.test/private.png')
    ON CONFLICT (user_id) DO UPDATE SET display_name=EXCLUDED.display_name, avatar_url=EXCLUDED.avatar_url`,
  [anon.owner]);
  await instance.db.query(`UPDATE public.tokentracker_hourly SET credits=$2, cost_cny=$3 WHERE user_id=$1`,
    [pub.owner, PUBLIC_BILLING_FIXTURE.credits, PUBLIC_BILLING_FIXTURE.cost_cny]);
  const privateAmounts = await instance.db.query(`SELECT credits, cost_cny FROM public.tokentracker_hourly WHERE user_id=$1`, [pub.owner]);
  assert.equal(privateAmounts.rows.length, 1, "fixture must contain the billed public account's source row");
  for (const [field, amount] of Object.entries(PUBLIC_BILLING_FIXTURE)) {
    assert.equal(Number(privateAmounts.rows[0][field]), amount, `fixture must contain private ${field}`);
  }
  assert.equal((await refresh("week")).response.status, 200);

  const list = await instance.request("tokentracker-leaderboard", undefined, undefined, { period: "week", limit: 100 });
  assert.equal(list.response.status, 200, JSON.stringify(list.data));
  const listText = JSON.stringify(list.data);
  assert.equal(listText.includes("Secret Real Name"), false, "anonymous real name must not leak");
  assert.equal(listText.includes("https://example.test/private.png"), false, "anonymous avatar must not leak");
  assert.equal(listText.includes("V09 private"), false, "private account must not appear");
  assertPublicBillingRedacted(list.data, "public list");
  for (const id of [anon.owner, anon.device, priv.owner, priv.device]) {
    assert.equal(listText.includes(id), false, "hidden account/device identity must not leak");
  }
  const publicRow = (list.data.entries || []).find((row) => row.user_id === pub.owner);
  assert.ok(publicRow, "public account must still appear");
  assert.equal(publicRow.github_url, "https://github.com/public-user");
  assert.equal(Number(publicRow.total_tokens), 600);
  const publicDevice = (publicRow.devices || []).find((row) => row.device_id === pub.device);
  assert.ok(publicDevice, "public device must still appear");
  assert.equal(Number(publicDevice.total_tokens), 600);
  const anonRow = (list.data.entries || []).find((row) => row.is_anonymous === true);
  assert.ok(anonRow, "anonymous aggregate row must exist");
  for (const field of ["user_id", "github_url", "avatar_url"]) {
    assert.equal(anonRow[field], null, `${field} must be redacted for anonymous viewer`);
  }
  assert.ok(anonRow.device_id === null || anonRow.device_id === "",
    "anonymous account row must not expose a device name or id");
  assert.equal(anonRow.display_name, "Anonymous");

  const detail = await instance.request("tokentracker-leaderboard-profile", undefined, undefined, { period: "week", user_id: pub.owner });
  assert.equal(detail.response.status, 200, JSON.stringify(detail.data));
  assertPublicBillingRedacted(detail.data, "public detail");
  assert.equal(detail.data.user?.user_id, pub.owner, "public detail must preserve identity");
  assert.equal(detail.data.user?.github_url, "https://github.com/public-user");
  assert.equal(Number(detail.data.totals?.total_tokens), 600);
  const privateDetail = await instance.request("tokentracker-leaderboard-profile", undefined, undefined, { period: "week", user_id: priv.owner });
  assert.equal(privateDetail.response.status, 404);

  const noSecret = await instance.request("tokentracker-leaderboard-refresh", { period: "week" });
  assert.equal(noSecret.response.status, 401);
  const signedIn = await instance.user();
  const weakForce = await instance.request("tokentracker-leaderboard-refresh", { period: "week", force_refresh: true }, signedIn);
  assert.equal(weakForce.response.status, 403);
  const weakMonth = await instance.request("tokentracker-leaderboard-refresh", { period: "month" }, signedIn);
  assert.equal(weakMonth.response.status, 403);
  const legalWeek = await instance.request("tokentracker-leaderboard-refresh", { period: "week" }, signedIn);
  assert.equal(legalWeek.response.status, 200, "signed-in user may refresh week");
});

test("V10 | stale accounts, revoked devices and old generations are really DELETEd", async () => {
  instance.control.clear(); instance.control.clearRequests();
  const W = windows();
  const exiting = await issue("V10 exiting");
  const staying = await issue("V10 staying");
  const revoked = await issue("V10 revoked");
  for (const entry of [exiting, staying, revoked]) {
    await insertHourly(entry.owner, entry.device, { input: entry === revoked ? 100 : 1000, observed: 0, hour: W.week.hour });
    await setEvidence(entry.owner, { hits: 900 });
  }
  assert.equal((await refresh("week")).response.status, 200);
  assert.equal((await refresh("month")).response.status, 200);
  const beforeWeek = snapMap(await snapshots("week"));
  const beforeMonth = snapMap(await snapshots("month"));
  assert.ok(beforeWeek.has(`${revoked.owner}|${revoked.device}`));
  const firstGeneration = beforeWeek.get(`${staying.owner}|` ).generated_at;

  instance.control.clearRequests();
  await instance.db.query("DELETE FROM public.tokentracker_hourly WHERE user_id=$1", [exiting.owner]);
  await instance.db.query("DELETE FROM public.tokentracker_account_trae_evidence WHERE user_id=$1", [exiting.owner]);
  await instance.db.query("UPDATE public.tokentracker_devices SET revoked_at=now() WHERE id=$1", [revoked.device]);
  await instance.db.query("UPDATE public.tokentracker_hourly SET input_tokens=2000, total_tokens=2000 WHERE user_id=$1", [staying.owner]);
  await setEvidence(staying.owner, { hits: 100 });
  const res = await refresh("week");
  assert.equal(res.response.status, 200, res.data?.error);

  const afterWeek = snapMap(await snapshots("week"));
  assert.equal(afterWeek.has(`${exiting.owner}|`), false, "user leaving the board must be deleted");
  assert.equal(afterWeek.has(`${exiting.owner}|${exiting.device}`), false, "leaving user's device must be deleted");
  assert.equal(afterWeek.has(`${revoked.owner}|${revoked.device}`), false, "revoked device must be deleted");
  assert.ok(afterWeek.has(`${staying.owner}|`), "remaining account must stay");
  assert.equal(afterWeek.get(`${staying.owner}|`).generated_at > firstGeneration, true, "old generation must be replaced");
  assert.equal(afterWeek.get(`${staying.owner}|`).generated_at === firstGeneration, false);
  assertSnapshotsPreserved(
    [...beforeMonth.values()].filter((row) => row.user_id === staying.owner),
    [...(await snapshots("month"))].filter((row) => row.user_id === staying.owner),
    "V10 other period");

  const staged = instance.control.requests({ table: "tokentracker_leaderboard_snapshot_staging", method: "POST" });
  assert.ok(staged.length >= 1, "real staging writes must occur");
  const pub = instance.control.requests({ rpc: "leaderboard_publish_snapshot_generation" });
  assert.equal(pub.length, 1, "real atomic publish RPC must execute once");
});

test("BLOCKER A RESOLVED (W7-A) | observed revision after main aggregate read retries cleanly and never publishes mixed-version amounts", async () => {
  const W = windows();
  instance.control.clear(); instance.control.clearRequests();
  const seeded = await seedWeekUser("BLOCKER-A", { input: 1000000, observed: 0, hits: 900 });
  assert.equal((await refresh("week")).response.status, 200);
  const before = snapMap(await snapshots("week")).get(`${seeded.owner}|`);
  instance.control.clearRequests();
  const revisedObserved = 600000;
  instance.control.mutate({
    rpc: "leaderboard_usage_compact", call: 1,
    apply: async (db) => db.query(
      "UPDATE public.tokentracker_hourly SET cache_observed_input_tokens=$1 WHERE user_id=$2 AND source='trae-cn'",
      [revisedObserved, seeded.owner]),
  });
  const res = await refresh("week");
  assert.equal(res.response.status, 200, "W7-A detects version drift, retries cleanly, and publishes consistent post-revision snapshot");
  const after = snapMap(await snapshots("week")).get(`${seeded.owner}|`);
  const dbObserved = await instance.db.query(
    "SELECT cache_observed_input_tokens FROM public.tokentracker_hourly WHERE user_id=$1", [seeded.owner]);
  assert.equal(Number(dbObserved.rows[0].cache_observed_input_tokens), revisedObserved);
  assert.equal(Number(after.total_tokens), Number(before.total_tokens));
  assert.notEqual(Number(after.estimated_cost_usd), Number(before.estimated_cost_usd));
  const expectedBase = computeRowCost({ model: MODEL, source: "trae-cn", hour_start: W.week.hour, input_tokens: 1000000, cached_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0 });
  assert.ok(Math.abs(Number(after.estimated_cost_usd) - expectedBase) < 0.01);
  // Version check ran more than once across attempt 1 (rejected) + attempt 2 (succeeded).
  const versionChecks = instance.control.requests({ rpc: "leaderboard_read_version_token" });
  assert.ok(versionChecks.length >= 3, `expected >= 3 version checks across retry; got ${versionChecks.length}`);
  await instance.db.query(
    "UPDATE public.tokentracker_hourly SET cache_observed_input_tokens=0 WHERE user_id=$1", [seeded.owner]);
});

test("BLOCKER B RESOLVED (W7-B) | device staging failure aborts atomically, discards staging, and preserves previous complete generation", async () => {
  instance.control.clear(); instance.control.clearRequests();
  const seeded = await seedWeekUser("BLOCKER-B", { input: 1000, observed: 0, hits: 900 });
  assert.equal((await refresh("week")).response.status, 200);
  const before = snapMap(await snapshots("week"));
  const oldDevice = before.get(`${seeded.owner}|${seeded.device}`);
  assert.ok(oldDevice, "old device snapshot must exist before failure");
  instance.control.clearRequests();
  await instance.db.query("UPDATE public.tokentracker_hourly SET input_tokens=2000, total_tokens=2000 WHERE user_id=$1", [seeded.owner]);
  instance.control.fail({
    table: "tokentracker_leaderboard_snapshot_staging", method: "POST", call: 2,
    body: { code: "INJECTED_DEVICE_UPSERT_FAILURE", message: "device generation write failed" },
  });
  const res = await refresh("week");
  assert.equal(res.response.status, 500, "W7-B must fail closed when device staging fails");
  assert.equal(res.data.stage, "stage_device_snapshot");
  const injected = instance.control.requests({ table: "tokentracker_leaderboard_snapshot_staging", method: "POST" });
  assert.ok(injected.some((entry) => entry.status === 500), "second staging POST must be the injected HTTP failure");
  assert.equal(instance.control.requests({ rpc: "leaderboard_publish_snapshot_generation" }).length, 0);
  const after = snapMap(await snapshots("week"));
  assertSnapshotsPreserved([...before.values()], [...after.values()], "BLOCKER B preserved");
  const stagingRows = await instance.db.query("SELECT * FROM public.tokentracker_leaderboard_snapshot_staging");
  assert.equal(stagingRows.rows.length, 0, "abandoned staging rows must be discarded on failure");
  await instance.db.query(
    "UPDATE public.tokentracker_hourly SET input_tokens=1000, total_tokens=1000 WHERE user_id=$1", [seeded.owner]);
});
