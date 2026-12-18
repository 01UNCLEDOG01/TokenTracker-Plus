"use strict";

/**
 * E4-B W03: deterministic generation-registry regressions.
 *
 * These tests only use temporary copies of the repository sources and in-memory
 * PGlite databases. They never touch the real frozen migration, a production
 * database, or another worktree.
 */
const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { makeTempDir } = require("./helpers/temp-dir");

const ROOT = path.resolve(__dirname, "..");
const INIT_NAME = "20261209000000_tokentracker_init.sql";
const SUPPLEMENTAL_NAME = "20261209000100_tokentracker_skills_and_community_tables.sql";
const LEADERBOARD_NAME = "20261209000700_tokentracker_leaderboard_refresh_rpcs.sql";
const STEP39_SOURCE = "20261213180000_leaderboard-canonical-usage.sql";

function makeFixture(t) {
  // realpath the fixture dir: build-migrations.cjs compares the target path
  // against its own DEFAULT_OUT (built from __dirname, which Node resolves
  // through realpath). On macOS the raw mkdtemp path is `/var/...` while the
  // module's __dirname is `/private/var/...`; a non-canonical target would
  // take the fresh-file branch and bypass the atomic stage/commit under test.
  const dir = makeTempDir("tt-e4b-gen-");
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

test("E4-B W03: a newly added manifest step is merged into the frozen init without rewriting frozen bytes", (t) => {
  const dir = makeFixture(t);
  const before = generated(dir, INIT_NAME);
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
  assert.match(output, /Frozen init updated \(1 new migration step\(s\): 99-e4b-w03-probe\)/);
  const after = generated(dir, INIT_NAME).toString("utf8");
  assert.match(after, /99-e4b-w03-probe/);
  // Existing frozen header, footer and every existing step block are preserved.
  const mod = requireFrom(dir, "scripts/supabase/build-migrations.cjs");
  const beforeParts = mod.splitInitMigration(before.toString("utf8"));
  const afterParts = mod.splitInitMigration(after);
  assert.equal(afterParts.header, beforeParts.header);
  assert.equal(afterParts.footer, beforeParts.footer);
  assert.equal(afterParts.blocks.length, beforeParts.blocks.length + 1);
  const afterById = new Map(afterParts.blocks.map((block) => [block.id, block.text]));
  for (const block of beforeParts.blocks) {
    assert.equal(afterById.get(block.id), block.text, `frozen step ${block.id} was rewritten`);
  }
  for (const step of Object.keys(mod.HISTORICAL_HOSTED_CRLF_CHECKSUMS)) {
    assert.ok(afterById.get(step).includes(`v_checksum <> '${mod.HISTORICAL_HOSTED_CRLF_CHECKSUMS[step]}'`),
      `${step} historical checksum shape was rewritten`);
  }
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

test("E4-B W09: classifier separates the four generation outcomes before any write", (t) => {
  const dir = makeFixture(t);
  const mod = requireFrom(dir, "scripts/supabase/build-migrations.cjs");
  const committed = generated(dir, INIT_NAME).toString("utf8");
  const canonical = mod.buildSupabaseMigrationSql();

  assert.equal(mod.classifyFrozenInitDelta(committed, committed).kind, "unchanged");
  assert.equal(mod.classifyFrozenInitDelta(committed, committed.replace(/\n/g, "\r\n")).kind, "eol-only");
  const historical = mod.classifyFrozenInitDelta(canonical, committed);
  assert.equal(historical.kind, "historical-exception");
  assert.equal(historical.knownExceptions.length, 2);

  const syntheticBlock = [
    "DO $install$ DECLARE v_checksum text; BEGIN",
    "  SELECT checksum INTO v_checksum FROM public.tokentracker_self_host_installations WHERE step = '99-classifier-probe';",
    "  IF FOUND AND v_checksum <> '0000000000000000000000000000000000000000000000000000000000000000' THEN",
    "    RAISE EXCEPTION 'Installed step has changed: %', '99-classifier-probe';",
    "  END IF;",
    "END $install$;",
  ].join("\n");
  const withNewStep = canonical.replace("UPDATE public.tokentracker_cloud_policy",
    syntheticBlock + "\n\nUPDATE public.tokentracker_cloud_policy");
  const added = mod.classifyFrozenInitDelta(withNewStep, committed);
  assert.equal(added.kind, "new-steps");
  assert.deepEqual(added.additions, ["99-classifier-probe"]);

  const parts = mod.splitInitMigration(committed);
  const frozen40 = parts.blocks.find((block) => block.id === "40-trae-coverage-cursor-decouple");
  const tamperedStep = committed.replace(frozen40.text, frozen40.text.replace(/[a-f0-9]{64}/, "f".repeat(64)));
  const stepDrift = mod.classifyFrozenInitDelta(canonical, tamperedStep);
  assert.equal(stepDrift.kind, "unexpected-drift");
  assert.ok(stepDrift.reasons.some((reason) => reason.includes("changed frozen step: 40-")));

  const headerDrift = mod.classifyFrozenInitDelta(canonical,
    committed.replace("-- TokenTracker Plus Supabase initialization migration", "-- Tampered initialization migration"));
  assert.ok(headerDrift.reasons.some((reason) => reason.includes("header drift")));
  const missingFrozenStep = mod.classifyFrozenInitDelta(canonical, committed.replace(frozen40.text, ""));
  assert.equal(missingFrozenStep.kind, "unexpected-drift");
  assert.ok(missingFrozenStep.reasons.some((reason) => reason.includes("out-of-order new steps: 40-")));

  const canonicalWithout40 = canonical.replace(mod.splitInitMigration(canonical).blocks
    .find((block) => block.id === "40-trae-coverage-cursor-decouple").text, "");
  const generatedRemoval = mod.classifyFrozenInitDelta(canonicalWithout40, committed);
  assert.ok(generatedRemoval.reasons.some((reason) => reason.includes("removed frozen steps: 40-")));
});

test("E4-B W09: an Edge-only source change leaves migration generation untouched", (t) => {
  const dir = makeFixture(t);
  const before = generated(dir, INIT_NAME);
  fs.writeFileSync(
    path.join(dir, "dashboard", "edge-patches", "cloud", "e4b-w09-probe.ts"),
    "export const E4B_W09_PROBE = 1;\n",
    "utf8",
  );
  const mod = requireFrom(dir, "scripts/supabase/build-migrations.cjs");
  const canonicalBefore = mod.buildSupabaseMigrationSql();
  const output = buildMigrationsCli(dir);
  // Migration output is independent of Edge sources: the only difference from
  // the frozen file remains the pre-existing historical checksum exception.
  assert.equal(mod.buildSupabaseMigrationSql(), canonicalBefore);
  assert.match(output, /Frozen init unchanged \(2 known historical CRLF checksum exception\(s\)\)/);
  assert.ok(generated(dir, INIT_NAME).equals(before));
  const { runCheck } = requireFrom(dir, "scripts/check-edge-generated.cjs");
  assert.equal(runCheck({ rootDir: dir }).ok, false);
  execFileSync(process.execPath, ["scripts/supabase/build-functions.cjs"], {
    cwd: dir,
    stdio: ["ignore", "pipe", "pipe"],
  });
  assert.equal(runCheck({ rootDir: dir }).ok, true);
});

test("E4-B W09: frozen step drift aborts the build before any generated file is written", (t) => {
  const dir = makeFixture(t);
  const before = {
    init: generated(dir, INIT_NAME),
    supplemental: generated(dir, SUPPLEMENTAL_NAME),
    leaderboard: generated(dir, LEADERBOARD_NAME),
  };
  const mod = requireFrom(dir, "scripts/supabase/build-migrations.cjs");
  const parts = mod.splitInitMigration(before.init.toString("utf8"));
  const frozen40 = parts.blocks.find((block) => block.id === "40-trae-coverage-cursor-decouple");
  const tampered = before.init.toString("utf8").replace(frozen40.text, frozen40.text.replace(/[a-f0-9]{64}/, "f".repeat(64)));
  fs.writeFileSync(path.join(dir, "supabase", "migrations", INIT_NAME), tampered, "utf8");

  const result = spawnSync(process.execPath, ["scripts/supabase/build-migrations.cjs"], {
    cwd: dir,
    encoding: "utf8",
  });
  assert.notEqual(result.status, 0, result.stdout);
  assert.match(result.stderr, /\[FROZEN_INIT_DRIFT\]/);
  assert.match(result.stderr, /changed frozen step: 40-trae-coverage-cursor-decouple/);
  assert.equal(fs.readFileSync(path.join(dir, "supabase", "migrations", INIT_NAME), "utf8"), tampered);
  assert.ok(generated(dir, SUPPLEMENTAL_NAME).equals(before.supplemental));
  assert.ok(generated(dir, LEADERBOARD_NAME).equals(before.leaderboard));
});

test("E4-B W21: reordered frozen steps and inter-step content are unexpected drift", (t) => {
  const dir = makeFixture(t);
  const mod = requireFrom(dir, "scripts/supabase/build-migrations.cjs");
  const committed = generated(dir, INIT_NAME).toString("utf8");
  const canonical = mod.buildSupabaseMigrationSql();
  const parts = mod.splitInitMigration(committed);
  const step40 = parts.blocks.find((block) => block.id === "40-trae-coverage-cursor-decouple");
  const step41 = parts.blocks.find((block) => block.id === "41-leaderboard-trae-pricing-components");

  const reordered = committed
    .replace(step40.text, "__E4B_SWAP__")
    .replace(step41.text, step40.text)
    .replace("__E4B_SWAP__", step41.text);
  const reorderResult = mod.classifyFrozenInitDelta(canonical, reordered);
  assert.equal(reorderResult.kind, "unexpected-drift");
  assert.ok(reorderResult.reasons.some((reason) => reason.includes("reordered frozen steps")));

  const injectedGap = committed.replace(
    "END $install$;\n\nDO $install$",
    "END $install$;\n\n-- E4-B injected between steps\n\nDO $install$",
  );
  const gapResult = mod.classifyFrozenInitDelta(canonical, injectedGap);
  assert.equal(gapResult.kind, "unexpected-drift");
  assert.ok(gapResult.reasons.some((reason) => reason.includes("changed content between steps")));

  fs.writeFileSync(path.join(dir, "supabase", "migrations", INIT_NAME), injectedGap, "utf8");
  const result = spawnSync(process.execPath, ["scripts/supabase/build-migrations.cjs"], {
    cwd: dir,
    encoding: "utf8",
  });
  assert.notEqual(result.status, 0, result.stdout);
  assert.match(result.stderr, /changed content between steps/);
  assert.equal(generated(dir, INIT_NAME).toString("utf8"), injectedGap);
});

test("E4-B W21: a failed new-step write leaves the frozen init intact", (t) => {
  const dir = makeFixture(t);
  const manifestPath = path.join(dir, "scripts", "self-host", "manifest.cjs");
  const marker = "  ];\n}\nmodule.exports={root,read,functionSql,privateFunctions,steps};";
  const text = fs.readFileSync(manifestPath, "utf8");
  fs.writeFileSync(manifestPath, text.replace(marker,
    '    {id:"99-e4b-w21-probe",sql:"SELECT 1 AS e4b_w21_probe;"},\n' + marker), "utf8");

  const mod = requireFrom(dir, "scripts/supabase/build-migrations.cjs");
  const initPath = path.join(dir, "supabase", "migrations", INIT_NAME);
  const before = fs.readFileSync(initPath);
  const nodeFs = require("node:fs");
  const originalRename = nodeFs.renameSync;
  nodeFs.renameSync = () => { throw Object.assign(new Error("simulated rename failure"), { code: "EIO" }); };
  try {
    assert.throws(
      () => mod.writeGeneratedInit(initPath, mod.buildSupabaseMigrationSql()),
      /simulated rename failure/,
    );
  } finally {
    nodeFs.renameSync = originalRename;
  }
  assert.ok(fs.readFileSync(initPath).equals(before), "frozen init was damaged by a failed write");
  const leftovers = fs.readdirSync(path.join(dir, "supabase", "migrations"))
    .filter((name) => name.includes(".e4b-"));
  assert.deepEqual(leftovers, [], "temporary atomic-write files must be cleaned up");
});

test("E4-B W09: a missing frozen init is generated fresh and supports clean install plus historical upgrade", async (t) => {
  const { PGlite } = require("@electric-sql/pglite");
  const dir = makeFixture(t);
  const initPath = path.join(dir, "supabase", "migrations", INIT_NAME);
  fs.rmSync(initPath);
  assert.match(buildMigrationsCli(dir), /Wrote Supabase migration/);
  const sql = fs.readFileSync(initPath, "utf8");
  const mod = requireFrom(dir, "scripts/supabase/build-migrations.cjs");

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
  await db.exec(sql);
  const source = path.join(dir, "migrations", STEP39_SOURCE);
  const expectedLf = crypto.createHash("sha256")
    .update(mod.normalizeLineEndings(fs.readFileSync(source, "utf8")).replace(/\bproject_admin\b/g, "service_role"))
    .digest("hex");
  const fresh = (await db.query(
    "SELECT checksum FROM public.tokentracker_self_host_installations WHERE step = '39-leaderboard-canonical-usage'",
  )).rows;
  assert.equal(fresh[0].checksum, expectedLf);

  const historical = mod.HISTORICAL_HOSTED_CRLF_CHECKSUMS["39-leaderboard-canonical-usage"];
  await db.query(
    "UPDATE public.tokentracker_self_host_installations SET checksum = $1 WHERE step = '39-leaderboard-canonical-usage'",
    [historical],
  );
  await db.exec(sql);
  const upgraded = (await db.query(
    "SELECT checksum FROM public.tokentracker_self_host_installations WHERE step = '39-leaderboard-canonical-usage'",
  )).rows;
  assert.equal(upgraded[0].checksum, historical);
});

test("E4-B W27: appended step preserves existing gaps and merged tree is verified pre-write", (t) => {
  const dir = makeFixture(t);
  const before = generated(dir, INIT_NAME).toString("utf8");
  const manifestPath = path.join(dir, "scripts", "self-host", "manifest.cjs");
  const marker = "  ];\n}\nmodule.exports={root,read,functionSql,privateFunctions,steps};";
  const text = fs.readFileSync(manifestPath, "utf8");
  fs.writeFileSync(manifestPath, text.replace(marker,
    '    {id:"99-e4b-w27-probe",sql:"SELECT 1 AS e4b_w27_probe;"},\n' + marker), "utf8");
  buildMigrationsCli(dir);

  const after = generated(dir, INIT_NAME).toString("utf8");
  const mod = requireFrom(dir, "scripts/supabase/build-migrations.cjs");
  const beforeParts = mod.splitInitMigration(before);
  const afterParts = mod.splitInitMigration(after);
  const afterIndex = new Map(afterParts.blocks.map((block, index) => [block.id, index]));
  for (let index = 0; index < beforeParts.blocks.length - 1; index += 1) {
    const left = beforeParts.blocks[index].id;
    const right = beforeParts.blocks[index + 1].id;
    const afterLeft = afterIndex.get(left);
    if (afterLeft !== undefined && afterIndex.get(right) === afterLeft + 1) {
      assert.equal(
        afterParts.gapAfter[afterLeft],
        beforeParts.gapAfter[index],
        `gap between ${left} and ${right} changed`,
      );
    }
  }

  const canonical = mod.buildSupabaseMigrationSql();
  assert.equal(mod.verifyMergedInit(canonical, after).diffs.length, 0);
  const frozen40 = afterParts.blocks.find((block) => block.id === "40-trae-coverage-cursor-decouple");
  const tampered = after.replace(frozen40.text, frozen40.text.replace(/[a-f0-9]{64}/, "f".repeat(64)));
  assert.throws(() => mod.verifyMergedInit(canonical, tampered), /merged init mismatch/);
});

test("E4-B W27: a temp-file write failure leaves the original and cleans up", (t) => {
  const dir = makeFixture(t);
  const manifestPath = path.join(dir, "scripts", "self-host", "manifest.cjs");
  const marker = "  ];\n}\nmodule.exports={root,read,functionSql,privateFunctions,steps};";
  const text = fs.readFileSync(manifestPath, "utf8");
  fs.writeFileSync(manifestPath, text.replace(marker,
    '    {id:"99-e4b-w27-temp-probe",sql:"SELECT 1 AS e4b_w27_temp_probe;"},\n' + marker), "utf8");

  const mod = requireFrom(dir, "scripts/supabase/build-migrations.cjs");
  const initPath = path.join(dir, "supabase", "migrations", INIT_NAME);
  const before = fs.readFileSync(initPath);
  const nodeFs = require("node:fs");
  const originalWrite = nodeFs.writeFileSync;
  nodeFs.writeFileSync = (target, ...args) => {
    if (String(target).includes(".e4b-")) {
      throw Object.assign(new Error("simulated temp write failure"), { code: "EIO" });
    }
    return originalWrite(target, ...args);
  };
  try {
    assert.throws(
      () => mod.writeGeneratedInit(initPath, mod.buildSupabaseMigrationSql()),
      /simulated temp write failure/,
    );
  } finally {
    nodeFs.writeFileSync = originalWrite;
  }
  assert.ok(fs.readFileSync(initPath).equals(before), "original frozen init was changed");
  const leftovers = fs.readdirSync(path.join(dir, "supabase", "migrations"))
    .filter((name) => name.includes(".e4b-"));
  assert.deepEqual(leftovers, []);
});
