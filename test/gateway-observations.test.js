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

// Exercise the exact private repair implementation in an isolated test module,
// without extending the frozen public sync facade just to reach its test seam
// (the E3-C dual-run harness uses the same fixed-source probe pattern).
let claudeRepairProbe;
function getClaudeRepairProbe() {
  if (!claudeRepairProbe) {
    const Module = require("node:module");
    const filename = require.resolve("../src/commands/sync");
    const probe = new Module(filename, module);
    probe.filename = filename;
    probe.paths = Module._nodeModulePaths(path.dirname(filename));
    probe._compile(fs.readFileSync(filename, "utf8") +
      "\nmodule.exports.__claudeRepairProbe = { repairClaudeQueueFromGroundTruth, CLAUDE_GROUND_TRUTH_REPAIR_KEY };\n", filename);
    claudeRepairProbe = probe.exports.__claudeRepairProbe;
  }
  return claudeRepairProbe;
}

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

test("scoped gateway sync commits its policy before parsing and retries a failed boundary without losing observations or adding totals", async t => {
  const f=fixture(t);writeDb(f);
  const restoreHome=require("./helpers/with-home").withHome(f.root);t.after(restoreHome);
  const vars=["TOKENTRACKER_AGENT2API_DB","TOKENTRACKER_WSL_MODE","TOKENTRACKER_DISABLE_TOKEN_MONITOR"];
  const previous=Object.fromEntries(vars.map(key=>[key,process.env[key]]));
  Object.assign(process.env,{TOKENTRACKER_AGENT2API_DB:f.dbPath,TOKENTRACKER_WSL_MODE:"native-only",TOKENTRACKER_DISABLE_TOKEN_MONITOR:"1"});
  t.after(()=>{for(const [key,value] of Object.entries(previous)){if(value===undefined)delete process.env[key];else process.env[key]=value;}});
  const {cmdSync}=require("../src/commands/sync");
  const storeOptions={trackerDir:f.root,forceV2:true};
  const bootstrap=await openCursorStore(storeOptions);await bootstrap.commit();
  const args=["--auto","--from-retry","--source=agent2api"];
  const context={home:f.root,trackerDataDir:f.root,scanSources:["agent2api"]};
  await assert.rejects(cmdSync(args,{...context,cursorStoreOptions:{forceV2:true,failureInjector(stage){
    if(stage==="beforeManifestSwap") throw new Error("fixture boundary commit failure");
  }}}),/fixture boundary commit failure/);
  let state=await readCursorStateSummary({...storeOptions,strictCurrentGeneration:true});
  assert.equal(state.cursors.gatewayObservations,undefined,"failed initial checkpoint publishes no boundary or observations");
  assert.equal(queueTotal(f),0);
  const diagnostics={};await cmdSync(args,{...context,diagnostics,cursorStoreOptions:{forceV2:true}});
  state=await readCursorStateSummary({...storeOptions,strictCurrentGeneration:true});
  assert.ok(state.cursors.gatewayObservations.policyStartedAt);
  assert.equal(observed(state.cursors,0),110);assert.equal(state.cursors.agent2api.lastRowId,1);assert.equal(queueTotal(f),0);
  assert.equal(diagnostics.cursor_commits,2,"the real policy and observation checkpoints are counted");
  assert.equal(diagnostics.cursor_path,(await openCursorStore(storeOptions)).currentCorePath);
  const policyStartedAt=state.cursors.gatewayObservations.policyStartedAt;
  const idle={};await cmdSync(args,{...context,diagnostics:idle,cursorStoreOptions:{forceV2:true}});
  state=await readCursorStateSummary({...storeOptions,strictCurrentGeneration:true});
  assert.equal(state.cursors.gatewayObservations.policyStartedAt,policyStartedAt);
  assert.equal(observed(state.cursors,0),110);assert.equal(idle.cursor_commits,0);assert.equal(queueTotal(f),0);
});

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
  // Establish an unchanged original fingerprint before new rows arrive.
  await a2(f,c); await mp(f,c);
  const env={TOKENTRACKER_AGENT2API_DB:f.dbPath};
  assert.equal(legacyGatewaySessionRows(c,"zcode",env).length,1);
  writeDb(f,{append:true}); writeLog(f,{append:true});
  await a2(f,c); await mp(f,c);
  assert.equal(fs.readFileSync(f.queuePath,"utf8"),oldQueue);
  assert.equal(observed(c,0),110); assert.equal(observed(c,1),110);
  assert.equal(legacyGatewaySessionRows(c,"zcode",env).length,0, "a changed whole fingerprint cannot certify the earlier prefix");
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

test("changed old row or old source identity missing never manufactures a trusted historical anchor", async t => {
  const f=fixture(t); writeDb(f); writeLog(f);
  const oldQueue="fixture-old-main-bytes\n";
  fs.writeFileSync(f.queuePath,oldQueue);
  const c={agent2api:{lastRowId:1,fingerprint:sqliteSidecarFingerprint(f.dbPath)}};
  const db=new DatabaseSync(f.dbPath);db.exec("UPDATE requests SET prompt_tokens=900");db.close();
  await a2(f,c);
  assert.equal(c.gatewayObservations.gateways.agent2api.legacyFingerprint,null);
  assert.equal(legacyGatewaySessionRows(c,"zcode",{TOKENTRACKER_AGENT2API_DB:f.dbPath}).length,0);
  assert.equal(view(c)[0].segments[0].overlap_unknown,true);
  assert.equal(observed(c,0),910);
  const old={agent2api:{lastRowId:99},magpie:{size:99}};
  await a2(f,old);await mp(f,old);
  assert.equal(observed(old,0),910);assert.equal(observed(old,1),110);
  assert.equal(view(old)[0].segments[0].overlap_unknown,true);
  assert.equal(view(old)[1].segments[0].overlap_unknown,true);
  assert.equal(fs.readFileSync(f.queuePath,"utf8"),oldQueue);
});

test("unchanged terminal row cannot certify modified older history; same inode JSONL growth after replacement is unknown overlap", async t => {
  const f=fixture(t);writeDb(f);writeDb(f,{append:true,ts:TS+60000});writeLog(f);
  const oldStat=fs.statSync(f.logPath);
  const c={agent2api:{lastRowId:2,fingerprint:sqliteSidecarFingerprint(f.dbPath)},magpie:{size:oldStat.size,ino:oldStat.ino,mtimeMs:oldStat.mtimeMs}};
  const env={TOKENTRACKER_AGENT2API_DB:f.dbPath};
  await a2(f,c);
  assert.equal(legacyGatewaySessionRows(c,"zcode",env).length,2);
  const db=new DatabaseSync(f.dbPath);db.exec("UPDATE requests SET prompt_tokens=900 WHERE row_id=1");db.close();
  // The consumed row 2 itself is unchanged. A whole pre-policy fingerprint
  // no longer matches, so the older modified row cannot receive credit.
  assert.equal(legacyGatewaySessionRows(c,"zcode",env).length,0);
  await a2(f,c);
  assert.equal(legacyGatewaySessionRows(c,"zcode",env).length,0);
  // This rewrite keeps the inode and exceeds the old byte offset; absent a
  // verified source anchor, starting at the old offset would skip data.
  writeLog(f,{agent:"untracked-longer"});writeLog(f,{append:true});
  assert.ok(fs.statSync(f.logPath).size>oldStat.size);
  assert.equal(fs.statSync(f.logPath).ino,oldStat.ino);
  await mp(f,c);
  assert.equal(view(c)[1].segments[0].overlap_unknown,true);
  assert.equal(observed(c,1),220);
  assert.equal(queueTotal(f),0);
});

test("Magpie records complete corrupt, oversized and invalid UTF-8 rows as coverage gaps but never consumes a partial line", async t => {
  const f=fixture(t);writeLog(f);
  const c={};
  fs.appendFileSync(f.logPath,Buffer.concat([Buffer.from("{bad}\n"),Buffer.from([0xff,0x0a]),Buffer.alloc(9*1024*1024,0x61),Buffer.from("\n{half")]));
  await mp(f,c);
  assert.equal(view(c)[1].segments[0].invalid_records,3);
  assert.equal(observed(c,1),110);
  const offset=c.magpie.size;
  await mp(f,c);
  assert.equal(c.magpie.size,offset);
  assert.equal(view(c)[1].segments[0].invalid_records,3);
});

test("historical query error and damaged current cursor generation are unavailable, not proven empty", async t => {
  const f=fixture(t);
  const db=new DatabaseSync(f.dbPath);db.exec("CREATE TABLE unrelated (id INTEGER)");db.close();
  const old={agent2api:{lastRowId:1,fingerprint:sqliteSidecarFingerprint(f.dbPath)}};
  // A verified physical file whose expected table cannot be read is an error.
  assert.throws(()=>legacyGatewaySessionRows(old,"zcode",{TOKENTRACKER_AGENT2API_DB:f.dbPath}));
  const store=await openCursorStore({trackerDir:f.root,forceV2:true});
  store.cursors.agent2api=old.agent2api;
  await store.commit();
  const manifestPath=path.join(f.root,"cursor-store-v2","manifest.json");
  const manifest=JSON.parse(fs.readFileSync(manifestPath,"utf8"));
  const generation=path.join(f.root,"cursor-store-v2","generations",manifest.current);
  const metadata=JSON.parse(fs.readFileSync(path.join(generation,"generation.json"),"utf8"));
  fs.writeFileSync(path.join(generation,metadata.coreFile),"fixture corrupted generation");
  await assert.rejects(readCursorStateSummary({trackerDir:f.root,strictCurrentGeneration:true}));
  const {readZcodeGatewayPolicy}=require("../src/lib/session-analytics");
  assert.equal((await readZcodeGatewayPolicy({trackerDir:f.root})).proof.status,"unavailable");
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

test("same native Claude request partial to complete persists across cursor generations and updates the original project exactly once", async t => {
  const f=fixture(t);
  const repo=path.join(f.root,"fixture-project");fs.mkdirSync(path.join(repo,".git"),{recursive:true});
  fs.writeFileSync(path.join(repo,".git","config"),'[remote "origin"]\nurl=https://github.com/example/fixture.git\n');
  const transcript=path.join(f.root,"fixture-native.jsonl");
  const projectQueuePath=path.join(f.root,"project.queue.jsonl");
  const row=(input,output,ts=TS)=>JSON.stringify({cwd:repo,timestamp:new Date(ts).toISOString(),requestId:"fixture-call",message:{
    id:"same-id",model:MODEL,usage:{input_tokens:input,output_tokens:output,cache_creation_input_tokens:0,cache_read_input_tokens:0}}})+"\n";
  const opts={trackerDir:f.root,forceV2:true};
  let store=await openCursorStore(opts);
  ensureGatewayObservationPolicy(store.cursors,new Date(TS-1000).toISOString());
  const parse=()=>parseClaudeIncremental({projectFiles:[transcript],cursors:store.cursors,queuePath:f.queuePath,projectQueuePath,source:"claude"});
  fs.writeFileSync(transcript,row(0,10));
  await parse(); await store.commit();
  assert.equal(queueTotal(f),10);
  assert.equal(queueTotal({queuePath:projectQueuePath}),10);
  assert.equal(Object.keys(store.cursors.gatewayObservations.claudePartialRequests).length,1);
  fs.appendFileSync(transcript,row(100,10,TS+40*60000)+row(100,10,TS+40*60000));
  store=await openCursorStore(opts);
  await parse(); await store.commit();
  assert.equal(queueTotal(f),110);
  assert.equal(queueTotal({queuePath:projectQueuePath}),110);
  assert.deepEqual(gatewayObservationView(store.cursors).claude_output_only,{requests:0,output_tokens:0});
  assert.deepEqual(store.cursors.gatewayObservations.claudePartialRequests,{});
  fs.appendFileSync(transcript,row(100,10,TS+40*60000));
  store=await openCursorStore(opts);await parse();assert.equal(queueTotal(f),110);
});

test("same-pass repeated Claude partial, then complete snapshot, adds neither duplicate output nor missing input", async t => {
  const f=fixture(t);
  const transcript=path.join(f.root,"fixture-claude-snapshots.jsonl");
  const row=(input,output)=>JSON.stringify({timestamp:new Date(TS).toISOString(),requestId:"request",
    message:{id:"identity",model:MODEL,usage:{input_tokens:input,output_tokens:output}}})+"\n";
  fs.writeFileSync(transcript,row(0,10)+row(0,10)+row(0,12)+row(100,12)+row(100,12));
  const c={};ensureGatewayObservationPolicy(c,new Date(TS-1000).toISOString());
  await parseClaudeIncremental({projectFiles:[transcript],cursors:c,queuePath:f.queuePath,source:"claude"});
  assert.equal(queueTotal(f),112);
  assert.equal(Object.keys(c.gatewayObservations.claudePartialRequests || {}).length,0);
  assert.deepEqual(gatewayObservationView(c).claude_output_only,{requests:0,output_tokens:0});
});

test("Claude resolves an unknown model into the verified model and newly proven project across a committed cursor generation", async t => {
  const f=fixture(t), repo=path.join(f.root,"fixture-project");
  fs.mkdirSync(path.join(repo,".git"),{recursive:true});
  fs.writeFileSync(path.join(repo,".git","config"),'[remote "origin"]\nurl=https://github.com/example/fixture.git\n');
  const transcript=path.join(f.root,"fixture-unknown-model.jsonl"), projectQueuePath=path.join(f.root,"project.queue.jsonl");
  const row=(input,output,model,cwd,ts=TS)=>JSON.stringify({...(cwd?{cwd}:{}),timestamp:new Date(ts).toISOString(),requestId:"known-call",message:{id:"known-message",...(model?{model}:{}),usage:{input_tokens:input,output_tokens:output}}})+"\n";
  let store=await openCursorStore({trackerDir:f.root,forceV2:true});ensureGatewayObservationPolicy(store.cursors,new Date(TS-1000).toISOString());
  const parse=()=>parseClaudeIncremental({projectFiles:[transcript],cursors:store.cursors,queuePath:f.queuePath,projectQueuePath,source:"claude"});
  fs.writeFileSync(transcript,row(0,10,null,null));await parse();await store.commit();
  assert.equal(queueTotal(f),10);assert.equal(queueTotal({queuePath:projectQueuePath}),0);
  fs.appendFileSync(transcript,row(100,10,MODEL,repo,TS+40*60000));
  store=await openCursorStore({trackerDir:f.root,forceV2:true});await parse();await store.commit();
  assert.equal(queueTotal(f),110);
  assert.equal(queueTotal({queuePath:projectQueuePath}),110);
  const lastByModel=new Map(fs.readFileSync(f.queuePath,"utf8").trim().split(/\n/).map(line=>{const r=JSON.parse(line);return [r.model,r.total_tokens];}));
  assert.equal(lastByModel.get("unknown"),0,"the original bucket is explicitly replaced, not duplicated");
  assert.equal(lastByModel.get(MODEL),110);
  assert.equal(Object.keys(store.cursors.gatewayObservations.claudePartialRequests || {}).length,0);
  fs.appendFileSync(transcript,row(100,10,MODEL,repo,TS+40*60000));
  store=await openCursorStore({trackerDir:f.root,forceV2:true});await parse();assert.equal(queueTotal(f),110);
  assert.equal(queueTotal({queuePath:projectQueuePath}),110);
});

test("a later reliable snapshot cannot move a previously attributed native request into another project", async t => {
  const f=fixture(t), dirs=["a","b"].map(name=>path.join(f.root,name));
  for(const [i,dir] of dirs.entries()){
    fs.mkdirSync(path.join(dir,".git"),{recursive:true});
    fs.writeFileSync(path.join(dir,".git","config"),`[remote "origin"]\nurl=https://github.com/example/fixture-${i}.git\n`);
  }
  const paths=dirs.map((dir,i)=>path.join(dir,`fixture-${i}.jsonl`));
  const row=(cwd,input,output)=>JSON.stringify({cwd,timestamp:new Date(TS).toISOString(),requestId:"same-call",message:{id:"same-msg",model:MODEL,usage:{input_tokens:input,output_tokens:output}}})+"\n";
  const opts={trackerDir:f.root,forceV2:true};let store=await openCursorStore(opts);ensureGatewayObservationPolicy(store.cursors,new Date(TS-1000).toISOString());
  const projectQueuePath=path.join(f.root,"projects.jsonl");
  const parse=files=>parseClaudeIncremental({projectFiles:files,cursors:store.cursors,queuePath:f.queuePath,projectQueuePath,source:"claude"});
  fs.writeFileSync(paths[0],row(dirs[0],0,10));await parse([paths[0]]);await store.commit();
  const first=JSON.parse(fs.readFileSync(projectQueuePath,"utf8").trim());assert.equal(first.total_tokens,10);
  fs.writeFileSync(paths[1],row(dirs[1],100,10));store=await openCursorStore(opts);await parse(paths);await store.commit();
  const lastByProject=new Map(fs.readFileSync(projectQueuePath,"utf8").trim().split(/\n/).map(line=>{let r=JSON.parse(line);return [r.project_key,r.total_tokens];}));
  assert.equal(lastByProject.size,1);assert.equal(lastByProject.get(first.project_key),110);
  assert.equal(queueTotal(f),110);
});

test("native request-only identity acquires a message id without double counting; the same known identity may correct output downward", async t => {
  const f=fixture(t), transcript=path.join(f.root,"fixture-request-only.jsonl");
  const row=(requestId,id,input,output,model=MODEL)=>JSON.stringify({timestamp:new Date(TS).toISOString(),...(requestId?{requestId}:{}),message:{...(id?{id}:{}),model,usage:{input_tokens:input,output_tokens:output}}})+"\n";
  let store=await openCursorStore({trackerDir:f.root,forceV2:true});ensureGatewayObservationPolicy(store.cursors,new Date(TS-1000).toISOString());
  const parse=()=>parseClaudeIncremental({projectFiles:[transcript],cursors:store.cursors,queuePath:f.queuePath,source:"claude"});
  fs.writeFileSync(transcript,row("request-a",null,0,10)+row("request-a",null,0,10));await parse();await store.commit();
  assert.equal(queueTotal(f),10);
  fs.appendFileSync(transcript,row("request-a","msg-a",100,10)+row("request-a",null,100,10)+row("request-a","msg-a",100,10));
  store=await openCursorStore({trackerDir:f.root,forceV2:true});await parse();await store.commit();assert.equal(queueTotal(f),110);
  // Reverse order: an explicit message, followed by the same request-only full snapshot.
  fs.appendFileSync(transcript,row("request-b","msg-b",0,10)+row("request-b",null,100,8));
  store=await openCursorStore({trackerDir:f.root,forceV2:true});await parse();assert.equal(queueTotal(f),218);
  // Explicit identity disagreement is not a valid completion; neither guess nor rebook it.
  fs.appendFileSync(transcript,row("request-c","msg-c",0,10)+row("request-d","msg-c",100,10)+row("request-c","other-msg",100,10));
  await parse();assert.equal(queueTotal(f),228);
  assert.deepEqual(gatewayObservationView(store.cursors).claude_output_only,{requests:1,output_tokens:10});
});

test("a pre-cutoff timestamp on the complete snapshot can resolve an already-authorized partial in both identity directions", async t => {
  const f=fixture(t), transcript=path.join(f.root,"fixture-cutoff-crossing.jsonl");
  const row=(requestId,id,input,output,ts)=>JSON.stringify({timestamp:new Date(ts).toISOString(),requestId,message:{...(id?{id}:{}),model:MODEL,usage:{input_tokens:input,output_tokens:output}}})+"\n";
  const opts={trackerDir:f.root,forceV2:true};let store=await openCursorStore(opts);ensureGatewayObservationPolicy(store.cursors,new Date(TS).toISOString());
  const parse=()=>parseClaudeIncremental({projectFiles:[transcript],cursors:store.cursors,queuePath:f.queuePath,source:"claude"});
  const post=TS+1000, pre=TS-60*60000;
  fs.writeFileSync(transcript,row("request-a",null,0,10,post));await parse();await store.commit();assert.equal(queueTotal(f),10);
  fs.appendFileSync(transcript,row("request-a","msg-a",100,10,pre)+row("request-a","msg-a",100,10,pre));
  store=await openCursorStore(opts);await parse();await store.commit();assert.equal(queueTotal(f),110);
  fs.appendFileSync(transcript,row("request-b","msg-b",0,10,post));store=await openCursorStore(opts);await parse();await store.commit();assert.equal(queueTotal(f),120);
  fs.appendFileSync(transcript,row("request-b",null,100,10,pre)+row("request-b",null,100,10,pre));
  store=await openCursorStore(opts);await parse();await store.commit();assert.equal(queueTotal(f),220);
  const bookedHours=new Set(fs.readFileSync(f.queuePath,"utf8").trim().split(/\n/).map(line=>JSON.parse(line).hour_start));
  assert.deepEqual([...bookedHours],[new Date(Math.floor(post/(30*60000))*30*60000).toISOString()],"the existing receipt's accounting bucket is retained");
  // The old timestamp cannot independently authorize a new output-only row,
  // and a legal unrelated complete record still follows its old native contract.
  fs.appendFileSync(transcript,row("unrelated-pre",null,0,99,pre)+row("unrelated-full","unrelated-msg",40,5,pre));
  store=await openCursorStore(opts);await parse();await store.commit();assert.equal(queueTotal(f),265);
  assert.deepEqual(gatewayObservationView(store.cursors).claude_output_only,{requests:0,output_tokens:0});
  assert.deepEqual(gatewayObservationView(store.cursors).claude_unattributed_output,{requests:0,output_tokens:0});
  assert.equal(Object.keys(store.cursors.gatewayObservations.claudePartialRequests || {}).length,0);
  await parse();assert.equal(queueTotal(f),265);
});

test("output-only snapshots with no native identity remain observation-only and do not disable normal identity-less complete records", async t => {
  const f=fixture(t), transcript=path.join(f.root,"fixture-unattributed.jsonl");
  const row=(input,output)=>JSON.stringify({timestamp:new Date(TS).toISOString(),message:{model:MODEL,usage:{input_tokens:input,output_tokens:output}}})+"\n";
  const c={};ensureGatewayObservationPolicy(c,new Date(TS-1000).toISOString());
  fs.writeFileSync(transcript,row(0,10)+row(100,10));
  await parseClaudeIncremental({projectFiles:[transcript],cursors:c,queuePath:f.queuePath,source:"claude"});
  assert.equal(queueTotal(f),110);
  assert.deepEqual(gatewayObservationView(c).claude_unattributed_output,{requests:1,output_tokens:10});
  assert.deepEqual(gatewayObservationView(c).claude_output_only,{requests:0,output_tokens:0});
  await parseClaudeIncremental({projectFiles:[transcript],cursors:c,queuePath:f.queuePath,source:"claude"});
  assert.equal(queueTotal(f),110);assert.deepEqual(gatewayObservationView(c).claude_unattributed_output,{requests:1,output_tokens:10});
});

test("fresh Claude ground-truth initialization uses the same partial identity and model migration contract", async t => {
  const f=fixture(t), dir=path.join(f.root,"fresh-fixtures");fs.mkdirSync(dir);
  const transcript=path.join(dir,"native.jsonl");
  const row=(id,input,output,model)=>JSON.stringify({timestamp:new Date(TS-1000).toISOString(),requestId:"fresh-request",message:{...(id?{id}:{}),...(model?{model}:{}),usage:{input_tokens:input,output_tokens:output}}})+"\n";
  const {repairClaudeQueueFromGroundTruth}=getClaudeRepairProbe();
  fs.writeFileSync(transcript,row(null,0,10,null)+row("fresh-message",100,8,MODEL));
  const c={migrations:{},gatewayObservations:{version:1,policyStartedAt:new Date(TS).toISOString(),preserveLegacyHistory:false,legacyGatewayRisk:false,gateways:{}}};
  await repairClaudeQueueFromGroundTruth({cursors:c,queuePath:f.queuePath,rootDirs:[dir]});
  assert.equal(queueTotal(f),108);assert.deepEqual(gatewayObservationView(c).claude_output_only,{requests:0,output_tokens:0});
  assert.equal(Object.keys(c.gatewayObservations.claudePartialRequests || {}).length,0);
  await parseClaudeIncremental({projectFiles:[transcript],cursors:c,queuePath:f.queuePath,source:"claude"});assert.equal(queueTotal(f),108);
});

test("strict legacy cursor summary distinguishes real absence, malformed content and unreadable path", async t => {
  const f=fixture(t), cursorsPath=path.join(f.root,"cursors.json");
  assert.equal((await readCursorStateSummary({trackerDir:f.root,strictCurrentGeneration:true})).cursors,null);
  fs.writeFileSync(cursorsPath,JSON.stringify({files:{},agent2api:{lastRowId:3}}));
  assert.equal((await readCursorStateSummary({trackerDir:f.root,strictCurrentGeneration:true})).cursors.agent2api.lastRowId,3);
  fs.writeFileSync(cursorsPath,"{broken");
  await assert.rejects(readCursorStateSummary({trackerDir:f.root,strictCurrentGeneration:true}),/Legacy cursor state is unavailable/);
  fs.writeFileSync(cursorsPath,"null");
  await assert.rejects(readCursorStateSummary({trackerDir:f.root,strictCurrentGeneration:true}),/Legacy cursor state is unavailable/);
  fs.unlinkSync(cursorsPath);fs.mkdirSync(cursorsPath);
  await assert.rejects(readCursorStateSummary({trackerDir:f.root,strictCurrentGeneration:true}),/Legacy cursor state is unavailable/);
  // A non-directory at the manifest parent is corruption, not true absence.
  fs.writeFileSync(path.join(f.root,"cursor-store-v2"),"blocked manifest directory");
  await assert.rejects(readCursorStateSummary({trackerDir:f.root,strictCurrentGeneration:true}),/Current cursor manifest is unavailable/);
});

test("pending Claude historical repair is deferred only for plausible old gateway overlap; old marker and bytes remain unchanged", async t => {
  const f=fixture(t);
  const {repairClaudeQueueFromGroundTruth,CLAUDE_GROUND_TRUTH_REPAIR_KEY:key}=getClaudeRepairProbe();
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
  const {repairClaudeQueueFromGroundTruth,CLAUDE_GROUND_TRUTH_REPAIR_KEY:key}=getClaudeRepairProbe();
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
  fs.appendFileSync(transcript,JSON.stringify({timestamp:new Date(TS+1000).toISOString(),message:{
    id:"fresh-older-unbooked",model:MODEL,usage:{input_tokens:100,output_tokens:13,cache_read_input_tokens:0,cache_creation_input_tokens:0}}})+"\n");
  await parseClaudeIncremental({projectFiles:[transcript],queuePath:f.queuePath,cursors:c,source:"claude"});
  assert.equal(queueTotal(f),113);
  assert.deepEqual(gatewayObservationView(c).claude_output_only,{requests:0,output_tokens:0});
  // An existing, independent repair with no legacy gateway overlap is not
  // disabled merely because it already has a Claude accounting history.
  const other={migrations:{},gatewayObservations:{version:1,policyStartedAt:new Date(TS).toISOString(),preserveLegacyHistory:true,legacyGatewayRisk:false,gateways:{}}};
  await repairClaudeQueueFromGroundTruth({cursors:other,queuePath:f.queuePath,rootDirs:[dir]});
  assert.ok(other.migrations[key]);
  assert.equal(gatewayObservationView(other).legacy_claude_repair_deferred,false);
  assert.equal(queueTotal(f),113);
  assert.deepEqual(gatewayObservationView(other).claude_output_only,{requests:0,output_tokens:0});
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
