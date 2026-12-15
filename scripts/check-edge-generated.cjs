#!/usr/bin/env node
"use strict";

/**
 * Verifies deterministic generation parity without mutating the working tree:
 *   1. dashboard/edge-patches/*.ts -> supabase/functions/* & supabase/config.toml
 *      (via scripts/supabase/build-functions.cjs)
 *   2. migrations/ + scripts/self-host/ -> supabase/migrations/20261209000*
 *      (via scripts/supabase/build-migrations.cjs when --check-migrations is passed).
 *
 * Explicitly distinguishes known historical CRLF checksum exceptions on the frozen
 * 20261209000000_tokentracker_init.sql (steps 39 and 41 only, when source SQL is
 * unmodified) from any new or real drift.
 */
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { execFileSync } = require("node:child_process");
const { createHash } = require("node:crypto");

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

function compareInitMigration(generatedBuf, committedBuf, buildMigrationsModule, { ignoreEol = true } = {}) {
  if (!generatedBuf || !committedBuf) {
    return {
      diffs: compareTrees("supabase-migrations", { "20261209000000_tokentracker_init.sql": generatedBuf }, { "20261209000000_tokentracker_init.sql": committedBuf }, { ignoreEol }),
      knownHistoricalExceptions: [],
    };
  }
  const genStr = generatedBuf.toString("utf8");
  const curStr = committedBuf.toString("utf8");
  if (generatedBuf.equals(committedBuf)) {
    return { diffs: [], knownHistoricalExceptions: [] };
  }
  const genNorm = genStr.replace(/\r\n/g, "\n");
  let curNorm = curStr.replace(/\r\n/g, "\n");
  if (genNorm === curNorm) {
    return {
      diffs: ignoreEol ? [] : ["supabase-migrations: CRLF/LF line-ending difference: 20261209000000_tokentracker_init.sql"],
      knownHistoricalExceptions: [],
    };
  }

  const exceptions = [];
  const historicalMap = buildMigrationsModule.HISTORICAL_HOSTED_CRLF_CHECKSUMS || {};
  for (const [stepId, crlfHash] of Object.entries(historicalMap)) {
    const stepCheckRe = new RegExp(
      `SELECT checksum INTO v_checksum FROM public\\.tokentracker_self_host_installations WHERE step = '${stepId}';\\n` +
        `  IF FOUND AND v_checksum NOT IN \\('([a-f0-9]{64})', '${crlfHash}'\\) THEN`,
    );
    const genMatch = genNorm.match(stepCheckRe);
    if (!genMatch) continue;
    const lfHash = genMatch[1];

    const oldCheck =
      `SELECT checksum INTO v_checksum FROM public.tokentracker_self_host_installations WHERE step = '${stepId}';\n` +
      `  IF FOUND AND v_checksum <> '${crlfHash}' THEN`;
    const newCheck =
      `SELECT checksum INTO v_checksum FROM public.tokentracker_self_host_installations WHERE step = '${stepId}';\n` +
      `  IF FOUND AND v_checksum NOT IN ('${lfHash}', '${crlfHash}') THEN`;

    const oldInsert = `INSERT INTO public.tokentracker_self_host_installations(step, checksum) VALUES ('${stepId}', '${crlfHash}');`;
    const newInsert = `INSERT INTO public.tokentracker_self_host_installations(step, checksum) VALUES ('${stepId}', '${lfHash}');`;

    if (curNorm.includes(oldCheck) && curNorm.includes(oldInsert)) {
      curNorm = curNorm.replace(oldCheck, newCheck).replace(oldInsert, newInsert);
      exceptions.push({
        file: "20261209000000_tokentracker_init.sql",
        step: stepId,
        historicalCrlfChecksum: crlfHash,
        canonicalLfChecksum: lfHash,
      });
    }
  }

  if (genNorm === curNorm) {
    return { diffs: [], knownHistoricalExceptions: exceptions };
  }

  return {
    diffs: ["supabase-migrations: content mismatch: 20261209000000_tokentracker_init.sql"],
    knownHistoricalExceptions: exceptions,
  };
}

function runCheck({ checkMigrations = false, ignoreEol = true, rootDir = ROOT } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tt-check-edge-"));
  try {
    fs.cpSync(path.join(rootDir, "dashboard", "edge-patches"), path.join(tmp, "dashboard", "edge-patches"), {
      recursive: true,
    });
    fs.cpSync(path.join(rootDir, "scripts"), path.join(tmp, "scripts"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "supabase"), { recursive: true });

    execFileSync(process.execPath, [path.join(tmp, "scripts", "supabase", "build-functions.cjs")], {
      stdio: "pipe",
    });

    const diffs = [];
    const knownHistoricalExceptions = [];
    const genFuncs = walkFiles(path.join(tmp, "supabase", "functions"));
    const curFuncs = walkFiles(path.join(rootDir, "supabase", "functions"));
    diffs.push(...compareTrees("edge-functions", genFuncs, curFuncs, { ignoreEol }));

    const genToml = { "config.toml": fs.readFileSync(path.join(tmp, "supabase", "config.toml")) };
    const curToml = { "config.toml": fs.readFileSync(path.join(rootDir, "supabase", "config.toml")) };
    diffs.push(...compareTrees("supabase-config", genToml, curToml, { ignoreEol }));

    if (checkMigrations) {
      fs.cpSync(path.join(rootDir, "migrations"), path.join(tmp, "migrations"), { recursive: true });
      fs.mkdirSync(path.join(tmp, "supabase", "migrations"), { recursive: true });
      execFileSync(process.execPath, [path.join(tmp, "scripts", "supabase", "build-migrations.cjs")], {
        stdio: "pipe",
      });

      const buildMigrationsModule = require(path.join(tmp, "scripts", "supabase", "build-migrations.cjs"));
      const initName = "20261209000000_tokentracker_init.sql";
      const initGenPath = path.join(tmp, "supabase", "migrations", initName);
      const initCurPath = path.join(rootDir, "supabase", "migrations", initName);
      const initRes = compareInitMigration(
        fs.existsSync(initGenPath) ? fs.readFileSync(initGenPath) : null,
        fs.existsSync(initCurPath) ? fs.readFileSync(initCurPath) : null,
        buildMigrationsModule,
        { ignoreEol },
      );
      diffs.push(...initRes.diffs);
      knownHistoricalExceptions.push(...initRes.knownHistoricalExceptions);

      const otherMigrations = [
        "20261209000100_tokentracker_skills_and_community_tables.sql",
        "20261209000700_tokentracker_leaderboard_refresh_rpcs.sql",
      ];
      const genMig = {};
      const curMig = {};
      for (const name of otherMigrations) {
        const gp = path.join(tmp, "supabase", "migrations", name);
        const cp = path.join(rootDir, "supabase", "migrations", name);
        if (fs.existsSync(gp)) genMig[name] = fs.readFileSync(gp);
        if (fs.existsSync(cp)) curMig[name] = fs.readFileSync(cp);
      }
      diffs.push(...compareTrees("supabase-migrations", genMig, curMig, { ignoreEol }));
    }

    return { ok: diffs.length === 0, diffs, knownHistoricalExceptions };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

if (require.main === module) {
  const checkMigrations = process.argv.includes("--check-migrations");
  const strictEol = process.argv.includes("--strict-eol");
  const res = runCheck({ checkMigrations, ignoreEol: !strictEol });
  if (res.knownHistoricalExceptions.length > 0) {
    console.log("[KNOWN_HISTORICAL_EXCEPTION] Frozen init retains historical CRLF checksums (source unmodified):");
    for (const ex of res.knownHistoricalExceptions) {
      console.log(` - ${ex.file} :: ${ex.step} (crlf=${ex.historicalCrlfChecksum.slice(0, 12)}..., lf=${ex.canonicalLfChecksum.slice(0, 12)}...)`);
    }
  }
  if (!res.ok) {
    console.error("[REAL_DRIFT] Generated tree drift detected:");
    for (const d of res.diffs) console.error(" - " + d);
    process.exit(1);
  }
  console.log(
    `check-edge-generated OK (edge-functions + config.toml${checkMigrations ? " + supabase-migrations" : ""})`,
  );
}

module.exports = { runCheck, compareTrees, compareInitMigration, walkFiles };
