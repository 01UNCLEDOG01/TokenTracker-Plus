"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { PGlite } = require("@electric-sql/pglite");

const {
  HISTORICAL_HOSTED_CRLF_CHECKSUMS,
  normalizeLineEndings,
  acceptedChecksumsForStep,
  buildSupabaseMigrationSql,
} = require("../scripts/supabase/build-migrations.cjs");
const {
  HISTORICAL_SELF_HOST_CRLF_CHECKSUMS,
  install,
} = require("../scripts/self-host/install.cjs");
const { steps: manifestSteps } = require("../scripts/self-host/manifest.cjs");
const { reconcileLegacySteps } = require("../scripts/self-host/reconcile-ledger.cjs");
const { compareInitMigration } = require("../scripts/check-edge-generated.cjs");

const ROOT = path.resolve(__dirname, "..");

function sha256(str) {
  return crypto.createHash("sha256").update(str).digest("hex");
}

async function createHostedBaseDb() {
  const db = new PGlite();
  await db.exec(`
    CREATE ROLE anon;
    CREATE ROLE authenticated;
    CREATE ROLE service_role BYPASSRLS;
    CREATE SCHEMA auth;
    CREATE TABLE auth.users (id uuid PRIMARY KEY);
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$
      SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
    $$;
    GRANT USAGE ON SCHEMA auth TO service_role;
    GRANT SELECT(id) ON auth.users TO service_role;
  `);
  return db;
}

async function createSelfHostBaseDb() {
  const db = new PGlite();
  await db.exec(`
    CREATE ROLE anon;
    CREATE ROLE authenticated;
    CREATE ROLE service_role;
    CREATE ROLE project_admin BYPASSRLS;
    CREATE SCHEMA auth;
    CREATE TABLE auth.users (id uuid PRIMARY KEY);
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$
      SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
    $$;
    GRANT USAGE ON SCHEMA auth TO project_admin;
    GRANT SELECT(id) ON auth.users TO project_admin;
  `);
  return db;
}

test("CRLF migration compat: fresh install records LF checksums, repeat execution is idempotent", async (t) => {
  const db = await createHostedBaseDb();
  t.after(() => db.close());

  const sql = buildSupabaseMigrationSql();
  await db.exec(sql);
  // Repeat execution must succeed idempotently
  await db.exec(sql);

  const rows = (await db.query(
    "SELECT step, checksum FROM public.tokentracker_self_host_installations WHERE step IN ('39-leaderboard-canonical-usage', '41-leaderboard-trae-pricing-components') ORDER BY step",
  )).rows;
  assert.equal(rows.length, 2);

  const s39 = manifestSteps().find((s) => s.id === "39-leaderboard-canonical-usage");
  const s41 = manifestSteps().find((s) => s.id === "41-leaderboard-trae-pricing-components");
  const expected39 = sha256(normalizeLineEndings(s39.sql).replace(/\bproject_admin\b/g, "service_role"));
  const expected41 = sha256(normalizeLineEndings(s41.sql).replace(/\bproject_admin\b/g, "service_role"));

  assert.equal(rows[0].checksum, expected39);
  assert.equal(rows[1].checksum, expected41);
  assert.notEqual(rows[0].checksum, HISTORICAL_HOSTED_CRLF_CHECKSUMS["39-leaderboard-canonical-usage"]);
});

test("CRLF migration compat: upgrading historical CRLF ledger and LF ledger both succeed without replay", async (t) => {
  const db = await createHostedBaseDb();
  t.after(() => db.close());

  const sql = buildSupabaseMigrationSql();
  await db.exec(sql);

  // Switch step 39 and 41 ledger rows to the exact historical CRLF hashes (simulating prod DB)
  await db.query(
    "UPDATE public.tokentracker_self_host_installations SET checksum = $1 WHERE step = '39-leaderboard-canonical-usage'",
    [HISTORICAL_HOSTED_CRLF_CHECKSUMS["39-leaderboard-canonical-usage"]],
  );
  await db.query(
    "UPDATE public.tokentracker_self_host_installations SET checksum = $1 WHERE step = '41-leaderboard-trae-pricing-components'",
    [HISTORICAL_HOSTED_CRLF_CHECKSUMS["41-leaderboard-trae-pricing-components"]],
  );

  // Upgrade run on historical CRLF ledger must pass and NOT overwrite the historical ledger row
  await db.exec(sql);
  const afterCrlf = (await db.query(
    "SELECT step, checksum FROM public.tokentracker_self_host_installations WHERE step IN ('39-leaderboard-canonical-usage', '41-leaderboard-trae-pricing-components') ORDER BY step",
  )).rows;
  assert.equal(afterCrlf[0].checksum, HISTORICAL_HOSTED_CRLF_CHECKSUMS["39-leaderboard-canonical-usage"]);
  assert.equal(afterCrlf[1].checksum, HISTORICAL_HOSTED_CRLF_CHECKSUMS["41-leaderboard-trae-pricing-components"]);

  // reconcileLegacySteps must also accept historical CRLF checksums on hosted track
  const rec = await reconcileLegacySteps(db, { apply: false, track: "hosted" });
  assert.equal(rec.track, "hosted");
});

test("CRLF migration compat: self-host install accepts both LF and historical CRLF ledger, rejects real tampering", async (t) => {
  const db = await createSelfHostBaseDb();
  t.after(() => db.close());

  await install(db);
  await install(db); // repeat execution

  // Historical self-host CRLF ledger upgrade
  await db.query(
    "UPDATE public.tokentracker_self_host_installations SET checksum = $1 WHERE step = '39-leaderboard-canonical-usage'",
    [HISTORICAL_SELF_HOST_CRLF_CHECKSUMS["39-leaderboard-canonical-usage"]],
  );
  await db.query(
    "UPDATE public.tokentracker_self_host_installations SET checksum = $1 WHERE step = '41-leaderboard-trae-pricing-components'",
    [HISTORICAL_SELF_HOST_CRLF_CHECKSUMS["41-leaderboard-trae-pricing-components"]],
  );
  await install(db);

  // Arbitrary ledger tamper MUST still fail closed
  await db.query(
    "UPDATE public.tokentracker_self_host_installations SET checksum = 'deadbeef' WHERE step = '39-leaderboard-canonical-usage'",
  );
  await assert.rejects(install(db), /Installed step has changed: 39-leaderboard-canonical-usage/);
});

test("CRLF migration compat: modifying step 39 SQL drops historical alias and rejects installed DB", () => {
  const s39 = manifestSteps().find((s) => s.id === "39-leaderboard-canonical-usage");
  const modifiedSql = normalizeLineEndings(s39.sql).replace(/\bproject_admin\b/g, "service_role") + "\n-- real SQL edit\n";
  const accepted = acceptedChecksumsForStep("39-leaderboard-canonical-usage", modifiedSql);
  assert.equal(accepted.length, 1);
  assert.ok(!accepted.includes(HISTORICAL_HOSTED_CRLF_CHECKSUMS["39-leaderboard-canonical-usage"]));
});

test("check-edge-generated: distinguishes known historical CRLF exceptions from real init drift", () => {
  const committedInit = fs.readFileSync(
    path.join(ROOT, "supabase", "migrations", "20261209000000_tokentracker_init.sql"),
  );
  const generatedSql = Buffer.from(buildSupabaseMigrationSql(), "utf8");
  const mod = require("../scripts/supabase/build-migrations.cjs");

  const cleanRes = compareInitMigration(generatedSql, committedInit, mod, { ignoreEol: true });
  assert.deepEqual(cleanRes.diffs, []);
  assert.equal(cleanRes.knownHistoricalExceptions.length, 2);

  // Any real drift on another step or body must fail closed
  const tamperedCommitted = Buffer.from(
    committedInit.toString("utf8").replace("01-private-baseline", "01-private-tampered"),
    "utf8",
  );
  const driftRes = compareInitMigration(generatedSql, tamperedCommitted, mod, { ignoreEol: true });
  assert.equal(driftRes.diffs.length, 1);
  assert.match(driftRes.diffs[0], /content mismatch/);

  // Negative 1: an unlisted step (e.g. step 40) having a CRLF checksum mismatch MUST NOT be exempted
  const s40 = manifestSteps().find((s) => s.id === "40-trae-coverage-cursor-decouple");
  const s40Lf = sha256(normalizeLineEndings(s40.sql).replace(/\bproject_admin\b/g, "service_role"));
  const s40Crlf = sha256(normalizeLineEndings(s40.sql).replace(/\bproject_admin\b/g, "service_role").replace(/\n/g, "\r\n"));
  const unlistedStepDrift = Buffer.from(
    committedInit.toString("utf8").replaceAll(s40Lf, s40Crlf),
    "utf8",
  );
  const unlistedRes = compareInitMigration(generatedSql, unlistedStepDrift, mod, { ignoreEol: true });
  assert.equal(unlistedRes.diffs.length, 1);

  // Negative 2: step 39 in init.sql with an unknown/corrupted checksum MUST fail closed
  const bad39Init = Buffer.from(
    committedInit
      .toString("utf8")
      .replaceAll(HISTORICAL_HOSTED_CRLF_CHECKSUMS["39-leaderboard-canonical-usage"], "f".repeat(64)),
    "utf8",
  );
  const bad39Res = compareInitMigration(generatedSql, bad39Init, mod, { ignoreEol: true });
  assert.equal(bad39Res.diffs.length, 1);

  // Negative 3: modifying step 39 source SQL breaks historical exemption and fails full runCheck
  const os = require("node:os");
  const { runCheck } = require("../scripts/check-edge-generated.cjs");
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), "tt-neg-mig-"));
  try {
    for (const dir of ["dashboard/edge-patches", "scripts", "migrations", "supabase"]) {
      fs.cpSync(path.join(ROOT, dir), path.join(tmpRepo, dir), { recursive: true });
    }
    const target39 = path.join(tmpRepo, "migrations", "20261213180000_leaderboard-canonical-usage.sql");
    fs.appendFileSync(target39, "\n-- unapproved SQL drift\n", "utf8");
    const fullNeg = runCheck({ checkMigrations: true, ignoreEol: true, rootDir: tmpRepo });
    assert.equal(fullNeg.ok, false);
    assert.ok(fullNeg.diffs.some((d) => d.includes("20261209000000_tokentracker_init.sql")));
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});
