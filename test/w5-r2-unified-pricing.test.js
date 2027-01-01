// TT-LB-02 W5-R2: unified account pricing acceptance (Part 1).
// R2-A starts with real counterexamples against the unmodified handlers.
const test = require("node:test");
const { mock } = require("node:test");
const assert = require("node:assert/strict");
const { fixture } = require("./helpers/self-host-fixture.cjs");
const { computeRowCost, __setTraeFoldStateForTest } = require("../src/lib/local-api");
const {
  MODEL,
  seed,
  insertHourly,
  issueDevice,
  reference,
  pricedRow,
  pricedRowAt,
  amountFrom,
} = require("./helpers/w5-r2-pricing-helper.cjs");

let instance;

test.beforeEach(async () => {
  instance = await fixture();
});
test.afterEach(async () => { await instance?.close(); instance = null; });

test("R2-A 50% threshold counterexample: account summary must use per-row fold", async () => {
  const { owner, device, dates } = await seed(instance);
  await insertHourly(instance, owner, device, `${dates.from}T02:00:00Z`, { input: 1000, observed: 1000 });
  await insertHourly(instance, owner, device, `${dates.from}T03:00:00Z`, { input: 1000, observed: 0 });
  const expected = reference([
    pricedRow(dates.from, "02", { input: 1000, observed: 1000 }),
    pricedRow(dates.from, "03", { input: 1000, observed: 0 }),
  ]);
  const res = await instance.request("tokentracker-account-summary", undefined, owner, dates);
  assert.equal(res.response.status, 200, JSON.stringify(res.data));
  assert.ok(Math.abs(Number(res.data.totals.total_cost_usd) - expected) < 1e-6,
    `dim-level fold ${res.data.totals.total_cost_usd} != per-row reference ${expected}`);
});

test("T01/T02/T03: all account entrypoints agree with the per-row reference", async () => {
  const { owner, device, dates } = await seed(instance);
  await insertHourly(instance, owner, device, `${dates.from}T02:00:00Z`, { input: 1000, observed: 1000 });
  await insertHourly(instance, owner, device, `${dates.from}T03:00:00Z`, { input: 1000, observed: 0 });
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

test("R01 RED/GREEN: same-hour cross-device rows must be priced before aggregation", async () => {
  await instance.installRefreshSchema();
  const { owner, dates } = await seed(instance);
  const first = await issueDevice(instance, owner, "same-hour-1");
  const second = await issueDevice(instance, owner, "same-hour-2");
  const hour = `${dates.from}T13:00:00Z`;
  await insertHourly(instance, owner, first, hour, { input: 1000000, observed: 1000000 });
  await insertHourly(instance, owner, second, hour, { input: 1000000, observed: 0 });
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
  await insertHourly(instance, owner, first, minHour, { input: 1000000, cacheWrite: 1000000, observed: 0 });
  await insertHourly(instance, owner, second, minHour, { input: 1000000, observed: 400000 });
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
  assert.ok(Math.abs(Number(accountSnapshot.estimated_cost_usd) - expectedMin) < 0.01,
    `snapshot: ${accountSnapshot.estimated_cost_usd} != ${expectedMin} rows=${JSON.stringify(snapshot.rows)}`);
});

test("R02: original minute precision drives local day, month and hourly buckets", async () => {
  const { owner, device } = await seed(instance);
  const halfHour = "2026-12-31T18:30:00Z";
  await insertHourly(instance, owner, device, halfHour, { input: 1000000, observed: 0 });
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
  await insertHourly(instance, owner, device, dstHour, { input: 1000000, observed: 0 });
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
  const first = await seed(instance);
  const secondOwner = await instance.user();
  const secondDevice = await issueDevice(instance, secondOwner, "edition-two");
  const secondModel = "glm-5.2";
  await instance.db.query(`INSERT INTO public.tokentracker_account_trae_evidence
    (user_id,edition,model,hits,volume) VALUES ($1,'trae',$2,100,1000)
    ON CONFLICT (user_id,edition,model) DO UPDATE SET hits=EXCLUDED.hits, volume=EXCLUDED.volume`,
  [secondOwner, secondModel]);
  await insertHourly(instance, first.owner, first.device, `${first.dates.from}T15:00:00Z`, { input: 1000000, observed: 0 });
  await insertHourly(instance, secondOwner, secondDevice, `${first.dates.from}T15:00:00Z`,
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
  const { owner, device } = await seed(instance);
  const second = await issueDevice(instance, owner, "w6a0-second");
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
  const { owner, device } = await seed(instance);
  const second = await issueDevice(instance, owner, "w6h13-second");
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
  const { owner, device, dates } = await seed(instance);
  const hour = `${dates.from}T14:00:00Z`;
  const insertReported = (deviceId, input, reported) => instance.db.query(
    `INSERT INTO public.tokentracker_hourly
     (user_id,device_id,hour_start,source,model,input_tokens,cached_input_tokens,
      cache_creation_input_tokens,output_tokens,reasoning_output_tokens,total_tokens,
      billable_total_tokens,conversations,total_cost_usd,cache_observed_input_tokens,credits,cost_cny)
     VALUES ($1,$2,$3,'grok','grok-4',$4,0,0,0,0,$4,$4,1,$5,0,0,0)`,
    [owner, deviceId, hour, input, reported]);
  const second = await issueDevice(instance, owner, "reported-mixed");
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

// ── KI-087 window regressions (2026-12-20 review + hosted evidence) ─────────────
// Daily widened its UTC window (±1 day) for the compact rows but called the two
// pricing RPCs with a narrow `from T00:00Z .. to+1 T00:00Z` window, so a +480
// caller's early-morning hours entered the token totals but not the pricing
// components: with the step-53 token split the coverage gates fail closed
// (500), and on the money-only shape those hours were silently under-priced.
// Hourly trimmed its reported rows to the requested day but not its TRAE
// pricing components, so one trae-cn row on a neighbouring day 500'd every
// hourly read of the other day (hosted log evidence: three 500s on
// 2026-12-10 / 2026-11-20 / 2026-10-30).
test("daily window regression: qoder at 01:00 local (+480) prices and covers like 12:00 local", async () => {
  const { owner, device } = await seed(instance);
  // Days chosen inside the fixture's 90-day hourly read window (hosted
  // `hourly` history starts 89 days back from today).
  const from = "2026-12-20", to = "2026-12-20";
  await instance.db.query(
    `INSERT INTO public.tokentracker_hourly
     (user_id,device_id,hour_start,source,model,input_tokens,cached_input_tokens,
      cache_creation_input_tokens,output_tokens,reasoning_output_tokens,total_tokens,
      billable_total_tokens,conversations,total_cost_usd,cache_observed_input_tokens,credits,cost_cny)
     VALUES ($1,$2,'2026-12-19T17:00:00Z','qoder','qfmodel',1000,0,0,0,0,1000,1000,1,1.5,0,0,0),
            ($1,$2,'2026-12-20T04:00:00Z','qoder','qfmodel',1000,0,0,0,0,1000,1000,1,0,0,0,0)`,
    [owner, device]);
  const res = await instance.request("tokentracker-account-daily", undefined, owner,
    { from, to, tz_offset_minutes: 480 });
  assert.equal(res.response.status, 200, JSON.stringify(res.data));
  const day = res.data.data.find((row) => row.day === from);
  assert.ok(day, `the early-morning local hours must land on ${from}: ${JSON.stringify(res.data)}`);
  // One dim (day 12-20, qoder/qfmodel/peak, 2000 tokens): $1.50 reported money
  // for the 01:00 row + token estimate for the 1000 unreported tokens only.
  const expected = 1.5 + computeRowCost({
    model: "qfmodel", source: "qoder",
    input_tokens: 1000, cached_input_tokens: 0, cache_creation_input_tokens: 0,
    output_tokens: 0, reasoning_output_tokens: 0,
  });
  assert.ok(Math.abs(Number(day.total_cost_usd) - expected) < 1e-6,
    `daily ${day.total_cost_usd} != ${expected}`);
  const summary = await instance.request("tokentracker-account-summary", undefined, owner,
    { from, to, tz_offset_minutes: 480 });
  assert.equal(summary.response.status, 200);
  assert.ok(Math.abs(Number(summary.data.totals.total_cost_usd) - expected) < 1e-6,
    `summary ${summary.data.totals.total_cost_usd} != ${expected} (endpoints must agree)`);
});

test("daily window regression: an authoritative row the day after `to` never fails the request", async () => {
  const { owner, device } = await seed(instance);
  await instance.db.query(
    `INSERT INTO public.tokentracker_hourly
     (user_id,device_id,hour_start,source,model,input_tokens,cached_input_tokens,
      cache_creation_input_tokens,output_tokens,reasoning_output_tokens,total_tokens,
      billable_total_tokens,conversations,total_cost_usd,cache_observed_input_tokens,credits,cost_cny)
     VALUES ($1,$2,'2026-12-19T02:00:00Z','claude','claude-sonnet',1000,0,0,0,0,1000,1000,1,0,0,0,0),
            ($1,$2,'2026-12-20T17:00:00Z','qoder','qfmodel',1000,0,0,0,0,1000,1000,1,1.5,0,0,0)`,
    [owner, device]);
  // 2026-12-20T17:00Z is 2026-12-21 01:00 at +480 — outside the requested
  // range, so the compact rows (bucket filter) never see it while the widened
  // pricing RPC window does. The coverage gate must not fail the request over
  // the component whose main row was filtered away, and the in-range day
  // keeps its plain priced row.
  const res = await instance.request("tokentracker-account-daily", undefined, owner,
    { from: "2026-12-19", to: "2026-12-20", tz_offset_minutes: 480 });
  assert.equal(res.response.status, 200, JSON.stringify(res.data));
  assert.deepEqual(res.data.data.map((row) => row.day), ["2026-12-19"]);
  const day = res.data.data[0];
  assert.equal(Number(day.total_tokens), 1000);
  // The in-range claude row prices through the same pricing chain the edge
  // uses — the reference must go through the model matcher exactly like the
  // handler does (claude-sonnet normalises to claude-3-5-sonnet in the table).
  const expectedDay = computeRowCost({
    model: "claude-3-5-sonnet", source: "claude",
    input_tokens: 1000, cached_input_tokens: 0, cache_creation_input_tokens: 0,
    output_tokens: 0, reasoning_output_tokens: 0,
  });
  assert.ok(Math.abs(Number(day.total_cost_usd) - expectedDay) < 1e-9,
    `day cost ${day.total_cost_usd} != ${expectedDay}`);
});

test("hourly window regression: a trae-cn row on the neighbouring day must not 500 the other day", async () => {
  const { owner, device } = await seed(instance);
  await insertHourly(instance, owner, device, "2026-12-20T04:00:00Z", { input: 1000, observed: 1000 });
  const first = await instance.request("tokentracker-account-hourly", undefined, owner,
    { day: "2026-12-20", tz: "UTC" });
  assert.equal(first.response.status, 200, JSON.stringify(first.data));
  await insertHourly(instance, owner, device, "2026-12-21T04:00:00Z", { input: 1000, observed: 0 });
  const second = await instance.request("tokentracker-account-hourly", undefined, owner,
    { day: "2026-12-20", tz: "UTC" });
  assert.equal(second.response.status, 200, JSON.stringify(second.data));
  const cost = second.data.data.reduce((sum, row) => sum + Number(row.total_cost_usd), 0);
  const expected = reference([pricedRowAt("2026-12-20T04:00:00Z", { input: 1000, observed: 1000 })]);
  assert.ok(Math.abs(cost - expected) < 1e-6, `hourly ${cost} != ${expected} (neighbouring day adds nothing)`);
});

test("two-tier community fallback: empty evidence folds kimi-k3.1-pro consistently across all account endpoints & leaderboard profile", async () => {
  const owner = await instance.user();
  const device = await issueDevice(instance, owner, "no-evidence-trae-cn");
  const dates = { from: "2026-12-20", to: "2026-12-22" };
  // Both NULL (legacy/missing) and 0 (unmeasured) cache_observed_input_tokens must fold at 90%.
  await instance.db.query(
    `INSERT INTO public.tokentracker_hourly
     (user_id,device_id,hour_start,source,model,input_tokens,cached_input_tokens,
      cache_creation_input_tokens,output_tokens,reasoning_output_tokens,total_tokens,
      billable_total_tokens,conversations,total_cost_usd,cache_observed_input_tokens,credits,cost_cny)
     VALUES ($1,$2,'2026-12-21T02:00:00Z','trae-cn','kimi-k3.1-pro',1000000,0,0,100000,0,1100000,1100000,1,0,NULL,0,0),
            ($1,$2,'2026-12-22T02:00:00Z','trae-cn','kimi-k3.1-pro',1000000,0,0,100000,0,1100000,1100000,1,0,0,0,0)`,
    [owner, device],
  );
  __setTraeFoldStateForTest({ byModel: {}, recognizedRate: 0, edition: "trae-cn" });
  const expected = reference([
    { source: "trae-cn", model: "kimi-k3.1-pro", hour_start: "2026-12-21T02:00:00Z", input_tokens: 1_000_000, cached_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 100_000, reasoning_output_tokens: 0, cache_observed_input_tokens: null },
    { source: "trae-cn", model: "kimi-k3.1-pro", hour_start: "2026-12-22T02:00:00Z", input_tokens: 1_000_000, cached_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 100_000, reasoning_output_tokens: 0, cache_observed_input_tokens: 0 },
  ]);
  const ceiling = 2 * ((1_000_000 * 2 + 100_000 * 10) / 1_000_000);
  assert.ok(expected < ceiling * 0.5, `expected ${expected} must be folded well below ceiling ${ceiling}`);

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
    if (slug === "tokentracker-account-model-breakdown") {
      const m = res.data.sources[0].models[0];
      assert.equal(m.cache_observed_hit_rate, null);
      assert.equal(m.cache_status, "estimated");
      assert.equal(m.cost_basis, "equivalent_folded");
    }
  }
  await instance.db.query(
    `INSERT INTO public.tokentracker_user_settings (user_id,leaderboard_public) VALUES ($1,true)
     ON CONFLICT (user_id) DO UPDATE SET leaderboard_public=true`, [owner]);
  // The seeded hours are fixed calendar dates; freeze the handler clock inside
  // that month so the monthly profile window does not follow the wall clock.
  let profile;
  mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-22T12:00:00Z") });
  try {
    profile = await instance.request("tokentracker-leaderboard-profile", undefined, undefined,
      { period: "month", user_id: owner });
  } finally {
    mock.timers.reset();
  }
  assert.equal(profile.response.status, 200, JSON.stringify(profile.data));
  assert.ok(Math.abs(Number(profile.data.totals.estimated_cost_usd) - expected) < 1e-6,
    `leaderboard profile: ${profile.data.totals.estimated_cost_usd} != ${expected}`);

  // When evidence is present for the model, model-breakdown emits cache_observed_hit_rate.
  await instance.db.query(
    `INSERT INTO public.tokentracker_account_trae_evidence (user_id,edition,model,hits,volume)
     VALUES ($1,'trae-cn','kimi-k3.1-pro',952,1000)
     ON CONFLICT (user_id,edition,model) DO UPDATE SET hits=EXCLUDED.hits, volume=EXCLUDED.volume`,
    [owner],
  );
  const mbWithEvidence = await instance.request("tokentracker-account-model-breakdown", undefined, owner, dates);
  assert.equal(mbWithEvidence.response.status, 200, JSON.stringify(mbWithEvidence.data));
  assert.equal(mbWithEvidence.data.sources[0].models[0].cache_observed_hit_rate, 95.2);
});
