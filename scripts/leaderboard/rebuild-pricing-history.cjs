#!/usr/bin/env node
"use strict";

// W6-D: resumable, idempotent historical pricing-component rebuild.
// Runs only against an already-installed self-host PGlite directory.
// Production execution requires an explicit DSN client and is intentionally
// not implemented here.

const fs = require("node:fs");
const path = require("node:path");
const { PGlite } = require("@electric-sql/pglite");

function arg(name, fallback) {
  const index = process.argv.indexOf(name);
  return index === -1 ? fallback : process.argv[index + 1];
}

function day(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value || ""))) throw new Error(`invalid day: ${value}`);
  return value;
}

function addDays(value, n) {
  const d = new Date(`${value}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

async function main() {
  const dir = arg("--dir");
  const from = day(arg("--from"));
  const to = day(arg("--to"));
  const batchDays = Math.max(1, Number(arg("--batch-days", "7")));
  const rollback = process.argv.includes("--rollback");
  const checkpointPath = path.join(dir, ".pricing-rebuild-checkpoint.json");
  const backupPath = path.join(dir, ".pricing-rebuild-backup.json");
  const db = new PGlite(dir);
  await db.waitReady;
  try {
    if (rollback) {
      if (!fs.existsSync(backupPath)) throw new Error("no rebuild backup to roll back");
      const backup = JSON.parse(fs.readFileSync(backupPath, "utf8"));
      await db.query("BEGIN");
      await db.query("DELETE FROM public.tokentracker_leaderboard_pricing_daily_v1 WHERE day >= $1 AND day < $2", [backup.from, backup.to]);
      await db.query("DELETE FROM public.tokentracker_leaderboard_pricing_meta_v1 WHERE day >= $1 AND day < $2", [backup.from, backup.to]);
      for (const row of backup.rows) {
        await db.query(`INSERT INTO public.tokentracker_leaderboard_pricing_daily_v1
          SELECT * FROM jsonb_populate_record(NULL::public.tokentracker_leaderboard_pricing_daily_v1, $1::jsonb)`, [JSON.stringify(row)]);
      }
      for (const row of backup.meta) {
        await db.query(`INSERT INTO public.tokentracker_leaderboard_pricing_meta_v1
          SELECT * FROM jsonb_populate_record(NULL::public.tokentracker_leaderboard_pricing_meta_v1, $1::jsonb)`, [JSON.stringify(row)]);
      }
      await db.query("COMMIT");
      fs.rmSync(backupPath, { force: true });
      fs.rmSync(checkpointPath, { force: true });
      console.log(JSON.stringify({ rolled_back: true, from: backup.from, to: backup.to }));
      return;
    }

    const existing = fs.existsSync(checkpointPath)
      ? JSON.parse(fs.readFileSync(checkpointPath, "utf8")) : null;
    const start = existing && existing.from === from && existing.to === to ? existing.next : from;
    if (!existing || existing.from !== from || existing.to !== to) {
      const rows = (await db.query(
        `SELECT * FROM public.tokentracker_leaderboard_pricing_daily_v1
         WHERE day >= $1 AND day < $2`, [from, to])).rows;
      const meta = (await db.query(
        `SELECT * FROM public.tokentracker_leaderboard_pricing_meta_v1
         WHERE day >= $1 AND day < $2`, [from, to])).rows;
      fs.writeFileSync(backupPath, JSON.stringify({ from, to, rows, meta }), { mode: 0o600 });
    }
    let cursor = start;
    while (cursor < to) {
      const end = addDays(cursor, batchDays) < to ? addDays(cursor, batchDays) : to;
      await db.query("SELECT public.leaderboard_pricing_daily_rebuild_v1($1::date,$2::date)", [cursor, end]);
      fs.writeFileSync(checkpointPath,
        JSON.stringify({ from, to, next: end, updated_at: new Date().toISOString() }), { mode: 0o600 });
      console.log(JSON.stringify({ rebuilt_from: cursor, rebuilt_to: end }));
      cursor = end;
    }
    console.log(JSON.stringify({ complete: true, from, to, backup: backupPath }));
  } finally {
    await db.close();
  }
}

main().catch((error) => {
  console.error("pricing history rebuild failed:", error.message);
  process.exit(1);
});
