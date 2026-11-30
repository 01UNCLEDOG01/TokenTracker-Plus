"use strict";

const { PGlite } = require("@electric-sql/pglite");

const backupTable = process.env.TOKENTRACKER_AGENT2API_BACKUP_TABLE
  || "tokentracker_hourly_agent2api_antigravity_backup_20261130";
if (!/^[a-z_][a-z0-9_]*$/.test(backupTable)) throw new Error("Unsafe backup table name");
const dir = process.env.TOKENTRACKER_LOCAL_BACKEND_DIR || "/data";
const aliasCte = `WITH aliases(alias_key,canonical_key) AS (VALUES
  ('claudesonnet46thinking','claudesonnet46'),
  ('gemini38flashhigh','gemini38flash'),
  ('claudeopus46thinking','claudeopus46'),
  ('geminiflashworkeragy','antigravityorchestrator'),
  ('geminiproorchestratorg1pro','antigravityorchestrator'),
  ('geminiproorchestratorneon','antigravityorchestrator')
)`;

(async () => {
  const db = new PGlite(dir);
  try {
    await db.exec("BEGIN");
    await db.exec(`CREATE TABLE public.${backupTable} AS
      ${aliasCte}
      SELECT h.* FROM public.tokentracker_hourly h
      LEFT JOIN aliases ma
        ON ma.alias_key = regexp_replace(lower(h.model), '[^a-z0-9]+', '', 'g')
      WHERE h.source = 'agent2api'
        AND EXISTS (
          SELECT 1 FROM public.tokentracker_hourly a
          WHERE a.user_id = h.user_id
            AND a.source = 'antigravity'
            AND regexp_replace(lower(a.model), '[^a-z0-9]+', '', 'g')
              = COALESCE(ma.canonical_key, regexp_replace(lower(h.model), '[^a-z0-9]+', '', 'g'))
            AND a.hour_start >= h.hour_start
            AND a.hour_start < h.hour_start + interval '1 hour'
        )`);
    const before = Number((await db.query(`SELECT count(*)::int AS n FROM public.${backupTable}`)).rows[0].n);
    await db.exec(`DELETE FROM public.tokentracker_hourly h
      USING public.${backupTable} b
      WHERE h.user_id = b.user_id
        AND h.device_id = b.device_id
        AND h.hour_start = b.hour_start
        AND h.source = b.source
        AND h.model = b.model`);
    const remaining = Number((await db.query(`${aliasCte}
      SELECT count(*)::int AS n FROM public.tokentracker_hourly h
      LEFT JOIN aliases ma
        ON ma.alias_key = regexp_replace(lower(h.model), '[^a-z0-9]+', '', 'g')
      WHERE h.source = 'agent2api'
        AND EXISTS (
          SELECT 1 FROM public.tokentracker_hourly a
          WHERE a.user_id = h.user_id
            AND a.source = 'antigravity'
            AND regexp_replace(lower(a.model), '[^a-z0-9]+', '', 'g')
              = COALESCE(ma.canonical_key, regexp_replace(lower(h.model), '[^a-z0-9]+', '', 'g'))
            AND a.hour_start >= h.hour_start
            AND a.hour_start < h.hour_start + interval '1 hour'
        )`)).rows[0].n);
    const deleted = before - remaining;
    await db.exec("DELETE FROM public.tokentracker_account_usage_cache");
    await db.exec("COMMIT");
    console.log(JSON.stringify({ backupTable, before, deleted, remaining }));
  } catch (error) {
    try { await db.exec("ROLLBACK"); } catch { /* best effort */ }
    throw error;
  } finally {
    await db.close();
  }
})().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
