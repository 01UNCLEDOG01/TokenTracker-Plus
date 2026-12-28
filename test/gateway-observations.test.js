"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { DatabaseSync } = require("node:sqlite");
const { parseAgent2ApiIncremental, parseMagpieIncremental, parseOpencodeDbIncremental, parseClaudeIncremental } = require("../src/lib/rollout");
const { normalizeZcodeInclusiveTokens } = require("../src/lib/rollout/adapters/opencode");
const { legacyGatewaySessionRows } = require("../src/lib/rollout/adapters/gateway-local");
const { sqliteSidecarFingerprint } = require("../src/lib/rollout/core/sqlite");
const { gatewayObservationView, ensureGatewayObservationPolicy } = require("../src/lib/gateway-observations");
const { openCursorStore, readCursorStateSummary } = require("../src/lib/cursor-store");

const TS = Date.UTC(2026, 11, 3, 3, 3);
const MODEL = "fixture-model";
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tt-gateway-observations-"));
  const previousTrash = process.env.TOKENTRACKER_TRASH_DIR;
  process.env.TOKENTRACKER_TRASH_DIR = path.join(root, "cursor-trash");
  t.after(() => {
    if (previousTrash === undefined) delete process.env.TOKENTRACKER_TRASH_DIR;
    else process.env.TOKENTRACKER_TRASH_DIR = previousTrash;
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, queuePath: path.join(root, "queue.jsonl"), dbPath: path.join(root, "fixture.db"), logPath: path.join(root, "usage.jsonl") };
}
function writeDb(f, { client = "ZCode", append = false, ts = TS } = {}) {
  const db = new DatabaseSync(f.dbPath);
  if (!append) db.exec("CREATE TABLE requests (row_id INTEGER PRIMARY KEY, ts INTEGER, client TEXT, client_model TEXT, model TEXT, prompt_tokens INTEGER, completion_tokens INTEGER, cache_read_tokens INTEGER, status INTEGER)");
  db.prepare("INSERT INTO requests(ts,client,client_model,model,prompt_tokens,completion_tokens,cache_read_tokens,status) VALUES(?,?,?,?,?,?,?,?)")
    .run(ts, client, MODEL, MODEL, 100, 10, 40, 200);
  db.close();
}
function writeLog(f, { agent = "ZCode", append = false } = {}) {
  const row = JSON.stringify({ t: new Date(TS).toISOString(), agent, provider: "agent2api", served: MODEL, in: 60, cache_read: 40, cache_write: 0, out: 10, status: 200 }) + "\n";
  if (append) fs.appendFileSync(f.logPath, row);
  else fs.writeFileSync(f.logPath, row);
}
async function native(f, cursors, input) {
  const id = "fixture-request", sessionID = "fixture-session";
  return parseOpencodeDbIncremental({
    dbMessages: [{ id, sessionID, timeUpdated: TS, data: {
      id, sessionID, role: "assistant", providerID: "new-provider-fixture", modelID: MODEL,
      time: { created: TS, completed: TS + 500 },
      tokens: normalizeZcodeInclusiveTokens({ input, output: 10, reasoning: 0, cache: { read: input ? 40 : 0, write: 0 } }),
    } }], cursors, queuePath: f.queuePath, source: "zcode", cursorKey: "zcode",
  });
}
function queueTotal(f) {
  if (!fs.existsSync(f.queuePath)) return 0;
  const rows = new Map();
  for (const line of fs.readFileSync(f.queuePath, "utf8").trim().split(/\n/).filter(Boolean)) {
    const row = JSON.parse(line);
    rows.set([row.source, row.model, row.hour_start].join("|"), row.total_tokens);
  }
  return [...rows.values()].reduce((a,b) => a+b,0);
}
const view = (c) => gatewayObservationView(c).gateways;
const observed = (c, i) => view(c)[i].segments[0].reasons.reduce((n,row)=>n+row.observed_tokens,0);
async function a2(f, c, scope) {
  return parseAgent2ApiIncremental({ dbPath: f.dbPath, queuePath: f.queuePath, cursors: c, env: {}, sourceAllowed: scope });
}
async function mp(f, c) {
  return parseMagpieIncremental({ logPath: f.logPath, queuePath: f.queuePath, cursors: c });
}

test("same native request fully reported or inputless: both gateways preserve observations without counting it twice", async t => {
  const f = fixture(t); writeDb(f); writeLog(f); const c={};
  await native(f,c,0); await a2(f,c); await mp(f,c);
  assert.equal(queueTotal(f),10);
  assert.equal(observed(c,0),110); assert.equal(observed(c,1),110);
  // A late complete native row updates only native usage; both gateway reports
  // remain visible and cannot produce 210 or a fictitious combined 330.
  await native(f,c,100); await a2(f,c); await mp(f,c);
  assert.equal(queueTotal(f),110);
  assert.equal(observed(c,0),110); assert.equal(observed(c,1),110);
  assert.equal(gatewayObservationView(c).included_in_totals,false);
});

test("gateway-only scan, unknown agent and subsequently enabled client never imply independent usage", async t => {
  const f = fixture(t); writeDb(f); writeDb(f,{append:true,client:"unknown"});
  const c={}; await a2(f,c,()=>false); assert.equal(queueTotal(f),0);
  const byReason=Object.fromEntries(view(c)[0].segments[0].reasons.map(r=>[r.reason,r.observed_tokens]));
  assert.deepEqual(byReason,{client_not_scanned:110,unknown_client:110});
  await native(f,c,100); await a2(f,c,()=>true);
  assert.equal(queueTotal(f),110); assert.equal(observed(c,0),220);
});

test("legacy usage stays byte-identical; no new gateway row or replacement ledger enters the historical session matcher", async t => {
  const f=fixture(t); writeDb(f); writeLog(f);
  const oldQueue=JSON.stringify({source:"zcode",model:MODEL,hour_start:new Date(TS).toISOString(),total_tokens:110})+"\n";
  fs.writeFileSync(f.queuePath,oldQueue);
  const st=fs.statSync(f.logPath);
  const c={agent2api:{lastRowId:1,fingerprint:sqliteSidecarFingerprint(f.dbPath)},magpie:{size:st.size,ino:st.ino,mtimeMs:st.mtimeMs}};
  writeDb(f,{append:true}); writeLog(f,{append:true});
  await a2(f,c); await mp(f,c);
  assert.equal(fs.readFileSync(f.queuePath,"utf8"),oldQueue);
  assert.equal(observed(c,0),110); assert.equal(observed(c,1),110);
  const env={TOKENTRACKER_AGENT2API_DB:f.dbPath};
  assert.equal(legacyGatewaySessionRows(c,"zcode",env).length,1);
  assert.equal(legacyGatewaySessionRows({},"zcode",env).length,0);
  const db = new DatabaseSync(f.dbPath);
  db.exec("DELETE FROM requests; INSERT INTO requests VALUES(1,"+ (TS+60000) +",'ZCode','fixture-model','fixture-model',100,10,40,200)");
  db.close();
  await a2(f,c);
  assert.equal(view(c)[0].segments.length,2);
  assert.equal(view(c)[0].segments[1].overlap_unknown,true);
  assert.equal(legacyGatewaySessionRows(c,"zcode",env).length,0);
  assert.equal(fs.readFileSync(f.queuePath,"utf8"),oldQueue);
});

test("committed generation couples observation and watermark; crash recovery retries once", async t => {
  const f=fixture(t); writeDb(f); writeLog(f);
  const opts={trackerDir:f.root,forceV2:true};
  let store=await openCursorStore(opts);
  await a2(f,store.cursors); await mp(f,store.cursors); await store.commit();
  let read=await readCursorStateSummary({trackerDir:f.root});
  assert.equal(observed(read.cursors,0),110); assert.equal(observed(read.cursors,1),110);
  writeDb(f,{append:true}); writeLog(f,{append:true});
  store=await openCursorStore({...opts,failureInjector(stage){if(stage==="beforeManifestSwap")throw new Error("fixture crash");}});
  await a2(f,store.cursors); await mp(f,store.cursors);
  await assert.rejects(store.commit(),/fixture crash/);
  read=await readCursorStateSummary({trackerDir:f.root});
  assert.equal(read.cursors.agent2api.lastRowId,1);
  assert.equal(observed(read.cursors,0),110); assert.equal(observed(read.cursors,1),110);
  store=await openCursorStore(opts);
  await a2(f,store.cursors); await mp(f,store.cursors); await store.commit();
  read=await readCursorStateSummary({trackerDir:f.root});
  assert.equal(read.cursors.agent2api.lastRowId,2);
  assert.equal(observed(read.cursors,0),220); assert.equal(observed(read.cursors,1),220);
  await a2(f,store.cursors); await mp(f,store.cursors);
  assert.equal(observed(store.cursors,0),220); assert.equal(observed(store.cursors,1),220);
  assert.equal(fs.existsSync(f.queuePath),false);
});

test("rotation and progress failure do not silently append duplicate or discard preserved observations", async t => {
  const f=fixture(t); writeDb(f); writeLog(f); const c={};
  await mp(f,c); const old=JSON.stringify(c);
  writeLog(f,{append:true});
  await parseMagpieIncremental({logPath:f.logPath,queuePath:f.queuePath,cursors:c,onProgress(){throw Error("fixture stream interruption");}});
  assert.equal(JSON.stringify(c),old);
  await mp(f,c); assert.equal(observed(c,1),220);
  writeLog(f,{agent:"unknown"}); await mp(f,c);
  assert.equal(view(c)[1].segments.length,2);
  assert.equal(view(c)[1].segments[1].overlap_unknown,true);
  assert.equal(observed(c,1),220);
  assert.equal(view(c)[1].segments[1].reasons[0].observed_tokens,110);
  assert.equal(queueTotal(f),0);
});

test("Claude retains measured native output prospectively but never re-adds output-only history", async t => {
  const f=fixture(t); const c={ gatewayObservations:{version:1,policyStartedAt:new Date(TS).toISOString(),gateways:{}} };
  assert.equal(ensureGatewayObservationPolicy(c,new Date(TS+999).toISOString()),false);
  const transcript=path.join(f.root,"fixture-claude.jsonl");
  const row=(id,ts,input,output)=>JSON.stringify({timestamp:new Date(ts).toISOString(),message:{
    id, model:MODEL, usage:{input_tokens:input,output_tokens:output,cache_creation_input_tokens:0,cache_read_input_tokens:0}}})+"\n";
  fs.writeFileSync(transcript,row("old",TS-1000,0,10)+row("new",TS+1000,0,10));
  await parseClaudeIncremental({projectFiles:[transcript],cursors:c,queuePath:f.queuePath,source:"claude"});
  assert.equal(queueTotal(f),10);
  assert.deepEqual(gatewayObservationView(c).claude_output_only,{requests:1,output_tokens:10});
  writeDb(f,{client:"Claude Code"}); await a2(f,c); assert.equal(queueTotal(f),10);
  assert.equal(observed(c,0),110);
  fs.appendFileSync(transcript,row("old-late",TS-500,0,100)+row("new",TS+1000,0,10)+row("full",TS+2000,50,5));
  await parseClaudeIncremental({projectFiles:[transcript],cursors:c,queuePath:f.queuePath,source:"claude"});
  assert.equal(queueTotal(f),65,"old replay and repeated native identities remain excluded");
  assert.deepEqual(gatewayObservationView(c).claude_output_only,{requests:1,output_tokens:10});
});

test("pending Claude historical repair is deferred only for plausible old gateway overlap; old marker and bytes remain unchanged", async t => {
  const f=fixture(t);
  const {repairClaudeQueueFromGroundTruth,CLAUDE_GROUND_TRUTH_REPAIR_KEY:key}=require("../src/commands/sync");
  const oldQueue=JSON.stringify({source:"claude",model:MODEL,hour_start:new Date(TS).toISOString(),total_tokens:110})+"\n";
  fs.writeFileSync(f.queuePath,oldQueue);
  const marked={migrations:{[key]:{existing:"fixture"}},gatewayObservations:{version:1,preserveLegacyHistory:true,legacyGatewayRisk:true,gateways:{}}};
  assert.equal(await repairClaudeQueueFromGroundTruth({cursors:marked,queuePath:f.queuePath,rootDirs:[f.root]}),false);
  assert.deepEqual(marked.migrations[key],{existing:"fixture"});
  assert.equal(fs.readFileSync(f.queuePath,"utf8"),oldQueue);
  const pending={migrations:{},gatewayObservations:{version:1,preserveLegacyHistory:true,legacyGatewayRisk:true,gateways:{}}};
  assert.equal(await repairClaudeQueueFromGroundTruth({cursors:pending,queuePath:f.queuePath,rootDirs:[f.root]}),false);
  assert.equal(pending.migrations[key],undefined);
  assert.equal(gatewayObservationView(pending).legacy_claude_repair_deferred,true);
  assert.equal(fs.readFileSync(f.queuePath,"utf8"),oldQueue);
});

test("fresh install initializes from native originals once, and an independent legacy repair remains available without gateway overlap", async t => {
  const f=fixture(t);
  const {repairClaudeQueueFromGroundTruth,CLAUDE_GROUND_TRUTH_REPAIR_KEY:key}=require("../src/commands/sync");
  const dir=path.join(f.root,"claude-fixtures");fs.mkdirSync(dir);
  const transcript=path.join(dir,"fresh.jsonl");
  fs.writeFileSync(transcript,JSON.stringify({timestamp:new Date(TS-1000).toISOString(),message:{
    id:"fresh-older-unbooked",model:MODEL,usage:{input_tokens:0,output_tokens:13,cache_read_input_tokens:0,cache_creation_input_tokens:0}}})+"\n");
  const c={migrations:{},gatewayObservations:{version:1,policyStartedAt:new Date(TS).toISOString(),preserveLegacyHistory:false,legacyGatewayRisk:false,gateways:{}}};
  await repairClaudeQueueFromGroundTruth({cursors:c,queuePath:f.queuePath,rootDirs:[dir]});
  assert.ok(c.migrations[key]);
  assert.equal(queueTotal(f),13);
  assert.deepEqual(gatewayObservationView(c).claude_output_only,{requests:1,output_tokens:13});
  await parseClaudeIncremental({projectFiles:[transcript],queuePath:f.queuePath,cursors:c,source:"claude"});
  assert.equal(queueTotal(f),13);
  assert.deepEqual(gatewayObservationView(c).claude_output_only,{requests:1,output_tokens:13});
  // An existing, independent repair with no legacy gateway overlap is not
  // disabled merely because it already has a Claude accounting history.
  const other={migrations:{},gatewayObservations:{version:1,policyStartedAt:new Date(TS).toISOString(),preserveLegacyHistory:true,legacyGatewayRisk:false,gateways:{}}};
  await repairClaudeQueueFromGroundTruth({cursors:other,queuePath:f.queuePath,rootDirs:[dir]});
  assert.ok(other.migrations[key]);
  assert.equal(gatewayObservationView(other).legacy_claude_repair_deferred,false);
  assert.equal(queueTotal(f),13);
});

test("local observation view returns dated records, unknown coverage and no additive field", async t => {
  const f=fixture(t); writeDb(f); const c={}; await a2(f,c);
  const store=await openCursorStore({trackerDir:f.root}); store.cursors.gatewayObservations=c.gatewayObservations; await store.commit();
  // Local API factory is bound to this synthetic tracker only.
  const prevHome=process.env.TOKENTRACKER_HOME; process.env.TOKENTRACKER_HOME=path.join(f.root,"home");
  t.after(()=>{if(prevHome===undefined)delete process.env.TOKENTRACKER_HOME;else process.env.TOKENTRACKER_HOME=prevHome;});
  const {createLocalApiHandler}=require("../src/lib/local-api");
  const handler=createLocalApiHandler({queuePath:f.queuePath,trackerDataDir:f.root,syncContext:{home:f.root,scanSources:[]}});
  const server=http.createServer((req,res)=>Promise.resolve(handler(req,res,new URL(req.url,"http://127.0.0.1"))).catch(()=>{res.statusCode=500;res.end();}));
  await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const get=async query=>{const res=await fetch("http://127.0.0.1:"+server.address().port+"/functions/tokentracker-gateway-observations"+query);return {status:res.status,body:await res.json()};};
  const day=await get("?from=2026-12-03&to=2026-12-03");
  assert.equal(day.status,200);
  assert.equal(day.body.included_in_totals,false);
  assert.equal(day.body.gateways[0].segments[0].reasons[0].observed_tokens,110);
  assert.equal(day.body.gateways[1].status,"not_observed");
  assert.deepEqual((await get("?from=2026-12-04&to=2026-12-04")).body.gateways[0].segments[0].reasons,[]);
  assert.equal((await get("?account=1")).status,405);
});
