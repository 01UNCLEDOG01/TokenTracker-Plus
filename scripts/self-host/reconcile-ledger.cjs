#!/usr/bin/env node
"use strict";

// W6-E / W6-R: safe, fail-closed ledger reconciliation for out-of-band
// legacy steps (36, 37, 38) that were applied directly in production without
// recording rows in tokentracker_self_host_installations.
//
// Never re-executes steps 36/37/38 SQL (which would wipe live device rows in
// step 37 or overwrite step 39+ functions in step 36/38). Verifies both
// existing ledger checksums and every live DB artifact of 36/37/38 before
// inserting missing ledger entries inside a single transaction + advisory lock.

const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { PGlite } = require("@electric-sql/pglite");
const manifest = require("./manifest.cjs");
const { adaptSqlForSupabase } = require("../supabase/build-migrations.cjs");

const LEGACY_OUT_OF_BAND_IDS = [
  "36-trae-cn-bill-credits",
  "37-leaderboard-account-first",
  "38-leaderboard-trae-cn-hourly-source",
];

function digest(sql) {
  return createHash("sha256").update(sql).digest("hex");
}

async function verifyStep36Artifacts(tx) {
  const cols = (await tx.query(`
    SELECT column_name, data_type
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'tokentracker_hourly'
      AND column_name IN ('credits', 'cost_cny')
  `)).rows;
  const colMap = new Map(cols.map((r) => [r.column_name, r.data_type]));
  if (colMap.get("credits") !== "numeric" || colMap.get("cost_cny") !== "numeric") {
    return { ok: false, reason: "step36 missing numeric credits/cost_cny columns on tokentracker_hourly" };
  }

  const fns = (await tx.query(`
    SELECT
      to_regprocedure('public.cloud_ingest_usage(text,text,jsonb,jsonb,text)') IS NOT NULL AS has_ingest,
      to_regprocedure('public.account_usage_grouped(uuid,uuid[],timestamptz,timestamptz,text,text,integer)') IS NOT NULL AS has_grouped,
      to_regprocedure('public.account_model_breakdown_compact(uuid,uuid,timestamptz,timestamptz,text,integer,text,text)') IS NOT NULL AS has_compact,
      to_regprocedure('public.account_model_breakdown_wire(uuid,uuid,timestamptz,timestamptz,text,integer,text,text)') IS NOT NULL AS has_wire
  `)).rows[0];
  if (!fns.has_ingest || !fns.has_grouped || !fns.has_compact || !fns.has_wire) {
    return { ok: false, reason: "step36 missing required ingest/account functions" };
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
  return { ok: true };
}

async function verifyStep37Artifacts(tx) {
  const cols = (await tx.query(`
    SELECT column_name
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'tokentracker_leaderboard_snapshots'
      AND column_name = 'device_label'
  `)).rows;
  if (cols.length !== 1) {
    return { ok: false, reason: "step37 missing tokentracker_leaderboard_snapshots.device_label" };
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

  const pageDef = (await tx.query(
    "SELECT pg_get_functiondef('public.leaderboard_public_page(text,date,date,integer,integer,uuid[],uuid)'::regprocedure) AS def",
  )).rows[0].def;
  if (!pageDef.includes("device_label") || !pageDef.includes("'devices'") || !pageDef.includes("device_id = ''")) {
    return { ok: false, reason: "step37 leaderboard_public_page lacks account-first/device_label/devices nesting" };
  }

  const idx = (await tx.query(`
    SELECT 1 FROM pg_indexes
    WHERE schemaname = 'public'
      AND tablename = 'tokentracker_leaderboard_snapshots'
      AND indexname = 'tokentracker_leaderboard_snapshots_device_key'
  `)).rows;
  if (idx.length !== 1) {
    return { ok: false, reason: "step37 missing tokentracker_leaderboard_snapshots_device_key unique index" };
  }
  return { ok: true };
}

async function verifyStep38Artifacts(tx) {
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
  return { ok: true };
}

const VERIFIERS = {
  "36-trae-cn-bill-credits": verifyStep36Artifacts,
  "37-leaderboard-account-first": verifyStep37Artifacts,
  "38-leaderboard-trae-cn-hourly-source": verifyStep38Artifacts,
};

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
    const stepSqlForTrack = (sql) => (resolvedTrack === "hosted" ? adaptSqlForSupabase(sql) : sql);

    // Fail closed if any already-registered step checksum mismatches the active track's manifest.
    const preW4DriftSteps = [];
    for (const [stepId, recordedChecksum] of installedMap) {
      const def = byId.get(stepId);
      if (!def) continue;
      const expected = digest(stepSqlForTrack(def.sql));
      const selfHostDigest = digest(def.sql);
      if (recordedChecksum !== expected && !(resolvedTrack === "hosted" && recordedChecksum === selfHostDigest)) {
        if (allowKnownPreW4Drift && /^(0[1-9]|1[0-9]|2[0-9]|3[0-5]|2026)/.test(stepId)) {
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
      const check = await VERIFIERS[id](tx);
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

async function main() {
  const dirIdx = process.argv.indexOf("--dir");
  const dir = dirIdx !== -1 ? process.argv[dirIdx + 1] : null;
  if (!dir || !fs.existsSync(dir)) {
    throw new Error("Usage: node scripts/self-host/reconcile-ledger.cjs --dir <pglite-dir> [--apply]");
  }
  const apply = process.argv.includes("--apply");
  const db = new PGlite(path.resolve(dir));
  await db.waitReady;
  try {
    const result = await reconcileLegacySteps(db, { apply });
    console.log(JSON.stringify(result, null, 2));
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
  reconcileLegacySteps,
};
