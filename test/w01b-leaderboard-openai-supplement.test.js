// TT-OAI-V5 R3 W01-B (P0): account leaderboard row vs device rows — OpenAI
// supplement money.
//
// Observed 2026-12-21 (snapshot generated_at 13:23:05Z, account 779f97f0…):
//   account row $9,439.58 vs device sum $15,308.31 + $10,183.36 = $25,491.67
//   difference $16,052.09 == the 35-row OpenAI supplement total.
//
// Root cause: the account rollup RPCs (leaderboard_usage_grouped /
// leaderboard_usage_grouped_total_shard) never project total_cost_usd, so the
// compact wire's money slot is null for account rows; computeRowCost() prices
// `source = 'openai'` only from that money and the sentinel model "OpenAI" has
// no rate-table entry → $0. The device path
// (leaderboard_usage_compact_by_device) carries the money and was correct.
//
// Fix: leaderboard_reported_cost_components folds `openai` beside the
// authoritative sources (grok/cline/qoder) and the refresh edge prices
// supplement rows from that component on the account path — never fail-closed.
//
// Covers: static wiring of both generated copies + SQL contract + real refresh
// handler E2E (migration applied to the isolated database, real edge handler
// run) asserting account-level / device-level cost consistency.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const { randomUUID } = require("node:crypto");
const { fixture } = require("./helpers/self-host-fixture.cjs");

const ROOT = path.resolve(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

const MIGRATION = "migrations/20261221170000_leaderboard-reported-cost-openai.sql";
const STEP_ID = "54-leaderboard-reported-cost-openai";

function utcDayOffset(days) {
  const d = new Date();
  d.setUTCHours(0, 0, 0, 0);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

async function addDevice(instance, owner, name) {
  const res = await instance.request("tokentracker-device-token-issue", {
    device_name: name, platform: "test", machine_id: randomUUID(),
  }, owner);
  assert.equal(res.response.status, 200, JSON.stringify(res.data));
  return res.data.device_id;
}

async function insertHourly(instance, owner, device, {
  day, hour = "12:00", source, model, input = 1000000, cost = 0,
}) {
  await instance.db.query(`INSERT INTO public.tokentracker_hourly
    (user_id,device_id,hour_start,source,model,input_tokens,cached_input_tokens,
     cache_creation_input_tokens,output_tokens,reasoning_output_tokens,total_tokens,
     billable_total_tokens,conversations,total_cost_usd,cache_observed_input_tokens,credits,cost_cny)
    VALUES ($1,$2,$3,$4,$5,$6,0,0,0,0,$6,$6,1,$7,0,0,0)
    ON CONFLICT (user_id,device_id,hour_start,source,model,official_space_hash) DO UPDATE SET
      input_tokens=EXCLUDED.input_tokens, total_tokens=EXCLUDED.total_tokens,
      billable_total_tokens=EXCLUDED.billable_total_tokens, total_cost_usd=EXCLUDED.total_cost_usd`,
  [owner, device, `${day}T${hour}:00Z`, source, model, input, cost]);
}

async function seedRollupRange(instance, fromDay, throughDay) {
  await instance.db.query(`INSERT INTO public.tokentracker_leaderboard_rollup_meta_v2
    (id,through,repair_from,rebuilt_at) VALUES (1,$1::timestamptz,$2::date,now())
    ON CONFLICT (id) DO UPDATE SET through=EXCLUDED.through, repair_from=EXCLUDED.repair_from`,
  [`${throughDay}T00:00:00Z`, fromDay]);
  await instance.db.query("SELECT public.leaderboard_rollup_daily_replace_v2($1::timestamptz,$2::timestamptz)",
    [`${fromDay}T00:00:00Z`, `${throughDay}T00:00:00Z`]);
}

async function refresh(instance, period = "total") {
  return instance.request(
    "tokentracker-leaderboard-refresh",
    { period, force_refresh: true },
    instance.env.INSFORGE_SERVICE_ROLE_KEY,
  );
}

// ── Static contract ─────────────────────────────────────────────────────────

test("step 54 is installed by the self-host manifest and carries the openai supplement source", () => {
  const manifest = read("scripts/self-host/manifest.cjs");
  assert.match(manifest, /54-leaderboard-reported-cost-openai/);
  const sql = read(MIGRATION);
  assert.match(sql, /ARRAY\['grok', 'cline', 'qoder', 'openai'\]/);
  assert.match(sql, /REVOKE ALL ON FUNCTION public\.leaderboard_reported_cost_components/);
  assert.match(sql, /GRANT EXECUTE ON FUNCTION public\.leaderboard_reported_cost_components[\s\S]*TO service_role, project_admin/);
  assert.match(sql, /NOTIFY pgrst, 'reload schema'/);
});

test("both generated copies of the refresh edge carry the W01-B wiring", () => {
  for (const rel of [
    "dashboard/edge-patches/tokentracker-leaderboard-refresh.ts",
    "supabase/functions/tokentracker-leaderboard-refresh/index.ts",
  ]) {
    const src = read(rel);
    // The supplement set exists beside the authoritative gate set and stays out of it.
    assert.match(src, /const SUPPLEMENT_COST_SOURCES = new Set\(\["openai"\]\)/, `${rel}: supplement set`);
    const auth = src.match(/const SOURCES_WITH_AUTHORITATIVE_COST = new Set\(\[([^\]]*)\]\)/);
    assert.ok(auth, `${rel}: authoritative set`);
    assert.doesNotMatch(auth[1], /openai/, `${rel}: openai must not join the fail-closed gate set`);
    // Account loop prices supplement rows from the reported component.
    assert.match(src, /const supplement = SUPPLEMENT_COST_SOURCES\.has\(sourceLower\)/, `${rel}: account loop`);
    assert.match(src, /\(authoritative \|\| supplement\) && reportedEntry/, `${rel}: reported money branch`);
    // Both gate loops skip supplement rows so the widened SQL function cannot 500 the refresh.
    const skips = src.match(/if \(SUPPLEMENT_COST_SOURCES\.has\(String\(entry\.source \|\| ""\)\.toLowerCase\(\)\)\) continue;/g) || [];
    assert.equal(skips.length, 2, `${rel}: account + device reported-gate loops must skip supplement rows`);
  }
});

// ── Real SQL + real refresh handler E2E ─────────────────────────────────────

test("W01-B E2E: the account leaderboard row carries the OpenAI supplement money its devices carry", async () => {
  const instance = await fixture();
  try {
    await instance.installRefreshSchema();
    // The hosted/self-host install path applies the new step after the
    // refresh schema; run the exact migration text in the isolated database.
    await instance.db.exec(read(MIGRATION));

    const owner = await instance.user();
    const win = await addDevice(instance, owner, "w01b-win");
    const mac = await addDevice(instance, owner, "w01b-mac");
    await instance.db.query(
      "INSERT INTO public.tokentracker_user_settings (user_id,leaderboard_public) VALUES ($1,true) ON CONFLICT (user_id) DO UPDATE SET leaderboard_public=true",
      [owner],
    );

    const d1 = utcDayOffset(-2);
    const d2 = utcDayOffset(-1);
    const dToday = utcDayOffset(0);

    // OpenAI official-supplement rows: carried money lives in total_cost_usd only.
    await insertHourly(instance, owner, win, { day: d1, hour: "01:00", source: "openai", model: "OpenAI", input: 100000, cost: 7.25 });
    await insertHourly(instance, owner, win, { day: d1, hour: "02:00", source: "openai", model: "OpenAI", input: 50000, cost: 1.25 });
    await insertHourly(instance, owner, win, { day: d2, hour: "03:00", source: "openai", model: "OpenAI", input: 5000, cost: 0 });
    await insertHourly(instance, owner, mac, { day: d1, hour: "04:00", source: "openai", model: "OpenAI", input: 60000, cost: 4 });
    // A regular priced row on the account path to prove the rest is unchanged.
    await insertHourly(instance, owner, win, { day: d1, hour: "05:00", source: "claude", model: "claude-sonnet-4-5", input: 1000000, cost: 0 });

    await seedRollupRange(instance, d1, dToday);
    const rebuild = (await instance.db.query("SELECT public.leaderboard_pricing_daily_rebuild_v1($1::date,$2::date) AS r", [d1, dToday])).rows[0].r;
    assert.equal(rebuild.incomplete_days, 0, JSON.stringify(rebuild));

    const res = await refresh(instance, "total");
    assert.equal(res.response.status, 200, JSON.stringify(res.data));

    const snaps = (await instance.db.query(
      "SELECT device_id,total_tokens,estimated_cost_usd FROM public.tokentracker_leaderboard_snapshots WHERE period='total' AND user_id=$1 ORDER BY device_id",
      [owner],
    )).rows;
    const account = snaps.find((row) => row.device_id === "");
    const devWin = snaps.find((row) => row.device_id === win);
    const devMac = snaps.find((row) => row.device_id === mac);
    assert.ok(account && devWin && devMac, `expected account + 2 device rows, got ${JSON.stringify(snaps)}`);

    const supplement = 7.25 + 1.25 + 4; // zero-money day contributes nothing
    // Tokens were never lost (the account row already summed its devices); only the money was.
    assert.equal(Number(devWin.total_tokens) + Number(devMac.total_tokens), Number(account.total_tokens));
    assert.equal(Number(account.total_tokens), 155000 + 60000 + 1000000);

    const accountCost = Number(account.estimated_cost_usd);
    const deviceSum = Number(devWin.estimated_cost_usd) + Number(devMac.estimated_cost_usd);
    assert.ok(Math.abs(accountCost - deviceSum) < 1e-6,
      `account cost ${accountCost} must equal device sum ${deviceSum} (snapshot ${JSON.stringify(snaps)})`);

    // Both device rows carry their own supplement money...
    const regularCost = accountCost - supplement; // the regular priced claude row on the shared path
    assert.ok(regularCost > 0, `account row must include the regular priced row (cost ${accountCost})`);
    const macSupplement = 4;
    assert.ok(Math.abs(Number(devMac.estimated_cost_usd) - macSupplement) < 1e-6,
      `Mac device row should carry its $4 supplement, got ${devMac.estimated_cost_usd}`);
    assert.ok(Math.abs(Number(devWin.estimated_cost_usd) - (supplement - macSupplement + regularCost)) < 1e-6,
      `Windows device row should carry its $8.50 supplement + regular $${regularCost}, got ${devWin.estimated_cost_usd}`);
    // ...and the account row includes the full supplement on top of the regular priced row.
    assert.ok(accountCost >= supplement, `account row must carry the whole supplement (cost ${accountCost})`);
  } finally {
    await instance.close();
  }
});