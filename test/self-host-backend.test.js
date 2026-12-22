const test=require("node:test");
const assert=require("node:assert/strict");
const {randomUUID}=require("node:crypto");
const {platform,fixture}=require("./helpers/self-host-fixture.cjs");
const {install,buildSql,buildMigrationSql}=require("../scripts/self-host/install.cjs");
const {steps}=require("../scripts/self-host/manifest.cjs");
const fs=require("node:fs/promises");
const path=require("node:path");
const os=require("node:os");
const {buildFunctions}=require("../scripts/self-host/build-functions.cjs");
let instance;
test.before(async()=>{instance=await fixture();});
test.after(async()=>{await instance?.close();});
const query=async(name,args)=>(await instance.db.query(`SELECT ${name}(${args.map((_,i)=>"$"+(i+1)).join(",")}) AS r`,args)).rows[0].r;
const issue=async(owner,name)=>{
  const result=await instance.request("tokentracker-device-token-issue",{device_name:name,platform:"test",machine_id:randomUUID()},owner);
  assert.equal(result.response.status,200,result.data.error);return result.data;
};
const row=tokens=>({hour_start:"2026-10-01T12:00:00Z",source:"codex",model:"gpt-6",input_tokens:tokens,
  output_tokens:0,cached_input_tokens:0,cache_creation_input_tokens:0,reasoning_output_tokens:0,total_tokens:tokens,
  billable_total_tokens:tokens,total_cost_usd:0,conversation_count:1});
const upload=async(token,rows)=>instance.request("tokentracker-ingest",{buckets:rows},token);

test("clean self-host installation is repeatable and preserves real usage and identities",async()=>{
  assert.equal((await instance.db.query("SELECT count(*)::int n FROM tokentracker_self_host_installations")).rows[0].n,steps().length);
  const owner=await instance.user();const device=await issue(owner,"Preserved host");
  assert.equal((await upload(device.token,[row(100)])).response.status,200);
  await install(instance.db);
  assert.equal((await instance.db.query("SELECT sum(total_tokens)::int n FROM tokentracker_hourly WHERE user_id=$1",[owner])).rows[0].n,100);
  assert.equal((await instance.db.query("SELECT id FROM tokentracker_devices WHERE user_id=$1",[owner])).rows[0].id,device.device_id);
});

test("self-hosted access is explicitly free without orders, trials, device quotas, or hosted history windows",async()=>{
  const owner=await instance.user();
  const state=await query("cloud_membership",[owner,"live"]);
  assert.equal(state.status,"self_hosted");assert.equal(state.phase,"active");
  assert.equal(state.can_upload_cloud,true);assert.equal(state.can_read_cloud,true);
  assert.equal(state.machine_limit,null);assert.equal(state.hourly_history_days,null);assert.equal(state.trial_available,false);
  assert.equal((await query("cloud_account_access",[owner,"live","hourly"])).available_from,null);
  for(let i=0;i<7;i++)assert.equal((await issue(owner,"Free host "+i)).membership.status,"self_hosted");
  assert.equal((await query("cloud_list_machines",[owner,"live",null])).machine_count,7);
  await assert.rejects(query("cloud_start_trial",[owner,"live"]),/free.*trial/);
  await assert.rejects(query("cloud_membership",[randomUUID(),"live"]),/account does not exist/);
  // The free installation carries no commerce schema at all.
  const commerce=(await instance.db.query(`SELECT count(*)::int n FROM pg_class WHERE relname IN
    ('tokentracker_cloud_catalog','tokentracker_cloud_orders','tokentracker_cloud_payments',
     'tokentracker_cloud_subscriptions','tokentracker_cloud_events')`)).rows[0].n;
  assert.equal(commerce,0);
});

test("two signed-in devices upload through actual SDK HTTP and private account reads remain isolated",async()=>{
  const owner=await instance.user();const stranger=await instance.user();
  const first=await issue(owner,"Laptop");const second=await issue(owner,"Workstation");
  for(const [device,tokens]of [[first,120],[second,80]]) {
    const result=await upload(device.token,[row(tokens)]);assert.equal(result.response.status,200,result.data.error);
    assert.equal(result.data.upload_scope,"cloud");assert.equal(result.data.membership.status,"self_hosted");
  }
  assert.equal((await upload(first.token,[row(120)])).response.status,200);
  const summary=await instance.request("tokentracker-account-summary?from=2026-10-01&to=2026-10-01&tz=UTC",undefined,owner);
  assert.equal(summary.response.status,200,summary.data.error);
  assert.equal(summary.data.totals.total_tokens,200);
  const foreign=await instance.request("tokentracker-account-summary?from=2026-10-01&to=2026-10-01&tz=UTC&user_id="+owner,undefined,stranger);
  assert.equal(foreign.response.status,200);assert.equal(foreign.data.totals.total_tokens,0);
  const devices=await instance.request("tokentracker-account-devices?from=2026-10-01&to=2026-10-01",undefined,stranger);
  assert.equal(devices.response.status,200);assert.deepEqual(devices.data.devices,[]);
});

test("self-host account model breakdown survives the worker text response transport with gzip accepted",async()=>{
  const owner=await instance.user();const device=await issue(owner,"Text transport");
  const rows=Array.from({length:80},(_,i)=>({...row(100+i),model:"unpriced-model-"+i}));
  assert.equal((await upload(device.token,rows)).response.status,200);
  const response=await fetch(instance.base+"/functions/tokentracker-account-model-breakdown?from=2026-10-01&to=2026-10-01&tz=UTC",{
    headers:{Authorization:"Bearer "+instance.token(owner),"Accept-Encoding":"gzip"},
  });
  assert.equal(response.status,200);
  assert.equal(response.headers.get("Content-Encoding"),null);
  const body=await response.text();
  assert.ok(Buffer.byteLength(body)>=1024);
  assert.equal(JSON.parse(body).sources[0].models.length,80);
});

test("self-host installation cascades registered account deletion through machine aliases",async()=>{
  const owner=await instance.user();await issue(owner,"Deleted account");
  await instance.db.query("DELETE FROM auth.users WHERE id=$1",[owner]);
  for(const table of ["tokentracker_cloud_machines","tokentracker_cloud_machine_aliases"])
    assert.equal((await instance.db.query(`SELECT count(*)::int n FROM ${table} WHERE user_id=$1`,[owner])).rows[0].n,0);
  await install(instance.db);
});

test("free self-host policy does not bypass signatures, expiry, token revocation, or account RLS",async()=>{
  const owner=await instance.user();const device=await issue(owner,"Auth boundary");
  const forged=instance.token(owner).slice(0,-3)+"xxx";
  assert.equal((await instance.request("tokentracker-account-summary?from=2026-10-01&to=2026-10-01",undefined,forged)).response.status,401);
  assert.equal((await instance.request("tokentracker-account-summary?from=2026-10-01&to=2026-10-01",undefined,instance.token(owner,"authenticated",1))).response.status,401);
  assert.equal((await upload("unknown-token",[row(100)])).response.status,401);
  const permissions=(await instance.db.query(`SELECT
    has_table_privilege('anon','tokentracker_hourly','SELECT') AS anon_read,
    has_table_privilege('authenticated','tokentracker_hourly','SELECT') AS user_read,
    has_function_privilege('authenticated','cloud_ingest_usage(text,text,jsonb,jsonb,text)','EXECUTE') AS direct_upload,
    has_function_privilege('authenticated','account_summary_wire(uuid,uuid,timestamptz,timestamptz,text,integer,text,text)','EXECUTE') AS direct_private_read`)).rows[0];
  assert.deepEqual(permissions,{anon_read:false,user_read:false,direct_upload:false,direct_private_read:false});
  await instance.db.transaction(async tx=>{await tx.exec("SET LOCAL ROLE authenticated");
    await assert.rejects(tx.query("SELECT * FROM tokentracker_hourly"),/permission denied/);
  }).catch(error=>{if(!/transaction is aborted/.test(error.message))throw error;});
});

test("self-host device authorization points to its own dashboard and the device flow uses that instance",async()=>{
  const owner=await instance.user();
  const code=await instance.request("tokentracker-device-flow-authorize",{client_info:"Self-host CLI",machine_id:randomUUID()});
  assert.equal(code.response.status,200);assert.equal(code.data.verification_uri,"https://private.example.test/device");
  assert.equal(new URL(code.data.verification_uri_complete).origin,"https://private.example.test");
  const pending=await instance.request("tokentracker-device-flow-poll",{device_code:code.data.device_code});
  assert.equal(pending.response.status,200);assert.equal(pending.data.status,"pending");
  const granted=await instance.request("tokentracker-device-flow-grant",{user_code:code.data.user_code},owner);
  assert.equal(granted.response.status,200,granted.data.error);
  const polled=await instance.request("tokentracker-device-flow-poll",{device_code:code.data.device_code});
  assert.equal(polled.response.status,200,polled.data.error);assert.equal(polled.data.status,"approved");
  assert.equal((await upload(polled.data.device_token,[row(50)])).response.status,200);
});

test("private aggregation sees whole-row corrections, timezone buckets, and DeepSeek weekend tiers",async()=>{
  const owner=await instance.user();const device=await issue(owner,"Correctable host");
  await upload(device.token,[row(100)]);
  const args=[owner,null,"2026-10-01T00:00:00Z","2026-10-02T00:00:00Z","hour","Asia/Shanghai",null];
  assert.equal((await query("account_usage_grouped_cached",args))[0].total_tokens,100);
  await upload(device.token,[row(60)]);
  const corrected=await query("account_usage_grouped_cached",args);
  assert.equal(corrected[0].total_tokens,60);assert.equal(corrected[0].bucket,"2026-10-01T20:00:00");
  const weekend={...row(70),model:"deepseek-v4-pro",hour_start:"2026-10-03T02:00:00Z"};
  await upload(device.token,[weekend]);
  const tiers=await query("account_usage_grouped_cached",[owner,null,"2026-10-03T00:00:00Z","2026-10-04T00:00:00Z","day","UTC",null]);
  assert.equal(tiers[0].pricing_tier,"off_peak");
});

test("installer refuses incomplete platform roles, existing unregistered applications, checksum drift, and missing functions",async()=>{
  const unsupported=await platform();
  try {
    await unsupported.exec("REVOKE SELECT(id) ON auth.users FROM project_admin");
    await assert.rejects(install(unsupported),/server role must be able to verify/);
    assert.equal((await unsupported.query("SELECT to_regclass('tokentracker_self_host_installations') AS name")).rows[0].name,null);
  } finally {await unsupported.close();}
  const fresh=await platform();
  try {
    await fresh.exec("CREATE TABLE tokentracker_devices(id uuid)");
    await assert.rejects(install(fresh),/existing unregistered/);
    assert.equal((await fresh.query("SELECT to_regclass('tokentracker_self_host_installations') AS name")).rows[0].name,null);
  } finally {await fresh.close();}
  const before=await instance.db.query("SELECT checksum FROM tokentracker_self_host_installations WHERE step='01-private-baseline'");
  await instance.db.query("UPDATE tokentracker_self_host_installations SET checksum='changed' WHERE step='01-private-baseline'");
  await assert.rejects(install(instance.db),/Installed step has changed/);
  await instance.db.query("UPDATE tokentracker_self_host_installations SET checksum=$1 WHERE step='01-private-baseline'",[before.rows[0].checksum]);
  const isolated=await platform();
  try {
    await install(isolated);await isolated.exec("DROP FUNCTION cloud_account_access(uuid,text,text)");
    await assert.rejects(install(isolated),/Installed function is missing/);
  } finally {await isolated.close();}
});

test("installation and function manifests exclude production data repairs and merchant secrets",async()=>{
  // The fork keeps the leaderboard and the public profile on a private
  // instance, so those functions DO ship (the upstream 14-function list only
  // served private usage). What must never ship is anything that needs a
  // payment provider's merchant credentials, and no production data repair.
  const expected=["tokentracker-device-flow-authorize","tokentracker-device-flow-grant","tokentracker-device-flow-poll",
    "tokentracker-device-token-issue","tokentracker-device-rename","tokentracker-ingest",
    "tokentracker-account-summary","tokentracker-account-daily","tokentracker-account-hourly",
    "tokentracker-account-monthly","tokentracker-account-heatmap","tokentracker-account-model-breakdown",
    "tokentracker-account-devices",
    "tokentracker-leaderboard","tokentracker-leaderboard-profile","tokentracker-public-visibility",
    "tokentracker-profile-likes","tokentracker-telemetry","tokentracker-embed-svg","tokentracker-community-models",
    "tokentracker-badge-sync"];
  assert.deepEqual(instance.manifest.functions.map(f=>f.slug).sort(),[...expected].sort());
  assert.ok(!instance.manifest.functions.some(f=>/webhook|paddle|alipay|waffo|wechat/.test(f.slug)));
  assert.ok(!instance.manifest.serverSecrets.some(name=>/WAFFO|PADDLE|ALIPAY|WECHAT|MERCHANT/.test(name)));
  assert.ok(!buildSql().includes("ban-confirmed-leaderboard-manipulation"));
});

test("badge sync unions per-device achievements with earliest unlock timestamps",async()=>{
  // 成就跨设备并集 (站主 2026-11-13): each device computes locally and posts
  // its unlocked set; a read returns the merged wall — tier = highest observed,
  // unlock timestamp = earliest, and another account never sees this one.
  const owner=await instance.user();const stranger=await instance.user();
  const merged=await instance.request("tokentracker-badge-sync",undefined,owner);
  assert.equal(merged.response.status,200,merged.data.error);
  assert.deepEqual(merged.data.badges,[]);
  const pc=await instance.request("tokentracker-badge-sync",{device_id:"PC-20231215YOKN",badges:[
    {id:"real_money",achieved:{bronze:"2026-06-01T00:00:00Z",silver:"2026-08-01T00:00:00Z",gold:null,diamond:null}},
    {id:"code_cannon",achieved:{bronze:"2026-07-01T00:00:00Z",silver:null,gold:null,diamond:null}},
  ]},owner);
  assert.equal(pc.response.status,200,pc.data.error);
  assert.equal(pc.data.stored,2);
  const mac=await instance.request("tokentracker-badge-sync",{device_id:"Mac Mini M6",badges:[
    {id:"real_money",achieved:{bronze:"2026-05-01T00:00:00Z",silver:"2026-09-01T00:00:00Z",gold:"2026-11-01T00:00:00Z",diamond:null}},
    {id:"joycode_builder",achieved:{bronze:"2026-11-02T00:00:00Z",silver:null,gold:null,diamond:null}},
  ]},owner);
  assert.equal(mac.response.status,200,mac.data.error);
  const wall=await instance.request("tokentracker-badge-sync",undefined,owner);
  assert.equal(wall.response.status,200,wall.data.error);
  const byId=new Map(wall.data.badges.map(b=>[b.id,b]));
  const money=byId.get("real_money");
  assert.equal(money.tier,3,"highest tier across devices wins");
  assert.deepEqual(money.achieved,{bronze:"2026-05-01T00:00:00Z",silver:"2026-08-01T00:00:00Z",gold:"2026-11-01T00:00:00Z",diamond:null},"earliest unlock per tier wins");
  assert.equal(byId.get("code_cannon").tier,1);
  assert.equal(byId.get("joycode_builder").device_id,"Mac Mini M6");
  // Re-posting the same set is idempotent and never moves a timestamp forward.
  const again=await instance.request("tokentracker-badge-sync",{device_id:"PC-20231215YOKN",badges:[
    {id:"real_money",achieved:{bronze:"2026-07-01T00:00:00Z",silver:null,gold:null,diamond:null}},
  ]},owner);
  assert.equal(again.response.status,200);
  const after=await instance.request("tokentracker-badge-sync",undefined,owner);
  const moneyAfter=new Map(after.data.badges.map(b=>[b.id,b])).get("real_money");
  assert.equal(moneyAfter.achieved.bronze,"2026-05-01T00:00:00Z","earliest timestamp never moves forward");
  assert.equal(moneyAfter.achieved.silver,"2026-08-01T00:00:00Z");
  // Account isolation.
  const foreign=await instance.request("tokentracker-badge-sync",undefined,stranger);
  assert.deepEqual(foreign.data.badges,[]);
  // Badges are account data: no token, no read; forged ids are rejected.
  const anon=await instance.request("tokentracker-badge-sync",{badges:[{id:"real_money",achieved:{}}]});
  assert.equal(anon.response.status,401,anon.data.message);
  const forged=await instance.request("tokentracker-badge-sync",{badges:[{id:"../etc/passwd",achieved:{}}]},owner);
  assert.equal(forged.response.status,400);
  const badTime=await instance.request("tokentracker-badge-sync",{badges:[{id:"real_money",achieved:{bronze:"yesterday"}}]},owner);
  assert.equal(badTime.response.status,400);
});

test("badge sync stores per-tier earning values that follow the timestamp winner (挣到值 KI-084)",async()=>{
  // 挣到值 (站主 2026-11-14): each device uploads the live reading it saw when
  // a tier first unlocked; the stored value per tier belongs to that tier's
  // earliest-timestamp winner. An old client that unlocked earlier makes the
  // value UNKNOWN (null) — never another device's reading.
  const owner=await instance.user();
  const cols=(await instance.db.query("SELECT column_name FROM information_schema.columns WHERE table_name='tokentracker_account_badges'")).rows.map(r=>r.column_name);
  assert.ok(cols.includes("earned_values"),"migration step 21 must add earned_values");
  // PC earns bronze first (2026-06-01) and uploads its reading (132).
  const pc=await instance.request("tokentracker-badge-sync",{device_id:"PC-20231215YOKN",badges:[
    {id:"streak",achieved:{bronze:"2026-06-01T00:00:00Z",silver:null,gold:null,diamond:null},values:{bronze:132,silver:null,gold:null,diamond:null}},
  ]},owner);
  assert.equal(pc.response.status,200,pc.data.error);
  // mac earns bronze later (2026-07-01) with its own reading (99): the value
  // must stay 132 — the earliest unlock's device wins the value too.
  const mac=await instance.request("tokentracker-badge-sync",{device_id:"Mac Mini M6",badges:[
    {id:"streak",achieved:{bronze:"2026-07-01T00:00:00Z",silver:null,gold:null,diamond:null},values:{bronze:99,silver:null,gold:null,diamond:null}},
  ]},owner);
  assert.equal(mac.response.status,200);
  const wall=new Map((await instance.request("tokentracker-badge-sync",undefined,owner)).data.badges.map(b=>[b.id,b]));
  const money=wall.get("streak");
  assert.equal(money.achieved.bronze,"2026-06-01T00:00:00Z");
  assert.equal(money.earned_values.bronze,132,"the earliest unlock's device reading wins");
  // A tie (same timestamps, re-upload) keeps the already-stored value — an
  // identical re-post never erases anything.
  const tie=await instance.request("tokentracker-badge-sync",{device_id:"Mac Mini M6",badges:[
    {id:"streak",achieved:{bronze:"2026-06-01T00:00:00Z",silver:null,gold:null,diamond:null},values:{bronze:99,silver:null,gold:null,diamond:null}},
  ]},owner);
  assert.equal(tie.response.status,200);
  const afterTie=new Map((await instance.request("tokentracker-badge-sync",undefined,owner)).data.badges.map(b=>[b.id,b]));
  assert.equal(afterTie.get("streak").earned_values.bronze,132,"a tie must not overwrite the stored value");
  // An old client (no values field) that unlocked EARLIER makes the value
  // unknown rather than borrowing the newer device's reading.
  const legacy=await instance.request("tokentracker-badge-sync",{device_id:"Old-Client",badges:[
    {id:"streak",achieved:{bronze:"2026-05-01T00:00:00Z",silver:null,gold:null,diamond:null}},
  ]},owner);
  assert.equal(legacy.response.status,200);
  const afterLegacy=new Map((await instance.request("tokentracker-badge-sync",undefined,owner)).data.badges.map(b=>[b.id,b]));
  assert.equal(afterLegacy.get("streak").achieved.bronze,"2026-05-01T00:00:00Z");
  assert.equal(afterLegacy.get("streak").earned_values.bronze,null,"a winner without a value stays unknown");
  // Junk readings are rejected outright, not coerced.
  const negative=await instance.request("tokentracker-badge-sync",{badges:[
    {id:"streak",achieved:{bronze:"2026-06-01T00:00:00Z",silver:null,gold:null,diamond:null},values:{bronze:-1,silver:null,gold:null,diamond:null}},
  ]},owner);
  assert.equal(negative.response.status,400);
  const junk=await instance.request("tokentracker-badge-sync",{badges:[
    {id:"streak",achieved:{bronze:"2026-06-01T00:00:00Z",silver:null,gold:null,diamond:null},values:{bronze:"132",silver:null,gold:null,diamond:null}},
  ]},owner);
  assert.equal(junk.response.status,400);
});

test("heterogeneous bulk upserts keep every column (挣到值 bulk-upload regression)",async()=>{
  // The self-host PostgREST surface used to key INSERT/DO UPDATE columns off
  // rows[0] alone — a bulk upload whose FIRST row lacked `values` (only 11 of
  // 31 entries carried readings) stored 31 rows and silently dropped every
  // earned_values. Columns must union across rows; missing keys → NULL.
  const owner=await instance.user();
  const mixed=await instance.request("tokentracker-badge-sync",{device_id:"hetero-probe",badges:[
    {id:"hetero_a",achieved:{bronze:"2026-11-14T00:00:00Z",silver:null,gold:null,diamond:null}},
    {id:"hetero_b",achieved:{bronze:"2026-11-14T00:00:00Z",silver:null,gold:null,diamond:null},values:{bronze:77,silver:null,gold:null,diamond:null}},
  ]},owner);
  assert.equal(mixed.response.status,200,mixed.data.error);
  assert.equal(mixed.data.stored,2);
  const wall=new Map((await instance.request("tokentracker-badge-sync",undefined,owner)).data.badges.map(b=>[b.id,b]));
  assert.equal(wall.get("hetero_a").earned_values?.bronze ?? null,null,"first row without values stores nulls");
  assert.equal(wall.get("hetero_b").earned_values?.bronze,77,"second row's value must survive the shared column set");
});

test("leaderboard snapshots key on (user, device) so a multi-device account can publish one row per machine",async()=>{
  // Regression guard for the per-device split (11634a4): the writer inserts
  // device_id and relies on a (period, window, user, device) unique key. Without
  // both, a fresh installation's refresh either errors ("column s.device_id does
  // not exist") or the second device row collides with the legacy
  // UNIQUE (period, from_day, to_day, user_id).
  const cols=(await instance.db.query("SELECT column_name FROM information_schema.columns WHERE table_name='tokentracker_leaderboard_snapshots'")).rows.map(r=>r.column_name);
  assert.ok(cols.includes("device_id"),"snapshots need a device_id column");
  const indexes=(await instance.db.query("SELECT indexdef FROM pg_indexes WHERE tablename='tokentracker_leaderboard_snapshots'")).rows.map(r=>r.indexdef);
  assert.ok(indexes.some(def=>/UNIQUE INDEX .*\(period, from_day, to_day, user_id, device_id\)/.test(def)),
    "snapshots need a UNIQUE (period, from_day, to_day, user_id, device_id) index");
  assert.ok(!indexes.some(def=>/UNIQUE INDEX .*\(period, from_day, to_day, user_id\)/.test(def)),
    "the legacy account-only unique key must be gone");
});

test("the policy migration keeps free hosted semantics and leaves installed usage readers intact",async()=>{
  const db=await platform();
  try {
    for(const step of steps().slice(0,-1))await db.exec(step.sql);
    await db.exec(steps().at(-1).sql);
    const after=(await db.query("SELECT pg_get_functiondef('account_usage_grouped(uuid,uuid[],timestamptz,timestamptz,text,text,integer)'::regprocedure) AS body")).rows[0].body;
    // The newest step may legitimately re-define account_usage_grouped (step 22
    // re-applied the 11-15 body with the TRAE span guard) — or not define it at
    // all (step 23 guards the ingest instead). The regression this pins is the
    // 2026-11-13 heatmap-cost accident: a later step re-creating the function
    // from a STALE body. Whatever installs must be byte-identical to what the
    // LATEST DEFINING migration itself carries — never an older body.
    const lastDefining=[...steps()].reverse().find((step)=>step.sql.includes("CREATE OR REPLACE FUNCTION public.account_usage_grouped("));
    assert.ok(lastDefining,"some self-host step defines account_usage_grouped");
    const defAt=lastDefining.sql.indexOf("CREATE OR REPLACE FUNCTION public.account_usage_grouped(");
    const bodyOpen=lastDefining.sql.indexOf("$func$",defAt);
    const bodyClose=lastDefining.sql.indexOf("$func$",bodyOpen+6);
    assert.ok(bodyOpen>=0&&bodyClose>bodyOpen,"the defining step carries a full dollar-quoted body");
    const installed=after.match(/AS \$\w+\$([\s\S]*)\$\w+\$/);
    assert.ok(installed,"pg_get_functiondef carries a dollar-quoted body");
    assert.equal(installed[1],lastDefining.sql.slice(bodyOpen+6,bodyClose));
    await db.exec("UPDATE tokentracker_cloud_policy SET phase='active',launch_at=clock_timestamp() WHERE environment='live'");
    const owner=randomUUID();await db.query("INSERT INTO auth.users VALUES($1)",[owner]);
    const free=(await db.query("SELECT cloud_membership($1,'live') AS r",[owner])).rows[0].r;
    assert.equal(free.status,"free");assert.equal(free.machine_limit,1);assert.equal(free.can_upload_cloud,false);assert.equal(free.can_read_cloud,false);
    const trial=(await db.query("SELECT cloud_start_trial($1,'live') AS r",[owner])).rows[0].r;
    assert.equal(trial.status,"trial");assert.equal(trial.machine_limit,5);
    const read=(await db.query("SELECT cloud_account_access($1,'live','hourly') AS r",[owner])).rows[0].r;
    assert.ok(read.available_from);
  } finally {await db.close();}
});

test("the generated standalone SQL installs atomically and can be executed twice without nested transactions",async()=>{
  const db=await platform();
  try {
    const sql=buildSql();assert.ok(sql.startsWith("BEGIN;\nSELECT pg_advisory_xact_lock("));assert.ok(sql.endsWith("COMMIT;"));
    assert.ok(!buildSql({transactional:false}).startsWith("BEGIN;"));
    await db.exec(sql);await db.exec(sql);
    assert.equal((await db.query("SELECT count(*)::int n FROM tokentracker_self_host_installations")).rows[0].n,steps().length);
    assert.equal((await db.query("SELECT count(*)::int n FROM tokentracker_cloud_policy WHERE hosting_mode='self_hosted'")).rows[0].n,2);
  } finally {await db.close();}
  const broken=await platform();
  try {
    const sql=buildSql().replace("CREATE TABLE public.tokentracker_devices (","SELECT * FROM intentionally_missing_self_host_table; CREATE TABLE public.tokentracker_devices (");
    await assert.rejects(broken.exec(sql),/intentionally_missing_self_host_table/);
    await broken.exec("ROLLBACK");
    assert.equal((await broken.query("SELECT to_regclass('tokentracker_self_host_installations') AS name")).rows[0].name,null);
    assert.equal((await broken.query("SELECT to_regclass('tokentracker_devices') AS name")).rows[0].name,null);
  } finally {await broken.close();}
});

test("platform migration output keeps the installation lock and uses its caller's atomic transaction",async()=>{
  const sql=buildMigrationSql();
  assert.ok(sql.startsWith("SELECT pg_advisory_xact_lock("));
  assert.ok(!sql.startsWith("BEGIN;"));assert.ok(!sql.endsWith("COMMIT;"));
  const db=await platform();
  try {
    await db.transaction(tx=>tx.exec(sql));await db.transaction(tx=>tx.exec(sql));
    assert.equal((await db.query("SELECT count(*)::int n FROM tokentracker_self_host_installations")).rows[0].n,steps().length);
  } finally {await db.close();}
  const broken=await platform();
  try {
    await assert.rejects(broken.transaction(tx=>tx.exec(sql+"\nSELECT * FROM intentionally_missing_migration_table")),/intentionally_missing_migration_table/);
    assert.equal((await broken.query("SELECT to_regclass('tokentracker_self_host_installations') AS name")).rows[0].name,null);
  } finally {await broken.close();}
});

test("the CommonJS self-host wrapper uses reserved internal routing and leaves the caller environment intact",async()=>{
  const owner=await instance.user();const environment=globalThis.Deno;
  const previousUrl=instance.env.INSFORGE_BASE_URL;const previousKey=instance.env.INSFORGE_SERVICE_ROLE_KEY;
  instance.env.INSFORGE_INTERNAL_URL=previousUrl;instance.env.API_KEY=previousKey;
  instance.env.INSFORGE_BASE_URL="https://unreachable-public-self-host.example";
  delete instance.env.INSFORGE_SERVICE_ROLE_KEY;
  try {
    const device=await issue(owner,"Reserved runtime routing");
    assert.equal((await upload(device.token,[row(77)])).response.status,200);
    assert.equal(globalThis.Deno,environment);
  } finally {
    instance.env.INSFORGE_BASE_URL=previousUrl;instance.env.INSFORGE_SERVICE_ROLE_KEY=previousKey;
    delete instance.env.INSFORGE_INTERNAL_URL;delete instance.env.API_KEY;
  }
});

// ── TRAE cache-fold evidence + device attachment (owner report 2026-11-15) ──
// The account surfaces priced TRAE's unreported cache at the list-price
// ceiling (trae-cn $6,003 of a $10,292 account total) because the ingest
// dropped cache_observed_input_tokens and no evidence table existed. The
// device card excluded trae-cn while the summary included it, so the hero and
// the device rows disagreed by exactly the trae-cn volume.

const traeRow=(tokens,extra={})=>({hour_start:"2026-10-01T12:00:00Z",source:"trae-cn",model:"Kimi-K2.7-Code",
  input_tokens:tokens,output_tokens:0,cached_input_tokens:0,cache_creation_input_tokens:0,
  reasoning_output_tokens:0,total_tokens:tokens,billable_total_tokens:tokens,total_cost_usd:0,
  conversation_count:1,cache_observed_input_tokens:0,...extra});

test("trae-cn folds with uploaded evidence and uses the 90% community norm without it",async()=>{
  const owner=await instance.user();const device=await issue(owner,"Trae host");
  const Q="from=2026-10-01&to=2026-10-01&tz=UTC";
  // 3B unreported-input tokens at kimi-k2.7-code (0.95 in / 0.19 cache read):
  // ceiling = $2,850. Without uploaded evidence, the two-tier rule (owner
  // ruling 2026-12-22) falls back to the 90% community norm:
  // 2850 × ((1−0.9) + 0.9×(0.19/0.95)) = 2850 × 0.28 = $798.
  assert.equal((await upload(device.token,[traeRow(3_000_000_000)])).response.status,200);
  const fallback=await instance.request("tokentracker-account-summary?"+Q,undefined,owner);
  assert.equal(fallback.response.status,200,fallback.data.error);
  assert.equal(Number(fallback.data.totals.total_cost_usd),798);
  // The same batch also carries the edition's measured pool: 84% hits on the
  // same model. Folded = ceiling × ((1−h) + h×(cache_read/input)) = 2850 × 0.328.
  const withEvidence=await instance.request("tokentracker-ingest",{
    buckets:[traeRow(3_000_000_000)],
    trae_evidence:[{edition:"trae-cn",model:"Kimi-K2.7-Code",hits:84,volume:100}],
  },device.token);
  assert.equal(withEvidence.response.status,200,withEvidence.data.error);
  const folded=await instance.request("tokentracker-account-summary?"+Q,undefined,owner);
  assert.equal(Number(folded.data.totals.total_cost_usd),934.8);
  // The model-breakdown view prices the same row the same way — the hero and
  // the cards must never disagree again (this was the 11-07-class bug).
  const breakdown=await instance.request("tokentracker-account-model-breakdown?"+Q,undefined,owner);
  const trae=breakdown.data.sources.find((s)=>s.source==="trae-cn");
  assert.equal(Number(trae.totals.total_cost_usd),934.8);
  // Daily rows and the heatmap read the same fold. They used to decode the
  // source/tier dictionaries as empty, so TRAE dims skipped the fold and both
  // surfaces stayed at the 2,850 ceiling (owner report 2026-12-01).
  const daily=await instance.request("tokentracker-account-daily?"+Q,undefined,owner);
  assert.equal(daily.response.status,200,daily.data.error);
  assert.equal(Number(daily.data.data[0].total_cost_usd).toFixed(6),"934.800000");
  const heatmap=await instance.request("tokentracker-account-heatmap?weeks=4&to=2026-10-01&tz=UTC",undefined,owner);
  const dayCell=heatmap.data.weeks.flat().find((cell)=>cell?.day==="2026-10-01");
  assert.equal(Number(dayCell.total_cost_usd).toFixed(6),"934.800000");
  // A well-covered row (observed = whole input side) keeps its ceiling — the
  // fold must never double-discount measured rows.
  const covered=await instance.request("tokentracker-ingest",{buckets:[
    traeRow(1_000_000,{hour_start:"2026-10-01T15:00:00Z",cache_observed_input_tokens:1_000_000}),
  ]},device.token);
  assert.equal(covered.response.status,200);
  const after=await instance.request("tokentracker-account-summary?"+Q,undefined,owner);
  assert.equal(Number(after.data.totals.total_cost_usd),935.75);
  // A malformed pool fails closed instead of silently repricing the account.
  const bad=await instance.request("tokentracker-ingest",{
    buckets:[traeRow(1,{hour_start:"2026-10-01T16:00:00Z"})],
    trae_evidence:[{edition:"trae-cn",model:"Kimi-K2.7-Code",hits:200,volume:100}],
  },device.token);
  assert.equal(bad.response.status,400);
  // The largest measured pool wins: re-uploading a smaller pool must not
  // shrink the evidence the fold uses (empty-device uploads stay empty).
  const smaller=await instance.request("tokentracker-ingest",{
    buckets:[traeRow(1_000_000,{hour_start:"2026-10-01T17:00:00Z"})],
    trae_evidence:[{edition:"trae-cn",model:"Kimi-K2.7-Code",hits:1,volume:2}],
  },device.token);
  assert.equal(smaller.response.status,200);
  // The pool stayed at 84/100 (largest wins): the new row folds at h=0.84 →
  // 0.95 × 0.328 = $0.3116. Had the pool shrunk to 1/2, the row would price
  // 0.95 × 0.6 = $0.57 instead.
  const still=await instance.request("tokentracker-account-summary?"+Q,undefined,owner);
  assert.equal(Number(still.data.totals.total_cost_usd),936.0616);
});

test("trae-cn and cursor attach to their owning device; device rows sum to the account total",async()=>{
  const owner=await instance.user();
  const first=await issue(owner,"Oldest host");const second=await issue(owner,"Newer host");
  // Make "oldest" deterministic: the cursor arm attaches to the oldest active
  // device that has cursor rows, ordered by created_at.
  await instance.db.query("UPDATE tokentracker_devices SET created_at=now()-interval '1 hour' WHERE id=$1",[first.device_id]);
  const cursorRow=(tokens)=>({hour_start:"2026-10-01T12:00:00Z",source:"cursor",model:"composer-1",
    input_tokens:tokens,output_tokens:0,cached_input_tokens:0,cache_creation_input_tokens:0,
    reasoning_output_tokens:0,total_tokens:tokens,billable_total_tokens:tokens,total_cost_usd:0,conversation_count:1});
  const codexRow=(tokens)=>({hour_start:"2026-10-01T12:00:00Z",source:"codex",model:"gpt-6",
    input_tokens:tokens,output_tokens:0,cached_input_tokens:0,cache_creation_input_tokens:0,
    reasoning_output_tokens:0,total_tokens:tokens,billable_total_tokens:tokens,total_cost_usd:0,conversation_count:1});
  assert.equal((await upload(first.token,[traeRow(101),cursorRow(10)])).response.status,200);
  // Cursor is an account-level cloud API: every device stores an identical
  // copy. Both devices upload it; the reads must dedup it onto one device.
  assert.equal((await upload(second.token,[cursorRow(10),codexRow(50)])).response.status,200);
  const Q="from=2026-10-01&to=2026-10-01&tz=UTC";
  const devices=await instance.request("tokentracker-account-devices?"+Q,undefined,owner);
  assert.equal(devices.response.status,200,devices.data.error);
  const rows=Object.fromEntries(devices.data.devices.map((d)=>[d.id,d.total_tokens]));
  assert.equal(rows[first.device_id],111); // trae-cn 101 + own cursor copy 10
  assert.equal(rows[second.device_id],50); // no cursor here — it belongs to the oldest device
  assert.deepEqual(devices.data.account_sources,[]); // nothing invisible anymore
  // The account-wide totals equal the device rows: the 854.7 vs 753.5亿 gap
  // from the owner report cannot come back.
  const all=await instance.request("tokentracker-account-summary?"+Q,undefined,owner);
  assert.equal(all.data.totals.total_tokens,161);
  const onlySecond=await instance.request(`tokentracker-account-summary?${Q}&device_id=${second.device_id}`,undefined,owner);
  assert.equal(onlySecond.data.totals.total_tokens,50); // the old wire attached cursor to EVERY device
  const onlyFirst=await instance.request(`tokentracker-account-summary?${Q}&device_id=${first.device_id}`,undefined,owner);
  assert.equal(onlyFirst.data.totals.total_tokens,111);
});

test("the ingest refuses covered TRAE rows across batches and same-batch spans, keeping unique rows",async()=>{
  const owner=await instance.user();const device=await issue(owner,"Replay host");
  const cnRow=(tokens,extra={})=>traeRow(tokens,extra);
  // Batch 1 lands the canonical CN ledger: kimi at 12:00 (the replayed trae
  // batches that follow carry no trae-cn rows — this is how ~37亿 regrew).
  assert.equal((await upload(device.token,[cnRow(1_000)])).response.status,200);
  // Batch 2 (a replay-shaped batch: trae rows only, no trae-cn companion):
  //  12:00 exact same model              → stored-table coverage → refused
  //  11:30 span-covered (ci, shifted)    → CN 12:00 sits inside [11:30,12:30) → refused
  //    (the span is asymmetric by the established ruling: a CN row BEFORE the
  //     trae row's span start does not cover it — trae 12:30 would survive)
  //  13:00 no CN companion               → unique trae usage → kept
  const replay=await upload(device.token,[
    {hour_start:"2026-10-01T12:00:00Z",source:"trae",model:"kimi-k2.7-code",
      input_tokens:900,output_tokens:0,cached_input_tokens:0,cache_creation_input_tokens:0,
      reasoning_output_tokens:0,total_tokens:900,billable_total_tokens:900,total_cost_usd:0,conversation_count:1},
    {hour_start:"2026-10-01T11:30:00Z",source:"trae",model:"KIMI-K2.7-CODE",
      input_tokens:800,output_tokens:0,cached_input_tokens:0,cache_creation_input_tokens:0,
      reasoning_output_tokens:0,total_tokens:800,billable_total_tokens:800,total_cost_usd:0,conversation_count:1},
    {hour_start:"2026-10-01T13:00:00Z",source:"trae",model:"deepseek-v4-flash",
      input_tokens:700,output_tokens:0,cached_input_tokens:0,cache_creation_input_tokens:0,
      reasoning_output_tokens:0,total_tokens:700,billable_total_tokens:700,total_cost_usd:0,conversation_count:1},
  ]);
  assert.equal(replay.response.status,200);
  assert.equal(replay.data.inserted,1); // only the unique 13:00 row landed
  // Batch 3 closes the same-batch sliver the TypeScript exact-key guard
  // misses: a trae-cn row at 14:30 and a trae row at 14:00 in ONE batch
  // (shifted half hour + case differs) — the statement's own batch CTE with
  // the span + ci match refuses the trae row, the CN row lands.
  const sameBatch=await upload(device.token,[
    {hour_start:"2026-10-01T14:00:00Z",source:"trae",model:"GLM-5.2",
      input_tokens:500,output_tokens:0,cached_input_tokens:0,cache_creation_input_tokens:0,
      reasoning_output_tokens:0,total_tokens:500,billable_total_tokens:500,total_cost_usd:0,conversation_count:1},
    cnRow(600,{hour_start:"2026-10-01T14:30:00Z",model:"glm-5.2"}),
  ]);
  assert.equal(sameBatch.response.status,200);
  assert.equal(sameBatch.data.inserted,1); // only the CN row landed
  // Replay the SAME batches again: the stored unique row is conflict-updated
  // (inserted counts it), and the covered rows stay refused — nothing grows.
  const again=await upload(device.token,[
    {hour_start:"2026-10-01T13:00:00Z",source:"trae",model:"deepseek-v4-flash",
      input_tokens:700,output_tokens:0,cached_input_tokens:0,cache_creation_input_tokens:0,
      reasoning_output_tokens:0,total_tokens:700,billable_total_tokens:700,total_cost_usd:0,conversation_count:1},
    {hour_start:"2026-10-01T12:00:00Z",source:"trae",model:"kimi-k2.7-code",
      input_tokens:900,output_tokens:0,cached_input_tokens:0,cache_creation_input_tokens:0,
      reasoning_output_tokens:0,total_tokens:900,billable_total_tokens:900,total_cost_usd:0,conversation_count:1},
  ]);
  assert.equal(again.response.status,200);
  assert.equal(again.data.inserted,1); // conflict-update of the unique row only
  // Pin the span's asymmetry (one definition across ingest/read/cleanup): a
  // trae row AFTER the CN row's own hour is NOT covered — trae 12:30 with
  // only a CN 12:00 row lands. If a future ruling symmetrizes this, update
  // this test and the read guard together, never one alone.
  const after=await upload(device.token,[
    {hour_start:"2026-10-01T12:30:00Z",source:"trae",model:"KIMI-K2.7-CODE",
      input_tokens:800,output_tokens:0,cached_input_tokens:0,cache_creation_input_tokens:0,
      reasoning_output_tokens:0,total_tokens:800,billable_total_tokens:800,total_cost_usd:0,conversation_count:1},
  ]);
  assert.equal(after.response.status,200);
  assert.equal(after.data.inserted,1);
  const stored=await instance.db.query(
    `SELECT source,model,extract(epoch FROM hour_start)::bigint AS hs,total_tokens FROM tokentracker_hourly
     WHERE user_id=$1 AND source IN ('trae','trae-cn') ORDER BY hour_start,model`,[owner]);
  const epoch=(iso)=>Math.floor(Date.parse(iso)/1000);
  assert.deepEqual(stored.rows.map((r)=>[r.source,r.model,Number(r.hs),Number(r.total_tokens)]),[
    ["trae-cn","Kimi-K2.7-Code",epoch("2026-10-01T12:00:00Z"),1000],
    ["trae","KIMI-K2.7-CODE",epoch("2026-10-01T12:30:00Z"),800],
    ["trae","deepseek-v4-flash",epoch("2026-10-01T13:00:00Z"),700],
    ["trae-cn","glm-5.2",epoch("2026-10-01T14:30:00Z"),600],
  ]);
  // The account view prices only the canonical rows: the covered duplicates
  // must never surface (2026-10-01, kimi ceiling + deepseek list).
  const summary=await instance.request("tokentracker-account-summary?from=2026-10-01&to=2026-10-01&tz=UTC",undefined,owner);
  assert.equal(summary.data.totals.total_tokens,3100); // 1000 + 800 + 700 + 600
});

test("account heatmap prices day cost at read time — the ~0 stored SUM slot is replaced (2026-11-21)",async()=>{
  const owner=await instance.user();const device=await issue(owner,"Priced heat");
  // qwen3.8-flash has a parity-pinned price card (input $0.15/M) and no
  // source-conditional rules, so the expected day cost is exactly 0.15.
  const buckets=[{...row(1_000_000),model:"qwen3.8-flash"}];
  assert.equal((await upload(device.token,buckets)).response.status,200);
  const dense=await instance.request("tokentracker-account-heatmap?weeks=4&to=2026-10-01&tz=UTC",undefined,owner);
  assert.equal(dense.response.status,200,dense.data.error);
  const cell=dense.data.weeks.flat().find((c)=>c.day==="2026-10-01");
  assert.ok(cell,"2026-10-01 cell missing");
  assert.ok(Math.abs(cell.total_cost_usd-0.15)<1e-9,
    "priced slot should be $0.15, got "+cell.total_cost_usd);
  // Same slot through the compact wire the dashboard actually consumes.
  const compact=await instance.request("tokentracker-account-heatmap?weeks=4&to=2026-10-01&tz=UTC&format=compact",undefined,owner);
  assert.equal(compact.response.status,200,compact.data.error);
  const wireDay=compact.data.days.find((d)=>d[0]==="2026-10-01");
  assert.ok(Math.abs(Number(wireDay[3])-0.15)<1e-9,
    "compact 4th slot should be $0.15, got "+wireDay[3]);
  // A day with no usage prices at 0 and keeps the grid shape intact.
  const empty=dense.data.weeks.flat().find((c)=>c.day==="2026-09-24");
  assert.equal(empty.total_cost_usd,0);
});
