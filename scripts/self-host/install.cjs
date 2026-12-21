const fs=require("node:fs/promises");
const path=require("node:path");
const {createHash}=require("node:crypto");
const manifest=require("./manifest.cjs");
const HISTORICAL_SELF_HOST_CRLF_CHECKSUMS=Object.freeze({
  "39-leaderboard-canonical-usage":"e8877649adf3deeb418f901b0385f6b0707d0114e9bb504f498a556b9605f2ef",
  "41-leaderboard-trae-pricing-components":"c5399286cf5a6a1f0436015550101ed36f66c6df7c45346a12edff28b626878b",
});
const normalizeLineEndings=sql=>String(sql).replace(/\r\n/g,"\n");
const digest=sql=>createHash("sha256").update(normalizeLineEndings(sql)).digest("hex");
const acceptedChecksumsForStep=(stepId,normalizedSql)=>{
  const canonical=digest(normalizedSql);
  const historical=HISTORICAL_SELF_HOST_CRLF_CHECKSUMS[stepId];
  if(historical&&createHash("sha256").update(normalizedSql.replace(/\n/g,"\r\n")).digest("hex")===historical) {
    return [canonical,historical];
  }
  return [canonical];
};
const literal=value=>"'"+value.replaceAll("'","''")+"'";
function buildSql({transactional=true}={}) {
  const preflight=`DO $preflight$ BEGIN
    IF to_regclass('auth.users') IS NULL OR to_regprocedure('auth.uid()') IS NULL OR
      NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') OR
      NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') OR
      NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'project_admin' AND rolbypassrls) THEN
      RAISE EXCEPTION 'Install the compatible InsForge auth schema and API roles first';
    END IF;
    IF NOT has_schema_privilege('project_admin','auth','USAGE') OR
      NOT has_column_privilege('project_admin','auth.users','id','SELECT') THEN
      RAISE EXCEPTION 'The InsForge server role must be able to verify auth.users.id';
    END IF;
    IF to_regclass('public.tokentracker_self_host_installations') IS NULL AND
      (to_regclass('public.tokentracker_devices') IS NOT NULL OR to_regclass('public.tokentracker_cloud_policy') IS NOT NULL) THEN
      RAISE EXCEPTION 'This clean installer refuses an existing unregistered TokenTracker database';
    END IF;
  END $preflight$;
  CREATE TABLE IF NOT EXISTS public.tokentracker_self_host_installations(
    step text PRIMARY KEY,checksum text NOT NULL,installed_at timestamptz NOT NULL DEFAULT clock_timestamp());
  ALTER TABLE public.tokentracker_self_host_installations ENABLE ROW LEVEL SECURITY;
  REVOKE ALL ON public.tokentracker_self_host_installations FROM PUBLIC,anon,authenticated;
  GRANT ALL ON public.tokentracker_self_host_installations TO project_admin;`;
  const steps=manifest.steps().map(step=>{
    const normalizedSql=normalizeLineEndings(step.sql);
    const checksum=digest(normalizedSql);
    const accepted=acceptedChecksumsForStep(step.id,normalizedSql);
    const mismatch=accepted.length===1?`v_checksum <> ${literal(accepted[0])}`:`v_checksum NOT IN (${accepted.map(literal).join(",")})`;
    return `DO $install$ DECLARE v_checksum text; BEGIN
      SELECT checksum INTO v_checksum FROM public.tokentracker_self_host_installations WHERE step = ${literal(step.id)};
      IF FOUND AND ${mismatch} THEN RAISE EXCEPTION 'Installed step has changed: %',${literal(step.id)}; END IF;
      IF NOT FOUND THEN
        EXECUTE ${literal(normalizedSql)};
        INSERT INTO public.tokentracker_self_host_installations(step,checksum) VALUES (${literal(step.id)},${literal(checksum)});
      END IF;
    END $install$;`;
  });
  const verify=`DO $verify$ DECLARE v_name text; BEGIN
    FOREACH v_name IN ARRAY ARRAY['tokentracker_devices','tokentracker_device_codes','tokentracker_device_tokens',
      'tokentracker_hourly','tokentracker_device_machine','tokentracker_account_session_states','tokentracker_cloud_machines',
      'tokentracker_account_trae_evidence'] LOOP
      IF to_regclass('public.'||v_name) IS NULL THEN RAISE EXCEPTION 'Installed table is missing: %',v_name; END IF;
    END LOOP;
    FOREACH v_name IN ARRAY ARRAY['cloud_membership(uuid,text)','cloud_account_access(uuid,text,text)',
      'cloud_ingest_usage(text,text,jsonb,jsonb,text)','cloud_ingest_usage(text,text,jsonb,jsonb,text,jsonb)','cloud_issue_device_token(uuid,text,text,text,text,text[],uuid,text,boolean,text)',
      'account_summary_wire(uuid,uuid,timestamptz,timestamptz,text,integer,text,text)',
      'account_daily_wire(uuid,uuid,timestamptz,timestamptz,text,integer,text,text)',
      'account_heatmap_wire(uuid,uuid,timestamptz,timestamptz,text,integer,text,text)',
      'account_model_breakdown_wire(uuid,uuid,timestamptz,timestamptz,text,integer,text,text)',
      'self_host_usage_hourly_dedup(uuid)'] LOOP
      IF to_regprocedure('public.'||v_name) IS NULL THEN RAISE EXCEPTION 'Installed function is missing: %',v_name; END IF;
      IF has_function_privilege('anon','public.'||v_name,'EXECUTE') OR
        has_function_privilege('authenticated','public.'||v_name,'EXECUTE') THEN
        RAISE EXCEPTION 'Private function is exposed to a client role: %',v_name;
      END IF;
    END LOOP;
  END $verify$;`;
  const sql=[preflight,...steps,verify,`UPDATE public.tokentracker_cloud_policy SET hosting_mode = 'self_hosted',phase = 'active',launch_at = coalesce(launch_at,clock_timestamp());\nNOTIFY pgrst,'reload schema';`].join("\n\n");
  return transactional
    ? "BEGIN;\nSELECT pg_advisory_xact_lock(hashtextextended('tokentracker:self-host-install',0));\n"+sql+"\nCOMMIT;"
    : sql;
}
async function install(db) {
  return db.transaction(async tx=>{
    await tx.exec("SELECT pg_advisory_xact_lock(hashtextextended('tokentracker:self-host-install',0))");
    await tx.exec(buildSql({transactional:false}));
  });
}
function buildMigrationSql() {
  return "SELECT pg_advisory_xact_lock(hashtextextended('tokentracker:self-host-install',0));\n"+buildSql({transactional:false});
}
async function main() {
  const args=process.argv.slice(2);
  const migration=args[0]==="--migration";
  const flagged=migration||args[0]==="--sql";
  const output=args[flagged?1:0];
  if(!output||args.length!==(flagged?2:1)||output.startsWith("--"))throw Error("Usage: node scripts/self-host/install.cjs [--sql|--migration] /absolute/path/to/install.sql");
  const target=path.resolve(output);
  await fs.writeFile(target,(migration?buildMigrationSql():buildSql())+"\n",{mode:0o600});
  console.log(`Wrote self-host ${migration?"platform migration":"standalone transaction"} SQL to ${target}`);
}
if(require.main===module)main().catch(error=>{console.error(error.message);process.exitCode=1});
// digest 一并导出：安装台账里的 checksum 就是它算出来的（CRLF 归一后再摘要）。
// 以前测试各自 createHash("sha256").update(sql)，在工作树行尾为 CRLF 的机器上
// （.gitattributes 声明 eol=lf，但旧检出/工具写入的副本不受 git 约束）会算出与
// 台账不同的值，于是把「台账校验契约」误报成迁移漂移。
module.exports={buildSql,buildMigrationSql,install,digest,HISTORICAL_SELF_HOST_CRLF_CHECKSUMS,normalizeLineEndings,acceptedChecksumsForStep};
