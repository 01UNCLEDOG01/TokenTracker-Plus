const fs=require("node:fs/promises");
const path=require("node:path");
const os=require("node:os");
const http=require("node:http");
const Module=require("node:module");
const {randomUUID,createHmac,createHash}=require("node:crypto");
const {gunzipSync}=require("node:zlib");
const {build}=require("esbuild");
const {PGlite}=require("@electric-sql/pglite");
const {install}=require("../../scripts/self-host/install.cjs");
const {buildFunctions}=require("../../scripts/self-host/build-functions.cjs");
const {privateFunctions,steps:manifestSteps,read:manifestRead}=require("../../scripts/self-host/manifest.cjs");
const root=path.resolve(__dirname,"../..");
const bundleCache=new Map();
let baseDbDumpPromise=null;
let builtFunctionsCachePromise=null;
async function getBaseInstalledDbDump() {
  if(!baseDbDumpPromise) {
    baseDbDumpPromise=(async()=>{
      const seedDb=await platform();
      try {
        await install(seedDb);
        await install(seedDb);
        return await seedDb.dumpDataDir("none");
      } finally {
        await seedDb.close();
      }
    })();
    baseDbDumpPromise.catch(()=>{baseDbDumpPromise=null;});
  }
  const dump=await baseDbDumpPromise;
  const db=new PGlite({loadDataDir:dump});
  await db.waitReady;
  return db;
}
async function materializeBuiltFunctions(directory) {
  if(!builtFunctionsCachePromise) {
    builtFunctionsCachePromise=(async()=>{
      const seedDir=await fs.mkdtemp(path.join(os.tmpdir(),"tokentracker-fn-seed-"));
      try {
        const manifest=await buildFunctions(seedDir);
        const files=new Map();
        for(const entry of manifest.functions) {
          files.set(entry.file,await fs.readFile(path.join(seedDir,entry.file),"utf8"));
        }
        files.set("functions.json",await fs.readFile(path.join(seedDir,"functions.json"),"utf8"));
        return {manifest,files};
      } finally {
        await fs.rm(seedDir,{recursive:true,force:true});
      }
    })();
    builtFunctionsCachePromise.catch(()=>{builtFunctionsCachePromise=null;});
  }
  const cached=await builtFunctionsCachePromise;
  await fs.mkdir(directory,{recursive:true});
  await Promise.all(Array.from(cached.files.entries(),([name,content])=>fs.writeFile(path.join(directory,name),content)));
  return cached.manifest;
}
const identifier=value=>{if(!/^[a-z_][a-z0-9_]*$/i.test(value.trim()))throw Error("Unsupported SQL identifier");return '"'+value.trim()+'"';};
async function platform() {
  const db=new PGlite();
  await db.exec(`CREATE ROLE anon;CREATE ROLE authenticated;CREATE ROLE service_role;CREATE ROLE project_admin BYPASSRLS;
    CREATE SCHEMA auth;CREATE TABLE auth.users(id uuid PRIMARY KEY);
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$SELECT nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
    GRANT USAGE ON SCHEMA auth TO project_admin;
    GRANT SELECT(id) ON auth.users TO project_admin;`);
  return db;
}
async function fixture(options={}) {
  let db=null;
  let directory=null;
  let server=null;
  let serverListening=false;
  const originalFetch=globalThis.fetch;
  const previousDeno=globalThis.Deno;
  try {
  if(options&&options.withArchive) {
    db=await platform();
    const allSteps=manifestSteps();
    const preIds=["01-private-baseline","02-account-sessions","03-device-identity","04-private-aggregation","04b-deepseek-time-priced-patterns","04c-self-host-public-face","04d-public-views-revoke","04e-achievement-badges","04f-user-settings-name","20261003120000_cloud-subscriptions","20261004120000_cloud-machine-access","10-self-hosted-policy","11-token-environment-validation","19-account-badges"];
    for(const s of allSteps.filter(x=>preIds.includes(x.id)))await db.exec(s.sql);
    await db.exec(manifestRead("supabase/migrations/20261209000700_tokentracker_leaderboard_refresh_rpcs.sql").replace(/\bservice_role\b/g,"project_admin"));
    await db.exec(manifestRead("migrations/20260904083630_add-single-scan-account-usage-candidate.sql").replaceAll("account_usage_grouped_single_scan_candidate","account_usage_grouped"));
    await db.exec(manifestRead("migrations/20261005120000_cloud-usage-archive.sql"));
    for(const s of allSteps.filter(x=>!preIds.includes(x.id)))await db.exec(s.sql);
  } else {
    db=await getBaseInstalledDbDump();
  }
  directory=await fs.mkdtemp(path.join(os.tmpdir(),"tokentracker-self-host-"));
  const manifest=await materializeBuiltFunctions(directory);
  const resolveSdk=typeof options.resolveSdk==="function"
    ? options.resolveSdk
    : ()=>require.resolve("@insforge/sdk",{paths:[path.join(root,"dashboard")]});
  const sdk=path.join(path.dirname(resolveSdk()),"index.mjs");
  const handlers={};
  // W5-R1: mount the real refresh handler and the two real public read
  // handlers. They are edge functions in production, not private functions,
  // but the isolated host must exercise the actual code rather than a
  // reimplementation.
  const compileHandler=async (outputName,entryPoint,strict=false)=>{
    const filename=path.join(directory,outputName+".js");
    const entrySource=await fs.readFile(entryPoint,"utf8");
    const sourceTag=entryPoint.startsWith(directory)?outputName:entryPoint;
    const cacheKey=`${sourceTag}:${strict?1:0}:${createHash("sha256").update(entrySource).digest("hex")}`;
    let code=bundleCache.get(cacheKey);
    if(code===undefined) {
      const output=await build({entryPoints:[entryPoint],bundle:true,write:false,format:"cjs",platform:"node",target:"node20",logLevel:"silent",
        alias:{"npm:@insforge/sdk":sdk,"npm:@insforge/sdk@1.4.5":sdk},
        ...(strict?{plugins:[{name:"locked-self-host-fixture-imports",setup(builder){
          builder.onResolve({filter:/^npm:/},args=>{
            const match=args.path.match(/^npm:((?:@[^/]+\/)?[^@/]+)@([^/]+)(\/.*)?$/);
            if(!match)throw Error("Unpinned self-host fixture dependency: "+args.path);
            if(match[1]==="@insforge/sdk")return {path:sdk};
            return {path:require.resolve(match[1]+(match[3]||""),{paths:[path.join(root,"node_modules/urllib"),root]})};
          });
        }}]}:{})});
      code=output.outputFiles[0].text;
      bundleCache.set(cacheKey,code);
    }
    const compiled=new Module(filename,module);compiled.filename=filename;compiled.paths=Module._nodeModulePaths(path.dirname(filename));
    compiled._compile(code,filename);
    handlers[outputName]=compiled.exports.default||compiled.exports;
  };
  for(const slug of privateFunctions) {
    await compileHandler(slug,path.join(directory,slug+".js"),true);
  }

  // W5-R1-VERIFY: default-off fault injection and request recording. Rules are
  // matched against the REAL HTTP request the handler makes (RPC name, table,
  // method, nth call, and PostgREST cursor). Nothing here reimplements refresh.
  const faults=[];
  const mutations=[];
  const requestLog=[];
  const tableLimits=new Map();
  const ruleMatches=(rule,desc)=>{
    if(rule.enabled===false)return false;
    if(rule.type==="rpc"&&desc.rpc!==rule.name)return false;
    if(rule.type==="table"&&desc.table!==rule.name)return false;
    if(rule.type==="function"&&desc.function!==rule.name)return false;
    if(rule.method&&rule.method.toUpperCase()!==desc.method)return false;
    if(rule.onConflict!==undefined&&String(desc.onConflict||"")!==String(rule.onConflict))return false;
    if(rule.limit!==undefined&&String(desc.limit||"")!==String(rule.limit))return false;
    if(rule.offset!==undefined&&String(Number(desc.offset||0))!==String(Number(rule.offset)))return false;
    rule.count=(rule.count||0)+1;
    return !rule.call||rule.call===rule.count;
  };
  const fireRule=(rules,desc)=>{
    const rule=rules.find(candidate=>ruleMatches(candidate,desc));
    if(!rule)return null;
    if(rule.once!==false)rule.enabled=false;
    return rule;
  };
  const control={
    fail({rpc,table,function:fn,method,call=1,status=500,body,once=true,onConflict,limit,offset}={}){
      const type=rpc?"rpc":table?"table":fn?"function":null;
      if(!type)throw Error("fail rule needs rpc, table or function");
      const rule={type,name:rpc||table||fn,method:method?.toUpperCase(),call,status,body:body||{code:"INJECTED_FAILURE",message:"Injected "+type+" failure"},once,onConflict,limit,offset,count:0,enabled:true};
      faults.push(rule);return rule;
    },
    mutate({rpc,table,function:fn,method,call=1,once=true,onConflict,limit,offset,apply}={}){
      const type=rpc?"rpc":table?"table":fn?"function":null;
      if(!type||typeof apply!=="function")throw Error("mutate rule needs rpc/table/function and apply");
      const rule={type,name:rpc||table||fn,method:method?.toUpperCase(),call,once,onConflict,limit,offset,apply,count:0,enabled:true};
      mutations.push(rule);return rule;
    },
    tableLimit(table,rows){tableLimits.set(table,rows);},
    clear(){faults.length=0;mutations.length=0;tableLimits.clear();},
    requests(filter={}){
      return requestLog.filter(entry=>Object.entries(filter).every(([key,value])=>entry[key]===value)).map(entry=>JSON.parse(JSON.stringify(entry)));
    },
    clearRequests(){requestLog.length=0;},
  };


  const secret="isolated-self-host-fixture-"+randomUUID();let base;
  const token=(sub,role="authenticated",exp=Math.floor(Date.now()/1000)+3600)=>{
    const header=Buffer.from(JSON.stringify({alg:"HS256"})).toString("base64url");
    const body=Buffer.from(JSON.stringify({sub,role,exp})).toString("base64url");
    return `${header}.${body}.${createHmac("sha256",secret).update(`${header}.${body}`).digest("base64url")}`;
  };
  const env={INSFORGE_SERVICE_ROLE_KEY:token(randomUUID(),"project_admin"),ANON_KEY:token(randomUUID(),"anon"),
    JWT_SECRET:secret,TOKENTRACKER_CLOUD_ENVIRONMENT:"live",TOKENTRACKER_DASHBOARD_URL:"https://private.example.test"};
  const serverCredential=env.INSFORGE_SERVICE_ROLE_KEY;
  server=http.createServer(async(req,res)=>{
    let raw="";for await(const chunk of req)raw+=chunk;
    const url=new URL(req.url,base);
    const params=Object.fromEntries(url.searchParams);
    const rpcPath="/api/database/rpc/";
    const isRpc=url.pathname.startsWith(rpcPath);
    const isFunction=url.pathname.startsWith("/functions/");
    const target=isFunction?url.pathname.split("/").pop():isRpc?url.pathname.slice(rpcPath.length):url.pathname.split("/").pop();
    const parsedBody=(()=>{if(!raw)return null;try{return JSON.parse(raw);}catch{return raw.slice(0,200);}})();
    const entry={at:new Date().toISOString(),method:req.method,path:url.pathname,params,rpc:isRpc?target:null,
      table:!isRpc&&!isFunction?target:null,function:isFunction?target:null,body:parsedBody,
      authorized:Boolean(req.headers.authorization),onConflict:params.on_conflict||null,
      limit:params.limit||null,offset:params.offset||null,status:null,rowCount:null};
    requestLog.push(entry);
    const send=(status,value,headers={"Content-Type":"application/json"})=>{
      entry.status=status;
      res.writeHead(status,headers);
      res.end(Buffer.isBuffer(value)?value:(typeof value==="string"?value:JSON.stringify(value)));
    };
    const desc={rpc:entry.rpc,table:entry.table,function:entry.function,method:req.method,
      onConflict:entry.onConflict,limit:entry.limit,offset:entry.offset};
    try {
      if(isFunction) {
        const injected=fireRule(faults,desc);
        if(injected){send(injected.status,injected.body);return;}
        const handler=handlers[target];
        if(!handler){send(404,{error:"Function not installed"});return;}
        const result=await handler(new Request(url,{method:req.method,headers:req.headers,...(raw?{body:raw}:{})}));
        const headers=Object.fromEntries(result.headers);
        let body=Buffer.from(await result.arrayBuffer());
        // The legacy /functions gateway decompresses edge gzip and sends
        // identity to clients, recomputing the wire shape. Preserve that
        // platform behaviour in the isolated host.
        if(String(headers["content-encoding"]||"").toLowerCase()==="gzip") {
          body=gunzipSync(body);
          delete headers["content-encoding"];
          delete headers["content-length"];
          delete headers.etag;
        }
        send(result.status,body,headers);return;
      }
      if(req.headers.authorization!=="Bearer "+serverCredential){send(403,{message:"server role required"});return;}
      const injected=fireRule(faults,desc);
      if(injected){send(injected.status,injected.body);return;}
      const mutation=fireRule(mutations,desc);
      let out;
      await db.transaction(async tx=>{
        await tx.exec("SET LOCAL ROLE project_admin");
        if(isRpc) {
          const args=parsedBody&&typeof parsedBody==="object"&&!Array.isArray(parsedBody)?parsedBody:{};
          const names=Object.keys(args);
          const values=names.map(name=>args[name]&&typeof args[name]==="object"&&!Array.isArray(args[name])?JSON.stringify(args[name]):args[name]);
          const result=await tx.query(`SELECT ${identifier(target)}(${names.map((name,index)=>identifier(name)+" => $"+(index+1)).join(",")}) AS r`,values);
          out={status:200,body:result.rows[0].r};return;
        }
        const table=identifier(target);const args=[];const filters=[];
        for(const [key,value]of Object.entries(params)) {
          if(["select","order","limit","offset","columns","on_conflict"].includes(key))continue;
          const column=identifier(key);
          if(value==="is.null")filters.push(column+" IS NULL");
          else if(value==="not.is.null")filters.push(column+" IS NOT NULL");
          else if(value.startsWith("in.(")){args.push(value.slice(4,-1).split(","));filters.push(column+"::text=ANY($"+args.length+"::text[])");}
          else {const at=value.indexOf(".");const op={eq:"=",neq:"<>",gte:">=",gt:">",lte:"<=",lt:"<"}[value.slice(0,at)];if(!op)throw Error("Unsupported SQL filter "+key);args.push(value.slice(at+1));filters.push(column+op+"$"+args.length);}
        }
        const where=filters.length?" WHERE "+filters.join(" AND "):"";
        const selection=params.select||"*";const selected=selection==="*"?"*":selection.split(",").map(identifier).join(",");
        let result;
        if(req.method==="POST") {
          const rows=parsedBody;if(!Array.isArray(rows))throw Error("Expected SDK array insert");
          const names=Object.keys(rows[0]);const values=rows.flatMap(row=>names.map(name=>row[name]));
          // PostgREST upsert: POST with on_conflict=<cols> means INSERT ... ON
          // CONFLICT DO UPDATE (same semantics as local-backend's emulation —
          // badge-sync and public-visibility upsert through this fixture).
          const onConflict=params.on_conflict;
          const insertInto=`INSERT INTO ${table} (${names.map(identifier).join(",")}) VALUES ${rows.map((_,row)=>"("+names.map((_,column)=>"$"+(row*names.length+column+1)).join(",")+")").join(",")}`;
          if(onConflict) {
            const conflictNames=onConflict.split(",").map(col=>col.trim());
            const updateCols=names.filter(name=>!conflictNames.includes(name));
            const doUpdate=updateCols.length?" DO UPDATE SET "+updateCols.map(name=>identifier(name)+"=EXCLUDED."+identifier(name)).join(","):" DO NOTHING";
            result=await tx.query(`${insertInto} ON CONFLICT (${conflictNames.map(identifier).join(",")})${doUpdate} RETURNING *`,values);
          } else {
            result=await tx.query(`${insertInto} RETURNING *`,values);
          }
        } else if(req.method==="DELETE") {
          result=await tx.query(`DELETE FROM ${table}${where} RETURNING ${selected}`,args);
        } else if(req.method==="PATCH") {
          const values=parsedBody;const names=Object.keys(values);const initial=args.length;args.push(...names.map(name=>values[name]));
          result=await tx.query(`UPDATE ${table} SET ${names.map((name,index)=>identifier(name)+"=$"+(initial+index+1)).join(",")}${where} RETURNING ${selected}`,args);
        } else {
          let sql=`SELECT ${selected} FROM ${table}${where}`;
          if(params.order)sql+=" ORDER BY "+params.order.split(",").map(part=>{const [name,direction]=part.split(".");return identifier(name)+(direction==="desc"?" DESC":" ASC");}).join(",");
          const requestedLimit=Math.min(1000,Number(params.limit)||100);
          const serverLimit=tableLimits.get(target);
          const effectiveLimit=serverLimit?Math.min(requestedLimit,Number(serverLimit)):requestedLimit;
          sql+=" LIMIT "+effectiveLimit+" OFFSET "+(Number(params.offset)||0);
          result=await tx.query(sql,args);
        }
        if(req.headers.accept?.includes("vnd.pgrst.object")) {
          if(result.rows.length!==1){out={status:406,body:{code:"PGRST116",message:"No single object",details:"The result contains "+result.rows.length+" rows"}};return;}
          out={status:200,body:result.rows[0]};return;
        }
        out={status:200,body:result.rows};
      });
      if(Array.isArray(out.body)){entry.rowCount=out.body.length;entry.rows=out.body;}
      // Mutation runs AFTER the read transaction commits, so the next RPC
      // genuinely observes the revised isolated data.
      if(mutation)await mutation.apply(db,{request:entry,response:out,context:desc});
      out.status===406?send(406,out.body):send(out.status,out.body);
    } catch(error){if(process.env.TOKENTRACKER_SELF_HOST_FIXTURE_DEBUG)console.error(error.message);send(500,{code:error.code||"SELF_HOST_SQL",message:error.message});}
  });
  await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));serverListening=true;base="http://127.0.0.1:"+server.address().port;env.INSFORGE_BASE_URL=base;
  globalThis.Deno={env:{get:key=>env[key]}};
  // Compile/mount the real edge handlers AFTER Deno.env exists.
  await compileHandler("tokentracker-leaderboard-refresh",path.join(root,"dashboard/edge-patches/tokentracker-leaderboard-refresh.ts"));
  await compileHandler("tokentracker-leaderboard",path.join(root,"dashboard/edge-patches/tokentracker-leaderboard.ts"));
  await compileHandler("tokentracker-leaderboard-profile",path.join(root,"dashboard/edge-patches/tokentracker-leaderboard-profile.ts"));
  await compileHandler("tokentracker-account-summary",path.join(root,"dashboard/edge-patches/tokentracker-account-summary.ts"));
  await compileHandler("tokentracker-account-model-breakdown",path.join(root,"dashboard/edge-patches/tokentracker-account-model-breakdown.ts"));
  await compileHandler("tokentracker-account-daily",path.join(root,"dashboard/edge-patches/tokentracker-account-daily.ts"));
  await compileHandler("tokentracker-account-hourly",path.join(root,"dashboard/edge-patches/tokentracker-account-hourly.ts"));
  await compileHandler("tokentracker-account-monthly",path.join(root,"dashboard/edge-patches/tokentracker-account-monthly.ts"));
  await compileHandler("tokentracker-account-heatmap",path.join(root,"dashboard/edge-patches/tokentracker-account-heatmap.ts"));
  await compileHandler("tokentracker-account-devices",path.join(root,"dashboard/edge-patches/tokentracker-account-devices.ts"));
  globalThis.fetch=async(input,init)=>{const url=new URL(typeof input==="string"?input:input.url||input.href);if(url.origin!==base)throw Error("Self-host fixture attempted another backend");return originalFetch(input,init);};
  const installRefreshSchema=async()=>{
    const role=await db.query("SELECT 1 FROM pg_roles WHERE rolname='service_role'");
    if(!role.rows.length)await db.exec("CREATE ROLE service_role;");
    const files=[
      "supabase/migrations/20261209000700_tokentracker_leaderboard_refresh_rpcs.sql",
      "supabase/migrations/20261213180000_leaderboard_canonical_usage.sql",
      "supabase/migrations/20261213190000_leaderboard_trae_coverage_and_cursor.sql",
      "supabase/migrations/20261213200000_leaderboard_pricing_components.sql",
      "supabase/migrations/20261213210000_account_pricing_components.sql",
      "supabase/migrations/20261213220000_account_canonical_pricing.sql",
      "supabase/migrations/20261214120000_leaderboard_reported_costs.sql",
      "supabase/migrations/20261214130000_leaderboard_total_cut.sql",
      "supabase/migrations/20261214140000_leaderboard_pricing_history.sql",
      "supabase/migrations/20261214150000_leaderboard_pricing_history_integration.sql",
      "supabase/migrations/20261214160000_leaderboard_cold_hot_close.sql",
      "supabase/migrations/20261214180000_leaderboard_w7_reliability.sql",
      "supabase/migrations/20261214200000_leaderboard_w7_close.sql",
      "supabase/migrations/20261215000000_leaderboard_w8_parity_and_triggers.sql",
    ];
    for(const file of files)await db.exec(await fs.readFile(path.join(root,file),"utf8"));
    await db.exec("GRANT USAGE ON SCHEMA public TO project_admin, service_role; GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO project_admin; GRANT ALL ON ALL TABLES IN SCHEMA public TO project_admin;");
  };
  return {db,env,manifest,base,token,control,installRefreshSchema,
    user:async()=>{const id=randomUUID();await db.query("INSERT INTO auth.users VALUES($1)",[id]);return id;},
    request:async(slug,value,owner,query={})=>{
      const url=new URL(base+"/functions/"+slug);
      for(const [key,item]of Object.entries(query))url.searchParams.set(key,String(item));
      const response=await originalFetch(url,{method:value===undefined?"GET":"POST",
        headers:{...(owner?{Authorization:"Bearer "+(/^[0-9a-f-]{36}$/i.test(owner)?token(owner):owner)}:{}),"Content-Type":"application/json"},
        ...(value===undefined?{}:{body:JSON.stringify(value)})});return {response,data:await response.json()};
    },
    close:async()=>{globalThis.fetch=originalFetch;if(previousDeno===undefined)delete globalThis.Deno;else globalThis.Deno=previousDeno;
      await new Promise(resolve=>server.close(resolve));await db.close();await fs.rm(directory,{recursive:true,force:true});},
  };
  } catch (error) {
    globalThis.fetch=originalFetch;
    if(previousDeno===undefined)delete globalThis.Deno;else globalThis.Deno=previousDeno;
    if(server&&serverListening)await new Promise(resolve=>server.close(()=>resolve()));
    if(db)await db.close().catch(()=>{});
    if(directory)await fs.rm(directory,{recursive:true,force:true}).catch(()=>{});
    throw error;
  }
}
module.exports={platform,fixture};
