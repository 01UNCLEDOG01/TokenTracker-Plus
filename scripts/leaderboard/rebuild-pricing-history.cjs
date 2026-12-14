#!/usr/bin/env node
"use strict";

// W6-D / W6-R / W9-PRE (P02): resumable, idempotent historical
// pricing-component rebuild supporting BOTH local PGlite (--dir <pglite-dir>)
// and real PostgreSQL (--pg-url <dsn> | env TT_PG_URL).
//
// Features:
//   - Batched execution (--batch-days N) with atomic pre-rebuild backup
//   - Interrupt/resume checkpointing (--stop-after-batches N) pinned by target fingerprint
//   - Per-batch & end-of-range coverage verification against pricing_meta_v1 + pricing_daily_v1
//   - Fail-closed non-zero exit (code 2) if incomplete_days > 0 so prior valid snapshots remain untouched
//   - Checksum-guarded single-transaction --rollback preserving live hot usage

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { openRemoteCliDb } = require("../self-host/remote-db-adapter.cjs");

function arg(name, fallback) {
  const index = process.argv.indexOf(name);
  if (index === -1) return fallback;
  const value = process.argv[index + 1];
  if (value === undefined || value.startsWith("--")) {
    throw new Error(`missing value for ${name}`);
  }
  return value;
}

function day(value) {
  const s = String(value || "");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) throw new Error(`invalid day: ${value}`);
  const parsed = new Date(`${s}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== s) {
    throw new Error(`invalid calendar day: ${value}`);
  }
  return s;
}

function addDays(value, n) {
  const d = new Date(`${value}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

function positiveInt(raw, name) {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) {
    throw new Error(`${name} must be a positive integer, got: ${raw}`);
  }
  return n;
}

function backupDigest({ from, to, rows, meta }) {
  return createHash("sha256")
    .update(JSON.stringify({ from, to, rows, meta }))
    .digest("hex");
}

function targetFingerprint(targetLabel) {
  return createHash("sha256").update(String(targetLabel)).digest("hex").slice(0, 16);
}

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmpPath, JSON.stringify(data), { mode: 0o600 });
  fs.renameSync(tmpPath, filePath);
}

function readJsonStrict(filePath, label) {
  let raw;
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch (err) {
    throw new Error(`failed to read ${label}: ${err.message}`);
  }
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new Error(`corrupt ${label}: ${err.message}`);
  }
}

async function openTargetDb({ dir, pgUrl, remote }) {
  if (remote) {
    return openRemoteCliDb(remote);
  }
  if (pgUrl) {
    let Client;
    try {
      ({ Client } = require("pg"));
    } catch {
      throw new Error("'pg' package is required for --pg-url PostgreSQL mode");
    }
    const client = new Client({ connectionString: pgUrl });
    await client.connect();
    const parsed = new URL(pgUrl);
    return {
      mode: "pg",
      fingerprint: targetFingerprint(`pg:${parsed.hostname}:${parsed.port || 5432}:${parsed.pathname}`),
      async query(sql, params = []) {
        return client.query(sql, params);
      },
      async close() {
        await client.end();
      },
    };
  }
  const { PGlite } = require("@electric-sql/pglite");
  const db = new PGlite(dir);
  await db.waitReady;
  return {
    mode: "pglite",
    fingerprint: targetFingerprint(`pglite:${path.resolve(dir)}`),
    async query(sql, params = []) {
      return db.query(sql, params);
    },
    async close() {
      await db.close();
    },
  };
}

async function verifyRangeCoverage(db, fromDay, toDay) {
  const row = (await db.query(`
    WITH expected_days AS (
      SELECT d::date AS day
      FROM generate_series($1::date, ($2::date - interval '1 day')::date, interval '1 day') AS d
    ),
    daily_agg AS (
      SELECT
        day,
        count(*)::int AS daily_rows,
        COALESCE(SUM(total_tokens), 0)::bigint AS daily_tokens,
        count(*) FILTER (WHERE coverage_status IS DISTINCT FROM 'complete')::int AS daily_incomplete_rows
      FROM public.tokentracker_leaderboard_pricing_daily_v1
      WHERE day >= $1::date AND day < $2::date
      GROUP BY day
    ),
    canonical_agg AS (
      SELECT
        (hour_start AT TIME ZONE 'UTC')::date AS day,
        count(*)::int AS canonical_rows
      FROM public.leaderboard_canonical_hourly(
        ($1::text || 'T00:00:00Z')::timestamptz,
        ($2::text || 'T00:00:00Z')::timestamptz,
        '00000000-0000-0000-0000-000000000000'::uuid,
        'ffffffff-ffff-ffff-ffff-ffffffffffff'::uuid
      )
      GROUP BY 1
    ),
    audited AS (
      SELECT
        e.day,
        m.coverage_status,
        COALESCE(m.row_count, 0)::int AS meta_row_count,
        COALESCE(da.daily_rows, 0)::int AS daily_rows,
        COALESCE(da.daily_tokens, 0)::bigint AS daily_tokens,
        COALESCE(da.daily_incomplete_rows, 0)::int AS daily_incomplete_rows,
        COALESCE(ca.canonical_rows, 0)::int AS canonical_rows
      FROM expected_days e
      LEFT JOIN public.tokentracker_leaderboard_pricing_meta_v1 m ON m.day = e.day
      LEFT JOIN daily_agg da ON da.day = e.day
      LEFT JOIN canonical_agg ca ON ca.day = e.day
    )
    SELECT
      count(*)::int AS expected_days,
      count(*) FILTER (WHERE coverage_status IS NOT NULL)::int AS meta_days,
      count(*) FILTER (WHERE coverage_status = 'complete' AND daily_rows > 0 AND daily_incomplete_rows = 0)::int AS complete_days,
      count(*) FILTER (
        WHERE coverage_status = 'canonical_empty'
          AND meta_row_count = 0
          AND daily_rows = 0
          AND canonical_rows = 0
      )::int AS canonical_empty_days,
      count(*) FILTER (
        WHERE NOT COALESCE(
          (coverage_status = 'complete' AND daily_rows > 0 AND daily_incomplete_rows = 0)
          OR (coverage_status = 'canonical_empty' AND meta_row_count = 0 AND daily_rows = 0 AND canonical_rows = 0),
          false
        )
      )::int AS incomplete_days,
      count(*) FILTER (WHERE coverage_status IS NULL)::int AS missing_meta_days,
      count(*) FILTER (
        WHERE coverage_status = 'canonical_empty'
          AND (meta_row_count <> 0 OR daily_rows <> 0 OR canonical_rows <> 0)
      )::int AS spoofed_empty_days,
      COALESCE(SUM(meta_row_count), 0)::bigint AS meta_row_sum,
      COALESCE(SUM(daily_rows), 0)::int AS daily_rows,
      COALESCE(SUM(daily_tokens), 0)::bigint AS daily_tokens,
      COALESCE(SUM(daily_incomplete_rows), 0)::int AS daily_incomplete_rows
    FROM audited
  `, [fromDay, toDay])).rows[0];
  return {
    expected_days: Number(row?.expected_days || 0),
    meta_days: Number(row?.meta_days || 0),
    complete_days: Number(row?.complete_days || 0),
    canonical_empty_days: Number(row?.canonical_empty_days || 0),
    incomplete_days: Number(row?.incomplete_days || 0),
    missing_meta_days: Number(row?.missing_meta_days || 0),
    spoofed_empty_days: Number(row?.spoofed_empty_days || 0),
    meta_row_sum: Number(row?.meta_row_sum || 0),
    daily_rows: Number(row?.daily_rows || 0),
    daily_tokens: Number(row?.daily_tokens || 0),
    daily_incomplete_rows: Number(row?.daily_incomplete_rows || 0),
  };
}

async function main() {
  const dir = arg("--dir");
  const pgUrl = arg("--pg-url") || process.env.TT_PG_URL || null;
  const remote = arg("--remote");
  const modes = [dir, pgUrl, remote].filter(Boolean);
  if (modes.length !== 1) {
    throw new Error("Specify exactly one of --dir <pglite-dir>, --pg-url <dsn>, or --remote <project-ref>");
  }
  if (dir && !fs.existsSync(dir)) {
    throw new Error(`invalid or missing --dir: ${dir}`);
  }
  const explicitStateDir = arg("--state-dir");
  const stateDir = explicitStateDir
    ? path.resolve(explicitStateDir)
    : (dir ? path.resolve(dir) : path.join(os.tmpdir(), `tt-pricing-rebuild-${targetFingerprint(remote || pgUrl)}`));
  fs.mkdirSync(stateDir, { recursive: true });

  const rollback = process.argv.includes("--rollback");
  const allowIncomplete = process.argv.includes("--allow-incomplete");
  const hasFrom = process.argv.includes("--from");
  const hasTo = process.argv.includes("--to");
  const checkpointPath = path.join(stateDir, ".pricing-rebuild-checkpoint.json");
  const backupPath = path.join(stateDir, ".pricing-rebuild-backup.json");

  if (rollback) {
    if (!fs.existsSync(backupPath)) throw new Error("no rebuild backup to roll back");
    const backup = readJsonStrict(backupPath, "rebuild backup");
    if (!backup || typeof backup !== "object" || !Array.isArray(backup.rows) || !Array.isArray(backup.meta)) {
      throw new Error("invalid rebuild backup structure");
    }
    const bFrom = day(backup.from);
    const bTo = day(backup.to);
    if (bTo <= bFrom) throw new Error("invalid backup range");
    if (hasFrom && day(arg("--from")) !== bFrom) {
      throw new Error(`--from (${arg("--from")}) does not match backup range (${bFrom})`);
    }
    if (hasTo && day(arg("--to")) !== bTo) {
      throw new Error(`--to (${arg("--to")}) does not match backup range (${bTo})`);
    }
    const expectedSha = backupDigest({ from: bFrom, to: bTo, rows: backup.rows, meta: backup.meta });
    if (!backup.sha256 || backup.sha256 !== expectedSha) {
      throw new Error("rebuild backup checksum mismatch");
    }

    const db = await openTargetDb({ dir, pgUrl, remote });
    try {
      await db.query("BEGIN");
      try {
        await db.query("DELETE FROM public.tokentracker_leaderboard_pricing_daily_v1 WHERE day >= $1 AND day < $2", [bFrom, bTo]);
        await db.query("DELETE FROM public.tokentracker_leaderboard_pricing_meta_v1 WHERE day >= $1 AND day < $2", [bFrom, bTo]);
        if (backup.rows.length > 0) {
          await db.query(
            `INSERT INTO public.tokentracker_leaderboard_pricing_daily_v1
             SELECT * FROM jsonb_populate_recordset(NULL::public.tokentracker_leaderboard_pricing_daily_v1, $1::jsonb)`,
            [JSON.stringify(backup.rows)],
          );
        }
        if (backup.meta.length > 0) {
          await db.query(
            `INSERT INTO public.tokentracker_leaderboard_pricing_meta_v1
             SELECT * FROM jsonb_populate_recordset(NULL::public.tokentracker_leaderboard_pricing_meta_v1, $1::jsonb)`,
            [JSON.stringify(backup.meta)],
          );
        }
        if (db.mode === "remote") {
          await db.query(`
            DO $rb$ DECLARE v_r int; v_m int; BEGIN
              SELECT count(*)::int INTO v_r FROM public.tokentracker_leaderboard_pricing_daily_v1 WHERE day >= $1::date AND day < $2::date;
              SELECT count(*)::int INTO v_m FROM public.tokentracker_leaderboard_pricing_meta_v1 WHERE day >= $1::date AND day < $2::date;
              IF v_r <> $3 OR v_m <> $4 THEN
                RAISE EXCEPTION 'rollback row count mismatch (daily %!=%, meta %!=%)', v_r, $3, v_m, $4;
              END IF;
            END $rb$
          `, [bFrom, bTo, backup.rows.length, backup.meta.length]);
        } else {
          const restoredRows = Number((await db.query(
            "SELECT count(*)::int AS n FROM public.tokentracker_leaderboard_pricing_daily_v1 WHERE day >= $1 AND day < $2",
            [bFrom, bTo],
          )).rows[0].n);
          const restoredMeta = Number((await db.query(
            "SELECT count(*)::int AS n FROM public.tokentracker_leaderboard_pricing_meta_v1 WHERE day >= $1 AND day < $2",
            [bFrom, bTo],
          )).rows[0].n);
          if (restoredRows !== backup.rows.length || restoredMeta !== backup.meta.length) {
            throw new Error(`rollback row count mismatch (daily ${restoredRows}!=${backup.rows.length}, meta ${restoredMeta}!=${backup.meta.length})`);
          }
        }
        await db.query("COMMIT");
      } catch (txErr) {
        await db.query("ROLLBACK").catch(() => {});
        throw txErr;
      }
      fs.rmSync(backupPath, { force: true });
      fs.rmSync(checkpointPath, { force: true });
      console.log(JSON.stringify({
        rolled_back: true,
        from: bFrom,
        to: bTo,
        restored_rows: backup.rows.length,
        restored_meta: backup.meta.length,
      }));
      return;
    } finally {
      await db.close();
    }
  }

  const from = day(arg("--from"));
  const to = day(arg("--to"));
  if (to <= from) throw new Error(`invalid range: --to (${to}) must be after --from (${from})`);
  const batchDays = positiveInt(arg("--batch-days", "7"), "--batch-days");
  const stopAfterBatches = process.argv.includes("--stop-after-batches")
    ? positiveInt(arg("--stop-after-batches"), "--stop-after-batches")
    : null;

  const db = await openTargetDb({ dir, pgUrl, remote });
  try {
    const schemaCheck = (await db.query(`SELECT
      to_regclass('public.tokentracker_leaderboard_pricing_daily_v1') IS NOT NULL AS has_daily,
      to_regclass('public.tokentracker_leaderboard_pricing_meta_v1') IS NOT NULL AS has_meta,
      to_regprocedure('public.leaderboard_pricing_daily_rebuild_v1(date,date)') IS NOT NULL AS has_fn`)).rows[0];
    if (!schemaCheck.has_daily || !schemaCheck.has_meta || !schemaCheck.has_fn) {
      throw new Error("pricing history schema is not installed in target database");
    }

    const existing = fs.existsSync(checkpointPath)
      ? readJsonStrict(checkpointPath, "rebuild checkpoint")
      : null;

    let start = from;
    if (existing && existing.status === "in_progress") {
      if (existing.target_fingerprint && existing.target_fingerprint !== db.fingerprint) {
        throw new Error("checkpoint target database mismatch; refuse cross-database resume");
      }
      if (existing.from !== from || existing.to !== to) {
        throw new Error(
          `active checkpoint exists for ${existing.from}..${existing.to}; resume or --rollback before starting ${from}..${to}`,
        );
      }
      if (!fs.existsSync(backupPath)) {
        throw new Error("active checkpoint has no corresponding backup file");
      }
      const existingBackup = readJsonStrict(backupPath, "rebuild backup");
      const expectedSha = backupDigest({
        from: existingBackup.from,
        to: existingBackup.to,
        rows: existingBackup.rows,
        meta: existingBackup.meta,
      });
      if (!existingBackup.sha256 || existingBackup.sha256 !== expectedSha) {
        throw new Error("existing rebuild backup failed checksum verification before resume");
      }
      start = day(existing.next);
    } else {
      const rowsRes = (await db.query(
        `SELECT COALESCE(jsonb_agg(to_jsonb(r) ORDER BY r.day, r.user_id, r.device_id, r.source, r.model, r.pricing_tier, r.fold_class), '[]'::jsonb) AS j
         FROM public.tokentracker_leaderboard_pricing_daily_v1 r
         WHERE r.day >= $1 AND r.day < $2`,
        [from, to],
      )).rows[0].j || [];
      const metaRes = (await db.query(
        `SELECT COALESCE(jsonb_agg(to_jsonb(m) ORDER BY m.day), '[]'::jsonb) AS j
         FROM public.tokentracker_leaderboard_pricing_meta_v1 m
         WHERE m.day >= $1 AND m.day < $2`,
        [from, to],
      )).rows[0].j || [];
      const sha256 = backupDigest({ from, to, rows: rowsRes, meta: metaRes });
      writeJsonAtomic(backupPath, {
        from,
        to,
        rows: rowsRes,
        meta: metaRes,
        sha256,
        created_at: new Date().toISOString(),
      });
      writeJsonAtomic(checkpointPath, {
        status: "in_progress",
        target_fingerprint: db.fingerprint,
        from,
        to,
        next: from,
        batch_days: batchDays,
        updated_at: new Date().toISOString(),
      });
    }

    let cursor = start;
    let batchesRun = 0;
    let incompleteDays = 0;
    while (cursor < to) {
      if (stopAfterBatches !== null && batchesRun >= stopAfterBatches) {
        console.log(JSON.stringify({ paused: true, from, to, next: cursor, backup: backupPath }));
        return;
      }
      const nextCursor = addDays(cursor, batchDays);
      const end = nextCursor < to ? nextCursor : to;
      const res = (await db.query(
        "SELECT public.leaderboard_pricing_daily_rebuild_v1($1::date,$2::date) AS r",
        [cursor, end],
      )).rows[0]?.r || {};
      const batchCoverage = await verifyRangeCoverage(db, cursor, end);
      const batchIncomplete = Math.max(
        Number(res.incomplete_days || 0),
        batchCoverage.incomplete_days,
        batchCoverage.daily_incomplete_rows,
      );
      incompleteDays += batchIncomplete;
      batchesRun += 1;
      writeJsonAtomic(checkpointPath, {
        status: end >= to ? "complete" : "in_progress",
        target_fingerprint: db.fingerprint,
        from,
        to,
        next: end,
        batch_days: batchDays,
        incomplete_days: incompleteDays,
        updated_at: new Date().toISOString(),
      });
      console.log(JSON.stringify({
        rebuilt_from: cursor,
        rebuilt_to: end,
        incomplete_days: batchIncomplete,
        batch_verified: batchCoverage,
      }));
      cursor = end;
    }

    const finalCoverage = await verifyRangeCoverage(db, from, to);
    const totalIncomplete = Math.max(
      incompleteDays,
      finalCoverage.incomplete_days,
      finalCoverage.daily_incomplete_rows,
    );
    const publishable = totalIncomplete === 0;
    if (cursor >= to) {
      writeJsonAtomic(checkpointPath, {
        status: "complete",
        target_fingerprint: db.fingerprint,
        from,
        to,
        next: to,
        batch_days: batchDays,
        incomplete_days: totalIncomplete,
        publishable,
        updated_at: new Date().toISOString(),
      });
    }
    console.log(JSON.stringify({
      complete: true,
      publishable,
      from,
      to,
      batches: batchesRun,
      incomplete_days: totalIncomplete,
      coverage: finalCoverage,
      backup: backupPath,
    }));
    if (!publishable && !allowIncomplete) {
      console.error(`pricing history rebuild blocked publish: ${totalIncomplete} incomplete day(s); prior valid snapshots preserved`);
      process.exitCode = 2;
    }
  } finally {
    await db.close();
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error("pricing history rebuild failed:", error.message);
    process.exit(1);
  });
}

module.exports = { verifyRangeCoverage };
