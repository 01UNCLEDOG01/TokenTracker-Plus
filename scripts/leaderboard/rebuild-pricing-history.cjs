#!/usr/bin/env node
"use strict";

// W6-D / W6-R: resumable, idempotent historical pricing-component rebuild.
// Runs only against an already-installed self-host PGlite directory.
// Production execution requires an explicit DSN client and is intentionally
// not implemented here.

const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { PGlite } = require("@electric-sql/pglite");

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

function writeJsonAtomic(filePath, data) {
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

async function main() {
  const dir = arg("--dir");
  if (!dir || !fs.existsSync(dir)) {
    throw new Error(`invalid or missing --dir: ${dir || "(none)"}`);
  }
  const rollback = process.argv.includes("--rollback");
  const hasFrom = process.argv.includes("--from");
  const hasTo = process.argv.includes("--to");
  const checkpointPath = path.join(dir, ".pricing-rebuild-checkpoint.json");
  const backupPath = path.join(dir, ".pricing-rebuild-backup.json");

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

    const db = new PGlite(dir);
    await db.waitReady;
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

  const db = new PGlite(dir);
  await db.waitReady;
  try {
    const schemaCheck = (await db.query(`SELECT
      to_regclass('public.tokentracker_leaderboard_pricing_daily_v1') IS NOT NULL AS has_daily,
      to_regclass('public.tokentracker_leaderboard_pricing_meta_v1') IS NOT NULL AS has_meta,
      to_regprocedure('public.leaderboard_pricing_daily_rebuild_v1(date,date)') IS NOT NULL AS has_fn`)).rows[0];
    if (!schemaCheck.has_daily || !schemaCheck.has_meta || !schemaCheck.has_fn) {
      throw new Error("pricing history schema is not installed in target directory");
    }

    const existing = fs.existsSync(checkpointPath)
      ? readJsonStrict(checkpointPath, "rebuild checkpoint")
      : null;

    let start = from;
    if (existing && existing.status === "in_progress") {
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
      incompleteDays += Number(res.incomplete_days || 0);
      batchesRun += 1;
      writeJsonAtomic(checkpointPath, {
        status: end >= to ? "complete" : "in_progress",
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
        incomplete_days: Number(res.incomplete_days || 0),
      }));
      cursor = end;
    }
    if (cursor >= to) {
      writeJsonAtomic(checkpointPath, {
        status: "complete",
        from,
        to,
        next: to,
        batch_days: batchDays,
        incomplete_days: incompleteDays,
        updated_at: new Date().toISOString(),
      });
    }
    console.log(JSON.stringify({ complete: true, from, to, batches: batchesRun, incomplete_days: incompleteDays, backup: backupPath }));
  } finally {
    await db.close();
  }
}

main().catch((error) => {
  console.error("pricing history rebuild failed:", error.message);
  process.exit(1);
});
