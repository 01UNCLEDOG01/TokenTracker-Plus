// 2026-12-13: the leaderboard's trae-cn account branch used to read only
// tokentracker_account_session_states, which covers session-identified traffic
// (335 rows / 21.5亿 tokens) and dropped most of the hourly history
// (2,373 rows / 121.2亿). The board under-reported TRAE CN by ~99.6亿.
//
// This test installs the real manifest (including step 38) and asserts the
// account branch reads hourly rows and keeps the MAX dedup for multi-device
// repeats.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { fixture } = require("./helpers/self-host-fixture.cjs");

const ROOT = path.resolve(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");
const migration = read("migrations/20261213160000_leaderboard-trae-cn-hourly-source.sql");
const hosted = read("supabase/migrations/20261213160000_leaderboard_trae_cn_hourly_source.sql");
const manifest = read("scripts/self-host/manifest.cjs");
const refreshEdge = read("dashboard/edge-patches/tokentracker-leaderboard-refresh.ts");

let instance;
test.before(async () => { instance = await fixture(); });
test.after(async () => { await instance?.close(); });

test("step 38 is installable and the hosted migration mirrors it", () => {
  assert.match(manifest, /38-leaderboard-trae-cn-hourly-source/);
  assert.match(manifest, /20261213160000_leaderboard-trae-cn-hourly-source\.sql/);
  for (const [label, sql] of [["self-host", migration], ["hosted", hosted]]) {
    assert.match(sql, /AND h\.source = 'trae-cn'/, `${label} must read trae-cn from hourly`);
    assert.ok(!/FROM tokentracker_account_session_states s\s+WHERE[\s\S]{0,120}source = 'trae-cn'/.test(sql),
      `${label} must not aggregate trae-cn from session states`);
    assert.match(sql, /DISTINCT ON \(h\.user_id, h\.source, h\.model, h\.hour_start\)/);
  }
  // TRAE CN bills in credits; repricing 121亿 tokens at API list rates added
  // ~$6.5k of imaginary spend, so the USD estimate must skip this source.
  assert.match(refreshEdge, /row\.source === "trae-cn" \? 0 : computeRowCost\(row\)/);
});

test("trae-cn account rows come from complete hourly history and still dedup multi-device repeats", async () => {
  const owner = await instance.user();
  const issue = async (name) => (await instance.request("tokentracker-device-token-issue", {
    device_name: name, platform: "test", machine_id: randomUUID(),
  }, owner)).data.device_id;
  const first = await issue("TRAE host A");
  const second = await issue("TRAE host B");

  const insert = `INSERT INTO public.tokentracker_hourly
    (user_id, device_id, hour_start, source, model, input_tokens, cached_input_tokens,
     cache_creation_input_tokens, output_tokens, reasoning_output_tokens, total_tokens,
     billable_total_tokens, conversations, total_cost_usd)
    VALUES ($1,$2,$3,'trae-cn','Kimi-K2.7-Code',1000,0,0,0,0,1000,1000,1,0)`;
  await instance.db.query(insert, [owner, first, "2026-08-01T00:00:00Z"]);
  await instance.db.query(insert, [owner, second, "2026-08-01T00:00:00Z"]);

  const result = await instance.db.query(
    `SELECT sum(total_tokens)::bigint AS n FROM public.leaderboard_hourly_dedup_v2('2026-01-01','2027-01-01')`,
  );
  // 两台设备同一 (user, hour, model) 只取最大行 -> 1000，而不是 2000。
  assert.equal(String(result.rows[0].n), "1000");
});
