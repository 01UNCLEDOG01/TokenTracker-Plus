// TT-LB-02 W4-R: old (step 38) vs new (step 39) real-function parity.
//
// Both databases install the full manifest; the old one then replays step 37
// and step 38 bodies to restore the pre-W4 v2/device functions. The same
// synthetic rows are inserted into both.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { platform } = require("./helpers/self-host-fixture.cjs");
const { install } = require("../scripts/self-host/install.cjs");

const ROOT = path.resolve(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

let oldDb;
let newDb;

test.before(async () => {
  oldDb = await platform();
  newDb = await platform();
  await install(oldDb);
  await install(newDb);
  // Restore the pre-W4 function bodies on the old database.
  await oldDb.exec(read("migrations/20261213120000_leaderboard-account-first.sql"));
  await oldDb.exec(read("migrations/20261213160000_leaderboard-trae-cn-hourly-source.sql"));
});
test.after(async () => {
  await oldDb?.close();
  await newDb?.close();
});

async function seed(db, rows) {
  const user = randomUUID();
  await db.query(`INSERT INTO auth.users(id) VALUES ($1)`, [user]);
  const devices = [];
  for (const name of ["A", "B"]) {
    const id = randomUUID();
    await db.query(`INSERT INTO public.tokentracker_devices(id,user_id,device_name,platform) VALUES ($1,$2,$3,'test')`,
      [id, user, name]);
    devices.push(id);
  }
  for (const r of rows) {
    await db.query(`INSERT INTO public.tokentracker_hourly
      (user_id,device_id,hour_start,source,model,input_tokens,cached_input_tokens,
       cache_creation_input_tokens,output_tokens,reasoning_output_tokens,total_tokens,
       billable_total_tokens,conversations,total_cost_usd)
      VALUES ($1,$2,$3,$4,$5,$6,0,0,0,0,$6,$6,$7,0)`,
    [user, devices[r.device], r.hour || "2026-08-01T00:00:00Z", r.source, r.model, r.tokens, r.conversations ?? 1]);
  }
  return { user, devices };
}

async function v2Sum(db, user) {
  const r = await db.query(
    `SELECT COALESCE(sum(total_tokens),0)::bigint AS n FROM public.leaderboard_hourly_dedup_v2('2026-01-01','2027-01-01') WHERE user_id=$1`,
    [user],
  );
  return String(r.rows[0].n);
}

async function deviceSum(db, user) {
  const r = await db.query(`SELECT public.leaderboard_usage_compact_by_device('2026-01-01','2027-01-01') AS p`);
  const p = r.rows[0].p;
  return String((p.rows || [])
    .filter((row) => p.user_ids[row[0]] === user)
    .reduce((sum, row) => sum + Number(row[6] || 0), 0));
}

test("R04-1: independent TRAE CN 1000+600 is 1000 old vs 1600 new", async () => {
  const rows = [
    { device: 0, source: "trae-cn", model: "glm-5.2", tokens: 1000 },
    { device: 1, source: "trae-cn", model: "glm-5.2", tokens: 600 },
  ];
  const oldSeed = await seed(oldDb, rows);
  const newSeed = await seed(newDb, rows);
  assert.equal(await v2Sum(oldDb, oldSeed.user), "1000");
  assert.equal(await v2Sum(newDb, newSeed.user), "1600");
});

test("R04-2: TRAE CN device row is missing old, attributed new", async () => {
  const rows = [{ device: 0, source: "trae-cn", model: "glm-5.2", tokens: 1000 }];
  const oldSeed = await seed(oldDb, rows);
  const newSeed = await seed(newDb, rows);
  assert.equal(await deviceSum(oldDb, oldSeed.user), "0");
  assert.equal(await deviceSum(newDb, newSeed.user), "1000");
});

test("R04-3: Agent2API + Antigravity overlap is 2000 old vs 1000 new", async () => {
  const rows = [
    { device: 0, source: "agent2api", model: "claude-4-sonnet", tokens: 1000 },
    { device: 0, source: "antigravity", model: "Claude-4-Sonnet", tokens: 1000 },
  ];
  const oldSeed = await seed(oldDb, rows);
  const newSeed = await seed(newDb, rows);
  assert.equal(await v2Sum(oldDb, oldSeed.user), "2000");
  assert.equal(await v2Sum(newDb, newSeed.user), "1000");
});

test("R04-4: Cursor 1000+1500 same bucket is MAX 1500 old vs owner-only 1000 new", async () => {
  const rows = [
    { device: 0, source: "cursor", model: "auto", tokens: 1000 },
    { device: 1, source: "cursor", model: "auto", tokens: 1500 },
  ];
  const oldSeed = await seed(oldDb, rows);
  const newSeed = await seed(newDb, rows);
  assert.equal(await v2Sum(oldDb, oldSeed.user), "1500");
  assert.equal(await v2Sum(newDb, newSeed.user), "1000");
});

test("R04-5: identical Agent2API tuple on two devices is 2000 old vs 1000 new", async () => {
  const rows = [
    { device: 0, source: "agent2api", model: "gpt-6", tokens: 1000, conversations: 2 },
    { device: 1, source: "agent2api", model: "gpt-6", tokens: 1000, conversations: 2 },
  ];
  const oldSeed = await seed(oldDb, rows);
  const newSeed = await seed(newDb, rows);
  assert.equal(await v2Sum(oldDb, oldSeed.user), "2000");
  assert.equal(await v2Sum(newDb, newSeed.user), "1000");
});
