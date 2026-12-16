"use strict";

/**
 * E4-B W03: deterministic generation-registry regressions.
 *
 * These tests only use temporary copies of the repository sources and in-memory
 * PGlite databases. They never touch the real frozen migration, a production
 * database, or another worktree.
 */
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const ROOT = path.resolve(__dirname, "..");
const INIT_NAME = "20261209000000_tokentracker_init.sql";
const SUPPLEMENTAL_NAME = "20261209000100_tokentracker_skills_and_community_tables.sql";
const LEADERBOARD_NAME = "20261209000700_tokentracker_leaderboard_refresh_rpcs.sql";
const STEP39_SOURCE = "20261213180000_leaderboard-canonical-usage.sql";

function makeFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-e4b-gen-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const rel of ["scripts", "migrations", "dashboard/edge-patches", "supabase"]) {
    const dst = path.join(dir, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.cpSync(path.join(ROOT, rel), dst, { recursive: true });
  }
  return dir;
}

function generated(dir, name) {
  return fs.readFileSync(path.join(dir, "supabase", "migrations", name));
}

function buildMigrationsCli(dir) {
  return execFileSync(process.execPath, ["scripts/supabase/build-migrations.cjs"], {
    cwd: dir,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function requireFrom(dir, rel) {
  return require(path.join(dir, rel));
}

test("E4-B W03: ordinary build is LF/idempotent and leaves all three generated migrations byte-identical", (t) => {
  const dir = makeFixture(t);
  const names = [INIT_NAME, SUPPLEMENTAL_NAME, LEADERBOARD_NAME];
  const before = new Map(names.map((name) => [name, generated(dir, name)]));

  const first = buildMigrationsCli(dir);
  assert.match(first, /Frozen init unchanged \(2 known historical CRLF checksum exception\(s\)\)/);
  const second = buildMigrationsCli(dir);
  assert.match(second, /Frozen init unchanged \(2 known historical CRLF checksum exception\(s\)\)/);

  for (const name of names) {
    assert.ok(generated(dir, name).equals(before.get(name)), `${name} changed after ordinary build`);
  }
});

test("E4-B W03: Windows CRLF sources and a CRLF frozen init keep their exact bytes", (t) => {
  const dir = makeFixture(t);
  const source = path.join(dir, "migrations", STEP39_SOURCE);
  fs.writeFileSync(source, fs.readFileSync(source, "utf8").replace(/\n/g, "\r\n"), "utf8");

  const initPath = path.join(dir, "supabase", "migrations", INIT_NAME);
  const crlfInit = Buffer.from(generated(dir, INIT_NAME).toString("utf8").replace(/\n/g, "\r\n"), "utf8");
  fs.writeFileSync(initPath, crlfInit);

  buildMigrationsCli(dir);
  assert.ok(fs.readFileSync(initPath).equals(crlfInit), "CRLF frozen init bytes were rewritten");

  const mod = requireFrom(dir, "scripts/supabase/build-migrations.cjs");
  const canonical = mod.buildSupabaseMigrationSql();
  assert.ok(!canonical.includes("\r\n"), "canonical generator must emit LF-normalized SQL");

  const { runCheck } = requireFrom(dir, "scripts/check-edge-generated.cjs");
  const result = runCheck({ checkMigrations: true, rootDir: dir, ignoreEol: true });
  assert.equal(result.ok, true, JSON.stringify(result.diffs));
  assert.equal(result.knownHistoricalExceptions.length, 2);
});

test("E4-B W03: an Edge authoritative-source change regenerates the mirror and is rejected before regeneration", (t) => {
  const dir = makeFixture(t);
  const { runCheck } = requireFrom(dir, "scripts/check-edge-generated.cjs");
  assert.equal(runCheck({ rootDir: dir }).ok, true);

  fs.writeFileSync(
    path.join(dir, "dashboard", "edge-patches", "cloud", "e4b-w03-probe.ts"),
    "export const E4B_W03_PROBE = 1;\n",
    "utf8",
  );
  const drifted = runCheck({ rootDir: dir });
  assert.equal(drifted.ok, false);
  assert.ok(drifted.diffs.some((line) => line.includes("e4b-w03-probe")));

  execFileSync(process.execPath, ["scripts/supabase/build-functions.cjs"], {
    cwd: dir,
    stdio: ["ignore", "pipe", "pipe"],
  });
  assert.equal(runCheck({ rootDir: dir }).ok, true);
});

test("E4-B W03: a real migration-source drift is rejected and is not silently preserved", (t) => {
  const dir = makeFixture(t);
  const { runCheck } = requireFrom(dir, "scripts/check-edge-generated.cjs");
  const clean = runCheck({ checkMigrations: true, rootDir: dir });
  assert.equal(clean.ok, true, JSON.stringify(clean.diffs));
  assert.equal(clean.knownHistoricalExceptions.length, 2);

  fs.appendFileSync(
    path.join(dir, "migrations", "20261215000000_leaderboard-w8-parity-and-triggers.sql"),
    "\n-- E4-B W03 real drift probe\n",
    "utf8",
  );
  const drifted = runCheck({ checkMigrations: true, rootDir: dir });
  assert.equal(drifted.ok, false);
  assert.ok(drifted.diffs.some((line) => line.includes(INIT_NAME) && line.includes("content mismatch")));
});

test("E4-B W03: a newly added manifest step is generated into the init migration", (t) => {
  const dir = makeFixture(t);
  const manifestPath = path.join(dir, "scripts", "self-host", "manifest.cjs");
  const marker = "  ];\n}\nmodule.exports={root,read,functionSql,privateFunctions,steps};";
  const text = fs.readFileSync(manifestPath, "utf8");
  assert.ok(text.includes(marker), "manifest tail marker not found");
  fs.writeFileSync(
    manifestPath,
    text.replace(marker, '    {id:"99-e4b-w03-probe",sql:"SELECT 1 AS e4b_probe;"},\n' + marker),
    "utf8",
  );

  const output = buildMigrationsCli(dir);
  assert.match(output, /Wrote Supabase migration/);
  assert.match(generated(dir, INIT_NAME).toString("utf8"), /99-e4b-w03-probe/);
  assert.equal(requireFrom(dir, "scripts/check-edge-generated.cjs").runCheck({
    checkMigrations: true,
    rootDir: dir,
  }).ok, true);
});

test("E4-B W03: isolated PGlite fresh init and historical-ledger upgrade accept CRLF source input", async (t) => {
  const { PGlite } = require("@electric-sql/pglite");
  const dir = makeFixture(t);
  const source = path.join(dir, "migrations", STEP39_SOURCE);
  fs.writeFileSync(source, fs.readFileSync(source, "utf8").replace(/\n/g, "\r\n"), "utf8");

  const mod = requireFrom(dir, "scripts/supabase/build-migrations.cjs");
  const sql = mod.buildSupabaseMigrationSql();
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(`
    CREATE ROLE anon;
    CREATE ROLE authenticated;
    CREATE ROLE service_role BYPASSRLS;
    CREATE SCHEMA auth;
    CREATE TABLE auth.users (id uuid PRIMARY KEY);
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$
      SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
    $$;
  `);

  await db.exec(sql);
  await db.exec(sql); // fresh install is idempotent even from CRLF sources
  const expectedLf = crypto
    .createHash("sha256")
    .update(mod.normalizeLineEndings(fs.readFileSync(source, "utf8")).replace(/\bproject_admin\b/g, "service_role"))
    .digest("hex");
  const before = (await db.query(
    "SELECT checksum FROM public.tokentracker_self_host_installations WHERE step = '39-leaderboard-canonical-usage'",
  )).rows;
  assert.equal(before[0].checksum, expectedLf);

  const historical = mod.HISTORICAL_HOSTED_CRLF_CHECKSUMS["39-leaderboard-canonical-usage"];
  await db.query(
    "UPDATE public.tokentracker_self_host_installations SET checksum = $1 WHERE step = '39-leaderboard-canonical-usage'",
    [historical],
  );
  await db.exec(sql);
  const after = (await db.query(
    "SELECT checksum FROM public.tokentracker_self_host_installations WHERE step = '39-leaderboard-canonical-usage'",
  )).rows;
  assert.equal(after[0].checksum, historical);
});
