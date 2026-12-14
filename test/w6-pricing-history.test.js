// W6-B/C/D/W6-R: real SQL + real refresh handler E2E tests for historical
// pricing component integration, missing-raw completeness, boundaries,
// device-less accounts, and revision/invalidation/deletion/rebuild.
const test = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { fixture } = require("./helpers/self-host-fixture.cjs");
const { computeRowCost, foldTraeRowCost, __setTraeFoldStateForTest } = require("../src/lib/local-api");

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

function utcDayOffset(days) {
  const d = new Date();
  d.setUTCHours(0, 0, 0, 0);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

async function setPublicAndEvidence(owner, hits = 900) {
  await instance.db.query(
    `INSERT INTO public.tokentracker_user_settings (user_id,leaderboard_public) VALUES ($1,true)
     ON CONFLICT (user_id) DO UPDATE SET leaderboard_public=true`,
    [owner],
  );
  await instance.db.query(
    `INSERT INTO public.tokentracker_account_trae_evidence (user_id,edition,model,hits,volume)
     VALUES ($1,'trae-cn','deepseek-v4.1-flash',$2,1000)
     ON CONFLICT (user_id,edition,model) DO UPDATE SET hits=EXCLUDED.hits, volume=EXCLUDED.volume`,
    [owner, hits],
  );
  __setTraeFoldStateForTest({
    byModel: { "deepseek-v4.1-flash": { hits, volume: 1000 } },
    recognizedRate: hits / 1000,
    edition: "trae-cn",
  });
}

function refFoldedCost(rows) {
  return rows.reduce((acc, row) => acc + foldTraeRowCost(row, computeRowCost(row)), 0);
}

async function refreshTotal() {
  return instance.request(
    "tokentracker-leaderboard-refresh",
    { period: "total", force_refresh: true },
    instance.env.INSFORGE_SERVICE_ROLE_KEY,
  );
}

async function snapshotRows(owner) {
  return (await instance.db.query(
    `SELECT user_id,device_id,total_tokens,estimated_cost_usd,rank,generated_at::text AS generated_at
     FROM public.tokentracker_leaderboard_snapshots
     WHERE period='total' AND user_id=$1
     ORDER BY device_id`,
    [owner],
  )).rows;
}

async function cleanW6R() {
  await instance.db.exec(`
    DELETE FROM public.tokentracker_leaderboard_snapshots;
    DELETE FROM public.tokentracker_leaderboard_pricing_daily_v1;
    DELETE FROM public.tokentracker_leaderboard_pricing_meta_v1;
    DELETE FROM public.tokentracker_leaderboard_rollup_daily_v2;
    DELETE FROM public.tokentracker_leaderboard_rollup_total_v2;
    DELETE FROM public.tokentracker_leaderboard_rollup_meta_v2;
    DELETE FROM public.tokentracker_hourly;
    DELETE FROM public.tokentracker_account_trae_evidence;
  `);
}

test("W6-R-01: refresh wires historical pricing components (TRAE + same-device reported/unreported) and fails closed on gaps", async () => {
  await cleanW6R();
  const owner = await instance.user();
  const device = await issue(owner, "w6r-refresh");
  await setPublicAndEvidence(owner, 900);

  const dHist1 = utcDayOffset(-3);
  const dHist2 = utcDayOffset(-2);
  const dTail = utcDayOffset(0);

  // Closed day 1: 50% threshold split across two hours on deepseek-v4.1-flash
  await insert(owner, device, { day: dHist1, hour: "02:00", input: 1000000, observed: 1000000 });
  await insert(owner, device, { day: dHist1, hour: "03:00", input: 1000000, observed: 0 });
  // Closed day 2: Math.min clamp + same-device mixed reported ($1.25) & unreported ($3.00) grok-4
  await insert(owner, device, { day: dHist2, hour: "02:00", input: 1000000, cacheWrite: 1000000, observed: 0 });
  await insert(owner, device, { day: dHist2, hour: "10:00", source: "grok", model: "grok-4", input: 1000000, reported: 1.25 });
  await insert(owner, device, { day: dHist2, hour: "11:00", source: "grok", model: "grok-4", input: 1000000, reported: 0 });
  // Live tail (today): additional trae-cn usage
  await insert(owner, device, { day: dTail, hour: "02:00", input: 1000000, observed: 400000 });

  await instance.db.query(`INSERT INTO public.tokentracker_leaderboard_rollup_meta_v2
    (id,through,repair_from,rebuilt_at) VALUES (1,$1::timestamptz,$2::date,now())
    ON CONFLICT (id) DO UPDATE SET through=EXCLUDED.through, repair_from=EXCLUDED.repair_from`,
  [`${dTail}T00:00:00Z`, dHist1]);
  await instance.db.query("SELECT public.leaderboard_rollup_daily_replace_v2($1::timestamptz,$2::timestamptz)",
    [`${dHist1}T00:00:00Z`, `${dTail}T00:00:00Z`]);

  instance.control.clearRequests();
  const res = await refreshTotal();
  assert.equal(res.response.status, 200, JSON.stringify(res.data));

  const rpcs = instance.control.requests().filter((e) => e.rpc).map((e) => e.rpc);
  assert.ok(rpcs.includes("leaderboard_pricing_daily_advance_v1"), `expected advance RPC, got ${rpcs.join(",")}`);
  assert.ok(rpcs.includes("leaderboard_trae_pricing_components"));
  assert.ok(rpcs.includes("leaderboard_reported_cost_components"));

  // Historical days must now be persisted in tokentracker_leaderboard_pricing_daily_v1.
  const metaRows = (await instance.db.query(
    "SELECT day::text AS day, coverage_status FROM public.tokentracker_leaderboard_pricing_meta_v1 WHERE day >= $1 AND day < $2 ORDER BY day",
    [dHist1, dTail],
  )).rows;
  assert.equal(metaRows.length, 3, JSON.stringify(metaRows));
  assert.deepEqual(metaRows.map((r) => r.coverage_status), ["complete", "complete", "canonical_empty"]);

  const expectedCost = refFoldedCost([
    { source: "trae-cn", model: "deepseek-v4.1-flash", hour_start: `${dHist1}T02:00:00Z`, input_tokens: 1000000, cached_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, cache_observed_input_tokens: 1000000 },
    { source: "trae-cn", model: "deepseek-v4.1-flash", hour_start: `${dHist1}T03:00:00Z`, input_tokens: 1000000, cached_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, cache_observed_input_tokens: 0 },
    { source: "trae-cn", model: "deepseek-v4.1-flash", hour_start: `${dHist2}T02:00:00Z`, input_tokens: 1000000, cached_input_tokens: 0, cache_creation_input_tokens: 1000000, output_tokens: 0, reasoning_output_tokens: 0, cache_observed_input_tokens: 0 },
    { source: "trae-cn", model: "deepseek-v4.1-flash", hour_start: `${dTail}T02:00:00Z`, input_tokens: 1000000, cached_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, cache_observed_input_tokens: 400000 },
  ]) + 1.25 + computeRowCost({ source: "grok", model: "grok-4", hour_start: `${dHist2}T11:00:00Z`, input_tokens: 1000000, cached_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, total_cost_usd: 0 });

  const snaps = await snapshotRows(owner);
  const acct = snaps.find((r) => r.device_id === "");
  const devSnap = snaps.find((r) => r.device_id === device);
  assert.ok(acct && devSnap, JSON.stringify(snaps));
  assert.equal(Number(acct.total_tokens), 7000000);
  assert.ok(Math.abs(Number(acct.estimated_cost_usd) - expectedCost) < 0.01,
    `account snapshot ${acct.estimated_cost_usd} != ${expectedCost}`);
  // Same-device grok reported + unreported must also match account cost!
  assert.ok(Math.abs(Number(devSnap.estimated_cost_usd) - Number(acct.estimated_cost_usd)) < 0.01,
    `device snapshot ${devSnap.estimated_cost_usd} != account ${acct.estimated_cost_usd}`);

  const profile = await instance.request("tokentracker-leaderboard-profile", undefined, undefined, { period: "total", user_id: owner });
  assert.equal(profile.response.status, 200, JSON.stringify(profile.data));
  assert.ok(Math.abs(Number(profile.data.totals.estimated_cost_usd) - expectedCost) < 0.01);

  // If a historical day is incomplete, refresh MUST fail closed and preserve old snapshots.
  const beforeSnaps = await snapshotRows(owner);
  await instance.db.query(
    "UPDATE public.tokentracker_leaderboard_pricing_meta_v1 SET coverage_status='incomplete' WHERE day=$1",
    [dHist1],
  );
  instance.control.clearRequests();
  const blocked = await refreshTotal();
  assert.equal(blocked.response.status, 500);
  assert.match(JSON.stringify(blocked.data), /coverage gap/);
  assert.equal(instance.control.requests({ table: "tokentracker_leaderboard_snapshots", method: "POST" }).length, 0);
  assert.equal(instance.control.requests({ table: "tokentracker_leaderboard_snapshots", method: "DELETE" }).length, 0);
  assert.deepEqual(await snapshotRows(owner), beforeSnaps);
});

test("W6-R-02: partial or total raw hourly loss marks day incomplete (never complete/canonical_empty) and blocks publish", async () => {
  await cleanW6R();
  const owner = await instance.user();
  const d1 = await issue(owner, "loss-1");
  const d2 = await issue(owner, "loss-2");
  await setPublicAndEvidence(owner, 900);

  const day = utcDayOffset(-4);
  const today = utcDayOffset(0);
  await insert(owner, d1, { day, hour: "04:00", input: 1000000, observed: 0 });
  await insert(owner, d2, { day, hour: "04:00", input: 1000000, observed: 0 });
  await instance.db.query(`INSERT INTO public.tokentracker_leaderboard_rollup_meta_v2
    (id,through,repair_from,rebuilt_at) VALUES (1,$1::timestamptz,$2::date,now())
    ON CONFLICT (id) DO UPDATE SET through=EXCLUDED.through, repair_from=EXCLUDED.repair_from`,
  [`${today}T00:00:00Z`, day]);
  await instance.db.query("SELECT public.leaderboard_rollup_daily_replace_v2($1::timestamptz,$2::timestamptz)",
    [`${day}T00:00:00Z`, `${today}T00:00:00Z`]);

  // Baseline valid snapshot before raw data loss.
  assert.equal((await refreshTotal()).response.status, 200);
  const before = await snapshotRows(owner);

  // Partial raw loss: delete one device's hourly row while rollup_daily_v2 retains 2,000,000 tokens.
  await instance.db.query("DELETE FROM public.tokentracker_hourly WHERE user_id=$1 AND device_id=$2", [owner, d2]);
  const resPartial = (await instance.db.query(
    "SELECT public.leaderboard_pricing_daily_rebuild_v1($1::date,$2::date) AS r",
    [day, utcDayOffset(-3)],
  )).rows[0].r;
  assert.equal(resPartial.incomplete_days, 1);

  const metaPartial = (await instance.db.query(
    "SELECT coverage_status FROM public.tokentracker_leaderboard_pricing_meta_v1 WHERE day=$1",
    [day],
  )).rows[0];
  assert.equal(metaPartial.coverage_status, "incomplete");
  const dailyPartial = (await instance.db.query(
    "SELECT coverage_status FROM public.tokentracker_leaderboard_pricing_daily_v1 WHERE day=$1 AND user_id=$2",
    [day, owner],
  )).rows[0];
  assert.equal(dailyPartial.coverage_status, "incomplete");

  // Refresh must reject the incomplete day and preserve old snapshots.
  const blocked = await refreshTotal();
  assert.equal(blocked.response.status, 500);
  assert.match(JSON.stringify(blocked.data), /coverage gap/);
  assert.deepEqual(await snapshotRows(owner), before);

  // Total raw loss on that day must NOT be marked canonical_empty while rollup_daily_v2 has rows.
  await instance.db.query("DELETE FROM public.tokentracker_hourly WHERE user_id=$1 AND device_id=$2", [owner, d1]);
  await rebuild(day, utcDayOffset(-3));
  const metaEmpty = (await instance.db.query(
    "SELECT coverage_status, row_count FROM public.tokentracker_leaderboard_pricing_meta_v1 WHERE day=$1",
    [day],
  )).rows[0];
  assert.equal(metaEmpty.coverage_status, "incomplete");
  assert.equal(metaEmpty.row_count, 0);

  // Committed cold archive on a day with remaining hot rows must ALSO mark incomplete (not complete).
  await instance.db.exec(`
    CREATE TABLE IF NOT EXISTS public.tokentracker_usage_archive_generations(
      id uuid PRIMARY KEY, user_id uuid, device_id uuid, day date, status text);
    CREATE TABLE IF NOT EXISTS public.tokentracker_usage_archive_manifest(
      user_id uuid, device_id uuid, day date, generation_id uuid, PRIMARY KEY (user_id, device_id, day));
  `);
  const archivedDay = utcDayOffset(-2);
  await insert(owner, d1, { day: archivedDay, hour: "04:00", input: 500000, observed: 0 });
  const genId = randomUUID();
  await instance.db.query(
    "INSERT INTO public.tokentracker_usage_archive_generations(id,user_id,device_id,day,status) VALUES ($1,$2,$3,$4,'committed')",
    [genId, owner, d2, archivedDay],
  );
  await instance.db.query(
    "INSERT INTO public.tokentracker_usage_archive_manifest(user_id,device_id,day,generation_id) VALUES ($1,$2,$3,$4)",
    [owner, d2, archivedDay, genId],
  );
  await rebuild(archivedDay, utcDayOffset(-1));
  const metaArchive = (await instance.db.query(
    "SELECT coverage_status FROM public.tokentracker_leaderboard_pricing_meta_v1 WHERE day=$1",
    [archivedDay],
  )).rows[0];
  assert.equal(metaArchive.coverage_status, "incomplete");
  await instance.db.exec(`
    DROP TABLE IF EXISTS public.tokentracker_usage_archive_manifest;
    DROP TABLE IF EXISTS public.tokentracker_usage_archive_generations;
  `);
});

test("W6-R-03: combined boundaries handle p_from > through, non-midnight bounds, and null meta", async () => {
  await cleanW6R();
  const owner = await instance.user();
  const device = await issue(owner, "boundary-dev");
  await insert(owner, device, { day: "2026-06-01", hour: "06:00", input: 1000, observed: 0 });
  await insert(owner, device, { day: "2026-06-01", hour: "14:00", input: 2000, observed: 0 });
  await insert(owner, device, { day: "2026-06-02", hour: "12:00", input: 4000, observed: 0 });
  await insert(owner, device, { day: "2026-06-04", hour: "06:00", input: 8000, observed: 0 });
  await insert(owner, device, { day: "2026-06-04", hour: "18:00", input: 16000, observed: 0 });

  // 1) Null rollup meta falls back cleanly to live canonical [p_from, p_to).
  await instance.db.query("DELETE FROM public.tokentracker_leaderboard_rollup_meta_v2");
  const uninit = (await instance.db.query(
    "SELECT public.leaderboard_pricing_components_combined_v1('2026-06-02T00:00:00Z','2026-06-03T00:00:00Z',$1,$2) AS j",
    [owner, "ffffffff-ffff-4fff-8fff-ffffffffffff"],
  )).rows[0].j || [];
  assert.equal(sum(uninit, "total_tokens"), 4000);

  // 2) through = 2026-06-04T00:00:00Z.
  await instance.db.query(`INSERT INTO public.tokentracker_leaderboard_rollup_meta_v2
    (id,through,repair_from,rebuilt_at) VALUES (1,'2026-06-04T00:00:00Z','2026-06-01',now())
    ON CONFLICT (id) DO UPDATE SET through=EXCLUDED.through`);
  await rebuild("2026-06-01", "2026-06-04");

  // p_from > through (2026-06-04T12:00:00Z .. 2026-06-05T00:00:00Z) must NOT leak <= through rows!
  const afterThrough = (await instance.db.query(
    "SELECT public.leaderboard_pricing_components_combined_v1('2026-06-04T12:00:00Z','2026-06-05T00:00:00Z',$1,$2) AS j",
    [owner, "ffffffff-ffff-4fff-8fff-ffffffffffff"],
  )).rows[0].j || [];
  assert.equal(sum(afterThrough, "total_tokens"), 16000, "p_from > through must exclude earlier hours");

  // Non-midnight p_from and p_to spanning through: [06-01T12Z, 06-04T12Z) -> 2000 + 4000 + 8000 = 14000.
  const partialWindow = (await instance.db.query(
    "SELECT public.leaderboard_pricing_components_combined_v1('2026-06-01T12:00:00Z','2026-06-04T12:00:00Z',$1,$2) AS j",
    [owner, "ffffffff-ffff-4fff-8fff-ffffffffffff"],
  )).rows[0].j || [];
  assert.equal(sum(partialWindow, "total_tokens"), 14000);
});

test("W6-R-04: device-less account history (revoked cursor/agent2api) rebuilds and refreshes without error", async () => {
  await cleanW6R();
  const owner = await instance.user();
  const revokedDev = await issue(owner, "revoked-account-only");
  await setPublicAndEvidence(owner, 900);

  const dHist = utcDayOffset(-2);
  const dTail = utcDayOffset(0);
  await insert(owner, revokedDev, { day: dHist, hour: "05:00", source: "cursor", model: "composer-2", input: 1000000, observed: 0 });
  await insert(owner, revokedDev, { day: dTail, hour: "05:00", source: "agent2api", model: "gpt-6", input: 2000000, observed: 0 });
  await instance.db.query("UPDATE public.tokentracker_devices SET revoked_at=now() WHERE id=$1", [revokedDev]);

  await instance.db.query(`INSERT INTO public.tokentracker_leaderboard_rollup_meta_v2
    (id,through,repair_from,rebuilt_at) VALUES (1,$1::timestamptz,$2::date,now())
    ON CONFLICT (id) DO UPDATE SET through=EXCLUDED.through, repair_from=EXCLUDED.repair_from`,
  [`${dTail}T00:00:00Z`, dHist]);
  await instance.db.query("SELECT public.leaderboard_rollup_daily_replace_v2($1::timestamptz,$2::timestamptz)",
    [`${dHist}T00:00:00Z`, `${dTail}T00:00:00Z`]);

  const res = await refreshTotal();
  assert.equal(res.response.status, 200, JSON.stringify(res.data));

  const stored = (await instance.db.query(
    "SELECT device_id, source, total_tokens FROM public.tokentracker_leaderboard_pricing_daily_v1 WHERE user_id=$1 AND day=$2",
    [owner, dHist],
  )).rows;
  assert.equal(stored.length, 1);
  assert.equal(stored[0].device_id, null);
  assert.equal(Number(stored[0].total_tokens), 1000000);

  const expected = computeRowCost({ source: "cursor", model: "composer-2", hour_start: `${dHist}T05:00:00Z`, input_tokens: 1000000, cached_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0 })
    + computeRowCost({ source: "agent2api", model: "gpt-6", hour_start: `${dTail}T05:00:00Z`, input_tokens: 2000000, cached_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0 });
  const snaps = await snapshotRows(owner);
  const acct = snaps.find((r) => r.device_id === "");
  const devs = snaps.filter((r) => r.device_id !== "");
  assert.ok(acct, JSON.stringify(snaps));
  assert.equal(devs.length, 0, "revoked devices must not emit device snapshot rows");
  assert.equal(Number(acct.total_tokens), 3000000);
  assert.ok(Math.abs(Number(acct.estimated_cost_usd) - expected) < 0.01,
    `device-less account cost ${acct.estimated_cost_usd} != ${expected}`);
});

test("W6-R-05: revision, invalidation, deletion and rebuild propagate automatically through refresh", async () => {
  await cleanW6R();
  const owner = await instance.user();
  const device = await issue(owner, "revise-flow");
  await setPublicAndEvidence(owner, 900);

  const dHist = utcDayOffset(-2);
  const dTail = utcDayOffset(0);
  await insert(owner, device, { day: dHist, hour: "02:00", input: 1000000, observed: 0 });
  await instance.db.query(`INSERT INTO public.tokentracker_leaderboard_rollup_meta_v2
    (id,through,repair_from,rebuilt_at) VALUES (1,$1::timestamptz,$2::date,now())
    ON CONFLICT (id) DO UPDATE SET through=EXCLUDED.through, repair_from=EXCLUDED.repair_from`,
  [`${dTail}T00:00:00Z`, dHist]);
  await instance.db.query("SELECT public.leaderboard_rollup_daily_replace_v2($1::timestamptz,$2::timestamptz)",
    [`${dHist}T00:00:00Z`, `${dTail}T00:00:00Z`]);

  assert.equal((await refreshTotal()).response.status, 200);
  const initialCost = Number((await snapshotRows(owner)).find((r) => r.device_id === "").estimated_cost_usd);

  // 1) Revision of cache_observed_input_tokens must trigger 'stale' invalidation.
  await instance.db.query(
    "UPDATE public.tokentracker_hourly SET cache_observed_input_tokens=1000000 WHERE user_id=$1 AND device_id=$2",
    [owner, device],
  );
  const metaStale = (await instance.db.query(
    "SELECT coverage_status FROM public.tokentracker_leaderboard_pricing_meta_v1 WHERE day=$1",
    [dHist],
  )).rows[0];
  assert.equal(metaStale.coverage_status, "stale");
  await assert.rejects(
    instance.db.query("SELECT public.leaderboard_pricing_components_combined_v1($1,$2,$3,$4)",
      [`${dHist}T00:00:00Z`, `${dTail}T00:00:00Z`, owner, "ffffffff-ffff-4fff-8fff-ffffffffffff"]),
    /coverage gap/,
  );

  // Refresh heals the stale day and updates estimated_cost_usd upward (measured -> no fold discount).
  assert.equal((await refreshTotal()).response.status, 200);
  const revisedCost = Number((await snapshotRows(owner)).find((r) => r.device_id === "").estimated_cost_usd);
  assert.ok(revisedCost > initialCost, `measured revision ${revisedCost} must exceed folded ${initialCost}`);

  // 2) Explicit invalidation marks stale; refresh heals.
  await instance.db.query("SELECT public.leaderboard_pricing_daily_invalidate_v1($1::date,$2::date)", [dHist, utcDayOffset(-1)]);
  assert.equal((await instance.db.query(
    "SELECT coverage_status FROM public.tokentracker_leaderboard_pricing_meta_v1 WHERE day=$1", [dHist],
  )).rows[0].coverage_status, "stale");
  assert.equal((await refreshTotal()).response.status, 200);

  // 3) Deletion + rollup sync marks canonical_empty and removes user from snapshot.
  await instance.db.query("DELETE FROM public.tokentracker_hourly WHERE user_id=$1", [owner]);
  await instance.db.query("SELECT public.leaderboard_rollup_daily_replace_v2($1::timestamptz,$2::timestamptz)",
    [`${dHist}T00:00:00Z`, `${dTail}T00:00:00Z`]);
  assert.equal((await refreshTotal()).response.status, 200);
  assert.equal((await snapshotRows(owner)).length, 0);
  const metaAfterDelete = (await instance.db.query(
    "SELECT coverage_status, row_count FROM public.tokentracker_leaderboard_pricing_meta_v1 WHERE day=$1",
    [dHist],
  )).rows[0];
  assert.equal(metaAfterDelete.coverage_status, "canonical_empty");
  assert.equal(metaAfterDelete.row_count, 0);
});
