#!/usr/bin/env node
"use strict";

/**
 * Verifies deterministic generation parity without mutating the working tree:
 *   1. dashboard/edge-patches/*.ts -> supabase/functions/* & supabase/config.toml
 *      (via scripts/supabase/build-functions.cjs)
 *   2. migrations/ + scripts/self-host/ -> supabase/migrations/20261209000*
 *      (via scripts/supabase/build-migrations.cjs; skipped unless --check-migrations is passed,
 *       or reported clearly when checking full generation parity).
 */
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { execFileSync } = require("node:child_process");

const ROOT = path.resolve(__dirname, "..");

function walkFiles(dir, base = dir, out = {}) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, base, out);
    } else {
      out[path.relative(base, full).replace(/\\/g, "/")] = fs.readFileSync(full);
    }
  }
  return out;
}

function compareTrees(label, generatedMap, committedMap, { ignoreEol = false } = {}) {
  const keys = new Set([...Object.keys(generatedMap), ...Object.keys(committedMap)]);
  const diffs = [];
  for (const rel of [...keys].sort()) {
    const g = generatedMap[rel];
    const c = committedMap[rel];
    if (!g) {
      diffs.push(`${label}: extra committed file not produced by generator: ${rel}`);
    } else if (!c) {
      diffs.push(`${label}: missing committed file expected from generator: ${rel}`);
    } else if (!g.equals(c)) {
      const gNorm = g.toString("utf8").replace(/\r\n/g, "\n");
      const cNorm = c.toString("utf8").replace(/\r\n/g, "\n");
      if (gNorm === cNorm) {
        if (!ignoreEol) {
          diffs.push(`${label}: CRLF/LF line-ending difference (check .gitattributes): ${rel}`);
        }
      } else {
        diffs.push(`${label}: content mismatch: ${rel}`);
      }
    }
  }
  return diffs;
}

function runCheck({ checkMigrations = false, ignoreEol = true } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tt-check-edge-"));
  try {
    fs.cpSync(path.join(ROOT, "dashboard", "edge-patches"), path.join(tmp, "dashboard", "edge-patches"), {
      recursive: true,
    });
    fs.cpSync(path.join(ROOT, "scripts"), path.join(tmp, "scripts"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "supabase"), { recursive: true });

    execFileSync(process.execPath, [path.join(tmp, "scripts", "supabase", "build-functions.cjs")], {
      stdio: "pipe",
    });

    const diffs = [];
    const genFuncs = walkFiles(path.join(tmp, "supabase", "functions"));
    const curFuncs = walkFiles(path.join(ROOT, "supabase", "functions"));
    diffs.push(...compareTrees("edge-functions", genFuncs, curFuncs, { ignoreEol }));

    const genToml = { "config.toml": fs.readFileSync(path.join(tmp, "supabase", "config.toml")) };
    const curToml = { "config.toml": fs.readFileSync(path.join(ROOT, "supabase", "config.toml")) };
    diffs.push(...compareTrees("supabase-config", genToml, curToml, { ignoreEol }));

    if (checkMigrations) {
      fs.cpSync(path.join(ROOT, "migrations"), path.join(tmp, "migrations"), { recursive: true });
      fs.mkdirSync(path.join(tmp, "supabase", "migrations"), { recursive: true });
      execFileSync(process.execPath, [path.join(tmp, "scripts", "supabase", "build-migrations.cjs")], {
        stdio: "pipe",
      });
      const generatedMigrationNames = [
        "20261209000000_tokentracker_init.sql",
        "20261209000100_tokentracker_skills_and_community_tables.sql",
        "20261209000700_tokentracker_leaderboard_refresh_rpcs.sql",
      ];
      const genMig = {};
      const curMig = {};
      for (const name of generatedMigrationNames) {
        const gp = path.join(tmp, "supabase", "migrations", name);
        const cp = path.join(ROOT, "supabase", "migrations", name);
        if (fs.existsSync(gp)) genMig[name] = fs.readFileSync(gp);
        if (fs.existsSync(cp)) curMig[name] = fs.readFileSync(cp);
      }
      diffs.push(...compareTrees("supabase-migrations", genMig, curMig, { ignoreEol }));
    }

    return { ok: diffs.length === 0, diffs };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

if (require.main === module) {
  const checkMigrations = process.argv.includes("--check-migrations");
  const strictEol = process.argv.includes("--strict-eol");
  const res = runCheck({ checkMigrations, ignoreEol: !strictEol });
  if (!res.ok) {
    console.error("Generated tree drift detected:");
    for (const d of res.diffs) console.error(" - " + d);
    process.exit(1);
  }
  console.log(
    `check-edge-generated OK (edge-functions + config.toml${checkMigrations ? " + supabase-migrations" : ""})`,
  );
}

module.exports = { runCheck, compareTrees, walkFiles };
