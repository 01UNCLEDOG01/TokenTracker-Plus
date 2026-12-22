// W6-CLOSE (C01-C05): real archive mechanism + real edge handler isolation tests.
// Uses actual 20261005120000_cloud-usage-archive.sql prepare/commit/repair/erase
// alongside step 48 and actual refresh/account/profile edge handlers.
const test = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { fixture } = require("./helpers/self-host-fixture.cjs");
const { computeRowCost, foldTraeRowCost, __setTraeFoldStateForTest } = require("../src/lib/local-api");

const MAX_UUID = "ffffffff-ffff-4fff-8fff-ffffffffffff";
const MIN_UUID = "00000000-0000-4000-8000-000000000000";

function utcDayOffset(days) {
  const d = new Date();
  d.setUTCHours(0, 0, 0, 0);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

async function issueUserInShard(instance, targetLowPrefix, name) {
  // Mint users until one lands in target high/low UUID half ('0'..'7' vs '8'..'f').
  for (let i = 0; i < 64; i += 1) {
    const owner = await instance.user();
    const firstNibble = parseInt(owner[0], 16);
    const inLowHalf = firstNibble < 8;
    if (inLowHalf === targetLowPrefix) {
      const res = await instance.request("tokentracker-device-token-issue", {
        device_name: name, platform: "test", machine_id: randomUUID(),
      }, owner);
      assert.equal(res.response.status, 200, JSON.stringify(res.data));
      return { owner, device: res.data.device_id };
    }
  }
  throw new Error("Could not sample user UUID in target shard");
}

async function addDevice(instance, owner, name, createdAtIso = null) {
  const res = await instance.request("tokentracker-device-token-issue", {
    device_name: name, platform: "test", machine_id: randomUUID(),
  }, owner);
  assert.equal(res.response.status, 200, JSON.stringify(res.data));
  if (createdAtIso) {
    await instance.db.query("UPDATE public.tokentracker_devices SET created_at=$1 WHERE id=$2", [createdAtIso, res.data.device_id]);
  }
  return res.data.device_id;
}

async function insertHourly(instance, owner, device, {
  day, hour = "12:00", source = "trae-cn", model = "deepseek-v4.1-flash",
  input = 1000000, cacheWrite = 0, observed = 0, reported = 0,
} = {}) {
  const total = input + cacheWrite;
  await instance.db.query(`INSERT INTO public.tokentracker_hourly
    (user_id,device_id,hour_start,source,model,input_tokens,cached_input_tokens,
     cache_creation_input_tokens,output_tokens,reasoning_output_tokens,total_tokens,
     billable_total_tokens,conversations,total_cost_usd,cache_observed_input_tokens,credits,cost_cny)
    VALUES ($1,$2,$3,$4,$5,$6,0,$7,0,0,$8,$8,1,$9,$10,0,0)
    ON CONFLICT (user_id,device_id,hour_start,source,model,official_space_hash) DO UPDATE SET
      input_tokens=EXCLUDED.input_tokens, cached_input_tokens=EXCLUDED.cached_input_tokens,
      cache_creation_input_tokens=EXCLUDED.cache_creation_input_tokens,
      output_tokens=EXCLUDED.output_tokens, reasoning_output_tokens=EXCLUDED.reasoning_output_tokens,
      total_tokens=EXCLUDED.total_tokens, billable_total_tokens=EXCLUDED.billable_total_tokens,
      total_cost_usd=EXCLUDED.total_cost_usd, cache_observed_input_tokens=EXCLUDED.cache_observed_input_tokens`,
  [owner, device, `${day}T${hour}:00Z`, source, model, input, cacheWrite, total, reported, observed]);
}

async function setPublicAndEvidence(instance, owner, hits = 900) {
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

async function seedRollupRange(instance, fromDay, throughDay) {
  await instance.db.query(`INSERT INTO public.tokentracker_leaderboard_rollup_meta_v2
    (id,through,repair_from,rebuilt_at) VALUES (1,$1::timestamptz,$2::date,now())
    ON CONFLICT (id) DO UPDATE SET through=EXCLUDED.through, repair_from=EXCLUDED.repair_from`,
  [`${throughDay}T00:00:00Z`, fromDay]);
  await instance.db.query("SELECT public.leaderboard_rollup_daily_replace_v2($1::timestamptz,$2::timestamptz)",
    [`${fromDay}T00:00:00Z`, `${throughDay}T00:00:00Z`]);
}

async function archiveDay(instance, userId, deviceId, day) {
  const prep = (await instance.db.query("SELECT public.cloud_prepare_usage_archive($1,$2,$3::date) AS g", [userId, deviceId, day])).rows[0].g;
  if (!prep) return null;
  return (await instance.db.query("SELECT public.cloud_commit_usage_archive($1) AS r", [prep])).rows[0].r;
}

async function refresh(instance, period = "total") {
  return instance.request(
    "tokentracker-leaderboard-refresh",
    { period, force_refresh: true },
    instance.env.INSFORGE_SERVICE_ROLE_KEY,
  );
}

async function snapMap(instance, owner, period = "total") {
  const rows = (await instance.db.query(
    "SELECT device_id,total_tokens,estimated_cost_usd,cursor_tokens,agent2api_tokens,trae_cn_tokens,qoder_tokens FROM public.tokentracker_leaderboard_snapshots WHERE period=$1 AND user_id=$2 ORDER BY device_id",
    [period, owner],
  )).rows;
  return new Map(rows.map((r) => [r.device_id, r]));
}

test("C01/C02 A-F,H / C05: real cold archive preserves canonical, owner, overlap guards, refresh/account/profile parity & p_to < through", async () => {
  const instance = await fixture({ withArchive: true });
  try {
    await instance.installRefreshSchema();
    const a = await issueUserInShard(instance, true, "cold-owner-1");
    const dev2 = await addDevice(instance, a.owner, "cold-dev-2", "2026-06-01T00:00:00Z");
    await instance.db.query("UPDATE public.tokentracker_devices SET created_at='2026-01-01T00:00:00Z' WHERE id=$1", [a.device]);
    const b = await issueUserInShard(instance, false, "other-shard-user");

    await setPublicAndEvidence(instance, a.owner, 900);
    await setPublicAndEvidence(instance, b.owner, 900);

    const dOld1 = utcDayOffset(-120);
    const dOld2 = utcDayOffset(-119);
    const dTail = utcDayOffset(0);

    // Cold day 1 (dOld1):
    // - dev1: old trae at 02:00 overlapped by trae-cn at 02:30 (must be dropped!), cursor (500k -> dev1 owns cursor!), antigravity at 05:30 (400k), grok reported ($1.25 on 1M)
    await insertHourly(instance, a.owner, a.device, { day: dOld1, hour: "02:30", source: "trae-cn", model: "deepseek-v4.1-flash", input: 1000000, observed: 0 });
    await insertHourly(instance, a.owner, a.device, { day: dOld1, hour: "02:00", source: "trae", model: "deepseek-v4.1-flash", input: 999999, observed: 0 });
    await insertHourly(instance, a.owner, a.device, { day: dOld1, hour: "04:00", source: "cursor", model: "composer-2", input: 500000 });
    await insertHourly(instance, a.owner, a.device, { day: dOld1, hour: "05:30", source: "antigravity", model: "claude-opus-4-6", input: 400000 });
    await insertHourly(instance, a.owner, a.device, { day: dOld1, hour: "06:00", source: "grok", model: "grok-4", input: 1000000, reported: 1.25 });

    // - dev2: old trae (non-overlapped, 1M measured), cursor duplicate (500k -> collapsed), agent2api at 05:00 overlapped by antigravity at 05:30 (must be dropped!), unique agent2api (300k -> dev2 is gateway_owner!), grok unreported (1M)
    await insertHourly(instance, a.owner, dev2, { day: dOld1, hour: "08:00", source: "trae", model: "deepseek-v4.1-flash", input: 1000000, observed: 1000000 });
    await insertHourly(instance, a.owner, dev2, { day: dOld1, hour: "04:00", source: "cursor", model: "composer-2", input: 500000 });
    await insertHourly(instance, a.owner, dev2, { day: dOld1, hour: "05:00", source: "agent2api", model: "claude-opus-4-6", input: 888888 });
    await insertHourly(instance, a.owner, dev2, { day: dOld1, hour: "09:00", source: "agent2api", model: "gpt-6", input: 300000 });
    await insertHourly(instance, a.owner, dev2, { day: dOld1, hour: "10:00", source: "grok", model: "grok-4", input: 1000000, reported: 0 });

    // Cold day 2 (dOld2): pure cold history for C05 p_to < through & C02-H check
    await insertHourly(instance, a.owner, dev2, { day: dOld2, hour: "03:00", source: "cline", model: "gpt-6", input: 200000, reported: 0.75 });

    // Other shard user B on dOld1
    await insertHourly(instance, b.owner, b.device, { day: dOld1, hour: "02:00", source: "trae-cn", model: "deepseek-v4.1-flash", input: 700000, observed: 0 });

    // Live tail (dTail = today): cursor on dev2 only in hot window (must still attribute to cold dev1!)
    await insertHourly(instance, a.owner, dev2, { day: dTail, hour: "01:00", source: "trae-cn", model: "deepseek-v4.1-flash", input: 600000, observed: 0 });
    await insertHourly(instance, a.owner, dev2, { day: dTail, hour: "02:00", source: "cursor", model: "composer-2", input: 100000 });

    await seedRollupRange(instance, dOld1, dTail);

    // A. Pre-archive baseline across refresh (week/month/total), account summary, model breakdown, leaderboard profile.
    assert.equal((await refresh(instance, "week")).response.status, 200);
    assert.equal((await refresh(instance, "month")).response.status, 200);
    assert.equal((await refresh(instance, "total")).response.status, 200);
    const preTotalSnaps = await snapMap(instance, a.owner, "total");
    const preWeekSnaps = await snapMap(instance, a.owner, "week");
    const preSummaryAllRes = await instance.request("tokentracker-account-summary", undefined, a.owner, { from: dOld1, to: dTail, tz: "UTC" });
    assert.equal(preSummaryAllRes.response.status, 200, JSON.stringify(preSummaryAllRes.data));
    const preSummaryAll = preSummaryAllRes.data;
    const preSummaryColdOnlyRes = await instance.request("tokentracker-account-summary", undefined, a.owner, { from: dOld1, to: dOld2, tz: "UTC" });
    assert.equal(preSummaryColdOnlyRes.response.status, 200, JSON.stringify(preSummaryColdOnlyRes.data));
    const preSummaryColdOnly = preSummaryColdOnlyRes.data;
    const preBreakdownRes = await instance.request("tokentracker-account-model-breakdown", undefined, a.owner, { from: dOld1, to: dTail, tz: "UTC" });
    assert.equal(preBreakdownRes.response.status, 200, JSON.stringify(preBreakdownRes.data));
    const preBreakdown = preBreakdownRes.data;
    const preProfileRes = await instance.request("tokentracker-leaderboard-profile", undefined, undefined, { period: "total", user_id: a.owner });
    assert.equal(preProfileRes.response.status, 200, JSON.stringify(preProfileRes.data));
    const preProfile = preProfileRes.data;
    const preDedup = (await instance.db.query("SELECT * FROM public.leaderboard_hourly_dedup_v2($1,$2) WHERE user_id=$3 ORDER BY source,model,hour_start", [`${dOld1}T00:00:00Z`, `${dTail}T00:00:00Z`, a.owner])).rows;
    const preCutShard = (await instance.db.query("SELECT public.leaderboard_usage_grouped_total_shard($1,$2,$3) AS j", [`${dOld2}T00:00:00Z`, MIN_UUID, "80000000-0000-4000-8000-000000000000"])).rows[0].j;

    // Cursor belongs to older dev1 (500k + 100k = 600k); gateway belongs to dev2 (300k); overlaps dropped.
    // Expected: 1M(trae-cn dOld1) + 500k(cursor dOld1) + 400k(antigravity dOld1) + 1M(grok dOld1)
    //   + 1M(trae dOld1) + 300k(agent2api dOld1) + 1M(grok dOld1) + 200k(cline dOld2)
    //   + 600k(trae-cn dTail) + 100k(cursor dTail) = 6,100,000.
    assert.equal(Number(preTotalSnaps.get("").total_tokens), 6100000);
    assert.equal(Number(preTotalSnaps.get(a.device).cursor_tokens), 600000);
    assert.equal(Number(preTotalSnaps.get(dev2).cursor_tokens), 0);
    assert.equal(Number(preTotalSnaps.get(dev2).agent2api_tokens), 300000);

    // B. Execute REAL cold archive on dOld1 & dOld2 for user A & user B.
    await archiveDay(instance, a.owner, a.device, dOld1);
    await archiveDay(instance, a.owner, dev2, dOld1);
    await archiveDay(instance, a.owner, dev2, dOld2);
    await archiveDay(instance, b.owner, b.device, dOld1);

    const remainingHotOld = (await instance.db.query(
      "SELECT count(*)::int AS n FROM public.tokentracker_hourly WHERE hour_start < $1::timestamptz",
      [`${dTail}T00:00:00Z`],
    )).rows[0].n;
    assert.equal(remainingHotOld, 0, "all archived closed days must leave zero hot rows");

    const archivePayloadRows = (await instance.db.query(
      "SELECT COALESCE(SUM(g.row_count),0)::int AS n FROM public.tokentracker_usage_archive_manifest m JOIN public.tokentracker_usage_archive_generations g ON g.id=m.generation_id WHERE g.status='committed' AND g.payload IS NOT NULL AND md5(g.payload::text)=g.checksum",
    )).rows[0].n;
    assert.ok(archivePayloadRows >= 11, "committed archive payloads and checksums must be intact");

    // Invalidate historical pricing meta and rebuild to prove C02: valid archive rebuilds cleanly as 'complete'.
    await instance.db.query("SELECT public.leaderboard_pricing_daily_invalidate_v1($1::date,$2::date)", [dOld1, utcDayOffset(-118)]);
    const rebuildRes = (await instance.db.query("SELECT public.leaderboard_pricing_daily_rebuild_v1($1::date,$2::date) AS r", [dOld1, utcDayOffset(-118)])).rows[0].r;
    assert.equal(rebuildRes.incomplete_days, 0, JSON.stringify(rebuildRes));
    const metaOld = (await instance.db.query(
      "SELECT coverage_status FROM public.tokentracker_leaderboard_pricing_meta_v1 WHERE day IN ($1,$2) ORDER BY day",
      [dOld1, dOld2],
    )).rows;
    assert.deepEqual(metaOld.map((r) => r.coverage_status), ["complete", "complete"]);

    // C & D & H: Re-run week/month/total refresh, account-summary (both all & pure-cold dOld1..dOld2), model-breakdown, leaderboard-profile, dedup_v2 & p_to < through.
    assert.equal((await refresh(instance, "week")).response.status, 200);
    assert.equal((await refresh(instance, "month")).response.status, 200);
    assert.equal((await refresh(instance, "total")).response.status, 200);

    const postTotalSnaps = await snapMap(instance, a.owner, "total");
    const postWeekSnaps = await snapMap(instance, a.owner, "week");
    for (const devKey of ["", a.device, dev2]) {
      assert.equal(Number(postTotalSnaps.get(devKey).total_tokens), Number(preTotalSnaps.get(devKey).total_tokens));
      assert.equal(Number(postTotalSnaps.get(devKey).estimated_cost_usd), Number(preTotalSnaps.get(devKey).estimated_cost_usd));
      assert.equal(Number(postTotalSnaps.get(devKey).cursor_tokens), Number(preTotalSnaps.get(devKey).cursor_tokens));
      assert.equal(Number(postTotalSnaps.get(devKey).agent2api_tokens), Number(preTotalSnaps.get(devKey).agent2api_tokens));
    }
    assert.equal(Number(postWeekSnaps.get(a.device).cursor_tokens), Number(preWeekSnaps.get(a.device).cursor_tokens));

    // Delete cache so account endpoints prove real SQL execution on cold truth.
    await instance.db.query("DELETE FROM public.tokentracker_account_usage_cache WHERE split_part(cache_key,chr(31),2)=$1", [a.owner]);
    const postSummaryAllRes = await instance.request("tokentracker-account-summary", undefined, a.owner, { from: dOld1, to: dTail, tz: "UTC" });
    assert.equal(postSummaryAllRes.response.status, 200, JSON.stringify(postSummaryAllRes.data));
    const postSummaryAll = postSummaryAllRes.data;
    const postSummaryColdOnlyRes = await instance.request("tokentracker-account-summary", undefined, a.owner, { from: dOld1, to: dOld2, tz: "UTC" });
    assert.equal(postSummaryColdOnlyRes.response.status, 200, JSON.stringify(postSummaryColdOnlyRes.data));
    const postSummaryColdOnly = postSummaryColdOnlyRes.data;
    const postBreakdownRes = await instance.request("tokentracker-account-model-breakdown", undefined, a.owner, { from: dOld1, to: dTail, tz: "UTC" });
    assert.equal(postBreakdownRes.response.status, 200, JSON.stringify(postBreakdownRes.data));
    const postBreakdown = postBreakdownRes.data;
    const postProfileRes = await instance.request("tokentracker-leaderboard-profile", undefined, undefined, { period: "total", user_id: a.owner });
    assert.equal(postProfileRes.response.status, 200, JSON.stringify(postProfileRes.data));
    const postProfile = postProfileRes.data;
    const postDedup = (await instance.db.query("SELECT * FROM public.leaderboard_hourly_dedup_v2($1,$2) WHERE user_id=$3 ORDER BY source,model,hour_start", [`${dOld1}T00:00:00Z`, `${dTail}T00:00:00Z`, a.owner])).rows;
    const postCutShard = (await instance.db.query("SELECT public.leaderboard_usage_grouped_total_shard($1,$2,$3) AS j", [`${dOld2}T00:00:00Z`, MIN_UUID, "80000000-0000-4000-8000-000000000000"])).rows[0].j;

    assert.equal(postSummaryAll.totals.total_tokens, preSummaryAll.totals.total_tokens);
    assert.ok(Math.abs(postSummaryAll.totals.total_cost_usd - preSummaryAll.totals.total_cost_usd) < 1e-4);
    assert.equal(postSummaryColdOnly.totals.total_tokens, preSummaryColdOnly.totals.total_tokens, "C02-H pure cold window must match");
    assert.ok(Math.abs(postSummaryColdOnly.totals.total_cost_usd - preSummaryColdOnly.totals.total_cost_usd) < 1e-4);
    const breakdownTotalTokens = (res) => (res.sources || []).reduce((s, x) => s + Number(x.totals.total_tokens || 0), 0);
    const breakdownTotalCost = (res) => (res.sources || []).reduce((s, x) => s + Number(x.totals.total_cost_usd || 0), 0);
    assert.equal(breakdownTotalTokens(postBreakdown), breakdownTotalTokens(preBreakdown));
    assert.equal(breakdownTotalTokens(postBreakdown), 6100000);
    assert.ok(Math.abs(breakdownTotalCost(postBreakdown) - breakdownTotalCost(preBreakdown)) < 1e-4);
    assert.deepEqual(postBreakdown.sources, preBreakdown.sources, "model breakdown per source & model must match pre-archive");
    assert.equal(postProfile.totals.total_tokens, preProfile.totals.total_tokens);
    assert.ok(Math.abs(postProfile.totals.estimated_cost_usd - preProfile.totals.estimated_cost_usd) < 1e-4);
    assert.deepEqual(postDedup, preDedup, "leaderboard_hourly_dedup_v2 must match pre-archive");
    assert.deepEqual(postCutShard, preCutShard, "C05 p_to < through total shard on cold history must match pre-archive");

    // F. Overlap with same/older revision between hot and cold must NOT duplicate!
    await instance.db.query(`INSERT INTO public.tokentracker_hourly
      (user_id,device_id,hour_start,source,model,input_tokens,cached_input_tokens,
       cache_creation_input_tokens,output_tokens,reasoning_output_tokens,total_tokens,
       billable_total_tokens,conversations,total_cost_usd,cache_observed_input_tokens)
      VALUES ($1,$2,$3,'trae-cn','deepseek-v4.1-flash',1000000,0,0,0,0,1000000,1000000,1,0,0)`,
    [a.owner, a.device, `${dOld1}T02:30:00Z`]);
    assert.equal((await refresh(instance, "total")).response.status, 200);
    assert.equal(Number((await snapMap(instance, a.owner, "total")).get("").total_tokens), 6100000, "C02-F hot/cold overlap must not double count");

    // E. Late upload on archived day + legitimate downward revision -> latest revision wins cleanly & rollup stays in sync!
    await insertHourly(instance, a.owner, a.device, { day: dOld1, hour: "14:00", source: "codex", model: "gpt-6", input: 200000 });
    await insertHourly(instance, a.owner, a.device, { day: dOld1, hour: "02:30", source: "trae-cn", model: "deepseek-v4.1-flash", input: 400000, observed: 400000 });
    assert.equal((await refresh(instance, "total")).response.status, 200);
    // Old 1,000,000 revised down to 400,000 (-600,000) + late 200,000 = 5,700,000!
    assert.equal(Number((await snapMap(instance, a.owner, "total")).get("").total_tokens), 5700000);
    const metaRevised = (await instance.db.query("SELECT coverage_status FROM public.tokentracker_leaderboard_pricing_meta_v1 WHERE day=$1", [dOld1])).rows[0];
    assert.equal(metaRevised.coverage_status, "complete", "C03 downward revision must NOT mark complete day incomplete");

    // Check shard isolation: corrupting user B's archive (other shard!) does NOT affect reading user A's shard!
    await instance.db.query("UPDATE public.tokentracker_usage_archive_generations SET checksum='broken-other-shard' WHERE user_id=$1", [b.owner]);
    const shardARows = (await instance.db.query(
      "SELECT COALESCE(SUM(total_tokens),0)::bigint AS t FROM public.leaderboard_canonical_hourly($1,$2,$3,$4)",
      [`${dOld1}T00:00:00Z`, `${dTail}T00:00:00Z`, MIN_UUID, "80000000-0000-4000-8000-000000000000"],
    )).rows[0].t;
    // Closed historical range [dOld1, dTail) excludes dTail (600k + 100k): 5,700,000 - 700,000 = 5,000,000!
    assert.equal(Number(shardARows), 5000000, "C01 shard query must not touch other shard's archives");
  } finally {
    await instance.close();
  }
});

test("C02-G: corrupted archive payload or checksum rejects incomplete publish and preserves prior snapshots", async () => {
  const instance = await fixture({ withArchive: true });
  try {
    await instance.installRefreshSchema();
    const a = await issueUserInShard(instance, true, "corrupt-arch");
    await setPublicAndEvidence(instance, a.owner, 900);
    const dOld = utcDayOffset(-120);
    const dTail = utcDayOffset(0);

    await insertHourly(instance, a.owner, a.device, { day: dOld, hour: "02:00", source: "trae-cn", model: "deepseek-v4.1-flash", input: 1000000, observed: 0 });
    await seedRollupRange(instance, dOld, dTail);
    await archiveDay(instance, a.owner, a.device, dOld);

    assert.equal((await refresh(instance, "total")).response.status, 200);
    const beforeSnaps = await snapMap(instance, a.owner, "total");
    const beforePricingCount = (await instance.db.query("SELECT count(*)::int AS n FROM public.tokentracker_leaderboard_pricing_daily_v1 WHERE day=$1", [dOld])).rows[0].n;
    assert.equal(beforePricingCount, 1);

    // 1) Corrupt checksum after pricing_daily_v1 was already built 'complete'.
    const orig = (await instance.db.query("SELECT id, checksum, payload FROM public.tokentracker_usage_archive_generations WHERE user_id=$1 AND status='committed'", [a.owner])).rows[0];
    await instance.db.query("UPDATE public.tokentracker_usage_archive_generations SET checksum='tampered' WHERE id=$1", [orig.id]);

    const blockedRefresh = await refresh(instance, "total");
    assert.equal(blockedRefresh.response.status, 500);
    assert.match(JSON.stringify(blockedRefresh.data), /archive integrity|coverage gap/);
    assert.deepEqual(await snapMap(instance, a.owner, "total"), beforeSnaps, "prior snapshot must be preserved");

    const blockedRebuild = (await instance.db.query("SELECT public.leaderboard_pricing_daily_rebuild_v1($1::date,$2::date) AS r", [dOld, utcDayOffset(-119)])).rows[0].r;
    assert.equal(blockedRebuild.incomplete_days, 1);
    assert.equal((await instance.db.query("SELECT count(*)::int AS n FROM public.tokentracker_leaderboard_pricing_daily_v1 WHERE day=$1 AND coverage_status='complete'", [dOld])).rows[0].n, 1, "C03 incomplete rebuild must preserve complete daily rows");

    // Account summary & leaderboard profile also refuse corrupted cold archive.
    await instance.db.query("DELETE FROM public.tokentracker_account_usage_cache");
    const accFail = await instance.request("tokentracker-account-summary", undefined, a.owner, { from: dOld, to: dTail, tz: "UTC" });
    assert.equal(accFail.response.status, 500);
    const profFail = await instance.request("tokentracker-leaderboard-profile", undefined, undefined, { period: "total", user_id: a.owner });
    assert.equal(profFail.response.status, 500);

    // 2) Restore checksum, then clear payload = NULL -> still fails closed!
    await instance.db.query("UPDATE public.tokentracker_usage_archive_generations SET checksum=$2, payload=NULL WHERE id=$1", [orig.id, orig.checksum]);
    const nullPayloadRefresh = await refresh(instance, "total");
    assert.equal(nullPayloadRefresh.response.status, 500);
    assert.deepEqual(await snapMap(instance, a.owner, "total"), beforeSnaps);
  } finally {
    await instance.close();
  }
});

test("C03: missing-data evidence survives rollup replace AND cloud_erase_user_usage removes pricing history safely without affecting other users", async () => {
  const instance = await fixture({ withArchive: true });
  try {
    await instance.installRefreshSchema();
    const u1 = await issueUserInShard(instance, true, "erase-target");
    const u2 = await issueUserInShard(instance, true, "survivor-user");
    await setPublicAndEvidence(instance, u1.owner, 900);
    await setPublicAndEvidence(instance, u2.owner, 900);

    const dOld = utcDayOffset(-120);
    const dLoss = utcDayOffset(-3);
    const dTail = utcDayOffset(0);

    await insertHourly(instance, u1.owner, u1.device, { day: dOld, hour: "02:00", input: 1000000 });
    await insertHourly(instance, u2.owner, u2.device, { day: dOld, hour: "03:00", input: 2000000 });
    await insertHourly(instance, u2.owner, u2.device, { day: dLoss, hour: "04:00", input: 1500000 });
    await seedRollupRange(instance, dOld, dTail);
    await archiveDay(instance, u1.owner, u1.device, dOld);
    await archiveDay(instance, u2.owner, u2.device, dOld);

    assert.equal((await refresh(instance, "total")).response.status, 200);

    // Part A: real user erasure via cloud_erase_user_usage(op, u1, u1)
    const op = randomUUID();
    const eraseRes = (await instance.db.query("SELECT public.cloud_erase_user_usage($1,$2,$3) AS r", [op, u1.owner, u1.owner])).rows[0].r;
    assert.equal(eraseRes.auth_preserved, true);
    assert.ok(Number(eraseRes.deleted_pricing_daily_rows) >= 1);
    assert.equal((await instance.db.query("SELECT public.cloud_erase_user_usage($1,$2,$3) AS r", [op, u1.owner, u1.owner])).rows[0].r.replayed, true);

    assert.equal((await instance.db.query("SELECT count(*)::int AS n FROM public.tokentracker_leaderboard_pricing_daily_v1 WHERE user_id=$1", [u1.owner])).rows[0].n, 0);
    assert.equal((await instance.db.query("SELECT count(*)::int AS n FROM public.tokentracker_leaderboard_rollup_daily_v2 WHERE user_id=$1", [u1.owner])).rows[0].n, 0);
    assert.equal((await instance.db.query("SELECT count(*)::int AS n FROM public.tokentracker_leaderboard_rollup_total_v2 WHERE user_id=$1", [u1.owner])).rows[0].n, 0);
    assert.equal((await instance.db.query("SELECT count(*)::int AS n FROM public.tokentracker_leaderboard_snapshots WHERE user_id=$1", [u1.owner])).rows[0].n, 0);
    assert.equal((await instance.db.query("SELECT count(*)::int AS n FROM public.tokentracker_usage_archive_manifest WHERE user_id=$1", [u1.owner])).rows[0].n, 0);
    assert.equal((await instance.db.query("SELECT count(*)::int AS n FROM public.tokentracker_account_trae_evidence WHERE user_id=$1", [u1.owner])).rows[0].n, 0);

    // Survivor user u2 refreshes cleanly & retains exact 3,500,000 tokens!
    assert.equal((await refresh(instance, "total")).response.status, 200);
    const u2Snaps = await snapMap(instance, u2.owner, "total");
    assert.equal(Number(u2Snaps.get("").total_tokens), 3500000);
    assert.equal((await snapMap(instance, u1.owner, "total")).size, 0);

    // Part B: raw DELETE on dLoss simulates data loss -> rollup_daily_replace_v2 MUST NOT flatten evidence!
    await instance.db.query("DELETE FROM public.tokentracker_hourly WHERE user_id=$1 AND hour_start >= $2::timestamptz AND hour_start < ($2::date + 1)::timestamptz", [u2.owner, dLoss]);
    const rbLoss = (await instance.db.query("SELECT public.leaderboard_pricing_daily_rebuild_v1($1::date,$2::date) AS r", [dLoss, utcDayOffset(-2)])).rows[0].r;
    assert.equal(rbLoss.incomplete_days, 1);

    // Run legacy rollup replace & advance -> MUST NOT wipe 1,500,000 loss evidence or promote meta!
    await instance.db.query("SELECT public.leaderboard_rollup_daily_replace_v2($1::timestamptz,($1::date + 1)::timestamptz)", [dLoss]);
    const retainedRollup = (await instance.db.query("SELECT COALESCE(SUM(total_tokens),0)::bigint AS t FROM public.tokentracker_leaderboard_rollup_daily_v2 WHERE day=$1 AND user_id=$2", [dLoss, u2.owner])).rows[0].t;
    assert.equal(Number(retainedRollup), 1500000, "C03 rollup replace must not flatten raw data loss evidence");
    const stillIncomplete = (await instance.db.query("SELECT public.leaderboard_pricing_daily_rebuild_v1($1::date,$2::date) AS r", [dLoss, utcDayOffset(-2)])).rows[0].r;
    assert.equal(stillIncomplete.incomplete_days, 1);
  } finally {
    await instance.close();
  }
});

test("C04: authoritative reported cost (grok/cline/qoder) enforces bidirectional coverage across history + tail and fails closed on missing/partial/extra components", async () => {
  const instance = await fixture({ withArchive: true });
  try {
    await instance.installRefreshSchema();
    const u = await issueUserInShard(instance, true, "reported-gate");
    await setPublicAndEvidence(instance, u.owner, 900);

    const dHist = utcDayOffset(-120);
    const dTail = utcDayOffset(0);
    // Mixed historical + live reported & unreported across grok/cline/qoder.
    await insertHourly(instance, u.owner, u.device, { day: dHist, hour: "02:00", source: "grok", model: "grok-4", input: 1000000, reported: 1.50 });
    await insertHourly(instance, u.owner, u.device, { day: dHist, hour: "03:00", source: "grok", model: "grok-4", input: 1000000, reported: 0 });
    await insertHourly(instance, u.owner, u.device, { day: dTail, hour: "04:00", source: "cline", model: "gpt-6", input: 500000, reported: 0.90 });
    await insertHourly(instance, u.owner, u.device, { day: dTail, hour: "05:00", source: "qoder", model: "gpt-6", input: 500000, reported: 0 });
    await seedRollupRange(instance, dHist, dTail);
    await archiveDay(instance, u.owner, u.device, dHist);

    assert.equal((await refresh(instance, "total")).response.status, 200);
    const before = await snapMap(instance, u.owner, "total");
    const expectedCost = 1.50
      + computeRowCost({ source: "grok", model: "grok-4", hour_start: `${dHist}T03:00:00Z`, input_tokens: 1000000, cached_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0 })
      + 0.90
      + computeRowCost({ source: "qoder", model: "gpt-6", hour_start: `${dTail}T05:00:00Z`, input_tokens: 500000, cached_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0 });
    assert.ok(Math.abs(Number(before.get("").estimated_cost_usd) - expectedCost) < 0.01);
    assert.ok(Math.abs(Number(before.get(u.device).estimated_cost_usd) - expectedCost) < 0.01);

    // 1) Missing reportedEntry for qoder under persistent read skew (epoch drifts across all attempts):
    //    MUST fail closed (409 read_version_consistency) & preserve snapshots!
    instance.control.clear();
    let c04Tick = 0;
    instance.control.mutate({
      rpc: "leaderboard_usage_compact_total_shard",
      call: null,
      once: false,
      apply: async (db, { request }) => {
        if (String(request?.body?.p_user_from || "").toLowerCase() !== "e0000000-0000-0000-0000-000000000000") return;
        c04Tick += 1;
        if (c04Tick % 2 === 1) {
          await db.query("DELETE FROM public.tokentracker_hourly WHERE user_id=$1 AND source='qoder'", [u.owner]);
        } else {
          await insertHourly(instance, u.owner, u.device, { day: dTail, hour: "05:00", source: "qoder", model: "gpt-6", input: 500000, reported: 0 });
        }
      },
    });
    const missingRep = await refresh(instance, "total");
    assert.equal(missingRep.response.status, 409);
    assert.equal(missingRep.data.stage, "read_version_consistency");
    assert.deepEqual(await snapMap(instance, u.owner, "total"), before);

    // Ensure qoder row is restored and clear invalidation via refresh.
    instance.control.clear();
    await instance.db.query("DELETE FROM public.tokentracker_hourly WHERE user_id=$1 AND source='qoder'", [u.owner]);
    await insertHourly(instance, u.owner, u.device, { day: dTail, hour: "05:00", source: "qoder", model: "gpt-6", input: 500000, reported: 0 });
    assert.equal((await refresh(instance, "total")).response.status, 200);

    // 2) Partial mismatch: same (cline, gpt-6) entry exists with positive reported_cost_usd,
    //    but an unreported cline row alternates AFTER main aggregate across retries -> fail closed & preserve!
    instance.control.clear();
    let clineTick = 0;
    instance.control.mutate({
      rpc: "leaderboard_usage_compact_total_shard",
      call: null,
      once: false,
      apply: async (db, { request }) => {
        if (String(request?.body?.p_user_from || "").toLowerCase() !== "e0000000-0000-0000-0000-000000000000") return;
        clineTick += 1;
        if (clineTick % 2 === 1) {
          await db.query(`INSERT INTO public.tokentracker_hourly
            (user_id,device_id,hour_start,source,model,input_tokens,cached_input_tokens,
             cache_creation_input_tokens,output_tokens,reasoning_output_tokens,total_tokens,
             billable_total_tokens,conversations,total_cost_usd,cache_observed_input_tokens)
            VALUES ($1,$2,$3,'cline','gpt-6',250000,0,0,0,0,250000,250000,1,0,0)`,
          [u.owner, u.device, `${dTail}T06:00:00Z`]);
        } else {
          await db.query("DELETE FROM public.tokentracker_hourly WHERE user_id=$1 AND hour_start=$2", [u.owner, `${dTail}T06:00:00Z`]);
        }
      },
    });
    const partialRep = await refresh(instance, "total");
    assert.equal(partialRep.response.status, 409);
    assert.equal(partialRep.data.stage, "read_version_consistency");
    assert.deepEqual(await snapMap(instance, u.owner, "total"), before);
    instance.control.clear();
    await instance.db.query("DELETE FROM public.tokentracker_hourly WHERE user_id=$1 AND hour_start=$2", [u.owner, `${dTail}T06:00:00Z`]);
    assert.equal((await refresh(instance, "total")).response.status, 200);

    // 3) Device gate: persistent skew between reported costs & device gate fails closed & preserves!
    instance.control.clear();
    let devTick = 0;
    instance.control.mutate({
      rpc: "leaderboard_reported_cost_components",
      call: null,
      once: false,
      apply: async (db, { request }) => {
        if (String(request?.body?.p_user_from || "").toLowerCase() !== "e0000000-0000-0000-0000-000000000000") return;
        devTick += 1;
        if (devTick % 2 === 1) {
          await db.query("DELETE FROM public.tokentracker_hourly WHERE user_id=$1 AND source='qoder'", [u.owner]);
        } else {
          await insertHourly(instance, u.owner, u.device, { day: dTail, hour: "05:00", source: "qoder", model: "gpt-6", input: 500000, reported: 0 });
        }
      },
    });
    const deviceGateFail = await refresh(instance, "total");
    assert.equal(deviceGateFail.response.status, 409);
    assert.equal(deviceGateFail.data.stage, "read_version_consistency");
    assert.deepEqual(await snapMap(instance, u.owner, "total"), before);
    instance.control.clear();
    await instance.db.query("DELETE FROM public.tokentracker_hourly WHERE user_id=$1 AND source='qoder'", [u.owner]);
    await insertHourly(instance, u.owner, u.device, { day: dTail, hour: "05:00", source: "qoder", model: "gpt-6", input: 500000, reported: 0 });
    assert.equal((await refresh(instance, "total")).response.status, 200);

    // 4) Account-summary & leaderboard-profile fail closed when account_reported_cost_components fails or mismatches.
    instance.control.clear();
    instance.control.fail({ rpc: "account_reported_cost_components", status: 500 });
    const accOutage = await instance.request("tokentracker-account-summary", undefined, u.owner, { from: dHist, to: dTail, tz: "UTC" });
    assert.equal(accOutage.response.status, 500);

    let accTick = 0;
    instance.control.clear();
    instance.control.mutate({
      rpc: "account_summary_wire",
      call: null,
      once: false,
      apply: async (db) => {
        accTick += 1;
        if (accTick % 2 === 1) {
          await db.query("DELETE FROM public.tokentracker_hourly WHERE user_id=$1 AND source='qoder'", [u.owner]);
        } else {
          await insertHourly(instance, u.owner, u.device, { day: dTail, hour: "05:00", source: "qoder", model: "gpt-6", input: 500000, reported: 0 });
        }
      },
    });
    const accMismatch = await instance.request("tokentracker-account-summary", undefined, u.owner, { from: dHist, to: dTail, tz: "Asia/Shanghai" });
    assert.equal(accMismatch.response.status, 500);

    // Reverse mismatch on profile (persistent mutation across retries -> fail closed 500).
    await instance.db.query("DELETE FROM public.tokentracker_hourly WHERE user_id=$1 AND source='qoder'", [u.owner]);
    await insertHourly(instance, u.owner, u.device, { day: dTail, hour: "05:00", source: "qoder", model: "gpt-6", input: 500000, reported: 0 });
    await setPublicAndEvidence(instance, u.owner, 900);
    let profTick = 0;
    instance.control.clear();
    instance.control.mutate({
      rpc: "account_usage_grouped_cached",
      call: null,
      once: false,
      apply: async (db) => {
        profTick += 1;
        if (profTick % 2 === 1) {
          await db.query("INSERT INTO public.tokentracker_hourly (user_id,device_id,hour_start,source,model,input_tokens,cached_input_tokens,cache_creation_input_tokens,output_tokens,reasoning_output_tokens,total_tokens,billable_total_tokens,conversations,total_cost_usd,cache_observed_input_tokens) VALUES ($1,$2,$3,'cline','gpt-6',123456,0,0,0,0,123456,123456,1,0.12,0)", [u.owner, u.device, `${dTail}T07:00:00Z`]);
        } else {
          await db.query("DELETE FROM public.tokentracker_hourly WHERE user_id=$1 AND hour_start=$2 AND source='cline'", [u.owner, `${dTail}T07:00:00Z`]);
        }
      },
    });
    const profMismatch = await instance.request("tokentracker-leaderboard-profile", undefined, u.owner, { period: "total", user_id: u.owner, tz: "Asia/Tokyo" });
    assert.equal(profMismatch.response.status, 500);
  } finally {
    await instance.close();
  }
});
