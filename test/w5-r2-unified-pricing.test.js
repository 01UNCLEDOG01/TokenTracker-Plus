// TT-LB-02 W5-R2: unified account pricing acceptance.
// R2-A starts with real counterexamples against the unmodified handlers.
const test = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { fixture } = require("./helpers/self-host-fixture.cjs");
const { computeRowCost, foldTraeRowCost, __setTraeFoldStateForTest } = require("../src/lib/local-api");

const MODEL = "deepseek-v4.1-flash";
let instance;

test.beforeEach(async () => {
  instance = await fixture();
});
test.afterEach(async () => { await instance?.close(); instance = null; });

function windowDates() {
  const from = new Date();
  from.setUTCDate(1);
  const to = new Date();
  return { from: from.toISOString().slice(0, 10), to: to.toISOString().slice(0, 10) };
}

async function seed() {
  const owner = await instance.user();
  const device = (await instance.request("tokentracker-device-token-issue", {
    device_name: "R2 account", platform: "test", machine_id: randomUUID(),
  }, owner)).data.device_id;
  await instance.db.query(`INSERT INTO public.tokentracker_account_trae_evidence
    (user_id,edition,model,hits,volume) VALUES ($1,'trae-cn',$2,900,1000)
    ON CONFLICT (user_id,edition,model) DO UPDATE SET hits=EXCLUDED.hits, volume=EXCLUDED.volume`, [owner, MODEL]);
  __setTraeFoldStateForTest({ byModel: { [MODEL]: { hits: 900, volume: 1000 } }, recognizedRate: 0.9, edition: "trae-cn" });
  return { owner, device, dates: windowDates() };
}

async function insertHourly(owner, device, hour, { input = 1000, cacheWrite = 0, observed = 0 }) {
  await instance.db.query(`INSERT INTO public.tokentracker_hourly
    (user_id,device_id,hour_start,source,model,input_tokens,cached_input_tokens,
     cache_creation_input_tokens,output_tokens,reasoning_output_tokens,total_tokens,
     billable_total_tokens,conversations,total_cost_usd,cache_observed_input_tokens,credits,cost_cny)
    VALUES ($1,$2,$3,'trae-cn',$4,$5,0,$6,0,0,$7,$7,1,0,$8,0,0)`,
  [owner, device, hour, MODEL, input, cacheWrite, input + cacheWrite, observed]);
}

function reference(rows) {
  return rows.reduce((sum, row) => sum + foldTraeRowCost(row, computeRowCost(row)), 0);
}

function pricedRow(day, hour, { input = 1000, cacheWrite = 0, observed = 0 }) {
  return pricedRowAt(`${day}T${hour}:00Z`, { input, cacheWrite, observed });
}

function pricedRowAt(hourStart, { input = 1000, cacheWrite = 0, observed = 0 } = {}) {
  return {
    model: MODEL, source: "trae-cn", hour_start: hourStart,
    input_tokens: input, cached_input_tokens: 0, cache_creation_input_tokens: cacheWrite,
    output_tokens: 0, reasoning_output_tokens: 0, cache_observed_input_tokens: observed,
  };
}

test("R2-A 50% threshold counterexample: account summary must use per-row fold", async () => {
  const { owner, device, dates } = await seed();
  await insertHourly(owner, device, `${dates.from}T02:00:00Z`, { input: 1000, observed: 1000 });
  await insertHourly(owner, device, `${dates.from}T03:00:00Z`, { input: 1000, observed: 0 });
  const expected = reference([
    pricedRow(dates.from, "02", { input: 1000, observed: 1000 }),
    pricedRow(dates.from, "03", { input: 1000, observed: 0 }),
  ]);
  const res = await instance.request("tokentracker-account-summary", undefined, owner, dates);
  assert.equal(res.response.status, 200, JSON.stringify(res.data));
  assert.ok(Math.abs(Number(res.data.totals.total_cost_usd) - expected) < 1e-6,
    `dim-level fold ${res.data.totals.total_cost_usd} != per-row reference ${expected}`);
});

function amountFrom(slug, data) {
  switch (slug) {
    case "tokentracker-account-summary": return Number(data.totals.total_cost_usd);
    case "tokentracker-account-model-breakdown":
      return data.sources.reduce((sum, s) => sum + Number(s.totals.total_cost_usd), 0);
    case "tokentracker-account-daily":
    case "tokentracker-account-monthly":
      return data.data.reduce((sum, row) => sum + Number(row.total_cost_usd), 0);
    case "tokentracker-account-heatmap":
      return data.weeks.flat().reduce((sum, cell) => sum + Number(cell.total_cost_usd || 0), 0);
    default: return NaN;
  }
}

test("T01/T02/T03: all account entrypoints agree with the per-row reference", async () => {
  const { owner, device, dates } = await seed();
  await insertHourly(owner, device, `${dates.from}T02:00:00Z`, { input: 1000, observed: 1000 });
  await insertHourly(owner, device, `${dates.from}T03:00:00Z`, { input: 1000, observed: 0 });
  const expected = reference([
    pricedRow(dates.from, "02", { input: 1000, observed: 1000 }),
    pricedRow(dates.from, "03", { input: 1000, observed: 0 }),
  ]);
  for (const slug of [
    "tokentracker-account-summary",
    "tokentracker-account-model-breakdown",
    "tokentracker-account-daily",
    "tokentracker-account-monthly",
    "tokentracker-account-heatmap",
  ]) {
    const res = await instance.request(slug, undefined, owner, dates);
    assert.equal(res.response.status, 200, `${slug}: ${JSON.stringify(res.data)}`);
    assert.ok(Math.abs(amountFrom(slug, res.data) - expected) < 1e-6,
      `${slug}: ${amountFrom(slug, res.data)} != ${expected}`);
  }
  await instance.db.query(
    `INSERT INTO public.tokentracker_user_settings (user_id,leaderboard_public) VALUES ($1,true)
     ON CONFLICT (user_id) DO UPDATE SET leaderboard_public=true`, [owner]);
  const profile = await instance.request("tokentracker-leaderboard-profile", undefined, undefined,
    { period: "month", user_id: owner });
  assert.equal(profile.response.status, 200, JSON.stringify(profile.data));
  assert.ok(Math.abs(Number(profile.data.totals.estimated_cost_usd) - expected) < 1e-6,
    `leaderboard profile: ${profile.data.totals.estimated_cost_usd} != ${expected}`);
});

async function issueDevice(owner, name) {
  const result = await instance.request("tokentracker-device-token-issue", {
    device_name: name, platform: "test", machine_id: randomUUID(),
  }, owner);
  assert.equal(result.response.status, 200, JSON.stringify(result.data));
  return result.data.device_id;
}

test("R01 RED/GREEN: same-hour cross-device rows must be priced before aggregation", async () => {
  await instance.installRefreshSchema();
  const { owner, dates } = await seed();
  const first = await issueDevice(owner, "same-hour-1");
  const second = await issueDevice(owner, "same-hour-2");
  const hour = `${dates.from}T13:00:00Z`;
  await insertHourly(owner, first, hour, { input: 1000000, observed: 1000000 });
  await insertHourly(owner, second, hour, { input: 1000000, observed: 0 });
  const expected50 = reference([
    pricedRow(dates.from, "13", { input: 1000000, observed: 1000000 }),
    pricedRow(dates.from, "13", { input: 1000000, observed: 0 }),
  ]);
  const day50 = { from: dates.from, to: dates.from };
  const summary50 = await instance.request("tokentracker-account-summary", undefined, owner, day50);
  assert.equal(summary50.response.status, 200, JSON.stringify(summary50.data));
  assert.ok(Math.abs(Number(summary50.data.totals.total_cost_usd) - expected50) < 1e-6,
    `same-hour 50%: ${summary50.data.totals.total_cost_usd} != ${expected50}`);
  const first50 = await instance.request("tokentracker-account-summary", undefined, owner,
    { ...day50, device_id: first });
  const second50 = await instance.request("tokentracker-account-summary", undefined, owner,
    { ...day50, device_id: second });
  assert.equal(first50.response.status, 200, JSON.stringify(first50.data));
  assert.equal(second50.response.status, 200, JSON.stringify(second50.data));
  assert.ok(Math.abs(Number(first50.data.totals.total_cost_usd) + Number(second50.data.totals.total_cost_usd) - expected50) < 1e-6,
    `device sum ${first50.data.totals.total_cost_usd}+${second50.data.totals.total_cost_usd} != ${expected50}`);

  await instance.db.query("DELETE FROM public.tokentracker_hourly WHERE user_id=$1", [owner]);
  const minHour = `${dates.to}T13:00:00Z`;
  await insertHourly(owner, first, minHour, { input: 1000000, cacheWrite: 1000000, observed: 0 });
  await insertHourly(owner, second, minHour, { input: 1000000, observed: 400000 });
  const expectedMin = reference([
    pricedRow(dates.to, "13", { input: 1000000, cacheWrite: 1000000, observed: 0 }),
    pricedRow(dates.to, "13", { input: 1000000, observed: 400000 }),
  ]);
  const dayMin = { from: dates.to, to: dates.to };
  const summaryMin = await instance.request("tokentracker-account-summary", undefined, owner, dayMin);
  assert.equal(summaryMin.response.status, 200, JSON.stringify(summaryMin.data));
  assert.ok(Math.abs(Number(summaryMin.data.totals.total_cost_usd) - expectedMin) < 1e-6,
    `same-hour Math.min: ${summaryMin.data.totals.total_cost_usd} != ${expectedMin}`);
  await instance.db.query(
    `INSERT INTO public.tokentracker_user_settings (user_id,leaderboard_public) VALUES ($1,true)
     ON CONFLICT (user_id) DO UPDATE SET leaderboard_public=true`, [owner]);
  const refresh = await instance.request("tokentracker-leaderboard-refresh",
    { period: "week", force_refresh: true }, instance.env.INSFORGE_SERVICE_ROLE_KEY);
  assert.equal(refresh.response.status, 200, JSON.stringify(refresh.data));
  const profile = await instance.request("tokentracker-leaderboard-profile", undefined, undefined,
    { period: "week", user_id: owner });
  assert.equal(profile.response.status, 200, JSON.stringify(profile.data));
  assert.ok(Math.abs(Number(profile.data.totals.estimated_cost_usd) - expectedMin) < 1e-6,
    `refresh/profile Math.min: ${profile.data.totals.estimated_cost_usd} != ${expectedMin}`);
  for (const slug of [
    "tokentracker-account-model-breakdown",
    "tokentracker-account-daily",
    "tokentracker-account-monthly",
    "tokentracker-account-heatmap",
  ]) {
    const res = await instance.request(slug, undefined, owner, dayMin);
    assert.equal(res.response.status, 200, `${slug}: ${JSON.stringify(res.data)}`);
    assert.ok(Math.abs(amountFrom(slug, res.data) - expectedMin) < 1e-6,
      `${slug}: ${amountFrom(slug, res.data)} != ${expectedMin}`);
  }
  const hourly = await instance.request("tokentracker-account-hourly", undefined, owner,
    { day: dates.to, tz: "UTC" });
  assert.equal(hourly.response.status, 200, JSON.stringify(hourly.data));
  const hourlyCost = hourly.data.data.reduce((sum, row) => sum + Number(row.total_cost_usd), 0);
  assert.ok(Math.abs(hourlyCost - expectedMin) < 1e-6,
    `hourly: ${hourlyCost} != ${expectedMin}`);
  const snapshot = await instance.db.query(
    `SELECT estimated_cost_usd,device_id FROM public.tokentracker_leaderboard_snapshots
     WHERE user_id=$1 AND period='week'`, [owner]);
  assert.ok(snapshot.rows.length >= 1, JSON.stringify(snapshot.rows));
  const accountSnapshot = snapshot.rows.find((row) => !row.device_id);
  assert.ok(accountSnapshot, JSON.stringify(snapshot.rows));
  // Snapshot rows are display-rounded to cents; compare at that contract.
  assert.ok(Math.abs(Number(accountSnapshot.estimated_cost_usd) - expectedMin) < 0.01,
    `snapshot: ${accountSnapshot.estimated_cost_usd} != ${expectedMin} rows=${JSON.stringify(snapshot.rows)}`);
});

test("R02: original minute precision drives local day, month and hourly buckets", async () => {
  const { owner, device } = await seed();
  const halfHour = "2026-12-31T18:30:00Z";
  await insertHourly(owner, device, halfHour, { input: 1000000, observed: 0 });
  const expected = reference([pricedRowAt(halfHour, { input: 1000000, observed: 0 })]);
  const daily = await instance.request("tokentracker-account-daily", undefined, owner,
    { from: "2026-12-31", to: "2027-01-01", tz: "Asia/Kolkata", tz_offset_minutes: 330 });
  assert.equal(daily.response.status, 200, JSON.stringify(daily.data));
  const jan1 = daily.data.data.find((row) => row.day === "2027-01-01");
  assert.ok(jan1, `Kolkata 18:30Z must land on 2027-01-01: ${JSON.stringify(daily.data)}`);
  assert.ok(Math.abs(Number(jan1.total_cost_usd) - expected) < 1e-6,
    `Kolkata daily ${jan1.total_cost_usd} != ${expected}`);

  const hourly = await instance.request("tokentracker-account-hourly", undefined, owner,
    { day: "2026-12-31", tz: "UTC" });
  assert.equal(hourly.response.status, 200, JSON.stringify(hourly.data));
  const hour18 = hourly.data.data.find((row) => row.hour === "2026-12-31T18:00:00");
  assert.ok(hour18, `hourly handler must expose the 18:00 bucket: ${JSON.stringify(hourly.data)}`);
  assert.ok(Math.abs(Number(hour18.total_cost_usd) - expected) < 1e-6,
    `hourly ${hour18.total_cost_usd} != ${expected}`);

  const dstHour = "2026-03-08T06:30:00Z";
  await insertHourly(owner, device, dstHour, { input: 1000000, observed: 0 });
  const expectedDst = reference([pricedRowAt(dstHour, { input: 1000000, observed: 0 })]);
  const ny = await instance.request("tokentracker-account-daily", undefined, owner,
    { from: "2026-03-08", to: "2026-03-08", tz: "America/New_York" });
  assert.equal(ny.response.status, 200, JSON.stringify(ny.data));
  const dstDay = ny.data.data.find((row) => row.day === "2026-03-08");
  assert.ok(dstDay, `New York DST day missing: ${JSON.stringify(ny.data)}`);
  assert.ok(Math.abs(Number(dstDay.total_cost_usd) - expectedDst) < 1e-6,
    `New York DST ${dstDay.total_cost_usd} != ${expectedDst}`);
});

test("R06: two users and two editions keep evidence and amounts isolated", async () => {
  const first = await seed();
  const secondOwner = await instance.user();
  const secondDevice = await issueDevice(secondOwner, "edition-two");
  const secondModel = "glm-5.2";
  await instance.db.query(`INSERT INTO public.tokentracker_account_trae_evidence
    (user_id,edition,model,hits,volume) VALUES ($1,'trae',$2,100,1000)
    ON CONFLICT (user_id,edition,model) DO UPDATE SET hits=EXCLUDED.hits, volume=EXCLUDED.volume`,
  [secondOwner, secondModel]);
  await insertHourly(first.owner, first.device, `${first.dates.from}T15:00:00Z`, { input: 1000000, observed: 0 });
  await insertHourly(secondOwner, secondDevice, `${first.dates.from}T15:00:00Z`,
    { input: 1000000, observed: 0 });
  await instance.db.query("UPDATE public.tokentracker_hourly SET model=$2,source='trae' WHERE user_id=$1",
    [secondOwner, secondModel]);

  __setTraeFoldStateForTest({ byModel: { [MODEL]: { hits: 900, volume: 1000 } }, recognizedRate: 0.9, edition: "trae-cn" });
  const expectedFirst = reference([pricedRowAt(`${first.dates.from}T15:00:00Z`, { input: 1000000, observed: 0 })]);
  __setTraeFoldStateForTest({ byModel: { [secondModel]: { hits: 100, volume: 1000 } }, recognizedRate: 0.1, edition: "trae" });
  const expectedSecond = reference([{
    ...pricedRowAt(`${first.dates.from}T15:00:00Z`, { input: 1000000, observed: 0 }),
    model: secondModel, source: "trae",
  }]);
  const day = { from: first.dates.from, to: first.dates.from };
  const a = await instance.request("tokentracker-account-summary", undefined, first.owner, day);
  const b = await instance.request("tokentracker-account-summary", undefined, secondOwner, day);
  assert.equal(a.response.status, 200, JSON.stringify(a.data));
  assert.equal(b.response.status, 200, JSON.stringify(b.data));
  assert.ok(Math.abs(Number(a.data.totals.total_cost_usd) - expectedFirst) < 1e-6,
    `user A ${a.data.totals.total_cost_usd} != ${expectedFirst}`);
  assert.ok(Math.abs(Number(b.data.totals.total_cost_usd) - expectedSecond) < 1e-6,
    `user B ${b.data.totals.total_cost_usd} != ${expectedSecond}`);
  assert.notEqual(Number(a.data.totals.total_cost_usd), Number(b.data.totals.total_cost_usd));
});

test("W6-A0: leaderboard refresh prices reported + unreported rows separately", async () => {
  await instance.installRefreshSchema();
  const { owner, device } = await seed();
  const second = await issueDevice(owner, "w6a0-second");
  const today = new Date().toISOString().slice(0, 10);
  const hour = `${today}T14:00:00Z`;
  const insert = (deviceId, reported) => instance.db.query(
    `INSERT INTO public.tokentracker_hourly
     (user_id,device_id,hour_start,source,model,input_tokens,cached_input_tokens,
      cache_creation_input_tokens,output_tokens,reasoning_output_tokens,total_tokens,
      billable_total_tokens,conversations,total_cost_usd,cache_observed_input_tokens,credits,cost_cny)
     VALUES ($1,$2,$3,'grok','grok-4',1000000,0,0,0,0,1000000,1000000,1,$4,0,0,0)`,
    [owner, deviceId, hour, reported]);
  await insert(device, 1.25);
  await insert(second, 0);
  await instance.db.query(
    `INSERT INTO public.tokentracker_user_settings (user_id,leaderboard_public) VALUES ($1,true)
     ON CONFLICT (user_id) DO UPDATE SET leaderboard_public=true`, [owner]);
  const refresh = await instance.request("tokentracker-leaderboard-refresh",
    { period: "week", force_refresh: true }, instance.env.INSFORGE_SERVICE_ROLE_KEY);
  assert.equal(refresh.response.status, 200, JSON.stringify(refresh.data));
  const profile = await instance.request("tokentracker-leaderboard-profile", undefined, undefined,
    { period: "week", user_id: owner });
  assert.equal(profile.response.status, 200, JSON.stringify(profile.data));
  assert.ok(Math.abs(Number(profile.data.totals.estimated_cost_usd) - 4.25) < 0.01,
    `leaderboard detail ${profile.data.totals.estimated_cost_usd} != 4.25`);
  const snapshots = (await instance.db.query(
    `SELECT device_id,estimated_cost_usd FROM public.tokentracker_leaderboard_snapshots
     WHERE user_id=$1 AND period='week' ORDER BY device_id`, [owner])).rows;
  const account = snapshots.find((row) => !row.device_id);
  const devices = snapshots.filter((row) => row.device_id);
  assert.ok(account, JSON.stringify(snapshots));
  assert.ok(Math.abs(Number(account.estimated_cost_usd) - 4.25) < 0.01,
    `leaderboard account snapshot ${account.estimated_cost_usd} != 4.25`);
  assert.equal(devices.length, 2, JSON.stringify(snapshots));
  const amounts = devices.map((row) => Number(row.estimated_cost_usd)).sort((a, b) => a - b);
  assert.ok(Math.abs(amounts[0] - 1.25) < 0.01, `reported device ${amounts[0]} != 1.25`);
  assert.ok(Math.abs(amounts[1] - 3) < 0.01, `estimated device ${amounts[1]} != 3`);
});

test("W6-H13: week, month and total refresh all expose the same public detail amount", async () => {
  await instance.installRefreshSchema();
  const { owner, device } = await seed();
  const second = await issueDevice(owner, "w6h13-second");
  const today = new Date().toISOString().slice(0, 10);
  const hour = `${today}T14:00:00Z`;
  const insert = (deviceId, reported) => instance.db.query(
    `INSERT INTO public.tokentracker_hourly
     (user_id,device_id,hour_start,source,model,input_tokens,cached_input_tokens,
      cache_creation_input_tokens,output_tokens,reasoning_output_tokens,total_tokens,
      billable_total_tokens,conversations,total_cost_usd,cache_observed_input_tokens,credits,cost_cny)
     VALUES ($1,$2,$3,'grok','grok-4',1000000,0,0,0,0,1000000,1000000,1,$4,0,0,0)`,
    [owner, deviceId, hour, reported]);
  await insert(device, 1.25);
  await insert(second, 0);
  await instance.db.query(
    `INSERT INTO public.tokentracker_user_settings (user_id,leaderboard_public) VALUES ($1,true)
     ON CONFLICT (user_id) DO UPDATE SET leaderboard_public=true`, [owner]);
  for (const period of ["week", "month", "total"]) {
    const refresh = await instance.request("tokentracker-leaderboard-refresh",
      { period, force_refresh: true }, instance.env.INSFORGE_SERVICE_ROLE_KEY);
    assert.equal(refresh.response.status, 200, `${period}: ${JSON.stringify(refresh.data)}`);
    const profile = await instance.request("tokentracker-leaderboard-profile", undefined, undefined,
      { period, user_id: owner });
    assert.equal(profile.response.status, 200, `${period}: ${JSON.stringify(profile.data)}`);
    assert.ok(Math.abs(Number(profile.data.totals.estimated_cost_usd) - 4.25) < 0.01,
      `${period} detail ${profile.data.totals.estimated_cost_usd} != 4.25`);
  }
});

test("R04 RED/GREEN: mixed reported and unreported rows in one authoritative dim", async () => {
  const { owner, device, dates } = await seed();
  const hour = `${dates.from}T14:00:00Z`;
  const insertReported = (deviceId, input, reported) => instance.db.query(
    `INSERT INTO public.tokentracker_hourly
     (user_id,device_id,hour_start,source,model,input_tokens,cached_input_tokens,
      cache_creation_input_tokens,output_tokens,reasoning_output_tokens,total_tokens,
      billable_total_tokens,conversations,total_cost_usd,cache_observed_input_tokens,credits,cost_cny)
     VALUES ($1,$2,$3,'grok','grok-4',$4,0,0,0,0,$4,$4,1,$5,0,0,0)`,
    [owner, deviceId, hour, input, reported]);
  const second = await issueDevice(owner, "reported-mixed");
  await insertReported(device, 1000000, 1.25);
  await insertReported(second, 1000000, 0);
  const reportedRow = {
    model: "grok-4", source: "grok", hour_start: hour,
    input_tokens: 1000000, cached_input_tokens: 0, cache_creation_input_tokens: 0,
    output_tokens: 0, reasoning_output_tokens: 0, total_cost_usd: 1.25,
  };
  const estimatedRow = { ...reportedRow, total_cost_usd: 0 };
  const expected = computeRowCost(reportedRow) + computeRowCost(estimatedRow);
  const res = await instance.request("tokentracker-account-summary", undefined, owner,
    { from: dates.from, to: dates.from });
  assert.equal(res.response.status, 200, JSON.stringify(res.data));
  assert.ok(Math.abs(Number(res.data.totals.total_cost_usd) - expected) < 1e-6,
    `mixed reported cost ${res.data.totals.total_cost_usd} != ${expected}`);
});

test("R03: refresh uses the shared evidence pager at a 100-row service cap", async () => {
  await instance.installRefreshSchema();
  const { owner, device } = await seed();
  const today = new Date().toISOString().slice(0, 10);
  await insertHourly(owner, device, `${today}T02:00:00Z`, { input: 1000000, observed: 0 });
  for (let i = 0; i < 1200; i += 1) {
    await instance.db.query(`INSERT INTO public.tokentracker_account_trae_evidence
      (user_id,edition,model,hits,volume) VALUES ($1,'trae-cn',$2,0,1000)`,
    [owner, `aa-evidence-${String(i).padStart(4, "0")}`]);
  }
  await instance.db.query(
    `INSERT INTO public.tokentracker_user_settings (user_id,leaderboard_public) VALUES ($1,true)
     ON CONFLICT (user_id) DO UPDATE SET leaderboard_public=true`, [owner]);
  instance.control.tableLimit("tokentracker_account_trae_evidence", 100);
  instance.control.clearRequests();
  const refresh = await instance.request("tokentracker-leaderboard-refresh",
    { period: "week", force_refresh: true }, instance.env.INSFORGE_SERVICE_ROLE_KEY);
  assert.equal(refresh.response.status, 200, JSON.stringify(refresh.data));
  const reads = instance.control.requests({ table: "tokentracker_account_trae_evidence" });
  assert.ok(reads.length > 10, `refresh must page past 100 rows, got ${reads.length}`);
  assert.deepEqual(reads.slice(0, 3).map((entry) => Number(entry.offset || 0)), [0, 100, 200]);
  const expected = reference([pricedRowAt(`${today}T02:00:00Z`, { input: 1000000, observed: 0 })]);
  const snapshot = await instance.db.query(
    `SELECT estimated_cost_usd,generated_at::text AS generated_at
     FROM public.tokentracker_leaderboard_snapshots
     WHERE user_id=$1 AND period='week' AND device_id=''`, [owner]);
  assert.equal(snapshot.rows.length, 1);
  assert.ok(Math.abs(Number(snapshot.rows[0].estimated_cost_usd) - expected) < 0.01,
    `refresh snapshot ${snapshot.rows[0].estimated_cost_usd} != ${expected}`);

  const before = snapshot.rows[0];
  instance.control.clearRequests();
  instance.control.fail({ table: "tokentracker_account_trae_evidence", method: "GET", offset: 100,
    call: 0, once: false, body: { message: "injected later evidence page failure" } });
  const failed = await instance.request("tokentracker-leaderboard-refresh",
    { period: "week", force_refresh: true }, instance.env.INSFORGE_SERVICE_ROLE_KEY);
  assert.notEqual(failed.response.status, 200);
  const after = (await instance.db.query(
    `SELECT estimated_cost_usd,generated_at::text AS generated_at
     FROM public.tokentracker_leaderboard_snapshots
     WHERE user_id=$1 AND period='week' AND device_id=''`, [owner])).rows[0];
  assert.deepEqual(after, before, "later-page failure must preserve the old snapshot");
});

test("T04: machine-cluster dedup, revoked device and cross-account device scope", async () => {
  const { owner, dates } = await seed();
  const first = await issueDevice(owner, "cluster-1");
  const second = await issueDevice(owner, "cluster-2");
  const revoked = await issueDevice(owner, "revoked");
  const stranger = await instance.user();
  const foreign = await issueDevice(stranger, "foreign");
  await instance.db.query(`INSERT INTO public.tokentracker_device_machine (device_id,machine_cluster_id)
    VALUES ($1,'same-machine'),($2,'same-machine')`, [first, second]);
  await instance.db.query("UPDATE public.tokentracker_devices SET revoked_at=now() WHERE id=$1", [revoked]);
  await insertHourly(owner, first, `${dates.from}T08:00:00Z`, { input: 1000, observed: 0 });
  await insertHourly(owner, second, `${dates.from}T08:00:00Z`, { input: 900, observed: 0 });
  await insertHourly(owner, revoked, `${dates.from}T08:00:00Z`, { input: 500, observed: 0 });
  const accountView = await instance.request("tokentracker-account-summary", undefined, owner, dates);
  assert.equal(accountView.response.status, 200, JSON.stringify(accountView.data));
  const canonicalCost = Number(accountView.data.totals.total_cost_usd);
  const possible = [
    reference([pricedRow(dates.from, "08", { input: 1000, observed: 0 })]),
    reference([pricedRow(dates.from, "08", { input: 900, observed: 0 })]),
  ];
  assert.ok(possible.some((value) => Math.abs(canonicalCost - value) < 1e-6),
    `cluster dedup must pick one canonical row, got ${canonicalCost}`);
  assert.ok(canonicalCost < possible[0] + possible[1], "duplicate cluster rows must not both be priced");

  for (const device of [first, second]) {
    const res = await instance.request("tokentracker-account-summary", undefined, owner,
      { ...dates, device_id: device });
    assert.equal(res.response.status, 200, JSON.stringify(res.data));
    const deviceCost = Number(res.data.totals.total_cost_usd);
    assert.ok(possible.some((value) => Math.abs(deviceCost - value) < 1e-6),
      `device ${device}: unexpected ${deviceCost}`);
    assert.ok(deviceCost <= canonicalCost + 1e-6,
      `device ${device}: ${deviceCost} must not exceed the deduped account amount ${canonicalCost}`);
  }
  const revokedView = await instance.request("tokentracker-account-summary", undefined, owner,
    { ...dates, device_id: revoked });
  assert.equal(revokedView.response.status, 500, "revoked device must be rejected by the internal RPC");
  const foreignView = await instance.request("tokentracker-account-summary", undefined, stranger,
    { ...dates, device_id: first });
  assert.equal(foreignView.response.status, 500, "cross-account device scope must be rejected");
});

test("T03: Asia/Shanghai row across UTC midnight keeps local-day amount", async () => {
  const { owner, device, dates } = await seed();
  const previous = new Date(`${dates.from}T00:00:00Z`);
  previous.setUTCDate(previous.getUTCDate() - 1);
  const shiftedHour = `${previous.toISOString().slice(0, 10)}T16:00:00Z`;
  await insertHourly(owner, device, shiftedHour, { input: 1000, observed: 0 });
  const expected = reference([{
    ...pricedRow(dates.from, "00", { input: 1000, observed: 0 }),
    hour_start: shiftedHour,
  }]);
  const res = await instance.request("tokentracker-account-summary", undefined, owner,
    { from: dates.from, to: dates.from, tz: "Asia/Shanghai", tz_offset_minutes: 480 });
  assert.equal(res.response.status, 200, JSON.stringify(res.data));
  assert.ok(Math.abs(Number(res.data.totals.total_cost_usd) - expected) < 1e-6,
    `${res.data.totals.total_cost_usd} != ${expected}`);
});

test("T08: leaderboard detail matches refreshed account amount at the same snapshot", async () => {
  await instance.installRefreshSchema();
  const { owner, device } = await seed();
  const today = new Date().toISOString().slice(0, 10);
  await insertHourly(owner, device, `${today}T02:00:00Z`, { input: 1000000, observed: 0 });
  await instance.db.query(
    `INSERT INTO public.tokentracker_user_settings (user_id,leaderboard_public) VALUES ($1,true)
     ON CONFLICT (user_id) DO UPDATE SET leaderboard_public=true`, [owner]);
  const refresh = await instance.request("tokentracker-leaderboard-refresh",
    { period: "week", force_refresh: true }, instance.env.INSFORGE_SERVICE_ROLE_KEY);
  assert.equal(refresh.response.status, 200, JSON.stringify(refresh.data));
  const expected = reference([{
    ...pricedRow(today, "02", { input: 1000000, observed: 0 }),
    hour_start: `${today}T02:00:00Z`,
  }]);
  const detail = await instance.request("tokentracker-leaderboard-profile", undefined, undefined,
    { period: "week", user_id: owner });
  assert.equal(detail.response.status, 200, JSON.stringify(detail.data));
  assert.ok(Math.abs(Number(detail.data.totals.estimated_cost_usd) - expected) < 1e-6,
    `detail ${detail.data.totals.estimated_cost_usd} != ${expected}`);
});

test("T10: private account has no public list or detail amount", async () => {
  const { owner, device } = await seed();
  const today = new Date().toISOString().slice(0, 10);
  await insertHourly(owner, device, `${today}T02:00:00Z`, { input: 1000000, observed: 0 });
  await instance.db.query(
    `INSERT INTO public.tokentracker_user_settings (user_id,leaderboard_public) VALUES ($1,false)
     ON CONFLICT (user_id) DO UPDATE SET leaderboard_public=false`, [owner]);
  await instance.db.query(`INSERT INTO public.tokentracker_user_profiles (user_id,display_name)
    VALUES ($1,'PRIVATE-SENTINEL') ON CONFLICT (user_id) DO UPDATE SET display_name=EXCLUDED.display_name`, [owner]);
  const list = await instance.request("tokentracker-leaderboard", undefined, undefined, { period: "week" });
  assert.equal(list.response.status, 200, JSON.stringify(list.data));
  const listText = JSON.stringify(list.data);
  assert.equal(listText.includes(owner), false);
  assert.equal(listText.includes("PRIVATE-SENTINEL"), false);
  const detail = await instance.request("tokentracker-leaderboard-profile", undefined, undefined,
    { period: "week", user_id: owner });
  assert.equal(detail.response.status, 404);
  assert.equal(JSON.stringify(detail.data).includes("estimated_cost_usd"), false);
});

test("T06: zero-token bill rows keep credits and CNY without inventing USD cost", async () => {
  const { owner, device, dates } = await seed();
  await instance.db.query(`INSERT INTO public.tokentracker_hourly
    (user_id,device_id,hour_start,source,model,input_tokens,cached_input_tokens,
     cache_creation_input_tokens,output_tokens,reasoning_output_tokens,total_tokens,
     billable_total_tokens,conversations,total_cost_usd,cache_observed_input_tokens,credits,cost_cny)
    VALUES ($1,$2,$3,'trae-cn',$4,0,0,0,0,0,0,0,1,0,0,12.5,34.5)`,
  [owner, device, `${dates.from}T09:00:00Z`, MODEL]);
  const res = await instance.request("tokentracker-account-summary", undefined, owner, dates);
  assert.equal(res.response.status, 200, JSON.stringify(res.data));
  assert.equal(Number(res.data.totals.total_tokens), 0);
  assert.equal(Number(res.data.totals.total_cost_usd), 0);
  const stored = await instance.db.query(
    "SELECT credits,cost_cny FROM public.tokentracker_hourly WHERE user_id=$1", [owner]);
  assert.equal(Number(stored.rows[0].credits), 12.5);
  assert.equal(Number(stored.rows[0].cost_cny), 34.5);
});

test("T07: authoritative cost, local inference and unpriced sources do not regress", async () => {
  const { owner, device, dates } = await seed();
  const hour = `${dates.from}T10:00:00Z`;
  const cases = [
    ["grok", "grok-4", 1000, 1.25],
    ["cline", "claude-sonnet-5", 1000, 2.5],
    ["qoder", "qwen3.8-flash", 1000, 3.5],
    ["lmstudio", "local-model", 1000, 0],
    ["codex", "gpt-6", 1000, 0],
    ["__unpriced__", "unknown-model", 1000, 0],
  ];
  for (const [source, model, tokens, reported] of cases) {
    await instance.db.query(`INSERT INTO public.tokentracker_hourly
      (user_id,device_id,hour_start,source,model,input_tokens,cached_input_tokens,
       cache_creation_input_tokens,output_tokens,reasoning_output_tokens,total_tokens,
       billable_total_tokens,conversations,total_cost_usd,cache_observed_input_tokens,credits,cost_cny)
      VALUES ($1,$2,$3,$4,$5,$6,0,0,0,0,$6,$6,1,$7,0,0,0)`,
    [owner, device, hour, source, model, tokens, reported]);
  }
  const expectedBySource = new Map(cases.map(([source, model, tokens, reported]) => [
    source,
    computeRowCost({
      source, model, hour_start: hour, input_tokens: tokens, cached_input_tokens: 0,
      cache_creation_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0,
      total_cost_usd: reported,
    }),
  ]));
  const expectedTotal = [...expectedBySource.values()].reduce((a, b) => a + b, 0);
  const summary = await instance.request("tokentracker-account-summary", undefined, owner, dates);
  assert.equal(summary.response.status, 200, JSON.stringify(summary.data));
  assert.ok(Math.abs(Number(summary.data.totals.total_cost_usd) - expectedTotal) < 1e-6,
    `authoritative total ${summary.data.totals.total_cost_usd} != ${expectedTotal}`);
  const breakdown = await instance.request("tokentracker-account-model-breakdown", undefined, owner, dates);
  assert.equal(breakdown.response.status, 200, JSON.stringify(breakdown.data));
  for (const [source, expected] of expectedBySource) {
    const row = breakdown.data.sources.find((entry) => entry.source === source);
    assert.ok(row, `missing source ${source}`);
    assert.ok(Math.abs(Number(row.totals.total_cost_usd) - expected) < 1e-6,
      `${source}: ${row.totals.total_cost_usd} != ${expected}`);
  }
  const sum = breakdown.data.sources.reduce((a, s) => a + Number(s.totals.total_cost_usd), 0);
  assert.ok(Math.abs(sum - Number(summary.data.totals.total_cost_usd)) < 1e-6,
    `model breakdown ${sum} != summary ${summary.data.totals.total_cost_usd}`);
});

test("T11: self-host writer's real account-summary handler uses unified components", async () => {
  const { owner, device, dates } = await seed();
  await insertHourly(owner, device, `${dates.from}T11:00:00Z`, { input: 1000, observed: 1000 });
  await insertHourly(owner, device, `${dates.from}T12:00:00Z`, { input: 1000, observed: 0 });
  const expected = reference([
    pricedRow(dates.from, "11", { input: 1000, observed: 1000 }),
    pricedRow(dates.from, "12", { input: 1000, observed: 0 }),
  ]);
  // local-backend.cjs prices snapshots by invoking this exact handler with a
  // verified owner token. The isolated host runs the compiled real handler.
  const res = await instance.request("tokentracker-account-summary", undefined, owner, dates);
  assert.equal(res.response.status, 200, JSON.stringify(res.data));
  assert.ok(Math.abs(Number(res.data.totals.total_cost_usd) - expected) < 1e-6,
    `${res.data.totals.total_cost_usd} != ${expected}`);
});

test("T05: evidence pagination survives a sub-1000 server row cap", async () => {
  const { owner, device, dates } = await seed();
  await insertHourly(owner, device, `${dates.from}T06:00:00Z`, { input: 1000, observed: 0 });
  for (let i = 0; i < 1200; i += 1) {
    await instance.db.query(`INSERT INTO public.tokentracker_account_trae_evidence
      (user_id,edition,model,hits,volume) VALUES ($1,'trae-cn',$2,0,1000)`,
    [owner, `aa-evidence-${String(i).padStart(4, "0")}`]);
  }
  instance.control.tableLimit("tokentracker_account_trae_evidence", 100);
  instance.control.clearRequests();
  const expected = reference([pricedRow(dates.from, "06", { input: 1000, observed: 0 })]);
  const res = await instance.request("tokentracker-account-summary", undefined, owner, dates);
  assert.equal(res.response.status, 200, JSON.stringify(res.data));
  assert.ok(Math.abs(Number(res.data.totals.total_cost_usd) - expected) < 1e-6,
    `sub-1000 cap dropped later evidence: ${res.data.totals.total_cost_usd} != ${expected}`);
  const reads = instance.control.requests({ table: "tokentracker_account_trae_evidence" });
  assert.ok(reads.length > 10, `expected more than 10 pages, got ${reads.length}`);
  assert.ok(reads.every((entry) => entry.rowCount <= 100), "server cap must be respected per page");
  const offsets = reads.map((entry) => Number(entry.offset || 0));
  assert.deepEqual(offsets.slice(0, 3), [0, 100, 200]);
});

test("T09: evidence read failure fails closed instead of publishing ceiling cost", async () => {
  const { owner, device, dates } = await seed();
  await insertHourly(owner, device, `${dates.from}T07:00:00Z`, { input: 1000, observed: 0 });
  instance.control.fail({ table: "tokentracker_account_trae_evidence", method: "GET", call: 0, once: false,
    body: { message: "injected account evidence outage" } });
  const res = await instance.request("tokentracker-account-summary", undefined, owner, dates);
  assert.equal(res.response.status, 500);
  assert.match(JSON.stringify(res.data), /TRAE evidence read failed/);
});

test("R2-A Math.min counterexample: aggregate clamp must not replace per-row eligible", async () => {
  const { owner, device, dates } = await seed();
  await insertHourly(owner, device, `${dates.from}T04:00:00Z`, { input: 1000, cacheWrite: 1000, observed: 0 });
  await insertHourly(owner, device, `${dates.from}T05:00:00Z`, { input: 1000, observed: 400 });
  const expected = reference([
    pricedRow(dates.from, "04", { input: 1000, cacheWrite: 1000, observed: 0 }),
    pricedRow(dates.from, "05", { input: 1000, observed: 400 }),
  ]);
  const res = await instance.request("tokentracker-account-summary", undefined, owner, dates);
  assert.equal(res.response.status, 200, JSON.stringify(res.data));
  assert.ok(Math.abs(Number(res.data.totals.total_cost_usd) - expected) < 1e-6,
    `aggregate Math.min fold ${res.data.totals.total_cost_usd} != per-row reference ${expected}`);
});
