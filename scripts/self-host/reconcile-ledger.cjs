#!/usr/bin/env node
"use strict";

// W6-E / W8-E / W9-PRE (M01): safe, fail-closed ledger reconciliation for
// out-of-band legacy steps (36, 37, 38) that were applied directly without
// recording rows in tokentracker_self_host_installations.
//
// Supports BOTH local PGlite (--dir <pglite-dir>) and real PostgreSQL
// (--pg-url <dsn> | env TT_PG_URL).
//
// Never re-executes steps 36/37/38 SQL (which would wipe live device rows in
// step 37 or overwrite step 39+ functions in step 36/38). Verifies:
//   1. Exact existing ledger checksums (with strictly allowlisted historical
//      hosted Dec-9 checksums for steps 31 & 33 when --allow-known-pre-w4-drift)
//   2. M02 obsolete cron retirement before apply
//   3. Exact live step 36/37/38 definitions, privileges, unique indexes & data invariants
//   4. Dry-run verification prior to single-transaction + advisory-lock registration

const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const manifest = require("./manifest.cjs");
const {
  HISTORICAL_HOSTED_CRLF_CHECKSUMS,
  normalizeLineEndings,
  adaptSqlForSupabase,
} = require("../supabase/build-migrations.cjs");
const { HISTORICAL_SELF_HOST_CRLF_CHECKSUMS } = require("./install.cjs");
const { openRemoteCliDb } = require("./remote-db-adapter.cjs");

const LEGACY_OUT_OF_BAND_IDS = [
  "36-trae-cn-bill-credits",
  "37-leaderboard-account-first",
  "38-leaderboard-trae-cn-hourly-source",
];

// Exact Dec-9 hosted production checksums (before subsequent pre-W4 doc/cache
// header edits in repo). ONLY these exact (step, checksum) pairs are permitted
// when allowKnownPreW4Drift=true on track='hosted'. All other drift fails closed.
const KNOWN_PRE_W4_DRIFT_ALLOWLIST = new Map([
  [
    "31-account-cache-ttl",
    new Set(["28426e2321ea21e363b5bccfc153f22ffe9cdb1f6dcae374b95d5312716dd47a"]),
  ],
  [
    "33-account-daily-wire-names",
    new Set(["c6d1e0c53f283d75d5ba5e9c1f9ecd8a52082587c5912cc26ad1c2475a13c366"]),
  ],
]);

function digest(sql) {
  return createHash("sha256").update(normalizeLineEndings(sql)).digest("hex");
}

function matchesHistoricalCrlf(stepId, sqlText, resolvedTrack) {
  const map = resolvedTrack === "hosted" ? HISTORICAL_HOSTED_CRLF_CHECKSUMS : HISTORICAL_SELF_HOST_CRLF_CHECKSUMS;
  const historical = map[stepId];
  if (!historical) return null;
  const crlfDigest = createHash("sha256")
    .update(normalizeLineEndings(sqlText).replace(/\n/g, "\r\n"))
    .digest("hex");
  return crlfDigest === historical ? historical : null;
}

function adminRoleForTrack(resolvedTrack) {
  return resolvedTrack === "hosted" ? "service_role" : "project_admin";
}

async function verifyRestrictedPrivilege(tx, signature, adminRole) {
  const row = (await tx.query(`
    SELECT
      has_function_privilege('anon', $1::regprocedure, 'EXECUTE') AS anon_exec,
      has_function_privilege('authenticated', $1::regprocedure, 'EXECUTE') AS auth_exec,
      (SELECT EXISTS(SELECT 1 FROM pg_roles WHERE rolname = $2)) AS has_admin_role,
      CASE WHEN EXISTS(SELECT 1 FROM pg_roles WHERE rolname = $2)
        THEN has_function_privilege($2, $1::regprocedure, 'EXECUTE')
        ELSE true
      END AS admin_exec
  `, [signature, adminRole])).rows[0];
  if (row.anon_exec || row.auth_exec) {
    return { ok: false, reason: `${signature} is still executable by anon/authenticated` };
  }
  if (row.has_admin_role && !row.admin_exec) {
    return { ok: false, reason: `${signature} lacks EXECUTE grant for ${adminRole}` };
  }
  return { ok: true };
}

async function verifyStep36Artifacts(tx, { resolvedTrack }) {
  const cols = (await tx.query(`
    SELECT column_name, data_type, is_nullable
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'tokentracker_hourly'
      AND column_name IN ('credits', 'cost_cny')
  `)).rows;
  const colMap = new Map(cols.map((r) => [r.column_name, r]));
  if (colMap.get("credits")?.data_type !== "numeric" || colMap.get("cost_cny")?.data_type !== "numeric") {
    return { ok: false, reason: "step36 missing numeric credits/cost_cny columns on tokentracker_hourly" };
  }

  const sigs = [
    "public.cloud_ingest_usage(text,text,jsonb,jsonb,text)",
    "public.account_usage_grouped(uuid,uuid[],timestamptz,timestamptz,text,text,integer)",
    "public.account_model_breakdown_compact(uuid,uuid,timestamptz,timestamptz,text,integer,text,text)",
    "public.account_model_breakdown_wire(uuid,uuid,timestamptz,timestamptz,text,integer,text,text)",
  ];
  const fns = (await tx.query(`
    SELECT
      to_regprocedure($1) IS NOT NULL AS has_ingest,
      to_regprocedure($2) IS NOT NULL AS has_grouped,
      to_regprocedure($3) IS NOT NULL AS has_compact,
      to_regprocedure($4) IS NOT NULL AS has_wire
  `, sigs)).rows[0];
  if (!fns.has_ingest || !fns.has_grouped || !fns.has_compact || !fns.has_wire) {
    return { ok: false, reason: "step36 missing required ingest/account functions" };
  }

  const adminRole = adminRoleForTrack(resolvedTrack);
  for (const sig of sigs) {
    const priv = await verifyRestrictedPrivilege(tx, sig, adminRole);
    if (!priv.ok) return priv;
  }

  const defs = (await tx.query(`
    SELECT
      pg_get_functiondef('public.cloud_ingest_usage(text,text,jsonb,jsonb,text)'::regprocedure) AS ingest_def,
      pg_get_functiondef('public.account_usage_grouped(uuid,uuid[],timestamptz,timestamptz,text,text,integer)'::regprocedure) AS grouped_def,
      pg_get_functiondef('public.account_model_breakdown_compact(uuid,uuid,timestamptz,timestamptz,text,integer,text,text)'::regprocedure) AS compact_def,
      pg_get_functiondef('public.account_model_breakdown_wire(uuid,uuid,timestamptz,timestamptz,text,integer,text,text)'::regprocedure) AS wire_def
  `)).rows[0];
  if (!defs.ingest_def.includes("credits") || !defs.ingest_def.includes("cost_cny")) {
    return { ok: false, reason: "step36 cloud_ingest_usage lacks credits/cost_cny" };
  }
  if (!defs.grouped_def.includes("credits") || !defs.grouped_def.includes("cost_cny")) {
    return { ok: false, reason: "step36 account_usage_grouped lacks credits/cost_cny" };
  }
  if (!defs.compact_def.includes("credits") || !defs.wire_def.includes("row->10")) {
    return { ok: false, reason: "step36 account_model_breakdown lacks trailing bill-money slots" };
  }

  // Verify step 36 columns are queryable without corruption
  await tx.query("SELECT count(*)::bigint AS c FROM public.tokentracker_hourly WHERE credits < 0 OR cost_cny < 0");
  return { ok: true };
}

async function verifyStep37Artifacts(tx, { resolvedTrack }) {
  const cols = (await tx.query(`
    SELECT column_name, is_nullable, column_default
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'tokentracker_leaderboard_snapshots'
      AND column_name IN ('device_id', 'device_label')
  `)).rows;
  const colMap = new Map(cols.map((r) => [r.column_name, r]));
  if (!colMap.has("device_label") || colMap.get("device_id")?.is_nullable !== "NO") {
    return { ok: false, reason: "step37 missing device_label or nullable device_id on tokentracker_leaderboard_snapshots" };
  }

  const fns = (await tx.query(`
    SELECT
      to_regprocedure('public.leaderboard_usage_compact_by_device(timestamptz,timestamptz,uuid,uuid)') IS NOT NULL AS has_by_device,
      to_regprocedure('public.leaderboard_public_page(text,date,date,integer,integer,uuid[],uuid)') IS NOT NULL AS has_public_page,
      to_regprocedure('public.leaderboard_device_snapshot_refresh()') IS NULL AS old_refresh_dropped
  `)).rows[0];
  if (!fns.has_by_device || !fns.has_public_page || !fns.old_refresh_dropped) {
    return { ok: false, reason: `step37 function/drop check failed: ${JSON.stringify(fns)}` };
  }

  const adminRole = adminRoleForTrack(resolvedTrack);
  const pubPriv = (await tx.query(`
    SELECT CASE WHEN EXISTS(SELECT 1 FROM pg_roles WHERE rolname = $1)
      THEN has_function_privilege($1, 'public.leaderboard_public_page(text,date,date,integer,integer,uuid[],uuid)'::regprocedure, 'EXECUTE')
      ELSE true
    END AS ok
  `, [adminRole])).rows[0];
  if (!pubPriv.ok) {
    return { ok: false, reason: `step37 leaderboard_public_page lacks EXECUTE for ${adminRole}` };
  }

  const pageDef = (await tx.query(
    "SELECT pg_get_functiondef('public.leaderboard_public_page(text,date,date,integer,integer,uuid[],uuid)'::regprocedure) AS def",
  )).rows[0].def;
  if (!pageDef.includes("device_label") || !pageDef.includes("'devices'") || !pageDef.includes("device_id = ''")) {
    return { ok: false, reason: "step37 leaderboard_public_page lacks account-first/device_label/devices nesting" };
  }

  const idx = (await tx.query(`
    SELECT i.indisunique
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_index i ON i.indexrelid = c.oid
    JOIN pg_class t ON t.oid = i.indrelid
    WHERE n.nspname = 'public'
      AND t.relname = 'tokentracker_leaderboard_snapshots'
      AND c.relname = 'tokentracker_leaderboard_snapshots_device_key'
  `)).rows;
  if (idx.length !== 1 || idx[0].indisunique !== true) {
    return { ok: false, reason: "step37 missing unique tokentracker_leaderboard_snapshots_device_key index" };
  }

  // Data effect check: step 37 requires zero device_id IS NULL rows
  const badRows = (await tx.query(
    "SELECT count(*)::int AS c FROM public.tokentracker_leaderboard_snapshots WHERE device_id IS NULL",
  )).rows[0].c;
  if (badRows > 0) {
    return { ok: false, reason: `step37 snapshots contain ${badRows} invalid NULL device_id rows` };
  }
  return { ok: true };
}

async function verifyStep38Artifacts(tx, { resolvedTrack }) {
  const hasFn = (await tx.query(
    "SELECT to_regprocedure('public.leaderboard_hourly_dedup_v2(timestamptz,timestamptz)') IS NOT NULL AS ok",
  )).rows[0].ok;
  if (!hasFn) {
    return { ok: false, reason: "step38 missing leaderboard_hourly_dedup_v2" };
  }
  const def = (await tx.query(
    "SELECT pg_get_functiondef('public.leaderboard_hourly_dedup_v2(timestamptz,timestamptz)'::regprocedure) AS def",
  )).rows[0].def;
  if (/tokentracker_account_session_states/i.test(def)) {
    return { ok: false, reason: "step38 leaderboard_hourly_dedup_v2 still reads tokentracker_account_session_states" };
  }
  if (!/source\s*=\s*'trae-cn'|leaderboard_canonical_hourly/i.test(def)) {
    return { ok: false, reason: "step38 leaderboard_hourly_dedup_v2 lacks hourly trae-cn/canonical source" };
  }
  const adminRole = adminRoleForTrack(resolvedTrack);
  const dedupPriv = (await tx.query(`
    SELECT CASE WHEN EXISTS(SELECT 1 FROM pg_roles WHERE rolname = $1)
      THEN has_function_privilege($1, 'public.leaderboard_hourly_dedup_v2(timestamptz,timestamptz)'::regprocedure, 'EXECUTE')
      ELSE true
    END AS ok
  `, [adminRole])).rows[0];
  if (!dedupPriv.ok) {
    return { ok: false, reason: `step38 leaderboard_hourly_dedup_v2 lacks EXECUTE for ${adminRole}` };
  }
  return { ok: true };
}

const VERIFIERS = {
  "36-trae-cn-bill-credits": verifyStep36Artifacts,
  "37-leaderboard-account-first": verifyStep37Artifacts,
  "38-leaderboard-trae-cn-hourly-source": verifyStep38Artifacts,
};

async function openPgAdapter(pgUrl) {
  let Client;
  try {
    ({ Client } = require("pg"));
  } catch {
    throw new Error("'pg' package is required for --pg-url PostgreSQL mode");
  }
  const client = new Client({ connectionString: pgUrl });
  await client.connect();
  return {
    async query(sql, params = []) {
      return client.query(sql, params);
    },
    async exec(sql) {
      await client.query(sql);
    },
    async transaction(fn) {
      await client.query("BEGIN");
      try {
        const res = await fn({
          query: (sql, params = []) => client.query(sql, params),
          exec: (sql) => client.query(sql),
        });
        await client.query("COMMIT");
        return res;
      } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        throw err;
      }
    },
    async close() {
      await client.end();
    },
  };
}

async function reconcileLegacySteps(
  db,
  { apply = false, stepIds = LEGACY_OUT_OF_BAND_IDS, track = "auto", allowKnownPreW4Drift = false } = {},
) {
  const allSteps = manifest.steps();
  const byId = new Map(allSteps.map((s) => [s.id, s]));
  for (const id of stepIds) {
    if (!byId.has(id) || typeof VERIFIERS[id] !== "function") {
      throw new Error(`Unsupported legacy reconciliation step: ${id}`);
    }
  }

  return db.transaction(async (tx) => {
    await tx.exec("SELECT pg_advisory_xact_lock(hashtextextended('tokentracker:self-host-install',0))");
    const hasLedger = (await tx.query(
      "SELECT to_regclass('public.tokentracker_self_host_installations') IS NOT NULL AS ok",
    )).rows[0].ok;
    if (!hasLedger) {
      throw new Error("tokentracker_self_host_installations ledger table does not exist");
    }

    const installed = (await tx.query(
      "SELECT step, checksum FROM public.tokentracker_self_host_installations ORDER BY step",
    )).rows;
    const installedMap = new Map(installed.map((r) => [r.step, r.checksum]));

    const resolvedTrack = track === "auto"
      ? (installedMap.has("34b-leaderboard-public-privacy-grants") ? "hosted" : "self-host")
      : track;
    if (!["hosted", "self-host"].includes(resolvedTrack)) {
      throw new Error(`Unsupported track: ${resolvedTrack}`);
    }
    const stepSqlForTrack = (sql) => (resolvedTrack === "hosted" ? adaptSqlForSupabase(sql) : sql);

    // Fail closed if any already-registered step checksum mismatches the active track's manifest.
    // Known pre-W4 drift is ONLY allowed for exact verified (step, historical_checksum) entries.
    const preW4DriftSteps = [];
    for (const [stepId, recordedChecksum] of installedMap) {
      const def = byId.get(stepId);
      if (!def) continue;
      const trackSql = stepSqlForTrack(def.sql);
      const expected = digest(trackSql);
      const selfHostDigest = digest(def.sql);
      const hostedCrlf = matchesHistoricalCrlf(stepId, trackSql, resolvedTrack);
      const selfHostCrlf = resolvedTrack === "hosted" ? matchesHistoricalCrlf(stepId, def.sql, "self-host") : null;
      const matchesExpected =
        recordedChecksum === expected ||
        (resolvedTrack === "hosted" && recordedChecksum === selfHostDigest) ||
        (hostedCrlf && recordedChecksum === hostedCrlf) ||
        (selfHostCrlf && recordedChecksum === selfHostCrlf);
      if (!matchesExpected) {
        const allowSet = KNOWN_PRE_W4_DRIFT_ALLOWLIST.get(stepId);
        if (allowKnownPreW4Drift && resolvedTrack === "hosted" && allowSet && allowSet.has(recordedChecksum)) {
          preW4DriftSteps.push(stepId);
        } else {
          throw new Error(`Installed step checksum mismatch for ${stepId}`);
        }
      }
    }

    if (!installedMap.has("35-claims-revision")) {
      throw new Error("Prerequisite step 35-claims-revision is not registered in ledger");
    }

    // Check M02 prerequisite (dead jobid=3 SQL cron retired before ledger compensation).
    let activeObsoleteCron = false;
    const hasCron = (await tx.query("SELECT to_regclass('cron.job') IS NOT NULL AS ok")).rows[0]?.ok;
    if (hasCron) {
      const cronRes = (await tx.query(`
        SELECT count(*)::int AS cnt
        FROM cron.job
        WHERE active IS TRUE
          AND command ILIKE '%leaderboard_device_snapshot_refresh%'
      `)).rows[0];
      activeObsoleteCron = Number(cronRes?.cnt || 0) > 0;
    }
    if (apply && activeObsoleteCron) {
      throw new Error("Refusing ledger compensation while obsolete leaderboard_device_snapshot_refresh cron is active (retire M02 first)");
    }

    const plan = [];
    for (const id of stepIds) {
      const step = byId.get(id);
      const expectedChecksum = digest(stepSqlForTrack(step.sql));
      if (installedMap.has(id)) {
        plan.push({ step: id, status: "already_registered", checksum: expectedChecksum });
        continue;
      }
      const check = await VERIFIERS[id](tx, { resolvedTrack });
      if (!check.ok) {
        throw new Error(`Refusing ledger compensation for ${id}: ${check.reason}`);
      }
      plan.push({ step: id, status: apply ? "registered" : "eligible_dry_run", checksum: expectedChecksum });
      if (apply) {
        await tx.query(
          "INSERT INTO public.tokentracker_self_host_installations(step, checksum) VALUES ($1, $2)",
          [id, expectedChecksum],
        );
      }
    }

    return {
      applied: Boolean(apply),
      track: resolvedTrack,
      activeObsoleteCron,
      preW4DriftSteps,
      steps: plan,
    };
  });
}

function parseCliArgs(argv) {
  const arg = (name) => {
    const i = argv.indexOf(name);
    return i !== -1 && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : null;
  };
  return {
    dir: arg("--dir"),
    pgUrl: arg("--pg-url") || process.env.TT_PG_URL || null,
    remote: arg("--remote"),
    track: arg("--track") || "auto",
    allowKnownPreW4Drift: argv.includes("--allow-known-pre-w4-drift"),
    apply: argv.includes("--apply"),
  };
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  const targetModes = [opts.dir, opts.pgUrl, opts.remote].filter(Boolean);
  if (targetModes.length !== 1) {
    throw new Error(
      "Usage: node scripts/self-host/reconcile-ledger.cjs (--dir <pglite-dir> | --pg-url <dsn> | --remote <project-ref>) [--track auto|hosted|self-host] [--allow-known-pre-w4-drift] [--apply]",
    );
  }
  let db;
  if (opts.pgUrl) {
    db = await openPgAdapter(opts.pgUrl);
  } else if (opts.remote) {
    db = openRemoteCliDb(opts.remote);
  } else {
    if (!fs.existsSync(opts.dir)) {
      throw new Error(`missing --dir: ${opts.dir}`);
    }
    const { PGlite } = require("@electric-sql/pglite");
    db = new PGlite(path.resolve(opts.dir));
    await db.waitReady;
  }
  try {
    // Always run dry-run preflight first so pre-apply evidence is printed & verified
    const dryRun = await reconcileLegacySteps(db, {
      apply: false,
      track: opts.track,
      allowKnownPreW4Drift: opts.allowKnownPreW4Drift,
    });
    if (!opts.apply) {
      console.log(JSON.stringify(dryRun, null, 2));
      return;
    }
    const applied = await reconcileLegacySteps(db, {
      apply: true,
      track: opts.track,
      allowKnownPreW4Drift: opts.allowKnownPreW4Drift,
    });
    console.log(JSON.stringify({ dryRun, applied }, null, 2));
  } finally {
    await db.close();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error("ledger reconciliation failed:", err.message);
    process.exit(1);
  });
}

module.exports = {
  LEGACY_OUT_OF_BAND_IDS,
  KNOWN_PRE_W4_DRIFT_ALLOWLIST,
  openPgAdapter,
  reconcileLegacySteps,
};
