"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const repoRoot = path.join(__dirname, "..");
const stampName = ".source-stamp";
const summaryRuntime = "tokentracker-account-summary.runtime.cjs";
const deployBuilder = "scripts/self-host/build-deploy-bundles.cjs";
const backend = "scripts/self-host/local-backend.cjs";

function createSourceTree(directory) {
  fs.cpSync(path.join(repoRoot, "scripts", "self-host"), path.join(directory, "scripts", "self-host"), { recursive: true });
  fs.cpSync(path.join(repoRoot, "dashboard", "edge-patches"), path.join(directory, "dashboard", "edge-patches"), { recursive: true });
  for (const folder of ["", "dashboard"]) {
    fs.copyFileSync(path.join(repoRoot, folder, "package-lock.json"), path.join(directory, folder, "package-lock.json"));
    fs.symlinkSync(path.join(repoRoot, folder, "node_modules"), path.join(directory, folder, "node_modules"), "junction");
  }
}

function run(directory, args, { prebuilt, succeeds = true } = {}) {
  const env = { ...process.env };
  delete env.TOKENTRACKER_LOCAL_BACKEND_BUNDLES;
  if (prebuilt) env.TOKENTRACKER_LOCAL_BACKEND_BUNDLES = prebuilt;
  const result = spawnSync(process.execPath, args, { cwd: directory, env, encoding: "utf8", timeout: 60_000 });
  assert.ifError(result.error);
  if (succeeds) assert.equal(result.status, 0, result.stderr || result.stdout);
  else assert.equal(result.status, 1, result.stderr || result.stdout);
  return result;
}

test("self-host handlers adopt portable prebuilds and rebuild changed dependencies without blessing failed builds", (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "tt-bundles-"));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const producer = path.join(temp, "producer");
  const consumer = path.join(temp, "consumer");
  const shipped = path.join(temp, "shipped");
  const cache = path.join(temp, "cache");
  createSourceTree(producer);
  createSourceTree(consumer);

  run(producer, [deployBuilder, shipped]);
  const firstStamp = fs.readFileSync(path.join(shipped, stampName), "utf8");
  const firstRuntime = fs.readFileSync(path.join(shipped, summaryRuntime), "utf8");
  const prebuildArgs = [backend, "--prebuild", cache];
  const adopted = run(consumer, prebuildArgs, { prebuilt: shipped });
  assert.match(adopted.stdout, /adopted prebuilt handler bundles/);
  assert.equal(fs.readFileSync(path.join(cache, stampName), "utf8"), firstStamp);
  assert.equal(fs.readFileSync(path.join(cache, summaryRuntime), "utf8"), firstRuntime);

  // Build once with raw files in place, then change a shared dependency. The
  // old cache recompiled the existing raw files and stamped the stale code.
  const sharedSource = path.join(consumer, "dashboard", "edge-patches", "cloud", "access.ts");
  const firstMarker = "__TT_BUNDLE_REGRESSION_FIRST__";
  fs.appendFileSync(sharedSource, `\nconsole.info(${JSON.stringify(firstMarker)});\n`);
  run(consumer, prebuildArgs, { prebuilt: shipped });
  const cacheStamp = path.join(cache, stampName);
  const cacheRuntime = path.join(cache, summaryRuntime);
  const secondStamp = fs.readFileSync(cacheStamp, "utf8");
  assert.notEqual(secondStamp, firstStamp);
  assert.ok(fs.readFileSync(cacheRuntime, "utf8").includes(firstMarker));

  const secondMarker = "__TT_BUNDLE_REGRESSION_SECOND__";
  fs.appendFileSync(sharedSource, `\nconsole.info(${JSON.stringify(secondMarker)});\n`);
  run(consumer, prebuildArgs);
  const thirdStamp = fs.readFileSync(cacheStamp, "utf8");
  const thirdRuntime = fs.readFileSync(cacheRuntime, "utf8");
  assert.notEqual(thirdStamp, secondStamp);
  assert.ok(thirdRuntime.includes(secondMarker));
  assert.match(run(consumer, prebuildArgs).stdout, /reusing cached handler bundles/);

  fs.appendFileSync(sharedSource, "\nconst broken = ;\n");
  run(consumer, prebuildArgs, { succeeds: false });
  assert.equal(fs.readFileSync(cacheStamp, "utf8"), thirdStamp);
  assert.equal(fs.readFileSync(cacheRuntime, "utf8"), thirdRuntime);

  // A packaged checkout has neither edge sources nor build dependencies.
  // An older prebuilt image can still replace a different stamped volume.
  const packaged = path.join(temp, "packaged");
  fs.cpSync(path.join(repoRoot, "scripts", "self-host"), path.join(packaged, "scripts", "self-host"), { recursive: true });
  const packagedArgs = ["-e", "require('./scripts/self-host/runtime-bundles.cjs').loadHandlers(process.argv[1]).catch(error => { console.error(error); process.exitCode = 1; });", cache];
  const legacyStamp = "f".repeat(64) + "\n";
  fs.writeFileSync(path.join(shipped, stampName), legacyStamp);
  const shippedRuntime = path.join(shipped, summaryRuntime);
  fs.writeFileSync(shippedRuntime, "module.exports = {}");
  assert.match(run(packaged, packagedArgs, { prebuilt: shipped, succeeds: false }).stderr, /has no default handler export/);
  assert.equal(fs.readFileSync(cacheStamp, "utf8"), thirdStamp);
  assert.equal(fs.readFileSync(cacheRuntime, "utf8"), thirdRuntime);

  fs.writeFileSync(shippedRuntime, firstRuntime);
  assert.match(run(packaged, packagedArgs, { prebuilt: shipped }).stdout, /adopted prebuilt handler bundles/);
  assert.equal(fs.readFileSync(cacheStamp, "utf8"), legacyStamp);
  assert.equal(fs.readFileSync(cacheRuntime, "utf8"), firstRuntime);
  assert.match(run(packaged, packagedArgs).stdout, /reusing cached handler bundles/);
});
